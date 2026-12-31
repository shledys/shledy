import {sqlitePath} from "../workspace/sqlite-path.js";
import { DatabaseSync } from 'node:sqlite';
import { constants, closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Attempt, AttemptResult, BudgetConfig, BudgetPort, Json, JsonObject, Permit, RawUsage } from '../contracts/index.js';
import { compareSnapshots, comparePilotSnapshots, manualFields, stage7QuotaDelta } from '../metrics/index.js';
import type {CacheObservationV1} from '../contracts/index.js';
import {putTurnFact,publicTurnFacts,type TurnPhase} from '../metrics/turn-facts.js';
import {projectUsage,disposition} from '../metrics/usage.js';
import {observationMeta,summarizeCache,type CacheRow} from '../metrics/cache.js';
import type { QuotaSnapshot } from '../metrics/index.js';

export const USAGE_URL='https://chatgpt.com/settings/usage';
const CAP='subscription_sharing_usage_limit_exceeded';
const controls=['oauth','catalog','tool','turn'] as const;
type Kind=typeof controls[number];

interface SessionRow extends BudgetConfig { scopeId:string }
interface Receipt {
  attemptId:string; sessionId:string; turnId:string; reserveEventId:string|null;
  reservedMs:number; settledMs:number|null; outcome:'pending'|AttemptResult['outcome'];
  code:string|null; responseId:string|null; settleEventId:string|null; usageJson:string|null; invalidUsage:number;
}
const paths={
  inputTokens:['input_tokens'], cachedInputTokens:['input_tokens_details','cached_tokens'],
  outputTokens:['output_tokens'], reasoningOutputTokens:['output_tokens_details','reasoning_tokens'], totalTokens:['total_tokens']
} as const;
type TokenField=keyof typeof paths;
const fields=Object.keys(paths) as TokenField[];
const isObject=(v:unknown):v is JsonObject=>typeof v==='object' && v!==null && !Array.isArray(v);
const uint=(v:unknown):v is number=>typeof v==='number' && Number.isSafeInteger(v) && v>=0;
function id(value:unknown):string {
  if(typeof value!=='string'||!value.length||value.length>256||value!==value.trim()||/[\u0000-\u001f\u007f]/u.test(value)||/\bbearer\s|\bsk-[\w-]{12,}/iu.test(value))
    throw new TypeError('Expected a non-secret bounded identifier');
  return value;
}
function counter(raw:RawUsage|null,path:readonly string[]):number|null {
  let at:Json|undefined=raw;for(const key of path){if(!isObject(at))return null;at=at[key];}
  if(!uint(at))return null;
  // Keep endpoint-reported raw fields for audit, but don't publish a breakdown
  // larger than its known parent as valid measured usage.
  if(path[0]==='input_tokens_details'&&uint(raw?.input_tokens)&&at>raw.input_tokens)return null;
  if(path[0]==='output_tokens_details'&&uint(raw?.output_tokens)&&at>raw.output_tokens)return null;
  return at;
}
/** Store only the bounded numeric projection, never a large arbitrary usage tree. */
function usageRecord(raw:unknown,invalid=false):{json:string|null;invalid:number}{
 const p=projectUsage(raw);
 return {json:p.usage===null?null:JSON.stringify(p.usage),invalid:p.invalid||invalid?1:0};
}
function budgetFile(dir:string):string {
  if(dir===':memory:')return dir;
  if(typeof dir!=='string'||!dir.trim())throw new TypeError('A private state directory is required');
  const root=resolve(dir), d=join(root,'budget');
  mkdirSync(root,{recursive:true,mode:0o700});
  if(!lstatSync(root).isDirectory()||lstatSync(root).isSymbolicLink())throw new Error('Unsafe budget state directory');
  mkdirSync(d,{recursive:true,mode:0o700});
  const ds=lstatSync(d);
  if(!ds.isDirectory()||ds.isSymbolicLink()||(typeof process.getuid==='function' && (ds.uid!==process.getuid() || (ds.mode & 0o077)!==0)))
    throw new Error('Budget directory must be private and owned by the current user');
  const p=join(d,'ledger.sqlite');
  // Do not follow pre-planted links. The containing directory is outside the tool sandbox.
  for(const x of [p,p+'-journal',p+'-wal',p+'-shm']){
    const st=lstatSync(x,{throwIfNoEntry:false});if(!st)continue;
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||(typeof process.getuid==='function' && st.uid!==process.getuid()))throw new Error('Unsafe budget storage file');
  }
  const fd=openSync(p,constants.O_CREAT|constants.O_RDWR|(constants.O_NOFOLLOW||0),0o600);
  try{const st=fstatSync(fd);if(!st.isFile()||st.nlink!==1||(typeof process.getuid==='function' && st.uid!==process.getuid()))throw new Error('Unsafe budget database');
    if(process.platform!=='win32')fchmodSync(fd,0o600);
  }finally{closeSync(fd);}
  return p;
}
const schema=`
CREATE TABLE IF NOT EXISTS budget_session(
 sessionId TEXT PRIMARY KEY, scopeId TEXT NOT NULL, maxRequests INTEGER NOT NULL CHECK(maxRequests>=0),
 maxConcurrent INTEGER NOT NULL CHECK(maxConcurrent>0), deadlineMs INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS budget_deadline_change(seq INTEGER PRIMARY KEY,sessionId TEXT NOT NULL REFERENCES budget_session(sessionId),oldDeadlineMs INTEGER NOT NULL,newDeadlineMs INTEGER NOT NULL,changedAtMs INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS budget_deadline_scope ON budget_deadline_change(sessionId,seq);
CREATE TABLE IF NOT EXISTS budget_attempt(
 attemptId TEXT PRIMARY KEY,sessionId TEXT NOT NULL REFERENCES budget_session(sessionId),turnId TEXT NOT NULL,
 reserveEventId TEXT,reservedMs INTEGER NOT NULL,outcome TEXT NOT NULL CHECK(outcome IN ('pending','completed','failed','incomplete','unknown')),
 settledMs INTEGER,code TEXT,responseId TEXT,settleEventId TEXT,usageJson TEXT,invalidUsage INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS budget_attempt_scope ON budget_attempt(sessionId,outcome);
-- Every Stage 8 reservation records explicit dispatch classification atomically.
-- Absent on older attempts: retry unknown, never silently treated as false.
CREATE TABLE IF NOT EXISTS budget_attempt_kind(attemptId TEXT PRIMARY KEY REFERENCES budget_attempt(attemptId),retry INTEGER NOT NULL CHECK(retry IN (0,1)));
CREATE TABLE IF NOT EXISTS budget_pause(scopeId TEXT PRIMARY KEY,attemptId TEXT NOT NULL,atMs INTEGER NOT NULL);
-- OAuth before login and catalog reads need no permission to perform inference.
CREATE TABLE IF NOT EXISTS budget_event(sessionId TEXT NOT NULL,kind TEXT NOT NULL,eventId TEXT NOT NULL,
 PRIMARY KEY(sessionId,kind,eventId));
CREATE TABLE IF NOT EXISTS budget_manual(sessionId TEXT NOT NULL,snapshotId TEXT NOT NULL,atMs INTEGER NOT NULL,snapshotJson TEXT NOT NULL,
 PRIMARY KEY(sessionId,snapshotId));
-- Local metadata on an existing charged reservation, never a second charge or a copy of usage.
CREATE TABLE IF NOT EXISTS budget_cache_meta(attemptId TEXT PRIMARY KEY REFERENCES budget_attempt(attemptId),metaJson TEXT NOT NULL);`;

