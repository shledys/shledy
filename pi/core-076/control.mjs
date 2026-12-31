import {classifyIntent} from '../../dist/src/runtime/intent.js';
import {stage20VisibleRows} from '../../dist/src/runtime/stage20-visibility.js';
import {validateRelative} from '../../dist/src/workspace/policy.js';

// A trusted caller can supply a structured work order, never a project file
// or model response. The external write policy still validates every operation.
export function resolveGoal(task,paths,order){
 const base=classifyIntent(task);
 if(!Array.isArray(paths)||!paths.length||paths.some(p=>{try{return validateRelative(p)!==p}catch{return true}}))return base;
 if(!order){
   // A narrow, explicit scope reservation. Only remove an entire standalone
   // "other files" clause, retaining all direct prohibitions and conditions.
   const clauses=task.split(/[;\n]+/);
   const kept=clauses.filter(s=>!/^\s*(?:do not (?:modify|change|edit) (?:any )?other files|(?:не (?:меняй|трогай|изменяй) (?:другие|остальные) файлы|(?:другие|остальные) файлы не (?:трогай|меняй)))[.!]?\s*$/iu.test(s));
   if(kept.length===clauses.length||!paths.every(p=>task.includes(p)))return base;
   const v=classifyIntent(kept.join('\n'),true);
   return v.goal==='change'?{...v,scopeSource:'explicit-exclusions'}:base;
 }
 if(order.kind!=='implementation'||order.prompt!==task||!Array.isArray(order.files)||
   paths.length!==order.files.length||!paths.every((p,i)=>p===order.files[i])||
   base.reason==='response-only'||base.reason==='review-request'||
   /(?:\bread[- ]only task\b|\b(?:do not|never) (?:edit|modify|change) (?:any |the )?(?:files|code|repository)\b|ничего не (?:меняй|изменяй|правь|трогай|менять|править|трогать)|только анализ|без (?:изменений|правок) в (?:файл|код))/iu.test(task))return base;
 return {...base,goal:'change',action:'tree-change',object:'existing-code',source:'trusted-controller',reason:'implementation-contract',constraints:{...base.constraints,noTreeWrites:false,noExecution:true,noNewFiles:true},scopeSource:'work-order',initialGoal:base.goal};
}

export function progress076(){
 const stats={suppressed:0,rounds:0,repeated:0,peakRows:0,advice:0};
 let last='',unchanged=0;
 function guide(input,scope,events,paths,ordinal,goal){
   const map=stage20VisibleRows({scope,input},events);
   if(!map)return;
   const active=[...map].filter(([p,v])=>!v.bad&&v.rows.size&&(!paths||paths.has(p)));
   const key=JSON.stringify(active.map(([p,v])=>[p,v.revision,[...v.rows.keys()].sort((a,b)=>a-b)]));
   const count=active.reduce((s,[,v])=>s+v.rows.size,0);
   stats.rounds++;stats.peakRows=Math.max(stats.peakRows,count);
   if(last===key){stats.repeated++;unchanged++}else unchanged=0;
   last=key;
   if(ordinal<2||(!unchanged&&ordinal<3&&count<100))return;
   const lines=active.slice(0,5).map(([p,v])=>{
     const ranges=[];
     for(const n of [...v.rows.keys()].sort((a,b)=>a-b)){
       const prev=ranges.at(-1);
       if(prev&&prev[1]===n-1)prev[1]=n;else ranges.push([n,n]);
     }
     return [p,ranges.slice(0,5).map(([a,b])=>a===b?String(a):a+'-'+b)];
   });
   const next=goal==='change'&&count?'Prefer one edit with finalSummary now if supported.':'Answer when supported.';
   input.push({type:'message',role:'developer',content:(unchanged?'No new relevant lines. ':'')+
     'Already visible ranges (data): '+JSON.stringify(lines)+'. '+next+
     ' Otherwise batch only missing declarations or exact gaps. Do not repeat discovery.'});
   stats.advice++;
 }
 function duplicate(args,req,events){
   if(!req||!args||Object.keys(args).some(k=>!['path','startLine','endLine'].includes(k)))return false;
   const {path,startLine:a,endLine:b}=args;
   if(!Number.isSafeInteger(a)||!Number.isSafeInteger(b)||a<1||b<a||b-a>399)return false;
   const f=stage20VisibleRows(req,events,true)?.get(path);
   if(!f?.revision||f.bad)return false;
   for(let i=a;i<=b;i++)if(!f.rows.has(i))return false;
   stats.suppressed++;return true;
 }
 return {guide,duplicate,stats};
}
