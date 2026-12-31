/**
 * Opt-in union of at most eight names. No user regex execution or extra tree
 * scans. Keep ||, spaced | and unsupported expressions literal. The only
 * shorthand beyond names is a trailing opening parenthesis or assignment.
 */
export function literalChoice(query:string, enabled=false): (line:string)=>number {
  const literal = (text:string) => (line:string) => line.indexOf(text);
  if (!enabled || !query.includes('|')) return literal(query);
  if (query.includes('\\|')) return literal(query.replaceAll('\\|','|'));
  const terms = query.split('|');
  if (terms.length>8 || terms.some(t=>!/^[$\p{L}_][$\p{L}\p{N}_. ()=,:'"]{0,79}(?:\\?\(|\\s\*=)?$/u.test(t)))
    return literal(query);
  const choices = [...new Set(terms)].map(t=>{
    if (!t.endsWith('\\s*=')) return literal(t.replace('\\(','('));
    const name=t.slice(0,-4);
    return (line:string)=>{
      for (let i=line.indexOf(name); i!==-1; i=line.indexOf(name,i+1)) {
        let j=i+name.length;
        while (line[j]===' ' || line[j]==='\t') j++;
        if (line[j]==='=') return i;
      }
      return -1;
    };
  });
  return line=>{
    let first=-1;
    for (const locate of choices) {
      const at=locate(line);
      if (at>=0 && (first<0 || at<first)) first=at;
    }
    return first;
  };
}
