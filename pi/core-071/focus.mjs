// Bound expensive reads to a small, explicitly authorized change surface.
import {imports} from '../core-072/imports.mjs';
// The caller validates the original R02 proposal first, then proves every
// expanded line using the normal host read. No raw source is sent here.
export function focusPlan(answer,sources,writable){
  if(!writable?.size||writable.size>3||!answer.ranges.some(r=>writable.has(r.path)))return;
  const files=sources.filter(s=>writable.has(s.path));
  if(files.length!==writable.size)return;
  const maxBytes=files.length===1?3000:4400;
  let bytes=0;
  const ranges=[];
  for(const {path,text,revision} of files){
    bytes+=Buffer.byteLength(text);
    const endLine=text.replace(/\n$/,'').split('\n').length;
    if(!text.trim()||endLine>160||bytes>maxBytes)return;
    ranges.push({path,revision,startLine:1,endLine,role:'related',score:0});
  }
  // Resolve only literal sibling imports against the already filtered snapshot.
  // No filesystem lookups and no path guessing.
  const extras=[];
  for(const f of files){
    const dir=f.path.slice(0,f.path.lastIndexOf('/')+1);
    for(const m of f.text.matchAll(/\bfrom\s*['"]\.\/([\w.-]+\.[cm]?[jt]sx?)['"]/g)){
      const dep=sources.find(s=>s.path===dir+m[1]);
      if(!dep||writable.has(dep.path)||extras.includes(dep)||!dep.text.trim())continue;
      if(dep.text.split('\n').length<=60&&Buffer.byteLength(dep.text)<=1400)extras.push(dep);
    }
  }
  if(files.length===1&&bytes>=1600){
    for(const dep of extras.sort((a,b)=>b.text.length-a.text.length)){
      if(bytes+Buffer.byteLength(dep.text)>4400||ranges.length>=3)continue;
      bytes+=Buffer.byteLength(dep.text);
      ranges.push({path:dep.path,revision:dep.revision,startLine:1,endLine:dep.text.replace(/\n$/,'').split('\n').length,role:'import',score:0});
    }
  }
  if(files.length>1&&bytes<=3000){
    const deps=imports(files,sources,Math.min(3000,5600-bytes));
    if(deps.length){
      ranges.push(...deps);
      return {answer:{...answer,ranges},limits:{maxBytes:5600,maxRanges:ranges.length},split:files.length};
    }
  }
  return {answer:{...answer,ranges},limits:{maxBytes:Math.max(maxBytes,bytes),maxRanges:ranges.length}};
}

export function concisePlan(info){
  if(!info?.seeded)return 'Use existing evidence first. Batch only missing definitions. Avoid speculative alternatives.';
  return (info.focused?'Full initial edit targets are attached.':'Ranked excerpts are attached.')+
    ' Submit edit immediately when supported. Keep analysis brief. Prefer few contiguous range replacements. Verify exact original inclusive line numbers including closing braces. No narration.';
}
