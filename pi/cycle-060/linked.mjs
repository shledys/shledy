import { langOf, maskLine } from '../local-060/rank/analyze.mjs';
import { initialSources } from '../../dist/src/index/catalog.js';
import { symbols } from '../../dist/src/index/project-symbols.js';
import { digest } from '../../dist/src/workspace/policy.js';
import { visibleEditSpans } from '../../dist/src/context/visible-read.js';

const safePath=/^[\p{L}\p{N}_./-]{1,300}$/u;
const ident=/^[\p{L}_$][\p{L}\p{N}_$]{3,95}$/u;
const key=(path,name)=>path+'#'+name;
const put=(map,name,item)=>{
  if(!map.has(name))map.set(name,[]);
  map.get(name).push(item);
};

// Use Pi's language-specific mask. The shared project symbol catalog
// intentionally contains no assignment sites. Owners are lexical hints.
function assignments(path,lines,sites){
  const lang=langOf(path);
  if(!lang)return [];
  const gdpy=lang==='gd'||lang==='py';
  const st=gdpy?{triple:null}:lang==='js'?{block:false,tpl:false}:{comment:0,str:null,raw:0};
  const defs=new Map(sites.filter(s=>s.kind==='def').map(s=>[s.line,s.name]));
  let owner,indent;
  const out=[];
  for(let line=1;line<lines.length;line++){
    const code=maskLine(lang,lines[line],st)?.code??lines[line];
    const offset=code.search(/\S/u);
    if(offset<0)continue;
    if(defs.has(line)){owner=defs.get(line);indent=offset;continue;}
    if(owner&&offset<=indent&&(gdpy?!/^\s*\)/u.test(code):/^\s*\}/u.test(code)))owner=undefined;
    const write=/^[ \t]*(?:(?:self|this)\.)?([\p{L}_$][\p{L}\p{N}_$]{0,95})[ \t]*(?:[+\-*/%|&^]?=(?!=|>)|\+\+|--)/u.exec(code);
    if(write)out.push({line,name:write[1],owner,kind:'write'});
  }
  return out;
}

// A task-local lexical graph. Keep coordinates and byte costs, not a second
// durable source cache. Only the read tool can produce actual editing evidence.
export function linkedIndex(entries,partial,writable,signal){
  if(partial||writable?.size===0)return;
  const admitted=initialSources(entries,false,signal);
  if(admitted.partial)return;
  const raw=new Map(entries.map(e=>[e.path,e.bytes]));
  const files=new Map(), names=new Map(), owned=new Map(),handlers=new Map();
  let count=0,total=0;
  for(const [path,text] of admitted.sources){
    signal?.throwIfAborted();
    if(!safePath.test(path)||writable&&!writable.has(path))continue;
    const revision=digest(raw.get(path));
    const scan=symbols(path,text,revision);
    if(scan.partial)continue;
    const lines=['',...text.split('\n')];
    const writes=assignments(path,lines,scan.sites);
    count+=scan.sites.length+writes.length;
    total+=scan.lines;
    if(count>40000||total>150000)return;
    const file={path,revision,lines:scan.lines,cost:lines.map(l=>Buffer.byteLength(l)+8),sites:[]};
    files.set(path,file);
    for(const s of [...scan.sites,...writes]){
      const site={...s,file};
      if(s.kind==='call'&&s.owner&&lines[s.line].trimStart().startsWith(s.name+'('))
        site.standalone=true;
      if(s.kind==='def'&&/->\s*(Dictionary|Result|bool|Response|Status)\b/.test(lines[s.line]))
        site.returnsStatus=true;
      if(s.kind==='def'){
        // Boundaries guide presentation only. Never treat them as proof
        // of completeness of a function for body replacement.
        const indent=lines[s.line].search(/\S/u);
        let end=s.line;
        for(let i=s.line+1;i<=Math.min(scan.lines,s.line+25);i++){
          if(!lines[i].trim())continue;
          if(/\.(?:py|gd)$/u.test(path)){
            if(lines[i].search(/\S/u)<=indent&&!/^\s*\)/u.test(lines[i]))break;
          }else if(/^\s*\}/u.test(lines[i])&&lines[i].search(/\S/u)<=indent){end=i;break;}
          else if(lines[i].search(/\S/u)<=indent)break;
          end=i;
        }
        site.end=end;
      }
      file.sites.push(site);
      put(names,s.name,site);
      if(s.owner)put(owned,key(path,s.owner),site);
      if(s.handler)put(handlers,s.handler,site);
    }
  }
  if(!files.size)return;
  return {files,names,owned,handlers};
}

