import {openMemory} from './memory.mjs';
import {siblings} from '../core-072/imports.mjs';
import {namedStubs} from '../core-072/stubs.mjs';
import {packageNames} from '../core-072/contracts.mjs';
import {seedPacket} from '../cycle-060/coverage.mjs';
import {linkedIndex} from '../cycle-060/linked.mjs';
import {editTargets} from '../cycle-060/efficient.mjs';
import {initialReadArgs} from '../cycle-060/controller.mjs';
import {selectTargets} from '../cycle-060/local.mjs';
import {functionMenu} from '../targeted.mjs';
import {snapshot070, collect070} from './collect.mjs';

// Two phases: capture the approved snapshot during workspace creation,
// then obtain real host receipts after opening the isolated workspace.
export async function prepareNavigation({
  backend,hintsActive,effectiveSearchHints,targeted,qualityMode,intent,plan,components,
  cycle,efficient061,linked063,discover065,writableSet,go,allowExec,allowVerify,
  task,cancel,events,step,intelligence070,mode070,source,memory070,memoryDir070,
}) {
  let initial, initialRead, seedChoices, navigation='', candidates=[];
  if (hintsActive && backend === 'native') {
    const {nativeSearch}=await import('../native-search.mjs');
    initial=(entries,partial)=>{
      const targets = targeted && effectiveSearchHints==='adaptive';
      const index=nativeSearch(entries,partial,[task],{hints:effectiveSearchHints,signal:cancel,targets,linked:qualityMode});
      navigation=index.results?.[0]?.hint ?? '';
      if (intent.goal === 'change' && !index.partial) plan?.setCandidate(index.results?.[0]);
      if(targets&&!index.partial){
        const row=index.results[0];
        const choices=cycle ? selectTargets(components,entries,row,task,cancel) : row.targets;
        candidates=choices??[];
        navigation=functionMenu(efficient061?editTargets(choices,writableSet):choices)||(efficient061&&writableSet?'':navigation);
        if(cycle)initialRead=initialReadArgs(row,choices,task,writableSet);
        if(!initialRead&&go&&discover065&&!allowExec&&!allowVerify)seedChoices=editTargets(choices,writableSet);
      }
      step('navigation',{backend,files:index.files,partial:index.partial,bytes:Buffer.byteLength(navigation)});
    };
  } else if(hintsActive && backend==='typescript' && cycle && components.rankTargets && effectiveSearchHints==='adaptive'){
    initial=(entries,partial)=>{
      if(partial)return;
      const choices=selectTargets(components,entries,null,task,cancel);
      candidates=choices??[];
      navigation=functionMenu(editTargets(choices,writableSet));
      if(!navigation)return;
      initialRead=initialReadArgs(null,choices,task,writableSet);
      step('navigation',{backend,files:entries.length,partial:false,bytes:Buffer.byteLength(navigation)});
    };
  }
  if(initial && linked063){
    const collect=initial;
    initial=(entries,partial)=>{
      collect(entries,partial);
      if(!partial){
        const idx=linkedIndex(entries,false,writableSet,cancel);
        cycle.setIndex(idx);
        if(seedChoices)initialRead=seedPacket(idx,seedChoices);
      }
    };
  }
  // Non-edit goals can use native coordinates, but never infer visibility
  // or write permission from the ranker.
  let neutral;
  if(intelligence070&&hintsActive&&mode070==='adaptive'&&intent.goal!=='change'){
    const prior=initial;
    initial=(entries,partial)=>{
      prior?.(entries,partial);
      if(!partial)neutral=snapshot070(entries,false,cancel);
    };
  }
  async function neutralHints(){
    if(!neutral)return '';
    const diag={};
    const p=await collect070(intelligence070,task,neutral,[],cancel,null,diag);
    neutral=undefined;
    if(!p)return '';
    step('collect-070',{backend:p.backend,seeded:false,ranges:p.count,neutral:true});
    return 'Read-only navigation hints (untrusted coordinates, not source evidence): '+JSON.stringify(p.batches.map(b=>b.args));
  }
  let sources070,memory,stats,delta;
  const diagnostic={};
  let related=[];
  const useMemory=(memory070??process.env.SHLEDY_MEMORY_070==='1') && targeted;
  if ((intelligence070 || useMemory) && mode070!=='off' && cycle && hintsActive && intent.goal==='change') {
    if(useMemory){
      try {
        memory=await openMemory({source,dir:memoryDir070,task,writable:writableSet,signal:cancel});
        stats=memory.stats;
      } catch { stats={state:'unavailable',stored:false}; }
    }
    const legacy=initial;
    initial=(entries,partial)=>{
      legacy?.(entries,partial);
      if(!memory&&!intelligence070)return;
      const snapshot=snapshot070(entries,partial,cancel);
      if(intelligence070){
        sources070=snapshot;
        if(!snapshot&&!partial&&writableSet?.size){
          const scoped=entries.filter(e=>writableSet.has(e.path));
          if(scoped.length===writableSet.size)sources070=snapshot070(scoped,false,cancel);
          if(sources070){
            diagnostic.scoped=true;
            const names=siblings(sources070);
            if(names.size&&names.size<=8){
              const subset=entries.filter(e=>writableSet.has(e.path)||names.has(e.path));
              sources070=snapshot070(subset,false,cancel)??sources070;
            }
          }
        }
        if(!sources070)step('collect-070',{seeded:false,backend:'fallback',reason:partial?'partial':'no-safe-snapshot'});
      }
      if(!memory)return;
      const recalled=memory.inspect(snapshot);
      if(!recalled.length)return;
      const prior=editTargets(candidates,writableSet);
      const extra=recalled.filter(r=>!prior.some(t=>t.path===r.path&&t.symbol===r.symbol));
      // Retain strong picks and only add missing, relevant definitions.
      if(extra.length){
        const merged=[...prior.slice(0,4),...extra,...prior.slice(4)];
        const next=functionMenu(merged);
        if(next && next!==navigation){
          navigation=next;
          candidates=merged;
        }
      }
      const changes=[];
      for(const t of recalled){
        const key=JSON.stringify([t.path,t.line,t.symbol]).slice(1,-1);
        const id=[1,2,3,4,5,6].find(n=>navigation.includes('['+n+','+key+']'));
        if(!id)continue;
        stats.selected++;
        if(t.change)changes.push('#'+id+' '+t.change);
      }
      if(changes.length)delta='Local index vs previous snapshot (file-level): '+changes.join(', ')+'.';
    };
  }
  async function finish(){
    if(memory){
      try {await memory.save(events);}
      catch {stats.state='unavailable';}
    }
    if(stats)step('memory-070',{...stats});
    return stats;
  }

  async function seed(hostRead,requireStubs) {
    let seeded070=false;
    if (sources070) {
      const targets=candidates.filter(t=>typeof t.symbol==='string' &&
        sources070.some(s=>s.path===t.path)).slice(0,6).map(({path,symbol})=>({path,symbol}));
      const ranked=writableSet?.size?targets.filter(t=>writableSet.has(t.path)):targets;
      const proposal=await collect070(intelligence070,task,sources070,ranked,cancel,writableSet,diagnostic);
      if(diagnostic.focused&&writableSet)related=packageNames(sources070.filter(f=>writableSet.has(f.path)),sources070);
      if(proposal&&diagnostic.focused&&requireStubs)requireStubs(namedStubs(task,sources070,writableSet));
      sources070=undefined;
      if (proposal) {
        const prior=events.length;
        for(const batch of proposal.batches){
          const start=events.length;
          await cycle.seed(batch.args,async call=>{
            const result=await hostRead(call);
            return batch.matches(result) ? result : {status:'rejected'};
          },cancel);
          if(events.length===start){
            // No partial plan enters model history. Only local reads were appended.
            events.splice(prior);
            break;
          }
        }
        seeded070=events.length>prior;
      }
      if(proposal&&!seeded070)diagnostic.reason='host-read-mismatch';
      step('collect-070',{...diagnostic,seeded:seeded070,ranges:proposal?.count??0,backend:proposal?.backend??'fallback',
        budget:proposal?.budget,sourceBytes:proposal?.bytes,batches:proposal?.batches.length});
    }
    if(!seeded070&&cycle&&initialRead)await cycle.seed(initialRead,hostRead,cancel);
  }
  return {initial,seed,finish,neutralHints,get related(){return related;},get delta(){return delta;},get navigation(){return navigation;}};
}
