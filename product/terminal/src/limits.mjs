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
export async function subscription(provider,source,{offline=false,request=fetch,credential,rows,snapshot,onUsage,signal}={}){
 if(provider!=='opencode-go'){
  const all=Array.from(rows?.values()??[])
  const sum=k=>all.length&&all.every(x=>Number.isSafeInteger(x[k]))?all.reduce((n,x)=>n+x[k],0).toLocaleString('en-US'):'—'
  const lines=[(provider==='chatgpt'?'ChatGPT':provider)+' · this terminal · '+all.length+' sessions']
  if(all.length)lines.push('Requests '+sum('physicalPosts')+' · input '+sum('input')+' · cached '+sum('cached')+' · output '+sum('output')+' · total '+sum('total'))
  if(provider==='chatgpt'){
   if(snapshot&&Object.keys(snapshot.fields).length){
    lines.push('Rate limits at '+new Date(snapshot.at).toLocaleTimeString()+' · separate from plan usage')
    for(const k of ['requests','tokens']){
     const left=snapshot.fields['x-ratelimit-remaining-'+k]
     const reset=snapshot.fields['x-ratelimit-reset-'+k]
     if(left||reset)lines.push(k+' remaining '+(left??'—')+' · reset interval '+(reset??'—'))
    }
    if(snapshot.fields['retry-after'])lines.push('Retry after '+snapshot.fields['retry-after']+'s')
   }
   lines.push('Plan remaining and reset not reported by ChatGPT · https://chatgpt.com/settings/usage')
  }else lines.push('Provider balance unavailable.')
  return lines
 }
 if(offline)return ['OpenCode Go   Offline. Live limits unavailable.']
 try{
   const key=await (credential??(await import('../../../pi/opencode-go.mjs')).goCredential)(source)
   const r=await request(url,{headers:{Authorization:'Bearer '+key},redirect:'error',cache:'no-store',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(6000)]):AbortSignal.timeout(6000)})
   if(!r.ok)return ['OpenCode Go   '+({401:'Check your API key.',403:'Check your subscription.',429:'Try again later.'}[r.status]??'Limits unavailable.')]
   const {usage}=await r.json()
   onUsage?.(usage)
   return ['OpenCode Go   Subscription limits   ·   local time',...meters(usage)]
 }catch(e){return ['OpenCode Go   '+(e?.message==='GO_KEY_NOT_READY'?'Connect your Go account.':'Live limits unavailable. Try again later.')]}
}
