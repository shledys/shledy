/** Stage 12 report vocabulary. Only fixed categories and ordinals escape local observation.
 * "Input match" means whole ordered JSON items, not a model-token match. */
import {ROLE_KINDS,type RoleKind} from './cache-boundaries.js';

export const parameterNames=['model','reasoning','instructions','tools','parallel_tool_calls','prompt_cache_key','session_id','prompt_cache_options','prompt_cache_options_mode','prompt_cache_breakpoint','prompt_cache_retention','include','store','stream'] as const;
export type ParameterName=typeof parameterNames[number];
const statuses=['unknown','absent','present','same','changed','added','removed'] as const;
type ParameterState=typeof statuses[number];
const inputCauses=['no-predecessor','identical','append','removed','reordered','role-changed','item-id','call-id','arguments','result-content','developer-content','user-content','assistant-content','opaque-reasoning','multiple-fields','item-structure'] as const;
const envelopeCauses=['no-predecessor','unchanged','model-settings','tool-order','tool-order-and-definition','tool-definition','current-instructions-tail','top-instructions','routing','other-settings'] as const;
type Bucket='id'|'call_id'|'arguments'|'output'|'content'|'opaque'|'other';
export type InputMark=Partial<Record<Bucket,string>>;
export type Stage12Marks={params:Partial<Record<ParameterName,string>>;headerKnown:boolean;toolOrder:string[];toolAtoms:string[];items:InputMark[]};
export function newMarks(headerKnown:boolean):Stage12Marks{return {params:{},headerKnown,toolOrder:[],toolAtoms:[],items:[]};}
export function isParameter(x:string):x is ParameterName{return (parameterNames as readonly string[]).includes(x);}
export function bucket(x:string):Bucket{
 if(x==='id'||x==='call_id'||x==='arguments'||x==='output'||x==='content')return x;
 return x==='encrypted_content'||x==='summary'?'opaque':'other';
}
export type Stage12Localization={v:1;toolDeclarations:number;previousToolDeclarations:number|null;commonToolDeclarations:number|null;firstChangedToolOrdinal:number|null;lastSameOrdinal:number|null;lastSameRole:RoleKind|null;firstDifferentOrdinal:number|null;
 oldRole:RoleKind|null;newRole:RoleKind|null;inputCause:typeof inputCauses[number];envelopeCause:typeof envelopeCauses[number];parameterStates:Record<ParameterName,ParameterState>};
