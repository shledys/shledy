import {lstat,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import type {JsonObject,ToolCall,ToolResult,Workspace} from '../contracts/index.js';
import {SymbolCatalog} from './catalog.js';
import {checkedRoot,reject,validateRelative} from '../workspace/policy.js';
import {stage16Inspect} from '../tools/stage16-files.js';
import {type FileSymbols,type Site} from './project-symbols.js';

type Hit=Site&{path:string;score:number;hop?:boolean};
const words=(s:string)=>s.replace(/([a-z0-9])([A-Z])/g,'$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const definition=(s:Site)=>['def','field','signal','type'].includes(s.kind);
const compare=(a:Hit,b:Hit)=>b.score-a.score||(a.path<b.path?-1:a.path>b.path?1:a.line-b.line);
const lifecycle=new Set(['_ready','_process','_physics_process','_init','_input','_unhandled_input','_enter_tree','_exit_tree']);
const prefixMatch=(term:string,tok:string)=>{
  if(term.length<4||tok.length<4)return false;
  if(tok.startsWith(term)||term.startsWith(tok))return true;
  return term.length>=6&&tok.length>=6&&term.slice(0,5)===tok.slice(0,5);
};

function rank(files:Map<string,FileSymbols>,query:string,limit:number){
  const terms=[...new Set(words(query))];
  const hits:Hit[]=[];
  const definitions=new Map<string,Hit[]>();
  const calls=new Map<string,Site[]>();
  const callers=new Map<string,Hit[]>();
  const signalSites=new Map<string,Hit[]>();
  const handlerConnects=new Map<string,Hit[]>();
  const pushMap=<T>(m:Map<string,T[]>,k:string,v:T)=>{
    let list=m.get(k);
    if(!list)m.set(k,list=[]);
    list.push(v);
  };
  for(const [path,file] of files){
    const parts=new Set(words(path));
    const baseName=path.slice(path.lastIndexOf('/')+1).replace(/\.[^.]+$/u,'');
    const stemWords=words(baseName);
    const stemSet=new Set(stemWords);
    const pathScore=terms.filter(t=>parts.has(t)).length;
    const stemExact=terms.filter(t=>stemSet.has(t)).length;
    const stemPrefix=terms.filter(t=>!stemSet.has(t)&&stemWords.some(w=>prefixMatch(t,w))).length;
    for(const site of file.sites){
      const tokens=words(site.name);
      const tokenSet=new Set(tokens);
      const count=terms.filter(t=>tokenSet.has(t)).length;
      const prefixCount=terms.filter(t=>!tokenSet.has(t)&&tokens.some(tok=>prefixMatch(t,tok))).length;
      const exact=site.name===query?2:site.name.toLowerCase()===query.toLowerCase()?1:0;
      const score=exact*1000+count*100+prefixCount*55+stemExact*35+stemPrefix*18+pathScore*8+
        (definition(site)?25:0)+(site.kind==='def'||site.kind==='connect'?5:0);
      const hit={...site,path,score};
      if(definition(site)){
        pushMap(definitions,site.name,hit);
      }else if(site.owner){
        pushMap(calls,path+'\n'+site.owner,site);
      }
      if(site.kind==='call')pushMap(callers,site.name,hit);
      if(site.kind==='signal'||site.kind==='emit'||site.kind==='connect'){
        pushMap(signalSites,site.name,hit);
        if(site.kind==='connect'&&site.handler)pushMap(handlerConnects,site.handler,hit);
      }
      if(exact||count||prefixCount||(pathScore||stemPrefix)&&definition(site))hits.push(hit);
    }
  }
  hits.sort(compare);
  // Keep direct results first. A single hop from the top-2 direct hits exposes
  // outgoing/incoming calls and Godot signal edges without expanding cycles.
  const hopSeedable=(h:Hit)=>h.kind==='def'||h.kind==='signal'||h.kind==='emit'||h.kind==='connect'||h.kind==='call';
  const seeds:Hit[]=[];
  const seedPaths=new Set<string>();
  for(const h of hits){
    if(!hopSeedable(h)||seedPaths.has(h.path))continue;
    seedPaths.add(h.path);seeds.push(h);
    if(seeds.length===2)break;
  }
  if(seeds.length<2){
    const seedKeys=new Set(seeds.map(h=>h.path+'\n'+h.name));
    for(const h of hits){
      if(!hopSeedable(h))continue;
      const k=h.path+'\n'+h.name;
      if(seedKeys.has(k))continue;
      seedKeys.add(k);seeds.push(h);
      if(seeds.length===2)break;
    }
  }
  if(seeds.length){
    const hopHits:Hit[]=[];
    const addHop=(seed:Hit,target:Hit,penalty=60)=>{
      if(target.path===seed.path&&target.line===seed.line&&target.name===seed.name)return;
      const hopPenalty=target.path===seed.path?penalty+20:penalty;
      hopHits.push({...target,score:seed.score-hopPenalty,hop:true});
    };
    const addDefs=(seed:Hit,name:string)=>{
      const ds=definitions.get(name);
      if(!ds||ds.length>8)return;
      for(const d of ds)addHop(seed,d);
    };
    const addSignal=(seed:Hit,name:string)=>{
      const ss=signalSites.get(name);
      if(!ss||ss.length>12)return;
      for(const s of ss){
        addHop(seed,s);
        if(s.kind==='connect'&&s.handler)addDefs(seed,s.handler);
      }
    };
    for(const seed of seeds){
      if(seed.kind==='def'){
        for(const edge of calls.get(seed.path+'\n'+seed.name)??[]){
          if(edge.kind==='call')addDefs(seed,edge.name);
          else if(edge.kind==='emit'||edge.kind==='connect'){
            addSignal(seed,edge.name);
            if(edge.handler)addDefs(seed,edge.handler);
          }
        }
        if(!lifecycle.has(seed.name)){
          const cs=callers.get(seed.name);
          if(cs&&cs.length<=12)for(const c of cs)addHop(seed,c);
        }
        const hs=handlerConnects.get(seed.name);
        if(hs&&hs.length<=8){
          for(const conn of hs){
            addHop(seed,conn);
            addSignal(seed,conn.name);
          }
        }
      }else if(seed.kind==='signal'||seed.kind==='emit'||seed.kind==='connect'){
        addSignal(seed,seed.name);
      }else if(seed.kind==='call'){
        addDefs(seed,seed.name);
      }
    }
    if(hopHits.length){
      hits.push(...hopHits);
      hits.sort(compare);
    }
  }
  const chosen:Hit[]=[],overflow:Hit[]=[],seen=new Set<string>(),perFile=new Map<string,number>();
  const maxPerFile=Math.max(2,Math.min(3,Math.ceil(limit/4)));
  for(const h of hits){
    const key=h.path+'\n'+h.line+'\n'+h.name;
    if(seen.has(key))continue;
    seen.add(key);
    const n=perFile.get(h.path)??0;
    if(n>=maxPerFile){overflow.push(h);continue;}
    perFile.set(h.path,n+1);
    chosen.push(h);
    if(chosen.length===limit)return {chosen,more:true};
  }
  for(const h of overflow){
    if(chosen.length===limit)return {chosen,more:true};
    chosen.push(h);
  }
  return {chosen,more:false};
}

export class ProjectMap {
  private catalog=new SymbolCatalog();
  clear(){this.catalog.clear();}
  async lookup(w:Workspace,call:ToolCall,signal?:AbortSignal):Promise<ToolResult>{
    const {map,path:scopePath,limit=10,context}=call.args;
    if(typeof map!=='string'||map.length>120||!/^[\p{L}\p{N}_$ .,;:()|]+$/u.test(map)||!words(map).length||
      typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>40||
      context!==undefined&&(typeof context!=='number'||!Number.isInteger(context)||context<0||context>12)||
      scopePath!==undefined&&typeof scopePath!=='string'||
      Object.keys(call.args).some(k=>!['map','path','limit','context'].includes(k)))
      reject('INVALID_ARGUMENT','Use {map:"identifier or code keywords",path?,limit?:1..40,context?:0..12}.');
    signal?.throwIfAborted();
    let filter:string|undefined;
    if(scopePath!==undefined&&scopePath!=='.'){
      filter=validateRelative(scopePath);
      const root=await checkedRoot(w.root);
      let at=root;
      for(const part of filter.split('/')){
        at=join(at,part);
        const st=await lstat(at);
        const real=await realpath(at);
        const same=process.platform==='win32'?real.toLowerCase()===at.toLowerCase():real===at;
        if(st.isSymbolicLink()||!same)reject('PATH_DENIED','Search path may not traverse a link or junction.');
      }
    }
    const {files,sites,rebuilt,partial:incomplete}=await this.catalog.snapshot(w,signal);
    let partial=incomplete;
    const scoped=filter?new Map([...files].filter(([p])=>p===filter||p.startsWith(filter+'/'))):files;
    const {chosen,more}=rank(scoped,map.trim(),limit);
    const lines=['Map candidates (navigation only):'];
    const anchors:Hit[]=[];
    for(const h of chosen){
      const line=JSON.stringify(h.path)+':'+h.line+' '+h.kind+' '+h.name+(h.owner?' in '+h.owner:'')+(h.handler?' -> '+h.handler:'');
      if(Buffer.byteLength(lines.join('\n')+'\n'+line)>2000){partial=true;break;}
      lines.push(line);anchors.push(h);
    }
    if(!anchors.length)lines.push('No candidates. Try other code terms or literal search.');
    if(partial||more)lines.push('Partial results.');
    const info={files:scoped.size,rebuilt,sites,partial:partial||more,hits:anchors.length};
    const output=lines.join('\n');
    // The map itself has no evidence, revisions or source rows. Requested
    // excerpts must pass a fresh, pinned, concrete inspection, even on a hit.
    if(context===undefined||!anchors.length)
      return {callId:call.callId,status:'ok',complete:false,evidence:[],output,data:{projectMap:info}};
    const picks=new Map<string,{path:string;revision:string;ranges:{startLine:number;endLine:number}[];context:number}>();
    const mapCtx=anchors.length>=4?Math.min(context,1):Math.min(context,2);
    for(const h of anchors){
      const file=files.get(h.path)!;
      const startLine=Math.max(1,h.line-mapCtx),endLine=Math.min(file.lines,h.line+mapCtx);
      const existing=picks.get(h.path);
      if(!existing){
        if(picks.size===3)continue;
        picks.set(h.path,{path:h.path,revision:file.revision,ranges:[{startLine,endLine}],context:0});
      }else if(!h.hop){
        const overlap=existing.ranges.find(r=>startLine<=r.endLine+1&&endLine>=r.startLine-1);
        if(overlap){overlap.startLine=Math.min(overlap.startLine,startLine);overlap.endLine=Math.max(overlap.endLine,endLine);}
        else if(existing.ranges.length<2)existing.ranges.push({startLine,endLine});
      }
    }
    const [first,...also]=[...picks.values()];
    const r=await stage16Inspect({...call,args:{...first,...(also.length?{also}:{})}},w,signal,undefined,true);
    if(r.status!=='ok')return r;
    const isCovered=(h:Hit)=>{
      const pick=picks.get(h.path);
      return Boolean(pick&&pick.ranges.some(rg=>h.line>=rg.startLine&&h.line<=rg.endLine));
    };
    const extraLines=['Map candidates (navigation only):'];
    let extraCount=0;
    for(const h of anchors){
      if(isCovered(h))continue;
      const line=JSON.stringify(h.path)+':'+h.line+' '+h.kind+' '+h.name+(h.owner?' in '+h.owner:'')+(h.handler?' -> '+h.handler:'');
      if(Buffer.byteLength(extraLines.join('\n')+'\n'+line)>900)break;
      extraLines.push(line);
      extraCount++;
    }
    const tail=extraCount?'\n'+extraLines.join('\n'):'';
    const combined=r.output+tail;
    return {...r,output:Buffer.byteLength(combined)<=12288?combined:r.output,data:{...r.data,projectMap:info}};
  }
}
