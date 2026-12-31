import {spawn} from 'node:child_process'
import {isAbsolute,join} from 'node:path'

// Only installed for an explicit, unrestricted Turbo turn. The cwd is the live project.
export async function hostShell({command,cwd},root,signal){
 if(typeof command!=='string'||!command.trim()||command.includes('\0')||
    (cwd!==undefined&&(typeof cwd!=='string'||!isAbsolute(cwd))))throw Error('INVALID_COMMAND')
 const win=process.platform==='win32'
 const bin=win?join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'):'/bin/sh'
 const body="[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n$ErrorActionPreference='Stop'\n"+command+
   '\nif (!$?) {exit 1}\nif ($null -ne $LASTEXITCODE) {exit $LASTEXITCODE}'
 const args=win?['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(body,'utf16le').toString('base64')]:['-c',command]
 signal.throwIfAborted()
 return new Promise((resolve,reject)=>{
   const child=spawn(bin,args,{cwd:cwd??root,stdio:['ignore','pipe','pipe'],windowsHide:true,detached:!win})
   let output='',truncated=false
   const collect=s=>{
     output+=s
     if(output.length>16000){truncated=true;output=output.slice(-16000)}
   }
   for(const pipe of [child.stdout,child.stderr])pipe.setEncoding('utf8').on('data',collect)
   const abort=()=>{
     if(!child.pid||child.exitCode!==null)return
     if(win){
       const killer=spawn(join(process.env.SystemRoot,'System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true})
       killer.on('error',()=>child.kill())
     }else try{process.kill(-child.pid,'SIGKILL')}catch{child.kill()}
   }
   signal.addEventListener('abort',abort,{once:true})
   child.once('error',reject)
   child.once('close',code=>{
     signal.removeEventListener('abort',abort)
     if(signal.aborted)return reject(signal.reason)
     resolve({exitCode:code,output,truncated,live:true})
   })
 })
}
