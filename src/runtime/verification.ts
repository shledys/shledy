// Runtime-owned binding. Model words, argv stdout, tool names and old journal flags
// are not attestations. Only the workspace verifier can supply the native snapshot.
import type {JsonObject,ProjectVerificationCapability,RunOutcome,StoredEvent,ToolDefinition} from '../contracts/index.js';
import {hash,issuedCalls,object,safeCode} from './projection.js';
export type ProjectMode=NonNullable<ProjectVerificationCapability['mode']>;
export type Proof={legacy:RunOutcome['verificationStatus'];level:RunOutcome['verificationLevel'];basis:string;fixture:boolean};
export const unproved=(basis='NO_CURRENT_VERIFICATION'):Proof=>({legacy:'unverified',level:'unverified',basis,fixture:false});
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
export const isDigest=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
export type Snapshot={patch:string;tree:string|null;unavailable?:boolean};
export function binding(before:Snapshot,after:Snapshot,mode:ProjectMode|undefined,fixture:boolean):JsonObject{
 return {v:4,mode:mode??null,fixture,patch:after.patch,tree:after.tree,unchanged:!before.unavailable&&!after.unavailable&&before.patch===after.patch&&before.tree===after.tree};
}
/** A recorded signal has no meaning unless its caller still supplies the exact tree and diff. */
export function receiptEvidence(r:JsonObject,current:Snapshot):Proof{
 let p=unproved();const b=r.verificationBinding,d=r.data;
  if(!object(b)||b.v!==4){p=unproved('LEGACY_OR_UNBOUND_VERIFICATION');return p;}
  if(current.unavailable||b.unchanged!==true||b.patch!==current.patch||(b.tree!==null&&b.tree!==current.tree)){p=unproved('STALE_VERIFICATION');return p;}
  if(!object(d)||typeof d.verifierId!=='string'||!d.verifierId)return r.status==='error'||r.status==='rejected'?unproved(safeCode(object(d)?d.code:undefined,'VERIFICATION_INCOMPLETE')):p;
  if(d.source==='explicit-offline-fixture'&&b.fixture===true){
    if(r.status==='ok'&&r.exitCode===0)p={legacy:'passed',level:'unverified',basis:'EXPLICIT_OFFLINE_FIXTURE',fixture:true};
    else if(r.status==='error'&&typeof r.exitCode==='number'&&r.exitCode!==0)p={legacy:'failed',level:'unverified',basis:'FIXTURE_FAILED',fixture:true};
    return p;
  }
  if(b.fixture===true)return unproved('FIXTURE_IS_NOT_NATIVE');
  // Non-fixture jobs never fall back to just the diff. The verifier supplies its own
  // independently captured snapshot; it must match both runtime samples and today's one.
  if(!isDigest(b.tree)||!isDigest(d.snapshotHash)||d.snapshotHash!==b.tree||current.tree!==b.tree){p=unproved('SNAPSHOT_NOT_CONFIRMED');return p;}
  const strict=d.source==='native-host-oracle'&&d.verifierId==='native-host-oracle-v1',project=d.source==='native-project-tests'&&d.verifierId==='native-project-tests-v1';
  if((!strict&&!project)||b.mode==='none'||(b.mode==='strict'&&!strict)||(b.mode==='project'&&!project))return p;
  if(r.status==='error'&&typeof r.exitCode==='number'&&r.exitCode!==0&&d.code==='VERIFY_FAILED'){
    p={legacy:'failed',level:'unverified',basis:'VERIFY_FAILED',fixture:false};return p;
  }
  if(r.status!=='ok'||r.exitCode!==0){p=unproved(safeCode(d.code,'VERIFICATION_INCOMPLETE'));return p;}
  if(d.runnerOutcome!=='completed'||d.projectTestsPassed!==true||d.harnessFailed!==false||d.code!==undefined)return unproved('INCONSISTENT_VERIFICATION_RECEIPT');
  if(!(integer(d.testsRun)&&integer(d.testFiles)&&integer(d.passed)&&integer(d.failed)&&integer(d.skipped)&&d.passed>0&&d.failed===0&&d.testsRun===d.passed&&d.testFiles>0))return p;
  if(strict&&d.verificationLevel==='independently_verified'&&integer(d.oracleCases)&&d.oracleCases>0)p={legacy:'passed',level:'independently_verified',basis:'NATIVE_HOST_ORACLE',fixture:false};
  if(project&&d.verificationLevel==='project_tests_passed')p={legacy:'unverified',level:'project_tests_passed',basis:'ISOLATED_PROJECT_TESTS',fixture:false};
 return p;
}
/** Checkpoints cannot inspect today's tree: explicitly label every signal as historical. */
export function historicalReceipt(r:JsonObject):string{
 const b=r.verificationBinding;if(!object(b)||!isDigest(b.patch)||b.tree!==null&&!isDigest(b.tree))return 'unverified';
 const p=receiptEvidence(r,{patch:b.patch,tree:b.tree});return p.level!=='unverified'?'historical_'+p.level:p.legacy==='failed'?'historical_failed':p.fixture&&p.legacy==='passed'?'historical_offline_fixture':'unverified';
}
/** Interpret the latest applicable receipt only. Mutations invalidate previous success even if they undo one another. */
export function evidence(events:StoredEvent[],defs:ToolDefinition[],current:Snapshot):Proof{
 const calls=issuedCalls(events,defs);let p=unproved();
 for(const e of events){
  const r=e.payload;if(e.kind!=='tool.result'||typeof r.callId!=='string')continue;
  const tool=calls.get(r.callId)?.call.name;
  if((tool==='exec'||tool==='edit')&&r.status!=='rejected'){if(p.basis!=='NO_CURRENT_VERIFICATION')p=unproved('STALE_VERIFICATION');continue;}
  if(tool!=='verify')continue;
  p=receiptEvidence(r,current);
 }
 return p;
}
export function currentPatch(diff:string):string{return hash(diff);}

/** Keep verified receipts, task sufficiency and permission to hand off a patch
 * on separate axes. A progress signal is advisory; even a clean scan or passed
 * project tests cannot prove that the entire owner's task has been satisfied. */
export function qualityDisposition(a:import('./quality.js').ResolvedQuality,p:Proof,patchAllowed:boolean){
 const checks=p.legacy==='failed'?'failed':p.fixture?'fixture':p.level==='independently_verified'?'independent':p.level==='project_tests_passed'?'project':'unverified';
 const review=a.risk?'risk-open':a.inspection==='observed'?'no-local-signal':'not-fully-inspected';
 return {checks,review,unverifiedHandoff:patchAllowed===true,fullTaskProven:false as const};
}
