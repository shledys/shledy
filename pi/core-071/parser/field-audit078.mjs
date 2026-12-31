// Offline experiment only. No code execution or compiler. An associated
// constant may legitimately have another type; never use this as a write gate.
import './index.mjs';
import {parse} from '@ast-grep/napi';
const nodes=(x,kind)=>x.findAll({rule:{kind}});
const numeric=/^(?:[iu](?:8|16|32|64|128|size)|f(?:32|64))$/;
export function suspiciousFields(text){
 if(typeof text!=='string'||text.length>250000)return [];
 const root=parse('rust',text).root(),fields=new Map(),seen=new Set(),findings=[];
 for(const item of root.children()){
   if(!['struct_item','enum_item'].includes(item.kind()))continue;
   const typename=item.field('name')?.text();
   if(!typename)continue;
   const variants=item.kind()==='struct_item'?[item]:nodes(item,'enum_variant');
   for(const v of variants){
     const owner=item===v?typename:typename+'::'+v.field('name')?.text();
     const body=v.field('body');
     if(body?.kind()!=='field_declaration_list')continue;
     for(const f of nodes(body,'field_declaration')){
       const id=owner+'.'+f.field('name')?.text();
       fields.set(id,seen.has(id)?null:f.field('type')?.text());
       seen.add(id);
     }
   }
 }
 for(const expr of nodes(root,'struct_expression')){
   const owner=expr.field('name')?.text(),body=expr.field('body');
   if(!body)continue;
   for(const field of body.children().filter(n=>n.kind()==='field_initializer')){
     const id=owner+'.'+field.field('field')?.text(),expected=fields.get(id);
     if(!expected||!numeric.test(expected))continue;
     const value=field.field('value');
     if(!value)continue;
     const qual=value.kind()==='scoped_identifier'&&/^([A-Z]\w*)::[A-Z][A-Z_0-9]*$/.exec(value.text());
     if(qual||['boolean_literal','string_literal','char_literal','array_expression','tuple_expression'].includes(value.kind()))
       findings.push({id,expected,kind:qual?'qualified-constant':value.kind(),line:field.range().start.line+1});
   }
 }
 return findings;
}
function progress(text){
 const map=new Map();
 if(text.length>250000)return map;
 for(const loop of nodes(parse('rust',text).root(),'while_expression')){
   const condition=loop.field('condition')?.text().replace(/\s+/g,'');
   const cursor=/^([A-Za-z_]\w*)</.exec(condition)?.[1];
   if(!cursor)continue;
   const assignments=nodes(loop,'assignment_expression').filter(n=>n.field('left')?.text()===cursor);
   const direct=assignments.filter(n=>n.field('right')?.kind()==='identifier'&&n.field('right').text()!==cursor);
   const incremental=assignments.some(n=>n.field('right')?.text().replace(/\s+/g,'').startsWith(cursor+'+'));
   map.set(condition,map.has(condition)?null:{cursor,direct:direct.length,incremental,line:loop.range().start.line+1});
 }
 return map;
}
export function reviewRust(old,text){
 const prior=progress(old);
 const signatures=new Set(suspiciousFields(old).map(x=>JSON.stringify([x.id,x.expected,x.kind])));
 const flags=suspiciousFields(text).filter(x=>!signatures.has(JSON.stringify([x.id,x.expected,x.kind])));
 for(const [key,v] of progress(text)){
   if(v?.incremental&&!v.direct&&prior.get(key)?.direct)
     flags.push({kind:'cursor-assignment-removed',line:v.line,id:v.cursor});
 }
 return flags;
}
