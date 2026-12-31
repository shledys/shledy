/** Shared contracts, owned by coordinator. Wire objects deliberately retain opaque data. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };
export type WireItem = JsonObject & {type: string};
export type ToolDefinition = {name: string; description: string; parameters: JsonObject};
export type Scope = {sessionId: string; branchId: string; windowId: string; turnId: string};
export type Evidence = {path: string; revision: string; startLine: number; endLine: number; complete?: boolean};
export type Workspace = {id: string; sourceRoot: string; root: string; stateDir: string; ownerTestEntries?:string[]};
export type ToolCall = {boundStarts?:(number|null)[]; callId: string; name: string; args: JsonObject; operationId?: string; namespace?: string};
export type ToolResult = {callId: string; operationId?: string; status:'applied'|'rejected'|'unknown'|'ok'|'error'; output: string; complete: boolean; exitCode?: number | null; evidence?: Evidence[]; revisions?: Record<string,string>; diff?: string; data?: JsonObject};
export type EditOperation = {boundStart?:number; path: string; revision: string|null; oldText: string|null; newText: string};
export type EditPlan = {planId:string; operations:EditOperation[]; diff:string};
export type RawUsage = JsonObject;
export type CachePolicy = 'baseline' | 'stable' | 'adaptive' | 'efficient' | 'focused' | 'directed' | 'targeted' | 'resolved';
/** Diagnostic only: local comparable UTF-8 bytes, not model tokens. Never sent on wire. */
export type CacheRoutingObservation = {keyPresent:boolean;headerPresent:boolean;keyStable:boolean|null;headerStable:boolean|null;mode:'none'|'key'|'header'|'both'};
export type CacheObservationV1 = {v:1;wire?:import("../provider/wire-shape.js").WireShapeV1;attemptId:string;sessionId:string;turnId:string;windowId:string;policy:CachePolicy;sequence:number;first:boolean;reason:string;commonPrefixBytes:number|null;newBytes:number|null;unit:'utf8-bytes';parts?:Record<string,{commonPrefixBytes:number|null;newBytes:number|null}>;usage:RawUsage|null};
export type ModelInfo = {slug:string; displayName:string; contextWindow?:number; maxInputTokens?:number; maxOutputTokens?:number; efforts?:string[]};
export type Stage15Routing = "off"|"key"|"header"|"both";
export type PreparedRequest = {stage20?:boolean;stage16?:boolean;stage15?:boolean;stage15History?:boolean;stage15Routing?:Stage15Routing;stage15RoutingId?:string;stage14?:boolean;instructionPlacement?:'developer'|'instructions';cachePolicy?:CachePolicy;dispatchDiagnostic?:"resume"|"retry"|"resume-retry";cacheHistory?:{priorIntents:number;previousInputCount:number|null;transition:'new-session'|'append'|'unchanged'|'checkpoint';checkpointReason?:'capacity'|'economy'};scope:Scope; model:string; effort:string; input:WireItem[]; tools:ToolDefinition[]; estimatedInputTokens:number; estimateKind:'upper-estimate'; includedOptional?:WireItem[]; prefixDigest?:string; protocolEventId?:string};
export type ModelResult =
  | {status:'completed';responseId:string;output:WireItem[];usage:RawUsage|null;usageInvalid?:boolean;observedModel?:string;observedEffort?:string}
  | {status:'failed'|'incomplete'|'interrupted';responseId?:string;code:string;message?:string;httpStatus?:number;usage:RawUsage|null;usageInvalid?:boolean;observedModel?:string;observedEffort?:string};
