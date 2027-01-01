import {meters,subscription} from './limits.mjs'
import {accessFor} from './access.mjs'
import {endpoint,providers} from './registry.mjs'
export const meterKey=(sh,id)=>id+(id==='chatgpt'?':'+sh.authProfile:'')
const local=id=>providers.some(p=>p.id===id&&p.kind==='local')
const supported=['opencode-go','deepseek','openrouter']
function current(sh,id){
 const q=sh.quotaData
 return q?.key===meterKey(sh,id)&&Date.now()-q.at<120000?q:null
}
function valid(m,now){
 return Number.isInteger(m?.percent)&&m.percent>=0&&m.percent<=100&&['ok','rate-limited'].includes(m.status)&&!(Date.parse(m.resetsAt)<=now)
}
export function footerUsage(sh,id,now=Date.now()){
 if(local(id))return 'Local'
 if(sh.offlinePath||sh.restrictions?.network==='off')return 'Offline'
 if(id==='chatgpt')return chatStatus(sh,now)
 const q=current(sh,id),bars=[]
 if(q?.balance)return q.balance
 for(const [name,label] of [['rolling','5h'],['weekly','week'],['monthly','month']]){
   const m=q?.data?.[name]
   if(valid(m,now))bars.push(label+' '+(100-m.percent)+'%')
 }
 if(bars.length)return bars.join(' · ')+' left'
 if(sh.quotaPending===meterKey(sh,id))return 'Checking limits…'
 const snap=sh.limitSnapshot
 if(snap?.key===meterKey(sh,id)&&now-snap.at<60000){
  const r=snap.fields['x-ratelimit-remaining-requests']
  if(/^\d+$/.test(r))return 'Rate limit · '+r+' req left'
 }
 return 'Quota unavailable'
}
function chatStatus(sh,now){
 const snap=sh.limitSnapshot
 if(snap?.key===meterKey(sh,'chatgpt')&&now>=snap.at&&now-snap.at<60000){
   if(snap.blocked)return 'ChatGPT · usage limit reached'
   const n=snap.fields?.['x-ratelimit-remaining-requests']
   if(/^\d{1,16}$/.test(n))return 'ChatGPT · rate limit · '+n+' req left'
 }
 return 'ChatGPT plan · /usage'
}
export function quotaRows(sh,id){
 if(id==='chatgpt'){
   const status=chatStatus(sh,Date.now())
   return [status==='ChatGPT plan · /usage'?'ChatGPT plan':status,
    'ChatGPT does not report the remaining plan percentage or reset time here.',
    'Manage usage · https://chatgpt.com/settings/usage']
 }
 const q=current(sh,id)
 if(q?.data){
   const data=Object.fromEntries(Object.entries(q.data).filter(([,m])=>valid(m,Date.now())))
   const rows=meters(data).filter(x=>!x.endsWith('Unavailable'))
   if(rows.length)return ['OpenCode Go · local time',...rows]
 }
 if(local(id))return ['Local provider · no subscription quota']
 const value=footerUsage(sh,id)
 return [id+' · '+value]
}
export function balanceText(id,json){
 if(id==='openrouter'){
  const left=json?.data?.limit_remaining
  if(Number.isFinite(left)&&left>=0)return 'Key limit · $'+left.toFixed(4)+' left'
 }
 if(id==='deepseek'&&Array.isArray(json?.balance_infos)){
  const values=json.balance_infos.filter(m=>['USD','CNY'].includes(m?.currency)&&/^-?\d{1,12}(\.\d{1,12})?$/.test(m.total_balance)).map(m=>m.total_balance+' '+m.currency)
  if(values.length)return 'Balance · '+values.slice(0,2).join(' · ')
 }
}
async function balance(sh,id,signal){
 const {key,url}=endpoint(id,sh.getSelection().model,sh.env)
 const host=id==='deepseek'?'https://api.deepseek.com':'https://openrouter.ai'
 if(!sh.env[key]||new URL(url).origin!==host)return
 const r=await fetch(host+(id==='deepseek'?'/user/balance':'/api/v1/key'),{headers:{Authorization:'Bearer '+sh.env[key]},redirect:'error',cache:'no-store',signal})
 if(r.ok)return balanceText(id,await r.json())
 await r.body?.cancel()
}
export function quotaMonitor(sh,repaint,lookup=subscription,source=async()=> (await accessFor(sh)).check()){
 let active,last=-Infinity,controller,closed=false,pending
 function stop(){controller?.abort();controller=null;sh.quotaPending=null;pending=null}
 function refresh(force=false,explicit=false){
   const id=sh.getSelection().provider,key=meterKey(sh,id),mode=sh.restrictions?.network
   if(closed)return
   if(active!==key||force){stop();last=-Infinity;active=key;sh.quotaData=null}
   if(!supported.includes(id)||sh.offlinePath||mode==='off'||(mode==='ask'&&!explicit)){
     stop()
     if(mode==='off'||sh.offlinePath)sh.quotaData=null
     return
   }
   if(controller)return pending
   if(Date.now()-last<(explicit?5000:45000))return
   const ctl=controller=new AbortController()
   const signal=AbortSignal.any([ctl.signal,AbortSignal.timeout(16000)])
   last=Date.now()
   sh.quotaPending=key
   pending=Promise.resolve().then(async()=>{
     let data,amount
     if(id==='opencode-go'){
       const path=await source()
       signal.throwIfAborted()
       await lookup(id,path,{signal,onUsage:d=>{data=d}})
     }else amount=await balance(sh,id,signal)
     if(controller===ctl&&!signal.aborted)sh.quotaData={key,at:Date.now(),data,balance:amount}
   }).catch(()=>{}).finally(()=>{
     if(controller===ctl){controller=null;sh.quotaPending=null;repaint()}
   })
   return pending
 }
 const timer=setInterval(()=>{refresh();repaint()},60000)
 timer.unref?.()
 return {refresh,close(){closed=true;clearInterval(timer);stop()}}
}
