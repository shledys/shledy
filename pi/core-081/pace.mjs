// A manifest is repository data, so deliver it with excerpts, never in system instructions.
export function manifest(paths,writable){
 const allowed=new Set(writable);
 const out=[],limit=2400;
 let bytes=0;
 for(const path of [...writable,...paths.filter(p=>!allowed.has(p))]){
   const line=(allowed.has(path)?'rw ':'r  ')+JSON.stringify(path);
   if(bytes+Buffer.byteLength(line)+1>limit)return out.join('\n')+'\n[More files: use find or ls.]';
   out.push(line);bytes+=Buffer.byteLength(line)+1;
 }
 return out.join('\n');
}

export function pacing(pi,stats,{maxRequests=9}={}){
 let round=0,remaining=9400,nudged=0,afterEdit=false;
 Object.assign(stats,{rounds:0,shortened:0,firstEditRound:null,notices:0});
 pi.on('turn_start',async()=>{stats.rounds=++round;remaining=9400});
 function edit(){
   stats.firstEditRound??=round;
   if(!afterEdit){
     afterEdit=true;
     return 'Edit applied. Complete any outstanding changes now, otherwise finish briefly. No readback needed.';
   }
 }
 function narrow(text,input,writable,clip){
   if(input.limit!=null&&input.limit<=100)return text;
   const late=round>2&&!afterEdit;
   const cap=late?Math.max(1200,Math.min(remaining,stats.ready?2800:4100)):Math.max(2400,Math.min(remaining,writable?7200:4200));
   if(late)stats.constrained=(stats.constrained??0)+1;
   const next=clip(text,input.offset??1,cap);
   remaining-=Buffer.byteLength(next);
   if(next!==text)stats.shortened++;
   return next;
 }
 function notice(text){
   if(stats.edits||round===nudged||round<1)return text;
   let note;
   if(round===Math.max(1,maxRequests-2))note='Budget nearly exhausted. Use the next response for the necessary edits if supported by the evidence.';
   else if(round===2||round===4)note=(stats.ready?'Target code is visible. Edit now where supported. ':'Move to implementation where supported. ')+'If blocked identify one missing fact and request only its range (limit up to 100).';
   if(!note)return text;
   nudged=round;stats.notices++;
   return text+'\n[Host: '+note+']';
 }
 return {edit,narrow,notice};
}
