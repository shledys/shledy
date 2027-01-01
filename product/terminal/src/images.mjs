import {execFileSync} from 'node:child_process'
import {openSync,closeSync,fstatSync,readSync,lstatSync} from 'node:fs'
import {join,resolve} from 'node:path'

const limit=5*1024*1024
export function picture(bytes){
 if(!bytes.length||bytes.length>limit)throw Error('Image exceeds 5 MiB.')
 const head=bytes.subarray(0,12).toString('hex')
 const mimeType=head.startsWith('89504e470d0a1a0a')?'image/png':head.startsWith('ffd8ff')?'image/jpeg':
  head.startsWith('52494646')&&head.endsWith('57454250')?'image/webp':null
 if(!mimeType)throw Error('Expected PNG, JPEG or WebP.')
 return {mimeType,data:bytes.toString('base64')}
}
function fileImage(path){
 const st=lstatSync(path)
 if(!st.isFile()||st.isSymbolicLink()||st.size>limit)throw Error()
 const fd=openSync(path,'r')
 try{
  const s=fstatSync(fd)
  if(s.ino!==st.ino||s.dev!==st.dev||s.size!==st.size)throw Error()
  const b=Buffer.alloc(s.size)
  if(readSync(fd,b,0,b.length,0)!==b.length)throw Error()
  return picture(b)
 }finally{closeSync(fd)}
}
function clipboard(){
 const script=`Add-Type -AssemblyName System.Windows.Forms
 $im=[Windows.Forms.Clipboard]::GetImage()
 if(!$im){exit 1}
 $s=New-Object IO.MemoryStream
 $im.Save($s,[Drawing.Imaging.ImageFormat]::Png)
 if($s.Length -gt 5242880){exit 1}
 [Console]::OpenStandardOutput().Write($s.GetBuffer(),0,$s.Length)`
 return picture(execFileSync(join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
  ['-NoProfile','-NonInteractive','-STA','-Command',script],{windowsHide:true,timeout:6000,maxBuffer:limit+1,stdio:['ignore','pipe','ignore']}))
}
export function attach(sh,raw=''){
 const provider=sh.getSelection().provider
 if(!['chatgpt','openai-api','anthropic','gemini','antigravity','openrouter'].includes(provider)||sh.offlinePath)
  return 'Image input unavailable for this connection.'
 if(sh.images.length>=4)return 'Maximum 4 images per message.'
 try{
  const name=raw.trim().replace(/^["'](.*)["']$/,'$1')
  const image=name?fileImage(resolve(sh.launchDir&&sh.workspace===sh.launchWorkspace?sh.launchDir:sh.workspace,name)):clipboard()
  if([...sh.images,image].reduce((n,i)=>n+i.data.length,0)>7*1024*1024)return 'Images exceed the message size limit.'
  sh.images.push(image)
  return 'Attached · '+image.mimeType+' · /detach clears images'
 }catch{return 'No usable image. Copy a screenshot or use /attach "path" (PNG, JPEG, WebP · 5 MiB).'}
}
