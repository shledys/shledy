import {excerpt} from './diagnose.mjs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';

const exe=fileURLToPath(new URL('../../native/intelligence-r04/target/release/shledy-intelligence-r04'+(process.platform==='win32'?'.exe':''),import.meta.url));
const sha=x=>createHash('sha256').update(x).digest('hex');
export const targets={requests:15,total:200000,output:15000};

export function triage(packet){
  if(!packet.chunks.length)return {backend:'empty',risks:[]};
  try{
    const p=spawnSync(exe,[],{cwd:fileURLToPath(new URL('.',import.meta.url)),windowsHide:true,
      input:JSON.stringify({op:'review027',chunks:packet.chunks})+'\n',encoding:'utf8',timeout:1800,maxBuffer:65536});
    if(p.status!==0)throw Error();
    const data=JSON.parse(p.stdout).ok;
    if(data.count!==packet.chunks.length||!Array.isArray(data.risks)||
      data.risks.some(x=>!Number.isInteger(x.chunk)||!packet.chunks[x.chunk]||typeof x.code!=='string'))throw Error();
    return {backend:'rust',risks:data.risks};
  }catch{return {backend:'unavailable',risks:packet.chunks.map((_,chunk)=>({chunk,code:'unknown'}))};}
}

export function advisers(roles,task,mode,remaining,custom){
  if(custom&&remaining>=5)return roles;
  if(mode!=='build'||remaining<5)return [];
  if(/multi[- ]?file|across|migration|concurren|race condition|нескольк|миграци|параллел/i.test(task)&&remaining>=7)return roles;
  if(/bug|reproduc|regress|failure|investigat|debug|баг|ошиб|воспроиз|регресс|исслед/i.test(task))return roles.slice(1);
  return [];
}

export function spending(rows){
  let total=0,output=0,unknown=0;
  for(const r of rows){
    const u=r.usage;
    if(!Number.isSafeInteger(u?.input_tokens)||!Number.isSafeInteger(u?.output_tokens)){unknown++;continue;}
    output+=u.output_tokens;
    total+=u.input_tokens+u.output_tokens;
  }
  return {requests:rows.length,total,output,unknown,within:unknown?null:rows.length<=targets.requests&&total<=targets.total&&output<=targets.output};
}

export function reviewSelection(packet,local,check,budget){
  const high=new Set(['api','boundary','mask','mutation','lifecycle','unknown']);
  const selected=local.risks.filter(r=>high.has(r.code)||check!=='passed'||packet.chunks[r.chunk].path.split('/').at(-1)?.includes('test'))
    .sort((a,b)=>Number(high.has(b.code))-Number(high.has(a.code)));
  const chunks=[],indexes=[];
  for(const {chunk} of selected){
    const h=packet.chunks[chunk];
    const item={...h,above:h.above.slice(-180),below:h.below.slice(0,180)};
    if(Buffer.byteLength(JSON.stringify([...chunks,item]))>4200)continue;
    chunks.push(item);indexes.push(chunk);
  }
  const skip=!selected.length?'local_only':!chunks.length?'oversize':
    budget.requests>=targets.requests||budget.total>=targets.total-6000||budget.output>=targets.output-800?'budget':null;
  return {chunks,indexes,skip,unresolved:selected.length-chunks.length};
}

// Compare only results still present in the actual outgoing frame. The canonical
// Pi history and edit authorization are never rewritten.
export function compactReads(items,stats){
  const seen=new Map(),calls=new Map(),pages=new Map();
  return items.map(x=>{
    if(x.type==='function_call'){
      let args;
      try{args=JSON.parse(x.arguments);}catch{}
      if(!args||!['project','read','search','grep','read_file','list','find'].includes(x.name)||args.changes){
        seen.clear();pages.clear();calls.clear();
      }else calls.set(x.call_id,{name:x.name,args});
      return x;
    }
    const call=calls.get(x.call_id);
    if(!call||x.type!=='function_call_output'||typeof x.output!=='string'||x.output.length<200)return x;
    const {name,args}=call;
    const key=sha(JSON.stringify([name,args,x.output]));
    let short;
    if(seen.has(key))short='Identical read. See earlier tool result '+seen.get(key)+'.';
    else if(name==='project'&&args.path){
      try{
        const data=JSON.parse(x.output);
        if(data.path===args.path&&Number.isInteger(data.offset)&&typeof data.text==='string'){
          const rows=data.text.split('\n'),page=pages.get(data.path)??new Map();
          let n=0;
          while(n<rows.length&&page.get(data.offset+n)===rows[n])n++;
          if(n)short=JSON.stringify({...data,alreadyShown:[data.offset,data.offset+n-1],offset:data.offset+n,text:rows.slice(n).join('\n')});
          rows.forEach((s,i)=>page.set(data.offset+i,s));
          pages.set(data.path,page);
        }
      }catch{}
    }
    if(short&&short.length<x.output.length){
      stats.repeated++;stats.savedBytes+=Buffer.byteLength(x.output)-Buffer.byteLength(short);
      return {...x,output:short};
    }
    seen.set(key,x.call_id);
    return x;
  });
}

