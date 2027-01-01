/** The only input path and text policy used by the tree copy, tools AND memory.
 * User input never names a host path. Content revisions hash original bytes.
 * This filters project inputs; it is NOT an execution sandbox or a DLP guarantee.
 */
import {createHash} from 'node:crypto';
import {constants as C} from 'node:fs';
import {lstat,open,opendir,readdir,readlink,realpath} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,parse,resolve,sep,win32} from 'node:path';
export const MAX_FILE=1024*1024, MAX_TREE_BYTES=32*1024*1024, MAX_FILES=4096;
const excluded=new Set(['node_modules','vendor','dist','build','coverage','target','venv','env','__pycache__','secrets','credentials','private','bower_components']);
const reserved=/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/iu;
const sensitive=/^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|(?:.*[._-])?(?:credentials?|passwd|passwords?|secrets?|tokens?|private[_-]?key)(?:[._-].*)?|netrc|npmrc|pip\.conf|kubeconfig|service[_-]?account(?:[_.-].*)?|auth\.json)$/i;
const binaryOrSecret=/\.(?:pem|key|p12|pfx|jks|kdbx?|keystore|der|crt|cer|age|gpg|pgp|asc|env|sqlite\d*|db|log|zip|tgz|gz|tar|7z|bz2|xz|png|jpe?g|gif|webp|bmp|tiff?|ico|pdf|mp[34]|avi|mkv|mov|woff2?|ttf|otf|wasm|bin|exe|dll|so|dylib|o|class|pyc|jar|docx?|xlsx?|pptx?)$/i;
export class PolicyError extends Error{constructor(readonly code:string,message:string){super(message);}}
export function reject(code:string,message:string):never{throw new PolicyError(code,message);}
export function errorCode(err:unknown):string{return err instanceof PolicyError?err.code:(err as NodeJS.ErrnoException)?.code??'FAILED';}
export function validateRelative(p:unknown):string{
 if(typeof p!=='string'||!p||p.length>1024||isAbsolute(p)||win32.isAbsolute(p)||/[\\:\x00-\x1f\x7f]/.test(p))reject('PATH_DENIED','Expected a portable project-relative path without traversal.');
 for(const c of p.split('/')){if(!c||c==='.'||c==='..'||c.startsWith('.')||/[ .]$/.test(c)||c.length>230||reserved.test(c)||excluded.has(c.toLowerCase())||sensitive.test(c)||binaryOrSecret.test(c))reject('PATH_DENIED','Protected or invalid project path.');}
 return p;
}
export const isConventionalFixture=(p:string)=>/(?:^|\/)(?:__fixtures__|fixtures?|testdata|test-data|__snapshots__)(?:\/|$)|\.snap$/iu.test(p);
/** Narrow create-only exception for the edit tool, never for native exec imports or an existing file. */
export function canCreateDiagnosticTest(p:string):boolean{
 validateRelative(p);return !isConventionalFixture(p)&&!/(?:^|\/)__mocks__(?:\/|$)/iu.test(p)&&/(?:^|\/)[^/]+\.test\.(?:js|mjs|cjs)$/.test(p);
}
export function canChange(p:string):boolean{
 validateRelative(p);return !isConventionalFixture(p)&&!/(?:^|\/)(?:tests?|specs?|__tests__|__mocks__)(?:\/|$)|(?:^|[./_-])(?:test|spec|check)(?:[./_-]|$)|(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|(?:vitest|jest|playwright|mocha)\.config\.[^/]+)$/i.test(p);
}
export function ensureWritable(p:string){if(!canChange(p))reject('PROTECTED','Verification inputs and test manifests cannot be edited by a model tool.');}
export const digest=(b:Buffer|string):string=>createHash('sha256').update(b).digest('hex');
export function decodeBytes(bytes:Buffer):{raw:string;text:string;bom:boolean}{
 let raw:string;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}catch{reject('NOT_TEXT','Not valid UTF-8 text.');}
 if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(raw!))reject('NOT_TEXT','Binary or control characters are excluded.');
 if(/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,}|xox[baprs]-[a-zA-Z0-9-]{14,}|AIza[0-9A-Za-z_-]{35})\b/.test(raw!))reject('SENSITIVE','Sensitive content excluded.');
 if(/\bBearer[ \t]+[a-z0-9._~+/=-]{6,}|\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|auth[_-]?token|private[_-]?key)\b["']?\s*[:=]\s*["'][^$<\s'"]{3,}["']|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/i.test(raw!))reject('SENSITIVE','Sensitive content excluded.');
 const bom=raw!.startsWith('\uFEFF');const physical=bom?raw!.slice(1):raw!;return{raw:physical,text:physical.replace(/\r\n|\r/g,'\n'),bom};
}
function eqPath(a:string,b:string){return process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;}
export function contained(root:string,p:string){const a=resolve(root),b=resolve(p);return eqPath(a,b)|| (process.platform==='win32'?b.toLowerCase():b).startsWith((process.platform==='win32'?a.toLowerCase():a)+(a.endsWith(sep)?'':sep));}
/** Only Apple's two ordinary system temp/var aliases are admitted at the root
 * boundary. Never resolve a user-created link, including an alias within /var.
 * Verify the actual system symlink, its protected parents and its exact target.
 * All subsequent working paths use the canonical absolute spelling. */