function queryNames(query){
  if(typeof query!=='string'||query.length>1024)return [];
  return [...new Set(query.split('|').slice(0,8).map(q=>q.trim()
    .replace(/^(?:(?:static|async)\s+)?(?:func|fn|def|function|signal|var)\s+/u,'')
    .replace(/(?:\(|\.emit\(?|\s*[+\-]?=)$/u,'').trim()).filter(q=>ident.test(q)))];
}

export function linkedPlan(index,args,result,visible,mode=0){
  if(!index||!visible||result.status!=='ok'||result.data?.format!=='search-ranges-v1'||
     args.from!==undefined||args.revision||args.forceFull||args.also||args.map||args.symbol||
     Buffer.byteLength(result.output)>5200)return;
  const terms=queryNames(args.query);
  if(!terms.length)return;
  const {files,names,owned,handlers}=index;
  const eligible=file=>{
    const prev=visible.get(file.path);
    return (!args.path||args.path===file.path||file.path.startsWith(args.path+'/'))&&!prev?.bad&&(!prev||prev.revision===file.revision);
  };
  // Only follow identifiers actually returned in literal, authenticated hits.
  const roots=new Set();
  for(const span of visibleEditSpans(result)){
    const f=files.get(span.path);
    if(!f||span.revision!==f.revision||!eligible(f))continue;
    const ids=new Set(span.text.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu));
    for(const t of terms)if(ids.has(t))roots.add(t);
  }
  if(!roots.size)return;
  const ranks=new Map();
  function add(site,score,role){
    if(ranks.size>=384||!eligible(site.file))return;
    const old=ranks.get(site);
    if(!old||old.score<score)ranks.set(site,{site,score,role});
  }
  function definitions(name,path){
    const list=names.get(name)??[];
    if(list.length>64)return [];
    const defs=list.filter(s=>s.kind==='def'&&eligible(s.file));
    const local=defs.filter(s=>s.file.path===path);
    return local.length===1?local:defs.length===1?defs:[];
  }
  for(const term of roots){
    const sites=names.get(term)??[];
    if(sites.length>64)continue;
    for(const s of sites){
      if(!eligible(s.file)||ranks.size>=384)continue;
      const path=s.file.path;
      if(s.kind==='def'){
        // Prioritize actual state owners over short wrappers with the same name.
        const writes=mode?(owned.get(key(path,s.name))??[]).filter(x=>x.kind==='write'&&x.line>s.line&&x.line<=s.end).length:0;
        add(s,100+Math.min(4,writes)*6,'definition');
        for(const x of (owned.get(key(path,s.name))??[]).slice(0,40)){
          if(x.kind==='write'){
            add(x,86,'write');
            for(const w of (names.get(x.name)??[]).slice(0,32))
              if(w.kind==='write'&&w.file===s.file&&w.owner!==s.name)add(w,76,'write');
          }else if(x.kind==='call'){
            for(const d of definitions(x.name,path))add(d,65,'callee');
          }else if(x.kind==='emit'){
            for(const c of (names.get(x.name)??[]).slice(0,32))
              if(c.kind==='connect'&&c.handler&&eligible(c.file))
                for(const d of definitions(c.handler,c.file.path))add(d,92,'handler');
          }
        }
        for(const c of (handlers.get(s.name)??[]).slice(0,16))if(c.file===s.file){
          for(const e of (names.get(c.name)??[]).slice(0,32))if(e.kind==='emit')add(e,89,'emit');
        }
      }else if(s.kind==='connect'){
        if(s.handler)for(const d of definitions(s.handler,path))add(d,102,'handler');
      }else if(s.kind==='call'||s.kind==='write'||s.kind==='emit'){
        add(s,s.kind==='call'?87:95,s.kind==='call'?'caller':s.kind);
      }
    }
  }
  return allocate([...ranks.values()],visible,mode);
}

// Greedy with diversity across roles and owners. Avoid copying already shown
// lines, especially the seed body and full search results. One real batch.
function allocate(candidates,visible,mode){
  const selected=[],roles=new Set(),owners=new Set(),files=new Set();
  let left=mode===2?1280:2250;
  const choices=[];
  for(const {site:s,score,role} of candidates){
    const f=s.file,body=s.kind==='def';
    const prev=visible.get(f.path)?.rows;
    let lo=body?s.line:Math.max(1,s.line-3);
    let hi=body?Math.min(s.end,s.line+16):Math.min(f.lines,s.line+3);
    while(lo<=hi&&prev?.has(lo))lo++;
    while(hi>=lo&&prev?.has(hi))hi--;
    if(hi<lo)continue;
    if(mode){
      let fresh=0;
      for(let n=lo;n<=hi;n++)if(!prev?.has(n))fresh++;
      if(fresh===0||mode===2&&fresh<Math.max(3,(hi-lo+1)/2))continue;
    }
    const cost=f.cost.slice(lo,hi+1).reduce((a,b)=>a+b,0);
    if(cost>1450||!cost)continue;
    const owner=key(f.path,body?s.name:s.owner??s.line);
    choices.push({path:f.path,revision:f.revision,lo,hi,cost,owner,role,score});
  }
  while(selected.length<(mode===2?3:5)){
    let best,rank=-Infinity;
    for(const c of choices){
      if(selected.some(r=>r.path===c.path&&r.lo<=c.hi&&r.hi>=c.lo))continue;
      const bytes=c.cost+40+(files.has(c.path)?0:110+Buffer.byteLength(c.path));
      if(bytes>left)continue;
      const value=c.score-(roles.has(c.role)?18:0)-(owners.has(c.owner)?24:0)-bytes/160;
      if(value>rank){rank=value;best={...c,bytes};}
    }
    if(!best)break;
    selected.push(best);left-=best.bytes;
    roles.add(best.role);owners.add(best.owner);files.add(best.path);
  }
  if(!selected.length||selected.length===1&&!['definition','handler'].includes(selected[0].role))return;
  const [head,...rest]=selected;
  return {ranges:selected,roles:[...roles],args:{path:head.path,startLine:head.lo,endLine:head.hi,
    ...(rest.length?{also:rest.map(r=>r.path+':'+r.lo+'-'+r.hi)}:{})}};
}

// Reject the full packet on a missing, extra or stale range. Merged adjacent
// intervals are allowed only when the exact set of lines is unchanged.
export function matchesPlan(result,plan){
  const wanted=new Set();
  for(const r of plan.ranges)for(let i=r.lo;i<=r.hi;i++)wanted.add(key(r.path,r.revision+':'+i));
  for(const s of visibleEditSpans(result))
    for(let i=s.startLine;i<=s.endLine;i++)
      if(!wanted.delete(key(s.path,s.revision+':'+i)))return false;
  return !wanted.size;
}

// Only reject a direct local self-reference immediately before its visible
// GDScript declaration. Never move the operation or infer an unseen line.
export function prematureAssignment(edits,visible){
  for(const {args} of edits)for(const entry of args.files??[args]){
    const {path}=entry;
    if(!path?.endsWith('.gd'))continue;
    const source=visible?.get(path);
    if(!source||source.bad)continue;
    const ops=entry.ops??entry.operations;
    if(!Array.isArray(ops))continue;
    for(const op of ops){
      if(!Number.isSafeInteger(op.after)||op.after<1)continue;
      const text=op.text??op.newText;
      if(typeof text!=='string'||text.includes('\n'))continue;
      const line=op.after+1;
      const def=/^([ \t]+)var\s+([A-Za-z_]\w*)\s*[:=]/u.exec(source.rows.get(line)??'');
      if(!def||!new RegExp('^'+def[1]+def[2]+'\\s*=\\s*'+def[2]+'\\b','u').test(text))continue;
      if(ops.some(x=>x!==op&&(
        x.after===op.after||x.before===line||x.at===line||x.del===line||
        (Array.isArray(x.del)&&x.del[0]<=line&&x.del[1]>=line)||
        (x.start<=line&&line<=x.end))))continue;
      return 'Assignment uses a local before its declaration at L'+line+'. Place it after the declaration. Retry the whole edit.';
    }
  }
}

// Reject a range replacement that accidentally deletes a function's trailing
// return-with-value without providing a replacement return.
export function droppedTrailingReturn(edits,visible){
  for(const {args} of edits)for(const entry of args.files??[args]){
    const {path}=entry;
    if(!/\.(?:gd|py|pyw|js|mjs|ts|tsx|rs)$/i.test(path??''))continue;
    const ops=entry.ops??entry.operations;
    if(!Array.isArray(ops))continue;
    const src=visible?.get(path);
    if(!src||src.bad)continue;
    for(const op of ops){
      const start=op.at??op.start;
      const end=op.at??op.end??start;
      const text=op.text??op.newText;
      if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||end<start||typeof text!=='string')continue;
      if(end-start>200)continue;
      let retLine=0,retIndent='';
      for(let l=end;l>=start;l--){
        const row=src.rows.get(l);
        if(row===undefined)break;
        if(!row.trim())continue;
        const m=/^([ \t]+)return\s+\S/u.exec(row);
        if(m){retLine=l;retIndent=m[1];}
        break;
      }
      if(!retLine)continue;
      let nextIndent=null,nextRow='';
      for(let l=end+1;l<=end+6;l++){
        const row=src.rows.get(l);
        if(row===undefined)break;
        if(!row.trim())continue;
        nextRow=row;
        nextIndent=/^([ \t]*)/u.exec(row)[1].length;
        break;
      }
      const endsFunc=nextIndent!==null&&nextIndent<retIndent.length&&
        (/\.(?:gd|py|pyw)$/i.test(path)?nextIndent===0:(nextIndent===0||nextRow.trim().startsWith('}')));
      if(!endsFunc)continue;
      if(/^[ \t]*return\b/mu.test(text))continue;
      if(ops.some(x=>x!==op&&x.after===end&&/\breturn\b/u.test(x.text??x.newText??'')))continue;
      return 'Replacement removes trailing return at L'+retLine+' without a replacement return. Keep the return statement and retry the whole edit.';
    }
  }
}

