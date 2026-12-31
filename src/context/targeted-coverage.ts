import type {JsonObject} from '../contracts/index.js';
import {visibleEditSpans} from './visible-read.js';
import {object} from './sanitize.js';

export type Interval={startLine:number;endLine:number};
export type TargetedGap=Interval&{kind:'open'|'bounded'|'byte';path:string;revision:string;offset?:number};
const line=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=1&&n<=10_000_000;
const ver=(r:unknown):r is string=>typeof r==='string'&&/^[0-9a-f]{64}$/u.test(r);
const path=(p:unknown):p is string=>typeof p==='string'&&p.length>0&&p.length<=1024&&!/[\0\r\n]/u.test(p);
const valid=(i:Interval)=>line(i.startLine)&&line(i.endLine)&&i.endLine>=i.startLine;
export function mergeIntervals(input:readonly Interval[]):Interval[]{
 const out:Interval[]=[];for(const i of input.filter(valid).map(x=>({startLine:x.startLine,endLine:x.endLine})).sort((a,b)=>a.startLine-b.startLine||a.endLine-b.endLine)){
  const last=out.at(-1);if(last&&i.startLine<=last.endLine+1)last.endLine=Math.max(last.endLine,i.endLine);else out.push(i);
 }return out;
}
export function subtractRanges(input:readonly Interval[],known:readonly Interval[]):Interval[]{
 const cover=mergeIntervals(known),out:Interval[]=[];
 for(const x of mergeIntervals(input)){let next=x.startLine;for(const k of cover){if(k.endLine<next)continue;if(k.startLine>x.endLine)break;
  if(k.startLine>next)out.push({startLine:next,endLine:k.startLine-1});next=Math.max(next,k.endLine+1);if(next>x.endLine)break;
 }if(next<=x.endLine)out.push({startLine:next,endLine:x.endLine});}return out;
}
function gaps(v:unknown,revs:unknown):TargetedGap[]{
 if(!Array.isArray(v)||v.length>64||!object(revs))return [];
 const out:TargetedGap[]=[];for(const x of v){
  if(!object(x)||!path(x.path)||!ver(x.revision)||revs[x.path]!==x.revision||!line(x.startLine)||!line(x.endLine)||x.endLine<x.startLine||
   !['open','bounded','byte'].includes(String(x.kind)))continue;
  if(x.kind==='byte'&&(x.startLine!==x.endLine||x.offset!==undefined&&(typeof x.offset!=='number'||!Number.isSafeInteger(x.offset)||x.offset<0)))continue;
  out.push({kind:x.kind as TargetedGap['kind'],path:x.path,revision:x.revision,startLine:x.startLine,endLine:x.endLine,...(x.kind==='byte'&&typeof x.offset==='number'?{offset:x.offset}:{})});
 }return out;
}
/** Older fully emitted read receipts have no structural row-offset array. Only
 * an exact single-range body with an authoritative host header and every expected
 * row qualifies for planning. Actual matched read may prove advisory coverage
 * but edit authorization uses visibleEditSpans exclusively. */
