import { existsSync } from 'node:fs';
import { functionMenu } from '../targeted.mjs';
import { initialSources } from '../../dist/src/index/catalog.js';

// The inspected project cannot select or supply this module.
const url=new URL('../local-060/index.mjs',import.meta.url);
export async function localComponents(){
  if(!existsSync(url))return {};
  const local=await import(url.href);
  if(['rankTargets','reviewPatch','resolveBody'].some(k=>typeof local[k]!=='function')) throw Error('LOCAL_060_INTERFACE');
  return local;
}

const messages=new Map([
  ['lost-handler','Check removal of a subscribed handler.'],
  ['signature-change','Check callers of the changed signature.'],
  ['guard-after-dispatch','Check mutation order around dispatch.'],
  ['unresolved-callback','Check callback binding.'],
  ['duplicate-definition','Check duplicate definitions.'],
]);
export function localReview(local,diff){
  if(!local.reviewPatch||!diff)return [];
  const found=local.reviewPatch({diff});
  if(!Array.isArray(found)||found.length>6)throw Error('LOCAL_060_REVIEW');
  return found.map(f=>{
    if(!messages.has(f?.code)||!['review','advisory'].includes(f.tier))throw Error('LOCAL_060_REVIEW');
    return {code:f.code,tier:f.tier,message:messages.get(f.code)};
  });
}

export function selectTargets(local,entries,row,task,signal){
  const targets=(row?.targets??[]).filter(t=>t.kind==='def');
  if(!local.rankTargets)return targets;
  const {sources,partial}=initialSources(entries,false,signal);
  if(partial)return targets;
  const ranked=local.rankTargets({task,sources:structuredClone(sources),targets:structuredClone(targets),limit:6});
  signal?.throwIfAborted();
  if(!Array.isArray(ranked)||!ranked.length||ranked.length>6)return targets;
  const paths=new Map(sources);
  const valid=ranked.filter(t=>functionMenu([t])&&paths.get(t.path)?.split('\n',t.line)[t.line-1]?.includes(t.symbol));
  return valid.length?valid:targets;
}

// Require an explicit header, contiguous visible body and a visible next
// declaration. A gap, a truncated tail or an ambiguous signature fails closed.
export function bodyRange(path,symbol,header,rows){
  if(!/\.(gd|py)$/u.test(path)||!Number.isSafeInteger(header)||header<1)return null;
  const m=rows.get(header)?.match(/^([ \t]*)(?:(?:static|async)\s+)?(func|def)\s+([\p{L}_][\p{L}\p{N}_]*)\s*\([^()\n]*\)\s*(?:->\s*[\w.]+)?\s*:\s*$/u);
  if(!m||m[3]!==symbol||m[2]!== (path.endsWith('.gd')?'func':'def'))return null;
  const base=m[1];
  let indent,end;
  for(let n=header+1;n<=header+201;n++){
    const text=rows.get(n);
    if(text===undefined||/"""|'''|\\\s*$/u.test(text))return null;
    if(!text.trim())continue;
    const lead=text.match(/^[ \t]*/u)[0];
    if(lead.length<=base.length){
      if(!base.startsWith(lead)||!indent||!/^\s*(?:@|(?:(?:async|static)\s+)?(?:def|func|class)\s+[\p{L}_])/u.test(text))return null;
      return {header,start:header+1,end,indent};
    }
    indent??=lead;
    if(!lead.startsWith(base)||!lead.startsWith(indent)||/ \t|\t /u.test(lead))return null;
    end=n;
  }
  return null;
}

export function translateBodies(calls,visible,local){
  const out=[];
  for(const c of calls){
    const a=c.args;
    if(!Object.hasOwn(a,'bodyOf')){out.push(c);continue;}
    if(Object.keys(a).some(k=>!['bodyOf','header','path','text','finalSummary','revision'].includes(k))||
       typeof a.text!=='string'||!a.text.trim()||typeof a.path!=='string'||typeof a.bodyOf!=='string')return null;
    const f=visible?.get(a.path);
    if(!f||f.bad||(Object.hasOwn(a,'revision')&&a.revision!==f.revision))return null;
    const range=bodyRange(a.path,a.bodyOf,a.header,f.rows);
    if(!range)return null;
    if(local.resolveBody){
      const x=local.resolveBody({path:a.path,symbol:a.bodyOf,rows:[...f.rows].sort((x,y)=>x[0]-y[0])});
      if(!x||Object.keys(range).some(k=>range[k]!==x[k]))return null;
    }
    const lines=a.text.replace(/\r\n/g,'\n').replace(/\n$/,'').split('\n');
    if(lines.length>200||lines.some(s=>s.trim()&&!s.startsWith(range.indent)))return null;
    out.push({...c,args:{path:a.path,revision:f.revision,ops:[{start:range.start,end:range.end,text:lines.join('\n')}],
      ...(a.finalSummary!==undefined?{finalSummary:a.finalSummary}:{})}});
  }
  return out;
}