// Reject an off-by-one indented insert after a blank line immediately above
// a top-level function/method declaration (meant to be inserted inside it).
export function misplacedInsertBeforeDecl(edits,visible){
  for(const {args} of edits)for(const entry of args.files??[args]){
    const {path}=entry;
    if(!/\.(?:gd|py|pyw)$/i.test(path??''))continue;
    const ops=entry.ops??entry.operations;
    if(!Array.isArray(ops))continue;
    const src=visible?.get(path);
    if(!src||src.bad)continue;
    for(const op of ops){
      const text=op.text??op.newText;
      if(!Number.isSafeInteger(op.after)||op.after<1||typeof text!=='string')continue;
      if(!/^[ \t]+\S/u.test(text))continue;
      const cur=src.rows.get(op.after),next=src.rows.get(op.after+1);
      if(cur===undefined||cur.trim()||next===undefined)continue;
      if(!/^(?:(?:static|async)\s+)?(?:func|def)\s+[A-Za-z_]\w*\s*\(/u.test(next))continue;
      return 'Indented insert after blank L'+op.after+' lands before declaration at L'+(op.after+1)+' instead of inside it. Insert after L'+(op.after+1)+' and retry the whole edit.';
    }
  }
}

// Reject an off-by-one replacement that copies the first side effect of
// a conditional but leaves the original call under a different conditional.
export function copiedBranchCall(edits,visible){
  for(const {args} of edits)for(const entry of args.files??[args]){
    const {path,ops}=entry;
    if(!/\.(gd|py|pyw)$/i.test(path)||!Array.isArray(ops))continue;
    const src=visible?.get(path);
    if(!src||src.bad)continue;
    for(const op of ops){
      const n=op.at??op.start;
      if(!Number.isSafeInteger(n)||(op.end??n)!==n||typeof op.text!=='string')continue;
      const head=src.rows.get(n),call=src.rows.get(n+1);
      const indent=/^([ \t]*)if\s+.+:\s*$/.exec(head??'')?.[1];
      if(indent===undefined||!call?.startsWith(indent)||!/^\s+[\w.]+\([^\n]*\)\s*$/.test(call))continue;
      const lines=op.text.split(/\r?\n/u);
      if(lines[0]!==head||lines[1]!==call||!lines.slice(2).some(x=>x.startsWith(indent+'if ')&&x.trimEnd().endsWith(':')))continue;
      if(ops.some(x=>x!==op&&(x.at===n+1||x.del===n+1||
        (Array.isArray(x.del)&&x.del[0]<=n+1&&x.del[1]>=n+1)||
        (x.start<=n+1&&x.end>=n+1))))continue;
      return 'Replacement repeats the unchanged call at L'+(n+1)+' under another branch. Include its line in the replacement or insert after it. Retry the whole edit.';
    }
  }
  return droppedTrailingReturn(edits,visible)||misplacedInsertBeforeDecl(edits,visible);
}
