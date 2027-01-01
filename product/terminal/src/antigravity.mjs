import {spawn} from 'node:child_process'
import {join,isAbsolute} from 'node:path'
import {VERSION} from './constants.mjs'
import {accessFor} from './access.mjs'

const clean=s=>String(s??'').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ').slice(0,350)
const fail=code=>Object.assign(Error('ACP'),{code})
const cancelled={outcome:{outcome:'cancelled'}}
function launch(cwd){
 const exe=join(process.env.LOCALAPPDATA,'agy','bin','agy.exe')
 if(!isAbsolute(exe))throw fail('ENOENT')
 // The official CLI owns sign-in. Never forward Shledy API keys.
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
  /^(PATH|PATHEXT|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|SYSTEMROOT|SYSTEMDRIVE|COMSPEC|WINDIR|TEMP|TMP|USERPROFILE|USERNAME|HOMEDRIVE|HOMEPATH|LANG|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(k)))
 return spawn(exe,['acp','--disable-telemetry','--include-default-customizations=false'],{cwd,env,windowsHide:true,stdio:'pipe'})
}
export class GoogleSession{
 constructor(cwd,start=launch){
  this.cwd=cwd
  this.seq=0
  this.pending=new Map()
  this.config=[]
  const child=this.child=start(cwd)
  child.stderr.resume()
  child.on('error',e=>this.close(e.code))
  child.once('exit',()=>this.close())
  child.stdin.on('error',()=>this.close())
  child.stdout.on('error',()=>this.close())
  let buffer=''
  child.stdout.setEncoding('utf8').on('data',chunk=>{
   buffer+=chunk
   let end
   while((end=buffer.indexOf('\n'))>=0&&!this.closed){
    const line=buffer.slice(0,end);buffer=buffer.slice(end+1)
    if(!line.trim())continue
    try{this.receive(JSON.parse(line))}catch{this.close('protocol')}
   }
   if(buffer.length>8*1024*1024)this.close('protocol')
  })
 }
 send(data){
  if(!this.closed)this.child.stdin.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n')
 }
 call(method,params,timeout=45000){
  if(this.closed)return Promise.reject(fail('closed'))
  const id=++this.seq
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>this.close('timeout'),timeout)
   this.pending.set(id,{resolve,reject,timer})
   this.send({id,method,params})
  })
 }
 receive({id,method,params,result,error}){
  if(!method){
   const p=this.pending.get(id)
   if(!p)return
   clearTimeout(p.timer);this.pending.delete(id)
   if(error)p.reject(fail(error.code))
   else p.resolve(result)
   return
  }
  if(id!=null){
   if(method!=='session/request_permission')return this.send({id,error:{code:-32601,message:'Unsupported method'}})
   if(!this.turn||params?.sessionId!==this.id||this.asking)return this.send({id,result:cancelled})
   this.asking=true
   this.permission(params).catch(()=>cancelled).then(answer=>{
    this.asking=false;this.send({id,result:answer})
   })
   return
  }
  if(method!=='session/update'||params?.sessionId!==this.id)return
  const u=params.update
  if(u.sessionUpdate==='config_option_update')this.update(u)
  const sh=this.turn
  if(!sh)return
  if(u.sessionUpdate==='usage_update'&&Number.isSafeInteger(u.used)&&Number.isSafeInteger(u.size)&&u.used>=0&&u.size>0&&u.used<=u.size)this.contextUsage='Context '+u.used.toLocaleString('en-US')+' / '+u.size.toLocaleString('en-US')
  if(u.sessionUpdate==='agent_message_chunk'&&u.content?.type==='text'){
   this.answer+=u.content.text
   sh.preview?.(this.answer)
  }
  if(u.sessionUpdate==='tool_call')sh.writeOut('  └ '+clean(u.title||u.kind))
 }
 async permission({options,toolCall}){
  const sh=this.turn
  const allow=options?.find(o=>o.kind==='allow_once')
  if(!allow||!toolCall?.title)return cancelled
  sh.writeOut('Antigravity requests · '+clean(toolCall.kind))
  sh.writeOut(clean(toolCall.title))
  const choice=await sh.reader.prompt('Permission',[['Deny','Cancel this action','no'],['Allow once','This action only','yes']])
  if(choice===null)this.cancel()
  sh.notice('Antigravity · Ctrl+C cancel')
  return choice==='yes'&&this.turn===sh&&!this.cancelling?{outcome:{outcome:'selected',optionId:allow.optionId}}:cancelled
 }
 update(r){
  if(Array.isArray(r?.configOptions))this.config=r.configOptions
 }
 option(id){return this.config.find(c=>c.id===id)}
 rows(id){
  return (this.option(id)?.options??[]).flatMap(o=>o.options??[o])
   .filter(o=>typeof o.value==='string'&&o.value&&o.value===clean(o.value))
   .map(o=>[clean(o.name||o.value),o.value===this.option(id).currentValue?'Current · '+o.value:o.value,o.value])
 }
 async init(sh){
  const hello=await this.call('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'shledy',version:VERSION}})
  this.vision=hello.agentCapabilities?.promptCapabilities?.image===true
  if(hello.protocolVersion!==1)throw fail('protocol')
  const create=()=>this.call('session/new',{cwd:this.cwd,mcpServers:[]})
  let r
  try{r=await create()}catch(e){
   if(e.code!==-32000||!hello.authMethods?.some(m=>m.id==='oauth-personal'))throw e
   sh.notice('Continue with Google in your browser · Ctrl+C cancel')
   await this.call('authenticate',{methodId:'oauth-personal'},300000)
   r=await create()
  }
  if(!r.sessionId)throw fail('protocol')
  this.contextUsage=null
  this.id=r.sessionId
  this.update(r)
  if(!this.rows('model').length)throw fail('models')
  if(this.option('mode')?.currentValue!=='default')await this.select('mode','default')
 }
 async select(configId,value){
  if(!this.rows(configId).some(row=>row[2]===value))throw fail('option')
  const reply=await this.call('session/set_config_option',{sessionId:this.id,configId,value})
  this.update(reply)
  if(this.option(configId)?.currentValue!==value)throw fail('option')
 }
 cancel(){
  if(this.cancelling||this.closed)return
  if(!this.turn)return this.close('cancel')
  this.cancelling=true
  this.send({method:'session/cancel',params:{sessionId:this.id}})
  this.stopTimer=setTimeout(()=>this.close('cancel'),5000)
 }
 async prompt(sh,text){
  if(sh.turnImages?.length&&!this.vision)return sh.writeOut('This Antigravity session does not support images.')
  this.turn=sh;this.answer='';this.cancelling=false
  try{
   const result=await this.call('session/prompt',{sessionId:this.id,prompt:[{type:'text',text},...(sh.turnImages??[]).map(image=>({type:'image',...image}))]},1800000)
   if(this.answer)sh.writeOut(this.answer)
   if(result.stopReason!=='end_turn')sh.writeOut('Antigravity · '+clean(result.stopReason))
  }finally{
   clearTimeout(this.stopTimer)
   this.turn=null;this.answer='';sh.preview?.('')
  }
 }
 close(code='closed'){
  if(this.closed)return
  this.closed=true;clearTimeout(this.stopTimer)
  this.turn?.reader.cancelPrompt?.()
  for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(fail(code))}
  this.pending.clear()
  this.child.stdin.end()
  if(this.child.exitCode===null)this.child.kill()
 }
}

