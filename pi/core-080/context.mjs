import {prepareFocus} from '../core-087/focus.mjs';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {intelligence as createIntelligence} from '../core-086/intelligence.mjs';

export const digest=text=>createHash('sha256').update(text).digest('hex');
// Sources are supplied by the trusted host after traversal and policy checks.
// Never resolve a path supplied by the model or by Rust.
export async function context080({paths,root,writable,task,readable,auto=false,create=createIntelligence}){
 const sources=[],index=new Map(),scope=new Set(writable);
 let left=5*1024*1024;
 for(const p of paths){
   if(!scope.has(p)||!/\.(?:[cm]?[tj]sx?|py|rs|go|gd)$/.test(p)||p.includes('\\')||p.includes(':')||p.split('/').some(x=>['','.','..'].includes(x)))continue;
   const file=join(root,p);
   if(p.split('/').some((_,i,a)=>fs.lstatSync(join(root,...a.slice(0,i+1))).isSymbolicLink()))throw Error('linked source');
   const st=fs.statSync(file);
   if(!st.isFile()||st.size>512000||st.size>left||sources.length>=128)continue;
   const text=fs.readFileSync(file,'utf8');
   if(text.includes('\0')||text.includes('\ufffd'))continue;
   left-=st.size;
   const src={path:p,revision:digest(text),text};
   index.set(p,src);sources.push(src);
 }
 const selection=[],ranges={};
 let backend='empty',generation='empty';
 if(sources.length){
   const ci=create();
   try{
     const r=await ci.collect({task,sources,targets:[],maxRanges:8,maxBytes:6800});
     backend=r.backend;generation=ci.generation??'custom';
     for(const v of r.ranges??[]){
       const src=index.get(v.path);
       if(!src||src.revision!==v.revision)continue;
       const {startLine:a,endLine:b}=v,lines=src.text.split(/\r?\n/);
       if(!Number.isSafeInteger(a)||!Number.isSafeInteger(b)||a<1||b<a||b>lines.length||b-a>=120)continue;
       const entry=JSON.stringify(v.path)+' L'+a+'-'+b+'\n'+lines.slice(a-1,b).join('\n');
       if(Buffer.byteLength(entry)+Buffer.byteLength(selection.join('\n'))>7000)continue;
       selection.push(entry);
       if(!Object.hasOwn(ranges,v.path))Object.defineProperty(ranges,v.path,{value:[],enumerable:true});
       ranges[v.path].push([a,b]);
     }
   }finally{await ci.close()}
 }
 const extra=auto?(await import('../core-081/context.mjs')).adapt({task,sources,ranges,writable}):{};
 const ctx={backend,generation,seed:selection.join('\n'),ranges,...extra,revisions:Object.fromEntries(sources.map(s=>[s.path,s.revision]))};
 return auto&&readable?prepareFocus(ctx,{root,files:readable,task,sources,writable}):ctx;
}