async function darwinSystemRoot(absolute:string):Promise<string>{
 const pair=[['/var','/private/var'],['/tmp','/private/tmp']].find(([from])=>absolute===from||absolute.startsWith(from+'/'));
 if(!pair)return absolute;
 const [from,target]=pair as [string,string];
 const [root,privateDir,alias,dest]=await Promise.all([lstat('/'),lstat('/private'),lstat(from),lstat(target)]);
 const protectedDir=(st:typeof root)=>st.isDirectory()&&!st.isSymbolicLink()&&st.uid===0&&(st.mode&0o022)===0;
 // /private/tmp may intentionally be sticky world-writable; it is still root-owned.
 if(!protectedDir(root)||!protectedDir(privateDir)||!alias.isSymbolicLink()||alias.uid!==0||!dest.isDirectory()||dest.isSymbolicLink()||dest.uid!==0||
    resolve(dirname(from),await readlink(from))!==target||await realpath(from)!==target||await realpath(target)!==target)
  reject('PATH_DENIED','System temp alias could not be verified.');
 return target+absolute.slice(from.length);
}
/**
 * Boundary-only alias canonicalization. Never resolve a symlink and then trust its target.
 * On NTFS each requested component, its canonical spelling and both parents must identify
 * the same ordinary filesystem objects. A short spelling is NOT accepted in model paths.
 */
