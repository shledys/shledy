import type { ContextPolicy,Evidence,JsonObject,PrepareResultMeta,StoredEvent,ToolResult,WireItem } from "../contracts/index.js";
import { object } from "./sanitize.js";

export const defaultContextPolicy:Readonly<ContextPolicy>=Object.freeze({compactLogs:true,dedupVisibleReads:false});
export function contextPolicy(base:Readonly<ContextPolicy>,overrides?:Partial<ContextPolicy>):ContextPolicy{
  for(const [k,v] of Object.entries(overrides??{}))if((k!=="adaptive"&&!Object.hasOwn(defaultContextPolicy,k))||typeof v!=="boolean")throw new Error("INVALID_CONTEXT_POLICY");
  return {...base,...overrides};
}
const exact=(a:Evidence,b:Evidence)=>a.complete===true&&b.complete===true&&
  a.path===b.path&&a.revision===b.revision&&a.startLine===b.startLine&&a.endLine===b.endLine;
function key(e:Evidence){return JSON.stringify([e.path,e.revision,e.startLine,e.endLine]);}
export function mayReference(r:ToolResult,m:PrepareResultMeta):boolean{
  if(m.toolName!=="read"||m.forceFull||r.status!=="ok"||!r.complete||r.evidence?.length!==1||!m.visible?.length)return false;
  const e=r.evidence[0]!;
  return !!e.path&&!!e.revision&&e.complete===true&&Number.isSafeInteger(e.startLine)&&e.startLine>0&&
    Number.isSafeInteger(e.endLine)&&e.endLine>=e.startLine&&r.revisions?.[e.path]===e.revision&&m.visible.some(x=>exact(e,x));
}
/** The memory ledger supplies visibility, but a matching range alone is not proof that this exact
 * result was delivered. Require an earlier *literal*, acknowledged read in this committed window.
 * A failed/incomplete round, pointer, altered diagnostic, other worktree/session/window, or
 * interrupted/unissued current call is never used. Never rewrite a sent item. */
