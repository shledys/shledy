import {join} from 'node:path';
import {canonicalGitPath, diffFile, optionalBytes} from '../../dist/src/workspace/files.js';
import {validateRelative} from '../../dist/src/workspace/policy.js';

export function obligations(list=[]) {
  if (!Array.isArray(list) || list.length>64) throw Error('INVALID_REQUIREMENTS');
  return list.map(item=>{
    if (!item || !['changed','contains','absent','verify'].includes(item.kind))
      throw Error('INVALID_REQUIREMENTS');
    if (item.kind==='verify') return {kind:'verify'};
    const path=validateRelative(item.path);
    if (item.kind==='changed') return {kind:item.kind,path};
    if (typeof item.text!=='string'||!item.text.trim()||item.text.length>1024) throw Error('INVALID_REQUIREMENTS');
    return {kind:item.kind,path,text:item.text};
  });
}

// Re-bind canonical generated diff headers to the exact snapshot. Ignore
// model-supplied path strings and never run commands from the repository.
function fileName(header) {
  const a=header.slice('diff --git '.length);
  const token=a.slice(0,(a.length-1)/2);
  const raw=token.startsWith('"') ? Buffer.from(token.slice(1,-1).replace(/\\([0-7]{3}|["\\])/g,
    (_,s)=>s.length===3?String.fromCharCode(parseInt(s,8)):s),'latin1').toString() : token;
  const path=validateRelative(raw.slice(2));
  if (canonicalGitPath('a/'+path)+' '+canonicalGitPath('b/'+path)!==a) throw Error('BAD_HEADER');
  return path;
}

export async function parse(path,text) {
  const lang=({go:'go',py:'python',pyw:'python',rs:'rust'})[path.split('.').pop().toLowerCase()];
  if(typeof lang==='string'){
    try{return (await import('../core-071/parser/index.mjs')).syntaxLine(lang,text)}
    catch{return null}
  }
  if (path.endsWith('.json')) {
    try {JSON.parse(text.replace(/^\uFEFF/,''));return 0;} catch {return 1;}
  }
  const loader=/\.(?:[cm])?([jt]sx?)$/i.exec(path)?.[1]?.toLowerCase();
  if (!loader) return null;
  try {
    const {syntaxLine}=await import('../core-071/parser/index.mjs');
    return syntaxLine(({js:'JavaScript',jsx:'JavaScript',ts:'TypeScript',tsx:'Tsx'})[loader],text);
  } catch {return null;}
}

export async function preflightSyntax(path,text,old){
  const line=await parse(path,text);
  if(line>0 && (old===null||await parse(path,old)===0)){
    return 'Syntax error near '+path+':'+line+'. Nothing written. Fix the edit boundaries and resubmit the batch.';
  }
}
export function verification(events) {
  const names=new Map();
  let status='missing';
  for(const {kind,payload:p} of events) {
    if(kind==='model.completed') for(const c of p.output) {
      if(c.type==='function_call') names.set(c.call_id,c.name);
    }
    if(kind!=='tool.result')continue;
    const name=names.get(p.callId);
    if(name==='exec'||name==='edit'&&['applied','unknown'].includes(p.status)) status='missing';
    if(name!=='verify')continue;
    const d=p.data??{};
    if(p.status!=='ok'||p.exitCode!==0||!p.complete||d.failed>0||d.harnessFailed||
      /^(?:SCRIPT ERROR:|Parse Error:|SyntaxError:|FAIL\b)/im.test(p.output??'')) status='failed';
    else if(d.projectTestsPassed===true && Number.isSafeInteger(d.testsRun) && d.testsRun>0 &&
      d.passed===d.testsRun && d.failed===0 && !d.skipped) status='passed';
    else status='unconfirmed';
  }
  return status;
}

export async function auditPatch(workspace,diff,requirements,events) {
  const findings=[], files=new Map();
  const parts=diff.split(/(?=^diff --git )/m).filter(Boolean);
  let remaining=2*1024*1024;
  for(const part of parts.slice(0,64)) {
    const path=fileName(part.split('\n',1)[0]);
    const before=await optionalBytes(join(workspace.stateDir,'base'),path);
    const after=await optionalBytes(workspace.root,path);
    if(diffFile(path,before,after)!==part) throw Error('SNAPSHOT_CHANGED');
    remaining-=(before?.length??0)+(after?.length??0);
    if(remaining<0)break;
    const old=before?.toString()??'',text=after?.toString()??'';
    files.set(path,after?text:null);
    if(!after)continue;
    const finding=(code,blocking,line)=>findings.push({path,code,blocking,line});
    const marker=/^(?:<<<<<<< |>>>>>>> |=======$)/m;
    if(marker.test(text)&&!marker.test(old))finding('conflict-marker',false);
    const line=await parse(path,text);
    if(line===null)finding('parser-unavailable',false);
    else if(line>0) {
      const prior=before?await parse(path,old):0;
      finding(prior===0?'new-syntax-error':'syntax-unresolved',prior===0,line);
    }
    if(path.endsWith('.gd')) {
      const used=new Set(old.match(/\b_\w+\b/g));
      const defs=new Set([...text.matchAll(/\b(?:var|const|func|signal)\s+(_\w+)/g)].map(m=>m[1]));
      const suspect=[...text.matchAll(/\b(_\w+)\s*\./g)].find(m=>!used.has(m[1])&&!defs.has(m[1]));
      if(suspect)finding('check-field-declaration',false,text.slice(0,suspect.index).split('\n').length);
    }
  }
  const verify=verification(events);
  const checks=requirements.map(({kind,path,text},i)=>{
    const body=files.get(path);
    const passed=kind==='verify'?verify==='passed':kind==='changed'?files.has(path):
      typeof body==='string' && body.includes(text)===(kind==='contains');
    return {id:i+1,kind,passed};
  });
  const incomplete=files.size!==parts.length;
  return {paths:new Set(files.keys()),findings,checks,verify,incomplete,files:files.size,
    blocked:incomplete||findings.some(f=>f.blocking)||checks.some(c=>!c.passed)||verify==='failed'};
}
