import {measureStage14} from './stage14-wire.js';
import {bucket,isParameter,localizeWire,newMarks,type InputMark,type Stage12Marks} from '../metrics/stage12-localization.js';
import {policyFeatures} from '../contracts/cache-policy.js';
import {compareTopology,type ApiCacheBoundaryObservation,type InputTopology,type Position,type RoleKind} from '../metrics/cache-boundaries.js';
import {FOCUSED_ACTION_NOTE,DIRECTED_EDIT_NOTE,DIRECTED_EVIDENCE_NOTE,DIRECTED_FINISH_NOTE} from '../context/history-marker.js';
import {fixedNoteItem,type FocusedWire} from '../metrics/focused-wire.js';
import {projectUsage} from '../metrics/usage.js';
import type {WireCause,InputKind,WireShapeV1} from './wire-shape.js';
import {createHmac,randomBytes} from 'node:crypto';
import type {CacheObservationV1,CacheRoutingObservation,PreparedRequest,RawUsage} from '../contracts/index.js';

/**
 * Diagnostics observe the already serialized, sendable JSON; no model call, second
 * request, persistent digest, raw content, header or per-project key. Compare complete
 * ordered logical atoms (never count coincidental shared punctuation in HTTP JSON).
 * Settings and tools count their key:value substrings; input counts each item value.
 * JSON outer braces, "input":[], and separators between atoms are not counted.
 * These are local UTF-8 bytes, NOT the model's rendered prompt or server cache tokens.
 */
type Atom={tag:string;bytes:number;syntax?:string};
type Snapshot={marks?:Stage12Marks;settings:Atom[];prefixSettings:Atom[];topInstructions?:Atom;topology:InputTopology;tools:Atom[];input:Atom[];developers:number;wire:Atom[];inputKinds:InputKind[];wireBytes:number;noteOnWire:boolean;directedNoteOnWire:boolean;keyTag?:string;headerTag?:string};
type Prior={snap:Snapshot;window:string;branch:string;sequence:number;startedAt?:number;endedAt?:number};
type Diff={commonPrefixBytes:number;newBytes:number};
const MAX_SESSIONS=32,MAX_ITEMS=8192;
function bad():never{throw Error('CACHE_DIAGNOSTIC_SHAPE');}
// This scanner sees only minified JSON produced by serializeResponsesRequest. Skip
// complete values without materializing a parallel object tree, even for long logs.
function endString(s:string,p:number):number {
 for(let i=p+1;i<s.length;++i){const c=s.charCodeAt(i);if(c===92)++i;else if(c===34)return i+1;}return bad();
}
function endValue(s:string,p:number):number {
 const c=s.charCodeAt(p);if(c===34)return endString(s,p);
 if(c===91||c===123){let depth=1;
  for(let i=p+1;i<s.length;i++){const x=s.charCodeAt(i);
   if(x===34){i=endString(s,i)-1;continue;}if(x===123||x===91)depth++;else if((x===125||x===93)&&!--depth)return i+1;
  }return bad();
 }
 let i=p;while(i<s.length&&!',]}'.includes(s[i]!))i++;if(i===p)return bad();return i;
}
type FieldVisitor=(key:string,keyStart:number,valueStart:number,valueEnd:number)=>void;
function fields(s:string,start:number,end:number,visit:FieldVisitor):void {
 if(s[start]!=='{'||s[end-1]!=='}')bad();
 for(let p=start+1;p<end-1;){
  if(s[p]!=='"')bad();const k=endString(s,p);if(s[k]!==':')bad();const a=k+1,b=endValue(s,a);
  if(b>end-1)bad();visit(s.slice(p+1,k-1),p,a,b);
  if(b===end-1)break;if(s[b]!==',')bad();p=b+1;
 }
}
function inputKind(s:string,a:number,b:number):InputKind{
 let message=false,developer=false,toolResult=false;
 fields(s,a,b,(k,_p,l,r)=>{if(r-l>40)return;if(k==='type'){const v=s.slice(l,r);message=v==='"message"';toolResult=v==='"function_call_output"';}if(k==='role')developer=s.slice(l,r)==='"developer"';});
 return message&&developer?'instructions':toolResult?'tool-result':'history';
}
/** Inspect only known role/type and bounded marker objects, never retain body text.
 * Implicit message syntax can omit type; explicit marks on supported input_text
 * blocks are counted as structural possibilities, not requests to enable them. */
