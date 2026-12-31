/** Optional file presentation for a single pinned profile. No live transports
 * and no executable input. Paths and bytes are validated by the normal workspace
 * policy on every call. The only coalescing is inside this immutable read. */
import {lstat,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import type {Evidence,JsonObject,ToolCall,ToolDefinition,ToolResult,Workspace} from '../contracts/index.js';
import {cleanText} from '../context/sanitize.js';
import {checkedRoot,errorCode,listAllowedTextFiles,MAX_FILE,readAllowedBytes,decodeBytes,digest,readAllowedText,reject,validateRelative} from '../workspace/policy.js';
import {scopedSearchContext} from './focused-files.js';
import {workspaceMeta} from '../workspace/files.js';
import {symbols} from '../index/project-symbols.js';
import {resolveSymbolRead,formatDisambiguationOutput,formatSymbolNotFoundOutput} from './symbol-read.js';

const MAX_BYTES=32768,MAX_LINES=200,SEARCH_PAGE=5700,MAX_NUMBER=10_000_000;
const bytes=(s:string)=>Buffer.byteLength(s,'utf8');
function fields(a:JsonObject,allowed:string[]){
 if(!a||typeof a!=='object'||Array.isArray(a)||Object.keys(a).some(k=>!allowed.includes(k)))reject('INVALID_ARGUMENT','Unexpected file tool arguments.');
}
function integer(n:unknown,d:number,min:number,max:number){
 if(n===undefined)return d;if(typeof n!=='number'||!Number.isSafeInteger(n)||n<min||n>max)reject('INVALID_ARGUMENT','Integer outside the permitted range.');return n;
}
const rows=(s:string)=>{if(!s)return[];const r=s.split('\n');if(s.endsWith('\n'))r.pop();return r;};
export async function snapshot(w:Workspace,path:string,stage14=false){
 const physical=stage14?await readAllowedBytes(w.root,path):undefined;
 const {revision,text}=physical===undefined?await readAllowedText(w.root,path):{revision:digest(physical),text:decodeBytes(physical).text};
 // Redact BEFORE slicing. With an offset in a long line, a credential label
 // might have been on an earlier page. A changed view grants no exact evidence.
 const safe=cleanText(text);return {path,revision,lines:rows(safe),redacted:safe!==text,sourceReadBytes:physical?.length};
}
type File=Awaited<ReturnType<typeof snapshot>>;
const evidence=(f:File,a:number,b:number):Evidence=>({path:f.path,revision:f.revision,startLine:a,endLine:b,complete:true});
const header=(f:File,a:number,b:number)=>f.path+' @'+f.revision+' lines '+a+'-'+b+' / '+f.lines.length;
type Part={path:string;lo:number;hi:number;id:number;kind:'open'|'bounded';expected?:string;symbol?:string};
type Cursor={kind:'open'|'bounded'|'byte';path:string;revision:string;startLine:number;endLine:number;offset?:number};
type Span={lo:number;hi:number};
type BytePage={line:number;next:number;size:number};
const SYMBOL_NAME_RE=/^[\p{L}\p{N}_$.]{1,120}$/u;
function spec(path:unknown,start:unknown,end:unknown,id:number):Part{
 const p=validateRelative(path),lo=integer(start,1,1,MAX_NUMBER),hi=integer(end,MAX_NUMBER,lo,MAX_NUMBER);return {path:p,lo,hi,id,kind:end===undefined?'open':'bounded'};
}
function additional(s:unknown,id:number,stage15=false,compactRead033=false){
 if(typeof s!=='string'||s.length>1048)reject('INVALID_ARGUMENT','Expected a relative path or path:first-last.');
 if(compactRead033&&s.includes('#')){
  const ms=/^([^#:]+)#([\p{L}\p{N}_$.]{1,120})(?:@([a-f0-9]{64}))?$/u.exec(s);
  if(!ms)reject('INVALID_ARGUMENT','Expected path#symbol[@revision].');
  const p=validateRelative(ms[1]);
  return {path:p,lo:1,hi:MAX_NUMBER,id,kind:'bounded' as const,symbol:ms[2],...(ms[3]?{expected:ms[3]}:{})};
 }
 if(stage15&&s.includes(':')){const m=/^([^:]+):([1-9]\d{0,7})-([1-9]\d{0,7})@([a-f0-9]{64})$/u.exec(s);if(m)return {...spec(m[1],Number(m[2]),Number(m[3]),id),expected:m[4]};}
 if(!s.includes(':'))return spec(s,undefined,undefined,id);
 const m=/^([^:]+):([1-9]\d{0,7})-([1-9]\d{0,7})$/u.exec(s);if(!m)reject('PATH_DENIED','Invalid path or line range.');
 return spec(m[1],Number(m[2]),Number(m[3]),id);
}
function merge(parts:Part[]){
 const out:Part[]=[];for(const p of parts.toSorted((a,b)=>a.lo-b.lo||a.hi-b.hi)){
  const last=out.at(-1);if(last&&p.lo<=last.hi+1){last.hi=Math.max(last.hi,p.hi);last.id=Math.min(last.id,p.id);}else out.push({...p});
 }return out;
}
const safeCode=(e:unknown)=>{const c=errorCode(e);return /^[A-Z0-9_]{1,60}$/.test(c)?c:'NOT_READABLE';};
function utf8End(buf:Buffer,i:number){i=Math.min(i,buf.length);while(i>0&&i<buf.length&&(buf[i]!&192)===128)i--;return i;}

// Touch only the cloned, selected definitions. Legacy definitions and the
// approved-command description are not rewritten. Existing multi-call syntax works.
export function efficientFileSchemas(defs:ToolDefinition[],directed=false,targeted=false,stage14=false){
 const small=(n:string)=>defs.find(d=>d.name===n);
 const read=small('read');if(read){read.description='Bounded lines (1-based inclusive), revision for edit. Whole small file: path only. also: up to 4 paths or path:A-B. Long line: startLine + UTF-8 offset.';
  const p=read.parameters.properties as JsonObject;p.forceFull={type:'boolean'};p.also={type:'array',items:{type:'string'},maxItems:4};p.offset={type:'integer'};}
 const search=small('search');if(search){search.description='Literal, case-sensitive line search. context: 0–3 nearby lines. Continue with returned from=path:line. Partial is not absence.';
  const p=search.parameters.properties as JsonObject;p.context={type:'integer'};p.from={type:'string'};}
 const edit=small('edit');if(edit)edit.description='Unique exact replacements at raw SHA-256 revision. Create: revision/oldText null. Check per-file partial failures.';
 const check=small('verify');if(check)check.description='Configured native tests or independent protected oracle; no model command or host fallback.';
 const exec=small('exec');if(exec){const p=(exec.parameters.properties as JsonObject).argv as JsonObject;delete p.description;} // same prefixes already in exec.description
 if(directed){if(read)read.description='Read exact lines with revision; path alone reads a small file. also: up to 4 paths or path:A-B; overlapping ranges merge. Continue missing path/range, offset for a long line.';if(search)search.description='Literal search, optional path. context: 0–12 adjacent lines; small bounded declaration may be included. Continue with from=path:line. Partial is not absence.';if(edit)edit.description='Unique exact replacements at visible raw SHA-256 revision; successful receipt includes bounded diff. Create: revision/oldText null. Check individual outcomes.';}
 if(targeted){
  if(read){read.description='Exact lines with revision; also: up to 4 paths or path:A-B. Open remainder optional; finish missing requested ranges. Cursor: revision + range, offset for long line.';
   (read.parameters.properties as JsonObject).revision={type:'string',pattern:'^[a-f0-9]{64}$'};}
  if(search){search.description='Literal search; L ranges for narrow read; context: 0–12. Continue with from=path:line and returned revision. Partial is not absence.';
   (search.parameters.properties as JsonObject).revision={type:'string',pattern:'^[a-f0-9]{64}$'};}
 }
 if(stage14){if(read)read.description='Exact lines @revision. also: path:A-B; continue cursor only as needed. forceFull: literal.';if(search)search.description='Literal search. context 0–12; narrow read by L range. Continue with from + revision.';if(edit)edit.description='Unique visible oldText + raw revision. Create: both null. Receipt is not verification.';}
 return defs;
}
/** Max-min allocation only within a fresh multi-range read. Small bounded demands
 * finish first; a large early range does not consume every row before another file. */
function fairShare(total:number,wants:number[]){let left=Math.max(0,total),count=wants.length;const own=wants[0]??0;for(const demand of [...wants].sort((a,b)=>a-b)){if(demand>Math.floor(left/count))break;left-=demand;count--;if(!count)return own;}return Math.min(own,Math.floor(left/count));}
const revisionOK=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const cursor=(f:File,kind:Cursor['kind'],startLine:number,endLine:number,offset?:number):Cursor=>({kind,path:f.path,revision:f.revision,startLine,endLine,...(offset===undefined?{}:{offset})});
/** Subtract physical full lines (or the separately identified byte page) from each original request. */
function missingSpans(lo:number,hi:number,covered:readonly Span[]):Span[]{
 const out:Span[]=[];let at=lo;
 for(const s of covered.toSorted((a,b)=>a.lo-b.lo||a.hi-b.hi)){
  if(s.hi<at)continue;if(s.lo>hi)break;
  if(s.lo>at)out.push({lo:at,hi:Math.min(hi,s.lo-1)});at=Math.max(at,s.hi+1);if(at>hi)break;
 }
 if(at<=hi)out.push({lo:at,hi});return out;
}
function uniqueCursors(xs:Cursor[]):Cursor[]{
 const out:Cursor[]=[];
 for(const x of xs.toSorted((a,b)=>a.path.localeCompare(b.path,'en')||a.kind.localeCompare(b.kind,'en')||a.startLine-b.startLine||a.endLine-b.endLine)){
  const old=out.at(-1);if(old&&old.path===x.path&&old.revision===x.revision&&old.kind===x.kind&&x.kind!=='byte'&&x.startLine<=old.endLine+1)old.endLine=Math.max(old.endLine,x.endLine);
  else if(!old||JSON.stringify(old)!==JSON.stringify(x))out.push({...x});
 }
 return out;
}
function staleCursor(callId:string,f:File):ToolResult{
 return {callId,status:'rejected',complete:false,output:'STALE_CURSOR: revision changed; read current target range. '+f.path+' @'+f.revision,revisions:{[f.path]:f.revision},evidence:[],data:{code:'STALE_CURSOR'}};
}
function targetedNotice(c:Cursor){
 const {kind,path,revision,startLine,endLine,offset}=c;
 return '['+(kind==='open'?'more file lines; if needed':kind==='byte'?'continue UTF-8 line':'remaining requested lines')+'; read '+JSON.stringify({path,startLine,endLine,revision,...(offset===undefined?{}:{offset})})+']';
}
function outlineText(f:File,afterLine:number,maxBytes=1000):string{
 const items=symbols(f.path,f.lines.join('\n'),f.revision).sites
  .filter(s=>(s.kind==='def'||s.kind==='signal'||s.kind==='type')&&s.line>afterLine)
  .map(s=>(s.kind==='signal'?'sig:':'')+s.name+'@L'+s.line);
 if(!items.length)return '';
 let out='',used=0;
 for(let i=0;i<items.length;i++){
  const piece=(i?', ':'')+items[i]!,n=bytes(piece);
  const more=i+1<items.length?3:0;
  if(used+n+more>maxBytes){
   if(!out){const b=Buffer.from(items[i]!);return b.subarray(0,utf8End(b,Math.max(0,maxBytes-3))).toString('utf8')+'...';}
   return out+'...';
  }
  out+=piece;used+=n;
 }
 return out;
}
export async function efficientRead(call:ToolCall,w:Workspace,signal?:AbortSignal,directed=false,targeted=false,stage14=false,stage15=false,stage20=false,compactRead=false,wideReadCap=true,takeFocus?:(path:string)=>{line:number;symbol:string}|undefined):Promise<ToolResult>{
 const a=call.args;fields(a,['path','startLine','endLine','forceFull','also','offset',...(targeted?['revision']:[]),...(compactRead?['symbol','context']:[])]);
 if(a.forceFull!==undefined&&typeof a.forceFull!=='boolean'||a.also!==undefined&&(!Array.isArray(a.also)||a.also.length>4))reject('INVALID_ARGUMENT','Invalid read options.');
 const hasPrimarySymbol=compactRead&&a.symbol!==undefined;
 if(hasPrimarySymbol){
  if(typeof a.symbol!=='string'||!SYMBOL_NAME_RE.test(a.symbol.trim()))reject('INVALID_ARGUMENT','symbol must be a valid identifier or Class.method.');
  if(a.startLine!==undefined||a.endLine!==undefined||a.offset!==undefined)reject('INVALID_ARGUMENT','Do not combine symbol with startLine, endLine, or offset.');
 }
 const symbolContext=compactRead?integer(a.context,2,0,10):2;
 const pageBytes=stage20?24576:stage14&&a.forceFull!==true&&a.endLine===undefined&&a.offset===undefined&&a.also===undefined?8192:MAX_BYTES;
 const lineLimit=stage20?400:MAX_LINES;
 const first:Part=hasPrimarySymbol?{path:validateRelative(a.path),lo:1,hi:MAX_NUMBER,id:1,kind:'bounded',symbol:(a.symbol as string).trim()}:spec(a.path,a.startLine,a.endLine,1);
 const offset=integer(a.offset,0,0,MAX_FILE);
 if(a.offset!==undefined&&(a.startLine===undefined||a.endLine!==undefined&&a.endLine!==a.startLine||a.also!==undefined))reject('INVALID_ARGUMENT','offset uses one explicit startLine and no other range.');
 if(a.offset!==undefined)first.hi=first.lo;
 if(targeted&&(a.revision!==undefined&&(!revisionOK(a.revision)||a.also!==undefined&&!stage15)||offset>0&&!revisionOK(a.revision)))reject('INVALID_ARGUMENT','Revision-bound continuation requires one path and current raw SHA-256.');
 if(stage15&&revisionOK(a.revision))first.expected=a.revision;
 const groups=new Map<string,Part[]>([[first.path,[first]]]);const notes:string[]=[],ev:Evidence[]=[],out:string[]=[];
 const revisions:Record<string,string>=Object.create(null);let failures=0,goodFiles=0,used=0,lineCount=0,incomplete=false;
 const directedReadRanges:JsonObject[]=[],directedMissing:JsonObject[]=[],directedLiteralRanges:JsonObject[]=[];let directedDenied=false,rowCount=0;
 const targetedRequested:Cursor[]=[],targetedMissing:Cursor[]=[];
 let nextOffset:number|null=null,nextLine:number|null=null,sourceReadBytes=0;const brokenCodes=new Set<string>();
 const symbolMeta:JsonObject[]=[];
 function broken(id:number,c:string){failures++;brokenCodes.add(c);incomplete=true;notes.push('[item '+id+' '+c+']');if(directed&&['PROTECTED','PATH_DENIED','EACCES','EPERM','PERMISSION_DENIED'].includes(c))directedDenied=true;}
 for(const [i,s] of (Array.isArray(a.also)?a.also:[]).entries()){
  try{const p=additional(s,i+2,stage15,compactRead),g=groups.get(p.path);if(g)g.push(p);else groups.set(p.path,[p]);}catch(e){broken(i+2,safeCode(e));}
 }
 if(compactRead&&a.context!==undefined&&!hasPrimarySymbol&&![...groups.values()].flat().some(p=>p.symbol!==undefined))reject('INVALID_ARGUMENT','context requires symbol or path#symbol.');
 if(stage15){if(process.platform==='win32'&&new Set([...groups.keys()].map(p=>p.toLowerCase())).size!==groups.size)reject('INVALID_ARGUMENT','Use one exact path spelling per batch file.');for(const ps of groups.values()){const revisions=new Set(ps.map(p=>p.expected).filter(x=>x!==undefined));if(revisions.size>1)reject('INVALID_ARGUMENT','All ranges of one path require the same raw revision.');}}
 // Cursor notices also consume the same read byte budget. Account for the full JSON-escaped
 // path once per possible notice; never silently exceed the previous 32 KiB bound.
 const rawChunks=await Promise.all([...groups].map(async([p,parts])=>{
  signal?.throwIfAborted();try{return {file:await snapshot(w,p,stage14),parts};}catch(e){return {err:safeCode(e),parts};}
 }));
 // Only a bare read may use the native index. The snapshot, line and
 // exact symbol must agree. Repeated bare reads take the regular path.
 let focused=false;
 if(takeFocus&&stage20&&wideReadCap&&compactRead&&Object.keys(a).length===1){
  const f=rawChunks[0]?.file;
  if(f&&!f.redacted&&f.lines.length>140){
   const hint=takeFocus(f.path);
   if(hint&&SYMBOL_NAME_RE.test(hint.symbol)){
    const found=resolveSymbolRead(f.path,f.lines,hint.symbol,{context:3});
    if(found.kind==='found'&&!found.truncated&&found.def.startLine===hint.line&&
       found.endLine-found.startLine<72&&
       bytes(f.lines.slice(found.startLine-1,found.endLine).join('\n'))+128<bytes(f.lines.slice(0,120).join('\n'))){
     first.lo=found.startLine;first.hi=found.endLine;first.kind='bounded';
     notes.push('[Focused definition; partial file. Use startLine/endLine or forceFull for more.]');
     incomplete=true;focused=true;
    }
   }
  }
 }
 // Resolve optional symbol parts cleanly before layout/budgeting.
 const singleSymbolCall=hasPrimarySymbol&&a.also===undefined&&rawChunks.length===1&&rawChunks[0]!.parts.length===1;
 const chunks=rawChunks.map(c=>{
  if(!c.file)return c;
  const f=c.file,n=f.lines.length,resolvedParts:Part[]=[],chunkNotes:string[]=[],chunkMeta:JsonObject[]=[];
  let chunkTruncated=false,chunkUnresolved=false,foundCount=0,symbolParts=0;
  for(const p of c.parts){
   if(!p.symbol){resolvedParts.push(p);continue;}
   symbolParts++;
   if(targeted&&(stage15?p.expected!==undefined&&p.expected!==f.revision:a.revision!==undefined&&a.revision!==f.revision)){
    resolvedParts.push(p);
    continue;
   }
   const res=resolveSymbolRead(f.path,f.lines,p.symbol,{context:symbolContext,forceFull:a.forceFull===true});
   if(res.kind==='found'){
    foundCount++;
    resolvedParts.push({...p,lo:res.startLine,hi:res.endLine,kind:'bounded'});
    chunkNotes.push(`[symbol ${res.def.kind} ${res.def.qualifiedName} L${res.def.startLine}-${res.def.endLine}: ${res.def.signature}]`);
    if(res.truncated&&res.nextStart!==undefined&&res.nextEnd!==undefined){
     chunkTruncated=true;
     chunkNotes.push(`[symbol ${res.def.qualifiedName} truncated at L${res.endLine}; continue with read ${JSON.stringify({path:f.path,startLine:res.nextStart,endLine:res.nextEnd,revision:f.revision})}]`);
    }
    chunkMeta.push({
     path:f.path,revision:f.revision,symbol:p.symbol,resolved:res.def.qualifiedName,kind:res.def.kind,
     signature:res.def.signature,defStart:res.def.startLine,defEnd:res.def.endLine,
     returnedStart:res.startLine,returnedEnd:res.endLine,truncated:res.truncated,
     ...(res.truncated&&res.nextStart!==undefined&&res.nextEnd!==undefined?{nextCursor:{path:f.path,startLine:res.nextStart,endLine:res.nextEnd,revision:f.revision}}:{}),
    });
   }else if(res.kind==='ambiguous'){
    if(singleSymbolCall){
     const resTool:ToolResult={callId:call.callId,status:'ok',complete:false,output:formatDisambiguationOutput(f.path,f.revision,p.symbol,res.total,res.candidates),revisions:{[f.path]:f.revision},evidence:[],data:{format:'symbol-disambiguation-v1',path:f.path,revision:f.revision,symbol:p.symbol,ambiguous:true,total:res.total,candidates:res.candidates as unknown as JsonObject[]}};
     return {...c,singleSymbolResult:resTool};
    }
    chunkUnresolved=true;
    revisions[f.path]=f.revision;
    chunkNotes.push(formatDisambiguationOutput(f.path,f.revision,p.symbol,res.total,res.candidates));
   }else{
    if(singleSymbolCall){
     const resTool:ToolResult={callId:call.callId,status:'rejected',complete:false,output:formatSymbolNotFoundOutput(f.path,f.revision,p.symbol,res.candidates),revisions:{[f.path]:f.revision},evidence:[],data:{code:'SYMBOL_NOT_FOUND',path:f.path,revision:f.revision,symbol:p.symbol,candidates:res.candidates as unknown as JsonObject[]}};
     return {...c,singleSymbolResult:resTool};
    }
    chunkUnresolved=true;
    revisions[f.path]=f.revision;
    broken(p.id,'SYMBOL_NOT_FOUND');
    chunkNotes.push(formatSymbolNotFoundOutput(f.path,f.revision,p.symbol,res.candidates));
   }
  }
  if(!symbolParts)return {...c,parts:resolvedParts};
  // Adaptive representation (0.4.1): if the symbol expansion equals a small whole file,
  // or a plain full-file read at the same revision is actually smaller in UTF-8 output
  // bytes, return the plain range instead of symbol lines + annotations (fixes S14).
  // Explicit ranges, forceFull, truncation cursors, ambiguity and redaction never adapt.
  let parts=resolvedParts,adaptedPlain=false;
  if(groups.size===1&&!chunkTruncated&&!chunkUnresolved&&foundCount>0&&!f.redacted&&a.forceFull!==true&&symbolParts===c.parts.length&&n>0){
   const merged=merge(resolvedParts);
   const fullCovered=merged.length===1&&merged[0]!.lo===1&&merged[0]!.hi===n;
   const plainBytes=bytes(header(f,1,n)+'\n'+f.lines.join('\n'));
   const noticeReserve=directed?symbolParts*(2*(bytes(JSON.stringify(f.path))+230)):0;
   const fitsPlain=n<=lineLimit&&!(stage20&&wideReadCap&&n>140)&&plainBytes+64+bytes(notes.join('\n'))+bytes(chunkNotes.join('\n'))+noticeReserve<=pageBytes-1024;
   let plainSmaller=fullCovered;
   if(!plainSmaller&&symbolParts===1&&foundCount===1){
    const only=resolvedParts[0]!,start=only.lo,end=Math.min(only.hi,n);
    const symbolBytes=bytes(header(f,start,end)+'\n'+f.lines.slice(start-1,end).join('\n'))+1+bytes(chunkNotes.join('\n'));
    plainSmaller=plainBytes<symbolBytes;
   }
   if(plainSmaller&&fitsPlain){
    parts=[{path:f.path,lo:1,hi:n,id:Math.min(...resolvedParts.map(p=>p.id)),kind:'bounded'}];
    adaptedPlain=true;
   }
  }
  if(!adaptedPlain){
   if(chunkTruncated){
    incomplete=true;
    for(const m of chunkMeta){const nc=m.nextCursor as JsonObject|undefined;if(nc&&typeof nc.startLine==='number')nextLine??=nc.startLine;}
   }
   if(chunkUnresolved)incomplete=true;
   notes.push(...chunkNotes);
   symbolMeta.push(...chunkMeta);
  }
  return {...c,parts};
 });
 for(const c of chunks){if('singleSymbolResult' in c&&c.singleSymbolResult)return c.singleSymbolResult;}
 const isOpenLarge=(p:Part,f:File)=>stage20&&wideReadCap&&a.forceFull!==true&&a.offset===undefined&&p.kind==='open'&&p.lo===1&&(p.id!==1||a.startLine===undefined)&&f.lines.length>140;
 const outlineReserve=chunks.reduce((n,c)=>{
  if(!c.file||c.file.redacted)return n;
  const f=c.file;
  return n+merge(c.parts).reduce((m,p)=>m+(isOpenLarge(p,f)?bytes(f.path)+1060:0),0);
 },0);
 const reserve=1024+outlineReserve+(notes.length?bytes(notes.join('\n')):0)+(directed?[...groups.values()].flat().reduce((n,p)=>n+(targeted?2*(bytes(JSON.stringify(p.path))+230):bytes(JSON.stringify(p.path))+240),0):0);
 const slots=stage15&&a.also!==undefined&&a.forceFull!==true?chunks.flatMap(c=>c.file?merge(c.parts).map(p=>{
  const f=c.file!,last=Math.min(p.hi,f.lines.length),cap=isOpenLarge(p,f)?Math.min(lineLimit,120):lineLimit,n=Math.min(cap,Math.max(0,last-p.lo+1));
  let cost=bytes(header(f,p.lo,Math.max(p.lo,last)))+144;for(let i=p.lo;i<p.lo+n;i++)cost+=bytes(f.lines[i-1]!)+1;
  return {lines:n,bytes:Math.min(pageBytes,cost)};
 }):[]):[];
 const add=(s:string)=>{const row=rowCount;out.push(s);used+=bytes(s)+2;rowCount+=s.split('\n').length;return row;};
 function next(p:Part,n:number,b=0,rev?:string){incomplete=true;nextLine??=n;if(b>0)nextOffset=b;
  if(directed){const endLine=Math.min(p.hi,MAX_NUMBER);directedMissing.push({path:p.path,startLine:n,endLine,...(b?{offset:b}:{}),...(rev?{revision:rev}:{})});if(!targeted)notes.push('[partial; read '+JSON.stringify({path:p.path,startLine:n,endLine:b?n:endLine,...(b?{offset:b}:{}),forceFull:true})+'; current revision '+(rev??'unknown')+']');}
  else notes.push('[partial item '+p.id+'; read same path startLine='+n+(b?' offset='+b:'')+']');}
 for(const c of chunks){
  signal?.throwIfAborted();if(!c.file){for(const p of c.parts)broken(p.id,c.err??'NOT_READABLE');continue;}
  const f=c.file;sourceReadBytes+=f.sourceReadBytes??0;if(targeted&&(stage15?c.parts.some(p=>p.expected!==undefined&&p.expected!==f.revision):a.revision!==undefined&&a.revision!==f.revision))return staleCursor(call.callId,f);
  const shown:Span[]=[],bytePages:BytePage[]=[];
  if(f.redacted&&a.offset!==undefined){broken(1,'REDACTED_RANGE');continue;}
  goodFiles++;revisions[f.path]=f.revision;
  if(f.redacted){incomplete=true;notes.push('[redacted preview; no exact evidence for this file]');}
  for(const p of merge(c.parts)){
   const openLarge=isOpenLarge(p,f);
   const end=Math.min(p.hi,f.lines.length),base=header(f,p.lo,Math.max(p.lo,end));
   const budget=pageBytes-reserve-used;
   let available=budget-bytes(base)-16,lineCap=lineLimit-lineCount;
   if(slots.length){if(slots.length>1){available=Math.min(available,fairShare(budget,slots.map(s=>s.bytes))-bytes(base)-16);lineCap=fairShare(lineCap,slots.map(s=>s.lines));}slots.shift();}
   if(openLarge)lineCap=Math.min(lineCap,120);
   if(directed&&p.lo>end&&offset===0){add(f.path+' @'+f.revision+' (no lines from '+p.lo+'; total '+f.lines.length+')');continue;}
   if(available<128||lineCap===0||lineCount>=lineLimit){next(directed?{...p,hi:end}:p,p.lo,0,f.revision);continue;}
   if(p.lo>end){if(offset>0){broken(p.id,'INVALID_OFFSET');continue;}add(f.path+' @'+f.revision+' (no lines from '+p.lo+'; total '+f.lines.length+')');continue;}
   const line=f.lines[p.lo-1]!,inBytes=bytes(line);
   if(offset>0||inBytes+1>available){
    const b=Buffer.from(line);if(offset>b.length||offset<b.length&&(b[offset]!&192)===128){broken(p.id,'INVALID_OFFSET');continue;}
    const fin=utf8End(b,offset+Math.max(4,available-90));if(targeted&&!f.redacted)bytePages.push({line:p.lo,next:fin,size:b.length});
    add(f.path+' @'+f.revision+' line '+p.lo+' / '+f.lines.length+', UTF-8 bytes ['+offset+','+fin+') / '+b.length+'\n'+b.subarray(offset,fin).toString('utf8'));
    incomplete=true;if(fin<b.length)next(directed?{...p,hi:end}:p,p.lo,fin,f.revision);else {notes.push('[end of this line; earlier bytes not included]');if(p.lo<end)next(directed?{...p,hi:end}:p,p.lo+1,0,f.revision);}
    continue;
   }
   const v:string[]=[];let cost=0;
   for(let i=p.lo;i<=end&&v.length<lineCap&&lineCount+v.length<lineLimit;i++){const s=f.lines[i-1]!,n=bytes(s)+1;if(n+cost>available)break;v.push(s);cost+=n;}
   if(v.length){const last=p.lo+v.length-1,rowOffset=add(header(f,p.lo,last)+'\n'+v.join('\n'))+1;lineCount+=v.length;if(targeted&&!f.redacted)shown.push({lo:p.lo,hi:last});if(!f.redacted){ev.push(evidence(f,p.lo,last));if(directed){directedReadRanges.push({path:f.path,revision:f.revision,startLine:p.lo,endLine:last,totalLines:f.lines.length,complete:last===end});directedLiteralRanges.push({path:f.path,revision:f.revision,startLine:p.lo,endLine:last,rowOffset});}if(openLarge&&last<f.lines.length){const entries=outlineText(f,last,1000);if(entries)notes.push(`[outline ${f.path} L${last+1}-${f.lines.length}: ${entries}]`);}}}
   if(p.lo+v.length<=end)next(directed?{...p,hi:end}:p,p.lo+v.length,0,f.revision);
  }
  if(targeted&&!f.redacted){
   const covered=[...shown,...bytePages.map(b=>({lo:b.line,hi:b.line}))];
   for(const p of c.parts){
    const end=Math.min(p.hi,f.lines.length);if(end<p.lo)continue;
    targetedRequested.push(cursor(f,offset>0?'byte':a.offset!==undefined?'bounded':p.kind,p.lo,end,offset>0?offset:undefined));
    for(const span of missingSpans(p.lo,end,covered))targetedMissing.push(cursor(f,p.kind,span.lo,span.hi));
    for(const b of bytePages)if(b.line>=p.lo&&b.line<=end&&b.next<b.size)targetedMissing.push(cursor(f,'byte',b.line,b.line,b.next));
   }
  }
 }
 const missing=targeted?uniqueCursors(targetedMissing):[];
 if(targeted)notes.push(...missing.map(targetedNotice));
 const output=[...out,...notes].join('\n');
 if(targeted&&(bytes(output)>pageBytes||lineCount>lineLimit))reject('READ_PRESENTATION_LIMIT','Requested presentation exceeds the fixed page bound; narrow the range.');
 const status=failures?(goodFiles?'error':'rejected'):'ok';
 return{callId:call.callId,status,complete:!failures&&!incomplete,output,revisions,evidence:ev,
  data:{format:'read-ranges-v1',...(focused?{nativeFocus:true}:{}),...(stage14?{stage14SourceReadBytes:sourceReadBytes,...(failures&&ev.length===0&&brokenCodes.size===1?{code:[...brokenCodes][0]!}:{})}:{}),...(groups.size===1&&ev.length===1?{path:ev[0]!.path,revision:ev[0]!.revision,startLine:ev[0]!.startLine,endLine:ev[0]!.endLine}:{}),nextOffset,nextLine,failedItems:failures,...(directed?{directedReadRanges,directedMissing,directedLiteralRanges,...(directedDenied?{directedDenied:true}:{})}:{}),...(targeted?{targetedRequested:uniqueCursors(targetedRequested),targetedMissing:missing}:{}),...(symbolMeta.length?{symbolResolutions:symbolMeta}:{})}};
}
export function rangeGroups(hits:number[],total:number,around:number){
 const out:{lo:number;hi:number;hits:number[]}[]=[];
 for(const n of hits){const lo=Math.max(1,n-around),hi=Math.min(total,n+around),last=out.at(-1);
  if(last&&lo<=last.hi+1){last.hi=Math.max(last.hi,hi);last.hits.push(n);}else out.push({lo,hi,hits:[n]});}return out;
}
export type SharedSearchPage={pageBytes:number;files:Map<string,File>;listed?:Awaited<ReturnType<typeof listAllowedTextFiles>>;sourceBytes:number};
import {literalChoice} from './literal-choice.js';
export async function efficientSearch(call:ToolCall,w:Workspace,signal?:AbortSignal,focused=false,directed=false,targeted=false,stage14=false,shared?:SharedSearchPage,stage20=false,choices=false):Promise<ToolResult>{
 const a=call.args;fields(a,['query','path','limit','context','from',...(targeted?['revision']:[])]);const q=a.query;
 if(typeof q!=='string'||!q||q.length>2048||/[\r\n\0]/u.test(q))reject('INVALID_ARGUMENT','Expected a nonempty single-line literal.');
 const locate=literalChoice(q,choices);
 const searchCap=stage20?5600:SEARCH_PAGE;
 const pageBytes=shared?Math.max(900,Math.min(searchCap,shared.pageBytes)):stage20?5600:stage14&&a.context===undefined&&a.from===undefined?4500:SEARCH_PAGE;let sourceReadBytes=0;
 const context=integer(a.context,0,0,directed?12:3),limit=integer(a.limit,40,1,200);let filter:string|undefined,isFile=false;
 if(a.path!==undefined){filter=validateRelative(a.path);let d=await checkedRoot(w.root);for(const part of filter.split('/')){d=join(d,part);const st=await lstat(d);
  if(st.isSymbolicLink()||await realpath(d)!==d)reject('PATH_DENIED','Links and junctions are not search roots.');isFile=st.isFile();}}
 let fromPath:string|undefined,fromLine=1;if(a.from!==undefined){const m=typeof a.from==='string'&&/^([^:]+):([1-9]\d{0,7})$/u.exec(a.from);if(!m)reject('INVALID_ARGUMENT','from must be the returned path:line.');
  fromPath=validateRelative(m[1]);fromLine=integer(Number(m[2]),1,1,MAX_NUMBER);}
 if(targeted&&a.revision!==undefined&&(!revisionOK(a.revision)||fromPath===undefined))reject('INVALID_ARGUMENT','Search continuation revision requires from.');
 const meta=await workspaceMeta(w),listed=isFile?{paths:[filter!],partial:false}:shared?.listed??await listAllowedTextFiles(w.root);if(shared&&!isFile)shared.listed=listed;
 const paths=listed.paths.filter(p=>!filter||p===filter||p.startsWith(filter+'/')),begin=fromPath===undefined?0:paths.indexOf(fromPath);
 if(begin<0)reject('STALE_CURSOR','Search cursor no longer in scope; repeat without from.');
 const out:string[]=[],ev:Evidence[]=[],revisions:Record<string,string>=Object.create(null);
 let matched=0,inspected=0,used=0,returnedLines=0,partial=meta.partial||listed.partial,shortContext=false,nextFrom:string|null=null,failures=0;
 const directedLiteralRanges:JsonObject[]=[],targetedSearchMatches:JsonObject[]=[],discoveryMissing:JsonObject[]=[];let rowCount=0,nextRevision:string|undefined;
 const add=(v:string)=>{const row=rowCount;out.push(v);used+=bytes(v)+1;rowCount+=v.split('\n').length;return row;};
 outer:for(let k=begin;k<paths.length;k++){signal?.throwIfAborted();const p=paths[k]!;let f:File;
  try{const cached=shared?.files.get(p);if(cached)f=cached;else{
   if(shared&&shared.sourceBytes>=32*1024*1024){partial=true;failures++;break;}
   f=await snapshot(w,p,stage14);sourceReadBytes+=f.sourceReadBytes??0;if(shared){shared.sourceBytes+=f.sourceReadBytes??0;shared.files.set(p,f);}
  }}catch(e){if(isFile)throw e;partial=true;failures++;continue;}if(targeted)signal?.throwIfAborted();inspected++;if(targeted&&k===begin&&a.revision!==undefined&&a.revision!==f.revision)return staleCursor(call.callId,f);if(f.redacted)partial=true;
  const hits:number[]=[];const start=k===begin?fromLine:1;let remainder:number|undefined;
  for(let i=start;i<=f.lines.length;i++){if(locate(f.lines[i-1]!)<0)continue;if(hits.length+matched>=limit){remainder=i;break;}hits.push(i);}
  if(!hits.length){if(remainder){nextFrom=p+':'+remainder;nextRevision=f.revision;partial=true;break;}continue;}
  const pre=p+' @'+f.revision+' / '+f.lines.length+' lines';let head=false;
  const totalHits=matched+hits.length;
  const effectiveContext=stage20&&context>0?(!isFile?(totalHits>=4?0:totalHits>=2?Math.min(context,1):Math.min(context,2)):(hits.length>=8?0:hits.length>=4?Math.min(context,1):context)):context;
  if(effectiveContext<context)shortContext=true;
  let defaults=rangeGroups(hits,f.lines.length,effectiveContext);
  if(stage14&&isFile&&a.context===undefined&&a.from===undefined&&!f.redacted&&hits.length<=3&&remainder===undefined){
   const neighbors=rangeGroups(hits,f.lines.length,2),hitSet=new Set(hits);let added=0;
   for(const g of neighbors)for(let i=g.lo;i<=g.hi;i++)if(!hitSet.has(i))added+=bytes(f.lines[i-1]!)+1;
   if(added<=768)defaults=neighbors;
  }
  const neighborhoods=focused&&isFile&&a.context===undefined&&a.from===undefined&&remainder===undefined&&!f.redacted?scopedSearchContext(f.lines,hits,defaults,directed):defaults;
  for(const g of neighborhoods){
   const fit=pageBytes-used-(head?0:bytes(pre)+1)-160-(targeted?bytes(JSON.stringify(p))+140:0);let lo=g.lo,hi=lo-1,cost=0;
   // Deliver at least the first hit before spending the page on its neighbors.
   if(fit<160||returnedLines>=MAX_LINES){nextFrom=p+':'+g.hits[0];nextRevision=f.revision;partial=true;break outer;}
   const first=g.hits[0]!;let lead=0;for(let i=lo;i<=first;i++)lead+=bytes(f.lines[i-1]!)+1;
   if(lead>fit||first-lo+1>MAX_LINES-returnedLines){lo=first;shortContext||=lo!==g.lo;}
   for(let i=lo;i<=g.hi&&returnedLines+i-lo<MAX_LINES;i++){const s=f.lines[i-1]!,n=bytes(s)+1;if(cost+n>fit)break;hi=i;cost+=n;}
   if(hi<first&&matched){nextFrom=p+':'+first;nextRevision=f.revision;partial=true;break outer;}
   if(!head){add(pre);head=true;revisions[p]=f.revision;}
   if(hi<first){
    // The matching line itself is very long. Keep a bounded match-centered
    // snippet on scalar boundaries and give the actual read cursor; no line evidence.
    const line=f.lines[first-1]!,buf=Buffer.from(line),at=bytes(line.slice(0,locate(line)));
    const offset=utf8End(buf,Math.max(0,at-80)),end=utf8End(buf,offset+Math.max(4,Math.min(fit,2200)));
    add('L'+first+' partial UTF-8 ['+offset+','+end+')/'+buf.length+'; read startLine='+first+' offset='+offset+(targeted?' revision='+f.revision:'')+'\n'+buf.subarray(offset,end).toString('utf8'));
    if(shared)discoveryMissing.push({path:p,revision:f.revision,startLine:first,endLine:first,offset});
    hi=first;shortContext=true;partial=true;matched++;returnedLines++;
   }else{
    // The literal raw body is contiguous. Its first line number is explicit,
    // and the match locations follow from the case-sensitive query itself.
    const rowOffset=add('L'+lo+'-'+hi+'\n'+f.lines.slice(lo-1,hi).join('\n'))+1;returnedLines+=hi-lo+1;matched+=g.hits.filter(n=>n>=lo&&n<=hi).length;
    if(!f.redacted){ev.push(evidence(f,lo,hi));if(directed)directedLiteralRanges.push({path:f.path,revision:f.revision,startLine:lo,endLine:hi,rowOffset});if(targeted)targetedSearchMatches.push({path:f.path,revision:f.revision,startLine:lo,endLine:hi,matchLines:g.hits.filter(n=>n>=lo&&n<=hi)});}if(hi<g.hi||lo>g.lo){shortContext=true;partial=true;if(shared){if(lo>g.lo)discoveryMissing.push({path:p,revision:f.revision,startLine:g.lo,endLine:lo-1});if(hi<g.hi)discoveryMissing.push({path:p,revision:f.revision,startLine:hi+1,endLine:g.hi});}}
   }
   const missing=g.hits.find(n=>n>hi);if(missing!==undefined){nextFrom=p+':'+missing;nextRevision=f.revision;partial=true;break outer;}
  }
  if(remainder){nextFrom=p+':'+remainder;nextRevision=f.revision;partial=true;break;}
 }
 if(!out.length){
  add('No matching lines in the inspected portion.');
  if(!choices&&/[|\\]|\\\(|\\\.|\[[^\]]+\]/.test(q))add('[Note: search is literal, not regex; split terms with also:[{query:...}] or use {map:"terms"}.]');
 }
 if(nextFrom)add('[partial; continue search with from='+JSON.stringify(nextFrom)+(targeted&&nextRevision?' revision='+nextRevision:'')+']');
 if(shortContext)add('[some context or long-line text omitted; use read at the displayed range]');
 if(partial&&!nextFrom&&!shortContext)add('[partial, redacted or unreadable sources; narrow the scope; absence not established]');
 if(targeted)signal?.throwIfAborted();const output=out.join('\n');if(targeted&&bytes(output)>pageBytes)reject('SEARCH_PRESENTATION_LIMIT','Search page exceeds its fixed bound; narrow the query or path.');
 return{callId:call.callId,status:'ok',complete:!partial,output,evidence:ev,revisions,data:{format:'search-ranges-v1',...(stage14&&isFile?{stage14SourceReadBytes:sourceReadBytes}:{}),matchedLinesReturned:matched,filesInspected:inspected,failedFiles:failures,nextFrom,...(directed?{directedLiteralRanges}:{}),...(targeted?{targetedSearchMatches,...(nextFrom&&nextRevision?{targetedSearchNext:{from:nextFrom,revision:nextRevision}}:{})}:{}),...(shared&&discoveryMissing.length?{stage16DiscoveryMissing:discoveryMissing}:{})}};
}
