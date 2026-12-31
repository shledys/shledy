import {choose,boundaryChecks} from '../core-091/strategy.mjs';
import fs from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
const hash=s=>createHash('sha256').update(s).digest('hex');
const size=Buffer.byteLength;
const code=/\.(?:[cm]?[jt]sx?|py|rs|go|gd)$/i;
const doc=/(?:\.(?:mdx?|rst)|(?:^|\/)(?:LICENSE|package\.json))$/i;
const ignore=new Set('the this from and for var function class import default const let def return self true false none null use public private new string number type async src path file data code tests test must should only without with static undefined value object error result name'.split(' '));
function words(text){
 return new Set((text.match(/[A-Za-z_$][\w$]{2,59}/g)??[]).filter(t=>!ignore.has(t)||t.includes('_')));
}
const declaration=/^(\s*)(?:(?:pub(?:\([^)]*\))?|export|default|static|async|unsafe|private|public|protected|abstract|final)\s+)*(?:(?:fn|func|def|class|impl|struct|enum|function|interface|type|trait|const|let|var)\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?:\{|:))/;
export function stubCount(text){
 const lines=text.split(/\r?\n/);
 let total=0,prev='';
 for(const line of lines){
   const code=line.trim();
   if(!code||code.startsWith('#'))continue;
   if(/^raise\s+NotImplementedError\b/.test(code)){
     // An explicit unsupported operation in a branch is a contract, not a stub.
     if(/^(?:async\s+)?def\s+\w+.*:\s*(?:#.*)?$/.test(prev)&&
        /^raise\s+NotImplementedError(?:\(\s*\))?\s*(?:#.*)?$/.test(code))total++;
   }else if(/^(?:throw\s+new\s+\w+\(\s*['"\x60]not implemented|(?:todo|unimplemented)!\(|panic\(\s*"not implemented)/i.test(code))total++;
   prev=code;
 }
 return total;
}
function units(lines,documentation){
 const starts=[];
 lines.forEach((line,i)=>{
   if(line.length>900)return;
   const m=declaration.exec(line);
   const name=m?.[2]??m?.[3];
   if(documentation?/^#{1,5}\s/.test(line):name&&!/^(if|while|for|switch|catch)$/.test(name)&&(!m[1].length||!/^(\s*)(?:let|var|const)\s+/.test(line))){
     starts.push({i,name:documentation?'':name});
   }
 });
 if(!starts.length||starts[0].i!==0)starts.unshift({i:0,name:''});
 return starts;
}
function snapshot(root,files,allowed){
 const result=[];
 let left=5*1024*1024;
 for(const f of [...files].sort((a,b)=>Number(allowed.has(b.path))-Number(allowed.has(a.path)))){
   const p=f.path,parts=p.split('/');
   if(!code.test(p)&&!doc.test(p)||p.includes(':')||p.includes('\\')||parts.some(s=>!s||s[0]==='.'||s==='node_modules'))continue;
   if(f.size>512000||f.size>left||result.length>=128)continue;
   if(parts.some((_,i)=>fs.lstatSync(join(root,...parts.slice(0,i+1))).isSymbolicLink()))throw Error('linked planner input');
   const path=join(root,p),st=fs.statSync(path);
   if(!st.isFile()||st.size!==f.size)throw Error('invalid planner input');
   const text=fs.readFileSync(path,'utf8');
   if(hash(text)!==f.sha256)throw Error('planner snapshot changed');
   if(/[\0\ufffd]/.test(text))continue;
   left-=f.size;
   const lines=text.replace(/^\uFEFF/,'').split(/\r?\n/);
   result.push({p,lines,rev:f.sha256,bytes:f.size,w:allowed.has(p),doc:doc.test(p),hits:[]});
 }
 return result;
}
function rank(src,terms,quoted,ranges){
 const starts=units(src.lines,src.doc);
 for(const [i,{i:a,name}] of starts.entries()){
   const end=starts[i+1]?.i??src.lines.length;
   const target=terms.has(name);
   let score=0,focus=a;
   for(let n=a;n<end;n++){
     const l=src.lines[n];
     if(l.length>1200)continue;
     let weight=0;
     for(const t of words(l))if(terms.has(t))weight+=quoted.has(t)?7:3;
     if(!src.doc&&/^\s*(?:# |\/\/|\*)/.test(l))weight*=0.45;
     if(weight>score){score=weight;focus=n}
   }
   const rust=ranges.some(([lo,hi])=>lo<=end&&hi>a);
   const points=score+(target?18:0)+(rust?10:0);
   if(!points)continue;
   let lo=a,hi=end;
   if(end-a>100){
     lo=Math.max(a,focus-16);hi=Math.min(end,focus+38);
     if(lo>a&&target)src.hits.push({src,a,b:a+8,score:points+1,name});
   }
   src.hits.push({src,a:lo,b:hi,score:points*(src.doc?0.5:1),name});
 }
 src.hits.sort((a,b)=>b.score-a.score);
}
function render(src,a,b){
 return (src.w?'rw ':'r ')+JSON.stringify(src.p)+' L'+(a+1)+'-'+b+'\n'+src.lines.slice(a,b).join('\n');
}
export function plan(ctx,{task,root,files,writable}){
 const allowed=new Set(writable),snapshotFiles=snapshot(root,files,allowed);
 // Avoid exposing irrelevant package metadata for small source edits.
 const all=costEstimate(snapshotFiles)>60000?snapshotFiles:snapshotFiles.filter(s=>
   !/(?:^|\/)(?:LICENSE|package\.json)$/i.test(s.p)||s.w);
 function costEstimate(items){return items.reduce((n,s)=>n+s.bytes,0)}
 const active=all.filter(s=>s.w&&!s.doc);
 if(!active.length)return ctx;
 const terms=words(task.slice(0,64000)),quoted=new Set();
 for(const m of task.slice(0,64000).matchAll(/\x60([^\x60\n]{1,128})\x60/g))for(const t of words(m[1]))quoted.add(t);
 for(const s of all)rank(s,terms,quoted,Object.hasOwn(ctx.ranges,s.p)?ctx.ranges[s.p]:[]);
 const primary=active.reduce((n,s)=>n+s.bytes,0);
 const compact=primary<=34000;
 // With small projects retain the proven import/test selection. Large projects
 // get a fresh contiguous pack, never a second copy of the old excerpts.
 // Prefer a complete, immutable working set when it fits. Include imported
 // source before optional documentation. Use focused selection for large trees.
 const cost=items=>items.reduce((n,s)=>n+s.bytes+size(s.p)+48,0);
 const eligible=all.length>1&&all.length<=32&&files.length<=48&&
   active.length===writable.filter(p=>!doc.test(p)).length;
 const strategy=choose({primary,whole:cost(all),sourceBytes:cost(all.filter(s=>!s.doc)),editable:cost(active),files:files.length,sourceCount:all.length,
   valid:eligible&&files.filter(f=>code.test(f.path)||doc.test(f.path)).length===snapshotFiles.length,
   stubs:active.reduce((n,s)=>n+stubCount(s.lines.join('\n')),0),edges:ctx.adaptive.edges,
   imports:active.filter(s=>s.lines.some(l=>/^\s*(?:import |from |use |mod |.*?require\()/.test(l))).length,
   docs:all.filter(s=>s.doc&&s.hits.length).length,taskBytes:size(task)});
 const bundle=strategy.bundle;
 const closedSet=(bundle==='sources'||bundle==='all')&&all.length===files.length&&cost(all)<=215000;
 const excerptDocs=!closedSet&&(bundle==='sources'||bundle==='all'&&cost(all.filter(s=>s.doc))>28000);
 ctx.adaptive.contract.risks.push(...boundaryChecks(task));
 const rebuild=!!bundle||!compact||active.some(s=>!ctx.coverage[s.p]?.some(([a,b])=>a===1&&b===s.lines.length));
 const budget=closedSet?215000:bundle==='sources'?170000:bundle==='all'?132000:bundle==='editable'?Math.min(145000,cost(active)+5800):compact?39000:47000;
 const blocks=[],coverage=Object.create(null);
 let used=0;
 function include({src,a,b},limit){
   const ranges=coverage[src.p]??[];
   const chunks=[];
   let i=a;
   for(const [lo,hi] of [...ranges,[b+1,b+1]]){
     if(i>=b)break;
     if(i<lo-1)chunks.push([i,Math.min(lo-1,b)]);
     i=Math.max(i,hi);
   }
   if(!chunks.length)return false;
   const next=chunks.map(([x,y])=>({src,p:src.p,x,y,text:render(src,x,y)}));
   const cost=next.reduce((n,x)=>n+size(x.text)+1,0);
   if(used+cost>limit)return false;
   used+=cost;blocks.push(...next);
   coverage[src.p]=[...ranges,...chunks.map(([x,y])=>[x+1,y])].sort((x,y)=>x[0]-y[0]);
   return true;
 }
 const hits=all.flatMap(s=>s.hits).sort((a,b)=>b.score-a.score);
 if(bundle){
   for(const s of (bundle==='all'||bundle==='sources'?all.filter(s=>!excerptDocs||!s.doc):active))include({src:s,a:0,b:s.lines.length},budget);
 }else if(rebuild){
   for(const s of active){
     if(compact||s.bytes<=11500)include({src:s,a:0,b:s.lines.length},budget-4500);
   }
   for(const s of active){
     const top=s.hits[0];
     if(top)include(top,budget-4000);
   }
   for(const h of hits.filter(h=>h.src.w&&!h.src.doc).slice(0,120))include(h,budget-4400);
   for(const s of active)include({src:s,a:0,b:Math.min(14,s.lines.length)},budget-3100);
 }else{
   used=size(ctx.seed)+1;
   for(const [p,c] of Object.entries(ctx.coverage))coverage[p]=c.slice();
 }
 const secondaryLimit=Math.min(budget,used+(excerptDocs?11500:rebuild?5400:active.length<writable.length?6000:800));
 for(const h of hits.filter(h=>h.src.doc||!h.src.w).slice(0,42)){
   if(!rebuild&&!h.src.w&&ctx.seed.includes('Read-only '+JSON.stringify(h.src.p)+' L'))continue;
   if(!h.src.w&&h.score<6)continue;
   include(h,secondaryLimit);
 }
 for(const s of all)if(s.w)ctx.revisions[s.p]=s.rev;
 // Coalesce contiguous blocks before rendering so exact edits can span adjacent declarations.
 const merged=[];
 for(const b of blocks.sort((a,b)=>a.p.localeCompare(b.p)||a.x-b.x)){
   const prev=merged.at(-1);
   if(prev&&prev.src===b.src&&prev.y===b.x)prev.y=b.y;
   else merged.push({...b});
 }
 const extra=merged.map(v=>render(v.src,v.x,v.y)).join('\n');
 if(rebuild&&!extra)return ctx;
 ctx.seed=(rebuild?'':ctx.seed)+(extra&&!rebuild?'\n':'')+extra;
 ctx.coverage=coverage;
 const reserve=[];
 let left=16000;
 for(const h of hits){
   if(left<150||reserve.length>=14)break;
   const {src,a,b,name}=h;
   if(!rebuild&&!src.w&&ctx.seed.includes('Read-only '+JSON.stringify(src.p)+' L'))continue;
   if(coverage[src.p]?.some(([x,y])=>x<=b&&y>a))continue;
   const text=render(src,a,b),n=size(text);
   if(n>left||n>4100||n<70)continue;
   reserve.push({p:src.p,a:a+1,b,name,text,rev:src.rev});left-=n;
 }
 const targets=active.map(s=>({path:s.p,bytes:s.bytes,stubs:stubCount(s.lines.join('\n')),rank:s.hits[0]?.score??0,
   complete:(coverage[s.p]??[]).reduce((n,[a,b])=>n+b-a+1,0)===s.lines.length,
   names:[...new Set(s.hits.filter(h=>h.name&&terms.has(h.name)).map(h=>h.name))].slice(0,6)}))
   .sort((a,b)=>b.rank-a.rank||a.bytes-b.bytes);
 const complete=all.every(s=>coverage[s.p]?.some(([a,b])=>a===1&&b===s.lines.length))&&
   files.filter(f=>code.test(f.path)||doc.test(f.path)).length===all.length;
 const full=targets.every(t=>t.complete)&&active.length===writable.filter(p=>!doc.test(p)).length;
 ctx.adaptive.mode=full?'whole':'linked';
 if(rebuild)ctx.focus={rebuilt:true,files:Object.keys(coverage).length};
 const sourceComplete=all.filter(s=>!s.doc).every(s=>coverage[s.p]?.some(([a,b])=>a===1&&b===s.lines.length))&&
   files.filter(f=>code.test(f.path)).length===all.filter(s=>!s.doc).length;
 // Drop discovery only when every byte of every file was supplied. Small
 // requests keep normal Pi tools for interactive use and conflict recovery.
 const editOnly=closedSet&&full&&complete&&size(ctx.seed)>60000&&writable.every(p=>allowed.has(p)&&coverage[p]);
 ctx.plan={strategy,full,editOnly,sourceComplete,excerptDocs,complete,bundle,targets,reserve,bytes:size(ctx.seed)};
 return ctx;
}