export type Attempt = {sessionId:string;turnId:string;attemptId:string;eventId?:string;retry?:boolean};
export type BudgetConfig = {maxRequests:number;maxConcurrent:number;deadlineMs:number};
export type Permit = {allowed:true;attemptId:string;sequence?:number}|{allowed:false;reason:string;usageUrl?:string};
export type AttemptResult = {outcome:'completed'|'failed'|'incomplete'|'unknown';responseId?:string;code?:string;usage:RawUsage|null;usageInvalid?:boolean;eventId?:string};
export interface BudgetPort {
 extendDeadline?(sessionId:string,newDeadlineMs:number):void;
 close?():void|Promise<void>;
 configure(sessionId:string, config:BudgetConfig, scopeId?:string):void;
 recoverInterrupted?(sessionId:string):number;
 acknowledgeUsageChecked?(sessionId:string):boolean;
 reserve(attempt:Attempt):Permit;
 settle(attemptId:string,result:AttemptResult):void;
 recordCacheObservation?(observation:CacheObservationV1):void;
 recordTurnFact?(sessionId:string,turnId:string,phase:'queued'|'observation'|'rejected'|'replay',fact:JsonObject):void;
 report(sessionId:string):JsonObject;
 countEvent(sessionId:string, kind:'oauth'|'catalog'|'tool'|'turn', eventId:string):void;
}
export interface ProviderPort {
 stage15RoutingAllowed?(mode:Stage15Routing):boolean;
 dispose?():Promise<void>;
 login(options?:{memoryOnly?:boolean; onVisit?:(url:string)=>void; signal?:AbortSignal}):Promise<void>;
 logout():Promise<void>;
 listModels(sessionId?:string):Promise<ModelInfo[]>;
 stream(request:PreparedRequest,signal?:AbortSignal,onEvent?:(event:WireItem)=>void):Promise<ModelResult>;
}
export type ProtocolKind='session.start'|'user.message'|'model.completed'|'model.failed'|'tool.result'|'checkpoint'|'task.status'|'request.sent';
export type ProtocolEvent = Scope & {kind:ProtocolKind;payload:JsonObject};
export type StoredEvent = ProtocolEvent & {v:1;seq:number};
export type BuildState = {stage20?:boolean;stage20ForceCompact?:boolean;stage16?:boolean;stage15?:boolean;stage15History?:boolean;stage14?:boolean;stage14History?:boolean;stage14Progress?:boolean;stage14Task?:string;stage14Guidance?:(preview:{scope:Scope;input:readonly WireItem[]})=>WireItem|undefined;cachePolicy?:CachePolicy;scope:Scope;model:string;effort:string;instructions:string;tools:ToolDefinition[];contextWindow:number;reserveOutputTokens:number;optional?:WireItem[];remainingRequests?:number};
export type ContextPolicy = {compactLogs:boolean;dedupVisibleReads:boolean;adaptive?:boolean};
export type PrepareResultMeta = {stage20Tools?:boolean;stage16Tools?:boolean;stage15Tools?:boolean;stage14?:boolean;stage14Tools?:boolean;cachePolicy?:CachePolicy;scope:Scope;toolName:string;projectId?:string;visible?:Evidence[];forceFull?:boolean;policy?:Partial<ContextPolicy>};
export interface ProtocolPort {
 resetReadVisibility?(sessionId:string):void;
 dispose?():Promise<void>;
 append(event:ProtocolEvent):Promise<StoredEvent>;
 replay(sessionId:string):Promise<StoredEvent[]>;
 buildRequest(state:BuildState):Promise<PreparedRequest>;
 prepareToolResult(sessionId:string, result:ToolResult,meta?:PrepareResultMeta):Promise<ToolResult>;
 readArtifact(request:{sessionId:string;artifactId:string;offset?:number;limit?:number}):Promise<{text:string;nextOffset:number|null;truncated:boolean}>;
}
export type MemoryScope = {repoId:string;worktreeId:string;sessionId:string;branchId:string;windowId:string};
export type MemoryCard = {id:string;text:string;evidence:Evidence[];status:'verified'};
export interface MemoryPort {
 close?():void|Promise<void>;
 isVisible?(scope:MemoryScope,evidence:Evidence):Promise<boolean>;
 visibleRanges?(scope:MemoryScope,evidence:Evidence):Promise<Evidence[]>;
 sync(workspace:Workspace):Promise<JsonObject>;
 recall(query:string,budget:number,scope?:MemoryScope):Promise<MemoryCard[]>;
 markExposed(scope:MemoryScope,eventId:string,evidence:Evidence[]):Promise<void>;
 invalidate(workspace:Workspace,path?:string):Promise<void>;
 checkpoint(scope:MemoryScope):Promise<void>;
}
export type Capability = {available:boolean;reason?:string};
export type CommandId='node'|'node-test'|'json-check'|'python3';
export type CommandCapability={id:CommandId;argvPrefix:string[];available:boolean;evidence:'isolated'|'failed'|'not_run';constraints:string[];reason?:string};
export type VerificationLevel='unverified'|'project_tests_passed'|'independently_verified';
export type VerificationMode='none'|'project'|'strict';
export type ProjectVerificationCapability=Capability & {mode?:VerificationMode;testFiles?:number;selection?:'automatic'|'owner'|'strict';ambiguous?:string[]};
export type ChangeState='changed'|'unchanged'|'unknown';
export type NativeCheck = {id:string;status:'passed'|'failed'|'not_run';detail?:string};
/** Optional fields preserve third-party ports. Native registry always supplies diagnostic fields. */
export type RunnerCapabilities = {exec:Capability;verify:Capability;backend:string;platform?:string;arch?:string;protocolVersion?:number;versions?:Record<string,string>;checks?:NativeCheck[];mode?:'native'|'explicit-offline-fixture';nativeVerify?:Capability;commands?:CommandCapability[]};
/** Only the caller's immutable, policy-filtered private seed crosses the boundary; never the source or credential directory. */
export type NativeChange={path:string;base:string|null;bytes:string|null};
export type NativeExecRequest={seed:string;argv:string[];timeoutMs:number;signal?:AbortSignal};
export type NativeVerifyRequest={seed:string;tests:string[];timeoutMs:number;signal?:AbortSignal};
export type WindowsObservation={source:'controller'|'broker';startup:'not_started'|'parent_only'|'tree_confirmed'|'unknown';diagnostic:'observed'|'marker_not_received'|'unknown';termination:'not_started'|'job_empty'|'process_not_terminated'|'unknown';copyMs:number|null;snapshotMs:number|null;processStartMs:number|null;executionMs:number|null;cleanupMs:number|null;broker:{version:1;runtimeCopyReadyMs:number|null;resumeMs:number|null;treeMs:number|null;diagnosticMs:number|null;stopRequestedMs:number|null;reapRequestedMs:number|null;jobEmptyMs:number|null;releasedMs:number|null;jobNotEmptyAtLimit:boolean}|null};
export type NativeResult={windowsObservations?:WindowsObservation[];kind:'completed'|'refused'|'timeout'|'cancelled'|'limit'|'protocol_error'|'unknown';exitCode:number|null;output:string;complete:boolean;code?:string;changes:NativeChange[];testsRun?:number;testFiles?:number;passed?:number;failed?:number;skipped?:number;harnessFailed?:boolean};
export interface NativeRunner {probe(purpose?:'catalog'|'verify'):Promise<RunnerCapabilities>;exec(req:NativeExecRequest):Promise<NativeResult>;verify(req:NativeVerifyRequest):Promise<NativeResult>;dispose():Promise<void>}

