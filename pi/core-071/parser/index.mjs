import {parse,registerDynamicLanguage} from '@ast-grep/napi';
import go from '@ast-grep/lang-go';
import rust from '@ast-grep/lang-rust';
import python from '@ast-grep/lang-python';

registerDynamicLanguage({go,rust,python});
export function syntaxLine(lang,text){
  const root=parse(lang,text).root();
  const issue=root.find({rule:{kind:'ERROR'}});
  if(issue)return issue.range().start.line+1;
  // Missing closing punctuation may be represented by zero-width tokens.
  const stack=[root];
  let budget=60000;
  while(stack.length&&budget-->0){
    const node=stack.pop();
    if(['}',']',')'].includes(node.kind())&&!node.text())return node.range().start.line+1;
    const children=node.children();
    // The Python grammar also accepts a bare try suite. CPython requires
    // at least one handler or a finally clause at this exact nesting level.
    if(lang==='python'&&node.kind()==='try_statement'&&
       !children.some(c=>['except_clause','except_group_clause','finally_clause'].includes(c.kind())))
      return node.range().start.line+1;
    for(const child of children)stack.push(child);
  }
  return stack.length?null:0;
}

export function duplicate075(lang,text){
  if(lang==='rust'&&/#\s*\[\s*cfg/.test(text))return;
  let children;
  try{children=parse(lang,text).root().children()}catch{return}
  const names=new Set();
  for(let node of children){
    if(node.kind()==='export_statement')node=node.field('declaration')??node;
    if(!['function_declaration','function_item','function_definition'].includes(node.kind()))continue;
    const name=node.field('name')?.text();
    if(!name||name==='_'||(lang==='go'&&name==='init'))continue;
    if(lang==='python'){
      // Repeated definitions can be deliberate rebinding. Only flag identical copies.
      if(names.has(node.text()))return node.range().start.line+1;
      names.add(node.text());
    }else{
      // Script-level JS permits redeclaration. Do not reject it.
      if(lang==='JavaScript'&&!/^\s*(import|export)\s/m.test(text))continue;
      if(names.has(name))return node.range().start.line+1;
      names.add(name);
    }
  }
}
