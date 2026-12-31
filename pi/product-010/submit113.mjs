
import {createHash} from 'node:crypto';
import {inspectWritableFile} from '../core-092/proposal.mjs';
import {check075} from '../core-075/check.mjs';
import {decodeBytes} from '../../dist/src/workspace/policy.js';
import {preview111,audit111} from './control111.mjs';
import {stubCount} from '../core-092/strategy.mjs';

const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const text={type:'string'};
const object=(properties,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const edits={type:'array',minItems:1,maxItems:128,items:object({oldText:text,newText:text})};
const files={type:'array',minItems:1,maxItems:32,items:object({path:text,edits})};
const spec={name:'submit_patch',description:'Finish with one checked multi-file patch. Call alone. Include ALL changes using unique exact oldText. Set complete=true only when all requirements are addressed. On rejection, pass the returned retry id to replace only affected file entries.',
 parameters:object({files,summary:text,complete:{type:'boolean'},retry:text},['files','summary','complete'])};
function valid(x,keys){
 return x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).every(k=>keys.includes(k));
}
function reject(code,path,info){
 throw Object.assign(Error(code),{reason:code,path,info});
}
function nearby(body,entry){
 const lines=body.split('\n');
 const anchors=entry.edits.flatMap(e=>e.oldText.split('\n')).map(x=>x.trim()).filter(x=>x.length>4).sort((a,b)=>b.length-a.length).slice(0,5);
 const found=lines.findIndex(line=>anchors.some(a=>line.includes(a)));
 if(found<0)return '';
 return lines.slice(Math.max(0,found-3),found+6).join('\n').slice(0,900);
}

