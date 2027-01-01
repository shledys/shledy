import {spawn,execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createInterface} from 'node:readline'
import {join,relative,isAbsolute,sep} from 'node:path'
import {stat,realpath} from 'node:fs/promises'
import {decodeJwt} from 'jose'
import {Vault} from '../../../dist/src/auth/vault.js'

let binary
async function locate(signal){
 if(binary)return binary
 if(process.platform!=='win32')throw Error()
 const cwd=process.env.SystemRoot
 const {stdout}=await promisify(execFile)(join(cwd,'System32','WindowsPowerShell','v1.0','powershell.exe'),
  ['-NoProfile','-NonInteractive','-Command',"(Get-AppxPackage -Name OpenAI.Codex | Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' | Select-Object -First 1).InstallLocation"],
  {windowsHide:true,timeout:5000,cwd,signal})
 if(!stdout.trim())throw Error()
 const path=await realpath(join(stdout.trim(),'app','resources','codex.exe'))
 const rel=relative(join(process.env.ProgramFiles,'WindowsApps'),path)
 if(isAbsolute(rel)||rel.startsWith('..'+sep)||!/^OpenAI\.Codex_[\d.]+_x64__2p2nqsd0c76g0\\app\\resources\\codex\.exe$/i.test(rel))throw Error()
 return binary=path
}
export function windowsOf(limits,now=Date.now()){
 const data={}
 for(const m of [limits?.primary,limits?.secondary]){
  const k=({300:'rolling',10080:'weekly'})[m?.windowDurationMins]
  if(!k||!Number.isInteger(m.usedPercent)||m.usedPercent<0||m.usedPercent>100||
   !Number.isSafeInteger(m.resetsAt)||m.resetsAt*1000<=now||m.resetsAt*1000>now+8*86400000)continue
  data[k]={percent:m.usedPercent,status:'ok',resetsAt:new Date(m.resetsAt*1000).toISOString()}
 }
 return Object.keys(data).length?data:null
}
// Use the installed app's own sign-in. Never forward a Shledy credential to Codex.
export async function codexQuota(sh,signal){
 if(!sh.authDir||!(await stat(join(sh.authDir,'auth','profiles.db'))).size)return null
 const email=await new Vault(sh.authDir).use(sh.authProfile,false,false,async({tokens})=>{
   const claims=tokens&&decodeJwt(tokens.idToken)
   return {value:claims?.email_verified===true?claims.email:null}
 },signal)
 if(!email||typeof email!=='string')return null
 const exe=await locate(signal)
 signal.throwIfAborted()
 return new Promise(resolve=>{
  const p=spawn(exe,['app-server','--listen','stdio://'],{windowsHide:true,cwd:process.env.SystemRoot,stdio:['pipe','pipe','ignore']})
  const lines=createInterface({input:p.stdout})
  let step=0,done=false
  function finish(value=null){
   if(done)return
   done=true;signal.removeEventListener('abort',cancel);lines.close();p.stdin.end();p.kill();resolve(value)
  }
  function cancel(){finish()}
  signal.addEventListener('abort',cancel,{once:true})
  p.on('error',cancel);p.stdin.on('error',cancel);p.on('exit',cancel)
  function send(method,params={}){p.stdin.write(JSON.stringify({id:++step,method,params})+'\n')}
  lines.on('line',line=>{
   if(done)return
   try{
    const {id,result,error}=JSON.parse(line)
    if(id!==step)return
    if(error||!result)return finish()
    if(step===1)send('account/read',{refreshToken:false})
    else if(step===2){
     if(result.account?.email?.toLowerCase()!==email.toLowerCase())return finish()
     send('account/rateLimits/read')
    }else finish(windowsOf(result.rateLimitsByLimitId?.codex??result.rateLimits))
   }catch{finish()}
  })
  send('initialize',{clientInfo:{name:'shledy',version:'0.1.0-alpha.5'},capabilities:{experimentalApi:true}})
 })
}
