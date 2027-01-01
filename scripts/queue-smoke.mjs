import {PassThrough} from 'node:stream'
import {setTimeout as wait} from 'node:timers/promises'
import {homedir,tmpdir} from 'node:os'
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const root=resolve(process.argv[2]??'.')
const load=file=>import(pathToFileURL(join(root,file)))
const {footerUsage,quotaMonitor,balanceText,quotaRows}=await load('product/terminal/src/footer.mjs')
const {smallTalk}=await load('pi/integration/conversation.mjs')
assert(smallTalk('привет как тебе мой харнесс'))
for(const text of ['привет, исправь код','как тебе мой проект? проверь main.js','привет проверь проект','проведи ревью'])assert(!smallTalk(text))
const now=Date.now()
const sample={authProfile:'a',limitSnapshot:{key:'chatgpt:a',fields:{'x-ratelimit-remaining-requests':'125'},at:now}}
assert.match(footerUsage(sample,'chatgpt',now),/Rate limit.*125/)
assert.equal(footerUsage(sample,'chatgpt',now+60000),'ChatGPT plan · /usage')
assert.match(quotaRows(sample,'chatgpt').join(' '),/settings.usage/)
const {recordChatStop}=await load('product/terminal/src/chat-usage.mjs')
const fields=sample.limitSnapshot.fields
Object.assign(fields,{'x-codex-primary-used-percent':'12.5','x-codex-primary-window-minutes':'300','x-codex-primary-reset-at':String(Math.floor(now/1000)+3600),'x-codex-secondary-used-percent':'100','x-codex-secondary-window-minutes':'10080','x-codex-secondary-reset-at':String(Math.floor(now/1000)+86400)})
assert.match(footerUsage(sample,'chatgpt',now),/5h 87.5% · week 0% left/)
assert.match(quotaRows(sample,'chatgpt').join(' '),/Resets/)
fields['x-codex-primary-used-percent']='101'
fields['x-codex-secondary-reset-at']='1000000000'
assert.doesNotMatch(footerUsage(sample,'chatgpt',now),/%/)
recordChatStop(sample,'chatgpt:a','subscription_sharing_workplace_individual_usage_limit_exceeded')
assert.match(footerUsage(sample,'chatgpt'),/Workspace limit reached/)
recordChatStop(sample,'chatgpt:a','subscription_sharing_usage_unavailable')
assert.match(footerUsage(sample,'chatgpt'),/temporarily unavailable/)
recordChatStop(sample,'chatgpt:a','subscription_sharing_usage_limit_exceeded')
assert.match(footerUsage(sample,'chatgpt'),/limit reached/)
assert.match(footerUsage(sample,'chatgpt',Date.now()+120000),/Last request · Sharing limit reached/)
sample.authProfile='b'
assert.doesNotMatch(footerUsage(sample,'chatgpt'),/limit reached|125/)
assert.equal(balanceText('deepseek',{balance_infos:[{currency:'USD',total_balance:'19.77'}]}),'Balance · 19.77 USD')
assert.equal(balanceText('openrouter',{data:{limit_remaining:null}}),undefined)
assert.equal(balanceText('openrouter',{data:{limit_remaining:0}}),'Key limit · $0.0000 left')
const {screen}=await load('product/terminal/src/screen.mjs')
for(const columns of [80,120,180]){
 let frame=''
 const data=Object.fromEntries(['rolling','weekly','monthly'].map((k,i)=>[k,{status:'ok',percent:[0,98,63][i]}]))
 const view=screen({workspace:root,output:{columns,rows:24,write:t=>frame+=t},env:{SHLEDY_NO_ANIMATION:'1'},
   getSelection:()=>({provider:'opencode-go',model:'deepseek-v4.1-flash',effort:'max'}),getMode:()=>'build',
   quotaData:{key:'opencode-go',at:Date.now(),data},meters:new Map([['opencode-go',new Map([['s',{total:2518,physicalPosts:1,input:2000,cached:0}]])]])})
 view.repaint()
 assert.match(frame,/5h 100%.*2%.*37% left/)
 view.close()
}
{
 let id='opencode-go',calls=0
 const sh={getSelection:()=>({provider:id}),authProfile:'a',meters:new Map(),restrictions:{network:'ask'}}
 const data={rolling:{percent:12,status:'ok'},weekly:{percent:98,status:'rate-limited'},monthly:{percent:101,status:'ok'}}
 const observer=quotaMonitor(sh,()=>{},async(_,__,opts)=>{calls++;opts.onUsage(data)},async()=>'.')
 try{
   observer.refresh()
   await wait(5)
   assert.equal(calls,0)
   sh.restrictions={}
   observer.refresh()
   await wait(5)
   assert.equal(footerUsage(sh,id),'5h 88% · week 2% left')
   observer.refresh()
   assert.equal(calls,1)
   id='chatgpt'
   observer.refresh()
   await observer.refresh()
   assert.equal(footerUsage(sh,id),'ChatGPT plan · /usage');assert.equal(calls,1)
   sh.authProfile='b'
   assert.equal(footerUsage(sh,id),'ChatGPT plan · /usage')
   assert.equal(footerUsage(sh,'anthropic'),'Quota unavailable')
   console.log('PASS provider quota, profile switch, network restrictions')
 }finally{observer.close()}
}
const {main}=await load('product/terminal/src/cli.mjs')
const {SiwcProvider}=await load('dist/src/provider/index.js')
const {Compatible}=await load('pi/integration/compatible.mjs')
const {picture}=await load('product/terminal/src/images.mjs')

