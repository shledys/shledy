// Pure decision over the host's snapshot. No project IDs or benchmark results.
// Byte estimates compare alternative inputs, not provider token accounting.
export function boundaryChecks(task){
 const flags=/--[a-zA-Z][\w-]*/.test(task);
 const required=/missing value|required (?:argument|value)|значение обязательно|обязател\w* аргумент/iu.test(task);
 const notes=[];
 if(/\b(?:AbortSignal|abort(?:ed|ing)?|cancel(?:lation|led)?)\b/i.test(task)&&/\b(?:listeners?|subscribe|dispose|cleanup)\b/i.test(task)){
   notes.push('Use a single idempotent cleanup path. Track exact registered callbacks. Check cancellation before registration and ignore late notifications. Follow the specified validation timing.');
   if(/async (?:iterator|iterable)|Symbol\.asyncIterator/i.test(task))
     notes.push('Separate buffered items from waiting consumers. For each terminal transition decide drain vs discard, settle pending consumers and preserve any one-shot failure separately from the closed flag. Implement this directly.');
 }
 if(flags&&required)notes.push('Distinguish required nonempty arguments (empty inline or separate = missing) from raw data options (preserve empty strings for downstream validation). Do not share a blanket empty-value check. Respect explicit exceptions and boolean syntax.');
 return notes;
}
export function choose({primary,whole,editable,files,sourceCount,valid,stubs,edges,imports,docs,taskBytes,sourceBytes}){
 const focused=(reason)=>({kind:'focused',bundle:null,reason});
 if(!valid||sourceCount<2||sourceCount>32||files>48)return focused('scope');
 // Several edit surfaces spread across the tree favor one code-only snapshot.
 if(primary>34000&&editable<=138000&&whole<=230000&&primary/whole>=0.32&&whole>132000&&
    (stubs>0||editable>90000||imports>=2||edges>=6))
   return sourceBytes>=editable&&sourceBytes<=169000&&sourceBytes-editable<=36000&&imports>0&&edges>=4
     ?{kind:'sources',bundle:'sources',reason:'bounded-dependencies'}
     :{kind:'editable',bundle:'editable',reason:'distributed-edits'};
 if(stubs>=2&&taskBytes>4500)return focused('implementation-heavy');
 if(whole<=35000)return {kind:'complete',bundle:'all',reason:'small'};
 // Extra context is most valuable when the implementation depends on other
 // modules or an interface is specified in a separate document.
 const linked=edges>0||imports>0||docs>0;
 const manyDependencies=primary*5<whole&&(imports>0||docs>0);
 const predictedTurns=linked?3:5;
 const packageCost=(whole+taskBytes)*predictedTurns;
 const discoveryCost=(Math.min(47000,primary+10000)+taskBytes+8500)*(manyDependencies?9:6);
 if(whole<=132000 && (manyDependencies||packageCost<=discoveryCost))
   return {kind:'complete',bundle:'all',reason:manyDependencies?'external-contract':'linked',packageCost,discoveryCost};
 // Keep the existing focused ranker when there are too many unrelated
 // dependencies to deliver, especially for independent edits in big files.
 if(whole<=155000&&editable<=85000&&primary>34000&&edges>=2)
   return {kind:'editable',bundle:'editable',reason:'linked-primary'};
 return focused('broad');
}
