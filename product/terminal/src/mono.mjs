import {quotaMonitor,meterKey,quotaRows} from './footer.mjs'
import {attach} from './images.mjs'
import {google} from './antigravity.mjs'
import {workflow,workflowCommands,turnContext} from './workflow.mjs'
import {authorize} from './grants.mjs'
import {smallTalk} from '../../../pi/integration/conversation.mjs'
import {investigation} from '../../../pi/integration/diagnose.mjs'
import {switchMode,initialize,beginTurn,linkedCommand,clearRules} from './grants.mjs'
import {prepareLaunch,accessFor,checkSession,applyCompleted} from './access.mjs'
import {providers,inspect} from './registry.mjs'
import {resolveSelection} from './providers.mjs'
import {connect,providerRows,chatSelection} from './connect.mjs'
import {EFFORTS} from './constants.mjs'
import {createLineReader} from './line-editor.mjs'
import {screen} from './screen.mjs'

const clean=x=>String(x).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ')
const commands={

 attach:'Attach clipboard image or /attach PATH',detach:'Clear attached images',connect:'Connect a provider',model:'Select model',effort:'Reasoning effort',permission:'Permissions · Shift+Tab',folder:'Link folders · /folder link PATH',
 budget:'Request and token limits',usage:'Subscription limits and resets',tokens:'Session tokens and cache',diff:'Show diff',apply:'Confirm and apply patch',
 undo:'Undo applied changes',why:'Explain file selection',context:'Inspect context',quality:'Review patch',
sessions:'List sessions',
 resume:'Resume session',status:'Session status',doctor:'Run diagnostics',auth:'Profile and sign-in',
 ...workflowCommands,help:'Show help',exit:'Exit Shledy'
}
export function choices(line,selection){
 if(!line.startsWith('/'))return []
 const [raw,...args]=line.slice(1).split(' ')
 const name=raw==='permissions'?'permission':raw
 const term=args.at(-1)?.toLowerCase()??''
 if(name==='permission'&&(['terminal','network','files','reset','status'].includes(args[0])||args.length>1))return []
 const filter=name==='permission'?term.replace(/^авто$/,'auto').replace(/^турбо$/,'turbo'):term
 const match=rows=>rows.filter(([key,desc])=>(key+' '+desc).toLowerCase().includes(filter))
 if(!args.length)return Object.entries(commands).filter(([id,desc])=>id.startsWith(name)||desc.toLowerCase().includes(name.toLowerCase())).sort(([a],[b])=>Number(b.startsWith(name))-Number(a.startsWith(name))).map(([id,desc])=>['/'+id,desc,'/'+id])
 if(name==='connect'&&args.length===1)return providerRows.filter(([key,desc,command])=>(key+' '+desc+' '+command.slice(9)).toLowerCase().includes(filter))
 if(name==='effort'&&selection.provider==='antigravity')return []
 const list={team:['on','off','show'],usage:['opencode-go','chatgpt'],effort:selection.provider==='chatgpt'?(selection.levels??EFFORTS):[selection.effort],permission:['auto','turbo'],
   budget:['4 30000','9 100000','16 250000']}[name]
 const hints={auto:'Project and sandboxed terminal · ask for network',turbo:'Full computer access without prompts'}
 return Array.isArray(list)?match(list.map(v=>[v,name==='permission'?(selection.mode===v?'• ':'')+hints[v]:name,'/'+name+' '+v])):[]
}
export function palette(sh,view){
 let rows=[],idx=0,last=''
 return {clear(){last=null},dialog:view.menu,frame:view.frame,draw(line){
   if(line!==last){idx=0;last=line;rows=choices(line,{...sh.getSelection(),levels:sh.chatModels?.find(m=>m.slug===sh.getSelection().model)?.efforts,mode:sh.permission??'auto'})}
   view.menu(line,rows,idx)
 },key(type,value){
   if(type==='shift-tab'&&sh.acp)return {value}
   if(type==='shift-tab'){switchMode(sh,sh.permission==='turbo'?'auto':'turbo');last=null;return {value}}
   if(view.key(type))return {value}
   if(!rows.length)return
   if(type==='up'||type==='down'){idx=(idx+(type==='up'?-1:1)+rows.length)%rows.length;return {value}}
   if(type!=='tab'&&type!=='enter')return
   const pick=rows[idx][2]
   if(type==='enter'&&value.split(' ').length>=2){
     const exact=rows.find(r=>r[2].trim()===value.trim())
     if(exact&&idx===0&&exact[2]!==pick)return {value:exact[2],submit:!exact[2].endsWith(' ')}
   }
   if(pick==='/effort'&&sh.acp)return {value:pick,submit:true}
   if(['/connect','/permission','/budget','/effort'].includes(pick))return {value:pick+' '}
   if(pick.endsWith(' ')||type==='tab')return {value:pick}
   // Never turn a prefix into an implicit write or a network operation.
   if(['/apply','/undo','/resume','/exit'].includes(pick)&&value!==pick)return {value:pick}
   return {value:pick,submit:true}
 }}
}
const msg=(sh,s)=>sh.writeOut(clean(s))
async function report(sh,cmd,id){
 if(!id)return msg(sh,'No sessions found.')
 const rec=await sh.readReconciledRecord(id)
 if(cmd==='tokens'){
   const u=rec.usage??{}
   const clock=sh.timings.get(id)
   if(clock?.ready!=null)msg(sh,['Preparation '+clock.ready+' ms',clock.sent!=null&&'dispatch '+clock.sent+' ms',clock.text!=null&&'first text '+clock.text+' ms'].filter(Boolean).join(' · ')+' from turn start')
   return msg(sh,'POST '+(u.physicalPosts??'?')+' · input '+(u.input??'?')+' · cached '+(u.cached??'?')+' · new '+(u.uncached??'?')+' · output '+(u.output??'?')+' · reasoning '+(u.reasoning??'?')+' · total '+(u.total??'?')+' · cache '+(u.cachePercent??'?')+'%')
 }
 const s=await sh.getAdapter().savedSession(id)
 if(cmd==='quality'){
   const a=s.audit
   if(s.progress?.strategy)msg(sh,'Strategy · '+s.progress.strategy)
   for(const item of a?.requirements??[])msg(sh,'Requirement '+item.index+' · '+item.status)
   return msg(sh,'review '+(a?.issue??a?.contract?.status??'unknown')+' · checked '+(a?.checked??'?')+' · unconfirmed '+(a?.unconfirmed??'?')+' · '+(a?.check??'verification')+' '+(s.verification??'unverified')+' · stop '+(s.stop??'—'))
 }
 if(cmd==='context'){
   const c=s.scope?.context,stats=s.scope?.diagnostic
   if(c)msg(sh,c.priorTurns+' prior turns considered · '+c.notes+' project notes · '+c.bytes+' background bytes')
   if(stats)msg(sh,stats.calls+' tools · '+stats.deduped+' repeat reads skipped · '+stats.sentBytes+' of '+stats.rawBytes+' tool bytes sent')
 }
 msg(sh,'Local scope '+(s.scope?.selected??'?')+' / '+(s.scope?.eligible??'?')+' · writable '+(s.scope?.writable??'?')+' · initial selection')
 for(const f of s.selectionTrace??[])msg(sh,(f.writable?'rw ':'r  ')+f.path+(cmd==='why'?' · score '+f.score+(f.explicit?' · explicit':'')+(f.prior?' · memory':''):''))
}
export async function execute(sh,line){
 const [cmd,...args]=line.slice(1).trim().split(/\s+/)
 const cur=sh.getSelection()
 if(cmd==='attach')return msg(sh,attach(sh,line.slice(7)))
 if(cmd==='detach'){sh.images=[];return msg(sh,'Attachments cleared.')}
 if(sh.images?.length&&['connect','model','auth'].includes(cmd))return msg(sh,'Send or /detach images before changing the connection.')
 if(cur.provider==='antigravity'){
  if(cmd==='help')return msg(sh,'Antigravity · /model /effort /new /status /usage /connect /exit · Ctrl+C cancels')
  if(!line.startsWith('/'))return google(sh,'prompt',line)
  if(cmd==='effort')return google(sh,'effort',args[0])
  if(cmd==='new')return google(sh,'connect',cur.model)
  if(cmd==='status'||cmd==='auth')return msg(sh,'Antigravity ACP · '+(sh.acp?.closed?'disconnected':'connected')+' · '+cur.model+' · '+cur.effort+' · Google permissions')
  if(cmd==='usage')return msg(sh,'Check plan and usage in Antigravity. ACP does not report remaining quota.')
  if(!['connect','model','exit','help'].includes(cmd))return msg(sh,'External agent · use /model /effort /new /status /usage /connect /exit. Google controls permissions.')
 }
 if(Object.hasOwn(workflowCommands,cmd)&&line.startsWith('/')){
   return workflow(sh,cmd,line.slice(cmd.length+1).trim(),async (step,outline=false)=>{
     sh.stepOK=false
     sh.drafting=outline
     try{
       const code=await execute(sh,step)
       return !code&&sh.stepOK
     }finally{sh.drafting=false}
   })
 }
 if(!line.startsWith('/')){
   const workspace=await (await accessFor(sh)).check()
   const mode=sh.drafting?'plan':taskMode(line,sh.getMode(),sh.permission==='turbo')
   sh.turnMode=mode
   await beginTurn(sh)
   sh.conversation=await turnContext(sh)
   try{return await sh.invoke(()=>sh.cmdRun({opts:{workspace,mode},args:[],dashArgs:[line]}))}
   finally{sh.conversation=null}
 }
 if(cmd==='folder'){
   const answer=await (await accessFor(sh)).command(line.slice(7).trim())
   for(const part of answer.split('\n'))msg(sh,part)
   return
 }
 if(cmd==='connect'||cmd==='model'){
   if(args.length>(cmd==='model'?1:2))throw Error()
   const [provider,model]=cmd==='model'?[cur.provider,...args]:args
   return connect(sh,provider,model,{modelOnly:cmd==='model'})
 }
 if(cmd==='auth'){
   if(args.length&&(args.length!==1||cur.provider!=='chatgpt'||!/^[\w-]{1,64}$/.test(args[0])))throw Error()
   if(args.length===1&&/^[\w-]{1,64}$/.test(args[0])&&cur.provider==='chatgpt'){sh.chatModels=null;sh.authProfile=args[0];sh.adapter=null;sh.applyService=null;sh.availabilityCache=null}
   const info=inspect(cur.provider,cur.model,sh.env)
   return msg(sh,info.login?info.login+(cur.provider==='chatgpt'?' --auth-profile '+sh.authProfile:''):info.endpoint+' · '+(info.credential??'local'))
 }
 if(cmd==='effort'){
   const next=cur.provider==='chatgpt'?chatSelection(sh,cur.model,args[0]??cur.effort):resolveSelection({...cur,effort:args[0]??cur.effort},cur)
   sh.forced=next;return
 }
 if(cmd==='budget'){
   const [req,tokens]=args.map(Number)
   if(args.length){
     if(args.length>2||!Number.isSafeInteger(req)||req<1||req>64||args.length===2&&(!Number.isSafeInteger(tokens)||tokens<1||tokens>100000000))throw Error()
     sh.maxRequests=req;if(tokens)sh.maxTokens=tokens
   }
   return msg(sh,'POST ≤ '+sh.maxRequests+' · tokens '+(sh.maxTokens??'—')+' · /budget REQUESTS [TOKENS]')
 }

 if(cmd==='permission'||cmd==='permissions'){
   if(args.length===1&&args[0]==='status')return msg(sh,[sh.permission??'auto','files '+(sh.restrictions?.files??'default'),'terminal '+(sh.restrictions?.terminal??'default'),'network '+(sh.restrictions?.network??'default')].join(' · '))
   if(args.length===2&&['network','terminal','files'].includes(args[0])&&(args[0]==='files'?['read','default']:['off','ask','default']).includes(args[1])){
     if(args[0]==='terminal'&&sh.opts?.verify&&args[1]!=='default')return msg(sh,'Restart without --verify to change terminal permissions.')
     ;(sh.restrictions??={})[args[0]]=args[1]
     return msg(sh,args.join(' '))
   }
   if(args.length===1&&args[0]==='reset'){await clearRules(sh);sh.restrictions={};switchMode(sh,'auto');return msg(sh,'Permissions reset')}
   if(args.length!==1||!['auto','turbo'].includes(args[0]))throw Error()
   switchMode(sh,args[0])
   msg(sh,sh.permission==='turbo'?'Turbo · Host commands run without approval and cannot be undone':'Auto · Sandboxed terminal · ask before HTTPS requests')
   return msg(sh,sh.permission==='turbo'?'Turbo · Link another folder with /folder link PATH':'Auto · Current project only')
 }
 if(['apply','undo'].includes(cmd)&&(args.length>1||args.some(x=>!/^[\w-]+$/.test(x))))throw Error()
 if(cmd==='resume'&&args.length&&(!/^[\w-]+$/.test(args[0])||args.length>1&&args[1]!=='--'))throw Error()
 if(['apply','undo'].includes(cmd)&&(sh.getMode()!=='build'||args.some(a=>a.startsWith('-'))))return msg(sh,'Write access restricted. Check your permissions.')
 if(cmd==='sessions'){
   const active=await (await accessFor(sh)).check()
   const records=(await sh.store.list()).sessions.filter(r=>r.workspace===active)
   if(!records.length)return msg(sh,'No sessions in this folder.')
   for(const r of records){
     const preview=r.task?'  '+clean(r.task).trim().slice(0,60):''
     msg(sh,r.sessionId+'  '+r.status+'  '+r.model+preview)
   }
   return
 }
 if(cmd==='help'){for(const [k,v]of Object.entries(commands))msg(sh,'/'+k.padEnd(15)+v);return}
 if(!Object.hasOwn(commands,cmd))return msg(sh,'/help · Unknown command')
 if(cmd==='usage'){
   const provider=args[0]??cur.provider
   if(args.length>1||!providers.some(p=>p.id===provider))return msg(sh,'/usage [provider]')
   const offline=!!sh.offlinePath||sh.restrictions?.network==='off'
   if(offline)return msg(sh,'Offline · quota unavailable')
   if(provider!==cur.provider)return msg(sh,'Select '+provider+' in /connect to check its quota.')
   if(provider==='chatgpt'){for(const row of quotaRows(sh,provider))msg(sh,row);return}
   if(sh.restrictions?.network==='ask'&&!await authorize(sh,'network',provider+' usage'))return msg(sh,'Network denied')
   await sh.quota.refresh(false,true)
   for(const row of quotaRows(sh,provider))msg(sh,row)
   return
 }
 if(['apply','undo','resume','diff','status','tokens','quality','why','context'].includes(cmd)){
   if(args[0]&&(!/^[a-zA-Z0-9_][\w-]*$/.test(args[0])||cmd!=='resume'&&args.length>1))throw Error()
   const id=await sh.resolveSessionId(args[0])
   if(!id)return msg(sh,'No sessions found.')
   const record=await checkSession(sh,id)
   if(['tokens','quality','why','context'].includes(cmd))return report(sh,cmd,id)
   if(cmd==='resume'&&sh.getMode()!=='build'&&record.mode==='build')return msg(sh,'Read-only mode')
   if(await linkedCommand(sh,cmd,id))return
   if(cmd==='apply'&&record.status!=='complete')return msg(sh,'Finish the task before applying the patch.')
   if(cmd!=='resume')return sh.executeInteractiveLine('/'+cmd+' '+id)
   if(record.provider!==cur.provider||record.model!==cur.model||sh.getMode()!=='build'&&record.mode!==sh.getMode())return msg(sh,'Run /connect '+record.provider+' '+record.model+' then /resume '+id+' · check startup restrictions')
   sh.turnMode=record.mode
   await beginTurn(sh)
   return sh.invoke(()=>sh.cmdResume({opts:{},args:[id],dashArgs:args.slice(2)}))
 }
 return sh.executeInteractiveLine(line)
}
export async function interactive(sh){
 await prepareLaunch(sh)
 if(sh.opts?.addDirs)await initialize(sh)
 else switchMode(sh,sh.opts?.permission??'auto')
 sh.mono=true
 sh.color=false
 sh.transcript=true
 const view=screen(sh)
 const ui=palette(sh,view)
 sh.images=[]

 sh.timings=new Map()
 ui.attachment=line=>{if(line==='/detach'){sh.images=[];view.warn('Images cleared')}else view.warn(attach(sh,line.slice(7)))}

 ui.image=()=>view.warn(attach(sh))
 ui.takeImages=()=>sh.images.splice(0)
 ui.draft=view.draft
 ui.warn=view.warn
 const original={writeOut:sh.writeOut,writeErr:sh.writeErr,emitResult:sh.emitResult}
 sh.writeOut=sh.writeErr=view.append
 sh.preview=view.preview
 sh.notice=view.notice
 sh.monoStep=e=>{
   const c=sh.turnClock
   if(c){
     const ms=Math.round(performance.now()-c.begin)
     if(e.type==='request')c.ready??=ms
     if(e.type==='dispatched')c.sent??=ms
     if(e.type==='delta'&&e.phase==='answer'&&e.text)c.text??=ms
   }
   if(e.type==='limits'){sh.limitSnapshot={key:meterKey(sh,sh.getSelection().provider),at:Date.now(),fields:e.fields};return}
   view.step(e)
 }
 sh.emitResult=async result=>{
   let refused=false
   try{if(!sh.reader.stopping)await applyCompleted(sh,result)}catch(e){refused=true;if(e.message==='ROLLBACK_CONFLICT')view.append('Rollback conflict. Check all folders manually.')}finally{sh.permissions=null;sh.turnMode=null}
   const d=result.data
   if(sh.getSelection().provider==="chatgpt"&&d?.lastStop==="SUBSCRIPTION_SHARING_USAGE_LIMIT_EXCEEDED")sh.limitSnapshot={key:meterKey(sh,"chatgpt"),at:Date.now(),blocked:true}
   if(d?.usage&&d.provider){
     const key=d.sessionId
     if(sh.turnClock)sh.timings.set(key,sh.turnClock)
   }
   if(d?.sessionId&&Object.hasOwn(d,'answer')){
     if(sh.drafting&&d.complete)sh.outlineText=d.answer??''
     if(sh.conversation)sh.thread={id:d.sessionId,key:sh.conversation.key}
     else sh.thread=null
     sh.stepOK=!!(!['unmatched_output','unverified_claim','failed'].includes(d.team?.evidence?.status)&&d.complete&&!refused&&!result.exitCode&&!d.audit?.issue&&d.verification!=='failed'&&
       (d.mode==='build'?d.autoApplied&&d.changed:!!d.answer?.trim()))
   }
   const explained=await view.result(result)
   if(result.data?.linkedPaths)view.append('Applied · /diff · /undo before exiting\n'+result.data.linkedPaths.join('\n'))
   if(refused)view.append('Could not confirm changes. Check /status and /diff.')
   if(!explained&&result.errorText)view.append(result.errorText)
   return result.exitCode??0
 }
 sh.reader=createLineReader({input:sh.input,output:sh.output,env:sh.env,palette:ui})
 try{
   view.open()
   sh.quota=quotaMonitor(sh,view.repaint)
   sh.quota.refresh()
   if(!sh.offlinePath&&sh.getAdapter&&!sh.opts?.core)sh.getAdapter().warmup?.().catch(()=>{})
   for(;;){
     const r=sh.reader.nextMessage()??await sh.reader.readLine('❯ ')
     if(r.type==='eof')break
     if(r.type!=='line'||!r.line.trim())continue
     const task=!r.line.trim().startsWith('/')
     sh.turnImages=task?(r.images??ui.takeImages()):[]
     view.start(r.line.trim()+(sh.turnImages.length?' ['+sh.turnImages.length+' image]':''))
     if(task){sh.turnClock={begin:performance.now()};sh.reader.beginMessage()}
     try{if(await execute(sh,r.line.trim())===-1)break}
     catch(e){if(e.message==='ACCESS_DENIED'||r.line.startsWith('/folder'))msg(sh,'Folder access denied. Use /folder to list allowed folders.');else msg(sh,'Command unavailable. Check your model, options and profile. /help')}
     finally{const reconnect=/^\/(connect|auth)(?:\s|$)/.test(r.line.trim());if(reconnect)sh.limitSnapshot=null;sh.quota.refresh(reconnect);if(task){sh.turnClock=null;sh.reader.endMessage()};sh.turnImages=[]}
   }
   return 0
 }finally{sh.quota?.close();sh.acp?.close();sh.preview=null;view.close();sh.reader.close();sh.reader=null;sh.notice=null;sh.monoStep=null;Object.assign(sh,original)}
}

