/** Bounded composite research. Ordinary single searches retain their original
 * schema/implementation. No executable inputs, host path escapes, or directory walk.
 * All exact rows in a batch are derived from one checked snapshot per file. */
import type {Evidence,JsonObject,ToolCall,ToolDefinition,ToolResult,Workspace} from '../contracts/index.js';
import {snapshot,rangeGroups} from './efficient-files.js';
import {scopedSearchContext} from './focused-files.js';
import {errorCode,reject,validateRelative} from '../workspace/policy.js';
import {cleanText} from '../context/sanitize.js';
import {workspaceMeta} from '../workspace/files.js';

const MAX_BYTES=8192,MAX_LINES=200,MAX_ITEMS=4;
const bytes=(s:string)=>Buffer.byteLength(s,'utf8'),own=(v:unknown):v is JsonObject=>!!v&&typeof v==='object'&&!Array.isArray(v);
type File=Awaited<ReturnType<typeof snapshot>>;
type Spec={path:string;query:string;context:number|undefined;limit:number};
type Entry={id:number;spec:Spec;file?:File;code?:string;hits:number[];next?:number;ranges:ReturnType<typeof rangeGroups>};
function format(v:unknown,primary:boolean):Spec{
 if(!own(v)||Object.keys(v).some(k=>!(primary?['query','path','context','limit','also']:['query','path','context']).includes(k)))reject('INVALID_ARGUMENT','Batch search accepts query, path, context (0-12), primary limit (1-40), also: 1-3 file queries. Continue separately.');
 const {query,path,context,limit}=v;
 if(typeof query!=='string'||!query.length||query.length>2048||/[\r\n\0]/u.test(query)||context!==undefined&&(typeof context!=='number'||!Number.isSafeInteger(context)||context<0||context>12)||limit!==undefined&&(typeof limit!=='number'||!Number.isSafeInteger(limit)||limit<1||limit>40))reject('INVALID_ARGUMENT','Batch literal query must be one line; context 0-12, primary limit 1-40.');
 return {path:validateRelative(path),query,context:context as number|undefined,limit:(limit as number|undefined)??16};
}
export function stage15FileSchemas(defs:ToolDefinition[]){
 const read=defs.find(d=>d.name==='read'),search=defs.find(d=>d.name==='search');
 if(read)read.description='Exact 1-based lines @revision; also up to 4 path:A-B[@revision]. forceFull for literal.';
 if(search){search.description='Literal search; context 0-12. also: 1-3 file queries (#2+); primary limit 1-40. Continue with from+revision.';
  (search.parameters.properties as JsonObject).also={type:'array',minItems:1,maxItems:3,items:{type:'object',properties:{query:{type:'string'},path:{type:'string'},context:{type:'integer',minimum:0,maximum:12}},required:['query','path'],additionalProperties:false}};
 }
 return defs;
}
function codeOf(e:unknown){const code=errorCode(e);return /^[A-Z0-9_]{1,60}$/u.test(code)?code:'NOT_READABLE';}
function groups(rows:ReadonlySet<number>){
 const out:{lo:number;hi:number}[]=[];
 for(const n of [...rows].sort((a,b)=>a-b)){const last=out.at(-1);if(last&&n===last.hi+1)last.hi=n;else out.push({lo:n,hi:n});}
 return out;
}

