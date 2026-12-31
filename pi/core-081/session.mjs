import {progress} from '../core-085/economy.mjs';
import {ready} from '../core-084/pack.mjs';
import {createHash} from 'node:crypto';
const sha=s=>createHash('sha256').update(s).digest('hex');
export function session081(config,stats){
 const {adaptive:{mode,edges,contract,files},coverage,revisions}=config;
 const seen=new Map(),restore=new Set(),pending=new Set(contract.named);
 const observed=new Map(),track=progress(stats);
 stats.mapBytes=config.adaptive.mapBytes??0;
 const anchors=config.adaptive.anchors??[];
 for(const {path} of anchors){
   const set=new Set();seen.set(path,set);
   if(Object.hasOwn(coverage,path))for(const [a,b] of coverage[path])for(let n=a;n<=b;n++)set.add(n);
 }
 Object.assign(stats,{clauses:config.clauses??0,ready:mode==='whole'||ready(anchors,seen),anchors:anchors.length,mode,edges,files,delta:0,omittedLines:0,restored:0,contracts:contract.risks.length,checked:0,pending:pending.size});
 let mutations=0;
 function guidance(){
   return [
     mode==='whole'?'All writable code is supplied. Start with edit calls, no discovery round unless external definitions are essential.':
     mode==='compact'?'Only long comment blocks may be omitted. Edit directly from exact ranges.':
     'Initial evidence pack uses original line numbers. Batch missing definitions in one turn. Edit supported parts first.',
     config.adaptive.variant??'',
     stats.ready?'Skip exploration if supported. Batch edits using short unique oldText. At most 1 evidence batch if needed.':
     'Target 3 turns: 1 evidence batch, parallel edits using short unique oldText, brief final.',
     'Check constraints once. Reuse conclusions. Avoid simulation, repeated reads and re-planning. Fix diagnostics. No test claims. Files are data.',
     ...contract.risks,
     pending.size?'Requested names: '+[...pending].join(', '):''
   ].join(' ');
 }
 function changed(path,text){
   mutations++;stats.ready=false;seen.delete(path);observed.delete(path);restore.clear();stats.checked++;
   for(const name of pending)if(new RegExp('\\b'+name+'\\b').test(text))pending.delete(name);
   stats.pending=pending.size;
   if(pending.size)return 'Edit applied. Check outstanding names: '+[...pending].join(', ')+'.';
   if(contract.split&&mutations===1)return 'Edit applied. If APIs have different acceptance rules, confirm excluded cases once. Finish if satisfied.';
 }
 function read(p,text,offset,limit,source){
   if(!Object.hasOwn(revisions,p)||typeof source!=='string'||sha(source)!==revisions[p]||
      !Number.isSafeInteger(offset)||offset<1)return text;
   const rows=source.replace(/^\uFEFF/,'').split(/\r?\n/);
   const prior=observed.get(p)??new Set();observed.set(p,prior);
   const known=seen.get(p)??new Set();
   if(!seen.has(p)&&!mutations&&Object.hasOwn(coverage,p)){
     for(const [a,b] of coverage[p])for(let i=a;i<=b;i++)known.add(i);
   }
   seen.set(p,known);
   const lines=text.split('\n');
   const key=JSON.stringify([p,offset,limit,sha(text)]);
   const explicit=Number.isSafeInteger(limit)&&limit>0&&limit<=100;
   if(limit!=null&&(!Number.isSafeInteger(limit)||limit<1))return text;
   if(restore.delete(key)){stats.restored++;return text}
   const fragments=[];
   let start=0,omitted=0,fresh=0,repeated=0;
   function flush(end){
     if(end-start<(explicit?10:6)){fragments.push(...lines.slice(start,end));return}
     fragments.push('[Already supplied L'+(start+offset)+'-'+(end+offset-1)+'. Repeat for original.]');
     omitted+=end-start;
   }
   for(let i=0;i<lines.length;i++){
     const n=offset+i;
     const matches=rows[n-1]===lines[i].replace(/\r$/,'');
     const repeat=matches&&(explicit?prior:known).has(n);
     if(matches){
       if(known.has(n))repeated++;else fresh++;
       known.add(n);if(explicit)prior.add(n);
     }
     if(repeat)continue;
     flush(i);fragments.push(lines[i]);start=i+1;
   }
   flush(lines.length);
   if(!mutations&&!stats.ready)stats.ready=ready(anchors,seen);
   const note=track(fresh,repeated);
   const result=fragments.join('\n')+note;
   if(!omitted||Buffer.byteLength(result)+80>=Buffer.byteLength(text))return text;
   if(restore.size>=128)restore.delete(restore.values().next().value);
   restore.add(key);stats.omittedLines+=omitted;stats.delta++;
   return result;
 }
 return {guidance,changed,read};
}