// Compress historical discovery noise only. Never clip source reads, writes,
// the last tool batch, or a result referenced by an identical-read pointer.
export function trimDiscovery(frame,stats){
  const calls=new Map(),candidates=[],protectedIds=new Set();
  let bytes=0,last=-1;
  for(const [i,x] of frame.entries()){
    if(x.type==='function_call'){
      calls.set(x.call_id,x);
      if(frame[i-1]?.type!=='function_call')last=i;
    }
    if(x.type!=='function_call_output'||typeof x.output!=='string')continue;
    bytes+=Buffer.byteLength(x.output);
    const ref=x.output.match(/^Identical read\. See earlier tool result (.+)\.$/);
    if(ref)protectedIds.add(ref[1]);
    const call=calls.get(x.call_id);
    if(call&&x.output.length>2400)candidates.push({x,i,call});
  }
  if(bytes<=26000)return frame;
  const copy=frame.slice();
  for(const {x,i,call} of candidates){
    if(bytes<=26000||i>=last)break;
    if(protectedIds.has(x.call_id))continue;
    let output;
    if(['search','grep','list','find'].includes(call.name))output=excerpt(x.output,1500);
    else if(['host_shell','terminal','verify'].includes(call.name)){
      try{
        const d=JSON.parse(x.output);
        if(d.exitCode!==0||typeof d.output!=='string'||d.output.length<2200)continue;
        output=JSON.stringify({...d,output:excerpt(d.output,1600),truncated:true});
      }catch{continue;}
    }else continue;
    const saved=Buffer.byteLength(x.output)-Buffer.byteLength(output);
    if(saved<=0)continue;
    bytes-=saved;
    stats.savedBytes+=saved;
    stats.shortened=(stats.shortened??0)+1;
    copy[i]={...x,output};
  }
  return copy;
}

// Keep bounded fingerprints, not command strings or console contents.
export function evidenceLog(){
  const lines=new Map(),runs=[];
  return {
    observe(name,raw){
      if(!['terminal','verify','host_shell'].includes(name))return;
      let d;try{d=JSON.parse(raw);}catch{return;}
      if(!d||typeof d.output!=='string'||!Number.isInteger(d.exitCode))return;
      const clean=d.output.replace(/\r/g,'');
      runs.push({name,exit:d.exitCode,truncated:!!d.truncated,sha256:sha(clean)});
      for(const line of clean.split('\n'))if(line.trim()&&lines.size<1024){
        const key=sha(line.trim());
        if(!lines.has(key))lines.set(key,new Set());
        lines.get(key).add(d.exitCode);
      }
    },
    assess(answer,verification){
      const claims=[...answer.matchAll(/(?:^|\n)\s*(?:[-*]\s*)?(?:before|after|до|после)(?:[^:\n]{0,40}):\s*\x60([^\x60\n]+)\x60/gi)];
      const missing=claims.filter(m=>{
        const exits=lines.get(sha(m[1].trim()));
        const exit=answer.slice(m.index+m[0].length).split('\n',1)[0].match(/exit(?: code)?\s*[:=]?\s*(-?\d+)/i);
        return !exits||exit&&!exits.has(Number(exit[1]));
      }).length;
      const passed=/(?:tests?|checks?|repro|проверк\p{L}*|тест\p{L}*)[^\n]{0,32}(?:pass(?:ed)?|успеш|прош)/iu.test(answer);
      const status=missing?'unmatched_output':verification?.status==='failed'?'failed':
        passed&&(verification?.status!=='passed'||verification.action!=='test')?'unverified_claim':verification?.status==='passed'?'verified':
        claims.length?'observed_only':'unverified';
      return {status,runs,claims:claims.length,missing};
    }
  };
}
