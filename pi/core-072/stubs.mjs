// Only infer a missing edit from a named Python stub in an explicit
// implementation task. A write allowlist by itself is not a task list.
export function namedStubs(task,sources,writable){
  if(!writable?.size||writable.size>8||!/(?:\bimplement\b|реализовать|реализуй|реалізувати)/iu.test(task))return [];
  const names=new Set([...task.matchAll(/\x60(?:[\w.]+\.)?([A-Za-z_]\w*)\s*\(/g)].map(m=>m[1]));
  if(/do not|don't|не менять|не изменять|оставить без изменений/iu.test(task))return [];
  const found=[];
  for(const {path,text} of sources){
    if(!path.endsWith('.py')||!writable.has(path))continue;
    const lines=text.split(/\r?\n/);
    for(let i=0;i<lines.length;i++){
      const name=/^def\s+(\w+)\([^)]*\):\s*$/.exec(lines[i])?.[1];
      if(!names.has(name))continue;
      let j=i+1;
      if(/^\s+""".*"""\s*$/.test(lines[j]??''))j++;
      if(/^\s+raise NotImplementedError\b/.test(lines[j]??'')){found.push(path);break}
    }
  }
  return found;
}
