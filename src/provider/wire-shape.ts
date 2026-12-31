import {readStage14Wire,type Stage14Wire} from './stage14-wire.js';
import {readLocalization,type Stage12Localization} from '../metrics/stage12-localization.js';
import {readApiCacheBoundary,type ApiCacheBoundaryObservation} from '../metrics/cache-boundaries.js';
import type {CacheRoutingObservation} from '../contracts/index.js';
import {readFocusedWire,type FocusedWire} from '../metrics/focused-wire.js';
/** Public, bounded metadata only. No body content, property names from schema, identifiers, hashes, or secrets. */
const causes=['new-session','append','unchanged','instructions','tools-schema','history','tool-result','checkpoint','resume','retry','other','unknown'] as const;
const dispatches=['ordinary','resume','retry','resume-retry'] as const;
const kinds=['instructions','tool-result','history'] as const;
export type WireCause=typeof causes[number];
export type InputKind=typeof kinds[number];
export type WireShapeV1={
 stage14?:Stage14Wire;
 localization?:Stage12Localization;
 focused?:FocusedWire;
 routing?:CacheRoutingObservation;
 cacheBoundary?:ApiCacheBoundaryObservation;
 wireBytes:number; previousWireBytes:number|null; inputItems:number; previousInputItems:number|null;
 commonInputItems:number|null; firstChangedOldInput:number|null; changedOldKind:InputKind|null;
 settingsStable:boolean|null;toolsStable:boolean|null;
 /** Physical JSON byte prefix; exact only if known. Bounds never represent model tokens. */
 jsonPrefixBytes:number|null;jsonPrefixLowerBytes:number|null;jsonPrefixUpperBytes:number|null;
 cause:WireCause; dispatch:typeof dispatches[number];
};
const dict=(x:unknown):x is Record<string,unknown>=>typeof x==='object'&&x!==null&&!Array.isArray(x);
const isCount=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
const int=(x:unknown):x is number|null=>x===null||isCount(x);
function member<T extends readonly string[]>(list:T,x:unknown):x is T[number]{return typeof x==='string'&&list.some(k=>k===x);}
const routingModes=['none','key','header','both'] as const;
function readRouting(v:unknown):CacheRoutingObservation|undefined{
 if(!dict(v))return;const {keyPresent,headerPresent,keyStable,headerStable,mode}=v;
 if(typeof keyPresent!=='boolean'||typeof headerPresent!=='boolean'||!member(routingModes,mode)||
  mode!==(keyPresent?(headerPresent?'both':'key'):(headerPresent?'header':'none'))||
  !(keyStable===null||keyPresent&&typeof keyStable==='boolean')||!(headerStable===null||headerPresent&&typeof headerStable==='boolean'))return;
 return {keyPresent,headerPresent,keyStable,headerStable,mode};
}
/** Rebuild rather than spreading a potentially untrusted stored observation. Reject inconsistent counters. */
export function readWireShape(v:unknown):WireShapeV1|undefined{
 if(!dict(v))return;const {wireBytes,previousWireBytes,inputItems,previousInputItems,commonInputItems,firstChangedOldInput,changedOldKind,settingsStable,toolsStable,jsonPrefixBytes,jsonPrefixLowerBytes,jsonPrefixUpperBytes,cause,dispatch}=v;
 if(!isCount(wireBytes)||!isCount(inputItems)||!int(previousWireBytes)||!int(previousInputItems)||!int(commonInputItems)||!int(firstChangedOldInput)||
    !int(jsonPrefixBytes)||!int(jsonPrefixLowerBytes)||!int(jsonPrefixUpperBytes)||!member(causes,cause)||!member(dispatches,dispatch)||
    !(changedOldKind===null||member(kinds,changedOldKind))||!(settingsStable===null||typeof settingsStable==='boolean')||!(toolsStable===null||typeof toolsStable==='boolean'))return;
 if(previousInputItems===null){
  if(previousWireBytes!==null||commonInputItems!==null||firstChangedOldInput!==null||changedOldKind!==null||settingsStable!==null||toolsStable!==null||jsonPrefixBytes!==null||jsonPrefixLowerBytes!==null||jsonPrefixUpperBytes!==null)return;
 }else{
  if(previousWireBytes===null||commonInputItems===null||commonInputItems>Math.min(previousInputItems,inputItems)||firstChangedOldInput!==(commonInputItems<previousInputItems?commonInputItems:null)||
   (firstChangedOldInput===null)!==(changedOldKind===null)||settingsStable===null||toolsStable===null||jsonPrefixLowerBytes===null||jsonPrefixUpperBytes===null||
   jsonPrefixLowerBytes>jsonPrefixUpperBytes||jsonPrefixUpperBytes>Math.min(previousWireBytes,wireBytes)||jsonPrefixBytes!==(jsonPrefixLowerBytes===jsonPrefixUpperBytes?jsonPrefixLowerBytes:null))return;
 }
 const localization=readLocalization(v.localization,commonInputItems,inputItems,previousInputItems);
 const focused=readFocusedWire(v.focused,wireBytes,inputItems);let routing=readRouting(v.routing);
 const cacheBoundary=readApiCacheBoundary(v.cacheBoundary,inputItems,commonInputItems,wireBytes);
 if(previousInputItems===null&&routing&&(routing.keyStable!==null||routing.headerStable!==null))routing=undefined;
 const stage14=readStage14Wire(v.stage14,wireBytes);
 return {...(stage14?{stage14}:{}),...(localization?{localization}:{}),...(focused?{focused}:{}),...(routing?{routing}:{}),...(cacheBoundary?{cacheBoundary}:{}),wireBytes,previousWireBytes,inputItems,previousInputItems,commonInputItems,firstChangedOldInput,changedOldKind,settingsStable,toolsStable,jsonPrefixBytes,jsonPrefixLowerBytes,jsonPrefixUpperBytes,cause,dispatch};
}
