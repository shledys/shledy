import type {DatabaseSync} from 'node:sqlite';
import type {JsonObject} from '../contracts/index.js';
import {CACHE_POLICIES} from '../contracts/cache-policy.js';

export type TurnPhase='queued'|'observation'|'rejected'|'replay';
export const toolNames=['read','search','edit','exec','verify','read_artifact','other'] as const;
const phases=['queued','observation','rejected','replay'] as const;
const goals=['change','read-only','unknown'] as const;
const reasons=['explicit-tree-change','review-request','response-only','tree-write-prohibited','conflicting-requests','conditional-change','permission-only','unspecified-target','no-direct-request','unclassified-input'] as const;
const states=['investigation','ready','attempt','conflict','applied','verification','result','blocked'] as const;
const decisions=['ready-stalled','goal-uncertain','profile','no-evidence','productive-research','budget','deadline','previous-edit','blocked','note-already-shown','target-not-found','target-missing-range','target-explicit-gap','target-gap-recovered','window-evidence-lost','new-dependency','patch-obligations','verification-required','verification-failed','finish-ready','conflict','result'] as const;
const rejects=['requests','concurrency','deadline','subscription','auth','permission','cancelled','provider','local','unknown'] as const;
const checks=['unverified','failed','passed'] as const,levels=['unverified','project_tests_passed','independently_verified'] as const;
const counters=['newRanges','repeatedRanges','overlapRanges','insufficientResearchResults','newResearchResults','repeatedResearchResults','newRelevantResearchResults','newResearchBytes','relevantNewLines','overlappingLines','researchTurns','noProgressTurns','firstEditAttemptAt','firstAppliedEditAt','firstVerificationAt','readyTargetCount','targetCount','missingTargetCount','stalledTargetTurns','localTargetCount','notesCalculated','notesIncluded','notesSent','editNoteSent','evidenceNoteSent','finishNoteSent','firstEditNoteSentAt','firstEvidenceNoteSentAt','firstFinishNoteSentAt','patchedTargetCount','requiredGapCount','openPaginationCount','notesVisible','notesPresentInWire','recoveredTargetGaps','reminderCarryingRequests'] as const;
export const rec=(x:unknown):Record<string,unknown>=>x&&typeof x==='object'&&!Array.isArray(x)?x as Record<string,unknown>:{};
export const uint=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
export const count=(x:unknown)=>uint(x)?x:null;
export const bool=(x:unknown)=>typeof x==='boolean'?x:null;
export const choice=<T extends string>(x:unknown,values:readonly T[]):T|null=>typeof x==='string'&&values.includes(x as T)?x as T:null;
const value=(o:unknown,k:string)=>{const d=Object.getOwnPropertyDescriptor(rec(o),k);return d&&'value'in d&&d.enumerable?d.value as unknown:undefined;};
export function toolCounts(x:unknown):JsonObject|null{
 if(!x||typeof x!=='object'||Array.isArray(x))return null;const out:JsonObject={};
 for(const k of toolNames){const n=value(x,k);if(!uint(n))return null;out[k]=n;}return out;
}
/** Fixed whitelist and scalar type for each field. There is no generic serialization path
 * from project output, an event payload, tool arguments, a model or an error message. */
