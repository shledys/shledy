/** A write receipt describes the confirmed result of this operation, not the whole
 * workspace diff, a fresh verified snapshot, a literal read, or task completion. */
import type {EditOperation,JsonObject,StoredEvent,ToolResult,WireItem} from '../contracts/index.js';
import {decodeBytes,digest,validateRelative} from '../workspace/policy.js';
import {cleanText,object} from './sanitize.js';

export type WriteRange={startLine:number;endLine:number;anchor:boolean};
type State='applied'|'untouched'|'diverged'|'unreadable'|'unobserved';
type WriteFile={path:string;revision:string|null;state:State;operations:number;ranges:WriteRange[];omittedRanges:number;excerpt?:{line:number;text:string}};
export type ResolvedEditReceipt={v:1;kind:'write-receipt';applied:number;rejected:number;unknown:number;files:WriteFile[];truncated:boolean;verification:'unverified'};
export type Locator={ranges:WriteRange[];seal:string};
export type RecordedFile={path:string;base:string|null;target:string;bytes:string;locator?:Locator};
const ver=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const num=(x:unknown,max=1_500_000):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0&&x<=max;
const pathOK=(x:unknown):x is string=>{try{return validateRelative(x)===x&&typeof x==='string'&&cleanText(x)===x;}catch{return false;}};
const seal=(plan:string,f:Pick<RecordedFile,'base'|'target'|'path'>,ranges:WriteRange[])=>digest(JSON.stringify([1,plan,f.path,f.base,f.target,ranges]));
const norm=(x:string)=>x.replace(/\r\n|\r/gu,'\n');
// Same normalized coordinates for planning, publication and write receipts.
// -2 denotes an ambiguous literal. Bound matches never slide to another row.
export function originalOffset(text:string,old:string,start?:number):number{
 if(start===undefined){
  const i=text.indexOf(old);
  return i>=0&&text.indexOf(old,i+1)>=0?-2:i;
 }
 if(!Number.isSafeInteger(start)||start<1||start>text.length+1||!old)return -1;
 let i=0;
 for(let n=1;n<start;n++){
  const end=text.indexOf('\n',i);
  if(end<0)return -1;
  i=end+1;
 }
 const end=i+old.length;
 return text.startsWith(old,i)&&(end===text.length||text[end]==='\n')?i:-1;
}
/** Compute positions on the actual planned before/after bytes, not by locating newText
 * in the result (new text need not be unique). Omit the locator on any mismatch.
 * EOF/BOM/CRLF semantics follow rewrite's byte-level decision; no write semantics change. */
export function locateWrite(plan:string,base:Buffer|null,after:Buffer,f:Pick<RecordedFile,'path'|'base'|'target'>,ops:readonly EditOperation[]):Locator|undefined{
 const a=base===null?'':decodeBytes(base).text,b=decodeBytes(after).text;
 const span=ops.map(op=>{const old=norm(op.oldText??''),next=norm(op.newText),i=op.oldText===null?0:originalOffset(a,old,op.boundStart);
  if(i<0)return null;return {i,j:i+old.length,old,next};});
 if(span.some(x=>x===null))return;const sorted=span.filter(x=>x!==null).sort((x,y)=>x.i-y.i);
 let pos=0,proposed='';const changed:{lo:number;hi:number}[]=[];
 for(const s of sorted){if(s.i<pos)return;proposed+=a.slice(pos,s.i);
  let left=0,right=0,cap=Math.min(s.old.length,s.next.length);while(left<cap&&s.old[left]===s.next[left])left++;while(right<cap-left&&s.old[s.old.length-1-right]===s.next[s.next.length-1-right])right++;
  if(s.old!==s.next)changed.push({lo:proposed.length+left,hi:proposed.length+s.next.length-right});
  proposed+=s.next;pos=s.j;
 }proposed+=a.slice(pos);
 if(base!==null){if(a.endsWith('\n')&&!proposed.endsWith('\n'))proposed+='\n';else if(!a.endsWith('\n')&&proposed.endsWith('\n'))proposed=proposed.replace(/\n+$/u,'');}
 if(proposed!==b)return;
 // Coordinates only. A deletion is an insertion/inspection anchor, not a resulting literal.
 const starts=[0];for(let i=0;i<b.length;i++)if(b.charCodeAt(i)===10)starts.push(i+1);
 const lineAt=(x:number)=>{let lo=0,hi=starts.length;while(lo+1<hi){const mid=(lo+hi)>>1;if(starts[mid]!<=x)lo=mid;else hi=mid;}return lo+1;};
 const ranges=changed.map(({lo,hi})=>{const x=Math.min(lo,b.length),y=Math.min(hi,b.length);return {startLine:lineAt(x),endLine:lineAt(y>x?y-1:x),anchor:y===x};});
 return {ranges,seal:seal(plan,f,ranges)};
}
function sampleAt(f:RecordedFile,ranges:WriteRange[]){
 const bytes=Buffer.from(f.bytes,'base64');if(digest(bytes)!==f.target)return;
 const body=decodeBytes(bytes).text;
 let line=1,p=0;
 for(const range of ranges){
  if(range.anchor)continue;
  while(line<range.startLine){
   const n=body.indexOf('\n',p);if(n<0)return;
   p=n+1;line++;
  }
  for(;line<=range.endLine;line++){
   const e=body.indexOf('\n',p),s=body.slice(p,e<0?body.length:e);
   if(s&&Buffer.byteLength(s)<=160&&cleanText(s)===s&&!s.includes('[REDACTED]'))return {line,text:s};
   if(e<0)return;
   p=e+1;
  }
 }
}
const validRange=(x:unknown):x is WriteRange=>object(x)&&num(x.startLine)&&x.startLine>=1&&num(x.endLine)&&x.endLine>=x.startLine&&typeof x.anchor==='boolean';
/** Called only by the edit engine after classify() has observed bytes, or after
 * a planning/preflight rejection that wrote nothing. Only matching target bytes get a sample. */
