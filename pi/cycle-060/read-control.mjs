import { visibleEditSpans } from '../../dist/src/context/visible-read.js';
import { normalizeReadRange } from '../targeted.mjs';

export function adaptiveOptions067(unionSearch, control064, discover065) {
  return {
    unionSearch,
    protect: control064 ? protectsTargets : null,
    ...(discover065 ? { initialBudget: 10240, baseBudget: 5632, complexBudget: 14336, minCall: 1792, headMid: 10 } : {}),
  };
}

export function normalizeDiscoverRead(args) {
  const normalized = normalizeReadRange(args);
  if (typeof normalized.symbol !== 'string' || normalized.offset !== undefined ||
      (normalized.startLine === undefined && normalized.endLine === undefined)) return normalized;
  if (Number.isSafeInteger(normalized.startLine) && Number.isSafeInteger(normalized.endLine) &&
      normalized.startLine >= 1 && normalized.endLine >= normalized.startLine) {
    const { symbol: _sym, context: _ctx, ...rest } = normalized;
    const keepCtx = Array.isArray(rest.also) && rest.also.some(x => typeof x === 'string' && x.includes('#'));
    return keepCtx && _ctx !== undefined ? { ...rest, context: _ctx } : rest;
  }
  const { startLine: _s, endLine: _e, ...rest } = normalized;
  return rest;
}

export function isNarrowRepairRead(args) {
  if (!args || typeof args !== 'object' || args.also !== undefined) return false;
  if (typeof args.symbol === 'string') return true;
  return Number.isSafeInteger(args.startLine) && Number.isSafeInteger(args.endLine) &&
    args.endLine >= args.startLine && (args.endLine - args.startLine + 1) <= 40;
}

// Soft ceilings for discovery, never for repair or the last available turn.
// Only the bytes actually returned by the read tool count, including notes.
// Recompute from session events instead of persisting a second running total.
export function discoveryLimit(events,context){
  if(context.repair || context.left<=1)return Infinity;
  let spent=0;
  for(const e of events){
    if(e.kind==='model.completed'&&e.payload.output?.some(t=>t.type==='function_call'&&
       (t.name==='edit'||t.name==='exec')))return Infinity;
    if(e.kind==='tool.result'&&e.payload.data?.format==='read-ranges-v1'){
      spent+=Buffer.byteLength(e.payload.output);
    }
  }
  const base=spent>=9000?4096:spent>=4000?5120:6656;
  const reads=Number.isSafeInteger(context.reads)&&context.reads>1?context.reads:1;
  if(reads<=1)return base;
  // Scale sublinearly with parallel batched reads so batching never starves each call down to ~5 lines.
  return Math.min(14336,base+Math.min(reads-1,4)*2300);
}

// Even under pressure keep explicit short neighbors and named lookups.
// Inputs to this check are validated unnumbered literal spans from LocalTools.
export function protectsTargets(args,before,after){
  const original=visibleEditSpans(before);
  const kept=visibleEditSpans(after);
  if(!original.length||!kept.length)return false;
  const named=new Set();
  if(args.symbol)named.add(args.path);
  for(const item of args.also??[])if(typeof item==='string'&&item.includes('#'))named.add(item.split('#')[0]);
  for(const src of original){
    const spans=kept.filter(s=>s.path===src.path&&s.revision===src.revision&&
      s.startLine>=src.startLine&&s.endLine<=src.endLine);
    if(!spans.length)return false;
    if(src.path===args.path&&src.endLine===args.endLine&&
       !spans.some(s=>s.endLine===src.endLine&&s.startLine<=Math.max(src.startLine,src.endLine-8)))return false;
    if(src.endLine-src.startLine<24||named.has(src.path)){
      if(!spans.some(s=>s.startLine===src.startLine&&s.endLine===src.endLine&&s.text===src.text))return false;
    }
  }
  return true;
}

// A bulk forceFull may refer back to complete lines already on the wire.
// No partial matches, fresh lines, stale revisions or single-range recovery.
// The original deduplicator still checks receipts and only accepts a byte win.
export function bulkOverlap(args,result,visible){
  if(!args.forceFull||!args.also?.length||args.offset!==undefined||args.revision||
     args.symbol||args.pick||result.status!=='ok'||!visible?.size||
     Buffer.byteLength(result.output)<4096)return null;
  const covered=new Map();
  for(const s of visibleEditSpans(result)){
    const old=visible.get(s.path);
    if(!old||old.bad||old.revision!==s.revision)continue;
    const lines=s.text.split('\n');
    let start=0;
    for(let i=0;i<=lines.length;i++){
      if(i<lines.length&&old.rows.get(s.startLine+i)===lines[i])continue;
      if(i-start>=8){
        if(!covered.has(s.path))covered.set(s.path,{revision:s.revision,rows:new Map()});
        const rows=covered.get(s.path).rows;
        for(let j=start;j<i;j++)rows.set(s.startLine+j,lines[j]);
      }
      start=i+1;
    }
  }
  return covered.size?covered:null;
}
