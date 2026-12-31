import {randomUUID} from 'node:crypto';
import {open,rename,mkdir,readFile,lstat,unlink,link} from 'node:fs/promises';
import {dirname,join,resolve,basename} from 'node:path';
import type {Workspace} from '../contracts/index.js';
import {checkedRoot,checkedFutureDirectory,checkedPath,contained,digest,errorCode,listAllowedTextFiles,readAllowedBytes,reject,validateRelative,MAX_TREE_BYTES} from './policy.js';
export const fsMissing=(e:unknown)=>errorCode(e)==='ENOENT';
/** Ensure directory metadata and recovery journal are durable on platforms that permit fsync(dir). */
export async function syncDir(dir:string){let h;try{h=await open(dir,'r');await h.sync();}catch(e){if(!['EINVAL','EISDIR','EPERM','ENOTSUP','ENOSYS'].includes(errorCode(e)))throw e;}finally{await h?.close();}}
export async function writeDurable(file:string,buf:string|Buffer,mode=0o600,exclusive=false,precommit?:()=>Promise<void>){
 const dir=dirname(file),name=basename(file);const pinned=process.platform==='linux'?await open(dir,'r'):undefined;
 const expected=await lstat(dir,{bigint:true});let tmp='',staged=false,safeToUnlink=false;
 try{
  const pin=pinned?await pinned.stat({bigint:true}):expected;
  if(!expected.isDirectory()||expected.isSymbolicLink()||pin.dev!==expected.dev||pin.ino!==expected.ino)reject('STALE','Parent directory changed before staging.');
  const anchor=pinned?'/proc/self/fd/'+pinned.fd:dir,destination=join(anchor,name);tmp=join(anchor,'.agent-write-'+randomUUID());
  const h=await open(tmp,'wx',mode);staged=true;try{await h.writeFile(buf);await h.sync();}finally{await h.close();}
  await precommit?.();const current=await lstat(await checkedRoot(dir),{bigint:true});
  if(current.dev!==pin.dev||current.ino!==pin.ino)reject('STALE','Parent directory changed before atomic publication.');
  safeToUnlink=true;if(exclusive){await link(tmp,destination);await unlink(tmp);}else await rename(tmp,destination);staged=false;
  if(pinned)await pinned.sync();else await syncDir(dir);
 }finally{
  // Linux relative operations remain attached to the original directory even if the spelling is replaced.
  // On other platforms never follow an unverified alias, including for cleanup.
  if(staged&&!pinned&&!safeToUnlink){try{const x=await lstat(await checkedRoot(dir),{bigint:true});safeToUnlink=x.ino===expected.ino&&x.dev===expected.dev;}catch{/* no cleanup through a changed parent */}}
  try{if(staged&&(pinned||safeToUnlink))await unlink(tmp).catch(e=>{if(!fsMissing(e))throw e;});}finally{await pinned?.close();}
 }
}
export async function saveJson(file:string,data:unknown){await writeDurable(file,JSON.stringify(data));}
export async function loadJson<T>(file:string):Promise<T|undefined>{try{return JSON.parse(await readFile(file,'utf8')) as T;}catch(e){if(fsMissing(e))return undefined;throw e;}}
export async function optionalBytes(root:string,p:string):Promise<Buffer|null>{try{return await readAllowedBytes(root,p);}catch(e){if(fsMissing(e))return null;throw e;}}
/** Mutating the private tree is serialized by the host; a command is never mounted on this tree. */
export async function putTreeFile(root:string,p:string,b:Buffer,want:string|null,mode?:number,beforePublish?:()=>Promise<void>){
 const target=await checkedPath(root,p,true);const dir=dirname(target);
 await mkdir(dir,{recursive:true,mode:0o700});await checkedPath(root,p,true);
 const before=await optionalBytes(root,p);if((before===null?null:digest(before))!==want)reject('STALE','File changed immediately before writing: '+p);
 const currentMode=before===null?(mode??0o600):((await lstat(target)).mode&0o777);
 const prev=before===null?null:await lstat(target,{bigint:true});
 try{await writeDurable(target,b,(currentMode&0o111)|0o600,before===null,async()=>{
  await beforePublish?.();const path=await checkedPath(root,p,true);const latest=await optionalBytes(root,p);
  if((latest===null?null:digest(latest))!==want)reject('STALE','File content changed at publication.');
  if(prev){const n=await lstat(path,{bigint:true});if(n.ino!==prev.ino||n.dev!==prev.dev||n.nlink!==1n||n.ctimeNs!==prev.ctimeNs)reject('STALE','File identity changed at publication.');}
 });}catch(e){if(errorCode(e)==='EEXIST')reject('STALE','Path was created before apply: '+p);throw e;}
}
/** A filtered-out/unreadable/binary source path must not be reintroduced as a new file.
 * Stat only: no bytes from the original are re-imported or modified. */
