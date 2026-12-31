// Operates only on evidence already attached to the current provider request.
// No filesystem fallback, guessed revisions, path aliases or ambient model state.
const signature = /^(?:static\s+)?func\s+[\p{L}_][\p{L}\p{N}_]*\s*\(.*\)\s*(?:->\s*[^:#]+)?\s*:\s*(?:#.*)?$/u;

function span(op) {
  if (!op || typeof op !== 'object') return null;
  if ('at' in op) return [op.at,op.at];
  if ('start' in op) return [op.start,op.end ?? op.start];
  if ('after' in op) return [op.after || 1,op.after || 1];
  if ('before' in op) return [op.before,op.before];
  if ('del' in op) return Array.isArray(op.del) ? op.del : [op.del,op.del];
  if ('delStart' in op) return [op.delStart,op.delEnd];
  return null;
}

export function missingAnchors(edits, visible) {
  const gaps = new Set();
  for (const {args} of edits) for (const entry of args.files ?? [args]) {
    const path = entry?.path;
    const ops = entry?.ops ?? entry?.operations;
    if (!path || !Array.isArray(ops) || ops.length>32) continue;
    const source = visible?.get(path);
    if (source?.bad || (entry.revision !== undefined && source && entry.revision !== source.revision)) continue;
    for (const op of ops) {
      const [start,end] = span(op) ?? [];
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<1 || end<start || end-start>=400) continue;
      for (let n=start;n<=end;n++) {
        if (source?.rows.has(n)) continue;
        const first=n;
        while (n<end && !source?.rows.has(n+1)) n++;
        gaps.add(path+':'+first+'-'+n);
        if (gaps.size>=5) return [...gaps];
      }
    }
  }
  return [...gaps];
}

// Preserve a one-line GDScript declaration only when both the visible old
// body and the replacement are indented statements. Do not infer any text
// from outside the original range. Explicit delete/rename is never rewritten.
export function protectBody(call, visible, kept) {
  const {path,revision,operations} = call.args;
  if (typeof path!=='string' || !path.endsWith('.gd') || !Array.isArray(operations)) return call;
  const f=visible?.get(path);
  if (!f || f.bad || f.revision!==revision) return call;
  const next=operations.map(op=>{
    const {start,end,newText}=op;
    if (!Number.isSafeInteger(start) || start<1 || !Number.isSafeInteger(end) || end<start ||
        end-start>=400 || typeof newText!=='string' || !newText.trim()) return op;
    const header=f.rows.get(start);
    if (!header || !signature.test(header) || !/^[ \t]+\S/.test(newText)) return op;
    const oldBody=[];
    for(let i=start+1;i<=end;i++){
      const row=f.rows.get(i);
      if(row===undefined) return op;
      oldBody.push(row);
    }
    const oldIndent=oldBody.find(x=>x.trim())?.match(/^[ \t]+/)?.[0];
    if (!oldIndent || oldBody.some(x=>x.trim()&&!x.startsWith(oldIndent)) ||
        !newText.startsWith(oldIndent) || newText.split('\n').some(x=>x.trim()&&!x.startsWith(oldIndent))) return op;
    kept.push({path,line:start});
    return {...op,newText:header+'\n'+newText};
  });
  return {...call,args:{...call.args,operations:next}};
}

// Emit one short decision after a closed round. Only numeric counters and
// constant text become instructions, never repository or task fragments.
export function evidenceHint(visible,{rounds,rows,left,deltaRows}) {
  if (!visible || rounds<2 || rounds>4 || left<2 || rows<24) return '';
  let functions=0;
  for(const file of visible.values()) {
    if (file.bad) continue;
    for(const row of file.rows.values()) {
      if (/^\s*(?:(?:static|export|async|pub|public|private)\s+)*(?:func|function|fn|def)\s+[\w$]+\s*\(/u.test(row)) functions++;
    }
  }
  if (functions<2 && (rows<100 || rounds<3)) return '';
  if (rounds===2 && rows<90) return '';
  if (rounds===4 && deltaRows>40) return '';
  return rows+' lines. Edit if ready, else batch gaps.';
}

// "operations" is sometimes a list of file groups. Translate just that
// unambiguous envelope before Pi validates it. Never translate file IDs,
// exact replacements, mixed operations, permissions or explicit revisions.
export function normalizeGroups(c) {
  if (c.name!=='edit' || !Array.isArray(c.args.operations) ||
      !c.args.operations.length || c.args.operations.length>16 ||
      Object.keys(c.args).some(k=>!['operations','finalSummary'].includes(k))) return c;
  const {operations,...rest}=c.args;
  if (!operations.every(f=>f && typeof f.path==='string' && Array.isArray(f.ops) &&
       Object.keys(f).every(k=>['path','ops','revision'].includes(k)))) return c;
  return {...c,args:{...rest,files:operations}};
}
