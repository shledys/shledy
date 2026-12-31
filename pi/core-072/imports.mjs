// Literal dependencies only. Resolve inside the admitted catalog, never on disk.
export function siblings(files){
  const names=new Set();
  for(const {path,text} of files){
    const dir=path.slice(0,path.lastIndexOf('/')+1);
    if(path.endsWith('.rs'))for(const m of text.matchAll(/^\s*(?:pub\s+)?use\s+(?:crate|self)::(\w+)::/gm))names.add(dir+m[1]+'.rs');
    if(path.endsWith('.py'))for(const m of text.matchAll(/^\s*from\s+\.(\w+)\s+import\s+/gm))names.add(dir+m[1]+'.py');
  }
  return names;
}

export function imports(files,sources,room){
  const names=siblings(files),picked=[];
  if(!names.size)return picked;
  const candidates=sources.filter(s=>names.has(s.path)&&!files.some(f=>f.path===s.path));
  for(const s of candidates){
    if(picked.length>=3)break;
    const lines=s.text.split(/(?<=\n)/);
    if(s.path.endsWith('.py')&&lines.length>50){
      // Prefer complete data class declarations over unrelated parsing code.
      const first=lines.findIndex(l=>/^class\s/.test(l));
      if(first<0)continue;
      const end=lines.findIndex((l,i)=>i>first&&/^def\s/.test(l));
      lines.splice(end<0?lines.length:end);
    }
    if(s.path.endsWith('.rs')){
      const first=lines.findIndex(l=>/^pub enum\s/.test(l));
      const end=lines.findIndex((l,i)=>i>first&&/^}\s*$/.test(l));
      if(first>=0&&end>first)lines.splice(end+1);
    }
    const n=Buffer.byteLength(lines.join(''));
    if(n>room||n<1||lines.length>110)continue;
    picked.push({path:s.path,revision:s.revision,startLine:1,endLine:lines.length,role:'import',score:0});
    room-=n;
  }
  return picked;
}
