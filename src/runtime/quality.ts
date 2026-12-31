/** Local advisory ONLY. Examine a bounded postimage of an actual workspace diff.
 * Never evaluates code, opens files, consumes a model turn, grants permission, or
 * produces verification evidence. Absence of a signal is not evidence of safety.
 * No path, snippet, identifier, task text, prompt, or hash is returned. */
export type QualityReason='callback-may-restore-state'|'zero-or-stable-step'|'cursor-may-repeat';
export type ResolvedQuality={v:1;inspection:'observed'|'partial'|'unavailable';risk:'progress-sensitive-loop'|null;reason:QualityReason|null;line:number|null};
const empty=(inspection:ResolvedQuality['inspection']):ResolvedQuality=>({v:1,inspection,risk:null,reason:null,line:null});
const MAX_CHARS=196608,MAX_ROWS=4096,MAX_LINE=4096,MAX_TOKENS=18000,MAX_LOOPS=40,MAX_BODY=1500;
const sourceExt=/\.(?:[cm]?[jt]sx?|py|gd|c|cc|cpp|cxx|h|hpp|cs|java|kt|swift|rs|go|rb|php|lua|scala)"?$/iu;
type Row={s:string;n:number;change:boolean};
type T={s:string;row:number;n:number;col:number;change:boolean};
type Scan={partial:boolean;saw:boolean;loops:number;work:number};
const word=(s:string)=>/^[\p{L}_$][\p{L}\p{N}\p{M}_$]*$/u.test(s);
const ignored=new Set(['while','for','if','else','return','throw','break','continue','true','false','null','nil','None','True','False','and','or','not','const','let','var','new','await','this','self','in','is','as','void','function','func','def','typeof']);
/** Mask comments and literals, including multiline block comments/quoted strings.
 * This is intentionally NOT an AST. Macro expansion, aliasing, code outside the
 * supplied hunk and opaque helpers cannot be certified here. */