function itemTopology(s:string,a:number,b:number,item:number,onMarker?:(item:number,block:number,start:number,end:number)=>void):{kind:RoleKind;explicit:Position[]}{
 let type:string|undefined,role:string|undefined,content:[number,number]|undefined;
 fields(s,a,b,(k,_p,l,r)=>{
  if((k==='type'||k==='role')&&r-l<=60){const value:unknown=JSON.parse(s.slice(l,r));if(typeof value==='string'){if(k==='type')type=value;else role=value;}}
  if(k==='content')content=[l,r];
 });
 const kind:RoleKind=type==='function_call_output'?'tool-result':type==='function_call'?'tool-call':type==='reasoning'?'reasoning':
  (type==='message'||type===undefined)&&role==='developer'?'developer':(type==='message'||type===undefined)&&role==='user'?'user':(type==='message'||type===undefined)&&role==='assistant'?'assistant':'other';
 const explicit:Position[]=[];
 if(content&&(kind==='developer'||kind==='user'||kind==='assistant')&&s[content[0]]==='['){
  let index=0;const [begin,end]=content;
  for(let pos=begin+1;pos<end-1;){const stop=endValue(s,pos);index++;if(index>8192)bad();if(s[pos]==='{'){
   let text=false,mark=false;fields(s,pos,stop,(k,_p,l,r)=>{
    if(k==='type')text=s.slice(l,r)==='"input_text"';
    if(k==='prompt_cache_breakpoint')onMarker?.(item,index,l,r);
    if(k==='prompt_cache_breakpoint'&&r-l<=256){const v:unknown=JSON.parse(s.slice(l,r));mark=!!v&&typeof v==='object'&&!Array.isArray(v)&&(v as {mode?:unknown}).mode==='explicit';}
   });
   if(text&&mark)explicit.push({item,block:stop===end-1?null:index,kind:'explicit'});
  }if(stop===end-1)break;if(s[stop]!==',')bad();pos=stop+1;}
 }
 return {kind,explicit};
}
// Only public fixed punctuation/field names can occupy a syntax atom. Request content never does.
const literals=new Map<string,Atom>(['{','}',',',']','"input":[','"model":','"tools":','"reasoning":','"include":','"store":','"stream":'].map(s=>[s,{tag:'syntax:'+s,bytes:s.length,syntax:s}]));
const literal=(s:string)=>literals.get(s)!;
const DIRECTED_NOTES=[DIRECTED_EDIT_NOTE,DIRECTED_EVIDENCE_NOTE,DIRECTED_FINISH_NOTE];
function fingerprint(s:string,key:Buffer,sessionHeader?:string,details=false,headerKnown=true):Snapshot {
 const out:Snapshot={settings:[],prefixSettings:[],topology:{roles:[],explicit:[],mode:'implicit',guideModel:false},tools:[],input:[],developers:0,wire:[literal('{')],inputKinds:[],wireBytes:Buffer.byteLength(s),noteOnWire:false,directedNoteOnWire:false,...(sessionHeader!==undefined?{headerTag:createHmac('sha256',key).update(sessionHeader).digest('base64url')}: {})};
 const marks=details?newMarks(headerKnown):undefined;
 if(marks){out.marks=marks;if(out.headerTag)marks.params.session_id=out.headerTag;}
 const tag=(v:string)=>createHmac('sha256',key).update(v).digest('base64url');
 const atom=(l:number,r:number):Atom=>{const fragment=s.slice(l,r);return {tag:createHmac('sha256',key).update(fragment).digest('base64url'),bytes:Buffer.byteLength(fragment)};};
 let comma=false;
 fields(s,0,s.length,(name,ks,a,b)=>{
  if(comma)out.wire.push(literal(','));comma=true;
  if(name==='input'){
   if(s[a]!=='['||s[b-1]!==']')bad();out.wire.push(literal('"input":['));
   for(let p=a+1;p<b-1;){
    if(out.input.length>=MAX_ITEMS)throw Error('CACHE_DIAGNOSTIC_LIMIT');
    const end=endValue(s,p);if(end>b-1)bad();const v=inputKind(s,p,end);
    if(v==='instructions'&&out.developers===out.input.length)out.developers++;
    const itemShape=itemTopology(s,p,end,out.input.length+1,marks?(item,block,l,r)=>{marks.params.prompt_cache_breakpoint=tag((marks.params.prompt_cache_breakpoint??'')+item+':'+block+':'+s.slice(l,r));}:undefined);
    if(marks){
     const fm:InputMark={};fields(s,p,end,(name,ks,_a,b)=>{const k=bucket(name),v=tag(s.slice(ks,b));fm[k]=fm[k]?tag(fm[k]!+v):v;});marks.items.push(fm);
    }out.topology.roles.push(itemShape.kind);out.topology.explicit.push(...itemShape.explicit);if(out.topology.explicit.length>8192)bad();
    // The marker is a fixed short, locally authored value. At most parse bounded candidates.
    if(!out.noteOnWire&&end-p<=1024&&s.slice(p,end).includes(FOCUSED_ACTION_NOTE))
     out.noteOnWire=fixedNoteItem(JSON.parse(s.slice(p,end)),FOCUSED_ACTION_NOTE);
    if(!out.directedNoteOnWire&&end-p<=1024&&DIRECTED_NOTES.some(x=>s.slice(p,end).includes(x)))out.directedNoteOnWire=DIRECTED_NOTES.some(x=>fixedNoteItem(JSON.parse(s.slice(p,end)),x));
    if(p>a+1)out.wire.push(literal(','));const item=atom(p,end);out.input.push(item);out.inputKinds.push(v);out.wire.push(item);
    if(end===b-1)break;if(s[end]!==',')bad();p=end+1;
   }out.wire.push(literal(']'));
  }else{
   const field=atom(ks,b);
   if(marks){
    if(isParameter(name)&&name!=='session_id'&&name!=='prompt_cache_options_mode')marks.params[name]=field.tag;
    if(name==='tools'){
     if(b-a>1024*1024)bad();
     const table:unknown=JSON.parse(s.slice(a,b));if(!Array.isArray(table)||table.length>8192)bad();
     const put=(x:unknown,ns:string)=>{if(!x||typeof x!=='object'||Array.isArray(x))bad();const t=x as Record<string,unknown>;
      if(marks.toolOrder.length>=8192)bad();marks.toolOrder.push(tag(JSON.stringify([ns,typeof t.type==='string'?t.type:null,typeof t.name==='string'?t.name:null])));
      // Namespace metadata and its members each occupy one ordinal. Exclude the
      // child collection from its parent mark so a child mutation is not attributed to the namespace.
      const own=t.type==='namespace'?Object.fromEntries(Object.entries(t).filter(([k])=>k!=='tools')):t;
      marks.toolAtoms.push(tag(JSON.stringify([ns,own])));};
     for(const t of table){put(t,'');if(t?.type==='namespace'){if(!Array.isArray(t.tools))bad();for(const f of t.tools)put(f,t.name);}}
    }
   }
   if(name==='prompt_cache_key')out.keyTag=field.tag;(name==='tools'?out.tools:out.settings).push(field);
   if(name==='model')out.topology.guideModel=s.slice(a,b)==='"gpt-6.2-sol"';
   if(name==='instructions')out.topInstructions=atom(a,b);
   if(name==='prompt_cache_options'){
    if(b-a>4096)bad();const v:unknown=JSON.parse(s.slice(a,b));
    if(v===null){out.topology.mode='implicit';}
    else if(v&&typeof v==='object'&&!Array.isArray(v)){const mode=(v as {mode?:unknown}).mode;if(marks&&mode!==undefined)marks.params.prompt_cache_options_mode=tag(JSON.stringify(mode));if(mode==='implicit'||mode==='explicit')out.topology.mode=mode;else if(mode!==undefined&&mode!==null)bad();
     // Diagnose the mode independently; conservatively include other options in settings.
     if(Object.keys(v).some(x=>x!=='mode'))out.prefixSettings.push(field);
    }else bad();
   }else if(!['tools','instructions','prompt_cache_key'].includes(name))out.prefixSettings.push(field);
   const label=literals.get('"'+name+'":');
   // Use the keyed field tag to compare its value *after* matching its known label. One hash per original field.
   if(label)out.wire.push(label,{tag:field.tag,bytes:field.bytes-label.bytes});else out.wire.push(field);
  }
 });out.wire.push(literal('}'));return out;
}
function physical(a:Snapshot,b:Snapshot){
 let lo=0,hi=0;const n=commonCount(a.wire,b.wire);for(let i=0;i<n;i++)lo+=a.wire[i]!.bytes;
 const x=a.wire[n],y=b.wire[n];
 if(!x||!y)hi=lo;
 else if(x.syntax!==undefined&&y.syntax!==undefined){
  // Delimiters are actual ASCII transport bytes. On append the old ']' and new ',' disagree here.
  let j=0;while(j<x.syntax.length&&j<y.syntax.length&&x.syntax[j]===y.syntax[j])j++;lo+=j;hi=lo;
 }else{
  // Whole JSON values from the serializer: no payload bytes are retained for a finer comparison.
  // Trim the upper bound to the first unequal atom, not the entire remaining document.
  hi=Math.min(a.wireBytes,b.wireBytes,lo+Math.min(x.bytes,y.bytes));
 }
 return {jsonPrefixLowerBytes:lo,jsonPrefixUpperBytes:hi,jsonPrefixBytes:lo===hi?lo:null};
}
/** Pair equal FULL input item atoms with the immediately previous physical request as a multiset:
 * count repetitions even after an insertion/reorder, but never match one old item twice. */