type View={marks?:Stage12Marks;input:{tag:string}[];topology:{roles:RoleKind[];guideModel:boolean}};
const same=(a:string[],b:string[])=>a.length===b.length&&a.every((v,i)=>v===b[i]);
export function localizeWire(now:View,prior:View|undefined,k:number|null,prefixSettingsStable:boolean|null):Stage12Localization|undefined{
 const m=now.marks;if(!m)return;
 const old=prior?.marks,known=!!old&&k!==null;
 const states={} as Record<ParameterName,ParameterState>;
 for(const p of parameterNames){
   const a=old?.params[p],b=m.params[p];
   states[p]=p==='session_id'&&(!m.headerKnown||known&&!old?.headerKnown)?'unknown':
    !known?(b===undefined?'absent':'present'):a===undefined?(b===undefined?'absent':'added'):b===undefined?'removed':a===b?'same':'changed';
 }
 let envelope:Stage12Localization['envelopeCause']='no-predecessor';
 if(known&&old){
  if((['model','reasoning','parallel_tool_calls'] as const).some(p=>['changed','added','removed'].includes(states[p])))envelope='model-settings';
  else if(['added','removed','changed'].includes(states.tools)){
   const reordered=!same(m.toolOrder,old.toolOrder)&&same([...m.toolOrder].sort(),[...old.toolOrder].sort());
   envelope=reordered?(same([...m.toolAtoms].sort(),[...old.toolAtoms].sort())?'tool-order':'tool-order-and-definition'):'tool-definition';
  }
  else if(['changed','added','removed'].includes(states.instructions))envelope=now.topology.guideModel&&prior?.topology.guideModel?'current-instructions-tail':'top-instructions';
  else if(['prompt_cache_key','session_id','prompt_cache_options','prompt_cache_retention'].some(p=>['changed','added','removed'].includes(states[p as ParameterName])))envelope='routing';
  else if(prefixSettingsStable===false)envelope='other-settings';
  else envelope='unchanged';
 }
 const a=known?prior!.topology.roles[k!]??null:null,b=known?now.topology.roles[k!]??null:null;
 let cause:Stage12Localization['inputCause']='no-predecessor';
 if(known&&old&&prior&&k!==null){
  if(a===null&&b===null)cause='identical';
  else if(a===null)cause='append';
  else if(b===null)cause='removed';
  else if(prior.input.length===now.input.length&&now.input[k]&&prior.input.slice(k+1).some(x=>x.tag===now.input[k]!.tag)&&same(prior.input.slice(k).map(x=>x.tag).sort(),now.input.slice(k).map(x=>x.tag).sort()))cause='reordered';
  else if(a!==b)cause='role-changed';
  else{
   const oldItem=old.items[k]!,item=m.items[k]!;
   const different=(['id','call_id','arguments','output','content','opaque','other'] as const).filter(f=>oldItem[f]!==item[f]);
   const f=different[0];
   cause=different.length>1?'multiple-fields':f==='id'?'item-id':f==='call_id'?'call-id':f==='arguments'?'arguments':f==='output'?'result-content':
    f==='opaque'?'opaque-reasoning':f==='content'&&b==='developer'?'developer-content':f==='content'&&b==='user'?'user-content':f==='content'&&b==='assistant'?'assistant-content':'item-structure';
  }
 }
 const toolDeclarations=m.toolAtoms.length,previousToolDeclarations=known?old!.toolAtoms.length:null;
 let commonToolDeclarations:number|null=null;if(known&&old){let i=0;while(i<Math.min(toolDeclarations,old.toolAtoms.length)&&m.toolAtoms[i]===old.toolAtoms[i])i++;commonToolDeclarations=i;}
 const firstChangedToolOrdinal=commonToolDeclarations!==null&&(commonToolDeclarations<toolDeclarations||commonToolDeclarations<previousToolDeclarations!)?commonToolDeclarations+1:null;
 return {v:1,toolDeclarations,previousToolDeclarations,commonToolDeclarations,firstChangedToolOrdinal,lastSameOrdinal:known&&k?k:null,lastSameRole:known&&k?now.topology.roles[k-1]??null:null,
  firstDifferentOrdinal:known&&(a!==null||b!==null)?k!+1:null,oldRole:a,newRole:b,inputCause:cause,envelopeCause:envelope,parameterStates:states};
}
const dict=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const role=(x:unknown):x is RoleKind|null=>x===null||ROLE_KINDS.some(r=>x===r);
const allowed=<T extends readonly string[]>(xs:T,v:unknown):v is T[number]=>xs.some(x=>x===v);
export function readLocalization(v:unknown,k:number|null,current:number,previous:number|null):Stage12Localization|undefined{
 if(!dict(v)||v.v!==1||!dict(v.parameterStates)||!allowed(inputCauses,v.inputCause)||!allowed(envelopeCauses,v.envelopeCause)||
  !role(v.lastSameRole)||!role(v.oldRole)||!role(v.newRole))return;
 const unknown=v.inputCause==='no-predecessor';
 if(unknown!==(v.envelopeCause==='no-predecessor')||!unknown&&(k===null||previous===null))return;
 const cnt=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0&&x<=8192;
 const {toolDeclarations,previousToolDeclarations,commonToolDeclarations,firstChangedToolOrdinal}=v;
 if(!cnt(toolDeclarations)||previousToolDeclarations!==null&&!cnt(previousToolDeclarations)||commonToolDeclarations!==null&&!cnt(commonToolDeclarations)||firstChangedToolOrdinal!==null&&!cnt(firstChangedToolOrdinal))return;
 if(unknown?(previousToolDeclarations!==null||commonToolDeclarations!==null||firstChangedToolOrdinal!==null):
  previousToolDeclarations===null||commonToolDeclarations===null||commonToolDeclarations>Math.min(toolDeclarations,previousToolDeclarations)||firstChangedToolOrdinal!==(commonToolDeclarations<Math.max(toolDeclarations,previousToolDeclarations)?commonToolDeclarations+1:null))return;
 const last=!unknown&&k?k:null,first=!unknown&&k!==null&&(current>k||(previous??0)>k)?k+1:null;
 if(v.lastSameOrdinal!==last||(v.lastSameRole===null)!==(last===null)||v.firstDifferentOrdinal!==first||
  (v.oldRole!==null)!==(!unknown&&k!==null&&previous!==null&&previous>k)||(v.newRole!==null)!==(!unknown&&k!==null&&current>k)||
  !unknown&&((v.inputCause==='identical')!==(first===null)||(v.inputCause==='append')!==(first!==null&&v.oldRole===null)||(v.inputCause==='removed')!==(first!==null&&v.newRole===null)))return;
 const states={} as Record<ParameterName,ParameterState>;for(const p of parameterNames){const x=v.parameterStates[p];if(!allowed(statuses,x)||unknown&&x!=='unknown'&&x!=='absent'&&x!=='present')return;states[p]=x;}
 return {v:1,toolDeclarations,previousToolDeclarations,commonToolDeclarations,firstChangedToolOrdinal,lastSameOrdinal:last,lastSameRole:v.lastSameRole,firstDifferentOrdinal:first,oldRole:v.oldRole,newRole:v.newRole,inputCause:v.inputCause,envelopeCause:v.envelopeCause,parameterStates:states};
}