export function taskMode(text,limit,turbo=false){
 if(limit!=='build')return limit
 if(smallTalk(text))return 'plan'
 if(turbo&&investigation(text))return 'build'
 const t=text.trim().toLowerCase()
 const readonly=/(?:без (?:изменений|правок)|не (?:меняй|изменяй|правь|редактируй)|только (?:план|анализ|ревью)|read[- ]only|do not (?:edit|modify|change)|no (?:edits|changes)|without (?:editing|modifying))/.test(t)
 const edit=/(?:исправ|поменя|измени|добав|удал|сдела|реализ|напиш|перепиш|созда|обнови|почини|внедри|\b(?:fix|implement|change|add|write|update|remove|refactor|create)\b)/.test(t)
 if(!readonly&&edit)return 'build'
 if(/^(?:что такое |зачем |почему |как работает |объясни |расскажи |what is |why |how does |explain |describe )/.test(t))return 'plan'
 if(!readonly&&turbo)return 'build'
 if(/^(?:review|audit|проверь|ревью|проведи ревью)/.test(t))return 'review'
 return readonly||t.endsWith('?')||/^(?:explain|why|what|how|where|plan|describe|расскажи|как |где |почему|объясни|изучи|исследуй|посмотри|составь план)/.test(t)?'plan':'build'
}
