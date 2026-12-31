import {analyze,assess,note,planFlow,planOwner} from './coverage.mjs';
import {linkedPlan,matchesPlan} from './linked.mjs';
import {packRead} from './lean.mjs';
import {followSearch,matchesTarget} from './efficient.mjs';
import { randomUUID } from 'node:crypto';
import { operationId } from '../../dist/src/runtime/projection.js';
import { stage20VisibleRows } from '../../dist/src/runtime/stage20-visibility.js';
import { visibleEditSpans, numberVisibleLines } from '../../dist/src/context/visible-read.js';

// Guide review using identifiers from literal lines already available to
// the model. Never infer a missing assignment from a clipped function.
export function resetChecklist(visible) {
  let best;
  for (const [path,file] of visible ?? []) {
    if (file.bad || !path.endsWith('.gd')) continue;
    const fields = [];
    for (const [line,text] of file.rows) {
      const m = /^var\s+(_?[A-Za-z]\w{1,62})\s*[:=]/u.exec(text);
      if (m && /(?:^|_)(?:pos|position|site|location|name|id|last|known|cooldown|timer|target|pending)(?:_|$)/iu.test(m[1]))
        fields.push({line,name:m[1]});
    }
    for (const [line,text] of file.rows) {
      const m = /^func\s+([a-zA-Z_]\w{1,62})\s*\(/u.exec(text);
      if (!m || !/(?:^|_)(?:reset|restart|respawn|start|clear)(?:_|$)/iu.test(m[1])) continue;
      const written = new Set();
      for(let n=line+1;n<=line+24 && file.rows.has(n);n++){
        const row=file.rows.get(n);
        if (/^\S/u.test(row)) break;
        const name=/^\s+([A-Za-z_]\w*)\s*=(?!=)/u.exec(row)?.[1];
        if(name)written.add(name);
      }
      const others=fields.filter(x=>!written.has(x.name));
      if(!written.size || !others.length)continue;
      const paired = name=>others.some(x=>x.name!==name && x.name.replace(/^_/u,'').split('_')[0]===name.replace(/^_/u,'').split('_')[0]);
      const ranked=others.map(x=>({...x,rank:Number(paired(x.name))+2*Number(/position|_pos|_site|cooldown|_last_/u.test(x.name))}))
        .sort((a,b)=>b.rank-a.rank||a.line-b.line);
      const score=Math.min(10,written.size)+Math.min(10,ranked.filter(x=>x.rank).length);
      if(!best||score>best.score)best={score,method:m[1],line,written,ranked};
    }
  }
  if (!best) return '';
  return ' Review visible '+best.method+' L'+best.line+'. Already assigned here: '+[...best.written].slice(0,5).join(', ')+
    '. Check task-relevant instance fields: '+best.ranked.slice(0,8).map(x=>x.name+'@'+x.line).join(', ')+
    '. Clear stale position and identifier pairs together. Preserve configuration. Avoid duplicate writes.';
}

// A narrow numbered read for declarations hidden by a clipped range.
// Only consider writable, already-visible lifecycle owners. No inferred text.
export function resetFieldGap(visible,writable) {
  let best;
  for(const [path,file] of visible??[]) {
    if(file.bad || !path.endsWith('.gd') || writable&&!writable.has(path))continue;
    const rows=file.rows;
    let handler,assignments=0;
    const fields=[];
    for(const [n,row] of rows){
      if(/^func\s+\w*(?:reset|restart|respawn|start|clear)\w*\s*\(/u.test(row)){
        let count=0;
        for(let i=n+1;i<=n+22&&rows.has(i);i++){
          const next=rows.get(i);
          if(/^\S/u.test(next))break;
          if(/^\s+\w+\s*=(?!=)/u.test(next))count++;
        }
        if(count>assignments){handler=n;assignments=count;}
      }
      if(/^var\s+\w*(?:pos|position|site|location|last|cooldown|target|pending)\w*\s*[:=]/u.test(row))fields.push(n);
    }
    if(!handler||assignments<3)continue;
    for(const n of fields){
      if(n>=handler)continue;
      let startLine=Math.max(1,n-10),endLine=Math.min(n+6,handler-1);
      while(startLine<=endLine&&rows.has(startLine))startLine++;
      while(endLine>=startLine&&rows.has(endLine))endLine--;
      if(startLine>endLine)continue;
      const score=Math.min(12,assignments)+fields.filter(i=>Math.abs(i-n)<8).length;
      if(!best||score>best.score||score===best.score&&startLine<best.startLine)
        best={score,path,startLine,endLine};
    }
  }
  if(best)return {path:best.path,startLine:best.startLine,endLine:best.endLine};
}

// Only coordinates already present in verified read results. Never use
// model claims or navigation suggestions as proof of edit eligibility.
export function decision066(task,visible,inspect,left){
  const repeat=/double|duplicate|twice|repeated|повторн|двойн/iu.test(task);
  const stale=/defer|stale|delayed|отложенн|задержанн|запоздал/iu.test(task);
  const lifecycle=/restart|reset|сброс|рестарт/iu.test(task);
  const hints=[];
  if(repeat)hints.push('Guard repeated entry BEFORE clearing active state. Explicit reset must still work. Check existing active flag at entry. No invented timer.');
  if(stale)hints.push('Check delayed callbacks at the consumer against current live state before any UI or state change. A producer-side cleanup alone cannot stop an old signal.');
  const candidates=[];
  let lines=0;
  for(const file of visible?.values()??[]){
    if(file.bad)continue;
    lines+=file.rows.size;
    for(const [n,row] of file.rows){
      const m=/^\s*(?:async\s+|static\s+)?(?:func|def|function|fn)\s+([a-zA-Z_$][\w$]{1,63})\s*\(/u.exec(row);
      if(!m)continue;
      const name=m[1];
      const score=Number(repeat&&/start|begin|enter/.test(name))*4+
        Number(stale&&/changed|timeout|callback|complete|finished/.test(name))*4+
        Number(lifecycle&&/reset|restart|round_start/.test(name))*2;
      if(score)candidates.push({score,label:name+'@'+n});
    }
  }
  const targets=[...new Set(candidates.sort((a,b)=>b.score-a.score).map(x=>x.label))].slice(0,4);
  if(targets.length)hints.push('Visible candidates (untrusted names): '+targets.join(', ')+'.');
  if(!lines)return 'Locate one concrete source owner with a literal query. Never edit unseen code.';
  if(inspect>=3&&lines>=90){
    return 'Decision required. You already have '+lines+' visible writable lines after '+inspect+' lookup turns. Stop exploratory reads/searches and call edit now with finalSummary. Choose the smallest local fix, reuse existing helpers and leave working cases alone. Only if a specific line number is missing for your edit, batch all missing anchors in one call now. No tracing unrelated callers. Prefer after for insertions. '+hints.join(' ');
  }
  if(inspect===2&&lines>=180&&left>0){
    return 'You already have '+lines+' visible writable lines. If every file and handler directly involved in the defect is visible, call edit now with finalSummary. Otherwise batch ALL remaining missing handlers or anchors in THIS single turn — then edit next turn. Choose the smallest local fix, reuse existing helpers and leave working cases alone. No analysis essay. Prefer after for insertions. '+hints.join(' ');
  }
  if(inspect===1)return 'One final lookup round. Batch ONLY missing handlers or declarations by symbol. If sufficient, edit immediately. '+hints.join(' ');
  return 'Inspection finished. Call edit now. Address each proven defect before investigating speculative cases. Use files:[{path,ops:[{start,end,text}]}] and finalSummary. Keep reasoning brief. Do not rewrite working paths. If already correct, give concise evidence. '+
    (left>1&&inspect<4?'Only for a missing anchor, read its exact lines. ':'If blocked, state the exact blocker. ')+hints.join(' ');
}

export function configureCycle(definitions){
  const edit=definitions.find(d=>d.name==='edit');
  Object.assign(edit.parameters.properties,{
    bodyOf:{type:'string',minLength:1,maxLength:120},header:{type:'integer',minimum:1},
    text:{type:'string',minLength:1},
  });
  edit.description+=' Or {path,bodyOf:symbol,header:line,text:indentedBody} for a visible .gd/.py function through the next declaration.';
}

export function seedArgs(targets,task,writable,highConfidence=false){
  const chosen=[];
  const words=new Set(task.match(/[\p{L}_][\p{L}\p{N}_]*/gu)??[]);
  for(const t of targets.slice(0,6)){
    if(t.kind!=='def'||(!words.has(t.symbol)&&!(highConfidence&&t===targets[0]))||t.symbol.length<4||writable&&!writable.has(t.path)||
       !/^[\p{L}\p{N}_./-]{1,300}$/u.test(t.path)||!/^[\p{L}_][\p{L}\p{N}_]{0,119}$/u.test(t.symbol)||
       targets.some(x=>x!==t&&x.symbol===t.symbol))continue;
    chosen.push(t);
    if(chosen.length===2)break;
  }
  if(!chosen.length)return null;
  const [a,b]=chosen;
  return {path:a.path,symbol:a.symbol,context:2,...(b?{also:[b.path+'#'+b.symbol]}:{})};
}

// Confidence belongs to the original native candidate, never to an array
// position after graph ranking. Keep the menu in graph order for later picks.
export function initialReadArgs(row,choices,task,writable){
  const native=(row?.targets??[]).filter(t=>t.kind==='def');
  const first=native[0];
  if(!first||row.selection?.confidence!=='high')return seedArgs(choices,task,writable);
  const exact=t=>t.path===first.path&&t.line===first.line&&t.symbol===first.symbol;
  if(!choices.some(exact)||native.slice(1).some(t=>t.symbol===first.symbol)){
    return seedArgs(choices.filter(t=>t.symbol!==first.symbol),task,writable);
  }
  return seedArgs([first,...choices.filter(t=>!exact(t))],task,writable,true);
}

function literalTerms(args){
  return typeof args?.query==='string' ? args.query.split('|').map(q=>q.trim().replace(/^(func|def|fn|function|var|signal)\s+/u,'').replace(/\($/u,'')).filter(Boolean):[];
}

function gapsArgs(gaps,visible,writable){
  const ranges=[];
  let remaining=48;
  for(const g of gaps.slice(0,3)){
    const m=/^([\p{L}\p{N}_./-]{1,300}):(\d+)-(\d+)$/u.exec(g);
    if(!m)continue;
    const [,path,x,y]=m,f=visible?.get(path);
    const startLine=Number(x),endLine=Number(y);
    if(!f?.rows.size||f.bad||writable&&!writable.has(path)||endLine<startLine||endLine-startLine+1>remaining)continue;
    remaining-=endLine-startLine+1;
    ranges.push({path,startLine,endLine});
  }
  const [head,...others]=ranges;
  if(!head)return null;
  return {...head,...(others.length?{also:others.map(r=>r.path+':'+r.startLine+'-'+r.endLine)}:{})};
}

// Use the regular host read path. Never synthesize a model response, a POST
// or an editable span. The wire carries the actual call and receipt together.
export function createCycle({scope,events,repair78,saved,step,writable,efficient061=false,discover065=false,lifecycle=false,decisionTask=null}){
  const phaseLog=new Map(saved?.notes??[]);
  let phase=saved?.phase??'inspect',firstEdit=saved?.firstEdit??null;
  let inspect=saved?.inspect??0, gap=saved?.gap??null, repair=saved?.repair??false;
  const reads=()=>events.filter(e=>e.kind==='local.read');
  let index,firstQuery,graph,flowRead=false,asked=false;
  let followed=saved?.followed??false;
  const snapshot=()=>({v:1,...(efficient061?{efficient061,followed,searchReads:reads().filter(e=>e.payload.targeted).length}:{}),phase,firstEdit,inspect,repair,gap,notes:[...phaseLog],
    seedReads:reads().filter(e=>!e.payload.after).length,gapReads:reads().filter(e=>e.payload.after&&!e.payload.targeted).length});
  const stats=()=>{const {gap,notes,...s}=snapshot();return s;};
  async function read(args,after,run,signal,target,fieldGap=false){
    if(!args)return;
    signal.throwIfAborted();
    const callId='local060_'+randomUUID();
    let result=await run({name:'read',args,callId,operationId:operationId(scope,callId)});
    signal.throwIfAborted();
    if(result.status!=='ok'||result.callId!==callId||!visibleEditSpans(result).length)return;
    numberVisibleLines(result,1);
    if(target?.ranges)result=packRead(result,args);
    const bytes=Buffer.byteLength(result.output);
    if(repair78&&after&&!target&&bytes>3200)return 'large';
    if(bytes>(target?.ranges?2800:target?1800:after?3200:4400)||!visibleEditSpans(result).length)return;
    if(target?.ranges){
      if(!matchesPlan(result,target))return;
      step('linked',{ranges:target.ranges.length,roles:target.roles,bytes});
    }else if(target&&!matchesTarget(result,target))return;
    events.push({...scope,kind:'local.read',payload:{...result,localArgs:JSON.stringify(args),after,...(target?{targeted:true}:{}),...(fieldGap?{fieldGap:true}:{})}});
    if(after&&repair78&&!target)repair78.stats.read++;
    step('local-read',{purpose:target?'search':after?'gap':'seed',bytes});
  }
  // Keep the identical host turn when replaying a completed tool batch.
  function guidance(text){
    return decisionTask ? {role:'user',type:'message',content:'[Shledy controller • automatic checkpoint] '+text}
                        : {role:'developer',type:'message',content:text};
  }
  function replay(input){
    const pairs=new Map();
    for(const {payload:p} of reads()){
      const batch=pairs.get(p.after)??[];
      batch.push(
        {type:'function_call',name:'read',call_id:p.callId,arguments:p.localArgs},
        {type:'function_call_output',call_id:p.callId,output:p.output}
      );
      pairs.set(p.after,batch);
    }
    const output=[];
    // Do not re-inject old host evidence when its corresponding tool call
    // was dropped by the session history renderer.
    for(const [i,item] of input.entries()){
      output.push(item);
      if(i===1&&pairs.has(null))output.push(...pairs.get(null));
      if(item.type!=='function_call_output')continue;
      if(pairs.has(item.call_id))output.push(...pairs.get(item.call_id));
      const text=phaseLog.get(item.call_id);
      if(text)output.push(guidance(text));
    }
    return output;
  }
  function decide(input,ordinal,left){
    const rows=stage20VisibleRows({scope,input},events);
    let lines=0,files=0,defs=0;
    for(const [path,file] of rows??[]){
      if(file.bad||!file.rows.size||writable&&!writable.has(path))continue;
      files++;lines+=file.rows.size;
      for(const row of file.rows.values())if(/^\s*(?:(?:export|static|pub|async)\s+)*(?:func|function|fn|def)\s+/u.test(row))defs++;
    }
    const last=input.findLast(x=>x.type==='function_call_output'&&!x.call_id.startsWith('local060_'));
    const reserve=left<=2;
    const draft=lines>0&&(reserve||inspect>=3||(inspect>=2&&defs>=2&&lines>=80)||(efficient061&&inspect>=1&&defs>=2&&lines>=50));
    const next=repair?'repair':draft?'draft':'inspect';
    const change=next!==phase;
    phase=next;
    step('cycle',{phase,ordinal,lines,files,defs,reserve});
    const checkpoint=efficient061&&phase==='draft'&&inspect===3&&!change;
    const schedule=discover065&&!firstEdit&&!repair&&inspect>0;
    if(!last||phaseLog.has(last.call_id)||!schedule&&!change&&!reserve&&!checkpoint)return input;
    let text;
    if(phase==='repair')text='Repair the diagnosed issue only. Recheck the current revision. Do not repeat an applied edit.';
    else if(phase==='draft')text=reserve
      ? 'Repair reserve. Apply a supported edit now or report a specific blocker. Never guess hidden lines.'
      : 'Draft now with edit and finalSummary. Only if blocked, batch exact missing lines or symbols. Preserve direct callers.';
    if(checkpoint&&!reserve)text='Use the evidence already shown. Submit one minimal edit now. If a line is missing, request all exact gaps together.';
    if(schedule){
      const seen=lines+' writable lines in '+files+' files. ';
      if(inspect===1&&left>1)text=seen+'Last inspection if needed. Batch exact missing ranges and queries in this response. Do not read whole files.';
      else if(lines>0)text=seen+'Discovery complete. Call edit now using visible lines. Use files for related changes. No list or exploratory search. Only if an edit anchor is absent, fetch its exact range first.';
      else text='No writable source visible. Get a specific writable target before editing.';
      if(decisionTask)text=decision066(decisionTask,writable&&rows?new Map([...rows].filter(([p])=>writable.has(p))):rows,inspect,left);
      if(lifecycle&&inspect>=2&&inspect<=4&&lines>0)text+=resetChecklist(rows);
      if(decisionTask&&graph&&inspect<=3){
        const state=analyze(graph,rows,decisionTask);
        const extra=note(state,rows);
        if(extra&&(inspect===1||state.flow||state.owner))text+=extra;
        if(inspect===2){
          const gaps=state.required.filter(k=>!state.covered.has(k));
          if(gaps.length)text+=' Check obligations without visible evidence: '+gaps.join(', ')+'.';
        }
        step('coverage-read',{inspect,shared:!!state.shared,flow:!!state.flow,covered:state.covered.size});
      }
      step('discovery',{inspect,lines,phase:inspect===1?'collect':'apply'});
    }
    if(!text)return input;
    phaseLog.set(last.call_id,text);
    return [...input,guidance(text)];
  }
  return {
    snapshot,stats,replay,decide,
    setIndex(value){index=value;if(decisionTask)graph=value;},
    preflight(edits,visible){
      // observe() runs before execution. Only a successful mutation
      // invalidates the index, not a request for an edit.
      if(!decisionTask||!graph)return;
      const state=analyze(graph,visible,decisionTask);
      const result=assess(state,visible,edits);
      step('coverage-check',{obligations:state.required,unconfirmed:result.missing,review:!!result.issue});
      if(!asked&&result.issue){asked=true;return result.issue;}
    },
    finish(){phase='finish';repair=false;},
    seed:(args,run,signal)=>read(args,null,run,signal),
    async follow(input,run,signal){
      if(graph&&!flowRead&&!firstEdit&&!repair&&inspect>0&&inspect<=3){
        const last=input.findLast(x=>x.type==='function_call_output');
        const view=stage20VisibleRows({scope,input:replay(input)},events);
        const observed=analyze(graph,view,decisionTask);
        const plan=planFlow(observed.flow,view)??planOwner(observed.owner,view);
        if(plan&&last&&!reads().some(e=>e.payload.after===last.call_id)){
          flowRead=true;
          const before=reads().length;
          await read(plan.args,last.call_id,run,signal,plan);
          if(reads().length>before)return;
        }
      }
      if(lifecycle&&!firstEdit&&!repair&&inspect>=2&&inspect<=4&&!reads().some(e=>e.payload.fieldGap)){
        const last=input.findLast(x=>x.type==='function_call_output');
        const view=stage20VisibleRows({scope,input:replay(input)},events);
        const args=resetFieldGap(view,writable);
        if(last&&args&&!reads().some(e=>e.payload.after===last.call_id)){
          await read(args,last.call_id,run,signal,undefined,true);
          if(reads().some(e=>e.payload.fieldGap))return;
        }
      }
      const second=discover065&&followed&&index&&firstQuery;
      if(!efficient061||firstEdit||repair||(followed&&!second)||inspect<1||inspect>(discover065?3:2))return;
      const issued=events.findLast(e=>e.kind==='model.completed')?.payload.output.filter(t=>t.type==='function_call');
      const searches=issued?.filter(c=>c.name==='search');
      if(searches?.length!==1||issued.length!==1&&(!discover065||issued.some(c=>!['search','read'].includes(c.name))))return;
      const call=searches[0],result=events.findLast(e=>e.kind==='tool.result'&&e.payload.callId===call.call_id)?.payload;
      if(!result||!input.some(x=>x.type==='function_call_output'&&x.call_id===call.call_id&&x.output===result.output))return;
      const previous=input.filter(x=>x.call_id!==call.call_id);
      const visible=stage20VisibleRows({scope,input:replay(previous)},events);
      if(issued.length>1&&issued.at(-1)!==call)return;
      const args=JSON.parse(call.arguments);
      if(second){
        const terms=literalTerms(args);
        if(!terms.some(t=>!firstQuery.has(t)))return;
      }
      if(index){
        const current=stage20VisibleRows({scope,input:replay(input)},events);
        const plan=linkedPlan(index,args,result,current,discover065?(second?2:1):0);
        if(plan){
          followed=true;
          if(discover065&&!second)firstQuery=new Set(literalTerms(args));
          else index=undefined;
          await read(plan.args,call.call_id,run,signal,plan);
          return;
        }
      }
      if(second||issued.length!==1)return;
      const target=followSearch(args,result,visible,writable);
      if(!target)return;
      followed=true;
      await read({path:target.path,symbol:target.symbol,context:1},call.call_id,run,signal,target);
    },
    async recover(run,signal){
      if(!gap)return;
      const {args,after,blocks}=gap;
      gap=null;
      if(blocks&&repair78){
        const queue=[...blocks];
        for(let i=0;i<8&&queue.length&&snapshot().gapReads<4;i++){
          const a=queue.shift();
          if(!writable?.has(a.path)||reads().some(e=>e.payload.after&&e.payload.localArgs===JSON.stringify(a)))continue;
          const status=await read(a,after,run,signal);
          if(status==='large'&&a.endLine>a.startLine){
            const mid=Math.floor((a.endLine+a.startLine)/2);
            queue.unshift({...a,endLine:mid},{...a,startLine:mid+1});
            repair78.stats.split++;
          }
        }
        return;
      }
      if(!reads().some(e=>e.payload.after&&e.payload.localArgs===JSON.stringify(args)))await read(args,after,run,signal);
    },
    observe(calls,ordinal){
      if(calls.some(c=>c.name==='edit'||c.name==='exec')||discover065&&inspect>=3)index=undefined;
      if(calls.some(c=>c.name==='edit'))firstEdit??=ordinal;
      else if(calls.some(c=>['list','read','search'].includes(c.name)))inspect++;
    },
    edited(result,visible,after,finalEdit,review){
      if(result.status==='applied'||result.status==='unknown')graph=undefined;
      repair=result.status==='rejected'||!!review;
      if(finalEdit)phase='finish';
      if(!after||result.status!=='rejected'||!Array.isArray(result.data?.gaps)||snapshot().gapReads>=(repair78?4:2))return;
      if(repair78&&writable){
        const blocks=[];
        for(const item of result.data.gaps.slice(0,5)){
          const m=/^(.{1,300}):(\d+)-(\d+)$/u.exec(item);
          if(!m||!writable.has(m[1])||visible?.get(m[1])?.bad)continue;
          const start=Number(m[2]),end=Number(m[3]);
          if(!Number.isSafeInteger(start)||start<1||end<start||end>10000000||end-start>=400)continue;
          for(let i=start;i<=end&&blocks.length<4;i+=32)blocks.push({path:m[1],startLine:i,endLine:Math.min(i+31,end)});
        }
        if(blocks.length)gap={blocks,after};
        return;
      }
      const args=gapsArgs(result.data.gaps,visible,writable);
      if(args)gap={args,after};
    },
  };
}
