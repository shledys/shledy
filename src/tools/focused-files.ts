import type {ToolResult} from '../contracts/index.js';

/** A display heuristic, not a parser or evidence of authorship/behavior. Covers ONLY a
 * short, visibly delimited declaration in an explicitly named file. The actual source
 * lines/revision are used unchanged. Ambiguous or long regions keep the old match-only view. */
type MatchGroup={lo:number;hi:number;hits:number[]};
const columns=(s:string)=>s.match(/^[\t ]*/u)![0];
function tinyBlock(lines:readonly string[],n:number,directed=false):[number,number]|null{
 for(let a=n;a>=Math.max(1,n-(directed?8:3));a--){
  const start=lines[a-1]!,m=/^([ \t]*)(?:(?:export|public|private|static|async)\s+)*(?:function|def|func|fn)\s+[\p{L}_$][\p{L}\p{N}_$]*\s*\([^()\n]{0,100}\)\s*(?:(?:->|:)\s*[A-Za-z_][A-Za-z0-9_. |]{0,40})?\s*[:{]\s*$/u.exec(start);
  if(!m)continue;
  const indent=m[1]!,braces=start.trimEnd().endsWith('{');let hi=a;
  for(let b=a+1;b<=Math.min(lines.length,a+(directed?15:7));b++){
   const row=lines[b-1]!,trim=row.trim();
   if(braces&&columns(row)===indent&&/^\};?$/u.test(trim)){hi=b;break;}
   if(trim&&(!row.startsWith(indent)||columns(row).length<=indent.length)){if(!braces&&hi>=n&&hi>a)return [a,hi];hi=a;break;}
   if(!braces&&trim)hi=b;
   if(!braces&&b===lines.length&&hi>=n&&hi>a)return [a,hi];
  }
  if(braces&&hi>=n&&hi>a)return [a,hi];
 }
 return null;
}
export function scopedSearchContext(lines:readonly string[],hits:number[],fallback:MatchGroup[],directed=false):MatchGroup[]{
 if(!hits.length||hits.length>3)return fallback;
 const regions:MatchGroup[]=[];for(const n of hits){const bounds=tinyBlock(lines,n,directed);if(!bounds)return fallback;
  const [lo,hi]=bounds,last=regions.at(-1);if(last&&lo<=last.hi+1){last.hi=Math.max(last.hi,hi);last.hits.push(n);}else regions.push({lo,hi,hits:[n]});
 }
 // Never add a wide context by default. Explicit context=0 disables this choice completely.
 let extra=0;const requested=new Set(hits);for(const g of regions)for(let n=g.lo;n<=g.hi;n++)if(!requested.has(n))extra+=Buffer.byteLength(lines[n-1]!)+1;
 return extra<=(directed?768:384)?regions:fallback;
}
/** Advice never modifies or supplies a revision for the next write. The normal plan/apply barriers remain authoritative. */
export function focusedEditAdvice(r:ToolResult):ToolResult{
 if(r.status!=='rejected'&&r.status!=='unknown')return r;
 let next:string|undefined;
 switch(r.data?.code){
  case 'STALE':case 'NO_MATCH':case 'AMBIGUOUS':
   next='Read the exact target range again (forceFull=true); supply its current revision and a unique literal.';break;
  case 'PROTECTED':case 'PATH_DENIED':case 'EACCES':case 'EPERM':
   next='This target is not writable by this tool. Do not retry the protected operation.';break;
  case 'PARTIAL':case 'REPLAY_DIVERGED':case 'OPERATION_ID_REUSE':
   next='Inspect the current diff and per-file outcomes. Do not replay this write.';break;
  case 'NO_CHANGE':next='Inspect the current diff; do not report an unchanged replacement as an applied edit.';break;
 }
 return next?{...r,output:r.output+'\n'+next}:r;
}
