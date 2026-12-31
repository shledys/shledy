// Derive a short local check from a pair of operations in the request.
// No benchmark paths, expected outputs or judge material.
export function contractHint(task){
 const forward=/encod|serializ|форматир|кодирова|сериализ/iu;
 const inverse=/decod|deserializ|декод|десериализ|разбор/iu;
 if(!forward.test(task.replace(/(?:deserializ|десериализ|декодирова)/giu,''))||!inverse.test(task))return '';
 return ' Check one round trip with a boundary character inside data. Preserve the distinction between escaped data and structural delimiters until tokenization finishes. Respect specified normalization.';
}

// Small Go packages often split type declarations across sibling files.
// Surface only declaration names, never uncontrolled comments, bodies or literals.
export function packageNames(files,sources){
 if(files.length<2||!files.every(f=>f.path.endsWith('.go')))return [];
 const dir=files[0].path.slice(0,files[0].path.lastIndexOf('/')+1);
 const pkg=/^package\s+(\w+)/m.exec(files[0].text)?.[1];
 if(!pkg)return [];
 const names=new Set();
 for(const s of sources){
   if(!s.path.endsWith('.go')||s.path.endsWith('_test.go')||files.includes(s)||
      s.path.slice(0,s.path.lastIndexOf('/')+1)!==dir||/^package\s+(\w+)/m.exec(s.text)?.[1]!==pkg)continue;
   for(const m of s.text.matchAll(/^(?:func|var|type|const)\s+([a-zA-Z_]\w{0,39})\b/gm)){
     names.add(m[1]);if(names.size===14)return [...names];
   }
 }
 return [...names];
}