function sync(sh,acp){
 sh.forced={provider:'antigravity',model:acp.option('model').currentValue,effort:acp.option('thought_level')?.currentValue||'none'}
}
export async function google(sh,action,value,start){
 if(sh.offlinePath||sh.getMode()!=='build'||sh.opts?.allowRun||sh.opts?.verify||
   Object.values(sh.restrictions??{}).some(v=>v!=='default'))
  return sh.writeOut('Antigravity uses its own permissions. Restricted sessions require the Gemini API key path.')
 const access=await accessFor(sh)
 const cwd=await access.check()
 if(access.paths.length!==1)return sh.writeOut('Antigravity requires a single workspace.')
 let acp=sh.acp
 const fresh=action==='connect'||(!acp&&action==='model')
 try{
  if(fresh){
   sh.notice('Connecting to Google Antigravity · Ctrl+C cancel')
   acp=new GoogleSession(cwd,start)
   sh.reader.setInterruptHandler(()=>acp.cancel())
   await acp.init(sh)
   sh.writeOut('Success · Google Antigravity · '+acp.rows('model').length+' models')
   sh.writeOut('External agent · Antigravity rules apply. Edits are direct. Shledy /undo and budgets do not apply.')
  }
  if(!acp||acp.closed||acp.cwd!==cwd)throw fail('closed')
  sh.reader.setInterruptHandler(()=>acp.cancel())
  if(action==='prompt'){
   if(acp.option('mode')?.currentValue!=='default')throw fail('mode')
   sh.notice('Antigravity · Ctrl+C cancel')
   await acp.prompt(sh,value)
   sync(sh,acp)
   return
  }
  const id=action==='effort'?'thought_level':'model'
  const rows=acp.rows(id)
  if(!rows.length)return sh.writeOut('No options available for this model.')
  const choice=value||await sh.reader.prompt(id==='model'?'Antigravity model':'Thinking level',rows)
  if(!choice)return
  sh.notice('Selecting '+choice)
  await acp.select(id,choice)
  if(fresh){
   sh.acp?.close()
   sh.acp=acp
  }
  sync(sh,acp)
  sh.writeOut('Selected · Antigravity / '+sh.forced.model+' · '+sh.forced.effort)
 }catch(e){
  const message={
   ENOENT:'Install Antigravity CLI in %LOCALAPPDATA%\\agy\\bin first. https://antigravity.google/download',
   cancel:'Cancelled.',timeout:'Antigravity timed out.',
   models:'No models returned. Update agy and check Google access.',
   option:'Choice unavailable. Try /model or /effort.',
   [-32000]:'Google sign-in required. Run agy and sign in, then reconnect.'
  }
  sh.writeOut(Object.hasOwn(message,e.code)?message[e.code]:'Antigravity unavailable. Check agy and reconnect via /connect.')
 }finally{
  sh.reader.setInterruptHandler(null)
  if(fresh&&acp&&acp!==sh.acp)acp.close()
 }
}
