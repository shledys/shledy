import {allocation,outline} from '../core-085/economy.mjs';
import {pack,compact,variants} from '../core-084/pack.mjs';
const bytes=Buffer.byteLength;
const terms=s=>new Set(s.match(/[A-Za-z_][A-Za-z_0-9]{2,63}/g)??[]);
const keyword=new Set('and are def var let const return for pub type this self fn function class from import export default null true false use mut with static else new void'.split(' '));
const definition=/^\s*(?:(?:async|export|default|pub|public|static|private|const|unsafe)\s+)*(?:(?:def|class|interface|function|struct|enum|fn|type|trait|impl|func(?:\s+\([^)]*\))?)\s+|(?:const|var|let)\s+)([A-Za-z_]\w*)/;
const importLine=/^\s*(?:import |from |use |(?:const|let).+require\()/;
export function dependencies(sources){
 const index=new Map(),symbols=new Map();
 for(const {path,text} of sources){
   const lines=text.split(/\r?\n/),defs=[],imports=[];
   index.set(path,{path,lines,defs,imports});
   lines.forEach((s,i)=>{
     if(importLine.test(s))imports.push(i);
     const name=definition.exec(s)?.[1];if(!name)return;
     const item={name,path,at:i,links:new Set()};
     const items=symbols.get(name)??[];
     items.push(item);symbols.set(name,items);defs.push(item);
   });
 }
 let edges=0;
 for(const {lines,defs} of index.values())for(const [i,def] of defs.entries()){
   def.end=Math.min(def.at+90,defs[i+1]?.at??lines.length);
   const body=lines.slice(def.at,def.end).join('\n').slice(0,12000);
   for(const m of body.matchAll(/\b([A-Za-z_]\w{1,63})\s*\(/g)){
     const options=symbols.get(m[1]);
     if(options?.length!==1||options[0]===def||def.links.has(options[0])||edges>=8000)continue;
     def.links.add(options[0]);options[0].links.add(def);edges++;
   }
 }
 return {index,symbols,edges};
}
export function requirements(task){
 const split=/\b(?:only|except|unlike|whereas|strict|non-strict|separately)\b|только|в отличие|кроме|строг|по отдельности|запрещ/iu.test(task);
 const risks=[];
 if(split)risks.push('Separate acceptance rules for each API. Shared parsing must preserve differences, including rejected inputs.');
 if(/compatib|unchanged|preserve|legacy|сохран|совместим|по-прежнему/iu.test(task))risks.push('Preserve existing public behavior outside the change.');
 if(/overflow|boundary|empty|пуст|переполн|границ/iu.test(task))risks.push('Cover boundaries and empty input.');
 const named=[];
 for(const line of task.split('\n')){
   const m=/^\s*(?:[-*]\s*)?(?:add|introduce|добавь|добавить|создай)\s+(?:(?:public|new|новый|новую)\s+)*(?:method|class|function|метод|класс|функци[юя])\s+[\x60'"]?([a-zA-Z_]\w{1,63})/iu.exec(line);
   if(m&&!named.includes(m[1])&&named.length<5)named.push(m[1]);
 }
 return {risks,named,split};
}
export function adapt({task,sources,ranges,writable}){
 const {index,edges}=dependencies(sources);
 const size=sources.reduce((s,x)=>s+bytes(x.text),0);
 const mode=!sources.length?'basic':size<=(sources.length>1?34900:23200)&&sources.length===writable.length?'whole':
   sources.length>1?'linked':'focused';
 const data={variant:variants(task),anchors:[],mode,edges,contract:requirements(task),files:sources.length};
 const termsInTask=terms(task);
 const segments=[],coverage=Object.create(null);
 const budget=allocation(mode,index,termsInTask,edges);data.byteLimit=budget;
 const limit=budget-(['linked','focused'].includes(mode)?680:0);
 let used=0;
 const add=(path,lo,hi)=>{
   const lines=index.get(path)?.lines;if(!lines)return;
   lo=Math.max(0,lo);hi=Math.min(hi,lines.length-1);
   if(!Number.isInteger(lo)||!Number.isInteger(hi)||hi<lo)return;
   const old=coverage[path]??[];
   let start=lo;
   for(const [a,b] of [...old,[hi+2,hi+2]]){
     const end=Math.min(hi,a-2);
     if(start<=end){
       const chunk=JSON.stringify(path)+' L'+(start+1)+'-'+(end+1)+'\n'+lines.slice(start,end+1).join('\n');
       if(used+bytes(chunk)+1<=limit){
         segments.push({path,start,chunk});used+=bytes(chunk)+1;
         (coverage[path]??=[]).push([start+1,end+1]);
       }
     }
     start=Math.max(start,b);
     if(start>hi)break;
   }
   coverage[path]?.sort((a,b)=>a[0]-b[0]);
 };
 if(mode==='whole'){
   for(const {path,lines} of index.values()){
     const spans=compact(lines,termsInTask);
     for(const [a,b] of spans)add(path,a,b);
     if(spans.length>1||spans[0][0]||spans[0][1]!==lines.length-1)data.mode='compact';
   }
 }else{
   data.anchors=pack(index,ranges,termsInTask,add);
   const ranked=[];
   for(const {path,lines,defs,imports} of index.values()){
     const hits=Object.hasOwn(ranges,path)?ranges[path]:[];
     if(bytes(lines.join('\n'))<=2400){add(path,0,lines.length-1);continue}
     for(const [a,b] of hits.slice(0,2))add(path,a-2,Math.min(b,a+42));
     for(const def of defs){
       const weight=(termsInTask.has(def.name)&&!keyword.has(def.name)?10:0)+
        (hits.some(([a,b])=>a-1<def.end&&b-1>=def.at)?6:0);
       if(weight)ranked.push({def,weight});
     }
     if(imports.length&&imports.length<=8)for(const i of imports)add(path,i,i);
   }
   ranked.sort((a,b)=>b.weight-a.weight||a.def.at-b.def.at);
   for(const {def} of ranked.slice(0,6))add(def.path,def.at-1,def.end-1);
   for(const {def} of ranked.slice(0,5))for(const other of [...def.links].slice(0,3))
      add(other.path,other.at,Math.min(other.end-1,other.at+14));
   for(const [p,blocks] of Object.entries(ranges))for(const [a,b] of blocks)add(p,a-1,b-1);
   // Fill unused space with exact identifiers from the request, including
   // object methods and exports without standalone declaration syntax.
   if(used<limit*0.72){
     const candidates=[];
     for(const {path,lines} of index.values()){
       for(let i=0;i<lines.length;i++){
         if(lines[i].length>650||/^\s*(?:\/\/|#|\*)/.test(lines[i]))continue;
         const matches=[...terms(lines[i])].filter(w=>termsInTask.has(w)&&!keyword.has(w)&&w.length>=4);
         if(matches.length)candidates.push({path,i,score:matches.length*3+Number(/[({]/.test(lines[i]))});
       }
     }
     candidates.sort((a,b)=>b.score-a.score);
     for(const {path,i} of candidates.slice(0,24))add(path,i-4,i+12);
   }
 }
 if(data.mode==='whole'&&segments.length!==sources.length)data.mode='linked';
 const seed=segments.sort((a,b)=>a.path.localeCompare(b.path)||a.start-b.start).map(s=>s.chunk).join('\n');
 const map=['linked','focused'].includes(mode)?outline(index,termsInTask,coverage,budget-bytes(seed)-60):'';
 data.mapBytes=bytes(map);
 return {seed:map+seed,coverage,adaptive:data};
}
