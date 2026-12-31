/**
 * Stage 20 edit visibility proof.
 * Verifies every edit operation's exact `oldText` and raw SHA-256 `revision` against
 * actual closed `read`/`search` function_call_output items present on the current wire.
 *
 * Crucially fixes the live metrics19 Timer failure mode:
 * - A cleanly rejected pre-write `edit` (e.g., INVALID_ARGUMENT, SCHEMA_INVALID, NO_MATCH,
 *   AMBIGUOUS, OVERLAP, NO_CHANGE, OWNER_WRITE_CONSTRAINT, PREFLIGHT_SYNTAX_ERROR) writes
 *   ZERO bytes to disk, so already-visible file evidence stays valid on the next turn.
 * - Any applied write, STALE revision mismatch, unknown outcome, pending edit, or exec
 *   strictly invalidates visibility for affected path(s).
 */
import type {JsonObject,PreparedRequest,StoredEvent,ToolCall} from '../contracts/index.js';
import {bindLines,isLineEdit,resolveLineEdit,type LineBinding} from './compact-edits.js';
import {visibleEditSpans} from '../context/visible-read.js';
import {classifyIntent} from './intent.js';
import {obj,rev} from './focused-progress.js';

const NON_MUTATING_REJECT_CODES=new Set([
 'INVALID_ARGUMENT',
 'SCHEMA_INVALID',
 'NO_MATCH',
 'AMBIGUOUS',
 'SUBSTRING_NOT_FOUND',
 'AMBIGUOUS_SUBSTRING',
 'OVERLAP',
 'NO_CHANGE',
 'OWNER_WRITE_CONSTRAINT',
 'WRITE_DENIED',
 'VISIBLE_EDIT_EVIDENCE_REQUIRED',
 'PREFLIGHT_SYNTAX_ERROR',
 'EDIT_LIMIT',
 'FILE_LIMIT',
 'NOT_TEXT',
 'PROTECTED',
 'PATH_DENIED',
]);

type Rows={revision:string;rows:Map<number,string>;bad:boolean};
// One definition of literal visibility for both edits and compact search.
// Local inspections have a real read receipt but do not count as model turns.
type LocalRead = Omit<StoredEvent,'kind'> & {kind:'local.read'};
export function stage20VisibleRows(req:PreparedRequest,events:readonly (StoredEvent|LocalRead)[],windowOnly=false){
 const localArgs=new Map<string,string>();
 const outputs=new Map<string,string>();
 const wireCalls=new Map<string,string>();
 for(const item of req.input){
  if(item.type==='function_call_output'&&typeof item.call_id==='string'&&typeof item.output==='string'){
   if(outputs.has(item.call_id))return undefined;
   outputs.set(item.call_id,item.output);
  }else if(item.type==='function_call'&&typeof item.call_id==='string'&&typeof item.name==='string'){
   if(wireCalls.has(item.call_id))return undefined;
   wireCalls.set(item.call_id,item.name);
   if(item.call_id.startsWith('local060_')&&item.name==='read'&&typeof item.arguments==='string')localArgs.set(item.call_id,item.arguments);
  }
 }

 const current=new Map<string,Rows>();
 const issued=new Map<string,{name:string;args:JsonObject}>();
 const pendingEdits=new Set<string>();
 let total=0,bad=false;

 function clear(path?:string){
  if(path===undefined){current.clear();total=0;return;}
  total-=current.get(path)?.rows.size??0;
  current.delete(path);
 }
 function fenceMutation(c:{name:string;args:JsonObject}){
  if(c.name==='exec'){clear();return;}
  if(c.name!=='edit')return;
  if(typeof c.args.path==='string'){clear(c.args.path);return;}
  if(Array.isArray(c.args.files)&&c.args.files.length>0&&c.args.files.length<=16&&c.args.files.every(f=>obj(f)&&typeof f.path==='string')){
   for(const f of c.args.files)if(obj(f)&&typeof f.path==='string')clear(f.path);
   return;
  }
  const ops=c.args.operations;
  if(!Array.isArray(ops)||ops.length===0||ops.length>32||ops.some(o=>!obj(o)||typeof o.path!=='string')){clear();return;}
  for(const o of ops)if(obj(o)&&typeof o.path==='string')clear(o.path);
 }
 function observe(path:string,revision:string){
  const prev=current.get(path);
  if(prev?.revision===revision)return prev;
  clear(path);
  if(current.size>=1024){bad=true;return;}
  const r:Rows={revision,rows:new Map(),bad:false};
  current.set(path,r);
  return r;
 }

 for(const e of events){
  if(e.sessionId!==req.scope.sessionId||e.branchId!==req.scope.branchId)continue;
  const p=e.payload;
  if(e.kind==='model.completed'&&Array.isArray(p.output)){
   for(const i of p.output){
    if(!obj(i)||i.type!=='function_call'||typeof i.call_id!=='string'||typeof i.name!=='string')continue;
    if(issued.has(i.call_id)){bad=true;break;}
    let args:JsonObject={};
    try{const parsed:unknown=typeof i.arguments==='string'?JSON.parse(i.arguments):null;if(obj(parsed))args=parsed;}catch{/* invalid args */}
    const c={name:i.name,args};
    issued.set(i.call_id,c);
    if(c.name==='edit')pendingEdits.add(i.call_id);
    else if(c.name==='exec')clear();
   }
   continue;
  }
  if(e.kind==='local.read'){
   if(typeof p.callId!=='string'||!p.callId.startsWith('local060_')||e.windowId!==req.scope.windowId||
      p.status!=='ok'||typeof p.localArgs!=='string'||localArgs.get(p.callId)!==p.localArgs||
      !outputs.has(p.callId)||outputs.get(p.callId)!==p.output)continue;
   if(issued.has(p.callId))return undefined;
   issued.set(p.callId,{name:'read',args:{}});
  }else if(e.kind!=='tool.result')continue;
  if(typeof p.callId!=='string')continue;
  const c=issued.get(p.callId);
  if(!c)continue;
  pendingEdits.delete(p.callId);

  if(c.name==='edit'){
   const code=obj(p.data)&&typeof p.data.code==='string'?p.data.code:p.output==='SCHEMA_INVALID'?'SCHEMA_INVALID':'';
   const cleanlyRejectedPreWrite=p.status==='rejected'&&p.complete===true&&NON_MUTATING_REJECT_CODES.has(code);
   if(!cleanlyRejectedPreWrite)fenceMutation(c);
  }else if(c.name==='exec'&&p.status!=='rejected'){
   clear();
  }

  if(obj(p.revisions)){
   for(const [path,r] of Object.entries(p.revisions))if(rev(r))observe(path,r);
  }
  if(windowOnly&&e.windowId!==req.scope.windowId)continue;
  if(wireCalls.get(p.callId)!==c.name||!outputs.has(p.callId)||outputs.get(p.callId)!==p.output)continue;
  if(c.name!=='read'&&c.name!=='search')continue;

  for(const span of visibleEditSpans(p)){
   const f=current.get(span.path);
   if(!f||f.revision!==span.revision||f.bad)continue;
   const rows=span.text.split('\n');
   if(rows.length!==span.endLine-span.startLine+1){f.bad=true;continue;}
   for(const [j,row] of rows.entries()){
    const line=span.startLine+j,prior=f.rows.get(line);
    if(prior!==undefined&&prior!==row){f.bad=true;break;}
    if(prior===undefined){f.rows.set(line,row);total++;}
    if(total>32_768){bad=true;break;}
   }
  }
 }

 // Any unanswered edit call conservatively fences its target path(s).
 for(const id of pendingEdits){
  const c=issued.get(id);
  if(c)fenceMutation(c);
 }
 if(bad)return undefined;

 return current;
}

