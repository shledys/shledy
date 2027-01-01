import * as util from 'node:util';
import {createHash} from 'node:crypto';

const size=x=>Buffer.byteLength(JSON.stringify(x));
const hash=b=>b?createHash('sha256').update(b).digest('hex'):null;
const words=s=>[...new Set(s.toLowerCase().match(/[\p{L}\d_]{2,}/gu)??[])].filter(w=>!['the','and','for','with','file','this','that','from','only'].includes(w)).slice(0,40);
const brief=(s,n)=>s.length<=n?s:s.slice(0,n*0.65)+' … '+s.slice(-Math.floor(n*0.35));

// Carry only unresolved, still-current evidence. Never import a sibling project's state.
export function taskBoard(prompt,notes,previous,files,last){
  const recent=previous.slice(-2).map(t=>[brief(t.task,280),brief(t.answer??'',220)]);
  const prior=last?.findings?.filter(f=>files.has(f.path)&&hash(files.get(f.path))===f.revision).slice(0,3)??[];
  return {task:brief(prompt,1800),notes:notes.slice(-6).map(s=>brief(s,230)),recent,prior};
}

export function evidence(files,board){
  const terms=words([board.task,...board.notes,...board.prior.map(f=>f.path)].join(' '));
  const ranked=[];
  for(const [path,row] of files){
    const lines=row.buf.toString().split('\n');
    const weight=s=>terms.reduce((n,w)=>n+(s.includes(w)?Math.min(20,w.length):0),0);
    const base=weight(path.toLowerCase())+(board.task.includes(path)?40:0);
    const hits=[];
    for(let i=0;i<lines.length;i++){
      const s=lines[i].toLowerCase();
      const score=weight(s);
      if(score)hits.push({i,score:score*(/^\s*(?:func|def|fn|function|class|export|async)\b/.test(s)?3:1)});
    }
    hits.sort((a,b)=>b.score-a.score);
    const first=hits[0]??{i:0,score:0};
    const other=hits.find(h=>Math.abs(h.i-first.i)>14);
    for(const h of [first,other].filter(Boolean)){
      ranked.push({path,lines,i:h.i,score:base+h.score,secondary:h!==first,test:/test|spec/i.test(path)});
    }
  }
  return role=>{
    const risk=/edge|test|compatibility/.test(role);
    const rank=x=>x.score+(risk&&x.score>0?(x.test?18:0)+(x.secondary?8:0):0);
    const excerpts=[];
    for(const x of ranked.slice().sort((a,b)=>rank(b)-rank(a))){
      if(excerpts.length&&x.score===0)break;
      const start=Math.max(0,x.i-(risk?4:2));
      const snippet={path:x.path,line:start+1,text:x.lines.slice(start,x.i+12).map(l=>brief(l,180)).join('\n').slice(0,1200)};
      if(size([...excerpts,snippet])<=3600)excerpts.push(snippet);
      if(excerpts.length===3)break;
    }
    return excerpts;
  };
}

// Preserve EOLs. Trim equal edges before bounded Myers diff; use one exact
// replacement for a huge middle or on Node builds without util.diff.
function hunks(a,b){
  const left=a?.toString().match(/[^\n]*\n|[^\n]+$/g)??[];
  const right=b?.toString().match(/[^\n]*\n|[^\n]+$/g)??[];
  let lead=0,end=0;
  while(lead<Math.min(left.length,right.length)&&left[lead]===right[lead])lead++;
  while(end+lead<Math.min(left.length,right.length)&&left.at(-1-end)===right.at(-1-end))end++;
  const l=left.slice(lead,left.length-end),r=right.slice(lead,right.length-end);
  const blocks=[];
  if(l.length&&r.length&&l.length+r.length<=2000&&util.diff){
    let x=lead,y=lead,active;
    for(const [op] of util.diff(l,r)){
      if(op===0){active=null;x++;y++;continue;}
      if(!active){active={x,y,u:x,v:y};blocks.push(active);}
      if(op===1)active.u=++x;
      else active.v=++y;
    }
  }else blocks.push({x:lead,y:lead,u:lead+l.length,v:lead+r.length});
  if(!blocks.length)blocks.push({x:lead,y:lead,u:lead,v:lead});
  return blocks.map(({x,y,u,v})=>({
    oldLine:x+1,line:y+1,removed:left.slice(x,u).join(''),added:right.slice(y,v).join(''),
    above:right.slice(Math.max(0,y-6),y).join('').slice(-500),
    below:right.slice(v,v+7).join('').slice(0,600)
  }));
}

export function reviewPacket(before,after,paths,limit=8500){
  const groups=paths.map(path=>({path,kind:!before.has(path)?'create':!after.has(path)?'delete':'edit',
    blocks:hunks(before.get(path),after.get(path))}));
  const chunks=[];
  let bytes=2;
  // Round robin, so a single large file cannot monopolize the review.
  for(let i=0;groups.some(g=>g.blocks.length>i);i++){
    for(const {path,kind,blocks} of groups){
      const h=blocks[i];
      if(!h)continue;
      let item={path,kind,...h};
      if(bytes+size(item)+1>limit)item={...item,above:'',below:''};
      if(bytes+size(item)+1>limit)continue;
      chunks.push(item);bytes+=size(item)+1;
    }
  }
  const total=groups.reduce((n,g)=>n+g.blocks.length,0);
  return {chunks,total,omitted:total-chunks.length};
}

export function reviewResult(answer,packet,entries){
  const findings=[];
  let valid=false;
  try{
    const data=JSON.parse(answer);
    if(Array.isArray(data.findings)&&data.findings.length<=3){
      for(const f of data.findings){
        if(!Number.isInteger(f?.chunk)||typeof f.issue!=='string'||!f.issue.trim())continue;
        const h=packet.chunks[f.chunk];
        if(!h)continue;
        findings.push({path:h.path,line:h.line,revision:hash(entries.get(h.path)),issue:brief(f.issue,300)});
      }
      valid=findings.length===data.findings.length;
    }
  }catch{}
  return {total:packet.total,reviewed:packet.chunks.length,omitted:packet.omitted,
    status:!valid?'unstructured':packet.omitted?'partial':findings.length?'concerns':'reviewed',findings};
}

export function autoAction(available,entries,changed){
  if(!changed.some(p=>/\.[cm]?[jt]s$/.test(p)))return;
  const paths=[...entries.keys()];
  const tests=paths.filter(p=>/(^|\/)(?:[^/]+\.(?:test|spec)|test)\.[cm]?[jt]s$/.test(p));
  if(available.includes('test')&&tests.length&&tests.length<=128)return 'test';
  const js=paths.filter(p=>/\.[cm]?[jt]s$/.test(p)&&!p.endsWith('.d.ts'));
  if(available.includes('check')&&js.length&&js.length<=128)return 'check';
}
