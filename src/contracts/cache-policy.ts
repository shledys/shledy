import type {CachePolicy} from './index.js';
export const CACHE_POLICIES=['baseline','stable','adaptive','efficient','focused','directed','targeted','resolved'] as const;
export const isCachePolicy=(value:unknown):value is CachePolicy=>typeof value==='string'&&(CACHE_POLICIES as readonly string[]).includes(value);
export function policyFeatures(policy?:CachePolicy){
 const p=policy??'baseline';
 const resolved=p==='resolved',targeted=p==='targeted'||resolved,directed=p==='directed'||targeted,focused=p==='focused'||directed,efficient=p==='efficient'||focused,adaptive=p==='adaptive'||efficient;
 return {resolved,targeted,directed,focused,efficient,adaptive,rangeTools:efficient,stable:p!=='baseline'} as const;
}
