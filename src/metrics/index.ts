/** Offline-only measurements. Percentages on the UI are never inferred from tokens. */
export interface QuotaSnapshot {
  /** Local opaque label for the same app/account + card. Never an OAuth credential. */
  scopeId: string;
  period: 'weekly' | 'five_hour' | 'other';
  /** Entered by the observer; two different window IDs are not comparable. */
  windowId: string;
  denominator: 'plan' | 'app_cap' | 'unknown';
  appCapPercentOfPlan: number | null;
  direction: 'used' | 'remaining';
  percent: number;
  rounding: 'exact' | 'nearest' | 'floor' | 'ceil' | 'unknown';
  /** UI precision in percentage points. Null means not measured. */
  stepPercent: number | null;
  capturedAtMs: number;
  /** Optional reset visible on the card, never computed from a server error. */
  observedResetAtMs?: number | null;
  /** Explicit owner observation covering the interval since the preceding sample. Missing on legacy records. */
  backgroundSincePrevious?: 'isolated'|'present'|'unknown';
  /** Optional on historical records. All are required for a Stage 7 ranking. */
  app?:'shledy'|'freehand'|'other'; card?:'app'|'shared'; unit?:'percent';
  settingsId?:string; planScopeId?:string; extraCredits?:'off'|'on'|'unknown'; updateState?:'settled'|'pending'|'unknown';
  confidence?:'confirmed'|'unknown';
}

function label(x: unknown): x is string {
  return typeof x === 'string' && x.length > 0 && x.length <= 128 &&
    !/[\u0000-\u001f\u007f]/u.test(x) && !/\bbearer\s|\bsk-[\w-]{12,}/iu.test(x);
}
function pct(x: unknown): x is number { return typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 100; }
const epoch = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

export function validateSnapshot(s: QuotaSnapshot): void {
  if (!s || !label(s.scopeId) || !label(s.windowId) || !epoch(s.capturedAtMs)
    || !['weekly','five_hour','other'].includes(s.period) || !['plan','app_cap','unknown'].includes(s.denominator)
    || !['used','remaining'].includes(s.direction) || !pct(s.percent)
    || !['exact','nearest','floor','ceil','unknown'].includes(s.rounding)
    || !(s.stepPercent === null || (pct(s.stepPercent) && s.stepPercent > 0))
    || !(s.appCapPercentOfPlan === null || (pct(s.appCapPercentOfPlan) && s.appCapPercentOfPlan > 0))
    || !(s.observedResetAtMs == null || epoch(s.observedResetAtMs))
    || !(s.backgroundSincePrevious === undefined || ['isolated','present','unknown'].includes(s.backgroundSincePrevious))
    || !(s.app===undefined || ['shledy','freehand','other'].includes(s.app)) || !(s.card===undefined || ['app','shared'].includes(s.card))
    || !(s.unit===undefined || s.unit==='percent') || !(s.settingsId===undefined || (typeof s.settingsId==='string' && /^[a-zA-Z0-9_.-]{1,80}$/u.test(s.settingsId) && !/^sk-/iu.test(s.settingsId)))
    || !(s.planScopeId===undefined || (typeof s.planScopeId==='string' && /^[a-zA-Z0-9_.-]{1,80}$/u.test(s.planScopeId) && !/^sk-/iu.test(s.planScopeId)))
    || !(s.extraCredits===undefined||['off','on','unknown'].includes(s.extraCredits)) || !(s.updateState===undefined||['settled','pending','unknown'].includes(s.updateState))
    || !(s.confidence===undefined||['confirmed','unknown'].includes(s.confidence))) {
    throw new TypeError('Invalid manually entered quota snapshot');
  }
}