function focused(s:Snapshot,old:Snapshot|undefined,first:boolean,prev:Prior|undefined,req:PreparedRequest):FocusedWire{
 const inputBytes=s.input.reduce((n,x)=>n+x.bytes,0),envelopeBytes=s.wireBytes-inputBytes;
 const directed=policyFeatures(req.cachePolicy).directed,notes=directed?DIRECTED_NOTES:[FOCUSED_ACTION_NOTE];
 const noteOnWire=directed?s.directedNoteOnWire:s.noteOnWire,newNoteOnWire=noteOnWire&&!!req.includedOptional?.some(x=>notes.some(n=>fixedNoteItem(x,n)));
 const instructionsStable=old?same(s.input.filter((_,i)=>s.inputKinds[i]==='instructions'),old.input.filter((_,i)=>old.inputKinds[i]==='instructions')):null;
 const windowChanged=prev&&prev.branch===req.scope.branchId?prev.window!==req.scope.windowId:first?false:null;
 const base={inputBytes,envelopeBytes,noteOnWire,newNoteOnWire,instructionsStable,windowChanged,...(directed?{baseInstructionsStable:old?same(s.input.slice(0,s.developers),old.input.slice(0,old.developers)):null}:{})};
 if(!old&&!first)return {...base,repeatedInputBytes:null,newInputBytes:null,repeatedInputItems:null,repeatedResultItems:null,newResultItems:null,repeatedResultBytes:null,newResultBytes:null};
 const prior=new Map<string,number>();for(const a of old?.input??[])prior.set(a.tag,(prior.get(a.tag)??0)+1);
 let repeatedInputBytes=0,repeatedInputItems=0,newResultItems=0,repeatedResultItems=0,newResultBytes=0,repeatedResultBytes=0;
 for(const [i,a] of s.input.entries()){const count=prior.get(a.tag)??0,tool=s.inputKinds[i]==='tool-result';
  if(count){prior.set(a.tag,count-1);repeatedInputBytes+=a.bytes;repeatedInputItems++;if(tool){repeatedResultItems++;repeatedResultBytes+=a.bytes;}}
  else if(tool){newResultItems++;newResultBytes+=a.bytes;}}
 return {...base,repeatedInputBytes,newInputBytes:inputBytes-repeatedInputBytes,repeatedInputItems,repeatedResultItems,newResultItems,repeatedResultBytes,newResultBytes};
}
function apiBoundary(s:Snapshot,old?:Snapshot,reason:'capacity'|'economy'|null=null):ApiCacheBoundaryObservation|undefined{
 const k=old?commonCount(s.input,old.input):0;
 return compareTopology(s.topology,old?.topology,old?{commonInputItems:k,commonInputItemBytes:s.input.slice(0,k).reduce((n,v)=>n+v.bytes,0),
  prefixSettingsStable:same(s.prefixSettings,old.prefixSettings),toolsStable:same(s.tools,old.tools),
  topLevelInstructionsStable:s.topInstructions?.tag===old.topInstructions?.tag}:undefined,
  {present:s.topInstructions!==undefined,bytes:s.topInstructions?.bytes??0},reason);
}
/** Local analysis for paired *minified* actual serializer bodies. Strict JSON round
 * trip prevents accidentally comparing whitespace-normalized non-identical bytes.
 * No contents or digest leave this call; use an independent exact byte count for
 * a differently formatted serializer (e.g. Python), normalize explicitly if needed. */