export function makeResolvedReceipt(r:ToolResult,ops:readonly EditOperation[],plan:string,saved:readonly RecordedFile[]):ResolvedEditReceipt{
 const groups=new Map<string,number>();for(const op of ops)groups.set(op.path,(groups.get(op.path)??0)+1);
 const rows=Array.isArray(r.data?.files)?r.data.files:[],files:WriteFile[]=[];let applied=0,rejected=0,unknown=0,truncated=false;
 for(const [path,operations] of groups){const row=rows.find(x=>object(x)&&x.path===path),f=saved.find(x=>x.path===path);
  const revision=object(row)&&ver(row.observed)&&r.revisions?.[path]===row.observed?row.observed:null;
  let state:State=object(row)&&['applied','untouched','diverged','unreadable'].includes(String(row.state))?row.state as State:'unobserved';
  if(state==='applied'&&(!revision||revision!==f?.target))state='unobserved';
  let ranges:WriteRange[]=[],omittedRanges=0,excerpt:WriteFile['excerpt'];
  if(state==='applied'){applied+=operations;
   if(f&&f.locator&&Array.isArray(f.locator.ranges)&&f.locator.ranges.length<=32&&f.locator.ranges.every(validRange)&&f.locator.seal===seal(plan,f,f.locator.ranges)){
    // Keep the full bounded locator. Only the display is subject to a byte budget.
    ranges=f.locator.ranges.slice();excerpt=sampleAt(f,ranges);
   }else omittedRanges=operations;
  }else if(r.status==='rejected')rejected+=operations;else unknown+=operations;
  if(omittedRanges||state==='unobserved'||state==='applied'&&ranges.some(x=>!x.anchor)&&!excerpt)truncated=true;
  files.push({path,operations,state,revision,ranges,omittedRanges,...(excerpt?{excerpt}:{})});
 }
 return {v:1,kind:'write-receipt',applied,rejected,unknown,files,truncated,verification:'unverified'};
}
/** This validates the registered write tool's local result (not an assistant claim).
 * The controller must still match its issued call and current full workspace diff. */