export function referenceIfConfirmed(events:readonly StoredEvent[],r:ToolResult,m:PrepareResultMeta,currentLiteral:(callId:string)=>boolean,adaptive=false):ToolResult{
  if(!mayReference(r,m))return r;
  const branch=events.filter(e=>e.sessionId===m.scope.sessionId&&e.branchId===m.scope.branchId);
  // Production has one pinned workspace per session/branch. Legacy unbound
  // fixture sessions are namespaced by their caller's in-process project key.
  const workspace=branch.find(e=>e.kind==="session.start")?.payload.workspace;
  if(workspace!==undefined&&(!object(workspace)||typeof workspace.id!=="string"||m.projectId!==workspace.id))return r;
  const window=branch.at(-1)?.windowId;if(window!==m.scope.windowId)return r;
  const ev=r.evidence![0]!,lookup=key(ev);
  const readCalls=new Map<string,string>();const closed=new Set<string>();
  const affirmed=new Set<string>();let exactLater=false,priorRetrieval=false;
  const sent=new Map<string,string>();let prior:string|undefined,ack:string|undefined;
  for(const e of branch){
    if(e.windowId!==window)continue;
    const p=e.payload;
    if(e.kind==="request.sent"&&typeof p.prefixDigest==="string"&&/^[0-9a-f]{64}$/.test(p.prefixDigest)&&typeof p.inputCount==="number"&&p.inputCount>0){
      if(prior)sent.set(e.turnId,prior);
    }else if(e.kind==="model.failed"){
      sent.delete(e.turnId);
    }else if(e.kind==="model.completed"){
      const echoed=sent.get(e.turnId);if(echoed){ack=echoed;if(adaptive)affirmed.add(echoed);}sent.delete(e.turnId);
      for(const x of p.output as WireItem[]){
        if(x.type!=="function_call")continue;
        if(x.name==="read"&&typeof x.call_id==="string")readCalls.set(x.call_id,e.turnId);
        if(!adaptive||!["edit","read","read_artifact"].includes(String(x.name))||typeof x.arguments!=="string")continue;
        // Only already committed calls in the current window. An explicit retrieval
        // is evidence of demand, even if it failed; an edit cannot rely on a guess.
        let a:unknown;try{a=JSON.parse(x.arguments);}catch{exactLater=true;continue;}if(!object(a))continue;
        if(x.name==="read_artifact"&&a.artifactId===r.data?.artifactId)priorRetrieval=true;
        if(x.name==="read"&&a.path===ev.path&&a.forceFull===true)exactLater=true;
        if(x.name==="edit"&&(!Array.isArray(a.operations)||a.operations.some(op=>!object(op)||op.path===ev.path)))exactLater=true;
      }
    }else if(e.kind==="tool.result"&&typeof p.callId==="string"){
      closed.add(p.callId);
      if(!currentLiteral(p.callId)||!readCalls.has(p.callId)||p.status!=="ok"||p.complete!==true||p.output!==r.output||!object(p.data)||p.data.artifactId!==r.data?.artifactId||
         !Array.isArray(p.evidence)||p.evidence.length!==1)continue;
      const previous=p.evidence[0];if(object(previous)&&previous.complete===true&&key(previous as unknown as Evidence)===lookup)prior=p.callId;
    }
  }
  if(!ack||closed.has(r.callId)||readCalls.get(r.callId)!==m.scope.turnId)return r;
  const id=String(r.data?.artifactId);
  const pointer="[Same exact range as call "+ack+". Full text: read_artifact "+id+" or read with forceFull=true.]";
  const saved=Buffer.byteLength(r.output)-Buffer.byteLength(pointer);
  if(adaptive){
    const rawBytes=Buffer.byteLength(r.output,"utf8"),pages=Math.max(1,Math.ceil(rawBytes/16384));
    // Recovery re-serializes at least the literal, a read_artifact pair per page
    // and another round; this is a local lower-cost proxy, never a quota estimate.
    const encodedGain=Buffer.byteLength(JSON.stringify(r.output))-Buffer.byteLength(JSON.stringify(pointer));
    const recoveryProxy=rawBytes+pages*512;
    const diagnostic=/(?:^|\n)\s*(?:\d+:\s*)?(?:not ok\b|(?:[\w.]*Error|error|fatal|exception)[:\s]|FAIL(?:ED)?\b|@@ |diff --git |[✖✗]\s)|\b[\w./-]+\.(?:[cm]?[jt]sx?|py|rs|go|c(?:pp)?):\d+(?::\d+)?\b/im.test(r.output);
    if(rawBytes<1536||affirmed.size<1+pages||priorRetrieval||exactLater||diagnostic||encodedGain<=0||affirmed.size*encodedGain<recoveryProxy)return r;
  }
  if(saved<=0)return r; // A pointer larger than the literal is a regression even without a follow-up.
  return {...r,output:pointer,complete:false,evidence:[],data:{...r.data,presentation:"visible-reference",previousCallId:ack,omittedUtf8Bytes:saved}};
}

const artifactIdOK=(x:unknown):x is string=>typeof x==="string"&&/^art_[0-9a-f]{64}$/.test(x);
function safeRange(e:Evidence|undefined):e is Evidence{
  return !!e&&e.complete===true&&!!e.path&&!!e.revision&&Number.isSafeInteger(e.startLine)&&Number.isSafeInteger(e.endLine)&&e.startLine>0&&e.endLine>=e.startLine;
}
type Numbered={header:string;rows:string[];total:number};
function numbered(text:string,e:Evidence):Numbered|null{
  // Accept only the exact readTool encoding, not arbitrary text containing line numbers.
  // Splitting on LF retains literal CR, tabs, BOM and multibyte content inside rows.
  const [header,...rows]=text.split("\n"),prefix=e.path+" @"+e.revision+" lines "+e.startLine+"-"+e.endLine+" / ";
  if(!header?.startsWith(prefix)||rows.length!==e.endLine-e.startLine+1||rows.length>200)return null;
  const total=Number(header.slice(prefix.length));if(!Number.isSafeInteger(total)||total<e.endLine||header!==prefix+total)return null;
  return rows.every((line,i)=>line.startsWith((e.startLine+i)+": "))?{header,rows,total}:null;
}
type ReadWitness={seq:number;id:string;ev:Evidence;text:string;artifact:string};
/** Opt-in Stage 7: the fresh tool read still runs. Reduce only copies of literal bytes
 * acknowledged by a later successful model turn in this process, project, branch and window.
 * The memory ledger independently bounds fresh visible ranges. A matching revision alone
 * is insufficient. No journal content is modified and no model call is performed here. */
