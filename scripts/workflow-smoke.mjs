import {createServer} from 'node:http'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {PassThrough} from 'node:stream'
import {setTimeout as wait} from 'node:timers/promises'
import assert from 'node:assert/strict'
const root=resolve(process.argv[2]??'.')
const {main}=await import(pathToFileURL(join(root,'product/terminal/src/cli.mjs')))
const dir=mkdtempSync(join(tmpdir(),'sh-workflow-'))
const ws=join(dir,'demo')
mkdirSync(ws);writeFileSync(join(ws,'demo.js'),'const answer = 17;')
const calls=[]
let active=0,peak=0
const server=createServer(async(req,res)=>{
 let raw=''
 for await(const data of req)raw+=data
 const i=calls.push(raw)
 peak=Math.max(peak,++active)
 await wait(120)
 active--
 res.setHeader('Content-Type','application/json')
 res.end(JSON.stringify({model:'mock',choices:[{finish_reason:'stop',message:{role:'assistant',content:'evidence-'+i}}],usage:{prompt_tokens:100,completion_tokens:5}}))
})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
const env={...process.env,SHLEDY_CUSTOM_BASE_URL:'http://127.0.0.1:'+server.address().port+'/v1',SHLEDY_CUSTOM_PROTOCOL:'chat-completions',TERM:'xterm-256color',NO_COLOR:'',SHLEDY_MONO:'1',SHLEDY_NO_ANIMATION:'1',SHLEDY_CORE_ROOT:root,SHLEDY_090_AUTH_DIR:join(dir,'auth')}
process.env.SHLEDY_CUSTOM_BASE_URL=env.SHLEDY_CUSTOM_BASE_URL
process.env.SHLEDY_CUSTOM_PROTOCOL=env.SHLEDY_CUSTOM_PROTOCOL
const input=Object.assign(new PassThrough(),{isTTY:true,setRawMode(){}})
let text=''
const output={isTTY:true,columns:120,rows:42,write(s){text+=s}}
async function check(cmd,re){
 if(cmd)input.write(cmd+'\r')
 for(let i=0;i<550;i++){if(re.test(text)){text='';return}await wait(40)}
 throw Error('Timeout '+cmd+' '+text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g,'').slice(-600))
}
try{
 const done=main(['--provider','custom','--model','mock','--state',join(dir,'state')],{input,output,error:output,env,cwd:ws})
 await check('',/Enter a task/)
 await check('/memory add note-42',/Notes shared/)
 await check('/plan explain the module | explain the previous answer',/\[next\]/)
 await check('/run-plan',/Plan progress · 2\/2/)
 assert.equal(calls.length,2)
 assert.match(calls[0],/note-42/)
 assert.match(calls[1],/evidence-1/)
 await check('/cost',/2 sessions · 2 requests · 210 tokens/)
 await check('/history',/Shledy · evidence-2/)
 await check('/new',/New conversation/)
 await check('/team on',/Team on/)
 await check('explain demo.js',/evidence-3/)
 assert.equal(calls.length,3)
 await check('Implement a multi-file migration across modules',/2 adviser reports/)
 assert.equal(calls.length,6)
 assert.equal(peak,2)
 assert.doesNotMatch(calls[5],/evidence-1/)
 assert.match(calls[5],/evidence-3/)
 assert.match(calls[5],/note-42/)
 await check('/team show',/edge case analyst/)
 input.write('/exit\r')
 assert.equal(await done,0)
 assert.equal(readFileSync(join(ws,'demo.js'),'utf8'),'const answer = 17;')
 console.log('PASS terminal, memory, plan, fresh snapshot, conversation, parallel advisers, 6 local requests')
}finally{input.end();server.close();rmSync(dir,{recursive:true,force:true,maxRetries:5})}
