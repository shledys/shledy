import fs from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
const bytes=Buffer.byteLength;
const hash=s=>createHash('sha256').update(s).digest('hex');
const ids=s=>new Set(s.match(/[a-zA-Z_]\w{2,60}/g)??[]);
const code=/\.(?:[cm]?[jt]sx?|py|rs|go|gd)$/i;
const safe=p=>!p.includes(':')&&!p.includes('\\')&&p.split('/').every(s=>s&&s[0]!=='.'&&s!=='node_modules');
const covered=(spans,n)=>spans?.some(([a,b])=>a<=n&&b>=n);

// The adapter supplies an explicit readable snapshot, independently of write access.
export function prepareFocus(ctx,{root,files=[],task,sources,writable}){
 const terms=ids(task),names=new Set(writable),candidates=[];
 const imports=ids(sources.flatMap(s=>s.text.split('\n').filter(l=>/\b(import|from|use|require|mod)\b/.test(l))).join('\n'));
 const add=(p,text,start,rank,ro=false)=>candidates.push({p,text,start,rank,ro});
 const large=['focused','linked'].includes(ctx.adaptive.mode);
 const cap=large?Math.min(18500,bytes(ctx.seed)+3400):Math.min(38000,bytes(ctx.seed)+5400);
 if(large){
   for(const {path:p,text} of sources){
     const lines=text.split(/\r?\n/);
     for(let i=0;i<lines.length;i++){
       if(covered(ctx.coverage[p],i+1)||lines[i].length>500||/^\s*(?:\/\/|#|\*)/.test(lines[i]))continue;
       const hits=[...ids(lines[i])].filter(t=>terms.has(t)&&! /^(?:return|function|const|let|true|false|class|import|self|this|from|def|new|the|and|for|not|with|pub|str)$/.test(t));
       if(!hits.length)continue;
       const rank=hits.length*3+Number(/[A-Z_]/.test(hits.join('')))*3+Number(/\b(?:fn|def|function|class)\b/.test(lines[i]))*3;
       add(p,lines,i,rank);
     }
   }
 }
 let scanned=0;
 for(const {path:p,sha256,size} of files){
   if(names.has(p)||!code.test(p)||!safe(p)||size>4800||scanned>=64)continue;
   const base=p.split('/').at(-1).split('.')[0];
   const direct=imports.has(base)||task.includes(p);
   const test=/(?:^|\/)tests?\/|(?:^|\/)test_|[.]test[.]/.test(p);
   if(!direct&&!test)continue;
   scanned++;
   if(p.split('/').some((_,i,a)=>fs.lstatSync(join(root,...a.slice(0,i+1))).isSymbolicLink()))continue;
   const file=join(root,p),st=fs.statSync(file);
   if(!st.isFile()||st.size!==size)continue;
   const text=fs.readFileSync(file,'utf8');
   if(hash(text)!==sha256||/[\0\ufffd]/.test(text))continue;
   add(p,text.split(/\r?\n/),0,direct?10:4,true);
 }
 let used=bytes(ctx.seed),extra=0,roBytes=0;
 const selected=new Map();
 for(const {p,text:lines,start,ro} of candidates.sort((a,b)=>b.rank-a.rank)){
   if(extra>=12||used+90>cap)break;
   const spans=ro?[]:(ctx.coverage[p]??=[]);
   if(covered(spans,start+1))continue;
   let a=start,b=ro?lines.length-1:start;
   if(!ro){
     while(a>0&&a>start-4&&!covered(spans,a))a--;
     while(b+1<lines.length&&b<start+17&&!covered(spans,b+2))b++;
   }
   const block='\n'+(ro?'Read-only ':'')+JSON.stringify(p)+' L'+(a+1)+'-'+(b+1)+'\n'+lines.slice(a,b+1).join('\n');
   const n=bytes(block);
   if(used+n>cap||(ro&&roBytes+n>5400))continue;
   if(ro)roBytes+=n;else spans.push([a+1,b+1]);
   ctx.seed+=block;used+=n;extra++;
   selected.set(p,true);
 }
 ctx.focus={extra,roBytes,files:selected.size};
 return documentEvidence(ctx,{root,files,writable,task});
}

// Include documentation only when the host made it writable and its bytes
// still match the authorized snapshot. Never grant mutation rights here.
export function documentEvidence(ctx,{root,files,writable,task}){
 const wanted=ids(task),w=new Set(writable),candidates=[];
 if(!ctx.focus)return ctx;
 let scanned=0;
 for(const {path:p,sha256,size} of files){
   if(!w.has(p)||!/\.(?:md|rst|mdx)$/i.test(p)||!safe(p)||size>256000||scanned>=8)continue;
   scanned++;
   if(p.split('/').some((_,i,a)=>fs.lstatSync(join(root,...a.slice(0,i+1))).isSymbolicLink()))continue;
   const dest=join(root,p),st=fs.statSync(dest);
   if(!st.isFile()||st.size!==size)continue;
   const text=fs.readFileSync(dest,'utf8');
   if(hash(text)!==sha256||/[\0\ufffd]/.test(text))continue;
   ctx.revisions[p]=sha256;
   const lines=text.split(/\r?\n/);
   const heads=lines.flatMap((s,i)=>/^#{1,6}\s/.test(s)?[i]:[]);
   if(heads[0]!==0)heads.unshift(0);
   for(const [i,a] of heads.entries()){
     const end=heads[i+1]??lines.length;
     let rank=0,at=a;
     for(let k=a;k<end;k++){
       const score=[...ids(lines[k])].reduce((s,t)=>s+(wanted.has(t)?(/[A-Z_]/.test(t)?4:1):0),0);
       if(score>rank){rank=score;at=k}
     }
     if(rank||lines.length<35)candidates.push({p,lines,rank,a:Math.max(a,at-10),end});
   }
 }
 let remaining=Math.min(4400,Math.max(0,22000-bytes(ctx.seed)));
 for(const {p,lines,a,end} of candidates.sort((a,b)=>b.rank-a.rank).slice(0,4)){
   let b=a,len=bytes(JSON.stringify(p))+32;
   while(b<end&&b-a<45&&len+bytes(lines[b])+1<remaining){len+=bytes(lines[b++])+1}
   if(b===a)continue;
   const s='\n'+JSON.stringify(p)+' L'+(a+1)+'-'+b+'\n'+lines.slice(a,b).join('\n');
   ctx.seed+=s;remaining-=bytes(s);
   (ctx.coverage[p]??=[]).push([a+1,b]);
   ctx.focus.docBytes=(ctx.focus.docBytes??0)+bytes(s);
 }
 return ctx;
}

// Capture only text actually delivered. An explicit repeat always recovers the original.
export function controller(config,stats){
 const snapshots=new Map(),restores=new Set();
 let last=-1;
 Object.assign(stats,{focus:config.focus,batches:0,saved087:0,stalled087:0,finishes:0});
 function read(p,source,input,raw,previous){
   const offset=input.offset??1;
   if(!Number.isSafeInteger(offset)||offset<1||hash(source)!==config.revisions[p])return previous;
   let memo=snapshots.get(p);
   if(!memo||memo.rev!==config.revisions[p]){
     memo={rev:config.revisions[p],known:new Set()};
     if(!stats.edits)for(const [a,b] of config.coverage[p]??[])for(let i=a;i<=b;i++)memo.known.add(i);
     snapshots.set(p,memo);
   }
   const {known}=memo,lines=source.replace(/^\uFEFF/,'').split(/\r?\n/);
   const key=JSON.stringify([p,memo.rev,offset,input.limit,hash(raw)]);
   const rows=raw.split(/\r?\n/);
   let valid=0;
   while(valid<rows.length&&rows[valid]===lines[offset-1+valid])valid++;
   if(valid<2)return previous;
   if(restores.delete(key)){
     stats.restored=(stats.restored??0)+1;
     for(let i=0;i<valid;i++)known.add(offset+i);
     return raw;
   }
   if(input.limit!=null&&(!Number.isSafeInteger(input.limit)||input.limit<1))return previous;
   const explicit=input.limit!=null&&input.limit<=100;
   const cap=explicit?Infinity:Math.min(Math.max(1200,bytes(previous)),stats.edits?4000:stats.rounds<=2?6200:3500);
   let n=0,dropped=0,fresh=0,used=0,stop=valid;
   const out=[];
   while(n<valid){
     let j=n;
     while(j<valid&&known.has(offset+j))j++;
     if(j-n>=(explicit?12:6)){
       const marker='[Already supplied L'+(offset+n)+'-'+(offset+j-1)+']';
       if(used+bytes(marker)+1>cap){stop=n;break}
       out.push(marker);used+=bytes(marker)+1;dropped+=j-n;n=j;continue;
     }
     const len=bytes(rows[n])+1;
     if(used+len>cap){stop=n;break}
     if(!known.has(offset+n))fresh++;
     known.add(offset+n);used+=len;out.push(rows[n++]);
   }
   stats.freshLines=(stats.freshLines??0)+fresh;
   stats.sharedLines=(stats.sharedLines??0)+(stop-fresh);
   if(!dropped&&stop===valid)return raw;
   if(!stop)return previous;
   if(stop<valid)out.push('[Continue offset='+(offset+stop)+']');
   else out.push(...rows.slice(valid));
   if(dropped){
     stats.batches++;stats.delta=(stats.delta??0)+1;stats.omittedLines=(stats.omittedLines??0)+dropped;
     if(!fresh&&last!==stats.rounds){
       stats.stalls=(stats.stalls??0)+1;stats.stalled087++;last=stats.rounds;
       out.push('[No new evidence. Use the supplied code for the edit if sufficient.]');
     }
     out.push('[Repeat once for original.]');
     if(restores.size>=96)restores.delete(restores.values().next().value);
     restores.add(key);
   }
   const result=out.join('\n');
   if(bytes(result)>=bytes(raw)&&stop===valid)return raw;
   stats.saved087+=Math.max(0,bytes(raw)-bytes(result));
   return result;
 }
 let lastReview=0;
 function finish(){
   if(config.review082){
     if(!stats.reviews||stats.reviews<=lastReview)return;
     lastReview=stats.reviews;
   }
   if(stats.ledger?.includes('unseen')||stats.pending||stats.pendingNames||stats.errors||stats.rejected||!stats.edits)return;
   stats.finishes++;
   if(stats.ledger?.includes('manual'))return 'Patch applied. Check unverified constraints once against the edits, including exact output and invalid input. Fix any known gap, otherwise finish briefly. No test claims.';
   return 'Patch applied. If the requested behavior is covered, finish now with one sentence. No readback or test claims.';
 }
 return {read,finish};
}