export function analyzeCachePair(previousSerialized:string|null,currentSerialized:string):ApiCacheBoundaryObservation|null{
 const key=randomBytes(32);
 try{
  for(const x of [previousSerialized,currentSerialized])if(x!==null&&JSON.stringify(JSON.parse(x))!==x)return null;
  return apiBoundary(fingerprint(currentSerialized,key),previousSerialized===null?undefined:fingerprint(previousSerialized,key))??null;
 }catch{return null;}finally{key.fill(0);}
}
/** Offline pair comparison for real serialized synthetic requests, including Python's
 * JSON spelling. Physical prefix: exact UTF-8 only when the caller intercepted transport
 * bytes. Logical item comparison: parse and minify WITHOUT sorting keys or input/tools.
 * Inputs, ciphertext, opaque IDs and ephemeral tags are never returned or written. */
export function compareSerializedStage12(previous:string|null,current:string,options:{
 representation?:'transport-utf8'|'sendable-mapping';previousSessionHeader?:string|null;currentSessionHeader?:string|null;
 windowChanged?:boolean;dispatch?:'ordinary'|'retry'|'resume'|'resume-retry';
}={}){
 const key=randomBytes(32);const rep=options.representation??'transport-utf8';
 if(rep!=='transport-utf8'&&rep!=='sendable-mapping')throw Error('STAGE12_BAD_REPRESENTATION');
 const read=(raw:string,header:string|null|undefined)=>{
  if(typeof raw!=='string'||Buffer.byteLength(raw)>8*1024*1024)bad();
  const parsed:unknown=JSON.parse(raw);if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||!Array.isArray((parsed as Record<string,unknown>).input))bad();
  return fingerprint(JSON.stringify(parsed),key,typeof header==='string'?header:undefined,true,header!==undefined);
 };
 try{
  const cur=read(current,options.currentSessionHeader),prev=previous!==null?read(previous,options.previousSessionHeader):undefined;
  const k=prev?commonCount(cur.input,prev.input):null,bound=apiBoundary(cur,prev),detail=localizeWire(cur,prev,k,prev?same(cur.prefixSettings,prev.prefixSettings):null)!;
  let physicalPrefixBytes:number|null=null;
  if(previous!==null&&rep==='transport-utf8'){
   const a=Buffer.from(previous),b=Buffer.from(current),end=Math.min(a.length,b.length);
   let n=0;while(n<end&&a[n]===b[n])n++;physicalPrefixBytes=n;
  }
  return {v:1 as const,representation:rep,unit:'utf8-bytes' as const,wireBytes:rep==='transport-utf8'?Buffer.byteLength(current):null,
   previousWireBytes:rep==='transport-utf8'&&previous!==null?Buffer.byteLength(previous):null,physicalPrefixBytes,normalizedBytes:cur.wireBytes,
   commonInputItems:k,commonInputItemBytes:k!==null?cur.input.slice(0,k).reduce((n,x)=>n+x.bytes,0):null,totalInputItems:cur.input.length,priorInputItems:prev?.input.length??null,
   eligibleBoundaryCount:bound?.commonLookupCount??null,previousWriteCandidateMatches:bound?.previousWriteCandidateMatches??null,
   initialDeveloperItems:bound?.initialDeveloperItems??null,userEnds:bound?.userEnds??null,toolGroups:bound?.toolResultGroups??null,
   windowChanged:typeof options.windowChanged==='boolean'?options.windowChanged:null,dispatch:options.dispatch==='resume'||options.dispatch==='retry'||options.dispatch==='resume-retry'?options.dispatch:'ordinary',
   detail,serverEligibility:null,renderedTokens:null};
 }catch{throw Error('STAGE12_UNSUPPORTED_SERIALIZED_BODY');}finally{key.fill(0);}
}

