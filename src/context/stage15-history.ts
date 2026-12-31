/**
 * Minimal Responses input projection adapted from FreeHand 0.1.3
 * (c) Microsoft Corporation, MIT — see licenses/FreeHand-MIT.txt.
 * runtime/providers.py Responses.UNSENT_ID, sendable and body, lines 295–308.
 */
import type {WireItem} from '../contracts/index.js';

/** Literal FreeHand projection, for differential OFFLINE fixtures only.
 * This is the input list projection, not FreeHand digest, model routing or a transport. */
export function freehandReferenceSendable(items:readonly WireItem[]):WireItem[]{
 return items.filter(it=>it.type!=='reasoning'||!!it.encrypted_content).map(it=>{
  if((it.type==='message'||it.type==='reasoning'||it.type==='function_call')&&Object.hasOwn(it,'id')){
   const {id:_id,...rest}=it;return rest as WireItem;
  }
  return it;
 });
}
/** Production stateless SIWC projection. FunctionCall.id is optional per documented
 * Responses input schema. It is independent of call_id which MUST survive byte-for-byte.
 * Keep all reasoning and assistant items as returned, even if missing ciphertext.
 * FreeHand's wider removal is not assumed portable to a different client registration.
 * No mutation of journal objects, no synthesized outputs, no rearranged items. */
export function stage15Sendable(items:readonly WireItem[]):WireItem[]{
 return items.map(it=>{
  if(it.type==='function_call'&&Object.hasOwn(it,'id')){
   const {id:_id,...rest}=it;return rest as WireItem;
  }
  return it;
 });
}
/** FreeHand append-first default, with a conservative local-cost exception.
 * These bounds are byte forecasts, not cache-hit probabilities or token counts.
 * The caller still requires a legal closed boundary and mandatory capacity cannot be deferred.
 * One ordinary edit does not trigger this policy. */
export function stage15Economize(x:{beforeBytes:number;afterBytes:number;remainingRequests:number|undefined;keepBytes:number;resetBytes:number;recoverCount:number}):boolean{
 return Number.isSafeInteger(x.remainingRequests)&&Number(x.remainingRequests)>=3&&
  x.beforeBytes>=65536&&x.beforeBytes-x.afterBytes>=32768&&x.recoverCount===0&&
  x.keepBytes-x.resetBytes>=32768;
}

/** Stage16: only an unsent, trusted runtime advisory may lose the dynamic budget
 * suffix. The physical gate knows the current budget; a stale "2 sends left"
 * in a previously sent prefix is not useful evidence. Keep the entire substantive
 * action/path/range and all project/owner messages verbatim. Never modify a sent item. */
export function stage16Advisory(item:WireItem):WireItem{
 if(item.type!=='message'||item.role!=='user'||typeof item.content!=='string'||!item.content.startsWith('Local progress (advisory, not permission): '))return item;
 const text=item.content.replace(/ [123] sends? left; reserve a change and reply if needed\.$/u,'');
 return text===item.content?item:{...item,content:text};
}
