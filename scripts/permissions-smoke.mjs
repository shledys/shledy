import {createServer} from 'node:http'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {PassThrough} from 'node:stream'
import {setTimeout as wait} from 'node:timers/promises'
import assert from 'node:assert/strict'
const root=resolve(process.argv[2]??'.')
const dir=mkdtempSync(join(tmpdir(),'sh-roots-'))
const {main}=await import(pathToFileURL(join(root,'product/090/src/cli.mjs')))
const input=Object.assign(new PassThrough(),{isTTY:true,setRawMode(){}})
const probe=process.argv.includes('--probe')
const auto=process.argv.includes('--auto'),live=process.argv.includes('--host')
let text='',calls=0
const output={isTTY:true,columns:110,rows:36,write(s){text+=s}}
const work=['main','linked 1','linked 2'].map(s=>join(dir,s))
const oldText='const n = 1;',newText='const n = 2;',path='value.js'
for(const p of work){mkdirSync(p);writeFileSync(join(p,path),oldText)}
const server=createServer(async(req,res)=>{
 let raw=''
 for await(const data of req)raw+=data
 const body=JSON.parse(raw)
 calls++
 const tools=(body.tools??[]).map(x=>x.function.name)
 const system=body.messages.filter(m=>m.role==='system').map(m=>m.content).join(' ')
 assert.match(system,/You are Shledy/)
 assert.doesNotMatch(system,/No shell|Apply exact minimal edits now/)
 assert.equal(system.includes('Turbo host_shell'),!auto)
 if(probe){assert.deepEqual(tools.sort(),['host_shell','project']);assert.doesNotMatch(raw,/const n = 1/);if(calls===2){assert.match(raw,/Partial.*sentinel/);assert.match(raw,/FINAL REQUEST/)}}
 else for(const t of ['folder','terminal','https_get','project'])assert.ok(tools.includes(t),tools.join(','))
 const message={role:'assistant',content:'done'}
 assert.equal(tools.includes('host_shell'),!auto)
 if(live&&calls===1){
   message.content=null
   message.tool_calls=[{id:'live_host',type:'function',function:{name:'host_shell',arguments:JSON.stringify({cwd:dir,command:probe?"Write-Output ('x'*9000); Write-Output 'sentinel ok'":"Set-Content -LiteralPath proof.txt -Value ok; Get-Content -LiteralPath proof.txt"})}}]
 }else if(live){assert.match(raw,/ok/)}else if(auto&&calls===1){
   message.content=null
   message.tool_calls=[{id:'deny_network',type:'function',function:{name:'https_get',arguments:JSON.stringify({url:'https://example.invalid/docs'})}}]
 }else if(calls<=(auto?3:2)){
   message.content=null
   message.tool_calls=[0,1,2].map(i=>({id:'call_'+calls+'_'+i,type:'function',function:{name:i?'folder':'project',arguments:JSON.stringify({
     ...(i?{folder:i}:{}),...(calls===(auto?2:1)?{path}:{changes:[{action:'replace',path,oldText,newText}]})
   })}}))
 }
 res.setHeader('Content-Type','application/json')
 res.end(JSON.stringify({model:'mock',choices:[{finish_reason:message.tool_calls?'tool_calls':'stop',message}],usage:{prompt_tokens:100,completion_tokens:5,prompt_tokens_details:{cached_tokens:64}}}))
})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
const env={...process.env,SHLEDY_CUSTOM_BASE_URL:'http://127.0.0.1:'+server.address().port+'/v1',SHLEDY_CUSTOM_PROTOCOL:'chat-completions',TERM:'xterm-256color',NO_COLOR:'',SHLEDY_MONO:'1',SHLEDY_CORE_ROOT:root,SHLEDY_090_AUTH_DIR:join(dir,'auth')}
process.env.SHLEDY_CUSTOM_BASE_URL=env.SHLEDY_CUSTOM_BASE_URL
process.env.SHLEDY_CUSTOM_PROTOCOL='chat-completions'
async function expect(re){
 for(let i=0;i<250;i++){if(re.test(text)){text='';return}await wait(40)}
 throw Error('Timeout '+re+' calls='+calls+' '+text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g,'').slice(-850))
}
try{
 const done=main(['--provider','custom','--model','mock','--state',join(dir,'state'),...(probe?['--max-requests','2']:['--add-dir',work[1],'--add-dir',work[2]])],{input,output,error:output,env,cwd:work[0]})
 await expect(/Enter a task/)
 if(auto){
   input.write('Fix n in all roots to 2\r')
   await expect(/Allow\?/)
   input.write('\r')
   for(const i of [1,2]){
     await expect(new RegExp('linked '+i))
     input.write('2\r')
   }
 }else{
 input.write(probe?'Reproduce a bug, \x1b[Z':'Fix \x1b[Z')
 await expect(probe?/Turbo · 1/:/Turbo · 3/)
 input.write(probe?'do not edit\r':'n in all roots to 2\r')
 }
 if(live){
   await expect(/done[\s\S]*Enter a task/)
   if(probe)assert.equal(readFileSync(join(work[0],path),'utf8'),oldText)
   else assert.equal(readFileSync(join(dir,'proof.txt'),'utf8').trim(),'ok')
   assert.equal(calls,2)
   console.log(probe?'PASS compact diagnosis': 'PASS Turbo live PowerShell outside project on temporary fixture')
 }else{
 await expect(/Applied · \/diff · \/undo/)
 for(const p of work)assert.equal(readFileSync(join(p,path),'utf8'),newText)
 input.write('/undo\r')
 await expect(/undone:/)
 for(const p of work)assert.equal(readFileSync(join(p,path),'utf8'),oldText)
 }
 input.write('/exit\r')
 assert.equal(await done,0)
 if(!live)assert.equal(calls,auto?4:3)
 if(!live)console.log('PASS TTY',auto?'Auto denied network and granted two folder scopes':'Shift+Tab Turbo','three roots edited in one task, undo,',calls,'loopback POST')
}finally{input.end();server.close();rmSync(dir,{recursive:true,force:true,maxRetries:3})}
