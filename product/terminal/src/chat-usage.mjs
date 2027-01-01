// Only metadata from the active Shledy connection. Never inspect another app's session.
const failures=new Map([
 ['SUBSCRIPTION_SHARING_USAGE_LIMIT_EXCEEDED','Sharing limit reached'],
 ['SUBSCRIPTION_SHARING_WORKPLACE_INDIVIDUAL_USAGE_LIMIT_EXCEEDED','Workspace limit reached'],
 ['SUBSCRIPTION_SHARING_USAGE_UNAVAILABLE','Usage temporarily unavailable']
])
export function recordChatStop(sh,key,code){
 const reason=failures.get(String(code).toUpperCase())
 if(reason)sh.limitSnapshot={key,at:Date.now(),reason}
}
export function chatUsage(sh,key,now=Date.now()){
 const snap=sh.limitSnapshot
 const recent=snap?.key===key&&now>=snap.at&&now-snap.at<60000
 const fields=recent?snap.fields??{}:{}
 const windows=new Map()
 for(const kind of ['primary','secondary']){
   const prefix='x-codex-'+kind+'-'
   const minutes=fields[prefix+'window-minutes']
   const percent=fields[prefix+'used-percent']
   const seconds=fields[prefix+'reset-at']
   if(!['300','10080'].includes(minutes)||!/^\d{1,3}(?:\.\d{1,6})?$/.test(percent)||Number(percent)>100||!/^\d{10}$/.test(seconds))continue
   const reset=Number(seconds)*1000
   if(reset<=now||reset-now>Number(minutes)*60000+60000)continue
   const label=minutes==='300'?'5h':'week'
   windows.set(label,{label,left:Number((100-Number(percent)).toFixed(6)),reset})
 }
 const values=[...windows.values()]
 const n=fields['x-ratelimit-remaining-requests']
 const rate=/^\d{1,16}$/.test(n)?'Rate limit · '+n+' req left':null
 const reason=snap?.key===key&&snap.reason
 const footer=reason?(recent?'ChatGPT · ':'Last request · ')+reason:values.length?'Provider · '+values.map(w=>w.label+' '+w.left+'%').join(' · ')+' left':
   rate?'ChatGPT · '+rate:'ChatGPT plan · /usage'
 const rows=['ChatGPT plan']
 if(reason)rows.push('Last request · '+reason+' · '+new Date(snap.at).toLocaleTimeString('en-GB'))
 if(values.length){
   rows.push('Provider windows · local time')
   for(const {label,left,reset} of values)rows.push(label+' · '+left+'% left · Resets '+new Date(reset).toLocaleString('en-GB',{hourCycle:'h23'}))
 }
 if(rate)rows.push(rate)
 rows.push('Check the separate Shledy allowance in ChatGPT settings.','Manage usage · https://chatgpt.com/settings/usage')
 return {footer,rows}
}