/** Copy only the declared manual fields; arbitrary text/extra fields are not persisted. */
export function manualFields(s: QuotaSnapshot): QuotaSnapshot {
  validateSnapshot(s);
  return {scopeId:s.scopeId, period:s.period, windowId:s.windowId, denominator:s.denominator,
    appCapPercentOfPlan:s.appCapPercentOfPlan, direction:s.direction, percent:s.percent,
    rounding:s.rounding, stepPercent:s.stepPercent, capturedAtMs:s.capturedAtMs,
    observedResetAtMs:s.observedResetAtMs ?? null,
    ...(s.backgroundSincePrevious===undefined?{}:{backgroundSincePrevious:s.backgroundSincePrevious}),
    ...(s.app===undefined?{}:{app:s.app}),...(s.card===undefined?{}:{card:s.card}),...(s.unit===undefined?{}:{unit:s.unit}),
    ...(s.settingsId===undefined?{}:{settingsId:s.settingsId}),...(s.planScopeId===undefined?{}:{planScopeId:s.planScopeId}),...(s.extraCredits===undefined?{}:{extraCredits:s.extraCredits}),
    ...(s.updateState===undefined?{}:{updateState:s.updateState}),...(s.confidence===undefined?{}:{confidence:s.confidence})};
}
const tidy = (n:number):number => Number(n.toFixed(12));
const used = (s:QuotaSnapshot):number => s.direction === 'used' ? s.percent : 100-s.percent;
function bounds(s:QuotaSnapshot):[number,number]|null {
  if (s.rounding === 'exact') {const v=used(s);return [v,v];}
  if (s.rounding === 'unknown' || s.stepPercent === null) return null;
  const step=s.stepPercent;
  let low = Math.max(0, s.percent - (s.rounding === 'ceil' ? step : s.rounding === 'nearest' ? step/2 : 0));
  let high = Math.min(100, s.percent + (s.rounding === 'floor' ? step : s.rounding === 'nearest' ? step/2 : 0));
  if (s.direction==='remaining') [low,high]=[100-high,100-low];
  return [low,high];
}
export interface QuotaComparison {
  comparable:boolean; reason:string;
  visibleDeltaPp:number|null; planDeltaPp:number|null; planBoundsPp:[number,number]|null;
  /** A before/after card cannot assign charges to any single request. */
  perRequestAttribution:false;
}
export function compareSnapshots(a:QuotaSnapshot,b:QuotaSnapshot):QuotaComparison {
  validateSnapshot(a); validateSnapshot(b);
  const no=(reason:string):QuotaComparison=>({comparable:false,reason,visibleDeltaPp:null,planDeltaPp:null,planBoundsPp:null,perRequestAttribution:false});
  if (a.scopeId!==b.scopeId || a.period!==b.period || a.windowId!==b.windowId) return no('different scope, period or window');
  if (b.capturedAtMs<=a.capturedAtMs) return no('missing observation order');
  if ((a.observedResetAtMs!=null && b.capturedAtMs>=a.observedResetAtMs) ||
      (b.observedResetAtMs!=null && b.capturedAtMs>=b.observedResetAtMs) ||
      (a.observedResetAtMs!=null && b.observedResetAtMs!=null && a.observedResetAtMs!==b.observedResetAtMs)) return no('reset boundary or changed reset');
  // A rolling window can credit old work back during a trial; even an upward net
  // delta is not the cost of that trial. Keep samples, never convert to trial spend.
  if (a.period==='five_hour') return no('rolling window: sample cannot isolate new consumption');
  if (a.denominator==='unknown'||a.denominator!==b.denominator||a.appCapPercentOfPlan!==b.appCapPercentOfPlan) return no('unknown or changed denominator');
  if (a.denominator==='app_cap' && a.appCapPercentOfPlan===null) return no('app limit share was not recorded');
  const delta=used(b)-used(a);
  if (delta<0) return no('visible consumption decreased: reset, rollover or correction');
  const scale=a.denominator==='app_cap' ? a.appCapPercentOfPlan! /100 : 1;
  const ab=bounds(a),bb=bounds(b);
  return {comparable:true,reason:'same visible window; other activity is not isolated automatically',
    visibleDeltaPp:tidy(delta),planDeltaPp:tidy(delta*scale),
    planBoundsPp:ab&&bb ? [tidy(Math.max(0,bb[0]-ab[1])*scale),tidy(Math.max(0,bb[1]-ab[0])*scale)] : null,perRequestAttribution:false};
}

/** Strict eligibility for using manually observed UI changes in a pilot/comparison.
 * compareSnapshots above remains a descriptive reader for old raw observation logs. */
export function comparePilotSnapshots(a:QuotaSnapshot,b:QuotaSnapshot,background:'isolated'|'present'|'unknown' = b.backgroundSincePrevious??'unknown'):QuotaComparison {
 const v=compareSnapshots(a,b); if(!v.comparable)return v;
 const no=(reason:string):QuotaComparison=>({comparable:false,reason,visibleDeltaPp:null,planDeltaPp:null,planBoundsPp:null,perRequestAttribution:false});
 if(background!=='isolated'||(b.backgroundSincePrevious!==undefined&&b.backgroundSincePrevious!=='isolated'))return no('background activity unknown or not isolated');
 if(a.rounding==='unknown'||a.rounding!==b.rounding||a.stepPercent!==b.stepPercent||!v.planBoundsPp)return no('unknown or inconsistent rounding');
 return {...v,reason:'same visible window and rounding; observer attests isolated interval; no per-request attribution'};
}

