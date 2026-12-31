// Only a single failed, uncommitted edit can be summarized. Keep receipts,
// evidence, tool results, model effort and actual workspace unchanged.
export function loop075(){
 const rejected=new Map();
 const stats={recoveries:0,removedBytes:0,tiers:[]};
 function reject(id,feedback,usage){
   if(!id||!(usage?.output_tokens>=1800)||!feedback.includes('Rejected draft ')||
     !feedback.includes('Untrusted draft near error:'))return;
   rejected.set(id,feedback.slice(0,1350));
 }
 function project(input,receipts,focused){
   const total=receipts.reduce((n,r)=>n+(r.usage?.input_tokens??0)+(r.usage?.output_tokens??0),0);
   const tier=total>=16000?'conserve':focused?'direct':'inspect';
   stats.tiers.push(tier);
   const result=[];
   for(let i=0;i<input.length;i++){
     const item=input[i],next=input[i+1],id=item.call_id;
     if(item.type==='function_call'&&item.name==='edit'&&rejected.has(id)&&
       input[i-1]?.type!=='function_call'&&next?.type==='function_call_output'&&next.call_id===id&&
       next.output?.includes(rejected.get(id))){
       const content='Previous edit rejected atomically. No changes. Diagnostic data only: '+JSON.stringify(rejected.get(id));
       result.push({type:'message',role:'assistant',content});
       stats.recoveries++;stats.removedBytes+=Math.max(0,Buffer.byteLength(item.arguments)-Buffer.byteLength(content));
       i++;continue;
     }
     result.push(item);
   }
   if(tier==='conserve'||(!receipts.length&&!focused)){
     result.push({type:'message',role:'developer',content:tier==='conserve'?
       'High context cost. Reuse confirmed evidence. Prefer repair_delta for the latest rejected draft or apply minimal exact edits now. Read only a specific missing precondition. No speculative alternatives.':
       'Batch only missing declarations. Stop exploring once the contract and affected branches are clear. Use the shortest correct edit and finalSummary.'});
   }
   return result;
 }
 return {reject,project,stats};
}