export function safeFact(phase:TurnPhase,x:unknown):JsonObject{
 const f:JsonObject={};
 const keep=(k:string,project:(v:unknown)=>string|number|boolean|JsonObject|null)=>{const v=project(value(x,k));if(v!==null)f[k]=v;};
 if(phase==='replay')return {};
 if(phase==='rejected'){keep('reason',v=>choice(v,rejects));return f;}
 keep('cachePolicy',v=>choice(v,CACHE_POLICIES));keep('goal',v=>choice(v,goals));keep('goalReason',v=>choice(v,reasons));keep('state',v=>choice(v,states));
 keep('decisionReason',v=>choice(v,decisions));keep('noteKind',v=>choice(v,['edit','evidence','finish','none'] as const));keep('evidence',v=>choice(v,['revisioned-read','insufficient'] as const));
 for(const k of counters)keep(k,count);
 if(phase==='queued'){
  for(const k of ['calculated','included','windowChanged'])keep(k,bool);keep('remainingRequests',count);
  keep('windowReason',v=>choice(v,['capacity','economy'] as const));if(f.windowChanged!==true)delete f.windowReason;
 }else{
  for(const k of ['toolsRequested','toolReceipts'])keep(k,toolCounts);
  for(const k of ['capturedBytes','shownBytes','byteReceiptCoverage','throughSeq'])keep(k,count);
  for(const k of ['appliedEdit','observedDiff','responseSeen','verificationAttempted'])keep(k,bool);
  keep('verificationStatus',v=>choice(v,checks));keep('verificationLevel',v=>choice(v,levels));
 }
 return f;
}
function persisted(s:unknown):unknown{
 if(typeof s!=='string'||s.length>8192)return null;try{return JSON.parse(s) as unknown;}catch{return null;}
}
// A bounded set of tiny snapshots in the existing private budget ledger; never a second event/content journal.
const schema='CREATE TABLE IF NOT EXISTS budget_turn_fact(sessionId TEXT NOT NULL REFERENCES budget_session(sessionId),turnId TEXT NOT NULL,phase TEXT NOT NULL,factJson TEXT NOT NULL,PRIMARY KEY(sessionId,turnId,phase))';
export function putTurnFact(db:DatabaseSync,sessionId:string,turnId:string,phase:TurnPhase,raw:unknown,maxRequests:number){
 if(!choice(phase,phases))throw Error('INVALID_TURN_PHASE');db.exec(schema);
 const f=safeFact(phase,raw),old=db.prepare('SELECT factJson FROM budget_turn_fact WHERE sessionId=? AND turnId=? AND phase=?').get(sessionId,turnId,phase);
 if(!old){const n=db.prepare('SELECT COUNT(*) AS n FROM budget_turn_fact WHERE sessionId=?').get(sessionId)?.n;
  // Diagnostics can stop recording but never stop physical/permission/budget enforcement.
  if(Number(n)>=Math.min(32768,Math.max(64,8*Math.min(4096,maxRequests)+16)))return;}
 const prev=old?safeFact(phase,persisted(old.factJson)):null;
 if(phase==='observation'&&prev&&uint(f.throughSeq)&&uint(prev.throughSeq)&&f.throughSeq<prev.throughSeq)return;
 const merged=phase==='observation'&&prev?{...prev,...f}:f,next=JSON.stringify(merged);
 if(old){if(phase!=='observation'&&JSON.stringify(prev)!==next)throw Error('CONFLICTING_TURN_FACT');
  if(next!==old.factJson)db.prepare('UPDATE budget_turn_fact SET factJson=? WHERE sessionId=? AND turnId=? AND phase=?').run(next,sessionId,turnId,phase);
 }else db.prepare('INSERT INTO budget_turn_fact(sessionId,turnId,phase,factJson) VALUES(?,?,?,?)').run(sessionId,turnId,phase,next);
}
/** No private ID escapes: join using the pre-existing ledger's reservation order, then
 * replace all local identifiers with session-relative display ordinals. */
export function publicTurnFacts(db:DatabaseSync,sessionId:string,receipts:readonly {turnId:string}[]){
 const exists=!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='budget_turn_fact'").get();
 if(!exists)return null;
 type G={turn:number;physical:number[];queued:JsonObject|null;observed:JsonObject|null;rejection:JsonObject|null;replayed:boolean};
 const groups=new Map<string,G>();
 const g=(id:string)=>{let a=groups.get(id);if(!a){a={turn:groups.size+1,physical:[],queued:null,observed:null,rejection:null,replayed:false};groups.set(id,a);}return a;};
 const facts=db.prepare('SELECT turnId,phase,factJson FROM budget_turn_fact WHERE sessionId=? ORDER BY rowid').all(sessionId);
 if(!facts.length)return null;
 for(const item of facts){const phase=choice(item.phase,phases);if(!phase||typeof item.turnId!=='string')continue;
  const t=g(item.turnId),f=safeFact(phase,persisted(item.factJson));delete f.throughSeq;
  if(phase==='queued')t.queued=f;else if(phase==='observation')t.observed=f;else if(phase==='rejected')t.rejection=f;else t.replayed=true;}
 receipts.forEach((r,index)=>g(r.turnId).physical.push(index+1));
 return {v:1,groups:[...groups.values()]};
}