function shape(snap:Snapshot,old:Snapshot|undefined,req:PreparedRequest,first:boolean,prev:Prior|undefined):WireShapeV1{
 const dispatch=req.dispatchDiagnostic==='resume'||req.dispatchDiagnostic==='retry'||req.dispatchDiagnostic==='resume-retry'?req.dispatchDiagnostic:'ordinary';
 const k=old?commonCount(snap.input,old.input):null;
 const firstChangedOldInput=old&&k!==null&&k<old.input.length?k:null;
 const changedOldKind=firstChangedOldInput===null?null:old!.inputKinds[firstChangedOldInput]!;
 const candidateKind=firstChangedOldInput===null?null:snap.inputKinds[firstChangedOldInput];
 const settingsStable=old?same(snap.settings,old.settings):null,toolsStable=old?same(snap.tools,old.tools):null;
 const scopeCause:WireCause=dispatch==='resume'||dispatch==='resume-retry'?'resume':dispatch==='retry'?'retry':'unknown';
 const cause:WireCause=!old?(scopeCause!=='unknown'?scopeCause:first?'new-session':'unknown'):
  prev?.branch!==req.scope.branchId?'other':prev.window!==req.scope.windowId?'checkpoint':!toolsStable?'tools-schema':!settingsStable?'other':
  firstChangedOldInput!==null?(changedOldKind==='instructions'||candidateKind==='instructions'?'instructions':changedOldKind==='tool-result'||candidateKind==='tool-result'?'tool-result':'history'):
  scopeCause!=='unknown'?scopeCause:old.input.length<snap.input.length?'append':'unchanged';
 const observedReason=req.cacheHistory?.checkpointReason;
 const checkpointReason=(cause==='checkpoint'||req.cacheHistory?.transition==='checkpoint')&&(observedReason==='capacity'||observedReason==='economy')?observedReason:null;
 const cacheBoundary=policyFeatures(req.cachePolicy).targeted?apiBoundary(snap,old,checkpointReason):undefined;
 const localization=localizeWire(snap,old,k,cacheBoundary?.prefixSettingsStable??(old?same(snap.prefixSettings,old.prefixSettings):null));
 const keyPresent=snap.keyTag!==undefined,headerPresent=snap.headerTag!==undefined;
 const routing:CacheRoutingObservation={keyPresent,headerPresent,keyStable:keyPresent&&old?.keyTag!==undefined?snap.keyTag===old.keyTag:null,
  headerStable:headerPresent&&old?.headerTag!==undefined?snap.headerTag===old.headerTag:null,mode:keyPresent?(headerPresent?'both':'key'):(headerPresent?'header':'none')};
 return {...(policyFeatures(req.cachePolicy).focused?{focused:focused(snap,old,first,prev,req)}:{}),...(cacheBoundary?{cacheBoundary}:{}),...(localization?{localization}:{}),
  ...(policyFeatures(req.cachePolicy).directed||req.stage15===true||keyPresent||headerPresent?{routing}:{}),wireBytes:snap.wireBytes,previousWireBytes:old?.wireBytes??null,inputItems:snap.input.length,previousInputItems:old?.input.length??null,commonInputItems:k,firstChangedOldInput,changedOldKind,settingsStable,toolsStable,
  ...(old?physical(snap,old):{jsonPrefixBytes:null,jsonPrefixLowerBytes:null,jsonPrefixUpperBytes:null}),cause,dispatch};
}
function commonCount(a:readonly Atom[],b:readonly Atom[]):number {
 let i=0;while(i<a.length&&i<b.length&&a[i]!.bytes===b[i]!.bytes&&a[i]!.tag===b[i]!.tag)i++;return i;
}
function diff(now:readonly Atom[],before:readonly Atom[]):Diff {
 const k=commonCount(now,before);let commonPrefixBytes=0,newBytes=0;
 for(let i=0;i<now.length;i++){if(i<k)commonPrefixBytes+=now[i]!.bytes;else newBytes+=now[i]!.bytes;}
 return {commonPrefixBytes,newBytes};
}
function same(a:readonly Atom[],b:readonly Atom[]):boolean{return a.length===b.length&&commonCount(a,b)===a.length;}
const flatten=(s:Snapshot)=>[...s.settings,...s.tools,...s.input];
type Commit=(req:PreparedRequest,attemptId:string,sequence?:number)=>CacheObservationV1;