const dir=mkdtempSync(join(tmpdir(),'shledy-queue-'))
const home=process.argv.includes('--home')
const cwd=join(dir,'cart')
mkdirSync(cwd)
mkdirSync(join(dir,'auth','auth'),{recursive:true})
writeFileSync(join(dir,'auth','auth','profiles.db'),'')
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
writeFileSync(join(cwd,'test.png'),png)
const input=Object.assign(new PassThrough(),{isTTY:true,setRawMode(){}})
let text='',count=0,aborted=0,busy=0,t0
const output={isTTY:true,columns:120,rows:32,write(data){text+=data}}
const env={...process.env,TERM:'xterm-256color',NO_COLOR:'',SHLEDY_MONO:'1',LOCALAPPDATA:dir,SHLEDY_NO_ANIMATION:'1',SHLEDY_CORE_ROOT:root,SHLEDY_090_AUTH_DIR:join(dir,'auth')}
const wire=[]
SiwcProvider.prototype.stream=async function(req,signal,notify){
 const i=++count
 wire.push(JSON.stringify(req.input))
 assert.equal(++busy,1)
 notify({type:'dispatched'})
 notify({type:'limits',fields:{'x-ratelimit-remaining-requests':'125'}})
 if(i===5){
  busy--
  const {consumeSSE}=await load('dist/src/provider/sse.js')
  const event={type:'response.failed',response:{error:{code:'subscription_sharing_usage_limit_exceeded'}}}
  return consumeSSE(new Response('data: '+JSON.stringify(event)+'\n\n',{headers:{'content-type':'text/event-stream'}}),signal)
 }
 notify({type:'response.output_text.delta',delta:'stream-'+i})
 try{
  await wait(i===1?8000:i===2?400:40,null,{signal})
  return {status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'done-'+i}]}],usage:{input_tokens:42,output_tokens:7,total_tokens:49}}
 }catch(e){if(signal.aborted)aborted++;return {status:'interrupted',code:'aborted',usage:null}}
 finally{busy--}
}
async function step(keys,re){
 text=''
 if(keys)input.write(keys)
 for(let i=0;i<500;i++){if(re.test(text))return;await wait(15)}
 throw Error('Missing '+re+' '+text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g,'').replace(/ +/g,' ').slice(-290))
}
try{
 const img=picture(png)
 assert.throws(()=>picture(Buffer.from('hello')))
 for(const id of ['openai-api','anthropic','gemini']){
  const client=new Compatible(id,'test',{OPENAI_API_KEY:'key',GEMINI_API_KEY:'key',ANTHROPIC_API_KEY:'key'})
  const body=client.prepare({model:'test',input:[{type:'message',role:'user',content:'hello'}],images:[img],tools:[]}).body
  assert.ok(body.includes(img.data))
 }
 const done=main([...(home?['--permission','turbo']:[]),'--state',join(dir,'state')],{input,output,error:output,env,cwd:home?homedir():cwd})
 await step('',/Enter a task/)
 if(home)await step('/folder\r',/Turbo shell/)
 await step('/attach '+join(cwd,'test.png')+'\r',/Attached/)
 t0=performance.now()
 await step('привет как тебе мой харнесс\r',/stream-1/)
 console.log('Interactive submit to local first delta',Math.round(performance.now()-t0),'ms')
 await step('hi\rthanks\rhello\r',/Queued 3/)
 await step('\x1b',/stream-2/)
 await step('leftover',/done-4/)
 await wait(180)
 assert.equal(aborted,1);assert.equal(count,4)
 assert.ok(wire[0].includes(img.data))
 assert.ok(wire.slice(1).every(s=>!s.includes(img.data)))
 assert.deepEqual(wire.map(s=>JSON.parse(s).filter(m=>typeof m.content==='string').at(-1).content),['привет как тебе мой харнесс','hi','thanks','hello'])
 assert.ok(text.includes('leftover'))
 await step('\x15/usage\r',/settings.usage/)
 assert.doesNotMatch(text,/Terminal 1 req|first text|Requests .*input/)
 await step('hello\r',/Limit reached\. Stopped without retrying/)
 await step('/usage\r',/Last request · Sharing limit reached/)
 assert.equal(count,5)
 input.write('/exit\r')
 assert.equal(await done,0)
 console.log('PASS streaming before completion, Esc, FIFO x3, draft, image routing, rate limits')
}finally{input.end();rmSync(dir,{recursive:true,force:true,maxRetries:5})}