function lex(rows:Row[],scan:Scan):T[]{
 const tokens:T[]=[];let mode='';
 for(let row=0;row<rows.length;row++){
  const x=rows[row]!,raw=x.s;if(raw.length>MAX_LINE){scan.partial=true;return tokens;}
  let plain='';for(let i=0;i<raw.length;){
   const pair=raw.slice(i,i+2),triple=raw.slice(i,i+3),c=raw[i]!;
   if(mode==='/*'){if(pair==='*/'){plain+='  ';mode='';i+=2;}else{plain+=' ';i++;}continue;}
   if(mode){if(c==='\\'){plain+='  ';i+=2;continue;}if(raw.startsWith(mode,i)){plain+=' '.repeat(mode.length);i+=mode.length;mode='';}else{plain+=' ';i++;}continue;}
   if(pair==='//'||c==='#')break;
   if(pair==='/*'){mode='/*';plain+='  ';i+=2;continue;}
   if(c==='"'||c==="'"||c==='\x60'){mode=triple==='"""'||triple==="'''"?triple:c;i+=mode.length;plain+=' '.repeat(mode.length);continue;}
   plain+=c;i++;
  }
  const col=/^\s*/.exec(raw)![0].replaceAll('\t','    ').length;
  const it=plain.matchAll(/[\p{L}_$][\p{L}\p{N}\p{M}_$]*|\d+(?:\.\d+)?|===|!==|==|!=|>=|<=|\+\+|--|\+=|-=|&&|\|\||=>|[^\s]/gu);
  for(const m of it){if(tokens.length>=MAX_TOKENS){scan.partial=true;return tokens;}tokens.push({s:m[0],row,n:x.n,col,change:x.change});}
 }
 return tokens;
}
const tok=(a:readonly T[],i:number)=>a[i]?.s??'';
function match(a:readonly T[],i:number,left:string,right:string,limit:number){let d=0;for(let j=i;j<Math.min(a.length,i+limit);j++){if(tok(a,j)===left)d++;else if(tok(a,j)===right&&--d===0)return j;}return -1;}
function ref(a:readonly T[],i:number):{value:string;end:number}|null{
 const s=tok(a,i);if(!s||!word(s)||tok(a,i-1)==='.'||(ignored.has(s)&&s!=='this'&&s!=='self'))return null;
 let end=i,value=s;while(tok(a,end+1)==='.'&&word(tok(a,end+2))&&end-i<24){value+='.'+tok(a,end+2);end+=2;}return{value,end};
}
function refs(a:readonly T[]){const names=new Set<string>();for(let i=0;i<a.length;i++){const r=ref(a,i);if(r){names.add(r.value);i=r.end;}}return names;}
type Region={guard:T[];body:T[];head:number;end:number;h:number;incomplete:boolean};
function region(a:T[],i:number,scan:Scan):Region|undefined{
 const forLoop=tok(a,i)==='for';let h=i+1,guard:T[];
 if(tok(a,h)==='('){
  const close=match(a,h,'(',')',256);if(close<0){scan.partial=true;return;}
  guard=a.slice(h+1,close);h=close+1;
  if(forLoop){const semis=guard.flatMap((t,j)=>t.s===';'?[j]:[]);if(semis.length!==2||semis[1]!==guard.length-1)return;guard=guard.slice(semis[0]!+1,semis[1]);}
 }else{
  if(forLoop)return; // Iterator loops have language-defined traversal; do not guess.
  const colon=a.findIndex((t,j)=>j>=h&&j<h+128&&t.row===a[i]!.row&&t.s===':');if(colon<0)return;
  guard=a.slice(h,colon);h=colon;
 }
 if(tok(a,h)===';')return; // do..while tail, rather than a new loop body
 let end=h,incomplete=false,body:T[];
 if(tok(a,h)==='{'){
  const e=match(a,h,'{','}',MAX_BODY);if(e<0){incomplete=true;end=Math.min(a.length-1,h+MAX_BODY-1);}else end=e;
  body=a.slice(h+1,incomplete?end+1:end);
 }else if(tok(a,h)===':'){
  const base=a[i]!.col,startRow=a[h]!.row;end=h;
  while(end+1<a.length&&end-h<MAX_BODY&&(a[end+1]!.row===startRow||a[end+1]!.col>base))end++;
  incomplete=end-h>=MAX_BODY;body=a.slice(h+1,end+1);
 }else{
  if(!a[h])return;end=h;while(end+1<a.length&&end-h<128&&tok(a,end)!==';'&&a[end+1]!.row===a[h]!.row)end++;
  body=a.slice(h,end+1);
 }
 if(incomplete)scan.partial=true;return {guard,body,head:i,end,h,incomplete};
}
const positive=(s:string)=>/^\d+(?:\.\d+)?$/.test(s)&&Number(s)>0;
const exitWord=(s:string)=>s==='break'||s==='return'||s==='throw'||s==='raise';
function guardExits(body:T[]){
 const out:{cond:T[];at:number}[]=[];let depth=0;
 const baseCol=Math.min(...body.filter(t=>t.s!=='{'&&t.s!=='}').map(t=>t.col));
 for(let i=0;i<body.length;i++){
  const v=tok(body,i);if(v==='{'){depth++;continue;}if(v==='}'){depth=Math.max(0,depth-1);continue;}
  // Only unconditional, top-level guards can withhold an advisory. An inner
  // break behind a cancellation-only outer condition does not cover every iteration.
  if(v!=='if'||depth!==0||body[i]!.col>baseCol)continue;
  let nested=false;for(let k=i-1;k>=0&&body[k]!.row===body[i]!.row&&![';','{','}'].includes(tok(body,k));k--){if(tok(body,k)==='if'){nested=true;break;}}if(nested)continue;
  let j=i+1,cond:T[];
  if(tok(body,j)==='('){const end=match(body,j,'(',')',160);if(end<0)continue;cond=body.slice(j+1,end);j=end+1;}
  else{const end=body.findIndex((t,n)=>n>=j&&n<j+160&&t.row===body[i]!.row&&t.s===':');if(end<0)continue;cond=body.slice(j,end);j=end+1;}
  if(tok(body,j)===':')j++;if(tok(body,j)==='{')j++;
  // A disjunction of sufficient exits can be useful; a conjunction may be false on a stalled iteration.
  if(exitWord(tok(body,j))&&!cond.some(t=>t.s==='&&'||t.s==='and'))out.push({cond,at:i});
 }
 return out;
}
function compares(a:T[],x:string,y:string,ops:Set<string>){
 for(let i=0;i<a.length;i++){const l=ref(a,i);if(!l)continue;
  const op=tok(a,l.end+1),r=ref(a,l.end+2);if(r&&ops.has(op)&&((l.value===x&&r.value===y)||(l.value===y&&r.value===x)))return true;i=l.end;}
 return false;
}
function reason(a:T[],g:Region,scan:Scan):QualityReason|null{
 const b=g.body,c=g.guard,guard=refs(c),exits=guardExits(b);
 const writes:{left:string;op:string;right:string;at:number;end:number}[]=[],calls:number[]=[];
 for(let i=0;i<b.length;i++){const r=ref(b,i);if(!r)continue;const op=tok(b,r.end+1),right=ref(b,r.end+2);
  if(op==='(')calls.push(i);
  if(['=','-=','+=','--','++'].includes(op))writes.push({left:r.value,op,right:right?.value??tok(b,r.end+2),at:i,end:r.end+1});
  if(tok(b,i-1)==='--'||tok(b,i-1)==='++')writes.push({left:r.value,op:tok(b,i-1),right:'',at:i,end:r.end});
  i=r.end;
 }
 // Bound the cross-product for pathological, adversarially complex loops; an
 // incomplete inspection stays explicit instead of delaying an ordinary turn.
 scan.work+=b.length+Math.max(1,writes.length)**2*Math.max(1,exits.length);
 if(scan.work>55000||writes.length>64||exits.length>24||calls.length>96){scan.partial=true;return null;}
 const lastCall=calls.at(-1)??-1;
 const same=new Set(['==','===','<=','>=']),eq=new Set(['==','===']);
 const changes=writes.filter(w=>guard.has(w.left));
 const positiveLiteral=(w:typeof writes[number])=>{if(!positive(w.right))return false;const rhs=b[w.end+1],after=b[w.end+2];
  return !after||after.s===';'||after.s==='}'||!!rhs&&after.row>rhs.row&&!['+','-','*','/','%','&','|','?',':','.'].includes(after.s);};
 // A simple, independently decreasing (or increasing toward an upper bound)
 // local counter can make progress even when wall time does not advance. Avoid
 // suppressing on a nested/conditional update or a bypass such as 'continue'.
 const policyDisjunction=c.some(t=>t.s==='||'||t.s==='or');
 const localDecl=(name:string)=>a.slice(Math.max(0,g.head-350),g.head).some((t,i,z)=>
  ['let','var','const','int','long','size_t'].includes(t.s)&&tok(z,i+1)===name||t.s===','&&tok(z,i+1)===name&&tok(z,i+2)==='=');
 const gradient=(name:string,op:string)=>{for(let i=0;i<c.length;i++)if(tok(c,i)===name){const next=tok(c,i+1),prev=tok(c,i-1);
  // A callback can move a member bound (i < obj.end); advancing i alone does
  // not settle that risk. Only a literal finite bound is recognized here.
  const literal=(s:string)=>/^\d+(?:\.\d+)?$/.test(s)&&Number.isFinite(Number(s));
  if(op==='down'&&(['>','>='].includes(next)&&literal(tok(c,i+2))||['<','<='].includes(prev)&&literal(tok(c,i-2))))return true;
  if(op==='up'&&(['<','<='].includes(next)&&literal(tok(c,i+2))||['>','>='].includes(prev)&&literal(tok(c,i-2))))return true;
 }return false;};
 const baseCol=Math.min(...b.filter(t=>t.s!=='}'&&t.s!=='{').map(t=>t.col));
 if(!policyDisjunction&&!b.some(t=>t.s==='continue'))for(const w of changes){
  const up=w.op==='++'||w.op==='+='&&positiveLiteral(w),down=w.op==='--'||w.op==='-='&&positiveLiteral(w);if(!up&&!down)continue;
  if(w.left.includes('.')||!localDecl(w.left)||!gradient(w.left,down?'down':'up'))continue;
  if(writes.some(x=>x!==w&&x.left===w.left))continue;
  let depth=0;for(let j=0;j<w.at;j++){if(tok(b,j)==='{')depth++;if(tok(b,j)==='}')depth--;}
  const priorOnLine=b.slice(0,w.at).filter(t=>t.row===b[w.at]!.row);
  if(depth===0&&b[w.at]!.col<=baseCol&&!priorOnLine.some(t=>t.s==='if'||t.s==='?'||t.s==='&&'||t.s==='||'))return null;
 }
 const snapshots=writes.filter(x=>x.op==='='&&guard.has(x.right)&&!x.left.includes('.'));
 for(const s of snapshots){
  // A post-effect guard compares the current progress component to its captured prior value.
  if(exits.some(e=>e.at>s.at&&e.at>lastCall&&compares(e.cond,s.left,s.right,same)))return null;
  // Compare a supplied next-state with the stable pre-step value before committing it.
  if(changes.some(w=>w.op==='='&&w.at>s.at&&exits.some(e=>e.at>s.at&&e.at>lastCall&&e.at<w.at&&compares(e.cond,s.left,w.right,eq))))return null;
 }
 for(const w of changes)if(w.op==='='&&exits.some(e=>e.at>lastCall&&e.at<w.at&&compares(e.cond,w.left,w.right,eq)))return null;
 const numericWrites=changes.filter(x=>x.op==='+='||x.op==='-=');
 for(const w of numericWrites){if(positiveLiteral(w))continue;
  const positiveInGuard=c.some((t,i)=>t.s===w.right&&tok(c,i+1)==='>'&&tok(c,i+2)==='0');
  const rejectZero=exits.some(e=>e.at<w.at&&e.cond.some((t,i)=>t.s===w.right&&['<=','===','=='].includes(tok(e.cond,i+1))&&tok(e.cond,i+2)==='0'));
  if(!(positiveInGuard||rejectZero))return 'zero-or-stable-step';
 }
 if(changes.some(w=>w.op==='='&&(!positive(w.right)&&w.right!=='null'&&w.right!=='None'&&w.right!=='false')&&
   // recognizable positive arithmetic on the old value is not an opaque next-state transition.
   !(w.right===w.left&&['+','-'].includes(tok(b,w.end+2))&&positive(tok(b,w.end+3)))))return 'cursor-may-repeat';
 if(calls.length)return 'callback-may-restore-state';
 if(!exits.length&&!b.some(t=>exitWord(t.s))&&(b.length===0||!writes.length)&&!c.some(t=>['++','--','('].includes(t.s)))return 'zero-or-stable-step';
 return null;
}
// A zero-cost iteration can advance a second, discrete quantity. Recognize
// the narrow GDScript shape "carry decreases OR a measured value changes".
// This suppresses only the generic opaque-callback advisory. The terminal
// status remains unverified. Never infer progress from a cancellation check.
type ProgressLine={col:number;text:string};
// Unconditional snapshot, effect, fresh snapshot and a stalled-step exit on
// every back edge. Optional cancellation exits may only skip the back edge.
function measuredProgress(lines:ProgressLine[],base:number,guard:string):boolean{
 const end=lines.length-1;
 if(end<3||lines[end]!.text!=='break'||lines[end]!.col<=base)return false;
 const condition=lines[end-1]!,after=lines[end-2]!;
 if(condition.col!==base||after.col!==base||!condition.text.startsWith('if ')||!condition.text.endsWith(' :'))return false;
 const snapshot=/^var (\w+) : (int|float|Vector[234]i?) = (\w+ \( \))$/u;
 const post=snapshot.exec(after.text);
 if(!post){
  // A scalar getter may be re-read directly in the final comparison.
  // Short circuiting is safe only when the loop itself would exit.
  const before=lines[end-3]!;
  const snap=/^var (\w+) : (?:int|float) = (\w+ \( \)(?: \. [xyzw])?)$/u.exec(before.text);
  if(!snap||before.col!==base||!/^\w+ \( \)$/u.test(after.text)||snap[1]===guard)return false;
  return ['<=','>='].some(op=>{
   const test=snap[2]+' '+op+' '+snap[1]+' :';
   return condition.text==='if '+test||(/^[A-Za-z_]\w*$/u.test(guard)&&condition.text==='if '+guard+' and '+test);
  });
 }
 let cursor=end-3;
 while(cursor>=3&&lines[cursor]!.text==='break'&&lines[cursor]!.col>base&&
       lines[cursor-1]!.col===base&&/^if .+ :$/u.test(lines[cursor-1]!.text))cursor-=2;
 if(cursor<1||lines[cursor]!.col!==base||!/^\w+ \( \)$/u.test(lines[cursor]!.text)||
    lines[cursor-1]!.col!==base)return false;
 const pre=snapshot.exec(lines[cursor-1]!.text);
 if(!pre||pre[1]===post[1]||pre[2]!==post[2]||pre[3]!==post[3])return false;
 return condition.text.slice(3,-2).split(' or ').every(term=>{
  const m=/^(\w+)( \. [xyzw])? (<=|>=) (\w+)( \. [xyzw])?$/u.exec(term);
  return !!m&&m[1]===post[1]&&m[4]===pre[1]&&m[2]===m[5]&&!!m[2]===post[2]!.startsWith('Vector');
 });
}
// A local cursor can only cross a fixed bound if the direction of its
// checked update agrees with the loop condition. Require a direct back edge.
function checkedCursor(a:T[],g:Region):boolean{
 if(g.incomplete||g.body.some(t=>['continue','for','while','await',';'].includes(t.s)))return false;
 const head=g.guard.map(t=>t.s).join(' ');
 const guard=/^(\w+) (<=?|>=?) (\w+(?:\.\d+)?)$/u.exec(head);
 if(!guard||guard[1]===guard[3])return false;
 const cursor=guard[1]!,limit=guard[3]!,up=guard[2]!.startsWith('<');
 const local=a.slice(Math.max(0,g.head-350),g.head);
 const start=local.findLastIndex(t=>t.s==='func');
 if(start<0||!local.some((t,i)=>i>start&&t.s==='var'&&local[i+1]?.s===cursor&&t.col===a[g.head]!.col))return false;
 const rows:{col:number;text:string}[]=[];
 let row=-1;
 for(const t of g.body){
  if(t.row!==row){rows.push({col:t.col,text:t.s});row=t.row;}
  else rows.at(-1)!.text+=' '+t.s;
 }
 if(rows.length<4)return false;
 const base=rows[0]!.col;
 const [init,check,exit,set]=rows.slice(-4);
 if(!init||!check||!exit||!set||init.col!==base||check.col!==base||set.col!==base||
    exit.col<=base||exit.text!=='break'||rows.some(r=>r.col<base))return false;
 const next=/^var (\w+) : (?:(?:int|float) )?= (\w+) ([+-]) (?:\w+|\d+\.\d+)$/u.exec(init.text);
 if(!next||next[1]===cursor||next[1]===limit||next[2]!==cursor||next[3]!== (up?'+':'-'))return false;
 if(check.text!=='if '+next[1]+(up?' <= ':' >= ')+cursor+' :'||set.text!==cursor+' = '+next[1])return false;
 const mutation=new RegExp('(?:^| )('+cursor+'|'+limit.replace('.','\\.')+') (?:[-+*/%] ?)?= ');
 return !rows.slice(0,-4).some(r=>mutation.test(r.text));
}
function guardedCarry(g:Region):boolean{
 if(g.incomplete||!g.body.length||g.body.some(t=>['continue','while','for',';','await'].includes(t.s)))return false;
 const lines:{col:number;text:string}[]=[];
 let last=-1;
 for(const t of g.body){
  if(t.row!==last){lines.push({col:t.col,text:t.s});last=t.row;}
  else lines.at(-1)!.text+=' '+t.s;
 }
 const n=lines.length,base=lines[0]!.col;
 if(lines.some(l=>l.col<base))return false;
 const guard=g.guard.map(t=>t.s).join(' ');
 if(measuredProgress(lines,base,guard))return true;
 if(n<8)return false;
 const at=(i:number)=>lines[i]?.text??'';
 const assignment=/^(\w+) = (\w+)$/u.exec(at(n-1));
 if(!assignment||lines[n-1]!.col!==base)return false;
 const [,remaining,carry]=assignment;
 if(!/^\w+ \( (?:\w+(?: , \w+)* )?\)$/u.test(guard))return false;
 const same=carry+' == '+remaining;
 const branch=at(n-5);
 if(branch!=='if '+same+' and '+guard+' :'||at(n-2)!=='break'||
    lines[n-5]!.col!==base||lines[n-4]!.col<=base||lines[n-3]!.col!==lines[n-4]!.col||
    lines[n-2]!.col<=lines[n-3]!.col)return false;
 const post=/^var (\w+) : (int|float|Vector[234]i?) = (\w+ \( \))$/u.exec(at(n-4));
 const pre=/^var (\w+) : (int|float|Vector[234]i?) = (\w+ \( \))(.*)$/u.exec(at(n-7));
 if(!pre||!post||pre[2]!==post[2]||pre[3]!==post[3]||pre[1]===post[1]||
    pre[4]&&!pre[4].startsWith(' if '+same+' else '))return false;
 if(!/^(\w+)(?: \. \w+)* \( \)$/u.test(at(n-6))||lines.slice(n-8,n-5).some(l=>l.col!==base))return false;
 const step=/^var (\w+) : (?:float|int) = max[fi]? \( (\w+) - (\w+) , 0(?:\.0+)? \)$/u.exec(at(n-8));
 if(!step||step[1]!==carry||step[2]!==remaining||carry===remaining)return false;
 if(!lines.slice(0,n-8).some(l=>l.col===base&&new RegExp('^var '+step[3]+' : (float|int) = max[fi]? \\( \\w+ , 0(\\.0+)? \\)$').test(l.text)))return false;
 if(lines.slice(0,n-8).some(l=>new RegExp('^('+step[3]+'|'+remaining+') (?:[-+*/]?=) ').test(l.text)))return false;
 const condition=at(n-3);
 if(!condition.startsWith('if ')||!condition.endsWith(' :'))return false;
 return condition.slice(3,-2).split(' or ').every(term=>{
  const check=/^(\w+)( \. [xyzw])? (<=|>=|==) (\w+)( \. [xyzw])?$/u.exec(term);
  return check&&check[1]===post[1]&&check[4]===pre[1]&&check[2]===check[5];
 });
}
function inspect(rows:Row[],scan:Scan,gd=false):{reason:QualityReason;line:number}|undefined{
 const a=lex(rows,scan);
 for(let i=0;i<a.length;i++){
  if(!['while','for'].includes(tok(a,i))||tok(a,i-1)==='.')continue;
  if(++scan.loops>MAX_LOOPS){scan.partial=true;return;}
  const g=region(a,i,scan);if(!g||!a.slice(i,g.end+1).some(t=>t.change))continue;
  const found=reason(a,g,scan);
  if(gd&&found==='callback-may-restore-state'&&guardedCarry(g))continue;
  if(gd&&found==='cursor-may-repeat'&&checkedCursor(a,g))continue;
  if(found)return {reason:found,line:a[i]!.n};
 }
}
export function assessResolvedQuality(diff:string,compact=false):ResolvedQuality{
 if(typeof diff!=='string'||!diff)return empty('unavailable');
 const scan:Scan={partial:diff.length>MAX_CHARS,saw:false,loops:0,work:0};
 const all=diff.slice(0,MAX_CHARS).split('\n',MAX_ROWS+1);if(all.length>MAX_ROWS){scan.partial=true;all.length=MAX_ROWS;}
 let codeFile=true,gd=false,result:{reason:QualityReason;line:number}|undefined;
 for(let i=0;i<all.length;i++){const line=all[i]!.replace(/\r$/,'');
  if(line.startsWith('diff --git ')){codeFile=true;continue;}
  if(line.startsWith('+++ ')){codeFile=sourceExt.test(line.slice(4));gd=compact&&line.endsWith('.gd');continue;}
  const m=/^@@ -(\d{1,8})(?:,(\d{1,8}))? \+(\d{1,8})(?:,(\d{1,8}))? @@(?: |$)/u.exec(line);if(!m)continue;
  let left=Number(m[2]??1),right=Number(m[4]??1),n=Number(m[3]),removed=false,j=i+1;const rows:Row[]=[];
  while((left>0||right>0)&&j<all.length){
   const v=all[j]!,k=v[0];if(k==='\\'){j++;continue;}
   if(k==='-'){if(left<=0)break;left--;removed=true;}
   else if(k===' '||k==='+'){if(right<=0||k===' '&&left<=0)break;if(k===' ')left--;right--;
    if(codeFile){
     const s=v.slice(1).replace(/\r$/,''),prev=rows.at(-1);
     // A deleted trailing guard can be followed by a dedented line outside the
     // loop. Mark the adjacent surviving row, without linting removed source.
     if(removed&&prev&&k===' '&&/^\s*/.exec(s)![0].replaceAll('\t','    ').length<=/^\s*/.exec(prev.s)![0].replaceAll('\t','    ').length)prev.change=true;
     rows.push({s,n,change:removed||k==='+'});
    }n++;removed=false;
   }else break;j++;
  }
  i=j-1;if(left||right)scan.partial=true;
  if(!codeFile)continue;scan.saw=true;
  if(removed&&rows.length)rows[rows.length-1]!.change=true;
  if(!result)result=inspect(rows,scan,gd);
 }
 const inspection=scan.partial?'partial':scan.saw?'observed':'unavailable';
 return result?{v:1,inspection,risk:'progress-sensitive-loop',...result}:empty(inspection);
}