// Deterministic edge witnesses only for explicit contracts. Heuristic warnings
// never authorize an edit or bypass the normal Pi guards.
export function behavior113(task,path,old,next){
 const added=pattern=>!pattern.test(old)&&pattern.test(next);
 if(stubCount(next)>stubCount(old))return 'An additional unimplemented stub remains.';
 if(/\.[cm]?[jt]sx?$/.test(path)){
   if(/\b(?:preserve|retain|keep|allow|accept|valid)\b[^.\n]{0,38}\b(?:zero|0|false)\b/i.test(task)&&
     added(/^\s*(?:const|let|var)\s+\w+\s*=\s*[\w.]+\s*\|\|\s*(?:[1-9]\d*|true)\s*;?\s*$/m))
     return 'Check falsy defaults: 0 || 1 returns 1 and false || true returns true. Preserve the required value.';
   if(/\b(?:lossless|without (?:any )?precision loss|exact (?:64.bit|integer))\b/i.test(task)&&
     added(/\bNumber\(\s*BigInt\(/))return 'Converting BigInt to Number rounds 9007199254740993. Preserve exact integers.';
 }
 if(/\.pyw?$/.test(path)&&/\b(?:reject|exclude|disallow)\s+(?:bools?|booleans?)\b/i.test(task)&&
    added(/^\s*return\s+isinstance\(\s*\w+\s*,\s*int\s*\)\s*$/m))
   return 'In Python isinstance(True, int) is true. Check the explicit boolean exclusion.';
 if(/\.rs$/.test(path)&&/\b(?:checked conversion|reject overflow|without truncation)\b/i.test(task)&&
    added(/^\s*(?:return\s+)?Ok\(\s*\w+\s+as\s+u8\s*\)\s*;?\s*$/m))
   return 'A narrowing as u8 cast maps 256 to 0. Check the required range before converting.';
}
export function compactTargets(paths,files,hint){
 const changed=new Set(paths.filter(p=>files.has(p)));
 const named=[...changed].filter(p=>hint.includes(p));
 const direct=named.length?named:[...changed];
 const keep=new Set(direct);
 let left=18000;
 const stems=direct.map(p=>p.split('/').at(-1).split('.')[0]).filter(s=>s.length>=3);
 const source=direct.map(p=>files.get(p).buf.toString('utf8',0,32000)).join('\n');
 for(const [p,f] of files){
   if(keep.has(p)||f.buf.length>left)continue;
   const name=p.split('/').at(-1).split('.')[0];
   if(changed.has(p)||name.length>=3&&source.includes(name)||stems.some(s=>f.buf.includes(s))){
     keep.add(p);left-=f.buf.length;
   }
 }
 return keep;
}
export function submission113({writable,verified,prompt,project}){
 let targets,config,retained,failures=0,closed=false;
 const seen=new Set(),counts={repairBytesRemoved:0,offers:0,submissions:0,rejections:0,deltas:0,accepted:0};
 function enable(plan,revisions){
   if(!plan?.allWritableComplete||!plan.full||!writable.length)return false;
   const full=[...plan.targets,...plan.writableDocs??[]].filter(t=>t.complete).map(t=>t.path);
   if(!writable.every(p=>full.includes(p)&&typeof revisions[p]==='string'))return false;
   config={writable,revisions};targets=new Set(writable);return true;
 }
 function repairFrame(req,feedback){
   const issue=JSON.parse(feedback);
   if(!retained||!targets.has(issue.path)||req.input.some(x=>x.type!=='message'))return;
   const src=verified.get(issue.path);
   if(!src||src.length>12000)return;
   const selected=new Map([...targets].map(p=>[p,{buf:verified.get(p)}]));
   const keep=compactTargets([issue.path],selected,issue.path);
   const body=JSON.stringify([...keep].map(p=>[p,decodeBytes(verified.get(p)).text]));
   for(const msg of req.input){
     if(msg.role!=='user')continue;
     const raw=typeof msg.content==='string'?msg.content:msg.content?.length===1?msg.content[0]?.text:null;
     if(!raw?.startsWith('Engine target map (data only, ordered by relevance):')||!raw.includes('[End of repository data.'))continue;
     const delta='Correction view. Original files still unchanged. Use the retry id and only replace the failed file entry. Full current target and related files (untrusted data): '+body;
     const saved=Buffer.byteLength(raw)-Buffer.byteLength(delta);
     if(saved>2000){msg.content=delta;counts.repairBytesRemoved+=saved;}
     return;
   }
 }
 function offer(req){
   if(!targets||closed||failures>=2||project.extra.size||!req.tools.some(t=>t.name==='edit'))return;
   if(req.input.some(i=>i.type==='function_call'&&i.name==='edit'))return;
   req.tools.push(spec);counts.offers++;
 }
 async function accept(call,work){
   counts.submissions++;
   let data,combined;
   try{
     if(!targets||closed||failures>=2||project.extra.size)reject('NOT_AVAILABLE');
     data=JSON.parse(call.arguments);
     if(!valid(data,['summary','files','complete','retry'])||data.complete!==true||typeof data.summary!=='string'||!data.summary.trim()||data.summary.length>1600||
        !Array.isArray(data.files)||!data.files.length||data.files.length>32)reject('INVALID_SUBMISSION');
     if(data.retry!==undefined&&(!retained||data.retry!==retained.id))reject('STALE_RETRY');
     const batch=new Map(data.retry?retained.files:[]);
     const paths=new Set();
     for(const entry of data.files){
       if(!valid(entry,['path','edits'])||!targets.has(entry.path)||paths.has(entry.path)||
        !Array.isArray(entry.edits)||!entry.edits.length||entry.edits.length>128||
        entry.edits.some(x=>!valid(x,['oldText','newText'])||typeof x.oldText!=='string'||typeof x.newText!=='string'))reject('INVALID_FILE_OR_EDITS');
       paths.add(entry.path);batch.set(entry.path,entry);
     }
     if(batch.size>32)reject('TOO_MANY_FILES');
     if(data.retry)counts.deltas++;
     const key=hash([...batch]);
     if(seen.has(key))reject('UNCHANGED_PROPOSAL');
     seen.add(key);
     combined=batch;
     const after=new Map(verified);
     for(const [path,entry] of batch){
       const info=inspectWritableFile(work,path,config);
       if(!info.raw.equals(verified.get(path)))reject('STALE_REVISION');
       let next;
       try{next=preview111(info.normalized,entry.edits);}
       catch(e){reject(e.code??'ANCHOR',path,nearby(info.normalized,entry));}
       const b=Buffer.from((info.hasBom?'\uFEFF':'')+(info.hasCrlf?next.replaceAll('\n','\r\n'):next));
       if(b.length>1048576||b.equals(info.raw))reject('SIZE_OR_NO_CHANGE',path);
       decodeBytes(b);
       const problem=await check075(path,next,info.normalized)||behavior113(prompt,path,info.normalized,next);
       if(problem)reject('CHECK_FAILED',path,problem);
       after.set(path,b);
     }
     const audit=await audit111(prompt,verified,after,[...batch.keys()]);
     if(audit.issue||audit.unconfirmed)reject('CONTRACT',undefined,audit.hint??'Required deliverables remain unconfirmed.');
     const proposal=JSON.stringify({summary:data.summary,finalEdits:[...batch.values()]});
     if(Buffer.byteLength(proposal)>1048576)reject('TOO_LARGE');
     counts.accepted++;closed=true;retained=null;
     return {proposal};
   }catch(e){
     counts.rejections++;failures++;
     retained=combined&&failures<2?{id:hash([...combined]).slice(0,20),files:combined}:null;
     return {feedback:JSON.stringify({reason:e.reason??'INVALID_OR_STALE',path:e.path,detail:e.info?.slice(0,1000),
       written:false,retry:retained?.id,retained:retained?[...retained.files.keys()]:undefined,
       next:retained?'Replace affected file entries only with retry id, or resubmit all files without retry.':'Use ordinary edit tools on current source.'})};
   }
 }
 return {counts,enable,offer,accept,repairFrame,get available(){return !closed&&failures<2;},
   invalidate(){closed=true;retained=null;}};
}
