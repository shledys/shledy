/** Bounded source-order review. This is lexical triage, not proof of
 * callback dispatch semantics, termination, time correctness, or verification.
 * Only current literal ranges or actual diff postimages are examined.
 * Never opens files, executes code, chooses an edit or grants authority. */
export type Stage16Finding={
 code:'state-after-callback'|'reentry-in-loop'|'guard-lifecycle'|'time-step-contract'|'callback-after-commit'|'post-callback-revalidation'|'dropped-signal-emit'|'adjacent-duplicate-statement';
 line:number;level:'review'|'context';order:'before'|'after'|'both'|'none';
 guard:'none'|'balanced-visible'|'unproved';revalidation:'visible'|'missing'|'not-needed';
};
export type Stage16Quality={v:1;inspection:'observed'|'partial'|'unavailable';findings:Stage16Finding[];needsReview:boolean};
type Row={text:string;line:number;changed:boolean};
type Literal={path:string;revision:string;startLine:number;endLine:number;text:string};
type Scan={partial:boolean;saw:boolean;findings:Stage16Finding[];work:number};
const MAX_TEXT=196608,MAX_ROWS=4096,MAX_LINE=4096,MAX_FINDINGS=8;
const sourceExt=/\.(?:[cm]?[jt]sx?|py|gd|c|cc|cpp|cxx|h|hpp|cs|java|kt|swift|rs|go|rb|php|lua|scala)"?$/iu;
const name='[\\p{L}_$][\\p{L}\\p{M}\\p{N}_$]*';
const reference=name+'(?:\\s*\\.\\s*'+name+'|\\s*\\[[^\\]\\r\\n]{1,64}\\])*';
const norm=(s:string)=>s.replace(/\s+/gu,'');
const refs=(text:string)=>new Set([...text.matchAll(new RegExp(reference,'gu'))].map(x=>norm(x[0])));
const indent=(s:string)=>/^\s*/u.exec(s)![0].replaceAll('\t','    ').length;
const callback=/(?:^|[^\p{L}\p{M}\p{N}_$])(?:emit|emit_signal|dispatchEvent|notify|publish|trigger|fire|callback|listener|onChange|onUpdate|invoke)\s*\(/gu;
const declaration=/^\s*(?:(?:export|public|private|protected|static|async|override|virtual|final)\s+)*(?:(?:function|func|def|fn)\s+[\p{L}_$][\p{L}\p{M}\p{N}_$]*\s*\(|(?:[\p{L}_$][\p{L}\p{M}\p{N}_$]*\s*\([^;\n]*\)\s*(?::[^{}\n]{0,60})?\s*\{))/u;
const notDeclaration=/^\s*(?:if|else|while|for|switch|catch|finally|try|with|match|return)\b/u;
const loop=/^\s*(?:(?:while|for|repeat)\b)/u;
const timeCue=/\b(?:elapsed|delta|dt|advance|clock|tick|duration|delay|interval|deadline|seconds?|milliseconds?|time|timer|timing)\b/iu;
const hasTimeCue=(s:string)=>timeCue.test(s.replace(/_/gu,' ').replace(/([a-z])([A-Z])/gu,'$1 $2'));
const early=/\b(?:return|break|throw|raise)\b/u;
function mask(rows:Row[],scan:Scan){
 let mode='';const out:Row[]=[];
 for(const r of rows){
  const s=r.text;if(s.length>MAX_LINE){scan.partial=true;return [];}
  let plain='';
  for(let i=0;i<s.length;){
   const c=s[i]!,pair=s.slice(i,i+2),triple=s.slice(i,i+3);
   if(mode==='/*'){if(pair==='*/'){plain+='  ';mode='';i+=2;}else{plain+=' ';i++;}continue;}
   if(mode){if(c==='\\'){plain+='  ';i+=2;continue;}if(s.startsWith(mode,i)){plain+=' '.repeat(mode.length);i+=mode.length;mode='';}else{plain+=' ';i++;}continue;}
   if(pair==='//'||c==='#'){plain+=' '.repeat(s.length-i);break;}
   if(pair==='/*'){mode='/*';plain+='  ';i+=2;continue;}
   if(c==='"'||c==="'"||c==='\x60'){mode=triple==='"""'||triple==="'''"?triple:c;plain+=' '.repeat(mode.length);i+=mode.length;continue;}
   plain+=c;i++;
  }
  out.push({...r,text:plain});
 }
 if(mode)scan.partial=true;
 return out;
}
type Block={start:number;end:number;complete:boolean};
function block(rows:Row[],start:number):Block{
 const text=rows[start]!.text,braceRow=text.includes('{')?start:rows[start+1]?.text.trimStart().startsWith('{')?start+1:-1;
 if(braceRow>=0){
  let depth=0,opened=false;
  for(let i=braceRow;i<rows.length&&i<start+280;i++){
   for(const c of rows[i]!.text){if(c==='{'){depth++;opened=true;}else if(c==='}')depth--;}
   if(opened&&depth<=0)return {start,end:i,complete:true};
  }return {start,end:Math.min(rows.length-1,start+279),complete:false};
 }
 if(/:\s*$/u.test(text)){
  const base=indent(text);
  for(let i=start+1;i<rows.length&&i<start+280;i++)if(rows[i]!.text.trim()&&indent(rows[i]!.text)<=base)return {start,end:i-1,complete:true};
  return {start,end:Math.min(rows.length-1,start+279),complete:false};
 }
 return {start,end:start,complete:true};
}
type Write={row:number;at:number;ref:string;rhs:string;op:string};
const isShared=(s:string,outer:ReadonlySet<string>)=>s.includes('.')||s.includes('[')||outer.has(s);
function writes(rows:Row[],a:number,b:number,outer:Set<string>,sharedOnly:boolean){
 const out:Write[]=[];
 const re=new RegExp('('+reference+')\\s*(\\+=|-=|\\*=|\\/=|\\+\\+|--|=(?!=|>))\\s*([^;\\n}]*)','gu');
 for(let i=a;i<=b;i++){
  const text=rows[i]?.text??'';
  for(const m of text.matchAll(re)){
   const ref=norm(m[1]!);if(!sharedOnly||isShared(ref,outer))out.push({row:i,at:m.index!,ref,rhs:m[3]!.trim(),op:m[2]!});
   if(out.length>=128)return out;
  }
 }
 return out;
}
/** A lexical conditional exit, not an arbitrary 'if' between the effect and
 * the next mutation. Do not claim that a particular condition is sufficient. */
function guardCondition(rows:Row[],i:number,end:number):string|undefined{
 const text=rows[i]?.text??'',m=/^\s*if\s+(.+)|^\s*if\s*\((.+)/u.exec(text);const raw=m?.[1]??m?.[2];if(raw===undefined)return;
 const cond=raw.split(/\b(?:return|break|throw|raise)\b|[{:;]/u)[0]!.trim();
 if(!cond)return;
 if(early.test(raw))return cond;
 for(let j=i+1;j<=Math.min(end,i+2);j++){
  const next=rows[j]!.text;if(!next.trim())continue;
  if(early.test(next)&&(indent(next)>indent(text)||text.includes('{')))return cond;
  break;
 }
}
function add(scan:Scan,finding:Stage16Finding){
 if(scan.findings.length>=MAX_FINDINGS){scan.partial=true;return;}
 if(!scan.findings.some(f=>f.code===finding.code&&f.line===finding.line&&f.level===finding.level))scan.findings.push(finding);
}
function inspect(input:Row[],scan:Scan,gd=false){
 if(!input.length)return;scan.saw=true;const rows=mask(input,scan);if(!rows.length)return;
 const functions:Block[]=[],loops:Block[]=[];
 for(let i=0;i<rows.length;i++){
  const t=rows[i]!.text;
  if(declaration.test(t)&&!notDeclaration.test(t)){const f=block(rows,i);functions.push(f);if(functions.length>80){scan.partial=true;return;}}
  if(loop.test(t))loops.push(block(rows,i));
  if(loops.length>80){scan.partial=true;return;}
 }
 for(let k=0;k<rows.length;k++){
  const row=rows[k]!;
  for(const cb of row.text.matchAll(callback)){
   // Do not equate a method named "notify" with an actual method invocation.
   if(functions.some(f=>f.start===k)&&!row.text.slice(0,cb.index).includes('{'))continue;
   const f=functions.findLast(x=>x.start<=k&&x.end>=k);
   const parent=f??{start:Math.max(0,k-12),end:Math.min(rows.length-1,k+12),complete:false};
   const activeLoop=loops.findLast(x=>x.start<k&&x.end>=k&&x.start>=parent.start&&x.end<=parent.end);
   const start=Math.max(parent.start,k-32);
   let end=Math.min(parent.end,k+32);
   // An unconditional return on the dispatch path separates mutually
   // exclusive branches. A deeper conditional return cannot fence writes.
   if(gd){
    let depth=indent(row.text);
    for(let i=k+1;i<=end;i++){
     const s=rows[i]!.text;
     if(!s.trim())continue;
     depth=Math.min(depth,indent(s));
     if(indent(s)===depth&&s.trim()==='return'){end=i;break;}
    }
   }
   scan.work+=end-start+1;if(scan.work>24000){scan.partial=true;return;}
   const outer=new Set<string>();
   if(f)for(let i=Math.max(0,f.start-120);i<f.start;i++){
    const t=rows[i]!.text;if(indent(t)>indent(rows[f.start]!.text))continue;
    const x=new RegExp('^\\s*(?:var|let|const|property)\\s+('+name+')','u').exec(t);if(x)outer.add(x[1]!);
   }
   const checked=(i:number,last:number)=>guardCondition(rows,i,last);
   const plausibleCondition=(condition:string)=>/(?:!==|===|!=|==|<=|>=|[<>])/.test(condition)||/\bnot\b|!/u.test(condition);
   const nextCheck=rows.slice(k+1,Math.min(end+1,k+8)).findIndex((_r,i)=>{const cond=checked(k+1+i,end);return cond!==undefined&&plausibleCondition(cond);});
   const postGuardRow=nextCheck>=0?k+1+nextCheck:-1;
   const at=cb.index,loopRefs=activeLoop?refs(rows[activeLoop.start]!.text):new Set<string>();
   const all=writes(rows,start,end,outer,false).filter(w=>isShared(w.ref,outer)||loopRefs.has(w.ref));
   const b=all.filter(w=>w.row<k||w.row===k&&w.at<at),a=all.filter(w=>w.row>k||w.row===k&&w.at>at);
   if(!b.length&&!a.length){
    // A diff hunk can begin precisely at a dispatch boundary. It does not
    // prove who owns state outside the hunk, but an added identity/cancel
    // check is useful context: it is NOT itself a same-operation guard.
    if(postGuardRow>=0&&rows.slice(k,postGuardRow+2).some(r=>r.changed))add(scan,{code:'post-callback-revalidation',line:row.line,level:'context',order:'none',guard:'none',revalidation:'visible'});
    continue;
   }
   if(![row,...all.map(w=>rows[w.row]!),...(postGuardRow>=0?[rows[postGuardRow]!]:[])].some(r=>r.changed))continue;
   const guardWrites=b.filter(w=>w.op==='='&&/^(?:true|True|1)\s*$/u.test(w.rhs));
   let guard:Stage16Finding['guard']='none',guardName:string|undefined,release=false,guardAt=-1;
   for(const w of guardWrites){
    // A released guard is not held across a later dispatch. Only count a
    // straight-line release at the acquisition depth, never a nested reset.
    if(gd){
     const depth=indent(rows[w.row]!.text);
     const last=b.findLast(x=>x.ref===w.ref&&x.row>w.row);
     if(last&&last.row<k&&last.op==='='&&last.rhs==='false'&&
        indent(rows[last.row]!.text)===depth&&rows[last.row]!.text.trim().replace(/\s+/gu,'')===w.ref+'=false'&&
        rows.slice(w.row+1,last.row).every(x=>!x.text.trim()||indent(x.text)>=depth))continue;
    }
    for(let j=start;j<=w.row;j++){
     const cond=checked(j,w.row);if(!cond||!refs(cond).has(w.ref))continue;
     guardName=w.ref;guardAt=w.row;guard='unproved';
     const reset=a.find(x=>x.ref===w.ref&&x.op==='='&&/^(?:false|False|0)\s*$/u.test(x.rhs));
     if(reset){release=true;
      if(rows.slice(k,reset.row+1).some(x=>/\bfinally\b/u.test(x.text)))guard='balanced-visible';
     }break;
    }
    if(guardName)break;
   }
   const transitionBefore=b.filter(w=>w.ref!==guardName),transitionAfter=a.filter(w=>w.ref!==guardName&&(!activeLoop||w.row<=activeLoop.end));
   const order:Stage16Finding['order']=transitionBefore.length&&transitionAfter.length?'both':transitionBefore.length?'before':transitionAfter.length?'after':'none';
   const limit=transitionAfter[0]?.row??activeLoop?.end??end,postRef=new Set([...transitionBefore,...transitionAfter].map(w=>w.ref));
   const root=(x:string)=>x.split(/[.\[]/u,1)[0]!;
   const same=(x:string)=>postRef.has(x)||[...postRef].some(p=>isShared(p,outer)&&isShared(x,outer)&&root(p)===root(x));
   let recheck=false;
   for(let j=k+1;j<=limit;j++){
    const condition=checked(j,end);if(!condition)continue;
    const names=refs(condition),member=[...names].some(same);
    if(member&&plausibleCondition(condition)){recheck=true;break;}
   }
   // A dependent branch after a notification can schedule another step even
   // when only local/bare assignments are visible. Recognize this as context,
   // not as proof that the branch mutates shared state.
   const dependent=transitionBefore.length>0&&rows.slice(k+1,Math.min(end+1,k+9)).some((r,i)=>{
    if(!/^\s*(?:if|while)\b/u.test(r.text)||![...refs(r.text)].some(same))return false;
    const at=k+1+i;return rows.slice(at+1,Math.min(end+1,at+5)).some(x=>/\+=|-=|=(?!=|>)|\w\s*\(/u.test(x.text));
   });
   const revalidation:Stage16Finding['revalidation']=transitionAfter.length||activeLoop||dependent?recheck?'visible':'missing':'not-needed';
   if(transitionAfter.length||dependent)add(scan,{code:'state-after-callback',line:row.line,level:recheck||!transitionAfter.some(w=>isShared(w.ref,outer))?'context':'review',order:dependent&&!transitionAfter.length?'before':order,guard,revalidation});
   if(activeLoop&&transitionBefore.length+transitionAfter.length){
    // A visible recheck/guard lowers heuristic strength, not a proof.
    add(scan,{code:'reentry-in-loop',line:row.line,level:guard==='balanced-visible'||![...transitionBefore,...transitionAfter].some(w=>isShared(w.ref,outer))?'context':'review',order,guard,revalidation});
   }
   if(guardName&&!release&&parent.complete&&rows[guardAt]?.changed)add(scan,{code:'guard-lifecycle',line:row.line,level:'review',order,guard,revalidation});
   if(postGuardRow>=0&&!transitionAfter.length&&!activeLoop)add(scan,{code:'post-callback-revalidation',line:row.line,level:'context',order,guard,revalidation:'visible'});
   if(!transitionAfter.length&&!dependent&&!activeLoop&&transitionBefore.length)add(scan,{code:'callback-after-commit',line:row.line,level:'context',order:'before',guard,revalidation:'not-needed'});
  }
 }
 // Independent time lens. Never guess private field names or prescribe a
 // clock implementation. A natural advancement contract may lack callbacks.
 for(const f of functions.length?functions:[{start:0,end:rows.length-1,complete:false}]){
  const fragment=rows.slice(f.start,Math.min(f.end+1,f.start+96)),text=fragment.map(r=>r.text).join('\n');
  scan.work+=fragment.length;if(scan.work>24000){scan.partial=true;return;}
  if(!hasTimeCue(text)||!fragment.some(x=>x.changed)||!/(?:<=|>=|<|>)/u.test(text))continue;
  const update=writes(rows,f.start,Math.min(f.end,f.start+95),new Set(),false).find(w=>['+=','-='].includes(w.op)||w.op==='='&&refs(w.rhs).has(w.ref)&&/[+-]/u.test(w.rhs));
  if(update)add(scan,{code:'time-step-contract',line:rows[update.row]!.line,level:'context',order:'none',guard:'none',revalidation:'not-needed'});
 }
}
function stripLineComment(s:string):string{
 let quote='';
 for(let i=0;i<s.length;i++){
  const c=s[i]!,n=s[i+1]??'';
  if(quote){if(c==='\\'){i++;continue;}if(c===quote)quote='';continue;}
  if(c==='"'||c==="'"||c==='`'){quote=c;continue;}
  if(c==='#'||(c==='/'&&n==='/'))return s.slice(0,i);
 }
 return s;
}
function extractEmittedSignals(line:string):string[]{
 const code=stripLineComment(line);
 if(!code.includes('emit'))return [];
 const out:string[]=[];
 for(const m of code.matchAll(/\bemit_signal\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g))out.push(m[1]!);
 for(const m of code.matchAll(/\.emit\s*\(\s*["']([A-Za-z_][A-Za-z0-9_:-]*)["']/g))out.push(m[1]!);
 let masked='',q='';
 for(let i=0;i<code.length;i++){
  const c=code[i]!;
  if(q){if(c==='\\'){masked+='  ';i++;continue;}if(c===q)q='';masked+=' ';continue;}
  if(c==='"'||c==="'"||c==='`'){q=c;masked+=' ';continue;}
  masked+=c;
 }
 for(const m of masked.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.emit\s*\(/g)){
  const sig=m[1]!;
  if(sig!=='emit_signal'&&!['this','self','emitter','events','bus','node'].includes(sig.toLowerCase()))out.push(sig);
 }
 return out;
}
function checkAdjacentDuplicates(hunkLines:{kind:'+'|' ';text:string;line:number}[],scan:Scan){
 const trivial=/^(?:pass|return|break|continue|\}|\{|else\s*:?)$/;
 const assignRe=/^([A-Za-z_][A-Za-z0-9_.]*)\s*(?::?=)\s*(.+)$/;
 const setterRe=/^([A-Za-z_][A-Za-z0-9_.]*\.(?:add_theme_[a-z_]+_override|set_[a-z_]+|setAttribute|setProperty))\s*\(\s*(["'][^"']+["'])\s*,/;
 for(let i=1;i<hunkLines.length;i++){
  const prev=hunkLines[i-1]!,curr=hunkLines[i]!;
  if(prev.kind===curr.kind)continue;
  const ind1=/^[ \t]*/.exec(prev.text)![0],ind2=/^[ \t]*/.exec(curr.text)![0];
  if(ind1!==ind2)continue;
  const a=stripLineComment(prev.text).trim(),b=stripLineComment(curr.text).trim();
  if(!a||!b||a.length<8||b.length<8)continue;
  let hit=false;
  if(a===b&&!trivial.test(a)){
   hit=true;
  }else{
   const m1=assignRe.exec(a),m2=assignRe.exec(b);
   if(m1&&m2&&m1[1]===m2[1]&&!/^[=]/.test(m1[2]!)&&!/^[=]/.test(m2[2]!)){
    const leaf=m1[1]!.split('.').at(-1)!;
    const leafRe=new RegExp(`(?<![A-Za-z0-9_])${leaf}(?![A-Za-z0-9_])`);
    if(!leafRe.test(m2[2]!))hit=true;
   }else{
    const s1=setterRe.exec(a),s2=setterRe.exec(b);
    if(s1&&s2&&s1[1]===s2[1]&&s1[2]===s2[2])hit=true;
   }
  }
  if(hit){
   add(scan,{code:'adjacent-duplicate-statement',line:curr.kind==='+'?curr.line:prev.line,level:'review',order:'none',guard:'none',revalidation:'not-needed'});
  }
 }
}
function finish(s:Scan):Stage16Quality{return {v:1,inspection:s.partial?'partial':s.saw?'observed':'unavailable',findings:s.findings,needsReview:s.findings.some(x=>x.level==='review')};}
export function assessStage16Quality(diff:string,compact=false):Stage16Quality{
 const scan:Scan={partial:false,saw:false,findings:[],work:0};
 if(typeof diff!=='string'||!diff)return finish(scan);
 const all=diff.slice(0,MAX_TEXT).split('\n',MAX_ROWS+1);
 scan.partial=diff.length>MAX_TEXT||all.length>MAX_ROWS;
 if(all.length>MAX_ROWS)all.length=MAX_ROWS;
 let source=false,gd=false;
 let fileRemovedEmits:{name:string;line:number}[]=[];
 let fileAddedEmits=new Set<string>();
 let fileHasRightLines=false;
 const flushFile=()=>{
  if(source&&fileHasRightLines&&fileRemovedEmits.length){
   for(const em of fileRemovedEmits){
    if(!fileAddedEmits.has(em.name)){
     add(scan,{code:'dropped-signal-emit',line:em.line,level:'review',order:'none',guard:'none',revalidation:'not-needed'});
    }
   }
  }
  fileRemovedEmits=[];fileAddedEmits=new Set();fileHasRightLines=false;
 };
 for(let i=0;i<all.length;i++){
  const t=all[i]!.replace(/\r$/u,'');
  if(t.startsWith('diff --git ')){flushFile();source=false;continue;}
  if(t.startsWith('+++ ')){source=sourceExt.test(t.slice(4));gd=compact&&t.endsWith('.gd');continue;}
  const h=/^@@ -\d{1,8}(?:,(\d{1,8}))? \+(\d{1,8})(?:,(\d{1,8}))? @@(?: |$)/u.exec(t);if(!h)continue;
  let left=Number(h[1]??1),right=Number(h[3]??1),number=Number(h[2]),removed=false,j=i+1;
  const rows:Row[]=[];
  const hunkLines:{kind:'+'|' ';text:string;line:number}[]=[];
  while((left||right)&&j<all.length){
   const l=all[j]!.replace(/\r$/u,''),sign=l[0];
   if(sign==='\\'){j++;continue;}
   if(sign==='-'){
    if(!left)break;left--;removed=true;
    if(source){
     for(const sig of extractEmittedSignals(l.slice(1)))fileRemovedEmits.push({name:sig,line:number});
    }
   }else if(sign==='+'||sign===' '){
    if(!right||sign===' '&&!left)break;if(sign===' ')left--;right--;
    if(source){
     fileHasRightLines=true;
     const text=l.slice(1);
     rows.push({text,line:number,changed:sign==='+'||removed});
     hunkLines.push({kind:sign,text,line:number});
     if(sign==='+'){
      for(const sig of extractEmittedSignals(text))fileAddedEmits.add(sig);
     }
    }
    number++;removed=false;
   }else break;j++;
  }
  if(left||right)scan.partial=true;if(removed&&rows.length)rows[rows.length-1]!.changed=true;
  if(source){inspect(rows,scan,gd);checkAdjacentDuplicates(hunkLines,scan);}i=j-1;
 }
 flushFile();
 return finish(scan);
}
const valid=(s:Literal)=>!!s&&typeof s==='object'&&typeof s.path==='string'&&!!s.path&&/^[a-f0-9]{64}$/u.test(s.revision)&&Number.isSafeInteger(s.startLine)&&Number.isSafeInteger(s.endLine)&&s.startLine>=1&&s.endLine>=s.startLine&&typeof s.text==='string';
/** Current actual literal spans only. Disjoint intervals stay disjoint; a wrong
 * revision, conflicting overlap or row count never makes an unseen gap code. */
export function stage16LiteralContract(spans:readonly Literal[]):string|undefined{
 if(!Array.isArray(spans)||!spans.length||spans.length>64)return;
 const groups=new Map<string,{revision:string;rows:Map<number,string>}>();let size=0,count=0;
 for(const s of spans){
  if(!valid(s))return;if(!sourceExt.test(s.path)||s.text.includes('[REDACTED]'))continue;
  const rows=s.text.split('\n');if(rows.length!==s.endLine-s.startLine+1||rows.length>400)return;
  let g=groups.get(s.path);if(g&&g.revision!==s.revision)return;
  if(!g){g={revision:s.revision,rows:new Map()};groups.set(s.path,g);}
  for(const [i,row] of rows.entries()){
   const n=s.startLine+i,prior=g.rows.get(n);
   if(prior!==undefined&&prior!==row)return;if(prior!==undefined)continue;
   size+=Buffer.byteLength(row)+1;if(size>48*1024||++count>1200)return;g.rows.set(n,row);
  }
 }
 const scan:Scan={partial:false,saw:false,findings:[],work:0};
 for(const g of groups.values()){
  let run:Row[]=[];
  for(const [n,text] of [...g.rows].sort((a,b)=>a[0]-b[0])){
   if(run.length&&run.at(-1)!.line+1!==n){inspect(run,scan);run=[];}
   run.push({text,line:n,changed:true});
  }
  inspect(run,scan);
 }
 return stage16QualityNote(finish(scan));
}
export function stage16QualityNote(q:Stage16Quality):string|undefined{
 const callbacks=q.findings.some(f=>f.code==='state-after-callback'||f.code==='reentry-in-loop'||f.code==='guard-lifecycle'||f.code==='post-callback-revalidation');
 const time=q.findings.some(f=>f.code==='time-step-contract');
 const droppedEmit=q.findings.some(f=>f.code==='dropped-signal-emit');
 const dupStmt=q.findings.some(f=>f.code==='adjacent-duplicate-statement');
 const parts:string[]=[];
 if(callbacks)parts.push('Review synchronous notification order: distinguish same-operation reentry from valid independent nested work. An identity/cancel check after dispatch alone cannot prevent nested entry. Recheck progress and ownership; avoid blanket locks; release any guard on all exits.');
 if(time)parts.push('Check elapsed-time behavior via the ordinary advance path with varied steps and boundaries; direct private-state injection alone is not proof.');
 if(droppedEmit)parts.push('Verify removed signal/event emission: an existing emit call was deleted without a matching replacement in the diff; confirm callers are not broken.');
 if(dupStmt)parts.push('Check for off-by-one edit overlap: an added line duplicates or immediately overwrites an adjacent unchanged statement at the same indentation.');
 return parts.length?'Local review lens (not verification): '+parts.join(' '):undefined;
}
