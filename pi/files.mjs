import {lstat,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {checkedRoot,errorCode,listAllowedTextFiles,reject,validateRelative} from '../dist/src/workspace/policy.js';

const MAX_OUTPUT=8192;

export const LIST_SCHEMA={
  name:'list',
  description:'List allowed project file paths (read-only, no edit authority). Optional directory path, case-insensitive pattern substring/glob (*, ?), and limit (1..250).',
  parameters:{
    type:'object',
    properties:{
      path:{type:'string'},
      pattern:{type:'string',minLength:1,maxLength:120},
      limit:{type:'integer',minimum:1,maximum:250},
    },
    required:[],
    additionalProperties:false,
  },
};

function patternMatcher(pattern) {
  if (pattern===undefined) return () => true;
  if (typeof pattern!=='string'||!pattern||pattern.length>120||/[\r\n\0]/.test(pattern))
    reject('INVALID_ARGUMENT','pattern must be a nonempty single-line string (<= 120 chars).');
  if (/[*?]/.test(pattern)) {
    const escaped=pattern.replace(/[.+^${}()|[\]\\]/g,'\\$&').replace(/\*/g,'.*').replace(/\?/g,'.');
    const re=new RegExp(escaped,'iu');
    return p => re.test(p);
  }
  const needle=pattern.toLowerCase();
  return p => p.toLowerCase().includes(needle);
}

export async function listWorkspaceFiles(call, workspace, signal, writableSet = null) {
  const args=call.args??{};
  try {
    if (!args||typeof args!=='object'||Array.isArray(args)||
        Object.keys(args).some(k=>!['path','pattern','limit'].includes(k)))
      reject('INVALID_ARGUMENT','list accepts only {path?, pattern?, limit?}.');
    const limit=args.limit===undefined?120:args.limit;
    if (typeof limit!=='number'||!Number.isSafeInteger(limit)||limit<1||limit>250)
      reject('INVALID_ARGUMENT','limit must be an integer between 1 and 250.');
    const match=patternMatcher(args.pattern);
    let filter;
    if (args.path!==undefined&&args.path!=='.') {
      filter=validateRelative(args.path);
      const root=await checkedRoot(workspace.root);
      let at=root;
      for (const part of filter.split('/')) {
        at=join(at,part);
        const st=await lstat(at);
        const real=await realpath(at);
        const same=process.platform==='win32'?real.toLowerCase()===at.toLowerCase():real===at;
        if (st.isSymbolicLink()||!same)reject('PATH_DENIED','List path may not traverse a link or junction.');
      }
    }
    const listed=await listAllowedTextFiles(workspace.root,undefined,signal);
    const matched=listed.paths.filter(p=>(!filter||p===filter||p.startsWith(filter+'/'))&&match(p));
    const capped=matched.slice(0,limit);
    let truncated=matched.length>limit;
    let readOnlyCount=0;
    const tag=(p,label)=>{
      if (!writableSet||writableSet.has(p)) return label;
      readOnlyCount++;
      return `${label} [ro]`;
    };
    const lines=[];
    let used=0;
    if (capped.length>15) {
      // Compact directory-grouped format cuts list output ~40-50% while preserving exact paths.
      const groups=new Map();
      for (const p of capped) {
        const idx=p.lastIndexOf('/');
        const dir=idx>=0?p.slice(0,idx+1):'';
        const base=idx>=0?p.slice(idx+1):p;
        let arr=groups.get(dir);
        if (!arr) groups.set(dir,arr=[]);
        arr.push(tag(p,base));
      }
      if (writableSet&&readOnlyCount>0) {
        const hdr='[ro] = read-only (do not edit)';
        lines.push(hdr);
        used+=Buffer.byteLength(hdr,'utf8')+1;
      }
      let emittedFiles=0;
      for (const [dir,names] of groups) {
        const line=`${dir||'./'}: ${names.join(', ')}`;
        const size=Buffer.byteLength(line,'utf8')+1;
        if (used+size>MAX_OUTPUT-160) {truncated=true;break;}
        lines.push(line);
        used+=size;
        emittedFiles+=names.length;
      }
      if (!lines.length) lines.push('No matching allowed files.');
      if (truncated||listed.partial)
        lines.push(`[partial: showing ${emittedFiles} of ${matched.length} matched files; narrow with path or pattern]`);
      return {
        callId:call.callId,
        status:'ok',
        complete:!truncated&&!listed.partial,
        output:lines.join('\n'),
        evidence:[],
        revisions:{},
        data:{totalMatched:matched.length,returned:emittedFiles,readOnlyCount},
      };
    }
    for (const p of capped) {
      const label=writableSet&&!writableSet.has(p)?`${p} [read-only]`:p;
      if (writableSet&&!writableSet.has(p)) readOnlyCount++;
      const size=Buffer.byteLength(label,'utf8')+1;
      if (used+size>MAX_OUTPUT-160) {truncated=true;break;}
      lines.push(label);
      used+=size;
    }
    if (!lines.length) lines.push('No matching allowed files.');
    if (truncated||listed.partial)
      lines.push(`[partial: showing ${Math.min(lines.length,matched.length)} of ${matched.length} matched files; narrow with path or pattern]`);
    return {
      callId:call.callId,
      status:'ok',
      complete:!truncated&&!listed.partial,
      output:lines.join('\n'),
      evidence:[],
      revisions:{},
      data:{totalMatched:matched.length,returned:matched.length?Math.min(lines.length,matched.length):0,readOnlyCount},
    };
  } catch (e) {
    const code=errorCode(e);
    const msg=e instanceof Error?e.message:'List failed.';
    return {
      callId:call.callId,
      status:'rejected',
      complete:true,
      output:`${code}: ${msg}`,
      evidence:[],
      revisions:{},
      data:{code},
    };
  }
}