export function stage7ReadReference(events:readonly StoredEvent[],r:ToolResult,m:PrepareResultMeta,currentLiteral:(id:string)=>boolean,verifiedExisting:boolean):ToolResult{
  const ev=r.evidence?.[0],art=r.data?.artifactId;
  const strict=m.cachePolicy==="efficient";
  if(!strict&&m.cachePolicy!=="adaptive"||m.toolName!=="read"||m.forceFull||r.status!=="ok"||!r.complete||r.evidence?.length!==1||!safeRange(ev)||!artifactIdOK(art)||r.revisions?.[ev.path]!==ev.revision)return r;
  const vis=(m.visible??[]).filter(x=>safeRange(x)&&x.path===ev.path&&x.revision===ev.revision);
  if(!vis.length)return r;
  const history=events.filter(x=>x.sessionId===m.scope.sessionId&&x.branchId===m.scope.branchId);
  const ws=history.find(x=>x.kind==="session.start")?.payload.workspace;
  if(!object(ws)||typeof ws.id!=="string"||ws.id!==m.projectId||history.at(-1)?.windowId!==m.scope.windowId)return r;
  // Efficient offers an unnumbered LF-normalized body under the same exact range
  // header. Only a full, byte-identical range can be referenced in this mode.
  if(strict&&(!verifiedExisting||!vis.some(v=>exact(v,ev))))return r;
  const parse=(s:string,e:Evidence):Numbered|null=>{
   if(!strict)return numbered(s,e);const [header,...rows]=s.split("\n"),prefix=e.path+" @"+e.revision+" lines "+e.startLine+"-"+e.endLine+" / ";
   if(!header?.startsWith(prefix)||rows.length!==e.endLine-e.startLine+1||rows.length>200)return null;
   const total=Number(header.slice(prefix.length));return Number.isSafeInteger(total)&&total>=e.endLine&&header===prefix+total?{header,rows,total}:null;
  };
  const fresh=parse(r.output,ev);if(!fresh)return r;
  const mutationCalls=new Set<string>();
  const reads=new Map<string,{turn:string;path:string}>(),closed=new Set<string>(),sent=new Map<string,number>();
  const candidates:ReadWitness[]=[];let ackBefore=0;let wantsFull=false;
  for(const x of history){
    if(x.windowId!==m.scope.windowId)continue;
    const p=x.payload;
    if(x.kind==="request.sent"&&typeof p.prefixDigest==="string"&&/^[0-9a-f]{64}$/.test(p.prefixDigest)&&typeof p.inputCount==="number"&&p.inputCount>0){
      sent.set(x.turnId,x.seq);
    }else if(x.kind==="model.failed"){
      sent.delete(x.turnId);
    }else if(x.kind==="model.completed"){
      ackBefore=Math.max(ackBefore,sent.get(x.turnId)??0);sent.delete(x.turnId);
      for(const item of p.output as WireItem[]){
        if(item.type!=="function_call"||typeof item.call_id!=="string")continue;
        let args:unknown;try{args=typeof item.arguments==="string"?JSON.parse(item.arguments):null;}catch{args=null;}
        if(item.name==="read"&&object(args)&&typeof args.path==="string"){
          reads.set(item.call_id,{turn:x.turnId,path:args.path});
          if(args.path===ev.path&&args.forceFull===true)wantsFull=true;
        }else if(item.name==="exec"||item.name==="edit"&&(!object(args)||!Array.isArray(args.operations)||args.operations.some(op=>!object(op)||op.path===ev.path))){
          // Even a no-op edit is no proof of continued visibility under the mutation boundary.
          candidates.length=0;if(strict)mutationCalls.add(item.call_id);
        }else if(item.name==="read_artifact"&&object(args)&&candidates.some(c=>c.artifact===args.artifactId)){
          wantsFull=true;
        }
      }
    }else if(x.kind==="tool.result"&&typeof p.callId==="string"){
      closed.add(p.callId);
      if(strict&&mutationCalls.has(p.callId)){candidates.length=0;continue;}
      if(reads.get(p.callId)?.path!==ev.path)continue;
      if(object(p.data)&&(p.data.presentation==="visible-reference"||p.data.presentation==="visible-overlap"))continue;
      if(p.status!=="ok"||p.complete!==true||!Array.isArray(p.evidence)||p.evidence.length!==1||!object(p.evidence[0])){candidates.length=0;continue;}
      const previous=p.evidence[0] as unknown as Evidence;
      if(!safeRange(previous)||previous.path!==ev.path||previous.revision!==ev.revision||!object(p.revisions)||p.revisions[ev.path]!==ev.revision){candidates.length=0;continue;}
      if(!currentLiteral(p.callId)||!object(p.data)||!artifactIdOK(p.data.artifactId)||typeof p.output!=="string")continue;
      candidates.push({seq:x.seq,id:p.callId,ev:previous,text:p.output,artifact:p.data.artifactId});
      if(candidates.length>64)candidates.shift(); // dropping evidence can only force a full literal
    }
  }
  if(wantsFull||closed.has(r.callId)||reads.get(r.callId)?.turn!==m.scope.turnId||reads.get(r.callId)?.path!==ev.path)return r;
  let best:{shown:string;w:ReadWitness;same:boolean}|undefined,bestSize=Buffer.byteLength(r.output);
  for(const c of candidates){
    if(c.seq>=ackBefore||!currentLiteral(c.id))continue;
    if(c.artifact===art&&!verifiedExisting)continue; // missing or damaged exact artifact was just repaired
    if(strict&&(!exact(c.ev,ev)||c.text!==r.output||c.artifact!==art))continue;
    const old=parse(c.text,c.ev);if(!old||old.total!==fresh.total)continue;
    const lo=Math.max(c.ev.startLine,ev.startLine),hi=Math.min(c.ev.endLine,ev.endLine);if(lo>hi)continue;
    // Prove the *entire* intersection matches; don't salvage individual coincidental lines.
    if(!fresh.rows.slice(lo-ev.startLine,hi-ev.startLine+1).every((line,i)=>line===old.rows[lo+i-c.ev.startLine]))continue;
    for(const v of vis){
      const a=Math.max(v.startLine,lo),b=Math.min(v.endLine,hi);if(a>b)continue;
      const same=a===ev.startLine&&b===ev.endLine;if(strict&&!same)continue;
      const notice="[Lines "+a+"-"+b+" already visible in call "+c.id+" at this revision; read with forceFull=true for the literal.]";
      const parts=[fresh.header,...fresh.rows.slice(0,a-ev.startLine),notice,...fresh.rows.slice(b-ev.startLine+1)];
      const shown=parts.join("\n"),size=Buffer.byteLength(shown);
      if(size>=bestSize||Buffer.byteLength(JSON.stringify(shown))>=Buffer.byteLength(JSON.stringify(r.output)))continue;
      best={shown,w:c,same};bestSize=size;
    }
  }
  if(!best)return r;
  return {...r,output:best.shown,complete:false,evidence:[],data:{...r.data,presentation:best.same?"visible-reference":"visible-overlap",previousCallId:best.w.id,
    referenceArtifactId:best.w.artifact,omittedUtf8Bytes:Buffer.byteLength(r.output)-bestSize,
    [strict?"stage8ResultBytes":"stage7ResultBytes"]:{unit:"utf8-bytes",captured:Buffer.byteLength(r.output),sent:bestSize}}};
}


