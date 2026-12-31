export function allocation(mode,index,terms,edges){
 if(mode==='whole')return 37500;
 const max=mode==='linked'?18000:14000;
 let hits=0;
 for(const {defs} of index.values())for(const d of defs)if(terms.has(d.name))hits++;
 return !hits?max:Math.min(max,9700+hits*900+Math.min(edges,6)*500);
}
// Construct hints only from host-selected sources. No paths from the prompt.
export function outline(index,terms,coverage,budget){
 const rows=[];
 for(const {path,defs} of index.values()){
   for(const d of defs){
     if(!terms.has(d.name)&&!d.links.size)continue;
     if(coverage[path]?.some(([a,b])=>a<=d.at+1&&b>=d.end))continue;
     const row=JSON.stringify(path)+' '+d.name+' L'+(d.at+1)+'-'+d.end;
     rows.push({row,rank:Number(terms.has(d.name))*100+Math.min(d.links.size,99)});
   }
 }
 const result=[];let left=Math.min(620,budget);
 for(const {row} of rows.sort((a,b)=>b.rank-a.rank)){
   const n=Buffer.byteLength(row)+1;
   if(n>left)continue;
   result.push(row);left-=n;
   if(result.length===8)break;
 }
 return result.length?'Locations only (approximate, read if needed):\n'+result.join('\n')+'\n':'';
}
export function progress(stats){
 let lastRound=-1;
 Object.assign(stats,{freshLines:0,sharedLines:0,stalls:0});
 return (fresh,repeated)=>{
   stats.freshLines+=fresh;
   stats.sharedLines+=repeated;
   if(stats.edits||fresh||repeated<6||lastRound===stats.rounds)return '';
   lastRound=stats.rounds;stats.stalls++;
   return '\n[No new lines. Use visible anchors or request a missing range.]';
 };
}
// Non-source tool results can be collapsed only after an exact match on
// tool, arguments AND output. One repeat restores the result.
export function duplicate(name,seen,key,text){
 if(name==='read'||Buffer.byteLength(text)<480)return false;
 if(seen.delete(key))return true;
 if(seen.size>=128)seen.delete(seen.values().next().value);
 seen.add(key);return false;
}
