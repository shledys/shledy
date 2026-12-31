import {visibleEditSpans} from '../../dist/src/context/visible-read.js';
import {stage20VisibleRows} from '../../dist/src/runtime/stage20-visibility.js';

const hint = 'Recent reads repeated visible code. Reuse it if sufficient, or locate the specific missing dependency. Do not guess unseen text.';

// Require two completed, consecutive read-only rounds. Exclude navigation,
// explicit full reads, partial results, new local evidence and repair turns.
export function repeatAnchor(events, request) {
  const turns = [];
  let start = events.length;
  for (let i=events.length-1; i>=0 && turns.length<2; i--) {
    const e=events[i];
    if (e.kind === 'local.read') return;
    if (e.kind !== 'model.completed') continue;
    const calls=e.payload.output.filter(c=>c.type==='function_call');
    if (!calls.length || calls.some(c=>c.name!=='read')) return;
    for (const call of calls) {
      try {
        const args=JSON.parse(call.arguments);
        if (!args || args.forceFull || args.cursor || args.also || args.pick) return;
      } catch { return; }
    }
    const results=events.slice(i+1,start).filter(e=>e.kind==='tool.result').map(e=>e.payload);
    if (calls.length!==results.length || calls.some(c=>!results.some(p=>p.callId===c.call_id))) return;
    turns.push(results);
    start=i;
  }
  if (turns.length!==2 || !start) return;
  // Only count evidence from BEFORE both repeated rounds still present in
  // the outgoing request. The repeated results cannot prove themselves.
  const prior=stage20VisibleRows(request,events.slice(0,start));
  if (!prior?.size) return;
  const outputs=new Map(request.input.filter(i=>i.type==='function_call_output').map(i=>[i.call_id,i.output]));
  for(const p of turns.flat()) {
    if (p.status!=='ok' || !p.complete || outputs.get(p.callId)!==p.output) return;
    const spans=visibleEditSpans(p);
    if (!spans.length) return;
    for(const s of spans) {
      const file=prior.get(s.path);
      if(!file || file.bad || file.revision!==s.revision ||
        s.text.split('\n').some((row,j)=>file.rows.get(s.startLine+j)!==row)) return;
    }
  }
  return turns[0].at(-1).callId;
}

// Replay the same advisory at its original position, never inside the tool
// payload. Dropping the anchor during compaction also drops the advisory.
export function resolveMode(requested, saved) {
  const mode=saved ? saved.mode070 ?? 'off' : requested ?? process.env.SHLEDY_CORE_070 ?? 'observe';
  if (!['off','observe','guide','adaptive'].includes(mode)) throw Error('INVALID_CORE_070_MODE');
  return mode;
}

export function guideTurn({anchor,events,input,scope,calls,step,ordinal,allow,focus}) {
  if (!anchor && allow && ordinal>=3 && ![...calls.values()].some(c=>c.name==='edit'||c.name==='exec')) {
    anchor=repeatAnchor(events,{input,scope});
    if (anchor) step('repeat-070',{ordinal});
  }
  if (!anchor) return;
  const index=input.findIndex(i=>i.type==='function_call_output' && i.call_id===anchor);
  if (index>=0) input.splice(index+1,0,{type:'message',role:'developer',content:focus?'Check all requested outcomes before editing. Reuse visible code and read only the specific gaps. Never guess missing lines.':hint});
  return anchor;
}
