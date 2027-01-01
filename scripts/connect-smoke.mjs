import {PassThrough} from 'node:stream'
import {setTimeout as wait} from 'node:timers/promises'
import {tmpdir} from 'node:os'
import {mkdtempSync,rmSync,mkdirSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const root=resolve(process.argv[2]??'.')
const load=file=>import(pathToFileURL(join(root,file)))
const {main}=await load('product/terminal/src/cli.mjs')
const {SiwcProvider}=await load('dist/src/provider/index.js')
const {endpoint}=await load('product/terminal/src/registry.mjs')
const {openLogin}=await load('product/terminal/src/connect.mjs')
const {choices}=await load('product/terminal/src/mono.mjs')
const dir=mkdtempSync(join(tmpdir(),'shledy-connect-'))
const cwd=join(dir,'cart')
mkdirSync(cwd)
const input=Object.assign(new PassThrough(),{isTTY:true,setRawMode(){}})
let text='',all='',login=0,list=0
const output={isTTY:true,columns:105,rows:32,write(data){text+=data;all+=data}}
const env={...process.env,TERM:'xterm-256color',NO_COLOR:'',SHLEDY_MONO:'1',LOCALAPPDATA:dir,SHLEDY_NO_ANIMATION:'1',SHLEDY_CORE_ROOT:root,SHLEDY_090_AUTH_DIR:join(dir,'auth'),OPENAI_API_KEY:'',ANTHROPIC_API_KEY:''}
const key='private-test-only-key-1234'
const requests=[]
globalThis.fetch=async (url,init)=>{
 const body=JSON.parse(init.body)
 requests.push({url,headers:init.headers})
 if(url==='https://api.anthropic.com/v1/messages')return Response.json({id:'msg_demo',type:'message',role:'assistant',model:body.model,content:[{type:'text',text:'claude-local-ok'}],stop_reason:'end_turn',usage:{input_tokens:40,output_tokens:5}})
 if(url==='https://api.openai.com/v1/chat/completions')return Response.json({model:body.model,choices:[{finish_reason:'stop',message:{role:'assistant',content:'openai-local-ok'}}],usage:{prompt_tokens:100,completion_tokens:5}})
 throw Error('Unexpected endpoint')
}
SiwcProvider.prototype.login=async function(){login++}
SiwcProvider.prototype.listModels=async function(){list++;return [{slug:'first-test',displayName:'First model'},{slug:'second-test',displayName:'Second model',efforts:['high','xhigh']}]}
async function step(keys,re){
 text=''
 if(keys)input.write(keys)
 for(let i=0;i<500;i++){if(re.test(text))return;await wait(20)}
 throw Error('Missing '+re+' '+text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g,'').replace(/ +/g,' ').slice(-240))
}
try{
 assert.throws(()=>openLogin('https://example.com'))
 assert.equal(endpoint('anthropic','test').url,'https://api.anthropic.com/v1/messages')
 assert.deepEqual(choices('/connect ',{}).slice(0,4).map(r=>r[2]),['chatgpt','anthropic','gemini','opencode-go'].map(x=>'/connect '+x))
 const done=main(['--state',join(dir,'state')],{input,output,error:output,env,cwd})
 await step('',/Enter a task/)
 await step('/connect\r',/OpenAI \/ ChatGPT/)
 await step('\r',/Connection method/)
 assert.equal(login,0)
 await step('\r',/Second model/)
 assert.equal(login,1);assert.equal(list,1)
 await step('\x1b[B\r',/chatgpt \/ second-test · high/)
 await step('/effort xhigh\r',/second-test · xhigh/)
 await step('/model\r',/First model/)
 await step('\x1b',/Enter a task/)
 assert.equal(list,1)
 await step('/connect chatgpt\r',/Connection method/)
 await step('\x1b[B\r',/Paste key/)
 await step(key+'\r',/Model  1\//)
 assert.ok(!all.includes(key))
 assert.ok(!all.includes('private-test'))
 await step('\r',/openai-api \/ /)
 assert.equal(env.OPENAI_API_KEY,'')
 await step('hello\r',/openai-local-ok/)
 assert.equal(requests[0].headers.authorization,'Bearer '+key)
 await wait(250)
 await step('/connect anthropic\r',/Paste key/)
 await step('\x03',/Enter a task/)
 await step('/connect anthropic\r',/Paste key/)
 await step(key+'\r',/Model  1\//)
 await step('\r',/anthropic \/ /)
 await step('hello\r',/claude-local-ok/)
 assert.equal(requests.at(-1).headers['x-api-key'],key)
 assert.ok(!all.includes(key))
 await wait(250)
 await step('/connect opencode-go\r',/OpenCode Zen API key/)
 await step('\x1b',/Enter a task/)
 await step('/connect ollama\r',/qwen2.5-coder/)
 await step('\r',/ollama \/ qwen/)
 assert.equal(login,1)
 input.write('/exit\r')
 assert.equal(await done,0)
 console.log('PASS terminal, methods, ChatGPT login and catalog stubs, effort, masked API key, cancel, Go / Zen, local')
}finally{input.end();rmSync(dir,{recursive:true,force:true,maxRetries:5})}