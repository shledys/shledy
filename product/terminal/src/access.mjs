// Grants live only in this terminal. Pin every approved directory, including inactive siblings.
import {mkdir,lstat,realpath} from 'node:fs/promises'
import {join,isAbsolute,parse,resolve,relative,sep} from 'node:path'
import {homedir} from 'node:os'

const deny=()=>{throw Error('ACCESS_DENIED')}
function inside(a,b){
 const rel=relative(a,b)
 return !isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep)
}
async function identify(path){
 if(!isAbsolute(path)||/[\x00-\x1f\x7f]/.test(path))deny()
 const full=resolve(path),root=parse(full).root
 if(process.platform==='win32'&&!/^[a-z]:\\$/i.test(root))deny()
 if(full===root)deny()
 let current=root,stat
 for(const part of full.slice(root.length).split(sep)){
   current=resolve(current,part)
   stat=await lstat(current,{bigint:true})
   if(!stat.isDirectory()||stat.isSymbolicLink())deny()
 }
 const canonical=await realpath(full)
 if(!stat.ino)deny()
 return {path:canonical,id:stat.dev+'-'+stat.ino}
}
// Broad launch directories are shell locations, never project snapshots.
export async function prepareLaunch(sh){
 const cwd=resolve(sh.workspace)
 const home=relative(cwd,homedir())===''
 const system=process.platform==='win32'&&[process.env.SystemRoot,process.env.ProgramFiles,process.env.ProgramData,process.env['ProgramFiles(x86)']].filter(Boolean).some(p=>inside(p,cwd))
 if(!home&&!system&&cwd!==parse(cwd).root)return
 const {checkedFutureDirectory,checkedRoot}=await import('../../../dist/src/workspace/policy.js')
 const base=sh.env.LOCALAPPDATA||join(homedir(),'.local','share')
 const dir=await checkedFutureDirectory(join(base,'Shledy','Workspace'))
 if([sh.stateDir,sh.authDir,sh.goDir].filter(Boolean).some(p=>inside(dir,p)||inside(p,dir)))deny()
 await mkdir(dir,{recursive:true,mode:0o700})
 sh.workspace=await checkedRoot(dir)
 sh.launchDir=cwd
 sh.launchWorkspace=sh.workspace
}
export async function accessFor(sh){
 if(sh.access)return sh.access
 const project=await identify(sh.workspace)
 if(process.platform==='win32'&&[process.env.SystemRoot,process.env.ProgramFiles,process.env.ProgramData,process.env['ProgramFiles(x86)']].filter(Boolean).some(p=>inside(p,project.path)))deny()
 sh.workspace=project.path
 let active=project,roots=[project]
 const move=root=>{
   if(active!==root)sh.currentSessionId=null
   active=root
   sh.workspace=root.path
 }
 const access={
   get shellRoot(){return active===project&&sh.launchDir?sh.launchDir:active.path},
   get identity(){return active.id},
   linked(){return roots.flatMap((r,i)=>r===active?[]:[{index:i,...r}])},
   async assertLinked(r){
     const ref=roots.find(x=>x.path===r.path&&x.id===r.id)
     if(!ref||ref===active)deny()
     const now=await identify(ref.path)
     if(now.id!==ref.id||now.path!==ref.path)deny()
   },
   get paths(){return roots.map(x=>x.path)},
   async check(path=active.path){
     if(active!==project&&sh.permission!=='turbo')deny()
     if(!path||!isAbsolute(path))deny()
     if(relative(active.path,resolve(path))!==''&&(await identify(path)).id!==active.id)deny()
     const now=await identify(active.path)
     if(now.id!==active.id||now.path!==active.path)deny()
     return active.path
   },
   revoke(){move(project);roots=[project]},
   async command(arg){
     if(!arg)return (sh.launchDir&&active===project&&sh.permission==='turbo'?'Turbo shell  '+sh.launchDir+'\n':'')+roots.map((x,i)=>(x===active?'* ':'  ')+i+'  '+x.path).join('\n')+
       '\n/folder link PATH   /folder add PATH   /folder 0   /folder remove N'
     if(sh.permission!=='turbo'&&!arg.startsWith('link ')&&!arg.startsWith('remove '))return 'To switch to an external folder, use /permission turbo.'
     if(/^(add|link) /.test(arg)){
       if(roots.length>=17)deny()
       const value=arg.slice(arg.indexOf(' ')+1).trim().replace(/^"(.+)"$/,'$1')
       const root=await identify(value)
       if(inside(root.path,homedir())||roots.some(x=>inside(x.path,root.path)||inside(root.path,x.path)))deny()
       for(const privatePath of [sh.stateDir,sh.authDir,sh.goDir].filter(Boolean)){
         const p=await realpath(privatePath).catch(()=>resolve(privatePath))
         if(inside(p,root.path)||inside(root.path,p))deny()
       }
       if(root.path.split(sep).some(c=>/^(?:\.git|\.ssh|\.aws|\.gnupg|\.codex|\.shledy|node_modules)$/i.test(c)))deny()
       if(process.platform==='win32'&&[process.env.SystemRoot,process.env.ProgramFiles,process.env.ProgramData,process.env['ProgramFiles(x86)']].filter(Boolean).some(p=>inside(p,root.path)))deny()
       roots.push(root)
       if(arg.startsWith('link '))return 'Linked '+(roots.length-1)+'  '+root.path
       move(root)
     }else if(/^remove [1-9]\d*$/.test(arg)){
       const index=Number(arg.slice(7))
       if(!roots[index])deny()
       if(active===roots[index])move(project)
       roots.splice(index,1)
     }else if(/^\d+$/.test(arg)&&roots[Number(arg)]){
       const root=roots[Number(arg)]
       if((await identify(root.path)).id!==root.id)deny()
       move(root)
     }else deny()
     return 'Working directory  '+active.path
   }
 }
 sh.access=access
 return access
}
export async function checkSession(sh,id){
 const record=await sh.readReconciledRecord(id)
 const access=await accessFor(sh)
 await access.check(record.workspace||null)
 if(record.apply?.target)await access.check(record.apply.target)
 return record
}
export async function applyCompleted(sh,result){
 const d=result?.data
 if(!d||(!d.changed&&!sh.permissions?.changed)||!d.complete||!Object.hasOwn(d,'answer')||d.sessionId!==sh.currentSessionId||
    d.mode!=='build'||sh.getMode()!=='build'||result.exitCode||d.audit?.issue||d.verification==='failed')return
 const record=await checkSession(sh,d.sessionId)
 if(record.status!=='complete'||record.mode!=='build'||record.apply?.state==='applied')deny()
 const {publishTurn}=await import('./grants.mjs')
 await publishTurn(sh,d,async()=>{if(d.changed)await sh.getApplyService().apply(d.sessionId,{targetDir:sh.workspace,confirmed:true})})
 d.autoApplied=true
}
