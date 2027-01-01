import {google} from './antigravity.mjs'
import {spawn} from 'node:child_process'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {providers,inspect,modelOK} from './registry.mjs'
import {goProfileDir,providerAvailability,resolveSelection} from './providers.mjs'
import {EFFORTS} from './constants.mjs'
import {authorize} from './grants.mjs'
import {accessFor} from './access.mjs'

const popular=['chatgpt','anthropic','gemini','opencode-go','openrouter','deepseek','xai','ollama','mistral','groq']
const names={chatgpt:'OpenAI / ChatGPT',anthropic:'Anthropic / Claude',gemini:'Google / Gemini','opencode-go':'OpenCode Go / Zen',xai:'xAI / Grok',ollama:'Ollama'}
const pairs={chatgpt:'openai-api','opencode-go':'api-opencode'}
const byId=new Map(providers.map(p=>[p.id,p]))
const rank=p=>popular.includes(p.id)?popular.indexOf(p.id):popular.length
export const providerRows=providers.filter(p=>!Object.values(pairs).includes(p.id))
 .sort((a,b)=>rank(a)-rank(b)||a.name.localeCompare(b.name,'en'))
 .map(p=>[names[p.id]||p.name,p.id==='gemini'?'Antigravity / API key':pairs[p.id]?'Subscription / API key':p.kind==='api'?'API key · '+p.id:p.kind,'/connect '+p.id])

