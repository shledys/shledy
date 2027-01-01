import {subscription} from './limits.mjs'
import {accessFor} from './access.mjs'

export const meterKey=(sh,id)=>id+(id==='chatgpt'?':'+sh.authProfile:'')
const count=n=>n.toLocaleString('en-US')
export function footerUsage(sh,id,now=Date.now()){
 const rows=sh.meters?.get(meterKey(sh,id))
 const parts=[]
 if(id==='opencode-go'&&!sh.offlinePath&&sh.restrictions?.network!=='off'){
   const q=sh.goQuota
   const bars=[]
   if(q&&now-q.at<120000)for(const [name,label] of [['rolling','5h'],['weekly','week'],['monthly','month']]){
     const m=q.data?.[name]
     if(!Number.isInteger(m?.percent)||m.percent<0||m.percent>100||!['ok','rate-limited'].includes(m.status)||Date.parse(m.resetsAt)<=now)continue
     bars.push(label+' '+(100-m.percent)+'%')
   }
   if(bars.length)parts.push(bars.join(' · ')+' left')
   else if(sh.goPending)parts.push('Checking limits…')
   else parts.push('Plan —')
 }
 if(id==='chatgpt'&&!sh.offlinePath){
   const snap=sh.limitSnapshot
   const left=snap?.fields?.['x-ratelimit-remaining-requests']
   if(snap?.profile===sh.authProfile&&now-snap.at<60000&&/^\d+$/.test(left))parts.push('Rate limit '+left+' req left')
 }
 if(id==='antigravity'&&sh.acp?.contextUsage)parts.push(sh.acp.contextUsage)
 if(rows?.size){
   parts.push('Terminal')
   const list=Array.from(rows.values())
   const sum=k=>list.every(r=>Number.isSafeInteger(r[k])&&r[k]>=0)?list.reduce((n,r)=>n+r[k],0):null
   const n=sum('physicalPosts'),total=sum('total'),input=sum('input'),cached=sum('cached')
   if(n!=null)parts[parts.length-1]+=' '+count(n)+' req'
   if(total!=null)parts.push(count(total)+' tokens')
   if(input>0&&cached!=null&&cached<=input)parts.push('cache '+Math.round(1000*cached/input)/10+'%')
 }
 return parts.join(' · ')
}

// A usage lookup is independent of model calls. Never prompt or delay a turn for it.
export function quotaMonitor(sh,repaint,lookup=subscription,source=async()=> (await accessFor(sh)).check()){
 let current,last=-Infinity,controller,closed=false
 function stop(){controller?.abort();controller=null;sh.goPending=false}
 function refresh(force=false){
   const id=sh.getSelection().provider
   const mode=sh.restrictions?.network
   if(closed)return
   if(current!==id||force){stop();last=-Infinity;current=id;sh.goQuota=null}
   if(id!=='opencode-go'||sh.offlinePath||mode==='off'||mode==='ask'){
     stop()
     if(mode==='off'||sh.offlinePath)sh.goQuota=null
     return
   }
   if(controller||Date.now()-last<15000)return
   const active=controller=new AbortController()
   last=Date.now()
   sh.goPending=true
   Promise.resolve().then(source).then(path=>{
     if(active.signal.aborted)return
     return lookup(id,path,{signal:active.signal,onUsage:data=>{
       if(controller===active)sh.goQuota={at:Date.now(),data}
     }})
   }).catch(()=>{}).finally(()=>{
     if(controller===active){controller=null;sh.goPending=false;repaint()}
   })
 }
 const timer=setInterval(()=>{refresh();repaint()},60000)
 timer.unref?.()
 return {refresh,manual(data){stop();last=Date.now();sh.goQuota={at:last,data}},close(){closed=true;clearInterval(timer);stop()}}
}
