import {join,resolve} from 'node:path'
import {homedir} from 'node:os'
import {mkdir,lstat,readFile} from 'node:fs/promises'
import {digest,checkedRoot,contained} from '../../../dist/src/workspace/policy.js'
import {saveJson} from '../../../dist/src/workspace/files.js'
import {permissionTurn,publishGroups,groupDiff} from '../../../pi/product-010/permissions.mjs'
import {accessFor} from './access.mjs'

export function switchMode(sh,mode){
 if(!['auto','turbo'].includes(mode))throw Error('INVALID_MODE')
 sh.permission=mode
 sh.sessionRules?.clear()
 if(mode==='auto')sh.access?.revoke()
}
export async function initialize(sh){
 switchMode(sh,sh.opts.permission??'auto')
 const access=await accessFor(sh)
 for(const dir of sh.opts.addDirs??[])await access.command('link '+resolve(sh.cwd,dir))
}
async function rules(sh){
 const dir=join(homedir(),'.shledy')
 if(sh.access.paths.some(root=>contained(root,dir)))throw Error('UNSAFE_STATE')
 await mkdir(dir,{recursive:true,mode:0o700})
 const file=join(await checkedRoot(dir),'interactive-grants.json')
 const stat=await lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e})
 if(stat&&(!stat.isFile()||stat.nlink!==1||stat.size>65536))throw Error('UNSAFE_STATE')
 const data=stat?JSON.parse(await readFile(file,'utf8')):[]
 if(!Array.isArray(data)||data.some(s=>typeof s!=='string'||!/^[a-f0-9]{64}$/.test(s)))throw Error('UNSAFE_STATE')
 return {file,data}
}
export async function clearRules(sh){
 sh.sessionRules?.clear()
 await saveJson((await rules(sh)).file,[])
}
export async function authorize(sh,kind,target,signal){
 signal?.throwIfAborted()
 const destructive=kind==='delete'
 const restriction=sh.restrictions?.[kind]
 if(restriction==='off')return false
 if(restriction!=='ask'&&sh.permission==='turbo'&&['delete','network','folder','terminal'].includes(kind))return true
 const key=digest(JSON.stringify([sh.workspace,sh.access.identity,kind,target]))
 const session=sh.sessionRules??=new Set()
 if(!destructive&&restriction!=='ask'&&(session.has(key)||(await rules(sh).catch(()=>null))?.data.includes(key)))return true
 if(!sh.reader)return false
 signal?.throwIfAborted()
 sh.writeOut(({terminal:'Sandboxed Node',network:'HTTPS GET',folder:'Folder access',delete:'Delete or move'})[kind]+'  '+target)
 sh.writeOut(destructive||restriction==='ask'?'1  Allow once   Enter  Deny':'1  Once   2  Until exit   3  Always for this target   Enter  Deny')
 const cancel=()=>sh.reader.cancelPrompt?.()
 signal?.addEventListener('abort',cancel,{once:true})
 let r
 try{r=await sh.reader.readLine('Allow? ')}finally{signal?.removeEventListener('abort',cancel)}
 signal?.throwIfAborted()
 if(r.type!=='line')return false
 if(r.line==='1')return true
 if(destructive||restriction==='ask')return false
 if(r.line==='2'){session.add(key);return true}
 if(r.line==='3'){
   const {file,data}=await rules(sh)
   await saveJson(file,[...data.slice(-511),key])
   return true
 }
 return false
}
export async function beginTurn(sh){
 const access=await accessFor(sh)
 await access.check()
 const fullAccess=sh.permission==='turbo'&&sh.getMode()==='build'&&['network','terminal','files'].every(k=>!sh.restrictions?.[k]||sh.restrictions[k]==='default')
 sh.permissions=permissionTurn({access,fullAccess,terminal:sh.restrictions?.terminal,offline:!!sh.offlinePath||sh.restrictions?.network==='off',authorize:(...args)=>authorize(sh,...args)})
}
export async function publishTurn(sh,d,primary){
 const groups=sh.permissions?.groups()??[]
 const diff=d.changed?(await sh.cmdDiff({args:[d.sessionId]})).data.diff:''
 if(d.changed&&!diff)throw Error('MISSING_DIFF')
 const deleted=Array.from(diff.matchAll(/^diff --git (.+)\ndeleted file mode /gm),m=>m[1])
 const targets=[...deleted.map(s=>sh.workspace+' '+s),...groups.flatMap(g=>g.plan.filter(p=>p.next===null).map(p=>g.root.path+' / '+p.path))]
 for(const target of targets)if(!await authorize(sh,'delete',target))throw Error('ACCESS_DENIED')
 if(!groups.length)return primary()
 const journals=sh.linkedJournals??=new Map()
 if(journals.has(d.sessionId))throw Error('UNDO_FIRST')
 await publishGroups(sh.access,groups,primary)
 journals.set(d.sessionId,{groups,main:d.changed})
 d.linkedPaths=groups.flatMap(g=>g.plan.map(p=>g.root.path+' / '+p.path))
}
export async function linkedCommand(sh,cmd,id){
 const journal=sh.linkedJournals?.get(id)
 if(!journal)return false
 for(const g of journal.groups)await sh.access.assertLinked(g.root)
 if(cmd==='diff'){
   sh.writeOut(groupDiff(journal.groups))
   return !journal.main
 }
 if(cmd==='undo'){
   await publishGroups(sh.access,journal.groups,async()=>{
     if(journal.main)await sh.getApplyService().undo(id)
   },true)
   sh.linkedJournals.delete(id)
   sh.writeOut('undone: Changes reverted in all folders')
   return true
 }
 if(['apply','resume'].includes(cmd)){
   sh.writeOut('Changes already applied across folders. Start a new task or use /undo.')
   return true
 }
 return false
}
