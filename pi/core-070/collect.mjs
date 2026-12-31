import {initialSources} from '../../dist/src/index/catalog.js';
import {digest,decodeBytes,validateRelative} from '../../dist/src/workspace/policy.js';
import {cleanText} from '../../dist/src/context/sanitize.js';
import {sensitive} from '../../dist/src/index/local.js';
import {visibleEditSpans} from '../../dist/src/context/visible-read.js';

const legacy={maxBytes:2400,maxRanges:3};
export function contextBudget(task,targets,sources){
  const paths=new Set(targets.map(t=>t.path)).size;
  const named=sources.filter(s=>task.includes(s.path)).length;
  const cross=/across|multi[- ]?file|callers?|integrat|migration|refactor|связ|нескольк|нескольких|кількох|рефактор|міграц|миграц/iu.test(task);
  const coupled=/\b(and|also|tests?|api|compatibility)\b|тест|совместим|сумісн|також/iu.test(task);
  const symbols=[...new Set(targets.map(t=>t.symbol).filter(s=>s?.length>=2))].slice(0,6);
  let linked=0;
  for(const s of sources){
    if(symbols.some(sym=>s.text.includes(sym))&&++linked===3)break;
  }
  // A short task can still require tracing callers and tests across files.
  if(cross||named>=3||paths>=3||task.length>600||linked>=3)return {maxBytes:2400,maxRanges:6};
  if(linked>=2||(!symbols.length&&sources.length>1))return {maxBytes:coupled?2000:1600,maxRanges:6};
  if(coupled||paths>=2||named>=2||targets.length>=2||task.length>160)return {maxBytes:1800,maxRanges:4};
  return {maxBytes:1200,maxRanges:2};
}
const roles=new Set(['definition','caller','callee','import','test','related']);
const safePath=p=>/^[\p{L}\p{N}_./+-]{1,300}$/u.test(p) &&
  !p.split('/').some(s=>!s || s==='.' || s==='..');

// Use the same filtered catalog as 0.6.8. Keep revisions over raw bytes,
// including any BOM or original CRLF, rather than re-encoded strings.
export function snapshot070(entries, partial, signal) {
  if (partial) return;
  const index=initialSources(entries,false,signal);
  if (index.partial) return;
  const raw=new Map(entries.map(e=>[e.path,e.bytes]));
  // 0.6.8 catalog does not index Go. Extend only the opt-in snapshot,
  // using the same filtering and a shared byte and file budget.
  let bytesUsed=index.sources.reduce((n,[path])=>n+raw.get(path).length,0);
  for (const {path,bytes} of entries) {
    if (!path.endsWith('.go')) continue;
    signal.throwIfAborted();
    if (!safePath(path) || cleanText(path)!==path || index.sources.length>=1024 ||
        (bytesUsed+=bytes.length)>8*1024*1024) return;
    const text=decodeBytes(bytes).text;
    if (cleanText(text)!==text || sensitive(text)) return;
    index.sources.push([path,text]);
  }
  const keys=new Set();
  for (const [path] of index.sources) {
    try { validateRelative(path); } catch { return; }
    if (keys.has(path.toLowerCase())) return;
    keys.add(path.toLowerCase());
  }
  const sources=index.sources.filter(([path])=>safePath(path))
    .map(([path,text])=>Object.freeze({path,text,revision:digest(raw.get(path))}));
  return sources.length ? Object.freeze(sources) : undefined;
}

