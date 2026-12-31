import {evidenceHint} from './anchors.mjs';
import {decisionHint,contractHint} from './targeted.mjs';
import {createHash} from 'node:crypto';
import {stage20VisibleRows} from '../dist/src/runtime/stage20-visibility.js';

// Append a decision only after a closed tool round. Never rewrite an old
// instruction, model item or tool result (visible rows require exact equality).
export function progressTracker(maxRequests,step,savedState=null,guidance=null,targeted=false,qualityTask=null,adaptive=false,efficient=false,cycle=false) {
  const notes=new Map(Array.isArray(savedState?.notes)?savedState.notes:[]);
  const seen=new Set(Array.isArray(savedState?.seen)?savedState.seen:[]);
  let flat=Number.isInteger(savedState?.flat)?savedState.flat:0;
  let lastRows=Number.isInteger(savedState?.lastRows)?savedState.lastRows:0;
  let rounds=Number.isInteger(savedState?.rounds)?savedState.rounds:0;
  let lowGain=Number.isInteger(savedState?.lowGain)?savedState.lowGain:0;
  let lastWriteDenied=typeof savedState?.lastWriteDenied==='string'?savedState.lastWriteDenied:'';
  let nudged=Boolean(savedState?.nudged);
  function snapshot() {
    return {notes:[...notes.entries()],seen:[...seen],flat,lastRows,rounds,lowGain,lastWriteDenied,nudged,
      ...(guidance ? {guidance: guidance.snapshot()} : {})};
  }
  function replay(input) {
    return input.flatMap(item=>{
      const note=item.type==='function_call_output' && notes.get(item.call_id);
      return note ? [item,note] : [item];
    });
  }
  function advance(input,scope,events,used) {
    const last=input.at(-1);
    if(last?.type!=='function_call_output') return input;
    const tail=[];
    for(let i=input.length-1;input[i]?.type==='function_call_output';i--)tail.push(input[i]);
    const lastModelIdx=events.findLastIndex(e=>e.kind==='model.completed');
    const actions=lastModelIdx>=0?events.slice(lastModelIdx+1):[];
    const lastModel=lastModelIdx>=0?events[lastModelIdx]:null;
    const calls=(lastModel?.payload?.output??[]).filter(i=>i.type==='function_call');
    const editCalls=calls.filter(i=>i.name==='edit');
    const editCallIds=new Set(editCalls.map(i=>i.call_id));
    const edits=editCalls.length>0;
    const editActions=actions.filter(e=>editCallIds.has(e.payload?.callId));
    const appliedCount=editActions.filter(e=>e.payload?.status==='applied').length;
    const rejectedEditActions=editActions.filter(e=>e.payload?.status==='rejected'||e.payload?.status==='error');
    const rejectionCodes=[...new Set(rejectedEditActions.map(e=>e.payload?.data?.code).filter(c=>typeof c==='string'))];
    const appliedEdit=appliedCount>0;
    if(appliedEdit) {
      seen.clear(); flat=lastRows=rounds=lowGain=0; lastWriteDenied=''; nudged=false;
      guidance?.advise({used,left:maxRequests-used,newVisibleRows:0,visibleRows:lastRows,visibleFiles:0,applied:appliedCount,rejected:rejectedEditActions.length,rejectionCodes,repeated:false});
      return input;
    }
    const writeDeniedAction=edits && actions.find(e=>e.payload?.data?.code==='WRITE_DENIED');
    if(writeDeniedAction) {
      const deniedKey=Array.isArray(writeDeniedAction.payload?.data?.deniedPaths)
        ? writeDeniedAction.payload.data.deniedPaths.join(',')
        : String(writeDeniedAction.payload?.output??'');
      if(deniedKey && deniedKey===lastWriteDenied) {
        step('progress',{used,left:maxRequests-used,rows:lastRows,files:0,repeated:true,kind:'stalled-write-denied'});
        throw Error('REPEATED_WRITE_DENIED');
      }
      lastWriteDenied=deniedKey;
    } else if(edits) {
      lastWriteDenied='';
    }
    const visible=stage20VisibleRows({scope,input},events);
    let rows=0, files=0;
    for(const f of visible?.values()??[]) {
      if(!f.bad && f.rows.size){rows+=f.rows.size;files++;}
    }
    const deltaRows=rows-lastRows;
    const hashes=tail.map(t=>{
      const call=calls.find(c=>c.call_id===t.call_id);
      const keyOut=edits ? t.output : '';
      return createHash('sha256').update(JSON.stringify([call?.name??'',call?.arguments??'',keyOut])).digest('hex');
    });
    const repeated=(edits ? true : rows<=lastRows) && hashes.length>0 && hashes.every(h=>seen.has(h));
    for(const h of hashes)seen.add(h);
    flat=repeated?flat+1:0;
    if(!edits) {
      rounds++;
      lowGain=(rows>=200 && deltaRows<25)?lowGain+1:0;
    } else {
      lowGain=0;
    }
    lastRows=rows;
    const left=maxRequests-used;
    let kind;
    if(flat>=2)kind=edits?'stalled-edit':'stalled';
    else if(edits)kind='repair';
    else if(left===1)kind='last';
    else if((rounds===3 && rows>=180 && left>2) || (rounds===4 && left>2) || (lowGain>=2 && left>1))kind='focus';
    else if(repeated || left===2 || rounds===2 || (!nudged && rows && rounds>2))kind=rows?'edit-or-gap':'locate';
    step('progress',{used,left,rows,files,repeated,kind:kind??'continue'});
    if(kind==='stalled')throw Error('REPEATED_LOOKUP');
    if(kind==='stalled-edit')throw Error('REPEATED_REJECTED_EDIT');
    if(cycle)return input; // The phase controller owns the append-only notes.
    if(guidance) {
      const advice=guidance.advise({used,left,newVisibleRows:Math.max(0,deltaRows),visibleRows:rows,visibleFiles:files,applied:appliedCount,rejected:rejectedEditActions.length,rejectionCodes,repeated:Boolean(repeated)});
      const ready=efficient && !edits && !events.some(e=>e.kind==='tool.result'&&e.payload?.status==='applied')
        ? evidenceHint(visible,{rounds,rows,left,deltaRows}) : '';
      const hint=advice || (rounds!==2 && ready) || (targeted && !edits && !appliedEdit && maxRequests>=5 &&
        !events.some(e=>e.kind==='tool.result'&&e.payload?.status==='applied')
        ? (qualityTask ? contractHint(qualityTask,{rounds,rows,files,left},adaptive) : decisionHint({rounds,rows,files,left})) : '') || ready;
      if(!hint)return input;
      const note={type:'message',role:'developer',content:hint};
      notes.set(last.call_id,note);
      return [...input,note];
    }
    if(!kind)return input;
    if(rows)nudged=true;
    let text=left+' model turn(s) left. '+rows+' visible lines across '+files+' file(s). ';
    if(edits)text+='Fix the rejected edit using the diagnostic. ';
    if(repeated)text+='Identical results already in history. ';
    if(kind==='focus')text+=(rounds===4?'Four inspection rounds completed. ':'Stop broad search. ')+'Either edit now if target logic+callers are visible, or batch final missing ranges only. ';
    if(rows && kind!=='focus')text+='Prefer edit now with current revisions and finalSummary when complete. ';
    if(left===1)text+='No further tool round: edit with finalSummary or report the exact blocker.';
    else if(kind!=='focus')text+='If missing evidence, batch only specific missing ranges/symbols.';
    const note={type:'message',role:'developer',content:text};
    notes.set(last.call_id,note);
    return [...input,note];
  }
  return {advance,replay,snapshot};
}