export class LocalBudget implements BudgetPort {
  private db:DatabaseSync;
  private closed=false;
  constructor(stateDir:string) {
    this.db=new DatabaseSync(sqlitePath(budgetFile(stateDir)));
    try{
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
      this.atomic(()=>{
        const current=Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
        if(current!==0&&current!==1&&current!==2)throw new Error('Unsupported budget ledger schema');
        // Stage 7/8 metadata is additive. Existing v2 ledgers reopen without backfilling unknowns.
        this.db.exec(schema);this.db.exec('PRAGMA user_version=2');
      });
    }catch(e){this.db.close();throw e;}
  }
  close():void { if(!this.closed){this.db.close();this.closed=true;} }
  /** Only called on an explicit owner-authorized CLI action. No automatic retry or refund. */
  extendDeadline(sessionId:string,newDeadlineMs:number):void {
    id(sessionId);if(!uint(newDeadlineMs)||newDeadlineMs>8_640_000_000_000_000)throw new TypeError('Invalid deadline epoch');
    this.atomic(()=>{const now=Date.now(),session=this.session(sessionId);if(!session)throw new Error('Cannot extend a missing session');
      if(newDeadlineMs<=now||newDeadlineMs<=session.deadlineMs)throw new RangeError('Deadline must be in the future and strictly later than the active deadline');
      this.db.prepare('INSERT INTO budget_deadline_change(sessionId,oldDeadlineMs,newDeadlineMs,changedAtMs) VALUES(?,?,?,?)').run(sessionId,session.deadlineMs,newDeadlineMs,now);
      this.db.prepare('UPDATE budget_session SET deadlineMs=? WHERE sessionId=?').run(newDeadlineMs,sessionId);
    });
  }
  private original(s:string,effective:number):number {
    return Number(this.db.prepare('SELECT oldDeadlineMs FROM budget_deadline_change WHERE sessionId=? ORDER BY seq LIMIT 1').get(s)?.oldDeadlineMs??effective);
  }
  private atomic<T>(f:()=>T):T {
    this.db.exec('BEGIN IMMEDIATE');
    try{const value=f();this.db.exec('COMMIT');return value;}
    catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  private session(s:string):SessionRow|undefined {
    return this.db.prepare('SELECT scopeId,maxRequests,maxConcurrent,deadlineMs FROM budget_session WHERE sessionId=?').get(s) as unknown as SessionRow|undefined;
  }
  private isHeld(scopeId:string):boolean {return !!this.db.prepare('SELECT 1 AS yes FROM budget_pause WHERE scopeId=?').get(scopeId);}
  configure(sessionId:string,cfg:BudgetConfig,scopeId='default'):void {
    id(sessionId);id(scopeId);
    if(!uint(cfg.maxRequests)||!uint(cfg.maxConcurrent)||cfg.maxConcurrent<1||!uint(cfg.deadlineMs)) throw new TypeError('Budget requires integer limits and an absolute epoch deadline');
    this.atomic(()=>{
      const old=this.session(sessionId);
      if(old){if(old.maxRequests!==cfg.maxRequests||old.maxConcurrent!==cfg.maxConcurrent||(old.deadlineMs!==cfg.deadlineMs && this.original(sessionId,old.deadlineMs)!==cfg.deadlineMs)||old.scopeId!==scopeId)
        throw new Error('Existing budget settings cannot be changed by reconfiguration');
        return;
      }
      this.db.prepare('INSERT INTO budget_session VALUES(?,?,?,?,?)').run(sessionId,scopeId,cfg.maxRequests,cfg.maxConcurrent,cfg.deadlineMs);
    });
  }
  reserve(attempt:Attempt):Permit {
    const s=id(attempt.sessionId), a=id(attempt.attemptId),turn=id(attempt.turnId),ev=attempt.eventId===undefined?null:id(attempt.eventId);
    return this.atomic(()=>{
      const cfg=this.session(s);
      if(!cfg)return {allowed:false,reason:'unconfigured'};
      if(this.db.prepare('SELECT 1 FROM budget_attempt WHERE attemptId=?').get(a))return {allowed:false,reason:'duplicate'};
      if(this.isHeld(cfg.scopeId))return {allowed:false,reason:'subscription',usageUrl:USAGE_URL};
      const now=Date.now();if(now>=cfg.deadlineMs)return {allowed:false,reason:'deadline'};
      const n=this.db.prepare("SELECT count(*) AS total,count(*) FILTER(WHERE outcome='pending') AS active FROM budget_attempt WHERE sessionId=?").get(s)!;
      if(Number(n.total)>=cfg.maxRequests)return {allowed:false,reason:'requests'};
      if(Number(n.active)>=cfg.maxConcurrent)return {allowed:false,reason:'concurrency'};
      this.db.prepare("INSERT INTO budget_attempt(attemptId,sessionId,turnId,reserveEventId,reservedMs,outcome) VALUES(?,?,?,?,?,'pending')").run(a,s,turn,ev,now);
      this.db.prepare('INSERT INTO budget_attempt_kind(attemptId,retry) VALUES(?,?)').run(a,attempt.retry===true?1:0);
      return {allowed:true,attemptId:a,sequence:Number(n.total)+1};
    });
  }
  recordTurnFact(sessionId:string,turnId:string,phase:TurnPhase,fact:JsonObject):void {
    id(sessionId);id(turnId);this.atomic(()=>{const cfg=this.session(sessionId);if(cfg)putTurnFact(this.db,sessionId,turnId,phase,fact,cfg.maxRequests);});
  }
  recordCacheObservation(observation:CacheObservationV1):void {
    const a=id(observation.attemptId),s=id(observation.sessionId),t=id(observation.turnId),w=id(observation.windowId),meta=observationMeta(observation);
    if(meta===null)throw new TypeError('Invalid local cache observation');
    // Raw request, usage copies and arbitrary diagnostic text are not stored. Local-only
    // windowId is not exposed by readCacheSummary. Authoritative usage stays in settle().
    const json=JSON.stringify({...meta,windowId:w});
    this.atomic(()=>{
      const r=this.db.prepare('SELECT rowid AS ordinal,sessionId,turnId FROM budget_attempt WHERE attemptId=?').get(a);
      if(!r||r.sessionId!==s||r.turnId!==t)throw new Error('Cache observation requires matching reserved session and turn');
      const seq=this.db.prepare('SELECT COUNT(*) AS seq FROM budget_attempt WHERE sessionId=? AND rowid<=?').get(s,r.ordinal!);
      if(Number(seq?.seq)!==meta.sequence)throw new Error('Cache observation ordinal mismatch');
      const old=this.db.prepare('SELECT metaJson FROM budget_cache_meta WHERE attemptId=?').get(a);
      if(old){if(old.metaJson!==json)throw new Error('Conflicting cache observation');return;}
      this.db.prepare('INSERT INTO budget_cache_meta(attemptId,metaJson) VALUES(?,?)').run(a,json);
    });
  }
  settle(attemptId:string,result:AttemptResult):void {
    id(attemptId);
    if(!['completed','failed','incomplete','unknown'].includes(result.outcome))throw new TypeError('Invalid terminal status');
    const u=usageRecord(result.usage,result.usageInvalid===true);
    const code=result.code===undefined?null:(/^[a-zA-Z][a-zA-Z0-9_:.-]{0,126}$/u.test(result.code)?result.code:'unrecognized_error');
    const resp=result.responseId===undefined?null:id(result.responseId), event=result.eventId===undefined?null:id(result.eventId);
    this.atomic(()=>{
      const old=this.db.prepare('SELECT * FROM budget_attempt WHERE attemptId=?').get(attemptId) as unknown as Receipt|undefined;
      if(!old)throw new Error('Cannot settle an attempt without a permit');
      if(old.outcome!=='pending'){
        // Old ledgers may order keys differently or have extra numeric fields. Compare only
        // canonical, independently validated evidence: idempotent replay never charges a slot.
        const parsed=parseReceiptUsage(old.usageJson),stored=usageRecord(parsed.usage,Boolean(old.invalidUsage||parsed.invalid));
        if(old.outcome!==result.outcome||old.code!==code||old.responseId!==resp||stored.json!==u.json||stored.invalid!==u.invalid||old.settleEventId!==event)
          throw new Error('Conflicting settlement for an already settled attempt');
        return;
      }
      const now=Date.now();
      this.db.prepare('UPDATE budget_attempt SET outcome=?,settledMs=?,code=?,responseId=?,settleEventId=?,usageJson=?,invalidUsage=? WHERE attemptId=?')
        .run(result.outcome,now,code,resp,event,u.json,u.invalid,attemptId);
      if(code===CAP) {
        const cfg=this.session(old.sessionId)!;
        this.db.prepare('INSERT OR IGNORE INTO budget_pause(scopeId,attemptId,atMs) VALUES(?,?,?)').run(cfg.scopeId,attemptId,now);
      }
    });
  }
  /** Only after the runtime has acquired exclusive session ownership on resume. */
  recoverInterrupted(sessionId:string):number {
    id(sessionId);
    return this.atomic(()=>Number(this.db.prepare("UPDATE budget_attempt SET outcome='unknown',settledMs=?,code='interrupted_before_settlement' WHERE sessionId=? AND outcome='pending'").run(Date.now(),sessionId).changes));
  }
  /** Explicit, human-initiated usage review. No quota probe, refund or deadline change. */
  acknowledgeUsageChecked(sessionId:string):boolean {
    id(sessionId);return this.atomic(()=>{
      const cfg=this.session(sessionId);if(!cfg)return false;
      return Number(this.db.prepare('DELETE FROM budget_pause WHERE scopeId=?').run(cfg.scopeId).changes)>0;
    });
  }
  countEvent(sessionId:string,kind:Kind,eventId:string):void {
    id(sessionId);id(eventId);if(!controls.includes(kind))throw new TypeError('Unknown counter kind');
    this.db.prepare('INSERT OR IGNORE INTO budget_event VALUES(?,?,?)').run(sessionId,kind,eventId);
  }
  recordManualSnapshot(sessionId:string,snapshotId:string,s:QuotaSnapshot):void {
    id(sessionId);id(snapshotId);const safe=manualFields(s), json=JSON.stringify(safe);
    this.atomic(()=>{
      const old=this.db.prepare('SELECT snapshotJson FROM budget_manual WHERE sessionId=? AND snapshotId=?').get(sessionId,snapshotId);
      if(old){if(old.snapshotJson!==json)throw new Error('Conflicting manual snapshot');return;}
      this.db.prepare('INSERT INTO budget_manual VALUES(?,?,?,?)').run(sessionId,snapshotId,safe.capturedAtMs,json);
    });
  }
  report(sessionId:string):JsonObject {
    id(sessionId);
    // A read transaction keeps counters, receipts and pause state consistent across processes.
    this.db.exec('BEGIN');try{
      const cfg=this.session(sessionId), receipts=this.db.prepare('SELECT * FROM budget_attempt WHERE sessionId=? ORDER BY rowid').all(sessionId) as unknown as Receipt[];
      const ev=this.db.prepare('SELECT kind,count(*) AS n FROM budget_event WHERE sessionId=? GROUP BY kind').all(sessionId);
      const controlEvents={oauth:0,catalog:0,tool:0,turn:0};for(const e of ev){const k=e.kind as Kind;if(controls.includes(k))controlEvents[k]=Number(e.n);}
      const known:Record<TokenField,number|null>={inputTokens:null,cachedInputTokens:null,outputTokens:null,reasoningOutputTokens:null,totalTokens:null};
      const counts:Record<TokenField,number>={inputTokens:0,cachedInputTokens:0,outputTokens:0,reasoningOutputTokens:0,totalTokens:0};
      const overflow=new Set<TokenField>(), responseIds=new Set<string>();
      let inFlight=0,withoutUsage=0,invalid=0,unknown=0,failed=0,incomplete=0,completed=0;
      const cache=readCacheSummary(this.db,sessionId);
      const attempts=receipts.map((r,index)=>{
        const parsedUsage=parseReceiptUsage(r.usageJson),row=cache.byTurn[index]!;
        const u=row.usageStatus==='duplicate'||row.usageStatus==='conflict'?null:parsedUsage.usage;
        if(r.outcome==='pending')inFlight++;if(r.outcome==='unknown')unknown++;if(r.outcome==='failed')failed++;
        if(r.outcome==='incomplete')incomplete++;if(r.outcome==='completed')completed++;if(r.responseId!==null)responseIds.add(r.responseId);
        if(u===null)withoutUsage++;invalid+=r.invalidUsage||parsedUsage.invalid;
        for(const f of fields){const n=counter(u,paths[f]);if(n===null)continue;counts[f]++;if(overflow.has(f))continue;
          const sum=(known[f]??0)+n;if(!Number.isSafeInteger(sum)){overflow.add(f);known[f]=null;}else known[f]=sum;}
        return {attemptId:r.attemptId,turnId:r.turnId,reserveEventId:r.reserveEventId,settleEventId:r.settleEventId,
          reservedMs:r.reservedMs,settledMs:r.settledMs,outcome:r.outcome,code:r.code,responseId:r.responseId,rawUsage:u,retry:row.retry,usageStatus:row.usageStatus};
      });
      const usage:JsonObject={};for(const f of fields)usage[f]=receipts.length>0&&counts[f]===receipts.length?known[f]:null;
      const now=Date.now(),remaining=cfg?Math.max(0,cfg.maxRequests-receipts.length):null;
      const reason=!cfg?'unconfigured':this.isHeld(cfg.scopeId)?'subscription':now>=cfg.deadlineMs?'deadline':remaining===0?'requests':null;
      const manual=this.db.prepare('SELECT snapshotId,snapshotJson FROM budget_manual WHERE sessionId=? ORDER BY atMs,rowid').all(sessionId).map(x=>({snapshotId:String(x.snapshotId),...(JSON.parse(String(x.snapshotJson)) as JsonObject)}));
      const last=manual.at(-1),prior=manual.at(-2);
      const comparison=last&&prior?{...compareSnapshots(prior as unknown as QuotaSnapshot,last as unknown as QuotaSnapshot)}:null;
      const deadlineHistory=this.db.prepare('SELECT seq,oldDeadlineMs,newDeadlineMs,changedAtMs FROM budget_deadline_change WHERE sessionId=? ORDER BY seq').all(sessionId).map(x=>({seq:Number(x.seq),oldDeadlineMs:Number(x.oldDeadlineMs),newDeadlineMs:Number(x.newDeadlineMs),changedAtMs:Number(x.changedAtMs)}));
      const report:JsonObject={sessionId,configured:!!cfg,deadlineHistory,originalDeadlineMs:cfg?this.original(sessionId,cfg.deadlineMs):null,maxRequests:cfg?.maxRequests??null,maxConcurrent:cfg?.maxConcurrent??null,deadlineMs:cfg?.deadlineMs??null,
        remainingMs:cfg?Math.max(0,cfg.deadlineMs-now):null,physicalAttempts:receipts.length,remainingRequests:remaining,inFlight,
        completedAttempts:completed,failedAttempts:failed,incompleteAttempts:incomplete,unknownOutcomes:unknown,
        modelResponses:responseIds.size,controlEvents,paused:reason!==null,pauseReason:reason,usageUrl:reason==='subscription'?USAGE_URL:null,
        resetAtMs:null,attemptsWithoutUsage:withoutUsage,invalidUsageReports:invalid,usage,knownUsage:known,coverage:counts,estimatedQuotaPercent:null,
        manualQuotaSnapshots:manual,manualComparison:comparison,
        cache,
        // Top-level legacy knownUsage.totalTokens counts only totals actually supplied.
        // Stage 8 always derives total = input + output; see cache.stage8.{full,lowerBound}.
        usageAccounting:cache.stage8,
        turnFacts:publicTurnFacts(this.db,sessionId,receipts),
        pilotQuotaComparison:last&&prior?{...comparePilotSnapshots(prior as unknown as QuotaSnapshot,last as unknown as QuotaSnapshot)}:null,attempts};
      this.db.exec('COMMIT');return report;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
}

function readJson(text:unknown):unknown{if(typeof text!=='string'||text.length>65536)return null;try{return JSON.parse(text) as unknown;}catch{return null;}}
function parseReceiptUsage(text:string|null):{usage:RawUsage|null;invalid:number}{
 if(text===null)return {usage:null,invalid:0};
 const raw=readJson(text);if(!isObject(raw))return {usage:null,invalid:1};
 // Reject or drop unsupported data even on a legacy/corrupt reader, without rewriting it.
 const p=projectUsage(raw);return {usage:p.usage,invalid:p.invalid?1:0};
}
/** SELECT only. Safe for an already-open read-only TUI connection and legacy databases.
 * Report readers that require an atomic snapshot provide a surrounding read transaction. */
export function readCacheSummary(db:DatabaseSync,sessionId:string){
 id(sessionId);
 const has=(t:string)=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(t);
 const rows:CacheRow[]=[];
 if(has('budget_attempt')){
  const meta=has('budget_cache_meta'),kind=has('budget_attempt_kind');
  const sql='SELECT a.*,'+(meta?'m.metaJson':'NULL AS metaJson')+','+(kind?'k.retry':'NULL AS retry')+' FROM budget_attempt a '+
   (meta?'LEFT JOIN budget_cache_meta m ON m.attemptId=a.attemptId ':'')+(kind?'LEFT JOIN budget_attempt_kind k ON k.attemptId=a.attemptId ':'')+'WHERE a.sessionId=? ORDER BY a.rowid';
  const candidates=db.prepare(sql).all(sessionId).map(r=>{
   const parsed=parseReceiptUsage(typeof r.usageJson==='string'?r.usageJson:null);
   return {r,usage:parsed.usage,invalid:!!(r.invalidUsage||parsed.invalid),outcome:r.outcome as CacheRow['outcome'],
    responseId:typeof r.responseId==='string'&&r.responseId.length>0?r.responseId:null};
  });
  const dispositions=disposition(candidates),seenCompleted=new Set<string>();
  for(const [index,c] of candidates.entries()){
   const {r,outcome,usage,invalid,responseId}=c,m=observationMeta(readJson(r.metaJson));
   const responseIdentity=outcome!=='completed'?null:!responseId?'unidentified':seenCompleted.has(responseId)?'repeat':'first';
   if(responseId&&outcome==='completed')seenCompleted.add(responseId);
   rows.push({...(m??{}),attemptId:String(r.attemptId),sessionId:String(r.sessionId),turnId:String(r.turnId),outcome,usage,
    retry:r.retry===1?true:r.retry===0?false:null,usageInvalid:invalid,responseIdentity,disposition:dispositions[index]});
  }
 }
 const toolActions=has('budget_event')?Number(db.prepare("SELECT COUNT(*) AS n FROM budget_event WHERE sessionId=? AND kind='tool'").get(sessionId)?.n):null;
 let before:QuotaSnapshot|null=null,after:QuotaSnapshot|null=null;
 if(has('budget_manual')){const recent=db.prepare('SELECT snapshotJson FROM budget_manual WHERE sessionId=? ORDER BY atMs DESC,rowid DESC LIMIT 2').all(sessionId);
  after=readJson(recent[0]?.snapshotJson) as QuotaSnapshot|null;before=readJson(recent[1]?.snapshotJson) as QuotaSnapshot|null;}
 return {...summarizeCache(rows),toolActions,quota:stage7QuotaDelta(before,after)};
}