// A ranker is only allowed to suggest coordinates. A fresh host read must
// prove all selected lines before they can reach the session.
export function validatePlan(answer,sources,{maxRanges,maxBytes}=legacy,split=0) {
  if (!answer || !['rust','js'].includes(answer.backend) || answer.abstained!==false ||
      !Array.isArray(answer.ranges) || !answer.ranges.length || answer.ranges.length>maxRanges) return;
  const files=new Map(sources.map(s=>[s.path,s]));
  const selected=[];
  let remaining=maxBytes;
  for (const r of answer.ranges) {
    const file=files.get(r?.path);
    if (!file || !safePath(r.path) || r.revision!==file.revision ||
        !roles.has(r.role) || !Number.isFinite(r.score) || r.score<0 || r.score>1 ||
        !Number.isSafeInteger(r.startLine) || !Number.isSafeInteger(r.endLine) ||
        r.startLine<1 || r.endLine<r.startLine || r.endLine-r.startLine>=400 ||
        selected.some(x=>x.path===r.path && x.startLine<=r.endLine && r.startLine<=x.endLine)) return;
    const lines=file.text.split(/(?<=\n)/u);
    if (r.endLine>lines.length) return;
    const raw=lines.slice(r.startLine-1,r.endLine).join('');
    remaining-=Buffer.byteLength(raw);
    if (remaining<0) return;
    selected.push({path:r.path,revision:r.revision,startLine:r.startLine,endLine:r.endLine,
      text:raw.replaceAll('\r\n','\n').replace(/\n$/u,'')});
  }
  function batch(selected){
  const [{path,startLine,endLine},...rest]=selected;
  const args={path,startLine,endLine};
  if (rest.length) args.also=rest.map(r=>r.path+':'+r.startLine+'-'+r.endLine);
  return {args, backend:answer.backend, count:selected.length, matches(result) {
    const spans=visibleEditSpans(result);
    return spans.length===selected.length && selected.every(r=>spans.some(s=>
      s.path===r.path && s.revision===r.revision && s.startLine===r.startLine &&
      s.endLine===r.endLine && s.text===r.text));
  }};
}

  const batches=split>0&&split<selected.length?[batch(selected.slice(0,split)),batch(selected.slice(split))]:
    (maxBytes-remaining>3000||selected.some(r=>r.role==='import'))&&selected.length>1&&selected.length<=5
    ? [batch(selected.slice(0,1)),batch(selected.slice(1))]
    : selected.length<=5?[batch(selected)]:[batch(selected.slice(0,3)),batch(selected.slice(3))];
  return {...batches[0],count:selected.length,batches,bytes:maxBytes-remaining,budget:{maxBytes,maxRanges}};
}

import {focusPlan} from '../core-071/focus.mjs';
export async function collect070(bridge,task,sources,targets,signal,writable,diagnostic={}) {
  const limits=contextBudget(task,targets,sources);
  if(writable?.size)limits.maxRanges=Math.min(limits.maxRanges,writable.size>1?4:3);
  signal.throwIfAborted();
  let timer,abort;
  try {
    const stop=new Promise(resolve=>{
      abort=()=>resolve(null);
      signal.addEventListener('abort',abort,{once:true});
      timer=setTimeout(abort,1500);
    });
    // Heuristic symbols are optional hints, not user-mandated seeds.
    // Ask again with a narrower hint only on explicit native abstention.
    const plans=[targets];
    if(targets.length>1)plans.push(targets.slice(0,1));
    if(targets.length)plans.push([]);
    for(const hints of plans){
      const result=await Promise.race([stop,bridge.collect({task,sources,targets:hints,...limits})]);
      signal.throwIfAborted();
      if(!result||result.backend==='unavailable'){diagnostic.reason=result?'unavailable':'timeout';return}
      if(result.backend==='rust'&&result.abstained===true){diagnostic.abstentions=(diagnostic.abstentions??0)+1;continue}
      const plan=validatePlan(result,sources,limits);
      if(!plan){diagnostic.reason='invalid-plan';return}
      const focus=result.backend==='rust'&&focusPlan(result,sources,writable);
      if(focus){
        const next=validatePlan(focus.answer,sources,focus.limits,focus.split);
        if(next){diagnostic.focused=true;return next}
      }
      return plan;
    }
    diagnostic.reason='abstained';
  } catch {
    diagnostic.reason='collector-failed';
    signal.throwIfAborted();
    return undefined;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort',abort);
  }
}
