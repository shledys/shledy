/** Stage16 bounded, lexical source inspection. One revision-checked snapshot per concrete
 * file; all literal evidence is unchanged normalized source rows. No execution or AST claims.
 */
import type {Evidence,JsonObject,ToolCall,ToolDefinition,ToolResult,Workspace} from '../contracts/index.js';
import {snapshot,type SharedSearchPage} from './efficient-files.js';
import {canChange,errorCode,reject,validateRelative} from '../workspace/policy.js';
import {cleanText} from '../context/sanitize.js';
import {workspaceMeta} from '../workspace/files.js';

const MAX_BYTES=8192,MAX_ROWS=200,MAX_ITEM=4,MAX_RANGES=4,MAX_BODY=48;
const bytes=(x:string)=>Buffer.byteLength(x,'utf8');
const record=(x:unknown):x is JsonObject=>!!x&&typeof x==='object'&&!Array.isArray(x);
const identifier=/^[\p{L}_$][\p{L}\p{N}_$]{0,79}$/u;
const revision=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const integer=(v:unknown,def:number,min:number,max:number):number=>{if(v===undefined)return def;if(typeof v!=='number'||!Number.isSafeInteger(v)||v<min||v>max)reject('INVALID_ARGUMENT','Integer outside stage16 search range.');return v;};
type Range={startLine:number;endLine:number};
type Spec={path:string;symbol?:string;query?:string;related:string[];ranges:Range[];context:number;limit:number;revision?:string;from?:number;forceFull:boolean};
type File=Awaited<ReturnType<typeof snapshot>>;
type Decl={line:number;name:string;kind:'definition'|'field';indent:string;brace:boolean;colon:boolean};
type Lexical={code:string[];declarations:Decl[];byName:Map<string,Decl[]>;tokens:Set<string>[]};
function parse(v:unknown,primary:boolean):Spec{
 if(!record(v)||Object.keys(v).some(k=>!['path','symbol','query','related','ranges','context','limit','revision','from','forceFull',...(primary?['also']:[])].includes(k)))reject('INVALID_ARGUMENT','Use search {path,symbol or query,ranges?,related?,also?}.');
 const path=validateRelative(v.path),symbol=v.symbol,query=v.query;
 if(symbol!==undefined&&(typeof symbol!=='string'||!identifier.test(symbol))||query!==undefined&&(typeof query!=='string'||!query.length||query.length>2048||/[\r\n\0]/u.test(query))||symbol!==undefined&&query!==undefined)reject('INVALID_ARGUMENT','Choose one identifier symbol or literal single-line query.');
 if(v.related!==undefined&&(!Array.isArray(v.related)||v.related.length>4||v.related.some(x=>typeof x!=='string'||!identifier.test(x)))||v.ranges!==undefined&&(!Array.isArray(v.ranges)||v.ranges.length>MAX_RANGES))reject('INVALID_ARGUMENT','related: up to four identifiers; ranges: up to four {startLine,endLine}.');
 const related=[...new Set((v.related??[]) as string[])],ranges:Range[]=[];
 for(const r of (v.ranges??[]) as unknown[]){if(!record(r)||Object.keys(r).some(k=>!['startLine','endLine'].includes(k))||r.startLine===undefined||r.endLine===undefined)reject('INVALID_ARGUMENT','Each explicit range requires startLine and endLine.');
  const startLine=integer(r.startLine,1,1,10_000_000),endLine=integer(r.endLine,startLine,startLine,Math.min(10_000_000,startLine+199));ranges.push({startLine,endLine});}
 if(symbol===undefined&&query===undefined&&!ranges.length&&!related.length)reject('INVALID_ARGUMENT','Supply symbol, query, related, or exact ranges.');
 if(v.revision!==undefined&&!revision(v.revision)||v.forceFull!==undefined&&typeof v.forceFull!=='boolean')reject('INVALID_ARGUMENT','revision: raw SHA-256; forceFull: boolean.');
 let from:number|undefined;if(v.from!==undefined){if(typeof v.from!=='string'||!v.from.startsWith(path+':')||!/^[1-9]\d{0,7}$/u.test(v.from.slice(path.length+1))||!revision(v.revision))reject('INVALID_ARGUMENT','Continue with same concrete path and from=path:line + returned revision.');from=integer(Number(v.from.slice(path.length+1)),1,1,10_000_000);}
 return {path,...(typeof symbol==='string'?{symbol}:{}),...(typeof query==='string'?{query}:{}),ranges,related,context:integer(v.context,2,0,12),limit:integer(v.limit,20,1,40),...(revision(v.revision)?{revision:v.revision}:{}),...(from!==undefined?{from}:{}),forceFull:v.forceFull===true};
}
export const usesStage16Inspect=(a:JsonObject)=>a.symbol!==undefined||a.ranges!==undefined||a.related!==undefined||a.also!==undefined||a.forceFull!==undefined||typeof a.path==='string'&&typeof a.from==='string'&&a.from.startsWith(a.path+':')&&a.revision!==undefined;
export function stage16FileSchemas(defs:ToolDefinition[]){
 const tool=defs.find(d=>d.name==='search');if(!tool)return defs;
 tool.description='Find files first: {query,path?} (literal; root omit path or use ".", directory allowed, also <=3 independent queries). Then {path,symbol,related?,ranges?} on concrete file for definitions/calls/exact rows. Lexical candidates. related <=4, ranges 1-based, continue partial with from+revision.';
 const props=tool.parameters.properties as JsonObject;
 const item:JsonObject={path:{type:'string'},query:{type:'string'},symbol:{type:'string'},related:{type:'array',items:{type:'string'},maxItems:4},ranges:{type:'array',maxItems:4,items:{type:'object',properties:{startLine:{type:'integer'},endLine:{type:'integer'}},required:['startLine','endLine'],additionalProperties:false}},context:{type:'integer',minimum:0,maximum:12},limit:{type:'integer',minimum:1,maximum:40},revision:{type:'string',pattern:'^[a-f0-9]{64}$'},from:{type:'string'},forceFull:{type:'boolean'}};
 Object.assign(props,item,{also:{type:'array',minItems:1,maxItems:3,items:{type:'object',properties:item,required:[],additionalProperties:false}}});tool.parameters.required=[];
 return defs;
}
const words=/[\p{L}_$][\p{L}\p{N}_$]*/gu;
/** Mask only elementary quoted/comment spans. This is a conservative presentation heuristic,
 * never semantic resolution or permission. Unusual syntax can yield more or fewer anchors. */
