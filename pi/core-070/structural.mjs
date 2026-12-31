// Single-line transformations only. Never fetch missing source or modify
// SDK calls in place. The standard edit pipeline still verifies every write.
export const help=' Long lines: {at,cond} if test, {at,rhs} assignment, {at,arg:N,text} call (1-based).';
const features=['cond','rhs','arg'];
const own=(o,k)=>Object.hasOwn(o,k);
const languages=/\.(?:[cm]?[jt]sx?|pyw?|gd|rs|go)$/i;

export function enableParts(definitions) {
  const p=definitions.find(t=>t.name==='edit').parameters.properties;
  const variant=p.ops.items.anyOf.find(x=>x.properties?.at);
  Object.assign(variant.properties,{cond:{type:'string',minLength:1},rhs:{type:'string',minLength:1},
    arg:{type:'integer',minimum:1,maximum:64}});
  variant.anyOf.push({required:['cond']},{required:['rhs']});
}
export function describeParts(tools) {
  return tools.map(t=>t.name==='edit'?{...t,description:t.description+help}:t);
}

// Record top-level syntax, ignoring nested literals and balanced groups.
// Reject templates, escaped continuations, regex literals and block comments
// instead of guessing where an expression ends.
function scan(line,hash,allowBrace=false) {
  const stack=[],groups=[],commas=[],equals=[],colons=[];
  let quote='',end=line.length;
  for(let i=0;i<line.length;i++) {
    const c=line[i], n=line[i+1];
    if(quote) {
      if(c==='\\')i++;
      else if(c===quote)quote='';
      continue;
    }
    if(hash?c==='#':c==='/'&&n==='/'){end=i;break;}
    if(c==='"'||c==="'"){
      if(line.startsWith(c.repeat(3),i))return;
      quote=c;continue;
    }
    if(c==='`'||c==='\\'||c==='/'||c==='#'||c==='*'&&n==='/')return;
    if('([{'.includes(c)){stack.push(i);continue;}
    if(')]}'.includes(c)){
      const start=stack.pop();
      if(start===undefined||'([{'.indexOf(line[start])!==')]}'.indexOf(c))return;
      if(!stack.length)groups.push([start,i]);
      continue;
    }
    if(stack.length)continue;
    if(c===',')commas.push(i);
    if(c===':')colons.push(i);
    if(c==='='&&!/[!<>=+\-*%&|^?]/.test(line[i-1]??'')&&n!=='='&&n!=='>')equals.push(i);
  }
  if(allowBrace && stack.length===1 && line[stack[0]]==='{' && !line.slice(stack[0]+1,end).trim())stack.pop();
  if(quote||stack.length)return;
  const code=line.slice(0,end).trimEnd().replace(/;$/,'').trimEnd();
  if(!code||code.includes(';'))return;
  return {code,groups,commas,equals,colons,end};
}

function bounds(line,f,op,hash) {
  const {code,groups,equals,commas}=f;
  if(commas.length)return;
  if(own(op,'cond')) {
    const head=/^\s*(?:if|elif|else\s+if|while)\b\s*/.exec(code);
    if(!head||equals.length)return;
    const start=head[0].length;
    if(hash)return code.endsWith(':')&&f.colons.length===1?[start,code.length-1]:undefined;
    const outer=groups.find(([a])=>a===start&&line[a]==='(');
    if(outer && /^\s*\{?\s*$/.test(code.slice(outer[1]+1)))return [start+1,outer[1]];
    return;
  }
  if(own(op,'rhs')){
    if(equals.length!==1 || /[+*\-.&|?:=<>%]$/.test(code) || !/^\s*(?:(?:export|const|let|var|mut|static|final)\s+)*[a-zA-Z_$][\w$]*(?:\.[\w$]+)*(?:\s*:\s*[\w.]+)?\s*$/.test(code.slice(0,equals[0])))return;
    return [equals[0]+1,code.length];
  }
  if(!Number.isSafeInteger(op.arg)||op.arg<1||op.arg>64||groups.length!==1)return;
  const [start,stop]=groups[0];
  if(line[start]!=='('||stop!==code.length-1||
    !/^\s*(?:(?:return|await)\s+)*(?:[\w$]+\.)*[a-zA-Z_$][\w$]*$/.test(code.slice(0,start))||
    /\b(?:if|elif|while|switch|for|catch|return|throw|with|match)\s*$/.test(code.slice(0,start)))return;
  const inside=line.slice(start+1,stop);
  if(/[<>;]|\blambda\b/.test(inside))return;
  const args=scan(inside,hash);
  if(!args||args.end!==inside.length)return;
  const separators=[start,...args.commas.map(n=>n+start+1),stop];
  if(op.arg>=separators.length)return;
  return [separators[op.arg-1]+1,separators[op.arg]];
}

export function expandLine(path,line,op) {
  const kind=features.find(k=>own(op,k));
  if(!kind||!Number.isSafeInteger(op.at)||op.at<1||typeof line!=='string'||
    !languages.test(path)||line.length>8192||Object.keys(op).length!==(kind==='arg'?3:2))return;
  const replacement=kind==='arg'?op.text:op[kind];
  if(typeof replacement!=='string'||!replacement.trim()||replacement.length>2048||
    /[\0\r\n;\u2028\u2029]/.test(replacement))return;
  const hash=/\.(?:gd|pyw?)$/i.test(path);
  const value=scan(replacement,hash), source=scan(line,hash,kind==='cond'&&!hash);
  if(!source||!value||value.end!==replacement.length||value.commas.length||value.equals.length||
     hash&&kind==='cond'&&value.colons.length)return;
  const span=bounds(line,source,op,hash);
  if(!span || kind==='arg' && /[<>]|\blambda\b/.test(replacement))return;
  let [a,b]=span;
  while(a<b&&/\s/.test(line[a]))a++;
  while(a<b&&/\s/.test(line[b-1]))b--;
  if(a===b)return;
  if(kind==='arg' && /^(?:\.\.\.|\*|[a-zA-Z_]\w*\s*=(?!=))/.test(line.slice(a,b)))return;
  const text=line.slice(0,a)+replacement+line.slice(b);
  return text===line?undefined:{at:op.at,text};
}

export function expandParts(calls,visible,step) {
  const out=[];
  let count=0;
  for (const call of calls) {
    const args=structuredClone(call.args);
    for(const file of args.files??[args]){
      for(const field of ['ops','operations']){
        const ops=file[field];
        if(!Array.isArray(ops))continue;
        for(const [i,op] of ops.entries()){
          if(!op||typeof op!=='object'||!features.some(k=>own(op,k)))continue;
          const source=visible?.get(file.path);
          if(!source||source.bad||own(file,'revision')&&file.revision!==source.revision)return;
          const expanded=expandLine(file.path,source.rows.get(op.at),op);
          if(!expanded)return;
          ops[i]=expanded;
          count++;
        }
      }
    }
    out.push({...call,args});
  }
  if(count)step('parts-070',{count});
  return count?out:calls;
}