export async function checkedRoot(root:string):Promise<string>{
 const original=resolve(root);
 const absolute=process.platform==='darwin'?await darwinSystemRoot(original):original;
 if(process.platform!=='win32'){
  const st=await lstat(absolute);if(!st.isDirectory()||st.isSymbolicLink()||await realpath(absolute)!==absolute)reject('PATH_DENIED','Directory contains a link or is not an ordinary directory.');return absolute;
 }
 const volume=parse(absolute).root;
 if(!/^[A-Z]:\\$/i.test(volume))reject('PATH_DENIED','Only ordinary local Windows volumes are supported (not UNC/device paths).');
 let parent=volume;
 for(const name of absolute.slice(volume.length).split(sep).filter(Boolean)){
  if(name.includes(':')||/[ .]$/.test(name)||reserved.test(name))reject('PATH_DENIED','Invalid Windows root component.');
  const input=join(parent,name),s=await lstat(input,{bigint:true});
  if(!s.isDirectory()||s.isSymbolicLink())reject('PATH_DENIED','Root contains a link or junction.');
  const real=await realpath(input),canonical=await lstat(real,{bigint:true});
  const a=await lstat(parent,{bigint:true}),b=await lstat(dirname(real),{bigint:true});
  const spelling=eqPath(basename(real),name)||/^[^ .~]{1,6}~[0-9]+(?:\.[^ .]{1,3})?$/iu.test(name);
  if(!spelling||!eqPath(parent,dirname(real))||!canonical.isDirectory()||canonical.isSymbolicLink()||s.dev!==canonical.dev||s.ino!==canonical.ino||s.ino===0n||a.dev!==b.dev||a.ino!==b.ino||a.ino===0n)reject('PATH_DENIED','Root alias is not a verifiable spelling of the same directory.');
  parent=real;
 }
 return parent;
}
/** Canonicalize the existing directory prefix without creating anything. Reject reparse ancestors even with a missing suffix. */
export async function checkedFutureDirectory(input:string):Promise<string>{
 const absolute=resolve(input);let p=absolute;const pending:string[]=[];
 for(;;){try{return join(await checkedRoot(p),...pending.toReversed());}catch(e){if(errorCode(e)!=='ENOENT'||dirname(p)===p)throw e;
   const n=basename(p);if(process.platform==='win32'&&(n.includes(':')||/[ .]$/.test(n)||reserved.test(n)))reject('PATH_DENIED','Invalid prospective state component.');
   pending.push(n);p=dirname(p);
 }}
}
/** Every existing ancestor must be ordinary and resolve to itself, including Windows reparse points/junctions. */
export async function checkedPath(root:string,rel:string,allowMissing=false):Promise<string>{
 validateRelative(rel);const r=await checkedRoot(root);const parts=rel.split('/');let current=r;
 for(let i=0;i<parts.length;i++){current=join(current,parts[i]!);
  let s;try{s=await lstat(current);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT'&&allowMissing){return join(r,...parts);}throw e;}
  // APFS/HFS volumes may be case- or normalization-insensitive. Use the exact
  // enumerated spelling; an alternate spelling of an existing object is not a
  // second model path even if realpath happens to echo the caller's spelling.
  if(process.platform==='darwin'&&!(await readdir(dirname(current))).includes(parts[i]!))reject('PATH_DENIED','Use the exact enumerated project path spelling.');
  if(s.isSymbolicLink()||!eqPath(await realpath(current),current)||(i<parts.length-1&&!s.isDirectory())||(i===parts.length-1&&(!s.isFile()||s.nlink!==1)))reject('PATH_DENIED','Only ordinary project files without aliases are accessible.');
 }
 return current;
}
async function readVerifiedFileBytes(p:string,before:Awaited<ReturnType<typeof lstat>>):Promise<Buffer>{
 if(before.size>MAX_FILE)reject('FILE_LIMIT','File exceeds the 1 MiB policy limit.');
 const h=await open(p,C.O_RDONLY|(C.O_NOFOLLOW??0)|(C.O_NONBLOCK??0));
 try{const f=await h.stat();if(!f.isFile()||f.nlink!==1||f.dev!==before.dev||f.ino!==before.ino||f.size>MAX_FILE)reject('STALE','File identity changed while opening.');
  const b=Buffer.alloc(f.size);let n=0;while(n<b.length){const k=await h.read(b,n,b.length-n,n);if(!k.bytesRead)break;n+=k.bytesRead;}
  const end=await h.stat();const named=await lstat(p);if(named.isSymbolicLink()||!eqPath(await realpath(p),p)||n!==f.size||end.size!==f.size||end.mtimeMs!==f.mtimeMs||end.ctimeMs!==f.ctimeMs||named.ino!==f.ino||named.dev!==f.dev||end.nlink!==1)reject('STALE','File changed while reading.');
  decodeBytes(b);return b;
 }finally{await h.close();}
}
export async function readAllowedBytes(root:string,relative:string):Promise<Buffer>{
 const p=await checkedPath(root,relative);const before=await lstat(p);
 if(before.size>MAX_FILE)reject('FILE_LIMIT','File exceeds the 1 MiB policy limit.');
 const h=await open(p,C.O_RDONLY|(C.O_NOFOLLOW??0)|(C.O_NONBLOCK??0));
 try{const f=await h.stat();if(!f.isFile()||f.nlink!==1||f.dev!==before.dev||f.ino!==before.ino||f.size>MAX_FILE)reject('STALE','File identity changed while opening.');
  const b=Buffer.alloc(f.size);let n=0;while(n<b.length){const k=await h.read(b,n,b.length-n,n);if(!k.bytesRead)break;n+=k.bytesRead;}
  const end=await h.stat();const named=await lstat(await checkedPath(root,relative));if(n!==f.size||end.size!==f.size||end.mtimeMs!==f.mtimeMs||end.ctimeMs!==f.ctimeMs||named.ino!==f.ino||named.dev!==f.dev||end.nlink!==1)reject('STALE','File changed while reading.');
  decodeBytes(b);return b;
 }finally{await h.close();}
}
export async function readAllowedText(root:string,relative:string):Promise<{path:string;revision:string;text:string}>{
 const b=await readAllowedBytes(root,relative);return{path:relative,revision:digest(b),text:decodeBytes(b).text};
}
/** 'partial' means there might be additional eligible matches: unreadable entries, races, or a resource limit. */
export async function listAllowedTextFiles(root:string,visit?:(path:string,bytes:Buffer,mode?:number)=>void,signal?:AbortSignal):Promise<{paths:string[];partial:boolean}>{
 const r=await checkedRoot(root);const paths:string[]=[];let count=0,bytes=0,partial=false,stopped=false;
 async function walk(folder:string,prefix:string,depth:number):Promise<void>{
  if(depth>32){partial=true;return;}let names:string[]=[];
  try{const d=await opendir(folder);for await(const ent of d){if(++count>24_000){partial=true;stopped=true;break;}names.push(ent.name);}}catch{partial=true;return;}
  names.sort();
  // Bound in-flight reads and retain deterministic depth-first admission order.
  for(let start=0;start<names.length;start+=8){
   signal?.throwIfAborted();if(stopped)return;
   const batch=await Promise.all(names.slice(start,start+8).map(async name=>{
    const rel=prefix?prefix+'/'+name:name;
    try{validateRelative(rel);}catch{return;}
    try{
     const p=join(folder,name),s=await lstat(p);
     if(s.isSymbolicLink()||!eqPath(await realpath(p),p))return;
     if(s.isDirectory())return {p,rel};
     if(!s.isFile()||s.nlink!==1)return;
     if(s.size>MAX_FILE){partial=true;return;}
     return {p,rel,b:await readVerifiedFileBytes(p,s),mode:s.mode};
    }catch(e){if(!['NOT_TEXT','SENSITIVE','PATH_DENIED'].includes(errorCode(e)))partial=true;return;}
   }));
   for(const entry of batch){
    signal?.throwIfAborted();if(stopped)return;
    if(!entry)continue;
    const {p,rel,b}=entry;
    if(!b){try{if(!(await lstat(p)).isDirectory()||!eqPath(await realpath(p),p)){partial=true;continue;}}catch{partial=true;continue;}await walk(p,rel,depth+1);continue;}
    if(paths.length>=MAX_FILES||bytes+b.length>MAX_TREE_BYTES){partial=true;stopped=true;return;}
    paths.push(rel);bytes+=b.length;visit?.(rel,b,entry.mode);
   }
  }
 }
 await walk(r,'',0);signal?.throwIfAborted();return{paths,partial};
}
