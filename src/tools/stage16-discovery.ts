/** Stage16 discovery bridge. Literal queries may scan the pinned allowed inventory;
 * structural inspections remain concrete-file only. Aggregate only validated literal rows
 * from the existing bounded file/search tools, never a guessed path or clipped line.
 */
import {lstat,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import type {Evidence,JsonObject,ToolCall,ToolResult,Workspace} from '../contracts/index.js';
import {efficientSearch,type SharedSearchPage} from './efficient-files.js';
import {stage16Inspect,usesStage16Inspect} from './stage16-files.js';
import {checkedRoot,errorCode,listAllowedTextFiles,reject,validateRelative,canChange} from '../workspace/policy.js';
import {visibleEditSpans} from '../context/visible-read.js';
import {cleanText,object} from '../context/sanitize.js';
const MAX_OUTPUT=8192,MAX_ROWS=200;
const bytes=(s:string)=>Buffer.byteLength(s,'utf8'),rev=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
type Selection={args:JsonObject;kind:'root'|'directory'|'file'|'missing';path?:string};
const structural=(a:JsonObject)=>a.symbol!==undefined||a.ranges!==undefined||a.related!==undefined;
function fields(a:unknown):asserts a is JsonObject{if(!object(a)||Object.keys(a).some(k=>!['path','query','symbol','related','ranges','context','limit','revision','from','forceFull'].includes(k)))reject('INVALID_ARGUMENT','Search: {query,path?} (root/directory/file) or {path,symbol,related?,ranges?} (concrete file).');}
function normalized(a:JsonObject){const out={...a};if(out.path==='.')delete out.path;return out;}
async function select(w:Workspace,a:JsonObject):Promise<Selection>{
 fields(a);const args=normalized(a),p=args.path;
 if(p===undefined){if(structural(args))reject('INVALID_ARGUMENT','Symbol, related and exact ranges require a concrete file. First use literal query without path to discover files.');return {args,kind:'root'};}
 const path=validateRelative(p),root=await checkedRoot(w.root);let at=root,kind:Selection['kind']='missing';
 // Native ordinary ancestry only, no links/junctions/case or short-path aliases.
 try{const steps=path.split('/');for(const [i,c] of steps.entries()){at=join(at,c);const st=await lstat(at);
  if(st.isSymbolicLink()||await realpath(at)!==at)reject('PATH_DENIED','Search roots may not traverse a link, junction or alias.');
  if(i<steps.length-1&&!st.isDirectory())reject('PATH_DENIED','Search root has a non-directory ancestor.');
  if(i===steps.length-1){if(st.isFile())kind='file';else if(st.isDirectory())kind='directory';else reject('PATH_DENIED','Search input is not an ordinary file or directory.');}
 }}catch(e){if(errorCode(e)!=='ENOENT')throw e;}
 if(kind==='directory'&&structural(args))reject('INVALID_ARGUMENT','Symbol, related and exact ranges require a concrete file, not a directory. Use a directory literal query to find matching files.');
 return {args,path,kind};
}
async function candidates(w:Workspace,missing:string){
 validateRelative(missing);const listing=await listAllowedTextFiles(w.root),base=missing.split('/').at(-1)!.toLowerCase(),stem=base.replace(/\.[^.]+$/u,''),needle=stem.split(/[_. -]+/u).filter(t=>t.length>=2);
 const ranked=listing.paths.filter(p=>cleanText(p)===p).map(p=>{const n=p.split('/').at(-1)!.toLowerCase(),s=n.replace(/\.[^.]+$/u,'');
  const score=n===base?100:s===stem?75:needle.length?needle.filter(t=>s.includes(t)).length*10:0;return {p,score};}).filter(x=>x.score>0)
  .sort((a,b)=>b.score-a.score||(a.p<b.p?-1:a.p>b.p?1:0));
 // Prefer exact basename/suffix candidates. If none match, expose a tiny actual inventory
 // instead of fabricating a likely filename or silently selecting a file for the user.
 return (ranked.length?ranked.map(x=>x.p):listing.paths.filter(p=>cleanText(p)===p)).slice(0,6);
}
export async function stage16MissingRead(w:Workspace,call:ToolCall,r:ToolResult):Promise<ToolResult>{
 if(call.name!=='read'||r.status!=='rejected'||r.data?.code!=='ENOENT'||r.evidence?.length||typeof call.args.path!=='string')return r;
 try{const paths=await candidates(w,call.args.path);if(!paths.length)return r;
  return {...r,output:r.output+'\nMissing path; these are existing allowed relative filenames (not aliases or source evidence): '+JSON.stringify(paths)+'. Select the intended file, or run literal search without path.',data:{...r.data,stage16PathCandidates:paths}};
 }catch{return r;}
}
const noEvidence=(call:ToolCall,code:string,output:string):ToolResult=>({callId:call.callId,status:'rejected',complete:false,output:code+': '+output,evidence:[],revisions:{},data:{code}});
type Row={path:string;revision:string;line:number;text:string;matched:boolean};
type Part={sel:Selection;receipt:ToolResult;rows:Row[];omitted:boolean};
const key=(r:Pick<Row,'path'|'line'>)=>JSON.stringify([r.path,r.line]);
function literalRows(r:ToolResult):{rows:Row[];omitted:boolean}{
 const rows:Row[]=[],spans=visibleEditSpans(r as unknown as JsonObject),matches=Array.isArray(r.data?.targetedSearchMatches)?r.data.targetedSearchMatches:[];
 const match=new Map<string,Set<number>>();for(const x of matches)if(object(x)&&typeof x.path==='string'&&rev(x.revision)&&Array.isArray(x.matchLines)){
  const k=JSON.stringify([x.path,x.revision]),set=match.get(k)??new Set<number>();for(const n of x.matchLines)if(typeof n==='number'&&Number.isSafeInteger(n)&&n>0)set.add(n);match.set(k,set);
 }
 for(const s of spans){const ls=s.text.split('\n');for(const [i,text] of ls.entries()){const line=s.startLine+i;rows.push({path:s.path,revision:s.revision,line,text,matched:match.get(JSON.stringify([s.path,s.revision]))?.has(line)??false});}}
 return {rows,omitted:spans.length!==(r.evidence?.length??0)};
}
function compactIntervals(rows:readonly Row[]){const out:{path:string;revision:string;startLine:number;endLine:number}[]=[];for(const r of [...rows].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:a.line-b.line)){const last=out.at(-1);if(last?.path===r.path&&last.revision===r.revision&&last.endLine+1===r.line)last.endLine=r.line;else out.push({path:r.path,revision:r.revision,startLine:r.line,endLine:r.line});}return out;}
function checkLiteral(a:JsonObject){
 if(typeof a.query!=='string'||!a.query||a.query.length>2048||/[\r\n\0]/u.test(a.query))reject('INVALID_ARGUMENT','Directory/root discovery requires a nonempty single-line literal query; symbol inspection requires a concrete file.');
 if(a.forceFull!==undefined&&typeof a.forceFull!=='boolean')reject('INVALID_ARGUMENT','forceFull must be boolean.');
 if(a.from!==undefined&&(!rev(a.revision)||typeof a.from!=='string'||!/^([^:]+):[1-9]\d{0,7}$/u.test(a.from)))reject('INVALID_ARGUMENT','Continue with the concrete returned path:line and raw revision.');
 if(a.from!==undefined){const p=String(a.from).replace(/:[1-9]\d{0,7}$/u,'');validateRelative(p);if(a.path!==undefined&&p!==a.path&&!p.startsWith(String(a.path)+'/'))reject('STALE_CURSOR','Continuation file is outside the requested scope.');}
 if(a.revision!==undefined&&!a.from)reject('INVALID_ARGUMENT','Discovery revision continuation requires from=concrete/path:line.');
}
function literalArgs(a:JsonObject){const out={...a};delete out.forceFull;return out;}
export async function stage16Lookup(call:ToolCall,w:Workspace,signal?:AbortSignal,stage20=false,choices=false):Promise<ToolResult>{
 const maxOutput=stage20?6400:MAX_OUTPUT,maxRows=stage20?160:MAX_ROWS;
 const a=call.args;if(!object(a))reject('INVALID_ARGUMENT','Search expects an object.');
 // Ordinary literal search retains its previous path/directory semantics. Only an exact
 // root sentinel is canonicalized, inside search alone; never pass "." to a path/read tool.
 if(!usesStage16Inspect(a)&&a.path!=='.')return efficientSearch(call,w,signal,true,true,true,true,undefined,stage20,choices);
 if(a.path==='.'&&a.also===undefined&&!structural(a)&&a.forceFull===undefined)return efficientSearch({...call,args:normalized(a)},w,signal,true,true,true,true,undefined,stage20,choices);
 if(a.also!==undefined&&(!Array.isArray(a.also)||a.also.length<1||a.also.length>3))reject('INVALID_ARGUMENT','also: one to three independent search requests.');
 const primary={...a};delete primary.also;
 const raw=[primary,...((a.also??[]) as JsonObject[])];for(const x of raw)fields(x);
 // Validate all input selectors before any file contents. Genuine forbidden scopes
 // abort the entire batch; benign missing files may get status-only suggestions.
 const selections:Selection[]=[];for(const x of raw){signal?.throwIfAborted();selections.push(await select(w,x));}
 const actualPaths=selections.flatMap(s=>s.path?[s.path]:[]);
 if(process.platform==='win32'&&new Set(actualPaths).size!==new Set(actualPaths.map(p=>p.toLowerCase())).size)reject('INVALID_ARGUMENT','Use exactly one path spelling per batch file.');
 if(selections.every(s=>s.kind==='file'))return stage16Inspect(call,w,signal,undefined,stage20,choices);
 for(const s of selections)if(s.kind==='root'||s.kind==='directory')checkLiteral(s.args);
 const reserve=420+selections.reduce((n,s)=>n+370+bytes(JSON.stringify(s.path??'.'))*2,0);
 if(reserve>=maxOutput-850)reject('INVALID_ARGUMENT','Too much scope metadata; use fewer or shorter selectors.');
 const share:SharedSearchPage={files:new Map(),sourceBytes:0,pageBytes:Math.floor((maxOutput-reserve)/selections.length)},parts:Part[]=[];
 for(const [i,sel] of selections.entries()){
  signal?.throwIfAborted();let receipt:ToolResult;
  if(sel.kind==='missing'){
   const choices=sel.path?await candidates(w,sel.path):[];receipt=noEvidence(call,'ENOENT','File or directory not found. '+(choices.length?'Existing allowed paths: '+JSON.stringify(choices):'Use literal query without path.'));
  }else{
   try{receipt=sel.kind==='file'?await stage16Inspect({...call,args:sel.args},w,signal,share,stage20,choices):await efficientSearch({...call,args:literalArgs(sel.args)},w,signal,true,true,true,true,share,stage20,choices);}
   catch(e){const c=errorCode(e);if(c==='SEARCH_PRESENTATION_LIMIT')receipt=noEvidence(call,c,'Narrow this item or request an exact file range.');else throw e;}
  }
  if(receipt.data?.code==='STALE_CURSOR')return {...receipt,callId:call.callId,evidence:[]};
  if(receipt.status==='rejected'&&receipt.data?.code!=='ENOENT'&&receipt.data?.code!=='SEARCH_PRESENTATION_LIMIT')return {...receipt,callId:call.callId,evidence:[]};
  const {rows,omitted}=literalRows(receipt);parts.push({sel,receipt,rows,omitted});void i;
 }
 const revisions:Record<string,string>=Object.create(null),seen=new Map<string,Row>();
 for(const e of parts)for(const [p,r] of Object.entries(e.receipt.revisions??{})){if(!rev(r))return noEvidence(call,'PROTOCOL_ERROR','Invalid captured revision.');if(revisions[p]!==undefined&&revisions[p]!==r)return noEvidence(call,'STALE_CURSOR','File revision changed across batch captures; re-read current scope.');revisions[p]=r;}
 let charged=0;const chosen=new Map<string,Row>(),sourceCap=maxOutput-reserve,paths=new Set<string>();
 for(let j=0;j<Math.max(0,...parts.map(p=>p.rows.length));j++)for(const e of parts){const r=e.rows[j];if(!r)continue;const k=key(r),old=seen.get(k);if(old&&(old.text!==r.text||old.revision!==r.revision))return noEvidence(call,'STALE_CURSOR','Conflicting literal rows across batch captures.');seen.set(k,r);
  const present=chosen.get(k);if(present){present.matched||=r.matched;continue;}const charge=bytes(r.text)+26+(paths.has(r.path)?0:bytes(r.path)+100);
  if(chosen.size>=maxRows||charged+charge>sourceCap)continue;chosen.set(k,{...r});paths.add(r.path);charged+=charge;
 }
 const out:string[]=[],notes:string[]=[],evidence:Evidence[]=[],directedLiteralRanges:JsonObject[]=[],targetedSearchMatches:JsonObject[]=[],items:JsonObject[]=[];
 for(const [path,rs] of Map.groupBy([...chosen.values()],r=>r.path)){
  const f=share.files.get(path);if(!f||f.revision!==revisions[path])return noEvidence(call,'STALE_CURSOR','Snapshot provenance unavailable.');
  out.push(path+' @'+f.revision+' / '+f.lines.length+' lines');
  for(const g of compactIntervals(rs)){out.push('L'+g.startLine+'-'+g.endLine);const rowOffset=out.length,matchLines:number[]=[];
   for(let j=g.startLine;j<=g.endLine;j++){const row=chosen.get(JSON.stringify([path,j]));if(!row||row.text!==f.lines[j-1])return noEvidence(call,'STALE_CURSOR','Literal capture does not equal current batch snapshot.');out.push(row.text);if(row.matched)matchLines.push(j);}
   const ev={...g,complete:true};evidence.push(ev);directedLiteralRanges.push({...ev,rowOffset});if(matchLines.length)targetedSearchMatches.push({...g,matchLines});
  }
 }
 let complete=true,good=0;
 for(const [i,e] of parts.entries()){
  const {sel,receipt}=e,missing=e.rows.filter(r=>!chosen.has(key(r))),gaps=compactIntervals(missing),shown=e.rows.filter(r=>r.matched&&chosen.has(key(r))).length,d=receipt.data??{},rawNext=object(d.targetedSearchNext)?d.targetedSearchNext:undefined;
  const concrete=Array.isArray(d.stage16InspectItems)&&object(d.stage16InspectItems[0])?d.stage16InspectItems[0]:undefined;
  const dropped=missing.find(r=>r.matched),next=dropped?{from:dropped.path+':'+dropped.line,revision:dropped.revision}:rawNext??(object(concrete?.next)?concrete.next:undefined);
  const ok=receipt.status==='ok'&&receipt.complete&&!e.omitted&&!gaps.length;complete&&=ok;if(receipt.status==='ok')good++;
  const scope=sel.path??'.',scopeName=JSON.stringify(scope),status=receipt.status==='ok'?(ok?'complete':'partial'):'rejected';
  const originalMissing=Array.isArray(concrete?.missing)?concrete.missing:[],discoveryMissing=Array.isArray(d.stage16DiscoveryMissing)?d.stage16DiscoveryMissing:[],missingAll=[...gaps,...originalMissing,...discoveryMissing];
  const readonly=[...new Set(e.rows.map(r=>r.path))].filter(p=>!canChange(p));
  let note:string;
  if(stage20&&receipt.status==='ok'&&ok&&!next&&!gaps.length&&!originalMissing.length&&!discoveryMissing.length&&!readonly.length){
   note='#'+(i+1)+' '+scopeName+' ok '+shown+'m';
  }else{
   note='#'+(i+1)+' '+scopeName+' '+status+' '+shown+' matching row(s).';
   if(receipt.status==='rejected')note+=' '+receipt.output.slice(0,650);
   else{
    if(next&&typeof next.from==='string'&&rev(next.revision))note+=' Continue same query with from='+JSON.stringify(next.from)+' revision='+next.revision+'.';
    if(gaps.length)note+=' Missing literal rows: '+gaps.slice(0,4).map(g=>g.path+' L'+g.startLine+'-'+g.endLine).join(', ')+(gaps.length>4?' and more':'')+'; read exact ranges.';
    if(originalMissing.length)note+=' Missing exact ranges: '+originalMissing.filter(object).slice(0,4).map(g=>String(sel.path??'')+' L'+String(g.startLine)+'-'+String(g.endLine)).join(', ')+(originalMissing.length>4?' and more':'')+'.';
    if(discoveryMissing.length)note+=' Omitted rows: '+discoveryMissing.filter(object).slice(0,3).map(g=>String(g.path)+' @'+String(g.revision)+' L'+String(g.startLine)+'-'+String(g.endLine)+(typeof g.offset==='number'?' offset='+g.offset:'')).join('; ')+(discoveryMissing.length>3?' and more':'')+'. Read the current exact range.';
    if(readonly.length)note+=' Protected from edit: '+JSON.stringify(readonly.slice(0,3))+'.';
    if(!ok&&!next&&!gaps.length)note+=' Partial scope/context or oversized row; narrow to a concrete file and exact read. Absence not established.';
   }
  }
  notes.push(note);items.push({item:i+1,path:scope,complete:ok,status,matchedLinesReturned:shown,missing:missingAll.slice(0,200),missingMore:missingAll.length>200,...(next&&typeof next.from==='string'&&rev(next.revision)?{next:{from:next.from,revision:next.revision}}:{}),...(receipt.status==='rejected'?{code:String(d.code??'NOT_READABLE')}:{})});
 }
 const footer=stage20&&good===parts.length?[]:['[Literal source only; exact symbol resolution is not inferred.]'];
 const output=[...out,...notes,...footer].join('\n');
 if(bytes(output)>maxOutput||chosen.size>maxRows)return noEvidence(call,'SEARCH_PRESENTATION_LIMIT','Batch metadata exceeds fixed page; use fewer items or narrower scopes.');
 signal?.throwIfAborted();
 return {callId:call.callId,status:good===parts.length?'ok':good?'error':'rejected',complete,output,evidence,revisions,data:{format:'search-ranges-v1',stage16InspectItems:items,stage16InspectForceFull:selections.some(s=>s.args.forceFull===true),stage14SourceReadBytes:share.sourceBytes,directedLiteralRanges,targetedSearchMatches,matchedLinesReturned:[...chosen.values()].filter(r=>r.matched).length,filesInspected:share.files.size}};
}
