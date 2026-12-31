/**
 * workspaceDiff wraps all edits to a file in one hunk. Restore unchanged
 * interiors for lexical review only. Keep the complete before and after sides,
 * including surrounding control flow. Never change the patch or its digest.
 */
export function reviewDiff(diff:string):string{
 if(diff.length>196608||diff.includes('\\ No newline at end of file'))return diff;
 let budget=2_000_000;
 const rows=diff.split('\n'),out:string[]=[];
 for(let k=0;k<rows.length;){
  if(!rows[k]!.startsWith('@@ ')){out.push(rows[k++]!);continue;}
  out.push(rows[k++]!);
  while(rows[k]?.startsWith(' '))out.push(rows[k++]!);
  const start=k;
  while(rows[k]?.startsWith('-'))k++;
  const mid=k;
  while(rows[k]?.startsWith('+'))k++;
  const m=mid-start,n=k-mid;
  if(m<6||n<6){out.push(...rows.slice(start,k));continue;}
  budget-=(m+1)*(n+1);
  if(budget<0)return diff;
  const old=rows.slice(start,mid).map(x=>x.slice(1));
  const now=rows.slice(mid,k).map(x=>x.slice(1));
  const width=n+1,table=new Uint16Array((m+1)*width);
  for(let i=m-1;i>=0;i--)for(let j=n-1;j>=0;j--){
   const at=i*width+j;
   table[at]=old[i]===now[j]?1+table[at+width+1]!:Math.max(table[at+1]!,table[at+width]!);
  }
  let i=0,j=0;
  while(i<m||j<n){
   const at=i*width+j;
   if(i<m&&j<n&&old[i]===now[j]){out.push(' '+old[i++]);j++;}
   else if(j===n||i<m&&table[at+width]!>=table[at+1]!)out.push('-'+old[i++]);
   else out.push('+'+now[j++]);
  }
 }
 return out.join('\n');
}