export function openLogin(url){
 if(!/^http:\/\/127\.0\.0\.1:\d+\/continue\/[\w-]+$/.test(url))throw Error('Unexpected login URL')
 const child=spawn(join(process.env.SystemRoot,'explorer.exe'),[url],{windowsHide:true,stdio:'ignore'})
 child.on('error',()=>{}) // The one-time local link is also visible in the terminal.
 child.unref()
}
export async function chatCatalog(sh,login,signal){
 const {LocalBudget}=await import('../../../dist/src/budget/index.js')
 const {SiwcProvider}=await import('../../../dist/src/provider/index.js')
 const budget=new LocalBudget(':memory:')
 try{
  const client=new SiwcProvider({stateDir:sh.authDir,profile:sh.authProfile,budget,experimentalRouting:'both'})
  try{
   if(login)await client.login({signal,onVisit:url=>{
    sh.writeOut('Continue in your browser. If needed open this local link:')
    sh.writeOut(url)
    sh.notice('Waiting for ChatGPT · Ctrl+C cancel')
    openLogin(url)
   }})
   sh.notice('Loading ChatGPT models · Ctrl+C cancel')
   return await client.listModels(undefined,signal)
  }finally{await client.dispose()}
 }finally{budget.close()}
}
export function chatSelection(sh,model,effort){
 const found=sh.chatModels?.find(m=>m.slug===model)
 if(!found)return resolveSelection({provider:'chatgpt',model,effort},sh.getSelection())
 const levels=found.efforts?.length?found.efforts:EFFORTS
 if(effort&&!levels.includes(effort))throw Error('Unsupported effort')
 const current=sh.getSelection().effort
 return {provider:'chatgpt',model,effort:effort??(levels.includes(current)&&current!=='none'?current:levels.includes('medium')?'medium':levels[0])}
}
export async function connect(sh,id,requested,{catalog=chatCatalog,modelOnly=false}={}){
 const say=text=>sh.writeOut(text)
 const pick=(title,rows)=>sh.reader.prompt(title,rows)
 const secret=()=>sh.reader.prompt('Paste key · hidden',null,true)
 if(id==='antigravity')return google(sh,modelOnly?'model':'connect',requested)
 if(id==='gemini'&&!modelOnly&&!requested){
  const path=await pick('Google connection',[
   ['Google Antigravity','Google sign-in · external agent','acp'],
   ['Gemini API key','Shledy engine · API billing','api']])
  if(!path)return
  if(path==='acp')return google(sh,'connect')
 }
 if(!byId.has(id))return say('Unknown provider. Open /connect to choose one.')
 if(sh.offlinePath)return say('Offline replay · connections disabled.')
 const configured=providerAvailability({coreOk:true,authDir:sh.authDir,profile:sh.authProfile,env:sh.env}).find(p=>p.id===id)?.credentialPresent
 let login=false
 if(!modelOnly&&!requested&&Object.hasOwn(pairs,id)){
  const chat=id==='chatgpt'
  const methods=[[chat?'ChatGPT subscription':'OpenCode Go',chat?'Sign in with browser':'Subscription key','subscription'],[chat?'OpenAI API key':'OpenCode Zen API key','Separate API billing','api']]
  if(configured&&chat)methods.push(['Use saved ChatGPT profile',sh.authProfile,'saved'])
  if(configured&&!chat)methods[0]=['OpenCode Go','Saved subscription key','saved']
  const method=await pick('Connection method',methods)
  if(!method)return
  if(method==='api')id=pairs[id]
  login=method==='subscription'
 }
 const p=byId.get(id)
 let rows=p.models.map(m=>[m,p.name,m])
 let pending
 if(id==='chatgpt'){
  if(!sh.chatModels||login||!modelOnly&&!requested){
   if(sh.restrictions?.network==='off')return say('Network disabled.')
   if(sh.restrictions?.network==='ask'){
    await (await accessFor(sh)).check()
    if(!await authorize(sh,'network','ChatGPT sign-in and model catalog'))return
   }
   const controller=new AbortController()
   sh.reader.setInterruptHandler(()=>controller.abort())
   try{
    sh.notice('Connecting to ChatGPT · Ctrl+C cancel')
    sh.chatModels=undefined
    const models=await catalog(sh,login||!configured,controller.signal)
    sh.chatModels=models.filter(m=>modelOK(m.slug)).map(m=>({...m,displayName:String(m.displayName||m.slug).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ')}))
    if(!sh.chatModels.length){sh.chatModels=undefined;return say('No models available for this profile. Check ChatGPT plan access.')}
    say('Success · ChatGPT connected · '+sh.chatModels.length+' models')
   }catch(e){
    if(controller.signal.aborted)return say('Sign-in cancelled.')
    if(e.code==='plan_permission_not_granted')return say('ChatGPT plan access was not granted. Reconnect or select OpenAI API key for separate billing.')
    if(e.code==='profile_identity_mismatch')return say('Different account. Choose a new profile with /auth NAME.')
    return say('ChatGPT connection failed. Use /connect → ChatGPT subscription to sign in again. Check plan access and network.')
   }finally{sh.reader.setInterruptHandler(null)}
  }
  rows=sh.chatModels.map(m=>[m.slug,m.displayName,m.slug])
 }else if(id==='opencode-go'){
  if(!configured){
   say('OpenCode Go subscription key · stored locally in plaintext. Esc to cancel.')
   const key=await secret()
   if(!key)return
   const {manageGo}=await import('../../../pi/integration/auth.mjs')
   try{await manageGo(goProfileDir({...sh.env,SHLEDY_090_GO_PROFILE_DIR:''}),'login',Readable.from([key]))}
   catch{return say('Could not save Go key. Check its format and profile.')}
   say('Go key saved · checked on first request.')
  }
 }else{
  if(id==='custom'&&!sh.env.SHLEDY_CUSTOM_BASE_URL)return say('Set SHLEDY_CUSTOM_BASE_URL first.')
  // Separate endpoints may require separate keys, even for a single vendor.
  const routes=new Map()
  if(!requested&&id!=='api-opencode')for(const [m] of rows){
   const route=inspect(id,m,sh.env)
   if(!routes.has(route.credential))routes.set(route.credential,[route.endpoint,route.protocol,m])
  }
  const sample=requested||(routes.size>1?await pick('API endpoint',[...routes.values()]):p.models[0]||'model')
  if(!sample)return
  const info=inspect(id,sample,sh.env)
  if(info.credential){
   const host=new URL(info.endpoint).host
   const use=info.credentialPresent&&!modelOnly&&!requested?await pick('API key', [['Use configured key',host,'saved'],['Enter another key','This session only','new']]):'saved'
   if(!use)return
   if(!info.credentialPresent||use==='new'){
    say(host+' · API billing · session only · Esc to cancel')
    const key=await secret()
    if(!key)return
    if(!/^[!-~]{1,2048}$/.test(key.trim()))return say('Invalid key format.')
    pending=key.trim()
    say('Key entered · checked on first request.')
   }
   rows=rows.filter(([m])=>{
    const choice=inspect(id,m,sh.env)
    return choice.credential===info.credential||
      (id==='api-opencode'&&pending&&new URL(choice.endpoint).origin==='https://opencode.ai')
   })
  }
 }
 const model=requested||(rows.length?await pick('Model',rows):await sh.reader.prompt('Model ID'))
 if(!model)return
 if(id==='chatgpt'&&!rows.some(r=>r[2]===model))return say('Model unavailable for this ChatGPT profile.')
 const next=id==='chatgpt'?chatSelection(sh,model):resolveSelection({provider:id,model},sh.getSelection())
 if(pending){
  const credential=inspect(id,model,sh.env).credential
  sh.env={...sh.env,[credential]:pending}
 }
 sh.adapter=null;sh.applyService=null;sh.availabilityCache=null
 sh.acp?.close();sh.acp=null
 sh.forced=next
 say('Selected · '+p.name+' / '+model)
}