export class CacheWireTracker {
 // Per provider, hence per auth profile. Keep only one short-lived fingerprint
 // vector per local session. Eviction/resume is an observation gap, not a cache miss.
 readonly #sessions=new Map<string,Prior>();
 #key=randomBytes(32);
 #dispatches=new WeakMap<CacheObservationV1,{row:Prior;previous?:Prior}>();
 constructor(private readonly clock:()=>number=()=>performance.now()){}
 /** Called directly before the transport invocation. At most one mark per actual grant; process
  * restarts, evictions, missing ordinals and overlapping predecessor ends remain null. */
 markDispatch(o:CacheObservationV1):void{
  const d=this.#dispatches.get(o),s=o.wire?.stage14;if(!d||!s||d.row.startedAt!==undefined)return;
  const at=this.clock();if(!Number.isFinite(at)||at<0)return;d.row.startedAt=at;
  const since=(prior:number|undefined)=>prior!==undefined&&at>=prior&&Number.isSafeInteger(Math.round(at-prior))?Math.round(at-prior):null;
  s.startGapMs=since(d.previous?.startedAt);s.afterPreviousEndMs=s.startGapMs===null?null:since(d.previous?.endedAt);
 }
 /** Client attempt end (terminal, transport close or cancellation), NOT proof of a server terminal. */
 finishAttempt(o:CacheObservationV1):void{
  const d=this.#dispatches.get(o);if(!d||d.row.startedAt===undefined||d.row.endedAt!==undefined)return;
  const at=this.clock();if(Number.isFinite(at)&&at>=d.row.startedAt)d.row.endedAt=at;
 }
 clear():void{this.#dispatches=new WeakMap();this.#sessions.clear();this.#key.fill(0);this.#key=randomBytes(32);}
 prepare(wire:string,sessionHeader?:string,detailed=false,stage14=false):Commit {
  const snap=fingerprint(wire,this.#key,sessionHeader,detailed);const stage14Facts=stage14?measureStage14(snap):undefined;
  return (req,attemptId,ordinal)=>{
   const {sessionId,windowId,branchId,turnId}=req.scope;
   const last=this.#sessions.get(sessionId);
   if(ordinal!==undefined&&(!Number.isSafeInteger(ordinal)||ordinal<1))bad();
   // Historical intents are not physical sends. Without a ledger ordinal after
   // process restart, do not invent one from message or request-intent counts.
   if(ordinal===undefined&&!last&&(req.cacheHistory?.priorIntents??0)>0)throw Error('CACHE_ATTEMPT_ORDINAL_UNKNOWN');
   const sequence=ordinal??((last?.sequence??0)+1),first=sequence===1;
   const prev=last?.sequence===sequence-1?last:undefined;
   const old=prev?.snap;
   const comparable=!!old||first;
   const unknown={commonPrefixBytes:null,newBytes:null};
   const d=flatten(snap),previous=old?flatten(old):[];
   const currentDev=snap.input.slice(0,snap.developers),prevDev=old?.input.slice(0,old.developers)??[];
   const cut=Math.max(snap.developers,Math.min(old?.input.length??0,snap.input.length));
   const history=snap.input.slice(snap.developers,cut),priorHistory=old?.input.slice(snap.developers,cut)??[];
   const addition=snap.input.slice(cut);
   const reason=!prev?(first?'new-session':'unknown'):
    prev.branch!==branchId?'branch-change':prev.window!==windowId?'checkpoint':
    !same(snap.settings,prev.snap.settings)?'settings-change':!same(snap.tools,prev.snap.tools)?'tool-schema-change':
    !same(currentDev,prevDev)?'developer-change':same(snap.input,prev.snap.input)?'unchanged':
    commonCount(snap.input,prev.snap.input)===prev.snap.input.length?'append':'history-change';
   const parts=comparable?{settings:diff(snap.settings,old?.settings??[]),tools:diff(snap.tools,old?.tools??[]),
    developer:diff(currentDev,prevDev),history:diff(history,priorHistory),addition:diff(addition,[])}:undefined;
   // Region figures are independent comparisons; total stops at the first atom
   // mismatch, even if later regions happen to agree.
   const row:Prior={snap,window:windowId,branch:branchId,sequence};
   if(!last||sequence>=last.sequence){
    this.#sessions.delete(sessionId);if(this.#sessions.size>=MAX_SESSIONS)this.#sessions.delete(this.#sessions.keys().next().value!);
    this.#sessions.set(sessionId,row);
   }
   const o:CacheObservationV1={v:1,attemptId,sessionId,turnId,windowId,policy:req.cachePolicy??'baseline',sequence,first,reason,
    wire:shape(snap,old,req,first,prev),
    ...(comparable?diff(d,previous):unknown),unit:'utf8-bytes',...(parts?{parts}:{}),usage:null};
   if(stage14Facts&&(req.stage14===true||req.stage15===true)&&o.wire){o.wire.stage14={...stage14Facts};this.#dispatches.set(o,{row,previous:prev});}
   return o;
  };
 }
 observe(wire:string,req:PreparedRequest,attemptId:string,sequence?:number):CacheObservationV1 {
  const o=this.prepare(wire,undefined,policyFeatures(req.cachePolicy).resolved,req.stage14===true||req.stage15===true)(req,attemptId,sequence);this.markDispatch(o);return o;
 }
}

/** Synthetic serializer only, available to the sealed offline provider fixture, never the live provider configuration or CLI:
 * no confirmation that this field is accepted on the direct SIWC route.
 * The fixture supplies an opaque, nonidentifying UUID; never derives one from
 * a project, credential, local path or outside account/session identifier.
 */
export function serializeOfflineCacheKeyFixture(wire:string,key:string):string{
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key))throw Error('EXPECTED_OPAQUE_FIXTURE_KEY');
 const o=JSON.parse(wire) as unknown;
 if(!o||Array.isArray(o)||typeof o!=='object'||!('store'in o)||o.store!==false||!('stream'in o)||o.stream!==true)throw Error('EXPECTED_FIXTURE_WIRE');
 return JSON.stringify({...o,prompt_cache_key:key});
}

/** Copy only recognized numeric counters; do not publish unexpected fields from
 * the endpoint. The original, sanitized usage still follows the ordinary settle path. */
export function observationUsage(raw:RawUsage|null):RawUsage|null{return projectUsage(raw).usage;}
