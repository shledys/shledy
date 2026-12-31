const url='https://opencode.ai/inference/go/v1/usage'
export function meters(usage,now=Date.now()){
 return Object.entries({rolling:'5 hours',weekly:'Weekly',monthly:'Monthly'}).map(([key,label])=>{
   const meter=usage?.[key],p=meter?.percent
   const prefix=label.padEnd(8)+'  '
   if(!Number.isInteger(p)||p<0||p>100||!['ok','rate-limited'].includes(meter.status))return prefix+'Unavailable'
   const at=typeof meter.resetsAt==='string'?Date.parse(meter.resetsAt):NaN
   const mins=Math.ceil((at-now)/60000)
   const time=Number.isFinite(at)?new Date(at).toLocaleString('en-GB',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}):null
   const wait=mins>0?' (in '+(mins>=1440?Math.floor(mins/1440)+'d ':'')+(mins>=60?Math.floor(mins%1440/60)+'h ':'')+mins%60+'m)':''
   return prefix+(100-p+'% left').padEnd(10)+'  '+p+'% used'+(meter.status==='rate-limited'?'  Limited':'')+'  '+(time?'Resets '+time+wait:'Reset unavailable')
 })
}
export async function subscription(provider,source,{offline=false,request=fetch,credential}={}){
 if(provider==='chatgpt')return ['ChatGPT   Check plan limits and resets at https://chatgpt.com/settings/usage']
 if(provider!=='opencode-go')return [provider+'   No subscription meter connected.']
 if(offline)return ['OpenCode Go   Offline. Live limits unavailable.']
 try{
   const key=await (credential??(await import('../../../pi/opencode-go.mjs')).goCredential)(source)
   const r=await request(url,{headers:{Authorization:'Bearer '+key},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(6000)})
   if(!r.ok)return ['OpenCode Go   '+({401:'Check your API key.',403:'Check your subscription.',429:'Try again later.'}[r.status]??'Limits unavailable.')]
   const {usage}=await r.json()
   return ['OpenCode Go   Subscription limits   ·   local time',...meters(usage)]
 }catch(e){return ['OpenCode Go   '+(e?.message==='GO_KEY_NOT_READY'?'Connect your Go account.':'Live limits unavailable. Try again later.')]}
}
