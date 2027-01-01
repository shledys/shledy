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
const protect=process.argv.includes('--protect')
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

 const batches=[[['search',{query:'answer'}],['read',{path:'demo.js'}]],[['edit',{changes:[{action:'replace',path:'demo.js',oldText:'17',newText:'42'}]}]]]
 const message={role:'assistant',content:'**Completed change**'}
 if(batches[i-1]){
   message.content=null
   message.tool_calls=batches[i-1].map(([name,args],k)=>({type:'function',id:'call_'+i+'_'+k,function:{name,arguments:JSON.stringify(args)}}))
 }
 res.end(JSON.stringify({model:'mock',choices:[{finish_reason:message.tool_calls?'tool_calls':'stop',message}],usage:{prompt_tokens:100,completion_tokens:5}}))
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
 for(let i=0;i<1500;i++){if(re.test(text)){const data=text;text='';return data}await wait(40)}
 throw Error('Timeout '+cmd+' '+text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g,'').slice(-600))
}
try{
 const done=main(['--provider','custom','--model','mock','--state',join(dir,'state')],{input,output,error:output,env,cwd:ws})
 await check('',/Enter a task/)

 const outputText=await check(protect?'Fix the constant. Leave demo.js alone.':'Fix demo.js to set answer to 42',/Applied   |Status   |Tests unverified/)
 assert.doesNotMatch(outputText,/\*\*Completed change\*\*/)
 console.log('Isolated verification',outputText.includes('check passed')?'passed':'unconfirmed')
 assert.equal(readFileSync(join(ws,'demo.js'),'utf8'),protect?'const answer = 17;':'const answer = 42;')
 if(protect)assert.match(outputText,/REVIEW_REQUIRED/)
 const names=JSON.parse(calls[0]).tools.map(t=>t.function.name)
 assert.ok(['search','read','edit','write'].every(n=>names.includes(n)))
 assert.ok(!names.includes('project')&&!names.includes('grep'))
 assert.equal(new Set(names).size,names.length)
 assert.equal(calls.length,3)
 await check('/quality',/Requirement 1/)
 input.write('/exit\r')
 assert.equal(await done,0)
 console.log(protect?'PASS protected file unchanged': 'PASS local model, grouped search/read, edit, review and auto-apply')
}finally{input.end();server.close();await wait(250);rmSync(dir,{recursive:true,force:true,maxRetries:5})}