export function resolvedMetadata(r:ToolResult,ops:readonly EditOperation[],plan:string,saved:readonly RecordedFile[]):JsonObject{
 const receipt=makeResolvedReceipt(r,ops,plan,saved);
 // Local corruption check, not an authorization credential; never placed on the model wire.
 return {resolvedEdit:receipt,resolvedEditSeal:digest(JSON.stringify(['resolved-edit-v1',r.status,r.operationId??null,r.data?.planId??null,receipt]))};
}
export function readResolvedReceipt(payload:unknown):ResolvedEditReceipt|null{
 if(!object(payload)||!object(payload.data)||!['applied','unknown','rejected'].includes(String(payload.status)))return null;
 const d=payload.data.resolvedEdit;if(!object(d)||d.v!==1||d.kind!=='write-receipt'||d.verification!=='unverified'||typeof d.truncated!=='boolean'||!Array.isArray(d.files)||d.files.length<1||d.files.length>32)return null;
 if(!ver(payload.data.resolvedEditSeal)||payload.data.resolvedEditSeal!==digest(JSON.stringify(['resolved-edit-v1',payload.status,payload.operationId??null,payload.data.planId??null,d]))||payload.status==='applied'&&payload.complete!==true&&payload.data.sourceComplete!==true)return null;
 const rows=Array.isArray(payload.data.files)?payload.data.files:[],revs=object(payload.revisions)?payload.revisions:{};
 let applied=0,rejected=0,unknown=0;const files:WriteFile[]=[],seen=new Set<string>();
 for(const e of d.files){
  if(!object(e)||!pathOK(e.path)||seen.has(e.path)||!(ver(e.revision)||e.revision===null)||!num(e.operations,32)||e.operations<1||!num(e.omittedRanges,32)||!Array.isArray(e.ranges)||e.ranges.length>e.operations||!e.ranges.every(validRange)||!['applied','untouched','diverged','unreadable','unobserved'].includes(String(e.state)))return null;
  const state=e.state as State,revision=e.revision,row=rows.find(r=>object(r)&&r.path===e.path);
  if(state!=='unobserved'&&(!object(row)||row.state!==state||row.observed!==revision)||revision!==null&&revs[e.path]!==revision||state==='applied'&&!revision||state!=='applied'&&(e.ranges.length||e.excerpt!==undefined))return null;
  let excerpt:WriteFile['excerpt'];if(e.excerpt!==undefined){
   const x=e.excerpt;if(!object(x)||!num(x.line)||x.line<1||typeof x.text!=='string'||!x.text||Buffer.byteLength(x.text)>160||/[\n\r]/u.test(x.text)||cleanText(x.text)!==x.text||x.text.includes('[REDACTED]')||!e.ranges.some(s=>!s.anchor&&s.startLine<=Number(x.line)&&s.endLine>=Number(x.line)))return null;
   excerpt={line:x.line,text:x.text};
  }
  seen.add(e.path);if(state==='applied')applied+=e.operations;else if(payload.status==='rejected')rejected+=e.operations;else unknown+=e.operations;
  files.push({path:e.path,operations:e.operations,state,revision,ranges:e.ranges.map(x=>({startLine:x.startLine,endLine:x.endLine,anchor:x.anchor})),omittedRanges:e.omittedRanges,...(excerpt?{excerpt}:{})});
 }
 if(applied+rejected+unknown>32||d.applied!==applied||d.rejected!==rejected||d.unknown!==unknown||payload.status==='applied'&&(rejected>0||unknown>0)||payload.status==='rejected'&&applied>0)return null;
 return {v:1,kind:'write-receipt',applied,rejected,unknown,files,truncated:d.truncated,verification:'unverified'};
}
export function renderResolvedReceipt(r:ResolvedEditReceipt,original:ToolResult,legacyBytes=1900){
 const rows:string[]=[(original.status==='applied'?'':original.output+'\n')+'Write receipt: '+r.applied+' applied / '+r.rejected+' rejected / '+r.unknown+' unresolved operations. At write time; not verification.'];
 let n=0;for(const f of r.files){const ranges=f.ranges.map(s=>(s.anchor?'anchor ':'')+s.startLine+(s.startLine===s.endLine?'':'-'+s.endLine)).join(',');
  const row=JSON.stringify(f.path)+' @'+(f.revision??'unknown')+' '+f.state+' ×'+f.operations+(ranges?'; resulting lines '+ranges:'')+(f.omittedRanges?'; '+f.omittedRanges+' range(s) not shown':'')+(f.excerpt?'\n  L'+f.excerpt.line+': '+JSON.stringify(f.excerpt.text):'');
  if(Buffer.byteLength(rows.join('\n'))+Buffer.byteLength(row)>1900)break;rows.push(row);n++;}
 if(n<r.files.length)rows.push((r.files.length-n)+' file(s) omitted from display.');
 rows.push('Read a current range (forceFull:true) only if omitted source is needed.');
 const detailed=rows.join('\n');if(original.status!=='applied'||Buffer.byteLength(detailed)<=legacyBytes)return detailed;
 // With a huge delta Stage 11 often emitted only revision(s), cheaper than an
 // expanded receipt. Preserve the useful locator within that actual legacy budget.
 const head='Applied '+r.applied+', rejected 0; unverified.',parts:string[]=[];
 const footer='More: read range.';
 for(const f of r.files){const loc=f.ranges.map(x=>(x.anchor?'~':'')+x.startLine+(x.endLine!==x.startLine?'-'+x.endLine:'')).join(',');
  const row=JSON.stringify(f.path)+'@'+f.revision+(loc?' L'+loc:'')+(f.omittedRanges?' +'+f.omittedRanges:'');
  if(Buffer.byteLength([head,...parts,row,footer].join('\n'))>legacyBytes)break;parts.push(row);}
 if(parts.length===r.files.length)return [head,...parts,footer].join('\n');
 // Fall back to the previous observed revisions rather than trading away revision visibility.
 return '';
}
export type CarryTier='sample'|'ranges';
/** Rehydrate just the latest still-consistent write. No duplicate if exact output is
 * already in the retained suffix. No stale success after another mutation/failing read. */