export async function stage15BatchSearch(call:ToolCall,w:Workspace,signal?:AbortSignal):Promise<ToolResult>{
 const a=call.args;
 if(!own(a)||!Array.isArray(a.also)||a.also.length<1||a.also.length>=MAX_ITEMS)reject('INVALID_ARGUMENT','Batch search also must be an array of 1-3 {query,path,context?} items; use a concrete primary file.');
 const specs=[format(a,true),...a.also.map(x=>format(x,false))];
 const paths=[...new Set(specs.map(s=>s.path))];
 if(process.platform==='win32'&&new Set(paths.map(p=>p.toLowerCase())).size!==paths.length)reject('INVALID_ARGUMENT','Use one exact path spelling per batch file.');
 // Full continuation paths/SHAs (and all item statuses) are budgeted BEFORE
 // reading any source. Never silently cut a security/error/continuation receipt.
 const reserve=256+specs.reduce((n,s)=>n+220+bytes(JSON.stringify(s.path))*2,0);
 if(reserve>MAX_BYTES-1024)reject('INVALID_ARGUMENT','Batch paths require too much cursor space; use fewer concrete file queries.');
 const sourceCap=MAX_BYTES-reserve,perItem=Math.floor(sourceCap/specs.length),meta=await workspaceMeta(w);
 const captures=new Map<string,File>(),errors=new Map<string,string>(),revisions:Record<string,string>=Object.create(null);
 let sourceReadBytes=0;
 for(const path of paths){
  signal?.throwIfAborted();
  try{
   const f=await snapshot(w,path,true);captures.set(path,f);sourceReadBytes+=f.sourceReadBytes??0;revisions[path]=f.revision;
  }catch(e){
   const code=codeOf(e);
   // Alias/forbidden path, race or permission failure aborts the whole batch.
   // No partial authority is emitted when one path crossed a policy boundary.
   if(!['ENOENT','NOT_TEXT','FILE_LIMIT'].includes(code))reject(code,'A batch file could not be read safely; no batch evidence.');
   errors.set(path,code);
  }
 }
 const entries:Entry[]=specs.map((spec,i)=>{
  const file=captures.get(spec.path),entry:Entry={id:i+1,spec,file,hits:[],ranges:[]};
  if(!file){entry.code=errors.get(spec.path)??'NOT_READABLE';return entry;}
  if(file.redacted||cleanText(file.path)!==file.path){entry.code='REDACTED_RANGE';return entry;}
  for(let n=1;n<=file.lines.length;n++)if(file.lines[n-1]!.includes(spec.query)){
   if(entry.hits.length===spec.limit){entry.next=n;break;}
   entry.hits.push(n);
  }
  // Specific short declarations are more useful than repeated search calls.
  // Use the same existing bounded heuristic; explicit context always wins.
  const base=rangeGroups(entry.hits,file.lines.length,spec.context??2);
  entry.ranges=spec.context===undefined&&entry.next===undefined?scopedSearchContext(file.lines,entry.hits,base,true):base;
  return entry;
 });
 const selected=new Map<string,Set<number>>(),matched=new Map<string,Set<number>>(),spentOn=new Map<number,number>();
 let charged=0,lines=0;
 function pick(e:Entry,n:number,remaining:number=sourceCap):number|null{
  const f=e.file!;let set=selected.get(f.path);if(set?.has(n))return 0;
  // Conservative upper bound includes source header and per-group marker even
  // for a single noncontiguous row. The final body is checked independently.
  const charge=bytes(f.lines[n-1]!)+32+(set?.size?0:bytes(f.path)+100);
  if(lines===MAX_LINES||charge>remaining||charged+charge>sourceCap)return null;
  if(!set){set=new Set();selected.set(f.path,set);}
  set.add(n);charged+=charge;lines++;return charge;
 }
 for(const e of entries){
  if(e.code)continue;
  let spent=0;const initial=e.spec.context===0?perItem:Math.floor(perItem*2/3);
  for(const n of e.hits){signal?.throwIfAborted();const cost=pick(e,n,(spent===0?perItem:initial)-spent);if(cost===null)break;spent+=cost;}
  spentOn.set(e.id,spent);
 }
 function addContext(e:Entry,fair:boolean){
  if(e.code)return;const set=selected.get(e.spec.path);
  const shown=e.hits.filter(n=>set?.has(n));if(!shown.length)return;
  const candidates=new Map<number,number>();
  for(const g of e.ranges){const included=g.hits.filter(n=>shown.includes(n));if(!included.length)continue;
   for(let n=g.lo;n<=g.hi;n++){const distance=Math.min(...included.map(h=>Math.abs(h-n)));const prior=candidates.get(n);if(prior===undefined||distance<prior)candidates.set(n,distance);}}
  for(const [n] of [...candidates].sort((a,b)=>a[1]-b[1]||a[0]-b[0])){const used=spentOn.get(e.id)??0,added=pick(e,n,fair?perItem-used:sourceCap);if(added!==null)spentOn.set(e.id,used+added);}
 }
 // Give every independent item nearest context before a high-frequency query
 // uses the rest of the budget. Then reuse slack for more matches and context.
 for(const e of entries)addContext(e,true);
 for(const e of entries){if(e.code)continue;for(const n of e.hits)if(pick(e,n)===null)break;}
 for(const e of entries)addContext(e,false);
 const notes:string[]=[],items:JsonObject[]=[];let errorsCount=0,allComplete=!meta.partial;
 for(const e of entries){
  const path=e.spec.path,f=e.file,set=selected.get(path)??new Set<number>();
  if(e.code){
   errorsCount++;allComplete=false;notes.push('#'+e.id+' '+e.code+'; absence not established.');
   items.push({item:e.id,path,revision:f?.revision??null,status:'rejected',code:e.code,complete:false});continue;
  }
  const actual=e.hits.filter(n=>set.has(n)),next=e.hits.find(n=>!set.has(n))??e.next;
  const contextMissing=e.ranges.some(g=>g.hits.some(n=>set.has(n))&&Array.from({length:g.hi-g.lo+1},(_,i)=>g.lo+i).some(n=>!set.has(n)));
  const complete=next===undefined&&!contextMissing;allComplete&&=complete;
  let m=matched.get(path);if(!m){m=new Set();matched.set(path,m);}for(const n of actual)m.add(n);
  const continuation=next!==undefined?{from:path+':'+next,revision:f!.revision}:undefined;
  notes.push('#'+e.id+' '+(complete?'complete: ':'partial: ')+actual.length+' match(es).'+(continuation?' Continue same query/path with from='+JSON.stringify(continuation.from)+' revision='+continuation.revision+'.':'')+(contextMissing?' Context omitted; read shown L ranges.':''));
  items.push({item:e.id,path,revision:f!.revision,status:'ok',complete,matchedLinesReturned:actual.length,...(continuation?{next:continuation}:{}),...(contextMissing?{contextMissing:true}:{})});
 }
 const body:string[]=[],evidence:Evidence[]=[],directedLiteralRanges:JsonObject[]=[],targetedSearchMatches:JsonObject[]=[];
 for(const [path,f] of captures){
  const set=selected.get(path);if(!set?.size)continue;
  body.push(path+' @'+f.revision+' / '+f.lines.length+' lines');
  for(const {lo,hi} of groups(set)){
   body.push('L'+lo+'-'+hi);const rowOffset=body.length;
   body.push(...f.lines.slice(lo-1,hi));
   const ev={path,revision:f.revision,startLine:lo,endLine:hi,complete:true};evidence.push(ev);
   directedLiteralRanges.push({...ev,rowOffset});
   const matchLines=[...(matched.get(path)??[])].filter(n=>n>=lo&&n<=hi).sort((a,b)=>a-b);
   if(matchLines.length)targetedSearchMatches.push({path,revision:f.revision,startLine:lo,endLine:hi,matchLines});
  }
 }
 if(meta.partial)notes.push('[Workspace copy partial; absence outside the inspected files is not established.]');
 signal?.throwIfAborted();
 const output=[...body,...notes].join('\n');
 if(bytes(output)>MAX_BYTES||lines>MAX_LINES)reject('SEARCH_PRESENTATION_LIMIT','Batch page exceeds the fixed bound; narrow queries or explicit contexts.');
 return{callId:call.callId,status:errorsCount===entries.length?'rejected':errorsCount?'error':'ok',complete:allComplete,output,evidence,revisions,
  data:{format:'search-ranges-v1',stage14SourceReadBytes:sourceReadBytes,stage15BatchItems:items,matchedLinesReturned:[...matched.values()].reduce((n,m)=>n+m.size,0),filesInspected:captures.size,failedFiles:errors.size,nextFrom:null,directedLiteralRanges,targetedSearchMatches}};
}
