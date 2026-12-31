/** API-guide structural candidates ONLY. Not a tokenizer, rendered prompt, or
 * assertion that SIWC supports the cache controls or made a cache write.
 * Whole-item byte matches are deliberately conservative for explicit sub-blocks. */
export const ROLE_KINDS=['developer','user','assistant','tool-call','tool-result','reasoning','other'] as const;
export type RoleKind=typeof ROLE_KINDS[number];
type Mode='implicit'|'explicit';
type Kind='initial-developer'|'user'|'tool-result-group'|'explicit';
export type Position={item:number;block:number|null;kind:Kind};
export type InputTopology={roles:RoleKind[];explicit:Position[];mode:Mode;guideModel:boolean};
type View={initialDeveloperItems:number;userEnds:number;toolResultGroups:number;largestToolResultGroup:number;implicitEligibleCount:number;
 implicit:Position[];explicit:Position[];lookup:Position[];writes:Position[];latestImplicit:Position|undefined};
const key=(p:Position)=>p.item+':'+(p.block??'end');
const uniq=(a:Position[])=>[...new Map(a.map(p=>[key(p),p])).values()];
export function topology(t:InputTopology):View{
 const roles=t.roles;let initialDeveloperItems=0,userEnds=0,toolResultGroups=0,largestToolResultGroup=0;
 while(roles[initialDeveloperItems]==='developer')initialDeveloperItems++;
 const first=initialDeveloperItems?{item:initialDeveloperItems,block:null,kind:'initial-developer' as const}:undefined;
 const eligible:Position[]=first?[first]:[];let group=0;
 for(let i=0;i<roles.length;i++){
  const role=roles[i];
  if(role==='user'){userEnds++;eligible.push({item:i+1,block:null,kind:'user'});}
  if(role==='tool-result'){
   group++;
   if(roles[i+1]!=='tool-result'){toolResultGroups++;largestToolResultGroup=Math.max(largestToolResultGroup,group);group=0;eligible.push({item:i+1,block:null,kind:'tool-result-group'});}
  }
 }
 const latestImplicit=t.mode==='implicit'?eligible.at(-1):undefined;
 // Detailed GPT-5.6+ guide, read 2026-12-23: current implicit point, <=20 earlier
 // eligible endings, plus the initial developer endpoint; first 2/latest 50 explicit.
 const implicit=t.mode==='implicit'?uniq([...(first?[first]:[]),...eligible.slice(-21)]):[];
 const marks=uniq(t.explicit);
 const explicit=uniq([...marks.slice(0,2),...marks.slice(-50)]);
 const writes=uniq([...(latestImplicit?[latestImplicit]:[]),...marks.slice(latestImplicit?-3:-4)]);
 return {initialDeveloperItems,userEnds,toolResultGroups,largestToolResultGroup,implicitEligibleCount:eligible.length,implicit,explicit,
  lookup:uniq([...implicit,...explicit]),writes,latestImplicit};
}
export type ApiCacheBoundaryObservation={
 v:1;basis:'gpt-6.2-sol-api-guide';mode:Mode;
 initialDeveloperItems:number;userEnds:number;toolResultGroups:number;largestToolResultGroup:number;implicitEligibleCount:number;
 latestImplicitEnd:number|null;latestImplicitKind:Exclude<Kind,'explicit'>|null;
 explicitMarkers:number;implicitLookupCount:number;explicitLookupCount:number;lookupCount:number;potentialWriteCandidates:number;
 structuralCommonLookupCount:number|null;commonLookupCount:number|null;previousWriteCandidateMatches:number|null;
 newestCommonLookupEnd:number|null;newestPreviousCandidateEnd:number|null;commonInputItemBytes:number|null;
 firstOldKind:RoleKind|null;firstNewKind:RoleKind|null;nextAppendedKind:RoleKind|null;
 prefixSettingsStable:boolean|null;toolsStable:boolean|null;
 topLevelInstructionsPresent:boolean;topLevelInstructionsBytes:number;topLevelInstructionsStable:boolean|null;
 windowReason:'capacity'|'economy'|null;renderedTokenCount:null;serverEligibility:null;
};
export type BoundaryComparison={
 commonInputItems:number;commonInputItemBytes:number;
 prefixSettingsStable:boolean;toolsStable:boolean;topLevelInstructionsStable:boolean;
};
function matched(a:Position[],b:Position[],common:number){
 const other=new Set(b.map(key));return a.filter(p=>p.item<=common&&other.has(key(p)));
}
const last=(a:Position[])=>a.length?Math.max(...a.map(p=>p.item)):null;
/** No matching promise across a model, schema/effort/setting change. Even compatible
 * structural positions are only candidates: hidden rendering, threshold, routing,
 * prior writes, expiry and account scope are unobserved. */
