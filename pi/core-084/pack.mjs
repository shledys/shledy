export function compact(lines,terms){
 const spans=[];let start=0;
 for(let i=0;i<lines.length;){
   const a=i;
   while(i<lines.length&&/^\s*(?:\/\/(?![!/]|go:)|# )/.test(lines[i]))i++;
   if(i===a){i++;continue}
   const block=lines.slice(a,i).join('\n');
   if(i-a<5||Buffer.byteLength(block)<350||/example|must|TODO|safety|invariant|^\s*\/\/go:|https?:|\x60{3}/im.test(block))continue;
   if((block.match(/[A-Za-z_]\w{4,}/g)??[]).some(x=>terms.has(x)))continue;
   if(a>start)spans.push([start,a-1]);
   start=i;
 }
 if(start<lines.length)spans.push([start,lines.length-1]);
 return spans.length?spans:[[0,lines.length-1]];
}
export function pack(index,ranges,terms,add){
 const targets=[],related=new Set();
 for(const {path,defs} of index.values()){
   const hits=Object.hasOwn(ranges,path)?ranges[path]:[];
   for(const d of defs){
     const exact=terms.has(d.name)&&d.name.length>=3;
     const selected=hits.some(([a,b])=>d.at>=a-1&&d.at<b);
     if(exact||selected)targets.push({d,score:2*Number(exact)+Number(selected)});
   }
   for(const [a,b] of hits.slice(0,1))add(path,a-2,Math.min(a+12,b-1));
 }
 targets.sort((a,b)=>b.score-a.score);
 for(const {d} of targets.slice(0,7)){
   add(d.path,d.at-1,Math.min(d.end-1,d.at+26));
   for(const dep of d.links)related.add(dep);
 }
 for(const d of [...related].slice(0,6))add(d.path,d.at,Math.min(d.end-1,d.at+10));
 return targets.slice(0,10).map(({d})=>({path:d.path,line:d.at+1,end:d.end}));
}
export function ready(anchors,known){
 return anchors.some(a=>{
   const set=known.get(a.path);
   for(let i=a.line;i<=a.end;i++)if(!set?.has(i))return false;
   return true;
 });
}
export function variants(task){
 const legacy=/compatib|legacy|bare|without|совместим|прежн|без префикс/iu.test(task);
 const syntax=/parse|literal|separator|разбор|литерал|разделител/iu.test(task);
 if(legacy&&syntax)return 'Check shared validation for legacy and new forms, including separators and rejected input. Preserve intentional differences.';
 if(/unicode|utf-?8|ascii/iu.test(task)&&/suffix|prefix|суффикс|префикс/iu.test(task))
   return 'Check encoding rules separately on either side of the boundary.';
 return '';
}
export function divergence(task,code){
 if(!variants(task)||!/(?:separator|разделител)/iu.test(task))return false;
 return /(?:None|else|default)[\s\S]{0,250}(?:from_str_radix|parseInt|ParseUint|ParseInt)\s*\(/.test(code)&&/strip_prefix|startsWith|HasPrefix/.test(code);
}
