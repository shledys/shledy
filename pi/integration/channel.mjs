import {spawn,spawnSync} from 'node:child_process'
import {createHash,verify,randomUUID} from 'node:crypto'
import {existsSync,lstatSync,readFileSync,writeFileSync,renameSync,rmSync,mkdirSync,mkdtempSync,realpathSync} from 'node:fs'
import {join,dirname,basename,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {get} from 'node:https'
import pkg from '../../package.json' with {type:'json'}

const key=Buffer.from('MCowBQYDK2VwAyEANsA/cnlmxQhsFy8tfTx9HpyUllO9+WPla0C3SZo/KS8=','base64')
const self=fileURLToPath(import.meta.url)
const here=resolve(dirname(self),'../..')
const root=dirname(here)
const version=/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})-alpha\.([1-9]\d{0,5})$/
function ensure(value,code='INVALID_UPDATE'){if(!value)throw Error(code)}
function validLeaf(s){return typeof s==='string'&&version.test(s.slice(0,-13))&&/^-[a-f0-9]{12}$/.test(s.slice(-13))}
export function newer(a,b){
 ensure(version.test(a)&&version.test(b))
 const parts=b.match(version)
 for(const [i,n] of a.match(version).entries())if(i&&n!==parts[i])return +n>+parts[i]
 return false
}
export function decode(bytes){
 const {payload,signature}=JSON.parse(bytes)
 ensure(typeof payload==='string'&&verify(null,Buffer.from(payload),{key,type:'spki',format:'der'},Buffer.from(signature,'base64')),'INVALID_SIGNATURE')
 const data=JSON.parse(payload)
 ensure(data.product==='shledy-win-x64'&&version.test(data.version))
 for(const hash of [data.zip,data.xz])ensure(typeof hash==='string'&&/^[a-f0-9]{64}$/.test(hash))
 return data
}
function download(name){
 const cap=name==='alpha.json'?8192:150*1024*1024
 return new Promise((ok,fail)=>{
  const req=get('https://shledy.com/releases/'+name,{signal:AbortSignal.timeout(cap===8192?10000:240000)},res=>{
   res.on('error',fail)
   if(res.statusCode!==200)return res.destroy(Error('DOWNLOAD_FAILED'))
   const chunks=[]
   let size=0
   res.on('data',b=>{size+=b.length;if(size>cap)res.destroy(Error('OVERSIZE'));else chunks.push(b)})
   res.on('end',()=>ok(Buffer.concat(chunks)))
  })
  req.on('error',fail)
 })
}
function atomic(path,text){
 const tmp=path+'.'+randomUUID()
 try{writeFileSync(tmp,text,{flag:'wx'});renameSync(tmp,path)}finally{rmSync(tmp,{force:true})}
}
function safeDir(path){const st=lstatSync(path);ensure(st.isDirectory()&&!st.isSymbolicLink(),'INVALID_INSTALL')}
function launcher(id){
 ensure(validLeaf(id))
 const base='"%~dp0..\\'+id+'\\'
 return '@echo off\r\n'+base+'node.exe" '+base+'scripts\\shledy.mjs" %*'
}
function probe(path,v){
 safeDir(path)
 const r=spawnSync(join(path,'node.exe'),[join(path,'scripts/shledy.mjs'),'--version'],{cwd:path,windowsHide:true,encoding:'utf8',timeout:20000})
 ensure(r.status===0&&r.stdout.trim()==='Shledy '+v,'PROBE_FAILED')
}
export async function run(base,current,action,fetchFile=download){
 safeDir(base);safeDir(join(base,'bin'))
 const cmd=join(base,'bin/shledy.cmd'),off=join(base,'updates.disabled'),prev=join(base,'previous.txt')
 const active=()=>{ensure(lstatSync(cmd).isFile()&&readFileSync(cmd,'utf8')===launcher(current),'INACTIVE_INSTALL')}
 active()
 if(action==='--auto-off'){atomic(off,'disabled');return {automatic:false}}
 if(action==='--auto-on'){rmSync(off,{force:true});return {automatic:true}}
 const auto=action==='startup'
 if(auto&&existsSync(off))return {status:'disabled'}
 ensure(auto||['--rollback','--latest','--check'].includes(action),'UNKNOWN_UPDATE_OPTION')
 const lock=join(base,'update.lock')
 if(existsSync(lock)&&Date.now()-lstatSync(lock).mtimeMs>900000)rmSync(lock,{recursive:false,force:true})
 try{writeFileSync(lock,String(process.pid),{flag:'wx'})}catch{throw Error('UPDATE_BUSY')}
 let work
 try{
  if(action==='--rollback'){
   const last=readFileSync(prev,'utf8')
   ensure(validLeaf(last)&&last!==current,'NO_ROLLBACK')
   probe(join(base,last),last.slice(0,-13))
   active();atomic(off,'disabled');atomic(cmd,launcher(last))
   return {status:'restored',version:last.slice(0,-13),automatic:false}
  }
  const data=decode(await fetchFile('alpha.json'))
  const v=data.version,installed=current.slice(0,-13)
  if(!newer(v,installed)||action==='--check')return {installed,latest:v,available:newer(v,installed),automatic:!existsSync(off)}
  const id=v+'-'+data.zip.slice(0,12)
  const dest=join(base,id)
  const tar=join(process.env.SystemRoot,'System32/tar.exe')
  const xz=/liblzma/i.test(spawnSync(tar,['--version'],{cwd:base,encoding:'utf8',windowsHide:true,timeout:5000}).stdout)
  const bytes=await fetchFile('shledy-'+v+'-win-x64.'+(xz?'tar.xz':'zip'))
  ensure(createHash('sha256').update(bytes).digest('hex')===(xz?data.xz:data.zip),'CHECKSUM_MISMATCH')
  work=mkdtempSync(join(base,'incoming-'))
  const archive=join(work,'archive'),stage=join(work,'stage')
  writeFileSync(archive,bytes,{flag:'wx'});mkdirSync(stage)
  const result=spawnSync(tar,['-xf',archive,'-C',stage],{cwd:work,windowsHide:true,timeout:180000})
  ensure(result.status===0,'EXTRACTION_FAILED')
  probe(stage,v)
  active()
  if(auto&&existsSync(off))return {status:'disabled'}
  // Never activate a pre-existing directory in place of the verified payload.
  const leaf=existsSync(dest)?v+'-'+randomUUID().replaceAll('-','').slice(0,12):id
  renameSync(stage,join(base,leaf))
  atomic(prev,current)
  active()
  if(auto&&existsSync(off))return {status:'disabled'}
  atomic(cmd,launcher(leaf))
  return {status:'installed',version:v}
 }finally{
  try{if(work)rmSync(work,{recursive:true,force:true,maxRetries:3})}finally{rmSync(lock,{force:true})}
 }
}
function installed(){
 return process.platform==='win32'&&process.arch==='x64'&&process.env.LOCALAPPDATA&&validLeaf(basename(here))&&basename(here).slice(0,-13)===pkg.version&&
 realpathSync(join(process.env.LOCALAPPDATA,'Programs/ShledyAlpha')).toLowerCase()===root.toLowerCase()&&process.execPath.toLowerCase()===join(here,'node.exe').toLowerCase()
}
export function background(){
 if(!installed()||existsSync(join(root,'updates.disabled'))||process.env.SHLEDY_NO_UPDATE==='1')return
 const child=spawn(process.execPath,[self,'startup'],{detached:true,stdio:'ignore',windowsHide:true,cwd:here})
 child.on('error',()=>{});child.unref()
}
export function manage(action){
 ensure(installed(),'USE_WINDOWS_INSTALLER')
 return run(root,basename(here),action)
}
if(process.argv[1]&&resolve(process.argv[1])===self&&process.argv[2]==='startup'){
 try{await manage('startup')}catch{process.exitCode=1}
}