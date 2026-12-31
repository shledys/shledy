// Explicit numbered directives only. A file being writable is never a requirement.
export function requiredFiles(task,allowed){
  if(!Array.isArray(allowed)||allowed.length<2)return [];
  const paths=new Set();
  for(const line of task.split(/\r?\n/)){
    const m=/^\s*(?:\d+[.)]|[-*])\s+(?:implement|update|modify|edit|change|fix|реализовать|реализуй|обновить|обнови|изменить|измени|исправить|исправь|реалізувати|оновити|змінити)\s+([^:\n]{1,240})(?::|$)/iu.exec(line);
    if(!m||/\b(?:optional|if|unless|or|only if)\b|(?:если|или|опциональ|при необходимости|якщо|або)/iu.test(m[1]))continue;
    const target=/(?:^|\s(?:in|inside|в|у)\s+)\x60([a-z0-9_.\/-]+)\x60[.!]?\s*$/iu.exec(m[1]);
    if(target&&allowed.includes(target[1]))paths.add(target[1]);
  }
  return paths.size>=2&&paths.size<=8?[...paths]:[];
}
