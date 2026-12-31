
import {strategy111} from './control111.mjs';

// Budgets are guidance only. Never truncate a reply or change reasoning_effort.
export function choose112(plan,{mode='build',task='',clauses=0}={}){
 const route=strategy111(plan,mode);
 if(route==='inspect')return {route,first:0};
 const targets=plan.targets;
 const n=targets.length;
 const stubs=targets.reduce((s,t)=>s+(t.stubs||0),0);
 const size=Buffer.byteLength(task);
 const wide=n>=7&&size>7500&&plan.bytes>=12000;
 const scaffold=plan.increment?.enabled&&plan.increment.firstBatch?.length&&plan.increment.rest?.length;
 const highRisk=/\b(?:transaction|concurren\w*|deadlock|async iterator|abortsignal|migration|reentrancy)\b/i.test(task);
 if(route==='linked')return {route,first:550};
 if(scaffold||wide&&stubs>=2)return {route:'staged',first:1500};
 if(route==='proposal'&&(!highRisk||n<=2)&&size<=5800&&clauses<=28&&plan.bytes<=28000&&stubs<=2)
   return {route,first:n<=2?650:950};
 return {route:'batch',first:wide?1200:900};
}
export function guide112(plan,choice){
 const {route,first}=choice;
 if(route==='inspect')return 'Read-only. Report the specific evidence concisely. No edits.';
 const start='Time budget: aim for under '+first+' reasoning tokens before the first action. Use the supplied code directly. Write code once, without a prose draft, enumerating alternatives or mentally running the suite. ';
 const finish=' Preserve behavior outside the request, including errors and ordering. Use exact unique oldText anchors. After clean edits, finish in one sentence immediately. Never claim tests ran.';
 if(route==='proposal')return start+'All writable files are attached. Submit one complete patch immediately.'+finish;
 if(route==='linked')return start+'Partial snapshot. Read only missing dependencies together, then edit supported targets.'+finish;
 if(route==='staged'){
   const leaves=plan.increment?.firstBatch??[];
   return start+'Apply a coherent dependency first'+(leaves.length?' (suggested '+JSON.stringify(leaves)+')':'')+'. Complete the dependent changes together on the next turn. Do not defer any requested work.'+finish;
 }
 return start+'All writable implementation code is attached. Make the necessary changes in one parallel edit batch now, grouping disjoint edits per file. Read only if a missing dependency blocks correctness.'+finish;
}

export function guide114(plan,choice,{hasNativeLower=false}={}){
 const budget=Math.max(450,Math.min(choice.first||900,1100));
 const editHint=hasNativeLower
   ?'Prefer compact structural ops in submit_patch (replace_body/replace_symbol/insert_member/insert_after/insert_before/replace_lines or segments:[str,[a,b]]) or minimal unique oldText/newText anchors; never echo unchanged files.'
   :'Use minimal exact unique oldText/newText anchors in submit_patch; never echo unchanged files.';
 return 'All writable targets are attached. Reasoning budget: aim under '+budget+' tokens. Write code once directly — no prose drafts, no listing alternatives, no mentally simulating tests. '+
   'Finish with one checked submit_patch(complete=true) call. '+editHint+
   ' Verify cross-file exports/callers, empty input, null vs undefined vs 0/false, state persistence/recovery, and backwards compatibility. Never claim tests ran.';
}

// React only to measured usage. Do not add requests, synthesize a completion,
// change tools or hide error results. Repair remains possible after a large turn.
export function pace112(){
 const metrics={turns:0,beforeFirstEdit:0,firstEdit:null,pressure:0,unknown:0};
 let pressure=false;
 function observe(reply){
   metrics.turns++;
   const n=reply.usage?.output_tokens_details?.reasoning_tokens;
   if(!Number.isSafeInteger(n))metrics.unknown++;
   else if(!metrics.firstEdit)metrics.beforeFirstEdit+=n;
   const actions=reply.output?.filter(x=>x.type==='function_call')??[];
   if(!metrics.firstEdit&&actions.some(a=>a.name==='edit'||a.name==='project'&&/"changes"\s*:/.test(a.arguments)))metrics.firstEdit=metrics.turns;
   pressure=actions.length>0&&(n>=2000||metrics.turns>=3);
 }
 function guide(input){
   if(!pressure)return;
   pressure=false;
   const last=input.findLast(x=>x.type==='function_call_output');
   if(!last)return;
   metrics.pressure++;
   const applied=metrics.firstEdit&&/^Edit applied\. No local issues found\./.test(last.output);
   const content=applied?'If the request is complete, give the one-line result now. Otherwise address only outstanding requirements.':
    'Time remaining is limited. Use the tool results directly. Target under 500 reasoning tokens before your next action. Correct errors from the current revision, without redoing completed work.';
   input.push({type:'message',role:'developer',content});
 }
 return {metrics,observe,guide};
}
