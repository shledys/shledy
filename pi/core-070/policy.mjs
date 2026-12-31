import {auditPatch,obligations} from './quality.mjs';
import {guideTurn,resolveMode} from './repeat.mjs';
import {localReview} from '../cycle-060/local.mjs';
import {eventContract} from '../cycle-060/efficient.mjs';
import {analyzeContractBreaks} from '../contract-guard.mjs';
import {classifyPatchFindings,narrowUnifiedDiff} from '../review-policy.mjs';
import {workspaceDiff} from '../../dist/src/workspace/files.js';
import {assessStage16Quality,stage16QualityNote} from '../../dist/src/runtime/stage16-quality.js';

import {requiredFiles} from '../core-072/requirements.mjs';
export function createPolicy({task,requested,saved,requirements,writablePaths}) {
  const mode=resolveMode(requested,saved);
  const clauses=task.split(/[\n;]+/).map(s=>s.trim()).filter(Boolean);
  const rules=obligations(saved?.rules070??requirements);
  const active=mode==='adaptive';
  const required=active&&!saved?requiredFiles(task,writablePaths):[];
  for(const path of required){
    if(rules.length<64&&!rules.some(r=>r.kind==='changed'&&r.path===path)){
      rules.push(...obligations([{kind:'changed',path}]));
    }
  }
  if(rules.length&&!active) throw Error('REQUIREMENTS_NEED_ADAPTIVE');
  let anchor=saved?.anchor070, phase='inspect', audit, focus=saved?.focus070??false;
  // Only unambiguous, standalone file directives are executable obligations.
  // Other natural-language criteria retain a separate evidence status.
  const checklist=clauses.map((clause,i)=>{
    const direct=/^(?:[-*] |\d+[.)] )?(?:change|edit|update|изменить|измени|обнови) (?:file |файл )?`?([\w./-]+\.\w+)`?$/iu.exec(clause)?.[1];
    const refs=clause.match(/[\w./-]+\.(?:[cm]?[jt]sx?|py|rs|gd|go|json)\b/giu)??[];
    if(active && direct && !saved && rules.length<64 && !rules.some(r=>r.path===direct&&r.kind==='changed')){
      try { rules.push(...obligations([{kind:'changed',path:direct}])); } catch { /* untrusted prose */ }
    }
    return {id:i+1,refs:direct?[direct]:refs,status:'unverified'};
  });
  const transitions=[];
  function move(next,turn) {
    if(phase!==next) transitions.push({turn,from:phase,to:next});
    phase=next;
  }
  return {
    mode,active,required,
    requireStubs(paths){
      if(!active||saved)return;
      for(const path of paths){
        if(rules.length>=64||rules.some(r=>r.kind==='changed'&&r.path===path))continue;
        rules.push(...obligations([{kind:'changed',path}]));
        required.push(path);
      }
    },
    save:()=>mode==='off'?{}:{mode070:mode,anchor070:anchor,...(active?{rules070:rules,focus070:focus}:{})},
    report:()=>({mode,advised:Boolean(anchor),...(active?{phase,transitions,checklist:checklist.map(({id,status})=>({id,status})),audit}:{})}),
    get blocked(){return Boolean(audit?.blocked);},
    guide(ctx) {
      if(mode!=='guide'&&!active)return;
      if(active) {
        const {ordinal,allow,calls,input}=ctx;
        if(ordinal===1 && !saved && (clauses.length>1||rules.length)) {
          ctx.step('requirements-070',{clauses:clauses.length,rules:rules.length});
        }
        if(!anchor && allow && ordinal>=3 && phase==='inspect' && ![...calls.values()].some(c=>['edit','exec'].includes(c.name))) {
          const state=guideTurn(ctx);
          if(state){anchor=state;move('focus',ordinal);return;}

          const last=ctx.events.findLast(e=>e.kind==='tool.result')?.payload;
          if(last?.status==='ok' && calls.get(last.callId)?.name==='read' &&
            input.some(i=>i.type==='function_call_output'&&i.call_id===last.callId) &&
            ctx.events.filter(e=>e.kind==='tool.result' && calls.get(e.payload.callId)?.name==='read').length>=3){
            anchor=last.callId;focus=true;
            move('focus',ordinal);
          }
        }
      }
      anchor=guideTurn({...ctx,anchor,allow:!active&&ctx.allow,focus});
    },
    async inspect({workspace,components,efficient,efficient061,events,turn}) {
      let confirmed;
      const diff=await workspaceDiff(workspace,components.reviewPatch ? extended=>{
        confirmed??=localReview(components,extended).find(f=>f.code==='signature-change'&&f.tier==='review');
      } : undefined);
      const narrowed=narrowUnifiedDiff(diff);
      const quality=assessStage16Quality(narrowed,true);
      const classification=classifyPatchFindings({stage16Quality:quality,stage16Note:quality.needsReview?stage16QualityNote(quality):'',
        contractFindings:efficient?[...(efficient061?eventContract(narrowed):[]),...(confirmed?[confirmed]:[]),...analyzeContractBreaks(narrowed,task),...localReview(components,narrowed)]:[]});
      if(active){
        try {audit=await auditPatch(workspace,diff,rules,events);}
        catch {audit={blocked:true,incomplete:true,findings:[],checks:[],verify:'unconfirmed'};}
        for(const item of checklist){
          const hits=item.refs.filter(path=>audit.paths?.has(path)).length;
          item.status=!item.refs.length?'unverified':hits===item.refs.length?'files-touched':hits?'partial':'no-file-change';
        }
        delete audit.paths;
        const missing=audit.checks.filter(c=>!c.passed);
        const faults=audit.findings.filter(f=>f.blocking);
        const failed=audit.verify==='failed';
        const uncertain=audit.verify==='unconfirmed';
        if(uncertain)audit.blocked=true;
        move(audit.incomplete?'review':faults.length||failed?'repair':
          missing.some(c=>c.kind!=='verify')?'complete-requirements':
          missing.length||uncertain?'verify':classification.reviewCodes.length||classification.blockingCodes.length?'review':'ready',turn);
        if(!audit.blocked && audit.findings.some(f=>f.code==='check-field-declaration')){
          classification.advisoryCodes.push('check-field-declaration');
          classification.note=[classification.note,'Check new field references against declarations and inherited members.'].filter(Boolean).join(' ');
        }
        if(audit.blocked){
          const issues=faults.slice(0,3).map(f=>'syntax error in '+JSON.stringify(f.path.slice(0,120))+' at line '+f.line);
          if(audit.incomplete)issues.push('local inspection incomplete');
          if(failed)issues.push('verification failed');
          if(uncertain)issues.push('verification lacks evidence of executed checks');
          if(missing.length)issues.push('pending checks '+missing.map(c=>c.id+' '+c.kind+(rules[c.id-1].path?' '+JSON.stringify(rules[c.id-1].path.slice(0,100)):'')).slice(0,8).join(', '));
          classification.blockingCodes.push('local-check');
          classification.note=[classification.note,'Local review: '+issues.join(', ')+'. Repair using visible evidence or state the blocker.'].filter(Boolean).join(' ');
        }
      }
      return {diff,classification};
    }
  };
}