function legacyReadCandidate(p:JsonObject):{path:string;revision:string;startLine:number;endLine:number}[]{
 const d=p.data,e=Array.isArray(p.evidence)&&p.evidence.length===1?p.evidence[0]:undefined;
 if(p.status!=='ok'||p.complete!==true||typeof p.output!=='string'||Buffer.byteLength(p.output)>65536||
  /\[(?:REDACTED|partial|truncated|artifact\s)/iu.test(p.output)||!object(d)||!object(e)||!object(p.revisions)||
  d.presentation!==undefined||d.sourceComplete===false||d.directedDenied===true||d.targetedRequested!==undefined||d.targetedMissing!==undefined||
  d.directedLiteralRanges!==undefined||d.focusedLiteralRanges!==undefined||e.complete!==true||!path(e.path)||!ver(e.revision)||
  p.revisions[e.path]!==e.revision||!line(e.startLine)||!line(e.endLine)||e.endLine<e.startLine||e.endLine-e.startLine>=200||
  d.path!==e.path||d.revision!==e.revision||d.startLine!==e.startLine||d.endLine!==e.endLine||!line(d.totalLines)||d.totalLines<e.endLine||
  (d.format!==undefined&&d.format!=='read-ranges-v1')||
  (d.artifactBytes!==undefined&&d.artifactBytes!==Buffer.byteLength(p.output)))return [];
 if(d.directedReadRanges!==undefined){
  if(!Array.isArray(d.directedReadRanges)||d.directedReadRanges.length!==1)return [];
  const r=d.directedReadRanges[0];if(!object(r)||r.complete!==true||r.path!==e.path||r.revision!==e.revision||r.startLine!==e.startLine||r.endLine!==e.endLine)return [];
 }
 const rows=p.output.split('\n'),header=e.path+' @'+e.revision+' lines '+e.startLine+'-'+e.endLine+' / '+d.totalLines;
 if(rows.length!==e.endLine-e.startLine+2||rows[0]!==header)return [];
 if(d.format===undefined&&!rows.slice(1).every((r,i)=>r.startsWith((e.startLine as number+i)+': ')))return [];
 return [{path:e.path,revision:e.revision,startLine:e.startLine,endLine:e.endLine}];
}
/** Coverage/advisory only. Legacy fallback requires the independently known
 * issued tool name, and never participates in targetedEditEvidence. */
export function visibleCoverageSpans(p:JsonObject,tool?:'read'|'search'){
 const proved=visibleEditSpans(p);return proved.length||tool!=='read'?proved:legacyReadCandidate(p);
}
type Entry={revision:string;literal:Interval[];required:TargetedGap[];pagination:TargetedGap[]};
/** Host-only projected state of revisioned intervals. A known remainder is not an
 * authorization nor a demand to inspect an entire file. Required stays distinct
 * from usable literal coverage. A window reset drops literals, not unresolved
 * same-revision obligations. The controller decides which path is relevant. */
export class TargetedCoverage{
 private entries=new Map<string,Entry>();private overflow=false;
 private observeRevision(p:string,r:string){
  const old=this.entries.get(p);if(old?.revision===r)return old;
  if(!old&&this.entries.size>=1024){this.overflow=true;return;}
  const e:Entry={revision:r,literal:[],required:[],pagination:[]};this.entries.set(p,e);return e;
 }
 private reduce(e:Entry){
  const subtract=(g:TargetedGap)=>subtractRanges([g],e.literal).map(i=>({...g,...i}));
  const reduceKind=(gs:TargetedGap[])=>{
   const out:TargetedGap[]=[];for(const g of gs)for(const x of subtract(g)){
    if(!out.some(y=>y.kind===x.kind&&y.startLine===x.startLine&&y.endLine===x.endLine&&y.offset===x.offset))out.push(x);
   }
   if(out.length>256){this.overflow=true;return [];}return out;
  };
  e.required=reduceKind(e.required);e.pagination=reduceKind(e.pagination);
 }
 private literal(p:JsonObject,allowRevisions:boolean,tool?:'read'|'search'){
  if(allowRevisions&&object(p.revisions))for(const [name,r] of Object.entries(p.revisions))if(path(name)&&ver(r))this.observeRevision(name,r);
  for(const s of visibleCoverageSpans(p,tool)){
   const e=this.entries.get(s.path)??this.observeRevision(s.path,s.revision);
   if(!e||e.revision!==s.revision)continue;
   if(e.literal.length>=4096){this.overflow=true;continue;}
   e.literal=mergeIntervals([...e.literal,s]);this.reduce(e);
  }
 }
 /** Current local emitted receipt is a candidate for the next ordinary body.
  * Caller must discard candidates after a checkpoint or a builder transformation. */
 observe(p:JsonObject,tool:'read'|'search'){
  this.literal(p,true,tool);if(tool!=='read'||!object(p.data)||p.data.directedDenied===true)return;
  const d=p.data,req=gaps(d.targetedRequested,p.revisions);
  for(const g of gaps(d.targetedMissing,p.revisions)){
   const e=this.entries.get(g.path);if(!e||e.revision!==g.revision)continue;
   const explicitlyDemandedByte=g.kind==='byte'&&(!req.length||req.some(q=>q.path===g.path&&q.revision===g.revision&&q.kind!=='open'&&q.startLine<=g.startLine&&q.endLine>=g.endLine));
   if(g.kind==='bounded'||explicitlyDemandedByte)e.required.push(g);else e.pagination.push(g);
   this.reduce(e);
  }
 }
 /** A journal receipt qualifies only after the caller matched its actual input
  * item to the current request. Never accepts old revision over a known new one. */
 restoreVisible(p:JsonObject,tool?:'read'|'search'){this.literal(p,false,tool);}
 checkpoint(){for(const e of this.entries.values())e.literal=[];}
 invalidate(name?:string){if(name===undefined)this.entries.clear();else this.entries.delete(name);}
 paths(){return [...this.entries.keys()];}
 revision(name:string){return this.entries.get(name)?.revision;}
 coverage(name:string):Interval[]{return this.overflow?[]:(this.entries.get(name)?.literal??[]).map(i=>({...i}));}
 hasLiteral(name:string){return this.coverage(name).length>0;}
 required(name?:string):TargetedGap[]{return (name===undefined?[...this.entries.values()]:[this.entries.get(name)]).flatMap(e=>(e?.required??[]).map(g=>({...g}))); }
 pagination(name?:string):TargetedGap[]{return (name===undefined?[...this.entries.values()]:[this.entries.get(name)]).flatMap(e=>(e?.pagination??[]).map(g=>({...g}))); }
}