export function carryResolvedWrite(history:readonly StoredEvent[],tail:readonly WireItem[],versions:JsonObject){
 const issued=new Map<string,string>();let last:{seq:number;id:string;out:string;r:ResolvedEditReceipt}|undefined;
 for(const e of history){const p=e.payload;
  if(e.kind==='model.completed'&&Array.isArray(p.output))for(const x of p.output)if(object(x)&&x.type==='function_call'&&typeof x.call_id==='string'&&typeof x.name==='string')issued.set(x.call_id,x.name);
  if(e.kind!=='tool.result'||typeof p.callId!=='string')continue;const name=issued.get(p.callId);
  if(name==='exec'||name==='edit'){last=undefined;
   if(name==='edit'&&p.status==='applied'&&typeof p.output==='string'){const r=readResolvedReceipt(p);if(r)last={seq:e.seq,id:p.callId,out:p.output,r};}
  }else if(last&&((name==='read'||name==='search')&&p.status!=='ok'||object(p.revisions)&&last.r.files.some(f=>p.revisions&&object(p.revisions)&&Object.hasOwn(p.revisions,f.path)&&p.revisions[f.path]!==f.revision)))last=undefined;
 }
 if(!last||last.r.files.some(f=>f.state!=='applied'||versions[f.path]!==f.revision)||tail.some(i=>i.type==='function_call_output'&&i.call_id===last!.id&&i.output===last!.out))return;
 return last;
}
export function carriedNote(r:ResolvedEditReceipt,tier:CarryTier):JsonObject{
 // Revision values are already in checkpoint. Store no second full hashes, edits, or arguments.
 const files:JsonObject[]=[];for(const f of r.files){const row:JsonObject={path:f.path,lines:f.ranges.slice(0,3).map(x=>x.anchor?[x.startLine,'deletion-anchor']:[x.startLine,x.endLine])};
  if(tier==='sample'&&f.excerpt)row.sample={line:f.excerpt.line,text:f.excerpt.text};
  if(f.omittedRanges||f.ranges.length>3)row.omittedRanges=f.omittedRanges+Math.max(0,f.ranges.length-3);
  if(files.length>=3||Buffer.byteLength(JSON.stringify([...files,row]))>448)break;files.push(row);}
 return {appliedOperations:r.applied,files,...(files.length<r.files.length?{omittedFiles:r.files.length-files.length}:{}),verification:'unverified',basis:'write at listed revisions; not read evidence'};
}
/** One bounded voluntary delay after the first attested applied write. A repeated build
 * without request.sent does not consume that reply; a resumed journal cannot buy another. */
export function awaitFirstPostWrite(history:readonly StoredEvent[]):boolean{
 let first=0,intent=0;const edits=new Set<string>();
 for(const e of history){if(e.kind==='request.sent')intent=e.seq;
  if(!first&&e.kind==='model.completed'&&Array.isArray(e.payload.output))for(const x of e.payload.output)if(object(x)&&x.type==='function_call'&&x.name==='edit'&&typeof x.call_id==='string')edits.add(x.call_id);
  if(!first&&e.kind==='tool.result'&&e.payload.status==='applied'&&typeof e.payload.callId==='string'&&edits.has(e.payload.callId)&&readResolvedReceipt(e.payload))first=e.seq;}
 return first>intent;
}