function lexical(lines:readonly string[]):Lexical{
 let block=false,quote:string|null=null;const code:string[]=[],tokens:Set<string>[]=[],declarations:Decl[]=[];const byName=new Map<string,Decl[]>();
 const mods='(?:(?:export|default|public|private|protected|static|async|override|virtual|final|abstract|internal|readonly|pub|unsafe)\\s+)*',id='([\\p{L}_$][\\p{L}\\p{N}_$]*)';
 const def=new RegExp('^([ \\t]*)'+mods+'(?:function|func|def|fn|class|struct|interface|enum|trait)\\s+'+id+'(?![\\p{L}\\p{N}_$])','u');
 const field=new RegExp('^([ \\t]*)'+mods+'(?:var|val|let|const|field)\\s+'+id+'(?![\\p{L}\\p{N}_$])','u');
 const assignment=new RegExp('^([ \\t]*)'+mods+id+'\\s*(?::[^=\\n]{1,80})?=(?!=)','u');
 const method=new RegExp('^([ \\t]*)'+mods+'(?:[\\p{L}_$][\\p{L}\\p{N}_$.<>?\\[\\]]*\\s+)?'+id+'\\s*\\([^{}]{0,300}\\)\\s*(?:[:][^{;]{0,80})?\\s*\\{','u');
 const notDecl=new Set(['if','else','for','while','switch','catch','match','return','await','throw','using','with','try','assert','do']);
 for(const [j,row] of lines.entries()){
  let out='';for(let i=0;i<row.length;i++){const c=row[i]!,n=row[i+1];
   if(block){if(c==='*'&&n==='/'){block=false;i++;}continue;}
   if(quote){if(c==='\\'){i++;continue;}if(row.startsWith(quote,i)){i+=quote.length-1;quote=null;out+=' ';}continue;}
   if(c==='#'||c==='/'&&n==='/')break;if(c==='/'&&n==='*'){block=true;i++;out+=' ';continue;}
   if(c==='"'||c==="'"||c==='`'){quote=row.startsWith(c.repeat(3),i)?c.repeat(3):c;i+=quote.length-1;out+=' ';continue;}out+=c;
  }
  if(quote&&quote.length===1&&quote!=='`')quote=null;
  code.push(out);tokens.push(new Set([...out.matchAll(words)].map(x=>x[0])));
  if(out.length>4096)continue;
  const a=def.exec(out)??method.exec(out),f=field.exec(out)??assignment.exec(out),m=a??f;
  if(m&&m[2]&&!notDecl.has(m[2])){const d:Decl={line:j+1,indent:m[1]!,name:m[2],kind:a?'definition':'field',brace:a?out.includes('{'):false,colon:a?out.trimEnd().endsWith(':'):false};declarations.push(d);const ds=byName.get(d.name)??[];ds.push(d);byName.set(d.name,ds);}
 }
 return {code,tokens,declarations,byName};
}
function blockRange(f:File,l:Lexical,d:Decl,maxBody=MAX_BODY):Range{
 if(d.kind!=='definition'||!d.brace&&!d.colon)return{startLine:d.line,endLine:d.line};
 let end=d.line,depth=0;
 for(let n=d.line;n<=Math.min(f.lines.length,d.line+maxBody-1);n++){
  const code=l.code[n-1]!,trim=code.trim(),indent=/^[ \t]*/u.exec(code)![0];
  if(d.colon&&n>d.line&&trim&&(!code.startsWith(d.indent)||indent.length<=d.indent.length))break;
  if(d.brace){for(const c of code)if(c==='{')depth++;else if(c==='}')depth--;end=n;if(depth<=0)break;}
  else if(trim)end=n;
 }
 return {startLine:d.line,endLine:end};
}
function intervals(ns:Iterable<number>):Range[]{const out:Range[]=[];for(const n of [...new Set(ns)].sort((a,b)=>a-b)){const old=out.at(-1);if(old&&old.endLine+1===n)old.endLine=n;else out.push({startLine:n,endLine:n});}return out;}
function enumerate(r:Range,fn:(n:number)=>void){for(let n=r.startLine;n<=r.endLine;n++)fn(n);}
type Entry={spec:Spec;file:File;order:number[];explicit:Set<number>;wants:Set<number>;hits:number[];definitions:number[];related:number[];next?:number;moreBody:Range[];readonly:boolean};
import {literalChoice} from './literal-choice.js';
function plan(spec:Spec,file:File,l:Lexical,stage20=false,choices=false):Entry{
 const locate=literalChoice(spec.query??'',choices);
 const start=spec.from??1,total=file.lines.length;if(start>total+1)reject('STALE_CURSOR','Search cursor no longer exists in current file.');
 const maxBody=stage20?32:MAX_BODY;
 const explicit=new Set<number>(),wants=new Set<number>(),order:number[]=[];
 const insert=(n:number)=>{if(n>=1&&n<=total&&!wants.has(n)){wants.add(n);order.push(n);}};
 const h:number[]=[],names=new Set(spec.related),decls=l.declarations.filter(d=>d.line>=start&&d.kind==='definition'&&(spec.symbol?d.name===spec.symbol:spec.query?locate(file.lines[d.line-1]!)>=0:false));
 const matching=(n:number)=>spec.symbol?l.tokens[n-1]!.has(spec.symbol):spec.query?locate(file.lines[n-1]!)>=0:false;
 let next:number|undefined;for(let n=start;n<=total;n++)if(matching(n)){if(h.length>=spec.limit){next=n;break;}h.push(n);}
 // All candidates on the bounded hit page are visible, even when names are ambiguous.
 const defs=decls.slice(0,8),bodies=defs.map(d=>blockRange(file,l,d,maxBody));
 // A declaration beyond an early page of references is still useful. Bound its count,
 // and do not claim exhaustive lexical resolution when more candidates remain.
 if(decls.length>defs.length)next=Math.min(next??Number.MAX_SAFE_INTEGER,decls[defs.length]!.line);
 for(const d of defs)insert(d.line);
 for(const r of spec.ranges){if(r.endLine>total)reject('INVALID_ARGUMENT','Requested range exceeds current file; use the returned total lines.');enumerate(r,n=>explicit.add(n));insert(r.startLine);}
 // Include explicitly requested declarations and a few lexical in-file field/call dependencies
 // referenced by a displayed definition. No recursive/full repository sweep.
 if(spec.symbol&&spec.context!==0&&!spec.from){for(const r of bodies){for(let n=r.startLine;n<=r.endLine&&names.size<8;n++){
   for(const token of l.tokens[n-1]!){if(token===spec.symbol||names.has(token))continue;if(l.byName.get(token)?.some(d=>d.line<r.startLine||d.line>r.endLine)){names.add(token);if(names.size===8)break;}}
 }}}
 const allRelated=l.declarations.filter(d=>names.has(d.name)&&d.line>=start),relatives=allRelated.slice(0,12);
 if(spec.related.length&&allRelated.slice(12).some(d=>spec.related.includes(d.name)))next=Math.min(next??Number.MAX_SAFE_INTEGER,allRelated[12]!.line);
 for(const d of relatives)insert(d.line);
 for(const hit of h)insert(hit);
 for(const r of bodies)enumerate(r,insert);
 for(const r of spec.ranges)enumerate(r,insert);
 for(const d of relatives){const r=blockRange(file,l,d,maxBody);const span=stage20&&!spec.related.includes(d.name)?5:11;for(let n=r.startLine;n<=Math.min(r.endLine,r.startLine+span);n++)insert(n);}
 const effCtx=stage20&&spec.context>0?(h.length>=8?0:h.length>=4?Math.min(spec.context,1):spec.context):spec.context;
 for(let distance=1;distance<=effCtx;distance++)for(const n of h){insert(n-distance);insert(n+distance);}
 const moreBody=bodies.filter(r=>r.endLine-r.startLine+1===maxBody&&r.endLine<total).map(r=>({startLine:r.endLine+1,endLine:Math.min(total,r.endLine+16)}));
 return {spec,file,order,explicit,wants,hits:h,definitions:defs.map(d=>d.line),related:relatives.map(d=>d.line),next,moreBody,readonly:!canChange(file.path)};
}
function refused(call:ToolCall,code:string,output:string,revisions:Record<string,string>={}):ToolResult{return {callId:call.callId,status:'rejected',complete:false,output,revisions,evidence:[],data:{code}};}
export async function stage16Inspect(call:ToolCall,w:Workspace,signal?:AbortSignal,shared?:SharedSearchPage,stage20=false,choices=false):Promise<ToolResult>{
 const maxBytes=stage20?12288:MAX_BYTES,maxRows=stage20?300:MAX_ROWS;
 const a=call.args;if(!record(a)||a.also!==undefined&&(!Array.isArray(a.also)||a.also.length<1||a.also.length>=MAX_ITEM))reject('INVALID_ARGUMENT','also: one to three independent concrete inspections.');
 const specs=[parse(a,true),...((a.also??[]) as unknown[]).map(x=>parse(x,false))],paths=[...new Set(specs.map(s=>s.path))];
 if(process.platform==='win32'&&new Set(paths.map(p=>p.toLowerCase())).size!==paths.length)reject('INVALID_ARGUMENT','Use exactly one path spelling per file.');
 for(const p of paths){if(new Set(specs.filter(s=>s.path===p).flatMap(s=>s.revision?[s.revision]:[])).size>1)reject('INVALID_ARGUMENT','Conflicting expected revisions for one file.');}
 const reserve=256+specs.reduce((n,s)=>n+440+bytes(JSON.stringify(s.path))*3,0);if(reserve>maxBytes-1024)reject('INVALID_ARGUMENT','Too many or too long paths for bounded receipts.');
 const files=new Map<string,File>(),indexes=new Map<string,Lexical>(),revisions:Record<string,string>=Object.create(null),meta=await workspaceMeta(w);let readBytes=0;
 for(const p of paths){
  signal?.throwIfAborted();
  let f:File;try{const cached=shared?.files.get(p);if(cached)f=cached;else{if(shared&&shared.sourceBytes>=32*1024*1024)reject('FILE_LIMIT','Batch source budget exceeded; narrow scope.');f=await snapshot(w,p,true);if(shared){shared.files.set(p,f);shared.sourceBytes+=f.sourceReadBytes??0;}}}catch(e){const code=errorCode(e);return refused(call,/^[A-Z0-9_]{1,60}$/u.test(code)?code:'NOT_READABLE','A requested file could not be read safely; no inspection evidence.',{});}
  revisions[p]=f.revision;readBytes+=f.sourceReadBytes??0;
  if(specs.some(s=>s.path===p&&s.revision!==undefined&&s.revision!==f.revision))return refused(call,'STALE_CURSOR','STALE_CURSOR: read current range at '+p+' @'+f.revision,revisions);
  if(f.redacted||cleanText(f.path)!==f.path)return refused(call,'REDACTED_RANGE','Requested file is not eligible for literal inspection.',{});
  files.set(p,f);indexes.set(p,lexical(f.lines));
 }
 const entries=specs.map(s=>plan(s,files.get(s.path)!,indexes.get(s.path)!,stage20,choices));
 const chosen=new Map<string,Set<number>>(),sourceCap=maxBytes-reserve;let spent=0,count=0;
 // Round-robin independent demands. Deduplicate rows across both explicit and heuristic ranges;
 // do not charge or present the same physical row twice at the same revision.
 for(let i=0;i<Math.max(0,...entries.map(e=>e.order.length));i++){for(const e of entries){const n=e.order[i];if(n===undefined)continue;signal?.throwIfAborted();let set=chosen.get(e.file.path);
  if(set?.has(n))continue;const charge=bytes(e.file.lines[n-1]!)+26+(set?.size?0:bytes(e.file.path)+96);
  if(count>=maxRows||spent+charge>sourceCap)continue;if(!set){set=new Set();chosen.set(e.file.path,set);}set.add(n);spent+=charge;count++;
 }}
 const body:string[]=[],notes:string[]=[],evidence:Evidence[]=[],directedLiteralRanges:JsonObject[]=[],targetedSearchMatches:JsonObject[]=[],items:JsonObject[]=[];let complete=!meta.partial;const matched=new Map<string,Set<number>>();
 for(const [idx,e] of entries.entries()){
  const set=chosen.get(e.file.path)??new Set<number>();const shown=e.hits.filter(n=>set.has(n)),next=e.hits.find(n=>!set.has(n))??e.next;
  const gaps=intervals([...e.wants].filter(n=>!set.has(n))),explicit=intervals([...e.explicit].filter(n=>!set.has(n)));
  const ok=next===undefined&&!gaps.length&&!e.moreBody.length;complete&&=ok;
  let m=matched.get(e.file.path);if(!m){m=new Set();matched.set(e.file.path,m);}for(const n of shown)m.add(n);
  const continuation=next===undefined?undefined:{from:e.file.path+':'+next,revision:e.file.revision};
  const missingRows=new Set<number>();for(const r of [...gaps,...e.moreBody,...explicit])enumerate(r,n=>{if(!set.has(n))missingRows.add(n);});const missing=intervals(missingRows),first=missing.slice(0,5).map(r=>'L'+r.startLine+'-'+r.endLine).join(',');
  const pureRanges=stage20&&e.spec.symbol===undefined&&e.spec.query===undefined&&e.spec.related.length===0&&e.spec.ranges.length>0;
  if(!pureRanges||!ok||e.readonly||continuation||first){
   notes.push('#'+(idx+1)+' '+(ok?'complete':'partial')+' '+shown.length+' match(es); definition candidates '+e.definitions.filter(n=>set.has(n)).slice(0,8).join(',')+'; related candidates '+e.related.filter(n=>set.has(n)).slice(0,8).join(',')+
    (e.readonly?'; protected from edit':'')+(continuation?'; continue from='+JSON.stringify(continuation.from)+' revision='+continuation.revision:'')+
    (first?'; missing '+first+(missing.length>5?' and more':'')+'; read these exact rows @revision; long row uses offset.':''));
  }
  items.push({item:idx+1,path:e.file.path,revision:e.file.revision,complete:ok,matchedLinesReturned:shown.length,definitions:e.definitions.filter(n=>set.has(n)),related:e.related.filter(n=>set.has(n)),missing:missing.slice(0,200),missingMore:missing.length>200,readonly:e.readonly,...(e.moreBody.length?{additionalDefinitionRowsPossible:true}:{}),...(continuation?{next:continuation}:{})});
 }
 for(const [path,f] of files){const set=chosen.get(path);body.push(path+' @'+f.revision+' / '+f.lines.length+' lines');if(!set?.size)continue;
  for(const r of intervals(set)){body.push('L'+r.startLine+'-'+r.endLine);const rowOffset=body.length;body.push(...f.lines.slice(r.startLine-1,r.endLine));
   const ev={path,revision:f.revision,...r,complete:true};evidence.push(ev);directedLiteralRanges.push({...ev,rowOffset});
   const matchLines=[...(matched.get(path)??[])].filter(n=>n>=r.startLine&&n<=r.endLine).sort((x,y)=>x-y);if(matchLines.length)targetedSearchMatches.push({path,revision:f.revision,...r,matchLines});
  }}
 if(meta.partial)notes.push('[Partial workspace; absence outside these files is not established.]');
 const allPureRanges=stage20&&entries.every(e=>e.spec.symbol===undefined&&e.spec.query===undefined&&e.spec.related.length===0&&e.spec.ranges.length>0);
 if(!allPureRanges)notes.push('[Lexical candidates only; same-name declarations are not resolved to one definition.]');
 const output=[...body,...notes].join('\n');signal?.throwIfAborted();
 if(bytes(output)>maxBytes||count>maxRows)reject('SEARCH_PRESENTATION_LIMIT','Inspection exceeds page bound; use fewer ranges or a narrower symbol.');
 return {callId:call.callId,status:'ok',complete,output,evidence,revisions,data:{format:'search-ranges-v1',stage16InspectItems:items,stage16InspectForceFull:specs.some(s=>s.forceFull),stage14SourceReadBytes:readBytes,directedLiteralRanges,targetedSearchMatches,matchedLinesReturned:[...matched.values()].reduce((n,m)=>n+m.size,0),filesInspected:files.size}};
}