export function compareTopology(current:InputTopology,previous:InputTopology|undefined,comparison:BoundaryComparison|undefined,
 instructions:{present:boolean;bytes:number},windowReason:'capacity'|'economy'|null=null):ApiCacheBoundaryObservation|undefined{
 if(!current.guideModel)return;
 const a=topology(current),b=previous?topology(previous):undefined,c=b&&comparison?comparison:undefined;
 const common=c&&b?matched(a.lookup,b.lookup,c.commonInputItems):undefined;
 const potential=c&&previous?.guideModel&&c.prefixSettingsStable&&c.toolsStable;
 const compatible=common===undefined?null:potential?common:[];
 const candidates=c&&b?potential?matched(a.lookup,b.writes,c.commonInputItems):[]:undefined;
 const k=c?.commonInputItems;
 const firstOldKind=k!==undefined&&k<(previous?.roles.length??0)?previous!.roles[k]??null:null;
 const firstNewKind=firstOldKind!==null&&k!==undefined?current.roles[k]??null:null;
 const nextAppendedKind=k!==undefined&&firstOldKind===null?current.roles[k]??null:null;
 return {v:1,basis:'gpt-6.2-sol-api-guide',mode:current.mode,initialDeveloperItems:a.initialDeveloperItems,userEnds:a.userEnds,
  toolResultGroups:a.toolResultGroups,largestToolResultGroup:a.largestToolResultGroup,implicitEligibleCount:a.implicitEligibleCount,
  latestImplicitEnd:a.latestImplicit?.item??null,latestImplicitKind:(a.latestImplicit?.kind??null) as ApiCacheBoundaryObservation['latestImplicitKind'],
  explicitMarkers:current.explicit.length,implicitLookupCount:a.implicit.length,explicitLookupCount:a.explicit.length,lookupCount:a.lookup.length,
  potentialWriteCandidates:a.writes.length,structuralCommonLookupCount:common?.length??null,commonLookupCount:compatible?.length??null,
  previousWriteCandidateMatches:candidates?.length??null,newestCommonLookupEnd:compatible?last(compatible):null,
  newestPreviousCandidateEnd:candidates?last(candidates):null,commonInputItemBytes:c?.commonInputItemBytes??null,
  firstOldKind,firstNewKind,nextAppendedKind,prefixSettingsStable:c?.prefixSettingsStable??null,toolsStable:c?.toolsStable??null,
  topLevelInstructionsPresent:instructions.present,topLevelInstructionsBytes:instructions.bytes,topLevelInstructionsStable:c?.topLevelInstructionsStable??null,
  windowReason,renderedTokenCount:null,serverEligibility:null};
}
const obj=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x);
const n=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
const countOrNull=(x:unknown):x is number|null=>x===null||n(x);
const flag=(x:unknown):x is boolean|null=>x===null||typeof x==='boolean';
const member=<T extends readonly string[]>(a:T,x:unknown):x is T[number]=>typeof x==='string'&&a.some(v=>v===x);
const role=(v:unknown):v is RoleKind|null=>v===null||member(ROLE_KINDS,v);
export function readApiCacheBoundary(v:unknown,inputItems:number,commonInputItems:number|null,wireBytes:number):ApiCacheBoundaryObservation|undefined{
 if(!obj(v)||v.v!==1||v.basis!=='gpt-6.2-sol-api-guide'||!member(['implicit','explicit'] as const,v.mode)||v.renderedTokenCount!==null||v.serverEligibility!==null)return;
 const {initialDeveloperItems,userEnds,toolResultGroups,largestToolResultGroup,implicitEligibleCount,latestImplicitEnd,latestImplicitKind,explicitMarkers,implicitLookupCount,explicitLookupCount,lookupCount,potentialWriteCandidates,
  structuralCommonLookupCount,commonLookupCount,previousWriteCandidateMatches,newestCommonLookupEnd,newestPreviousCandidateEnd,commonInputItemBytes,firstOldKind,firstNewKind,nextAppendedKind,
  prefixSettingsStable,toolsStable,topLevelInstructionsPresent,topLevelInstructionsBytes,topLevelInstructionsStable,windowReason}=v;
 if(!n(initialDeveloperItems)||!n(userEnds)||!n(toolResultGroups)||!n(largestToolResultGroup)||!n(implicitEligibleCount)||!countOrNull(latestImplicitEnd)||
  !(latestImplicitKind===null||member(['initial-developer','user','tool-result-group'] as const,latestImplicitKind))||
  !n(explicitMarkers)||!n(implicitLookupCount)||!n(explicitLookupCount)||!n(lookupCount)||!n(potentialWriteCandidates)||
  !countOrNull(structuralCommonLookupCount)||!countOrNull(commonLookupCount)||!countOrNull(previousWriteCandidateMatches)||
  !countOrNull(newestCommonLookupEnd)||!countOrNull(newestPreviousCandidateEnd)||!countOrNull(commonInputItemBytes)||!role(firstOldKind)||!role(firstNewKind)||!role(nextAppendedKind)||
  !flag(prefixSettingsStable)||!flag(toolsStable)||typeof topLevelInstructionsPresent!=='boolean'||!n(topLevelInstructionsBytes)||!flag(topLevelInstructionsStable)||
  !(windowReason===null||windowReason==='capacity'||windowReason==='economy'))return;
 if(initialDeveloperItems+userEnds+toolResultGroups>inputItems||largestToolResultGroup>inputItems||(toolResultGroups===0)!==(largestToolResultGroup===0)||
  implicitEligibleCount!==userEnds+toolResultGroups+Number(initialDeveloperItems>0)||
  (latestImplicitEnd===null)!==(latestImplicitKind===null)||(latestImplicitEnd!==null&&(latestImplicitEnd<1||latestImplicitEnd>inputItems))||
  implicitLookupCount>Math.min(22,implicitEligibleCount)||explicitLookupCount>Math.min(52,explicitMarkers)||lookupCount>implicitLookupCount+explicitLookupCount||
  lookupCount<Math.max(implicitLookupCount,explicitLookupCount)||potentialWriteCandidates>Math.min(4,lookupCount)||
  (v.mode==='explicit'&&(implicitLookupCount!==0||latestImplicitEnd!==null))||topLevelInstructionsBytes>wireBytes||(!topLevelInstructionsPresent&&topLevelInstructionsBytes!==0))return;
 if(commonInputItems===null){
  if([structuralCommonLookupCount,commonLookupCount,previousWriteCandidateMatches,newestCommonLookupEnd,newestPreviousCandidateEnd,commonInputItemBytes,firstOldKind,firstNewKind,nextAppendedKind,prefixSettingsStable,toolsStable,topLevelInstructionsStable].some(x=>x!==null))return;
 }else{
  if(structuralCommonLookupCount===null||commonLookupCount===null||previousWriteCandidateMatches===null||commonInputItemBytes===null||prefixSettingsStable===null||toolsStable===null||topLevelInstructionsStable===null||
    structuralCommonLookupCount>lookupCount||commonLookupCount>structuralCommonLookupCount||previousWriteCandidateMatches>Math.min(4,lookupCount)||commonInputItemBytes>wireBytes||
    (!prefixSettingsStable||!toolsStable)&&(commonLookupCount!==0||previousWriteCandidateMatches!==0)||
    (commonLookupCount===0)!==(newestCommonLookupEnd===null)||(previousWriteCandidateMatches===0)!==(newestPreviousCandidateEnd===null)||
    newestCommonLookupEnd!==null&&(newestCommonLookupEnd<1||newestCommonLookupEnd>commonInputItems)||newestPreviousCandidateEnd!==null&&(newestPreviousCandidateEnd<1||newestPreviousCandidateEnd>commonInputItems))return;
 }
 return {v:1,basis:'gpt-6.2-sol-api-guide',mode:v.mode,initialDeveloperItems,userEnds,toolResultGroups,largestToolResultGroup,implicitEligibleCount,latestImplicitEnd,latestImplicitKind,explicitMarkers,
  implicitLookupCount,explicitLookupCount,lookupCount,potentialWriteCandidates,structuralCommonLookupCount,commonLookupCount,previousWriteCandidateMatches,newestCommonLookupEnd,newestPreviousCandidateEnd,commonInputItemBytes,firstOldKind,firstNewKind,nextAppendedKind,prefixSettingsStable,toolsStable,
  topLevelInstructionsPresent,topLevelInstructionsBytes,topLevelInstructionsStable,windowReason,renderedTokenCount:null,serverEligibility:null};
}