export interface ToolsPort {
 capabilities?():Promise<RunnerCapabilities>;
 /** Optional on externally injected test ports; production performs this purely local project check before any run/resume egress. */
 preflightVerification?(workspace:Workspace,signal?:AbortSignal):Promise<ProjectVerificationCapability>;
 /** The digest covers the complete policy-filtered private snapshot; no model input. */
 verificationSnapshot?(workspace:Workspace,signal?:AbortSignal):Promise<string>;
 close?():void|Promise<void>;
 createWorkspace(sourceRoot:string,stateDir:string,ownerTestEntries?:readonly string[]):Promise<Workspace>;
 openWorkspace(workspace:Workspace):Promise<Workspace>;
 execute(call:ToolCall,workspace:Workspace,signal?:AbortSignal,policy?:CachePolicy,stage14Tools?:boolean,stage15Tools?:boolean,stage16Tools?:boolean,stage20Tools?:boolean):Promise<ToolResult>;
 planEdit(ops:EditOperation[],workspace:Workspace):Promise<EditPlan>;
 applyEdit(plan:EditPlan,workspace:Workspace,operationId:string):Promise<ToolResult>;
 diff(workspace:Workspace):Promise<string>;
 definitions(profile:'lean'|'edit',caps?:RunnerCapabilities,policy?:CachePolicy,stage14Tools?:boolean,stage15Tools?:boolean,stage16Tools?:boolean,stage20Tools?:boolean):ToolDefinition[];
}
export type RunOptions = {compactEdits?:boolean;stage20?:boolean;stage16?:boolean;stage16ExternalPatch?:boolean;stage16OwnerWriteScope?:string[];stage16Tools?:boolean;stage15?:boolean;stage15History?:boolean;stage15Tools?:boolean;stage15Progress?:boolean;stage15Completion?:boolean;stage15LocalDiff?:boolean;stage15Routing?:Stage15Routing;stage14?:boolean;stage14History?:boolean;stage14Progress?:boolean;stage14Output?:boolean;stage14Completion?:boolean;instructionPlacement?:'developer'|'instructions';cachePolicy?:CachePolicy;sourceRoot:string;profile:'lean'|'edit';model:string;effort:string;maxRequests:number;deadlineMs:number;contextWindow?:number;reserveOutputTokens?:number;sessionId?:string;allowUnverifiedPatch?:boolean;requireNativeExec?:boolean;contextPolicy?:Partial<ContextPolicy>;memoryEnabled?:boolean;ownerTestEntries?:string[]};
export type RunOutcome = {progress?:JsonObject;sessionId:string;status:'completed'|'paused'|'cancelled'|'failed'|'unverified_patch';modelStatus:string;verificationStatus:'passed'|'failed'|'unverified';verificationLevel:VerificationLevel;verificationBasis?:string;testSelection?:'owner'|'automatic'|'strict';changeState:ChangeState;stopReason:string|null;diff:string;message:string};
export type RuntimeDeps = {stateDir:string;stage16OwnerWriteScope?:readonly string[];provider:ProviderPort;budget:BudgetPort;protocol:ProtocolPort;tools:ToolsPort;memory:MemoryPort};
export type RunActivation = {beforeProvider?:(signal:AbortSignal)=>Promise<void>};
export type ResumeOptions = RunActivation & {extendDeadlineMs?:number};
export interface RuntimePort {dispose?():Promise<void>;capabilities?():Promise<RunnerCapabilities>;run(task:string,options:RunOptions,activation?:RunActivation):Promise<RunOutcome>;resume(sessionId:string,options?:ResumeOptions):Promise<RunOutcome>;cancel(sessionId:string):void;status(sessionId:string):Promise<JsonObject>;diff(sessionId:string):Promise<string>}
