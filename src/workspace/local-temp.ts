import {mkdtemp,rmdir} from 'node:fs/promises';
import {basename,dirname,join,win32} from 'node:path';
import {checkedRoot,reject} from './policy.js';

/** Node's Windows mkdtemp may reject long ordinary local paths even though other
 * fs calls work. Use a namespaced spelling exclusively for creating the empty
 * child of an already checked ordinary directory. Return the canonical ordinary
 * spelling so our existing path/junction policy still runs on every access. */
export async function localMkdtemp(prefix:string):Promise<string>{
 if(process.platform!=='win32')return mkdtemp(prefix);
 const leaf=basename(prefix);
 if(!/^[A-Za-z0-9_-]{1,100}$/.test(leaf))reject('PATH_DENIED','Invalid private temporary directory prefix.');
 const parent=await checkedRoot(dirname(prefix));
 const normal=join(parent,leaf);
 if(!/^[A-Z]:\\/i.test(normal))reject('PATH_DENIED','A canonical local drive is required.');
 const created=await mkdtemp(normal.length>=240?win32.toNamespacedPath(normal):normal);
 const ordinary=created.startsWith('\\\\?\\')?created.slice(4):created;
 try{
  if(!/^[A-Z]:\\/i.test(ordinary)||dirname(ordinary).toLowerCase()!==parent.toLowerCase()||!basename(ordinary).startsWith(leaf))
   reject('PATH_DENIED','Temporary directory did not match its checked parent.');
  return await checkedRoot(ordinary);
 }catch(e){
  // Only remove the empty child we just allocated, never an ancestor or tree.
  if(dirname(ordinary).toLowerCase()===parent.toLowerCase()&&basename(ordinary).startsWith(leaf))
   await rmdir(created).catch(()=>{});
  throw e;
 }
}
