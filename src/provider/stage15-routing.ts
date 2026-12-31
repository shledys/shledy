import type {PreparedRequest} from '../contracts/index.js';
import {Failure} from './http.js';

export const STAGE15_ROUTING_MODES=['off','key','header','both'] as const;
export type Stage15Routing=typeof STAGE15_ROUTING_MODES[number];
export const stage15LiveRoutingAllowed=(mode:unknown,explicit?:unknown):boolean=>mode==='off'||(isStage15Routing(mode)&&explicit===mode);
export const isStage15Routing=(mode:unknown):mode is Stage15Routing=>typeof mode==='string'&&(STAGE15_ROUTING_MODES as readonly string[]).includes(mode);
export const isStage15RoutingId=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
type Plan={mode:Stage15Routing;uuid?:string;bodyKey?:string;sessionHeader?:string};
/** Admission is independent from the shape of switches. The second argument is
 * private to provider-owned loopback capabilities, never user/model config. */
export function planStage15Routing(r:PreparedRequest,loopback:boolean,explicit?:unknown):Plan {
 if(r.stage20!==undefined&&typeof r.stage20!=='boolean'||r.stage16!==undefined&&typeof r.stage16!=='boolean'||r.stage15!==undefined&&typeof r.stage15!=='boolean'||r.stage15History!==undefined&&typeof r.stage15History!=='boolean')throw new Failure('invalid_stage15_config');
 if(r.stage20===true&&(r.stage16!==true||r.stage15!==true))throw new Failure('invalid_stage20_config');
 if(r.stage15!==true){
  if(r.stage20===true||r.stage16===true||r.stage15Routing!==undefined||r.stage15RoutingId!==undefined||r.stage15History===true)throw new Failure('stage15_required');
  return {mode:'off'};
 }
 if(r.cachePolicy!=='resolved')throw new Failure('stage15_requires_resolved');
 const mode=r.stage15Routing??(r.stage16===true||r.stage20===true?'both':'off');
 if(!isStage15Routing(mode)||r.stage20===true&&mode!=='both'||r.stage16===true&&mode!=='both'&&mode!=='off')throw new Failure('invalid_stage15_routing');
 if(!loopback&&!stage15LiveRoutingAllowed(mode,explicit))throw new Failure('stage15_siwc_routing_unconfirmed');
 if(!isStage15RoutingId(r.stage15RoutingId))throw new Failure('invalid_stage15_session_identity');
 // FreeHand 0.1.3 associates the optional pair with one logical session.
 // Our canonical UUID is shared verbatim between both positions on opt-in.
 // No server affinity guarantee. See the FreeHand MIT notice.
 const uuid=r.stage15RoutingId;
 return {mode,uuid,...(mode==='key'||mode==='both'?{bodyKey:uuid}:{}),...(mode==='header'||mode==='both'?{sessionHeader:uuid}:{})};
}
