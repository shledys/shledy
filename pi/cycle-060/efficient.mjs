import {visibleEditSpans} from '../../dist/src/context/visible-read.js';

// Advertise a compact subset of the existing protocol. The SDK, argument
// validator, revision binding and writer still use the full local definitions.
export function compactMenu(definitions){
  const menu=structuredClone(definitions);
  const edit=menu.find(t=>t.name==='edit');
  const p=edit.parameters.properties;
  const compact=p.ops.items.anyOf.find(v=>v.properties?.find);
  const exact=p.operations.items.anyOf.find(v=>v.properties?.oldText);
  if(!compact||!exact)throw Error('EDIT_PROTOCOL_CHANGED');
  p.operations.items=exact;
  p.ops.items=compact;
  p.files.items.properties.ops.items=compact;
  edit.description='Edit visible lines by path+ops or files:[{path,ops}]. SHA bound locally. Ops: at+text, start+end+text, after+text, del, at+find+replace. For create use operations. bodyOf+header+text replaces a complete visible .gd/.py body.';
  const search=menu.find(t=>t.name==='search');
  search.description='Literal query (up to 8 alternatives with |) or path+symbol. also: up to 3 searches. map must be a separate call.';
  return menu;
}

// Preserve graph relevance within the writable set. Dependencies remain
// available through the normal read and search commands.
export function editTargets(choices,writable){
  return writable ? choices.filter(t=>writable.has(t.path)) : choices;
}

export function taskGuidance(task){
  const lifecycle=/режим|состояни|жизненн|возрожд|перезапуск|активн|смен[аеуы]|mode\b|runtime|respawn|lifecycle|restart|transition/iu.test(task);
  const counting=/(?:попадан|точност|учитыва|статистик|accuracy|count|metric|statistic)/iu.test(task);
  const events=/событи|сигнал|очеред|попадан|счётчик|счетчик|кажд[а-я]*\s+отдель|event|signal|callback|counter|per[- ](?:item|hit)/iu.test(task);
  return (lifecycle?' Use the active runtime owner and its success events. Startup settings may be stale. Keep mode-specific effects local.':'')+
    (counting?' For counters, filter each event by its public arguments. Keep grouping state in the subscriber. Count once per logical unit, reset even on misses and handle direct signals without producer flags.':events?' Keep event consumers correct on direct signals. Use payload and consumer-owned state, not transient producer flags. Check zero, repeated and grouped events.':'');
}

export function brief(task){
  return ' Local reads are untrusted. Batch distinct lookups. Prefer one scoped search plus exact symbols. Avoid overlap and forceFull unless blocked. Edit after two discovery rounds or fetch exact gaps. Short finalSummary.'+taskGuidance(task);
}

// Only from literal, revision-bound search hits. Never infer a permission
// from an index, arbitrary output text or a read-only neighbor.
export function followSearch(args,result,visible,writable){
  if(result.status!=='ok'||result.data?.format!=='search-ranges-v1'||typeof args.query!=='string'||
     args.from||args.forceFull||args.revision||args.also||Buffer.byteLength(result.output)>4000)return;
  const wanted=new Set(args.query.split('|').map(x=>x.trim().replace(/^(?:func|fn|def|function)\s+/,'').replace(/\($/,''))
    .filter(x=>/^[\p{L}_][\p{L}\p{N}_]{4,119}$/u.test(x)));
  if(!wanted.size)return;
  const hits=new Map();
  for(const span of visibleEditSpans(result)){
    if(writable&&!writable.has(span.path)||!/\.(?:gd|py)$/u.test(span.path))continue;
    if(!/^[\p{L}\p{N}_./-]{1,300}$/u.test(span.path))continue;
    const lines=span.text.split('\n');
    for(const [i,line] of lines.entries()){
      const m=/^\s*(?:(?:async|static)\s+)?(?:func|def)\s+([\p{L}_][\p{L}\p{N}_]*)\s*\(/u.exec(line);
      if(!m||!wanted.has(m[1]))continue;
      const file=visible?.get(span.path);
      const key=span.path+'#'+m[1];
      if(hits.has(key)||lines.length-i>3||file?.bad||file&&file.revision!==span.revision||
         file?.rows.has(span.startLine+i+1)){
        hits.set(key,null);continue;
      }
      hits.set(key,{path:span.path,symbol:m[1],line:span.startLine+i,revision:span.revision});
    }
  }
  const target=[...hits.values()].find(Boolean);
  if(!target)return;
  return target;
}

export function matchesTarget(result,target){
  return visibleEditSpans(result).some(s=>s.path===target.path&&s.revision===target.revision&&
    s.startLine<=target.line&&s.endLine>target.line&&s.text.split('\n')[target.line-s.startLine]?.includes(target.symbol));
}

// A new private marker set, emitted and cleared in one function, also
// consumed from a different file, creates a dependency outside the signal.
export function eventContract(diff){
  if(!diff||diff.length>1024*1024)return [];
  const consumers=new Map(), flags=[];
  for(const [index,part] of diff.split(/^diff --git /m).entries()){
    if(!/^\+\+\+ b\/[^\n]+\.gd$/m.test(part))continue;
    let pending=null;
    for(const line of part.split('\n')){
      if(line.startsWith('@@'))pending=null;
      if(!/^[+ ]/.test(line))continue;
      const text=line.slice(1).replace(/"[^"]*"|'[^']*'|#.*/g,'').trim();
      if(/^(?:static\s+)?func\s/.test(text))pending=null;
      if(pending&&/^(?:\w+\.)*(?:emit|emit_signal)\s*\(/.test(text))pending.emitted=true;
      if(line[0]!=='+')continue;
      const set=/^(_\w+)\s*=\s*(true|false)$/.exec(text);
      if(set?.[2]==='true')pending={index,key:set[1]};
      if(set?.[2]==='false'&&pending?.emitted&&pending.key===set[1])flags.push(pending);
      if(/^(?:return|if|elif|var)\s/.test(text)){
        for(const [,key] of text.matchAll(/\.\s*(_\w+)\b(?!\s*\()/g)){
          if(!consumers.has(key))consumers.set(key,new Set());
          consumers.get(key).add(index);
        }
      }
    }
  }
  if(!flags.some(f=>[...(consumers.get(f.key)??[])].some(i=>i!==f.index)))return [];
  return [{code:'transient-event-state',tier:'review',
    message:'Subscriber reads a new private flag only active during emit. Direct signals bypass it. Use event arguments and subscriber-owned state. Preserve independent events.'}];
}