export interface TaskMeasurement { status:'passed'|'failed'|'unverified'|'cancelled'; physicalAttempts:number; }
export function aggregateTasks(tasks:readonly TaskMeasurement[]) {
  let attempts=0,successes=0,failed=0;
  for (const task of tasks) {
    if (!Number.isSafeInteger(task.physicalAttempts)||task.physicalAttempts<0||!['passed','failed','unverified','cancelled'].includes(task.status))
      throw new TypeError('Invalid task measurement');
    attempts+=task.physicalAttempts;if (!Number.isSafeInteger(attempts)) throw new RangeError('Attempt total exceeds integer precision');
    if (task.status==='passed') successes++; else if(task.status==='failed') failed++;
  }
  return {tasks:tasks.length,physicalAttempts:attempts,verifiedSuccesses:successes,verifiedFailures:failed,
    attemptsPerVerifiedSuccess:successes===0?null:attempts/successes};
}

export type Stage7QuotaDelta={status:'unknown'|'inconclusive'|'measured';reason:string;deltaPp:number|null;bounds:[number,number]|null;unit:'plan-percentage-points';perRequestAttribution:false};
/** Guarded interpretation for Stage 7; old descriptive/Stage 5 reports remain available independently. */
export function stage7QuotaDelta(before:QuotaSnapshot|null,after:QuotaSnapshot|null):Stage7QuotaDelta{
 const no=(reason:string):Stage7QuotaDelta=>({status:'unknown',reason,deltaPp:null,bounds:null,unit:'plan-percentage-points',perRequestAttribution:false});
 if(!before||!after)return no('missing-before-or-after');
 try{validateSnapshot(before);validateSnapshot(after);}catch{return no('invalid-snapshot');}
 if(!before.app||before.app!==after.app||!before.card||before.card!==after.card||before.unit!=='percent'||after.unit!=='percent'||before.direction!==after.direction)return no('incomparable-card');
 if(!before.settingsId||before.settingsId!==after.settingsId||before.planScopeId!==after.planScopeId||before.extraCredits!=='off'||after.extraCredits!=='off')return no('settings-or-additional-credits-unknown');
 if(before.confidence!=='confirmed'||after.confidence!=='confirmed'||before.updateState!=='settled'||after.updateState!=='settled')return no('unconfirmed-or-delayed-display');
 if(before.period!=='weekly'||before.observedResetAtMs==null||after.observedResetAtMs==null)return no('unverified-window');
 const v=comparePilotSnapshots(before,after);if(!v.comparable||v.planDeltaPp===null||!v.planBoundsPp)return no('incomparable-or-not-isolated');
 const unresolved=v.planBoundsPp[0]===0&&v.planBoundsPp[1]>0;
 return {status:unresolved?'inconclusive':'measured',reason:unresolved?'precision-includes-zero':'isolated-block',deltaPp:v.planDeltaPp,bounds:v.planBoundsPp,unit:'plan-percentage-points',perRequestAttribution:false};
}
type ComparisonArm={before:QuotaSnapshot|null;after:QuotaSnapshot|null;tasks:number;solved:number};
/** A single pre-paired, frozen task block per side. settingsId represents the owner's
 * frozen comparison manifest (same tasks/model/options/budgets); no ranking on differing quality. */
export function rankStage7Quota(a:ComparisonArm,b:ComparisonArm){
 const no=(reason:string)=>({status:'unknown' as const,reason,winner:null as string|null});
 if(!Number.isSafeInteger(a.tasks)||a.tasks<=0||a.tasks!==b.tasks||![a.solved,b.solved].every(n=>Number.isSafeInteger(n)&&n>0&&n<=a.tasks)||a.solved!==b.solved)return no('incomparable-quality');
 const x=stage7QuotaDelta(a.before,a.after),y=stage7QuotaDelta(b.before,b.after);
 if(!x.bounds||!y.bounds||!a.before||!a.after||!b.before||!b.after||a.before.app===b.before.app||a.before.settingsId!==b.before.settingsId||a.before.period!==b.before.period
 ||a.before.windowId!==b.before.windowId||a.before.observedResetAtMs!==b.before.observedResetAtMs||a.before.denominator!==b.before.denominator||a.before.appCapPercentOfPlan!==b.before.appCapPercentOfPlan||a.before.card!==b.before.card)return no('incomparable-blocks');
 if(a.before.card==='app'&&(!a.before.planScopeId||a.before.planScopeId!==b.before.planScopeId))return no('no-common-confirmed-plan');
 if(a.before.card==='shared'&&a.before.scopeId!==b.before.scopeId)return no('different-shared-counter');
 if(a.before.capturedAtMs<b.after.capturedAtMs&&b.before.capturedAtMs<a.after.capturedAtMs)return no('overlapping-intervals');
 const ax=x.bounds.map(n=>n/a.solved),by=y.bounds.map(n=>n/b.solved);
 const winner=ax[1]!<by[0]!?a.before.app:by[1]!<ax[0]!?b.before.app:null;
 return {status:winner?'measured' as const:'inconclusive' as const,reason:winner?'disjoint-per-success-intervals':'overlapping-rounding-intervals',winner:winner??null};
}