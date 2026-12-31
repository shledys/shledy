import {divergence} from '../core-084/pack.mjs';
import fs from 'node:fs';
import {join} from 'node:path';
const size=Buffer.byteLength;
export function edgeCases(task){
 const cases=[];
 const pair=(name,inputs)=>cases.push({name,inputs});
 if(/unicode|utf-?8|байт|символ/iu.test(task))pair('encoding',['','a','é','😀','e\u0301']);
 if(/range|limit|bound|диапазон|границ|лимит|переполн/iu.test(task))pair('bounds',[-1,0,1,Number.MAX_SAFE_INTEGER]);
 if(/empty|пуст|спис|array|collection/iu.test(task))pair('cardinality',[[],[1],[1,1]]);
 if(/parse|format|render|разбор|рендер|формат/iu.test(task))pair('spacing',['',' ','\n','a\n','a\r\nb']);
 if(/cancel|timeout|отмен|тайм/iu.test(task))pair('sequence',['before','during','after','twice']);
 return cases;
}
export function contract(task,docs=''){
 const text=task.slice(0,60000),groups=edgeCases(text);
 const clauses=text.split(/\r?\n/).filter(l=>/^\s*(?:[-*]|\d+[.)])\s|must\b|shall\b|долж|обязат/iu.test(l));
 const symbols=new Set(),ledger=[];
 for(const l of clauses){
   const names=[];ledger.push(names);
   if(/remove|delete|do not|удали|не меня|нельзя/iu.test(l))continue;
   for(const m of l.matchAll(/\x60([A-Za-z_]\w{2,50})\s*\([^()\n]{0,60}\)\x60/g))if(symbols.size<12||symbols.has(m[1])){symbols.add(m[1]);names.push(m[1])}
 }
 const examples=[];
 for(const [,code] of (text+'\n'+docs.slice(0,48000)).matchAll(/\x60{3}(?:text|plain|output)?[ \t]*\r?\n([^\x60]{1,900})\x60{3}/gi)){
   const lines=code.split(/\r?\n/).filter(l=>l&&l.length<=95&&!/^\s*(?:\.\.\.|#|\/\/)/.test(l));
   if(lines.length>=2&&lines.some(l=>/\{[a-z_]\w*(?::[^}]+)?\}/i.test(l)))examples.push(lines.slice(0,8));
   if(examples.length===2)break;
 }
 return {text,groups,units:/code points?|unicode scalar|кодовых точ|юникод.?.?символ/iu.exec(text)?.[0],ledger,symbols:[...symbols],examples,clauses:clauses.length};
}
export function checklist(c){
 const parts=[];
 if(c.groups.length)parts.push('Edge inputs to consider once: '+c.groups.map(g=>g.name+' '+JSON.stringify(g.inputs)).join('; '));
 if(c.examples.length)parts.push('Expected layout from docs (data, preserve punctuation and blank lines):\n'+c.examples.map(x=>x.join('\n')).join('\n'));
 return parts.join('\n').slice(0,800);
}
export function assess(c,changed){
 const code=[...changed.values()].join('\n');
 const missing=c.symbols.filter(n=>!new RegExp('\\b'+n+'\\b').test(code));
 const warnings=[];
 if(divergence(c.text,code))warnings.push('A fallback may bypass separator checks. Check a bare literal with an internal separator if required.');
 // Look for format rows consisting of a padding field and literal delimiter.
 for(const lines of c.examples)for(const line of lines){
   const m=/^\{[A-Za-z_]\w*\}([ \t]*[|:;>~-]+)$/.exec(line);
   if(!m||!code.includes(m[1].trim())||!/(?:write|print|format|render|push|append)/i.test(code))continue;
   const hasRow=code.split(/\r?\n/).some(l=>l.includes(m[1]+'"')||l.includes(m[1]+"'")||l.includes(m[1]+'\\n'));
   if(!hasRow)warnings.push('Check standalone layout row '+JSON.stringify(line)+' before finishing.');
 }
 const cases=c.groups.flatMap(g=>g.inputs.map(input=>({name:g.name,input})));
 const probes=cases.map(({name,input})=>{
   if(name==='encoding')return {name,input,points:[...input].length,bytes:size(input)};
   if(name==='spacing')return {name,input,lines:input.split('\n').length};
   if(name==='cardinality')return {name,input,count:input.length};
   return {name,input};
 });
 const ledger=c.ledger.map(names=>!names.length?'manual':names.some(n=>missing.includes(n))?'unseen':'mentioned');
 // Counterexamples to common, incompatible representations. Never run workspace code on host.
 if(probes.some(p=>p.points===1&&p.bytes===4)&&/code points?|unicode scalar|кодовых точ|юникод.?.?символ/iu.test(''+c.units)
    &&/\b(?:Buffer\.byteLength|as_bytes\(\)\.len|len\(\[\]byte)\(/.test(code))
   warnings.push('Check length units on U+1F600 (1 scalar, 4 UTF-8 bytes).');
 return {ledger,missing,warnings:[...new Set(warnings)],probes};
}
export function prepare(task,source,snapshot){
 const file=snapshot.files.find(f=>/^readme(?:\.md|\.rst)?$/i.test(f.path));
 const docs=file&&fs.statSync(join(source,file.path)).size<128000?fs.readFileSync(join(source,file.path),'utf8'):'';
 return contract(task,docs);
}
export function dense(task,sources,writable){
 const bytes=sources.reduce((n,s)=>n+size(s.text),0);
 if(sources.length!==writable.length||!sources.length)return false;
 if(sources.length===1)return bytes<=23200;
 if(bytes<=34900)return true;
 if(bytes>51200||sources.some(s=>/\.(md|rst|mdx)$/i.test(s.path)))return false;
 const refs=sources.filter(s=>task.includes(s.path.split('/').at(-1)));
 return refs.length>=2||sources.length>=3;
}
