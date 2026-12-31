/** Stage 14 only. Private replay of host receipts; an observation is not authority,
 * not verification, and never itself causes a tool call, network request, edit or stop. */
import type {JsonObject,Scope,StoredEvent,WireItem} from '../contracts/index.js';
import {validateRelative,canChange} from '../workspace/policy.js';
import {visibleEditSpans} from '../context/visible-read.js';
import {mergeIntervals,subtractRanges,type Interval} from '../context/targeted-coverage.js';
import {classifyIntent} from './intent.js';
type Action='none'|'point'|'edit'|'read-range'|'correct-arguments'|'report-block'|'pause';
type Range=Interval&{offset?:number};
type Problem='form'|'missing-path'|'forbidden'|'evidence'|'stale'|'conflict'|'unknown';
type Tool='read'|'search'|'edit'|'verify'|'exec'|'other';
export interface Stage14ProgressInput{task:string;scope:Scope;profile:'edit'|'lean';wire?:readonly WireItem[];remainingRequests?:number;intent?:'change'|'analysis'|'ambiguous';excluded?:readonly string[];requiredReadback?:boolean;}
export type Stage14ProgressTrace={round:number;path:string;newLines:number;overlapLines:number;newLiteralLines:number;overlapOps:number;beforeLines:number;afterLines:number;event:string;repeats:number};
export type Stage14Progress={v:1;action:Action;reason:string;note:string|null;target:string|null;range:Range|null;repeats:number;remainingRequests:number|null;trace:Stage14ProgressTrace[]};
const obj=(x:unknown):x is JsonObject=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const rev=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{64}$/u.test(x);
const line=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=1&&x<=10_000_000;
const count=(x:readonly Interval[])=>x.reduce((n,r)=>n+r.endLine-r.startLine+1,0);
const same=(a:Interval,b:Interval)=>a.startLine===b.startLine&&a.endLine===b.endLine;
const range=(a:unknown,b:unknown):Range|undefined=>line(a)&&line(b)&&a<=b?{startLine:a,endLine:b}:undefined;
const clip=(r:Range):Range=>({...r,endLine:Math.min(r.endLine,r.startLine+15)});
const order=(a:Interval,b:Interval)=>a.startLine-b.startLine||a.endLine-b.endLine;
const overlaps=(a:Interval,b:Interval)=>a.startLine<=b.endLine&&b.startLine<=a.endLine;
function filepath(value:unknown,alias=false):string|null{
 if(typeof value!=='string'||Buffer.byteLength(value)>768||/[\u202A-\u202E\u2066-\u2069]/u.test(value))return null;
 // Normalize benign aliases ONLY for host-side correlation of owner/call hints. Tool
 // execution and evidence paths still require the exact policy-accepted canonical spelling.
 const s=alias?value.replaceAll('\\','/').replace(/^(?:\.\/)+/u,'').replace(/\/\.\//gu,'/'):value;
 if(s.split('/').some(x=>x==='..')||s.startsWith('/'))return null;try{return validateRelative(s);}catch{return null;}
}
const names=(text:string)=>{
 const list:string[]=[];const re=/"([^"\r\n]{1,210}\.[\p{L}\p{N}]{1,12})"|'([^'\r\n]{1,210}\.[\p{L}\p{N}]{1,12})'|\x60([^\x60\r\n]{1,210}\.[\p{L}\p{N}]{1,12})\x60|«([^»\r\n]{1,210}\.[\p{L}\p{N}]{1,12})»|([\p{L}\p{N}_./\\-]+\.[\p{L}\p{N}]{1,12})(?![\p{L}\p{N}_/\\-]|\.[\p{L}\p{N}_/\\-])/gu;
 for(const m of text.matchAll(re)){const p=filepath(m.slice(1).find(Boolean),true);if(p&&!list.includes(p)&&!(/^\d+(?:\.\d+)+$/u).test(p))list.push(p);if(list.length>=32)break;}return list;
};
/** Positive text hints only; excluded/reference files are not mandatory edits. Never a permission check. */
export function stage14TaskPaths(task:string):{writes:string[];mentions:string[]}{
 if(typeof task!=='string'||task.length>64_000)return{writes:[],mentions:[]};
 const clean=task.replace(/(?:\x60\x60\x60|~~~)[\s\S]*?(?:\x60\x60\x60|~~~|$)/gu,' ').split(/\n/u).filter(l=>!l.trimStart().startsWith('>')).join('\n');
 const writes=new Set<string>();const split=/(?:[;\n]|[.!?](?:\s|$))/u,command=/(?:\b(?:fix|modify|edit|patch|correct|repair|change|update|replace|implement|adjust|refactor|rewrite|remove|rename|add)\b|исправ|измен|замени|обнови|реализ|добав|удали|поправ|виправ|зміни|онови)/iu;
 for(const clause of clean.split(split)){const m=command.exec(clause);if(!m||/(?:do\s+not|must\s+not|don't|never|не)\s*$/iu.test(clause.slice(0,m.index)))continue;
  const owned=clause.slice(m.index).split(/\b(?:using|without|except|excluding|reference|compare|inspect|read|consult|refer|verify|do\s+not|don't|never|based\s+on|according\s+to)\b|(?:не\s+(?:меня|измен|трог|змін)|используя|пользуясь|используй|сверь|посмотри|по\s+примеру|використов)/iu,1)[0]??'';
  for(const p of names(owned))if(writes.size<32)writes.add(p);}
 return{writes:[...writes],mentions:names(clean)};
}
const eligible=(hint:string,p:string)=>p===hint||!hint.includes('/')&&p.endsWith('/'+hint);
const badCodes:Record<string,Problem>=Object.assign(Object.create(null),{
 INVALID_ARGUMENT:'form',SCHEMA_INVALID:'form',INVALID_TOOL_ARGUMENTS:'form',INVALID_RANGE:'form',
 PROTECTED:'forbidden',PATH_DENIED:'forbidden',OWNER_WRITE_CONSTRAINT:'forbidden',SENSITIVE:'forbidden',EACCES:'forbidden',EPERM:'forbidden',PERMISSION_DENIED:'forbidden',
 ENOENT:'missing-path',NOT_FOUND:'missing-path',NOT_READABLE:'missing-path',NOT_TEXT:'missing-path',
 VISIBLE_EDIT_EVIDENCE_REQUIRED:'evidence',MISSING_EVIDENCE:'evidence',STALE:'stale',STALE_CURSOR:'stale',STALE_REVISION:'stale',REVISION_MISMATCH:'stale',
 CONFLICT:'conflict',NO_MATCH:'conflict',NON_UNIQUE:'conflict',AMBIGUOUS_MATCH:'conflict',REPLAY_DIVERGED:'conflict'});
type Issue={id:string;kind:Tool;args:JsonObject;raw:string;turn:string;round:number;seq:number};
type Locator=Range&{callSeq:number;revision:string;callId:string};
type Fault={kind:Problem;code:string;tool:Tool;args:JsonObject};
type FileFacts={path:string;revision:string|null;known:Interval[];literal:Interval[];visible:Interval[];gaps:Range[];last?:Locator;hit?:Range;forceConsumed:boolean;empties:Set<string>;fault?:Fault;written:boolean;repeats:number;lastRound:number;lastIssue:Tool;unknown:boolean;byteCursors:Map<number,number>;visibleSymbols:Set<string>};
type Change={before:number;fresh:number;literal:number;over:number;redundant:number;useful:boolean;match:boolean;event:string};
type Group={turn:string;round:number;pending:Set<string>;changes:Map<string,Change>;work:boolean};
function callPaths(c:Issue):string[]{const a=c.args;const paths:unknown[]=[a.path];if(c.kind==='edit'&&Array.isArray(a.operations)&&a.operations.length<=32)for(const v of a.operations)if(obj(v))paths.push(v.path);
 return [...new Set(paths.map(p=>filepath(p,true)).filter((p):p is string=>!!p))];}
function knownWire(input:readonly WireItem[]){
 const pairs=new Map<string,{kind:string;raw:string;out?:string}>(),invalid=new Set<string>();
 for(const i of input){if(typeof i.call_id!=='string')continue;const id=i.call_id;if(i.type==='function_call'){
   if(pairs.has(id)||typeof i.name!=='string'||typeof i.arguments!=='string')invalid.add(id);else pairs.set(id,{kind:i.name,raw:i.arguments});}
  else if(i.type==='function_call_output'){const prev=pairs.get(id);if(!prev||prev.out!==undefined||typeof i.output!=='string')invalid.add(id);else prev.out=i.output;}
 }for(const id of invalid)pairs.delete(id);return pairs;
}
const state=(path:string):FileFacts=>({path,revision:null,known:[],literal:[],visible:[],gaps:[],forceConsumed:false,empties:new Set(),written:false,repeats:0,lastRound:0,lastIssue:'other',unknown:false,byteCursors:new Map(),visibleSymbols:new Set()});
const bounded=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
const unique=(ranges:Range[],r:Range)=>{if(!ranges.some(x=>same(x,r)&&x.offset===r.offset)&&ranges.length<256)ranges.push(r);};
export function stage14Progress(events:readonly StoredEvent[],x:Stage14ProgressInput):Stage14Progress{
 const left=bounded(x.remainingRequests)?x.remainingRequests:null,trace:Stage14ProgressTrace[]=[];
 const reply=(action:Action,reason:string,f?:FileFacts,r?:Range,note?:string):Stage14Progress=>{
  let text=note?'Local progress (advisory, not permission): '+note:null;
  if(text&&left!==null&&left<=3&&left>0&&!['pause','report-block'].includes(action))text+=' '+left+' send'+(left===1?'':'s')+' left; reserve a change and reply if needed.';
  // No source text, queries, model-proposed change, absolute paths, raw IDs or arbitrary error text.
  if(text&&Buffer.byteLength(text)>680)text=null;
  if(text&&x.wire?.some(i=>i.type==='message'&&i.role==='user'&&i.content===text))text=null;
  return {v:1,action,reason,note:text,target:f?.path??null,range:r??null,repeats:f?.repeats??0,remainingRequests:left,trace:trace.slice(-24)};
 };
 if(left===0)return reply('pause','physical-budget-exhausted',undefined,undefined,'No physical send remains. Keep the current diff and report unfinished work; this is not success.');
 if(events.length>10_000||(x.wire?.length??0)>12_000)return reply('none','observation-limit');
 const es=events.filter(e=>e.sessionId===x.scope.sessionId&&e.branchId===x.scope.branchId),users=es.filter(e=>e.kind==='user.message');
 if(users.length>1&&users.at(-1)?.payload.text!==x.task)return reply('none','owner-task-superseded');
 const floor=users.length>1?users.at(-1)!.seq:es.findLast(e=>e.kind==='session.start')?.seq??0;
 const pairs=knownWire(x.wire??[]),files=new Map<string,FileFacts>(),issued=new Map<string,Issue>(),closed=new Set<string>(),links=new Map<number,{path:string;revision:string;span:Range}[]>(),restores=new Map<string,Range>();
 let oversize=false;const file=(p:string)=>{let f=files.get(p);if(!f&&files.size<512){f=state(p);files.set(p,f);}else if(!f)oversize=true;return f;};
 const tasks=stage14TaskPaths(x.task),owner=classifyIntent(x.task,true);
 const editGoal=x.profile==='edit'&&!owner.constraints.noTreeWrites&&owner.goal==='change'&&(x.intent??'change')==='change';
 const symbolMatch=/(?:\b(?:function|method|class|symbol)\s+|(?:функци[яию]|метод|класс)\s+)[\x60'"]?([\p{L}_][\p{L}\p{N}_]{1,62})/iu.exec(x.task);
 const symbol=symbolMatch?.[1];const anchorMatch=/(?:\b(?:at|near|on)\s+)?(?:\blines?|строк(?:ах|е|и|а|у)?|рядк(?:у|и|ах))\s*[:#]?\s*(\d{1,8})(?:\s*(?:-|–|\.\.)\s*(\d{1,8}))?/iu.exec(x.task);
 const ownerRange=tasks.writes.length===1&&anchorMatch?range(Number(anchorMatch[1]),Number(anchorMatch[2]??anchorMatch[1])):undefined;
 const verificationObservations=new Set<string>();let lastNewWork='';
 const readback=x.requiredReadback===true;
 let group:Group|undefined,round=0,lastClosed=0,invalid=false,unknownMutation=false,unlocated:Fault|undefined,checkpoint=false;
 function resetFile(f:FileFacts,revision:string|null){const path=f.path;Object.assign(f,state(path),{revision,last:undefined,hit:undefined,fault:undefined});restores.delete(path);}
 function touch(f:FileFacts):Change{const g=group!;let a=g.changes.get(f.path);if(!a){a={before:count(f.known),fresh:0,literal:0,over:0,redundant:0,useful:false,match:false,event:'no-observation'};g.changes.set(f.path,a);}return a;}
 function finish(){const g=group;if(!g)return;if(g.pending.size){invalid=true;return;}lastClosed=g.round;lastNewWork=g.work?'fresh-verification':'';
  for(const [path,d]of g.changes){const f=files.get(path)!;if(d.useful||d.fresh||d.literal)f.repeats=0;else if(d.match)f.repeats++;
   if(!lastNewWork&&tasks.writes.length&&tasks.mentions.some(w=>eligible(w,path))&&!tasks.writes.some(w=>eligible(w,path))&&(d.fresh||d.literal))lastNewWork='new-dependency-range';
   f.lastRound=g.round;trace.push({round:g.round,path,newLines:d.fresh,newLiteralLines:d.literal,overlapLines:d.over,overlapOps:d.redundant,beforeLines:d.before,afterLines:count(f.known),event:d.event,repeats:f.repeats});}
  group=undefined;
 }
 for(const e of es){if(e.seq<floor)continue;const p=e.payload;
  if(e.kind==='checkpoint'){finish();checkpoint=e.windowId===x.scope.windowId;restores.clear();const h=obj(p.historyBoundary)&&obj(p.historyBoundary.stage14)?p.historyBoundary.stage14:null;
   if(checkpoint&&h?.v===1&&Array.isArray(h.recover))for(const z of h.recover.slice(0,4)){if(!obj(z)||!bounded(z.callSeq)||!rev(z.revision))continue;const r=range(z.startLine,z.endLine),path=filepath(z.path);if(!r||!path||files.get(path)?.revision!==z.revision)continue;
    if(links.get(z.callSeq)?.some(l=>l.path===path&&l.revision===z.revision&&l.span.startLine<=r.startLine&&l.span.endLine>=r.endLine))restores.set(path,clip(r));}continue;}
  if(e.kind==='request.sent'){finish();continue;}
  if(e.kind==='model.completed'){
   finish();if(!Array.isArray(p.output))continue;
   const raw=p.output.filter(o=>obj(o)&&o.type==='function_call');if(raw.length===0)continue;if(raw.length>64)return reply('none','batch-limit');
   group={turn:e.turnId,round:++round,pending:new Set(),changes:new Map(),work:false};unlocated=undefined;
   for(const o of raw){if(!obj(o)||typeof o.call_id!=='string'||typeof o.name!=='string'||typeof o.arguments!=='string'||issued.has(o.call_id)){invalid=true;continue;}
    let args:JsonObject={};try{const a:unknown=JSON.parse(o.arguments);if(obj(a))args=a;}catch{/* use only structured receipt codes for malformed args */}
    const kind:Tool=['read','search','edit','exec','verify'].includes(o.name)?o.name as Tool:'other';
    const c:Issue={id:o.call_id,kind,args,raw:o.arguments,turn:e.turnId,round,seq:e.seq};issued.set(c.id,c);group.pending.add(c.id);
    if(kind==='edit'||kind==='exec'){const paths=callPaths(c);if(kind==='exec'||!paths.length){for(const f of files.values())f.visible=[];}else for(const path of paths){const f=file(path);if(f)f.visible=[];}}
   }continue;
  }
  if(e.kind!=='tool.result'||typeof p.callId!=='string')continue;const c=issued.get(p.callId);if(!c||c.turn!==e.turnId||!group||group.round!==c.round||closed.has(c.id)){invalid=true;continue;}
  closed.add(c.id);group.pending.delete(c.id);const d=obj(p.data)?p.data:{};const code=typeof d.code==='string'&&/^[A-Z_0-9]{1,64}$/u.test(d.code)?d.code:'';
  if(c.kind==='exec'){if(p.status!=='rejected'){for(const f of files.values())resetFile(f,null);unknownMutation=p.status==='unknown';}continue;}
  if(c.kind==='verify'){const b=p.verificationBinding;
   if((p.status==='ok'||p.status==='error')&&obj(b)&&b.v===4&&b.unchanged===true&&rev(b.patch)&&(b.tree===null||rev(b.tree))){const k=JSON.stringify([b.patch,b.tree,p.status,p.exitCode??null]);if(!verificationObservations.has(k)){group.work=true;verificationObservations.add(k);}}continue;}
  if(c.kind!=='read'&&c.kind!=='search'&&c.kind!=='edit')continue;
  const paths=callPaths(c),failure=p.status==='rejected'||p.status==='error'&&(!Array.isArray(p.evidence)||!p.evidence.length);
  if(p.status==='unknown'&&c.kind==='edit'){unknownMutation=true;continue;}
  if(failure){
   const fault:Fault={kind:badCodes[code]??'unknown',code:badCodes[code]?code:'UNCLASSIFIED',tool:c.kind,args:c.args};
   if(!paths.length)unlocated=fault;for(const path of paths){const f=file(path);if(!f)continue;const a=touch(f);f.lastIssue=c.kind;
    a.match ||= f.fault?.kind===fault.kind&&f.fault?.tool===c.kind;a.event='refusal:'+fault.kind;
    if(fault.kind==='stale'||fault.kind==='conflict'||fault.kind==='evidence'){f.visible=[];f.literal=[];f.forceConsumed=false;restores.delete(path);}
    f.fault=fault;
   }continue;
  }
  if(c.kind==='edit'){for(const path of paths){const f=file(path);if(!f)continue;const a=touch(f),newRev=obj(p.revisions)&&rev(p.revisions[path])?String(p.revisions[path]):null;
    resetFile(f,newRev);f.written=true;f.unknown=p.status!=='applied'||!newRev;f.lastIssue='edit';a.useful=true;a.event='mutation-fence';}continue;}
  if(p.status!=='ok'&&p.status!=='error')continue;const ver=obj(p.revisions)?p.revisions:{};
  const spans=visibleEditSpans(p),er=Array.isArray(p.evidence)&&p.evidence.length<=256?p.evidence:[];
  const ids=new Set(paths);for(const z of er)if(obj(z)){const k=filepath(z.path);if(k)ids.add(k);}
  const wire=pairs.get(c.id),exact=wire?.kind===c.kind&&wire.raw===c.raw&&wire.out===p.output;const refs=Array.isArray(d.previousCallIds)?d.previousCallIds:typeof d.previousCallId==='string'?[d.previousCallId]:[];
  for(const path of ids){const f=file(path);if(!f)continue;const a=touch(f);f.lastIssue=c.kind;
   const current=rev(ver[path])?String(ver[path]):null;if(current&&f.revision!==current){resetFile(f,current);a.useful=true;a.event='new-revision';}
   const oldFault=f.fault;if(oldFault&&(current||p.complete===true)&&oldFault.kind!=='forbidden'){
    f.fault=undefined;if(oldFault.kind!=='unknown'){a.useful=true;a.event='corrected-'+oldFault.kind;}
   }
   const currentRanges:Interval[]=[];for(const z of er){if(!obj(z)||z.path!==path||!current||z.revision!==current||z.complete!==true)continue;const r=range(z.startLine,z.endLine);if(r)unique(currentRanges,r);}
   const observed=mergeIntervals(currentRanges),delta=count(subtractRanges(observed,f.known));a.fresh+=delta;a.over+=count(observed)-delta;
   if(observed.length){f.known=mergeIntervals([...f.known,...observed]);a.match=true;if(!delta)a.redundant++;a.event=delta?'new-range':a.useful?a.event:'covered-range';}
   const literals=spans.filter(z=>z.path===path&&z.revision===current),visible:Interval[]=[];
   for(const z of literals){const r={startLine:z.startLine,endLine:z.endLine};visible.push(r);
    f.last={...r,callSeq:e.seq,callId:c.id,revision:z.revision};const l=links.get(e.seq)??[];l.push({path,revision:z.revision,span:r});links.set(e.seq,l);
   }
   if(visible.length){const lit=count(subtractRanges(visible,f.literal));a.literal+=lit;f.literal=mergeIntervals([...f.literal,...visible]);if(exact){f.visible=mergeIntervals([...f.visible,...visible]);if(symbol&&literals.some(z=>z.text.includes(symbol)))f.visibleSymbols.add(symbol);}
    if(c.args.forceFull===true&&!f.forceConsumed){f.forceConsumed=true;a.useful=true;a.event='fresh-confirmation';}
    if(restores.has(path)&&visible.some(z=>overlaps(z,restores.get(path)!))){restores.delete(path);a.useful=true;a.event='restored-range';}
    const leftGaps:Range[]=[];const oldGaps=count(f.gaps);for(const z of f.gaps)for(const v of subtractRanges([z],visible))unique(leftGaps,{...z,...v});f.gaps=leftGaps;if(count(leftGaps)<oldGaps){a.useful=true;a.event='closed-bounded-gap';}
   }
   if(c.kind==='search'&&Array.isArray(d.targetedSearchMatches))for(const z of d.targetedSearchMatches.slice(0,200)){if(!obj(z)||z.path!==path||z.revision!==current||!Array.isArray(z.matchLines))continue;
    const n=z.matchLines.find(n=>line(n)&&observed.some(r=>r.startLine<=n&&r.endLine>=n));if(line(n))f.hit={startLine:n,endLine:n};}
   if(!visible.length&&observed.length&&!f.last&&current){f.last={...observed[0]!,callSeq:e.seq,callId:c.id,revision:current};}
   if(c.kind==='read'&&current&&Array.isArray(d.targetedMissing))for(const z of d.targetedMissing.slice(0,64)){if(!obj(z)||z.path!==path||z.revision!==current||!['bounded','byte'].includes(String(z.kind)))continue;
    const r=range(z.startLine,z.endLine);if(r)for(const v of subtractRanges([r],f.literal))unique(f.gaps,{...v,...(z.kind==='byte'&&bounded(z.offset)?{offset:z.offset}:{})});}
   if(c.kind==='read'&&current&&Array.isArray(d.targetedMissing))for(const z of d.targetedMissing.slice(0,64)){
    if(!obj(z)||z.kind!=='byte'||z.path!==path||z.revision!==current||!line(z.startLine)||z.endLine!==z.startLine||!bounded(z.offset))continue;
    const last=f.byteCursors.get(z.startLine)??-1;
    if(z.offset>last){f.byteCursors.set(z.startLine,z.offset);a.useful=true;a.event='byte-cursor-advanced';}
    else if(z.offset===last){a.match=true;a.redundant++;a.event='repeated-byte-cursor';}
    f.gaps=f.gaps.filter(g=>g.startLine!==z.startLine||g.offset===undefined||g.offset===f.byteCursors.get(z.startLine));
   }
   if(!observed.length&&!visible.length&&refs.some(id=>typeof id==='string'&&issued.has(id)&&closed.has(id)&&callPaths(issued.get(id)!).includes(path))&&f.known.length){a.match=true;a.redundant++;a.event='repeated-reference';}
   if(!observed.length&&c.kind==='search'&&current&&p.status==='ok'&&p.complete===true&&d.matchedLinesReturned===0){const cursor=typeof c.args.from==='string'?c.args.from:'FIRST';
    if(f.empties.has(cursor)){a.match=true;a.redundant++;a.event='empty-page-repeat';}else if(f.empties.size<128){f.empties.add(cursor);a.useful=true;a.event='first-empty-page';}}
  }
 }
 finish();if(oversize)return reply('none','observation-limit');if(invalid)return reply('none','incomplete-or-ambiguous-receipts');
 if(unknownMutation)return reply('pause','mutation-outcome-unknown',undefined,undefined,'The previous write has an unknown outcome. Preserve the diff; do not replay it or claim completion.');
 if(lastNewWork)return reply('none',lastNewWork);
 const candidates=[...files.values()],wanted=tasks.writes,uniqueTarget=(p:string)=>wanted.some(w=>eligible(w,p)&&candidates.filter(f=>eligible(w,f.path)).length===1);
 const allowed=(p:string)=>!(x.excluded??[]).some(y=>eligible(y,p));
 const named=candidates.filter(f=>wanted.length?uniqueTarget(f.path):tasks.mentions.length?tasks.mentions.some(t=>eligible(t,f.path)):true);
 const active=named.filter(f=>!f.written&&(f.lastRound===lastClosed||checkpoint&&restores.has(f.path))).sort((a,b)=>b.repeats-a.repeats||a.path.localeCompare(b.path));
 const first=active.find(f=>!f.fault&&f.repeats>0&&allowed(f.path))??active.find(f=>f.fault)??active[0];
 const genericFault=unlocated??(!first?undefined:first.fault),f=first;
 if(!f||!allowed(f.path)){if(genericFault?.kind==='form')return reply('correct-arguments','invalid-arguments',undefined,undefined,'Use a literal search query or a permitted relative read path with positive startLine <= endLine. Do not resend the rejected form.');
  if(genericFault?.kind==='forbidden')return reply('report-block','path-or-write-denied',undefined,undefined,'The host rejected that path or action ('+genericFault.code+'). Do not retry it; report the limit or work on a different permitted obligation.');
  return reply('none','no-active-target');}
 const label=JSON.stringify(f.path);const id=f.fault;
 if(id?.kind==='forbidden')return reply('report-block','path-or-write-denied',f,undefined,'Host refusal '+id.code+' on '+label+'. Do not retry that action or reread to overcome the restriction. Continue another permitted obligation or report the limit.');
 if(id?.kind==='missing-path')return reply('report-block','target-unavailable',f,undefined,'No readable target at '+label+' ('+id.code+'). Check the owner-specified path once or report that limit; another read of the same path will not fix it.');
 const requested=id&&range(Math.min(Number(id.args.startLine),Number(id.args.endLine)),Math.max(Number(id.args.startLine),Number(id.args.endLine)));
 const explicitGap=ownerRange?subtractRanges([ownerRange],f.visible)[0]:undefined;
 const gap=explicitGap??f.gaps.slice().sort(order)[0];const restore=restores.get(f.path);
 const desired=clip(gap??restore??f.hit??(requested||undefined)??(f.last?{startLine:f.last.startLine,endLine:f.last.endLine}:{startLine:1,endLine:1}));
 const readForm=(r:Range,fresh:boolean)=>JSON.stringify({path:f.path,startLine:r.startLine,endLine:r.endLine,...(r.offset!==undefined&&f.revision?{revision:f.revision,offset:r.offset}:{}),...(fresh?{forceFull:true}:{})});
 if(id?.kind==='form'){
  if(id.tool==='search')return reply('correct-arguments','invalid-search-form',f,undefined,'Use search with a literal query and permitted path '+label+'. Omit unsupported options; pass only a returned from cursor with its matching revision.');
  return reply('correct-arguments','invalid-read-form',f,desired,'Repair the rejected range: read '+readForm(desired,false)+'. Use positive startLine <= endLine; do not repeat the invalid arguments.');}
 if(id?.kind==='stale'||id?.kind==='conflict'||id?.kind==='evidence')return reply('read-range','recover-'+id.kind,f,desired,'The previous evidence cannot support this write ('+id.code+'). Read the current target once: '+readForm({...desired,offset:undefined},true)+'. Reconsider uniqueness before any change.');
 if(id)return reply('none','unclassified-refusal');
 if(restore&&!f.visible.some(y=>y.startLine<=restore.startLine&&y.endLine>=restore.endLine))return reply('read-range','checkpoint-evicted-target',f,restore,'The previous source is absent from this request; its summary is not oldText. Recover once: read '+readForm(restore,true)+'.');
 if(!f.repeats)return reply('none','new-or-insufficient-evidence',f);
 if(!gap&&symbol&&!f.visibleSymbols.has(symbol))return reply('point','named-contract-unseen',f,undefined,'The named symbol is not in confirmed source for '+label+'. Search '+JSON.stringify({path:f.path,query:symbol})+', then inspect just the returned range.');
 const vis=f.visible.find(v=>v.startLine<=desired.startLine&&v.endLine>=desired.endLine);
 if(!vis||gap){return reply('read-range',gap?'bounded-evidence-gap':'current-literal-absent',f,desired,'The required lines are not available as exact current text. Read only '+readForm(desired,true)+'. A past range or summary does not authorize an edit.');}
 if(!editGoal||readback||!canChange(f.path))return reply('point',readback?'readback-required':'no-write-guidance',f,desired,'The same lines of '+label+' ('+desired.startLine+'-'+desired.endLine+') are already in this request. Use them for the requested analysis or identify the distinct evidence still needed.');
 // No inference that an arbitrary visible file is THE target in a multi-file/vague request.
 const unambiguous=wanted.length?uniqueTarget(f.path):named.filter(z=>!z.written).length===1;
 if(f.repeats<2||!unambiguous)return reply('point','first-confirmed-no-gain',f,desired,'Already visible: '+label+' lines '+desired.startLine+'-'+desired.endLine+'. That lookup added no relevant lines. Name the outstanding contract or target an uncovered range, not another spelling of the same search.');
 return reply('edit','repeat-strategy-change',f,desired,'Use a revision-bound exact edit on '+label+' lines '+desired.startLine+'-'+desired.endLine+' if those visible lines support the requested change. Copy oldText verbatim and use the displayed revision; otherwise name the precise missing dependency. No write or verification is implied.');
}