export async function assertNewPath(w:Workspace,relative:string){
 await checkedRoot(w.sourceRoot);
 try{await lstat(await checkedPath(w.sourceRoot,relative,true));}catch(e){if(fsMissing(e))return;throw e;}
 reject('STALE','The original source already has an entry here. It cannot be claimed as a new path.');
}
export async function requirePrivate(dir:string){
 await checkedRoot(dir);const uid=process.getuid?.();if(uid===undefined)return;
 const st=await lstat(dir);if(st.uid!==uid||(st.mode&0o077)!==0)reject('INSECURE_STATE','Workspace metadata must be in an owner-only private directory.');
}
type SnapshotEntry={path:string;bytes:Buffer;mode:number};
async function runConcurrent<T>(items:readonly T[],limit:number,fn:(item:T)=>Promise<void>):Promise<void>{
 let next=0;
 const workers=Array.from({length:Math.min(limit,items.length)},async()=>{
  while(next<items.length){const item=items[next++]!;await fn(item);}
 });
 await Promise.all(workers);
}
async function writeSnapshotEntries(verifiedRoot:string,entries:readonly SnapshotEntry[]):Promise<void>{
 const dirs=new Set<string>();
 for(const e of entries){
  validateRelative(e.path);
  const d=dirname(join(verifiedRoot,...e.path.split('/')));
  if(d!==verifiedRoot)dirs.add(d);
 }
 for(const d of [...dirs].sort())await mkdir(d,{recursive:true,mode:0o700});
 await runConcurrent(entries,12,async e=>{
  const dest=join(verifiedRoot,...e.path.split('/'));
  try{
   const h=await open(dest,'wx',e.mode);
   try{await h.writeFile(e.bytes);}finally{await h.close();}
  }catch(err){if(errorCode(err)==='EEXIST')reject('STALE','Path was created before apply: '+e.path);throw err;}
 });
}
async function collectSnapshotEntries(source:string):Promise<{partial:boolean;entries:SnapshotEntry[]}>{
 const entries:SnapshotEntry[]=[];let total=0,partial=false;
 const listed=await listAllowedTextFiles(source,(p,b,m)=>{
  if(total+b.length>MAX_TREE_BYTES){partial=true;return;}
  total+=b.length;entries.push({path:p,bytes:b,mode:0o600|((m??0o600)&0o111)});
 });
 return{partial:partial||listed.partial,entries};
}
export async function copyTree(source:string,target:string):Promise<{partial:boolean;paths:string[]}>{
 const targetRoot=await checkedRoot(target);
 const {partial,entries}=await collectSnapshotEntries(source);
 await writeSnapshotEntries(targetRoot,entries);
 return{partial,paths:entries.map(e=>e.path)};
}
export type Metadata=Workspace&{partial:boolean;version:1};
/** Only the owner/host can bind entries. They live in private metadata, never a repo config. */
function savedEntries(x:unknown):string[]|undefined{
 if(x===undefined)return undefined;
 if(!Array.isArray(x)||!x.length||x.length>256||new Set(x).size!==x.length)reject('INVALID_TEST_ENTRY_SELECTION','Supply one or more unique, existing project-relative test entry files.');
 return x.map(p=>{validateRelative(p);if(!/\.(?:[cm]?js|[cm]?ts)$/i.test(p))reject('INVALID_TEST_ENTRY_SELECTION','Only supported Node test entry files are accepted.');return p as string;});
}
export async function createWorkspace(sourceRoot:string,stateDir:string,ownerTestEntries?:readonly string[],onInitialSnapshot?:(entries:readonly Readonly<SnapshotEntry>[],partial:boolean)=>void,select?:(source:string,paths:readonly string[])=>Promise<ReadonlySet<string>>,emptySnapshot=false):Promise<Workspace>{
 const entries=savedEntries(ownerTestEntries);
 const source=await checkedRoot(sourceRoot);const state=await checkedFutureDirectory(stateDir);if(contained(source,state))reject('STATE_OVERLAP','Use a private state directory outside the input repository.');
 // Reject a symlink in any existing ancestor before mkdir: never create a directory in the source via an alias.
 let ancestor=state;while(true){try{await checkedRoot(ancestor);break;}catch(e){if(!fsMissing(e))throw e;const up=dirname(ancestor);if(up===ancestor)throw e;ancestor=up;}}
 if(entries)for(const p of entries){await checkedPath(source,p);}
 const id=randomUUID(),dir=join(state,'workspaces',id);if(contained(dir,source))reject('STATE_OVERLAP','Scratch and source overlap.');
 await mkdir(state,{recursive:true,mode:0o700});await requirePrivate(state);const workspaces=join(state,'workspaces');await mkdir(workspaces,{recursive:true,mode:0o700});await requirePrivate(workspaces);await mkdir(dir,{mode:0o700});
 const root=join(dir,'tree'),base=join(dir,'base');for(const d of [root,base,join(dir,'plans'),join(dir,'ops')])await mkdir(d,{mode:0o700});
 const snapshot=emptySnapshot?{partial:true,entries:[] as SnapshotEntry[]}:await collectSnapshotEntries(source);
 if(select){
  // The host can narrow the verified snapshot, never introduce paths or bytes.
  const keep=await select(source,snapshot.entries.map(e=>e.path));
  snapshot.entries=snapshot.entries.filter(e=>keep.has(e.path));
 }
 const copiedPaths=new Set(snapshot.entries.map(e=>e.path));
 if(entries&&entries.some(p=>!copiedPaths.has(p)))reject('INVALID_TEST_ENTRY_SELECTION','A selected entry does not exist in the filtered baseline.');
 await Promise.all([writeSnapshotEntries(base,snapshot.entries),writeSnapshotEntries(root,snapshot.entries)]);
 const workspace={id,sourceRoot:source,root,stateDir:dir,...(entries?{ownerTestEntries:entries}:{})};
 await saveJson(join(dir,'workspace.json'),{...workspace,version:1,partial:snapshot.partial} satisfies Metadata);
 // Host-only consumer of verified bytes, after both trees have been written.
 // Never attach source bytes to workspace metadata or a resumed session.
 onInitialSnapshot?.(snapshot.entries,snapshot.partial);
 return workspace;
}
export async function workspaceMeta(w:Workspace):Promise<Metadata>{
 if(!w||!/^[0-9a-f-]{36}$/.test(w.id)||!w.stateDir||basename(w.stateDir)!==w.id||w.root!==join(w.stateDir,'tree')||contained(w.sourceRoot,w.root))reject('WORKSPACE_INVALID','Invalid workspace descriptor.');
 await requirePrivate(w.stateDir);await requirePrivate(w.root);await requirePrivate(join(w.stateDir,'base'));
 const meta=await loadJson<Metadata>(join(w.stateDir,'workspace.json'));if(!meta||meta.version!==1||(['id','root','stateDir','sourceRoot'] as const).some(k=>meta[k]!==w[k]))reject('WORKSPACE_INVALID','Workspace does not match its saved manifest.');
 const recorded=savedEntries(meta.ownerTestEntries),requested=savedEntries(w.ownerTestEntries);if(JSON.stringify(recorded)!==JSON.stringify(requested))reject('WORKSPACE_INVALID','Verification scope differs from the saved workspace.');
 return meta;
}
export async function openWorkspace(w:Workspace):Promise<Workspace>{const {id,root,stateDir,sourceRoot,ownerTestEntries}=await workspaceMeta(w);return{id,root,stateDir,sourceRoot,...(ownerTestEntries?{ownerTestEntries:[...ownerTestEntries]}:{})};}
export function canonicalGitPath(p:string):string{
 const bytes=Buffer.from(p,'utf8');if(bytes.every(c=>c>=33&&c<127&&c!==34&&c!==92))return p;
 return '"'+Array.from(bytes,c=>c===34?'\\"':c===92?'\\\\':c>=32&&c<127?String.fromCharCode(c):'\\'+c.toString(8).padStart(3,'0')).join('')+'"';
}
function splitLines(b:Buffer):string[]{return b.toString('utf8').match(/[^\n]*\n|[^\n]+$/g)??[];}
function renderLine(mark:string,s:string){return s.endsWith('\n')?mark+s:mark+s+'\n\\ No newline at end of file\n';}
/** One trimmed, standards-compatible unified hunk; preserves every original byte including CRLF/BOM. */
export function diffFile(path:string,before:Buffer|null,after:Buffer|null,context:3|96=3):string{
 validateRelative(path);if(before===null&&after===null||before?.equals(after??Buffer.alloc(0))&&after!==null)return '';
 const a=canonicalGitPath('a/'+path),b=canonicalGitPath('b/'+path);let s='diff --git '+a+' '+b+'\n';
 if(before===null)s+='new file mode 100644\n';else if(after===null)s+='deleted file mode 100644\n';
 const left=before?splitLines(before):[],right=after?splitLines(after):[];
 if(!left.length&&!right.length)return s;
 s+='--- '+(before===null?'/dev/null':a)+'\n+++ '+(after===null?'/dev/null':b)+'\n';
 let prefix=0,suffix=0;const min=Math.min(left.length,right.length);while(prefix<min&&left[prefix]===right[prefix])prefix++;
 while(suffix<min-prefix&&left[left.length-1-suffix]===right[right.length-1-suffix])suffix++;
 const skip=Math.max(0,prefix-context),tail=Math.max(0,suffix-context);const l=left.length-skip-tail,r=right.length-skip-tail;
 s+='@@ -'+(l?skip+1:skip)+','+l+' +'+(r?skip+1:skip)+','+r+' @@\n';
 for(const x of left.slice(skip,prefix))s+=renderLine(' ',x);
 for(const x of left.slice(prefix,left.length-suffix))s+=renderLine('-',x);
 for(const x of right.slice(prefix,right.length-suffix))s+=renderLine('+',x);
 for(const x of right.slice(right.length-suffix,right.length-tail))s+=renderLine(' ',x);return s;
}
export async function workspaceDiff(w:Workspace,reviewSignature?:(extended:string)=>void):Promise<string>{
 await workspaceMeta(w);const base=join(w.stateDir,'base');const original=await listAllowedTextFiles(base),now=await listAllowedTextFiles(w.root);if(original.partial||now.partial)reject('PARTIAL_TREE','Cannot export a complete patch from a partially readable private snapshot.');
 const paths=new Set([...original.paths,...now.paths]);const patches:string[]=[];
 let reviewBudget=1024*1024;
 for(const p of [...paths].sort()){
  const before=await optionalBytes(base,p),after=await optionalBytes(w.root,p);
  const patch=diffFile(p,before,after);patches.push(patch);
  // Extra context is local-only and comes from the exact same snapshot as the export.
  if(reviewSignature&&before&&after&&before.length+after.length<=reviewBudget&&/^-\s*(?:(?:static|async|export|pub)\s+)*(?:def|func|fn|function)\s+/mu.test(patch)){
   reviewBudget-=before.length+after.length;
   reviewSignature(diffFile(p,before,after,96));
  }
 }
 return patches.join('');
}
