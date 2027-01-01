import {join} from 'node:path'
import {mkdir,lstat,open,unlink} from 'node:fs/promises'
import {checkedFutureDirectory,checkedRoot,contained,digest} from '../../../dist/src/workspace/policy.js'
import {saveJson,loadJson} from '../../../dist/src/workspace/files.js'
import {accessFor,checkSession} from './access.mjs'
import {SESSION_ID_RE} from './constants.mjs'

const valid=(s,n)=>typeof s==='string'&&s.trim()&&s.length<=n&&!/[\x00-\x1f\x7f]/.test(s)
export const workflowCommands={
 outline:'Draft a plan for a goal',history:'Show conversation [session ID]',continue:'Continue a saved conversation ID',new:'Start a fresh conversation',
 memory:'Project notes · add TEXT / remove N / clear',plan:'Show plan or set steps separated by |',
 next:'Run the next approved step', 'run-plan':'Run approved steps until blocked',
 team:'Parallel advisers · on / off / show',cost:'Conversation usage and requests'
}
const safe=s=>String(s).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ')
async function project(sh,fn){
 const a=await accessFor(sh),root=await a.check()
 const dir=await checkedFutureDirectory(join(sh.stateDir,'workflow'))
 if(a.paths.some(p=>contained(p,dir)||contained(dir,p)))throw Error('ACCESS_DENIED')
 await mkdir(dir,{recursive:true,mode:0o700})
 const id=digest(JSON.stringify([root,a.identity]))
 const file=join(await checkedRoot(dir),id+'.json')
 const lock=fn?await open(file+'.lock','wx',0o600):null
 try{
   const st=await lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e})
   if(st&&(!st.isFile()||st.nlink!==1||st.size>131072))throw Error('ACCESS_DENIED')
   const data=await loadJson(file)??{v:1,id,notes:[],steps:[],cursor:0,paused:false}
   if(data.v!==1||data.id!==id||!Array.isArray(data.notes)||data.notes.length>12||!data.notes.every(s=>valid(s,400))||
     !Array.isArray(data.steps)||data.steps.length>12||!data.steps.every(s=>valid(s,1200)&&!s.trim().startsWith('/'))||
     !Number.isInteger(data.cursor)||data.cursor<0||data.cursor>data.steps.length)throw Error('INVALID_WORKFLOW')
   if(fn){fn(data);await a.check(root);await saveJson(file,data)}
   return data
 }finally{if(lock){await lock.close();await unlink(file+'.lock')}}
}
function scope(sh){
 const s=sh.getSelection()
 return digest(JSON.stringify([sh.access.identity,sh.access.paths,s.provider,s.model,sh.authProfile,sh.permission,sh.restrictions]))
}
async function chain(sh,id,forDisplay=false){
 const rows=[],seen=new Set()
 while(id&&rows.length<(forDisplay?200:8)){
   if(!SESSION_ID_RE.test(id)||seen.has(id))throw Error('INVALID_THREAD')
   seen.add(id)
   const rec=await checkSession(sh,id)
   const s=await sh.getAdapter().savedSession(id)
   if(s.sessionId!==id||s.source!==rec.workspace)throw Error('ACCESS_DENIED')
   if(!forDisplay&&(rec.provider!==sh.getSelection().provider||rec.model!==sh.getSelection().model||
        (s.threadScope&&s.threadScope!==scope(sh))))throw Error('THREAD_SCOPE')
   rows.unshift(s)
   id=s.parentSession
 }
 return rows
}
const turns=s=>s.history?.length?s.history:[{task:s.task,answer:s.answer}]
export async function turnContext(sh){
 const a=await accessFor(sh)
 await a.check()
 const key=scope(sh)
 const parent=sh.thread?.key===key?sh.thread.id:null
 const sessions=parent?await chain(sh,parent):[]
 const previous=sessions.flatMap(turns).slice(-8)
 const {notes}=await project(sh)
 return {parent,previous,notes,key,team:sessions.at(-1)?.team}
}
export async function workflow(sh,cmd,arg,run){
 const say=s=>sh.writeOut(safe(s))
 if(cmd==='new'){sh.thread=null;sh.currentSessionId=null;sh.proposal=null;sh.reviewedPlan=null;return say('New conversation. Project notes retained.')}
 if(cmd==='team'){
   if(arg==='on'||arg==='off')sh.opts.team=arg==='on'
   else if(arg==='show'){
     const id=sh.currentSessionId
     if(!id)return say('No active session.')
     await checkSession(sh,id)
     const {workers=[],team}=await sh.getAdapter().savedSession(id)
     if(team){
       if(team.cost)say('Team turn · '+team.cost.requests+' requests · '+team.cost.total+' tokens · '+team.cost.output+' output'+(team.cost.unknown?' (partial)':''))
       if(team.evidence)say('Evidence '+team.evidence.status+' · '+team.evidence.runs.length+' observed commands · '+team.evidence.missing+' unmatched quotes')
       if(team.local)say('Local '+team.local.backend+' · '+team.local.count+' hunks · '+team.local.risks.length+' risk signals')
       if(team.reads)say('Repeat reads '+team.reads.repeated+' · '+team.reads.savedBytes+' B omitted across frames')
       say('Team inputs '+team.inputBytes+' B · diagnostic '+(team.action??'none')+' '+team.check)
       if(team.review)say('Patch review '+team.review.reviewed+'/'+team.review.total+' hunks · '+team.review.status)
       for(const f of team.review?.findings??[])say(f.path+':'+f.line+' · '+f.issue)
     }
     if(!workers.length)return say('No adviser reports.')
     for(const w of workers)say(w.role+' · '+(w.usage?.output_tokens??'?')+' output · '+(w.used===false?'unused · ':'')+w.answer)
     return
   }else if(arg)return say('/team on | off | show')
   return say(sh.opts.team?'Team on · adaptive advisers and local patch review.':'Team off')
 }
 if(['history','continue','cost'].includes(cmd)){
   const id=arg||sh.thread?.id||sh.currentSessionId
   if(!id)return say('Choose a session from /sessions.')
   let rows
   try{rows=await chain(sh,id,cmd!=='continue')}catch(e){if(e.message!=='THREAD_SCOPE')throw e;return say('Restore the original provider, model and permissions before continuing.')}
   if(cmd==='continue'){
     sh.thread={id,key:scope(sh)};sh.currentSessionId=id
     return say('Conversation selected. The next message uses a fresh project snapshot.')
   }
   if(cmd==='history'){
     if(rows[0]?.parentSession)say('Earlier messages available via /history '+rows[0].parentSession)
     for(const s of rows)for(const h of turns(s)){
       say('You · '+h.task)
       say('Shledy · '+(h.answer||h.stop||s.stop||'No response'))
     }
     return
   }
   const receipts=rows.flatMap(s=>s.receipts??[])
   const known=receipts.filter(r=>!r.usageInvalid&&[r.usage?.input_tokens,r.usage?.output_tokens].every(n=>Number.isSafeInteger(n)&&n>=0))
   const total=known.reduce((n,r)=>n+r.usage.input_tokens+r.usage.output_tokens,0)
   return say((rows[0]?.parentSession?'Recent ':'')+rows.length+' sessions · '+receipts.length+' requests · '+(known.length===receipts.length?'':'≥ ')+total+' tokens · '+(receipts.length-known.length)+' unknown')
 }
 if(cmd==='memory'){
   if(arg&&!/^add |^remove \d+$|^clear$/.test(arg))return say('/memory add TEXT | remove N | clear')
   const d=await project(sh,arg?data=>{
     if(arg==='clear')data.notes=[]
     else if(arg.startsWith('remove ')){
       const i=Number(arg.slice(7))
       if(i<1||i>data.notes.length)throw Error('INVALID_INDEX')
       data.notes.splice(i-1,1)
     }else{
       const note=arg.slice(4).trim()
       if(!valid(note,400)||data.notes.length>=12)throw Error('INVALID_NOTE')
       if(!data.notes.includes(note))data.notes.push(note)
     }
   }:null)
   say(d.notes.length?'Notes shared with future project requests. Keep secrets out.':'No saved project notes.')
   d.notes.forEach((n,i)=>say((i+1)+'. '+n))
   return
 }
 if(cmd==='outline'){
   if(!valid(arg,1200))return say('/outline GOAL')
   const a=await accessFor(sh)
   await a.check()
   sh.proposal=null
   sh.outlineText=''
   await run('Draft a concrete project plan for this goal. Return only 1 to 8 short actionable steps, one per line. Include a verification step. No Markdown or commands. Goal: '+arg,true)
   const steps=sh.outlineText.split(/\r?\n/).map(x=>x.trim().replace(/^(?:[-*]|\d+[.)])\s+/,'')).filter(Boolean)
   if(!steps.length||steps.length>8||steps.some(x=>!valid(x,500)||x.startsWith('/')||x.includes('|')))return say('No actionable plan saved. Use /plan TASK | TASK.')
   sh.proposal={key:scope(sh),steps}
   return say('Draft only. /plan accept to save these steps for review.')
 }
 if(cmd==='plan'){
   if(arg==='accept'){
     await accessFor(sh)
     if(!sh.proposal||sh.proposal.key!==scope(sh))return say('Use /outline GOAL first.')
     arg=sh.proposal.steps.join('|')
     sh.proposal=null
   }
   const steps=arg==='clear'?[]:arg.split('|').map(s=>s.trim())
   if(arg&&(steps.length>12||steps.some(s=>!valid(s,1200)||s.startsWith('/'))))return say('Use up to 12 nonempty tasks, separated by |. Slash commands are not tasks.')
   const d=await project(sh,arg?data=>Object.assign(data,{steps,cursor:0,paused:false}):null)
   sh.reviewedPlan=JSON.stringify([scope(sh),d])
   if(!d.steps.length)return say('/plan TASK | TASK · /next or /run-plan')
   d.steps.forEach((s,i)=>say((i<d.cursor?'[done] ':i===d.cursor?'[next] ':'[    ] ')+s))
   return say('Each step uses its own /budget. '+(d.paused?'Review the last result before retrying with /next.':'/next · /run-plan · /plan clear'))
 }
 if(arg)return say('Use /plan to review steps first.')
 let d=await project(sh)
 if(!d.steps.length||sh.reviewedPlan!==JSON.stringify([scope(sh),d]))return say('Review /plan in this folder before running steps.')
 if(d.paused&&cmd!=='next')return say('Paused. Review /plan and use /next to retry.')
 while(d.cursor<d.steps.length){
   if(d.claim&&Number.isSafeInteger(d.owner)&&d.owner>0){try{process.kill(d.owner,0);return say('A plan step is running.')}catch(e){if(e.code!=='ESRCH')throw e}}
   const stamp=JSON.stringify(d)
   const claim=crypto.randomUUID()
   d=await project(sh,x=>{
     if(JSON.stringify(x)!==stamp)throw Error('PLAN_CHANGED')
     x.paused=true;x.claim=claim;x.owner=process.pid
   })
   sh.reviewedPlan=null
   say('Step '+(d.cursor+1)+'/'+d.steps.length+' · '+d.steps[d.cursor])
   let ok=false
   try{ok=await run(d.steps[d.cursor])}finally{
     if(!ok)await project(sh,x=>{if(x.claim===claim){delete x.claim;delete x.owner}})
   }
   if(!ok)return say('Paused. Review /status and /plan before retrying.')
   d=await project(sh,x=>{
     if(x.claim!==claim)throw Error('PLAN_CHANGED')
     x.cursor++;x.paused=false;delete x.claim;delete x.owner
   })
   sh.reviewedPlan=JSON.stringify([scope(sh),d])
   if(cmd==='next')break
 }
 say('Plan progress · '+d.cursor+'/'+d.steps.length)
}
