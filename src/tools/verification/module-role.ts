/** Read-only, deliberately incomplete syntactic recognition. No project parser, resolver,
 * imports, subprocess or evaluation. Unknown program text can NEVER establish a passive module.
 * The small grammar below proves only the absence of test registration, not correct behavior. */
type Binding='node'|'mock'|'register'|'other';
type Decl={end:number;bindings:[string,Binding][]};
const registrars=new Set(['default','test','it','describe','suite']);
const ident=(x:string|undefined):x is string=>typeof x==='string'&&/^[A-Za-z_$][\w$]*$/u.test(x);
const quotedNode=(x:string|undefined)=>x==="'node:test'"||x==='"node:test"';
const binding=(x:string):Binding=>x==='mock'?'mock':registrars.has(x)?'register':'other';
function tokenize(text:string):string[]|null{
 if(text.length>65536)return null;
 const re=/\s+|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60|[A-Za-z_$][\w$]*|(?:0|[1-9]\d*)(?:\.\d+)?|=>|[^\s]/gu;
 const out:string[]=[];for(const m of text.matchAll(re)){
  const x=m[0];if(/^\s/u.test(x)||x.startsWith('//'))continue;if(x.startsWith('/*')){if(!x.endsWith('*/'))return null;continue;}
  out.push(x);if(out.length>8192)return null;
 }return out;
}
function required(t:string[],i:number){return t[i]==='require'&&t[i+1]==='('&&quotedNode(t[i+2])&&t[i+3]===')';}
/** Recognize direct static node:test bindings, including renamed named bindings. */
function declaration(t:string[],i:number):Decl|null{
 const esm=t[i]==='import';if(!esm&&!['const','let','var'].includes(t[i]??''))return null;i++;
 const bindings:[string,Binding][]=[];let directName:string|undefined;
 if(esm&&quotedNode(t[i]))return {end:i+1,bindings};
 if(esm&&ident(t[i])&&t[i]!=='type'){directName=t[i++]!;bindings.push([directName,'node']);if(t[i]===',')i++;}
 if(t[i]==='{'){
  i++;while(t[i]!=='}'){
   const key=t[i++];if(!ident(key))return null;let local=key;
   if(t[i]===(esm?'as':':')){i++;if(!ident(t[i]))return null;local=t[i++]!;}
   bindings.push([local,binding(key)]);if(t[i]===','){i++;continue;}if(t[i]!=='}')return null;
  }i++;
 }else if(esm&&t[i]==='*'&&t[i+1]==='as'&&ident(t[i+2])){bindings.push([t[i+2]!,'node']);i+=3;}
 else if(!esm&&ident(t[i])){directName=t[i++]!;bindings.push([directName,'node']);}
 else if(!directName)return null;
 if(esm){if(t[i]!=='from'||!quotedNode(t[i+1]))return null;i+=2;}
 else{if(t[i++]!=='='||!required(t,i))return null;i+=4;
  if(directName&&t[i]==='.'&&ident(t[i+1])){bindings[0]![1]=binding(t[i+1]!);i+=2;}
 }return {end:i,bindings};
}
function confirmsRegistration(t:string[]):boolean{
 const names=new Map<string,Binding>();
 for(let i=0;i<t.length;i++){const d=declaration(t,i);if(d)for(const [key,val] of d.bindings)names.set(key,val);}
 function at(i:number):{end:number;kind:Binding}|null{
  let kind:Binding|undefined,j=i;if(required(t,i)){kind='node';j+=4;}else{kind=names.get(t[i]??'');j++;}if(!kind)return null;
  if(kind==='node'&&t[j]==='.'&&ident(t[j+1])){kind=binding(t[j+1]!);j+=2;}
  return {end:j,kind};
 }
 for(let i=0;i<t.length;i++){
  // Simple declarative aliases only. Unknown indirection is ambiguous and requires a scope.
  if(['const','let','var'].includes(t[i]??'')&&ident(t[i+1])&&t[i+2]==='='){
   const a=at(i+3);if(a&&(a.kind==='register'||a.kind==='node')&&[';','',','].includes(t[a.end]??''))names.set(t[i+1]!,a.kind);
  }
  const a=at(i);if(!a||(a.kind!=='register'&&a.kind!=='node'))continue;let j=a.end;
  if(t[j]==='.'&&['skip','todo','only'].includes(t[j+1]??''))j+=2;
  if(t[j]==='(')return true;
 }return false;
}
function closedHelper(t:string[]):boolean{
 let i=0,seen=false;const b=new Map<string,Binding>(),get=()=>t[i],take=(s:string)=>t[i]===s?(i++,true):false;
 const takeId=()=>ident(t[i])?t[i++]:undefined;
 // Literals and arithmetic on the declared parameters only. No getters, calls or arbitrary bodies.
 function fn():boolean{
  const classic=take('function');if(classic&&ident(get()))i++;
  const args=new Set<string>();
  if(take('(')){if(!take(')')){while(true){const arg=takeId();if(!arg||args.has(arg))return false;args.add(arg);if(take(')'))break;if(!take(','))return false;}}}
  else {if(classic)return false;const arg=takeId();if(!arg)return false;args.add(arg);}
  if(!classic&&!take('=>'))return false;const body=take('{');if(classic&&!body||body&&!take('return'))return false;
  let count=0;while(true){const v=t[i++];if(v===undefined||!(args.has(v)||/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v))||++count>64)return false;
   if(!['+','-','*','/','%'].includes(get()??''))break;i++;}
  if(body){take(';');if(!take('}'))return false;}return true;
 }
 if(get()==="'use strict'"||get()==='"use strict"'){i++;take(';');}
 while(i<t.length){
  if(take(';'))continue;const d=declaration(t,i);
  if(d){for(const [x,k] of d.bindings){if(b.has(x)||k==='other')return false;b.set(x,k);}i=d.end;seen=true;continue;}
  if(take('exports')){if(!take('.')||!takeId())return false;}
  else if(take('module')){if(!take('.')||!take('exports'))return false;if(take('.')&&!takeId())return false;}
  else if(take('export')){if(!take('const')||!takeId())return false;}
  else return false;
  if(!take('='))return false;
  const val=b.get(get()??'');if(val==='node'||val==='mock'){
   i++;if(val==='node'&&(!take('.')||!take('mock')))return false;
   if(!take('.')||!take('fn')||!take('(')||!fn()||!take(')'))return false;
  }else if(!fn())return false;
  seen=true;take(';');
 }return seen;
}
export function moduleShape(text:string,hasNodeTest:boolean):'entry'|'passive'|'unknown'{
 const t=tokenize(text);if(!t)return 'unknown';
 // An interpolated template can execute JS; never prove a passive module through it.
 if(closedHelper(t))return 'passive';
 return hasNodeTest&&confirmsRegistration(t)?'entry':'unknown';
}