/** Extract only host-indexed literal rows from a durable, actually sent receipt.
 * The caller must additionally match the identical function_call_output in the
 * acknowledged wire request and its branch/window. Do not call on raw captures,
 * read_artifact, pointers, or guessed ranges. This is not a write permit. */
export type VisibleEditSpan={path:string;revision:string;startLine:number;endLine:number;text:string};
export function visibleEditSpans(p:JsonObject):VisibleEditSpan[]{
 return indexedSpans(p);
}
function indexedSpans(p:JsonObject,offsets?:number[]):VisibleEditSpan[]{
 const d=p.data,es=p.evidence,revs=p.revisions,body=p.output;
 if(!object(d)||!Array.isArray(es)||es.length===0||es.length>200||!object(revs)||typeof body!=='string'||Buffer.byteLength(body)>65536||
   (p.status!=='ok'&&p.status!=='error')||d.directedDenied===true||d.presentation==='visible-reference')return [];
 const format=d.format;
 if(format!=='read-ranges-v1'&&format!=='search-ranges-v1')return [];
 const rows=body.split('\n'),overlap=d.presentation==='visible-overlap';
 if(d.presentation!==undefined&&!overlap||overlap&&format!=='read-ranges-v1')return [];
 const spans=overlap?d.focusedLiteralRanges:d.directedLiteralRanges;
 // The focused evidence-off control and earlier pre-metadata reads may still
 // prove one fully displayed raw range. Never scan for header lookalikes.
 const legacy=spans===undefined&&!overlap&&format==='read-ranges-v1'&&es.length===1&&p.complete===true&&d.sourceComplete===true;
 if(!legacy&&(!Array.isArray(spans)||spans.length!==es.length))return [];
 const out:VisibleEditSpan[]=[];let endOffset=-1;
 for(let i=0;i<es.length;i++){
  const e=es[i];if(!object(e)||e.complete!==true||typeof e.path!=='string'||typeof e.revision!=='string'||!/^[a-f0-9]{64}$/u.test(e.revision)||
    revs[e.path]!==e.revision||typeof e.startLine!=='number'||typeof e.endLine!=='number'||!Number.isSafeInteger(e.startLine)||!Number.isSafeInteger(e.endLine)||e.startLine<1||e.endLine<e.startLine||e.endLine-e.startLine>=400)return [];
  const s=legacy?{rowOffset:1,startLine:e.startLine,endLine:e.endLine}:Array.isArray(spans)?spans[i]:null;
  if(!object(s)||s.startLine!==e.startLine||s.endLine!==e.endLine||(!overlap&&!legacy&&(s.path!==e.path||s.revision!==e.revision))||
    typeof s.rowOffset!=='number'||!Number.isSafeInteger(s.rowOffset)||s.rowOffset<1||s.rowOffset-1<=endOffset)return [];
  const a=s.rowOffset,b=a+e.endLine-e.startLine;if(b>=rows.length)return [];endOffset=b;
  const marker=rows[a-1]!;
  if(overlap){if(marker!=='[literal '+e.startLine+'-'+e.endLine+']')return [];}
  else if(format==='search-ranges-v1'){
   if(marker!=='L'+e.startLine+'-'+e.endLine)return [];
   const prefix=e.path+' @'+e.revision+' / ';
   if(!rows.slice(0,a-1).some(x=>x.startsWith(prefix)&&/^\d+ lines$/u.test(x.slice(prefix.length))))return [];
  }else{
   const prefix=e.path+' @'+e.revision+' lines '+e.startLine+'-'+e.endLine+' / ';
   if(!marker.startsWith(prefix)||!/^\d+$/u.test(marker.slice(prefix.length))||Number(marker.slice(prefix.length))<e.endLine||legacy&&rows.length!==b+1)return [];
  }
  const literal=rows.slice(a,b+1);
  if(literal.some(row=>row.includes('[REDACTED]')))continue;
  if(d.numberedSource===true){
   const stride=d.labelStride??1;
   if(stride!==1&&stride!==2&&stride!==4)return [];
   for(let j=0;j<literal.length;j++){
    if(!labelRow(e.startLine+j,e.startLine,e.endLine,stride)){
     if(/^\d+\|/u.test(literal[j]!))return [];
     continue;
    }
    const prefix=(e.startLine+j)+'|';
    if(!literal[j]!.startsWith(prefix))return [];
    literal[j]=literal[j]!.slice(prefix.length);
   }
  }
  const text=literal.join('\n');
  offsets?.push(a);
  out.push({path:e.path,revision:e.revision,startLine:e.startLine,endLine:e.endLine,text});
 }
 return out;
}
// Label only structural source spans. Never infer line numbers from file contents.
function labelRow(n:number,start:number,end:number,stride:number):boolean{
 return end-start<16||n===start||n===end||n%stride===0;
}
export function numberVisibleLines(p:JsonObject,stride:1|2|4=1):void{
 if(!object(p.data)||p.data.numberedSource!==undefined||typeof p.output!=='string')return;
 const offsets:number[]=[],spans=indexedSpans(p,offsets);
 if(!spans.length)return;
 const rows=p.output.split('\n');
 // Never create ambiguous labels from text that already looks numbered.
 if(stride!==1&&spans.some(s=>/^\d+\|/mu.test(s.text)))stride=1;
 for(const [i,span] of spans.entries()){
  for(let n=span.startLine;n<=span.endLine;n++){
   const k=offsets[i]!+n-span.startLine;
   if(labelRow(n,span.startLine,span.endLine,stride))rows[k]=n+'|'+rows[k];
  }
 }
 const numbered=rows.join('\n');
 if(Buffer.byteLength(numbered)>65536)return;
 p.output=numbered;
 p.data={...p.data,numberedSource:true,...(stride===1?{}:{labelStride:stride})};
}
/** Legacy exact single-receipt view: preserve directed semantics and wire shape. */
export function visibleEditLiterals(p:JsonObject):{path:string;revision:string;text:string}[]{return visibleEditSpans(p).map(({path,revision,text})=>({path,revision,text}));}
