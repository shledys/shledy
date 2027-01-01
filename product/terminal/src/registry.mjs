import {catalog} from './catalog.mjs'
import {createHash} from 'node:crypto'

export const protocols=['chat-completions','responses','messages','generate-content']
const fixed={
 'openai-api':['https://api.openai.com/v1','OPENAI_API_KEY'],
 anthropic:['https://api.anthropic.com/v1','ANTHROPIC_API_KEY'],
 gemini:['https://generativelanguage.googleapis.com/v1beta/openai','GEMINI_API_KEY'],
 openrouter:['https://openrouter.ai/api/v1','OPENROUTER_API_KEY'],
 ollama:['http://127.0.0.1:11434/v1'],lmstudio:['http://127.0.0.1:1234/v1'],
 'llama-cpp':['http://127.0.0.1:8080/v1'],vllm:['http://127.0.0.1:8000/v1']
}
const aliases=new Map([['openai','openai-api'],['google','gemini'],['opencode','api-opencode']])
const excluded=new Set(['github-copilot','openai-chatgpt','openai-codex','opencode-go'])
const table=new Map()
export const modelOK=m=>typeof m==='string'&&/^[a-zA-Z0-9][\w./:-]{0,99}$/.test(m)
function add(id,name,kind,models=[]){table.set(id,{id,name,kind,models})}
add('opencode-go','OpenCode Go','subscription',['deepseek-v4.1-flash'])
add('chatgpt','ChatGPT','subscription')
for(const [id,name,rows] of catalog){
 if(excluded.has(id))continue
 const key=aliases.get(id)??id
 const models=rows.filter(([m,,routes])=>modelOK(m)&&(routes.length||Object.hasOwn(fixed,key)))
 if(models.length)add(key,name,'api',models.map(m=>m[0]))
}
const localModels={
 ollama:['qwen2.5-coder:14b','qwen2.5-coder:7b','deepseek-r1:14b','llama3.3:70b'],
 lmstudio:['local-model'],
 'llama-cpp':['local-model'],
 vllm:['local-model']
}
for(const [id,[,key]] of Object.entries(fixed)){
 if(!key)add(id,id,'local',localModels[id]??[])
 else if(!table.has(id))add(id,id,'api')
}
add('custom','Custom endpoint','custom')
export const providers=[...table.values()]
export const external=id=>table.has(id)&&table.get(id).kind!=='subscription'
export function endpoint(id,model,env=process.env){
 if(!external(id)||!modelOK(model))throw Error('INVALID_PROVIDER')
 let base,key,type=0
 if(Object.hasOwn(fixed,id)){[base,key]=fixed[id];if(id==='anthropic')type=2}
 else if(id==='custom'){
   const url=new URL(env.SHLEDY_CUSTOM_BASE_URL)
   const local=['127.0.0.1','[::1]'].includes(url.hostname)
   if(url.username||url.password||url.search||url.hash||!(url.protocol==='https:'||local&&url.protocol==='http:'))throw Error('INVALID_ENDPOINT')
   base=url.href.replace(/\/$/,'')
   type=protocols.indexOf(env.SHLEDY_CUSTOM_PROTOCOL||protocols[0])
   if(type<0)throw Error('INVALID_PROTOCOL')
   if(!local)key='SHLEDY_CUSTOM_KEY'
 }else{
   const row=catalog.find(([raw])=>(aliases.get(raw)??raw)===id)?.[2].find(([m])=>m===model)
   if(!row?.[2]?.length)throw Error('UNKNOWN_MODEL')
   ;[type,base]=row[2][0]
   // A new origin cannot silently inherit the key assigned to a previous one.
   const tag=createHash('sha256').update(id+' '+base).digest('hex').slice(0,8)
   key=('SHLEDY_'+id.replace(/\W/g,'_')+'_'+tag+'_KEY').toUpperCase()
 }
 const suffix=['/chat/completions','/responses','/messages','/models/'+encodeURIComponent(model)+':generateContent'][type]
 return {url:base+suffix,key,type,protocol:protocols[type]}
}
export function inspect(id,model,env=process.env){
 const p=table.get(id)
 if(!p)throw Error('UNKNOWN_PROVIDER')
 if(!external(id))return {...p,login:'shledy auth login '+id+(id==='opencode-go'?' --stdin':'')}
 const {url,key,protocol}=endpoint(id,model??p.models[0]??'model',env)
 return {id,model,protocol,endpoint:url,credential:key??null,credentialPresent:key?Boolean(env[key]):null}
}
export function listing(query=''){
 return providers.filter(p=>(p.id+' '+p.name).toLowerCase().includes(query.toLowerCase())).map(({models,...p})=>({...p,models:p.id==='chatgpt'?'live':models.length}))
}