export function stage20EditEvidence(
 req:PreparedRequest,
 events:readonly StoredEvent[],
 calls:readonly ToolCall[],
 task:string,
 bindings?:LineBinding[],
 issues?:Map<string,string>,
):string[]{
 const edits=calls.filter(c=>c.name==='edit');
 if(!edits.length||edits.length>32)return [];
 const constraints=classifyIntent(task).constraints;
 if(constraints.noTreeWrites)return [];

 const current=stage20VisibleRows(req,events);
 if(!current)return [];
 const runs=new Map<string,string[]>();
 function literalRuns(path:string,f:Rows):string[]{
  const cached=runs.get(path);
  if(cached)return cached;
  const sorted=[...f.rows].sort((a,b)=>a[0]-b[0]);
  const out:string[]=[],buf:string[]=[];
  let last=0;
  for(const [n,row] of sorted){
   if(buf.length&&n!==last+1){out.push(buf.join('\n'));buf.length=0;}
   buf.push(row);last=n;
  }
  if(buf.length)out.push(buf.join('\n'));
  runs.set(path,out);
  return out;
 }

 return edits.filter(raw=>{
  let c=raw,binding:LineBinding|undefined;
  if(bindings && isLineEdit(raw)){
   binding=bindLines(raw,current,issues);
   if(!binding)return false;
   const expanded=resolveLineEdit(raw,[binding]);
   if(!expanded)return false;
   c=expanded;
  }
  const ops=c.args.operations;
  if(!Array.isArray(ops)||!ops.length||ops.length>32)return false;
  const allowed=ops.every(op=>{
   if(!obj(op)||typeof op.path!=='string')return false;
   if(op.oldText===null&&op.revision===null)return !constraints.noNewFiles;
   if(typeof op.oldText!=='string'||!op.oldText||!rev(op.revision))return false;
   const f=current.get(op.path);
   if(!f||f.bad||f.revision!==op.revision)return false;
   const old=op.oldText.replace(/\r\n|\r/g,'\n');
   return literalRuns(op.path,f).some(s=>s.includes(old));
  });
  if(allowed&&binding)bindings!.push(binding);
  return allowed;
 }).map(c=>c.callId);
}
