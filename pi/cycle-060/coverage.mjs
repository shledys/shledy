// The index supplies coordinates only. A matching revision and visible lines
// are required before evidence can influence a preflight decision.
const id=/^[A-Za-z_]\w{2,80}$/;
const feedback=/причин[ауые]? отказ|сообщени[ея] об ошиб|reason for|rejection reason|show .{0,30}(?:failure|error|reason)/iu;
const rules=[
 ['feedback',feedback,/\b(reason|error|message|status|failure)\b|_(?:status|error|message)\b|(?:status|error)_/i],
 ['once',/дважды|удваива|один раз|ровно раз|duplicate|only once|same frame/iu,/frame|pending|handled|processed|once|already|duplicate|guard|in_progress/i],
 ['reset',/сброс|восстанов|очист|следующ|reset|restore|clear/iu,/reset|clear|restore|= (?:false|null|0|""|-1)\b/i],
 ['late',/отложенн|запоздал|stale|delayed/iu,/active|alive|generation|epoch|valid|current|token/i],
];
export function obligations(task){
  return rules.filter(([,pattern])=>pattern.test(task)).map(([name])=>name);
}
function one(items){return items?.length===1?items[0]:null}
function current(site,view){
  const f=view?.get(site.file.path);
  return !!f&&!f.bad&&f.revision===site.file.revision&&f.rows.has(site.line);
}
function definitions(idx,name,path){
  const defs=(idx.names.get(name)??[]).filter(x=>x.kind==='def');
  return one(defs.filter(x=>x.file.path===path))??one(defs);
}
function route(idx,signal){
  if(!id.test(signal))return;
  const link=one(idx.names.get(signal)?.filter(x=>x.kind==='connect'&&x.handler));
  if(!link||!id.test(link.handler))return;
  const handler=definitions(idx,link.handler,link.file.path);
  if(!handler)return;
  for(const call of idx.owned.get(handler.file.path+'#'+handler.name)??[]){
    if(call.kind!=='call'||!call.standalone||!id.test(call.name))continue;
    const target=definitions(idx,call.name,handler.file.path);
    if(target?.returnsStatus&&call.line<=handler.end)return {signal,link,handler,call,target};
  }
}
export function analyze(idx,view,task){
  const required=obligations(task),seen=new Map(),emitters=new Set(),covered=new Set();
  if(!idx||!view)return {required,covered};
  for(const [path,f] of view){
    const file=idx.files.get(path);
    if(f.bad||!file||file.revision!==f.revision)continue;
    for(const s of file.sites){
      if(!f.rows.has(s.line))continue;
      if(s.kind==='emit'||s.kind==='connect')emitters.add(s.name);
      if(!s.owner||s.kind!=='call'||!id.test(s.name)||!/(?:reset|clear|restore|update|set_|refresh|sync|disable|hide|release)/i.test(s.name))continue;
      const def=definitions(idx,s.name,path);
      if(!def||!current(def,view))continue;
      const k=def.file.path+'#'+s.name;
      if(!seen.has(k))seen.set(k,new Set());
      seen.get(k).add(path+'#'+s.owner);
    }
    for(const row of f.rows.values()){
      if(/^\s*(?:#|\/\/)/.test(row))continue;
      for(const [key,,pattern] of rules)if(required.includes(key)&&pattern.test(row))covered.add(key);
    }
  }
  let flow;
  if(required.includes('feedback')){
    for(const signal of emitters){
      flow=route(idx,signal);
      if(flow)break;
    }
  }
  const shared=[...seen].find(([,owners])=>owners.size>=2)?.[0].split('#').at(-1);
  return {flow,shared,required,covered,owner:lifecycleOwner(idx,view,task)};
}
export function planFlow(flow,view){
  if(!flow)return;
  const ranges=[];
  for(const [s,end,role] of [[flow.handler,flow.call.line,'handler'],[flow.target,Math.min(flow.target.line+10,flow.target.end),'decision']]){
    const f=view?.get(s.file.path);
    if(f&&(f.bad||s.file.revision!==f.revision))return;
    if(end<s.line||end-s.line>15)return;
    let lo=s.line;
    while(lo<=end&&f?.rows.has(lo))lo++;
    if(lo>end)continue;
    const cost=s.file.cost.slice(lo,end+1).reduce((a,b)=>a+b,0);
    if(cost>1350)continue;
    ranges.push({path:s.file.path,revision:s.file.revision,lo,hi:end,role});
  }
  if(!ranges.length)return;
  const [a,b]=ranges;
  if(b&&a.path===b.path&&a.lo<=b.hi&&b.lo<=a.hi)return;
  return {ranges,roles:ranges.map(x=>x.role),args:{path:a.path,startLine:a.lo,endLine:a.hi,...b&&{also:[b.path+':'+b.lo+'-'+b.hi]}}};
}
export function note(state,view){
  const {flow,shared}=state;
  if(flow&&current(flow.call,view)&&current(flow.target,view))
    return ' Visible handler '+flow.handler.name+' discards '+flow.target.name+' result. Propagate the actual failure to the caller, preserve it through refresh and clear on reopen. Local prechecks may be stale.';
  if(state.required.includes('feedback')&&!flow)return ' Locate the authoritative response, including failures after validation.';
  if(state.owner&&current(state.owner.s,view)){
    const {s,fields}=state.owner;
    return ' Lifecycle entry '+s.name+'@'+s.line+' owns local state. Handle independent entry without registration.'+(fields.length?' Check stale fields: '+fields.join(', ')+'.':'');
  }
  if(shared&&!state.required.length)return ' Existing helper '+shared+' is already called from multiple paths. Preserve covered behavior. Only patch a demonstrated gap; if none, cite the relevant lines and stop.';
  return '';
}
// Check proposed changes separately from existing evidence. Lexical hits
// are leads only; they never certify a fix or exempt it from safety review.
export function assess(state,view,edits){
  const entries=edits.flatMap(c=>c.args.files??[c.args]);
  const ops=entries.flatMap(e=>e.ops??[]);
  const text=ops.map(x=>x.text??x.replace??'').join('\n');
  const missing=state.required.filter(key=>!rules.find(r=>r[0]===key)[2].test(text)&&!state.covered.has(key));
  const f=state.flow;
  const owner=state.owner?.s;
  if(owner&&current(owner,view)&&entries.some(e=>e.path===owner.file.path)&&
     /(?:func|def)\s+\w*(?:reset|clear|restart)\w*\s*\(/i.test(text)&&
     !entries.some(e=>e.path===owner.file.path&&e.ops?.some(op=>{
       const at=op.at??op.after??op.start;
       return at>=owner.line&&at<=owner.end;
     }))){
    return {missing,issue:'New reset helper is not wired into the visible lifecycle entry '+owner.name+'. Check independent callers. Retry the complete edit.'};
  }
  if(f&&current(f.call,view)&&current(f.target,view)&&entries.length&&
    entries.every(e=>e.path!==f.call.file.path&&e.path!==f.target.file.path)&&
    /(?:label|message|status)/i.test(text)&&!/(?:connect|await|result|reason|response|callback|signal|error_received)/i.test(text)&&
    !text.includes(f.target.name)){
    return {missing,issue:'The patch only changes local feedback. '+note(state,view)+' Retry the complete edit with the authoritative result path.'};
  }
  return {missing};
}

// Independently invoked lifecycle hooks often own per-instance fields.
// Prefer those with real writes instead of similarly named forwarding wrappers.
export function lifecycleOwner(idx,view,task){
  if(!idx||!/(?:рестарт|restart|сброс|reset)/iu.test(task))return;
  const candidates=[];
  for(const [path,f] of view??[]){
    const file=idx.files.get(path);
    if(!file||f.bad||file.revision!==f.revision)continue;
    const fields=file.sites.filter(x=>x.kind==='field'&&/(?:position|pos|location|site|last_|timer|cooldown)/i.test(x.name));
    if(fields.length<2)continue;
    for(const s of file.sites){
      if(s.kind!=='def'||!id.test(s.name)||!/(?:^|_)(?:on_)?(?:\w+_)?(?:start|restart|reset|respawn|begin)(?:_|$)/i.test(s.name))continue;
      const own=idx.owned.get(path+'#'+s.name)??[];
      const writes=own.filter(x=>x.kind==='write');
      if(writes.length<3)continue;
      const stale=fields.filter(x=>!writes.some(w=>w.name===x.name));
      if(!stale.length)continue;
      const score=Math.min(writes.length,10)+Math.min(stale.length,5)+Number(/^_?on_/i.test(s.name))*5;
      candidates.push({s,score,fields:stale.filter(x=>current(x,view)).map(x=>x.name).filter(x=>id.test(x)).slice(0,4)});
    }
  }
  return candidates.sort((a,b)=>b.score-a.score)[0];
}
export function planOwner(owner,view){
  if(!owner)return;
  const {s}=owner;
  const lo=s.line,hi=Math.min(s.end,lo+12),path=s.file.path;
  if(hi<=lo||s.file.cost.slice(lo,hi+1).reduce((a,b)=>a+b,0)>1500)return;
  const f=view.get(path);
  if(!f||f.bad||f.revision!==s.file.revision||Array.from({length:hi-lo+1},(_,i)=>lo+i).every(n=>f.rows.has(n)))return;
  return {ranges:[{path,lo,hi,revision:s.file.revision}],roles:['lifecycle'],args:{path,startLine:lo,endLine:hi}};
}

// For weak native ranking, supply short definitions from the existing menu.
// The normal read tool is the sole source of text and revision evidence.
export function seedPacket(idx,choices){
  if(!idx)return;
  const parts=[];
  let left=2450;
  for(const t of choices?.slice(0,5)??[]){
    const file=idx.files.get(t.path);
    if(!file||!id.test(t.symbol))continue;
    const def=definitions(idx,t.symbol,t.path);
    if(!def||def.file!==file||def.line!==t.line||def.end<=t.line||def.end-t.line>18)continue;
    if(parts.some(x=>x.path===t.path&&x.startLine===t.line))continue;
    const cost=file.cost.slice(def.line,def.end+1).reduce((a,b)=>a+b,0)+140;
    if(cost>left)continue;
    parts.push({path:t.path,startLine:t.line,endLine:def.end});
    left-=cost;
    if(parts.length===3)break;
  }
  const [first,...rest]=parts;
  if(first)return {...first,...rest.length&&{also:rest.map(x=>x.path+':'+x.startLine+'-'+x.endLine)}};
}
