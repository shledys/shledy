import {PassThrough} from 'node:stream'
import {setTimeout as wait} from 'node:timers/promises'
import {homedir,tmpdir} from 'node:os'
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const root=resolve(process.argv[2]??'.')
const load=file=>import(pathToFileURL(join(root,file)))
const {main}=await load('product/terminal/src/cli.mjs')
const {SiwcProvider}=await load('dist/src/provider/index.js')
const {Compatible}=await load('pi/integration/compatible.mjs')
const {picture}=await load('product/terminal/src/images.mjs')
const {subscription}=await load('product/terminal/src/limits.mjs')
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
 await step('дарова\r',/stream-1/)
 console.log('Interactive submit to local first delta',Math.round(performance.now()-t0),'ms')
 await step('hi\rthanks\rhello\r',/Queued 3/)
 await step('\x1b',/stream-2/)
 await step('leftover',/done-4/)
 await wait(180)
 assert.equal(aborted,1);assert.equal(count,4)
 assert.ok(wire[0].includes(img.data))
 assert.ok(wire.slice(1).every(s=>!s.includes(img.data)))
 assert.deepEqual(wire.map(s=>JSON.parse(s).filter(m=>typeof m.content==='string').at(-1).content),['дарова','hi','thanks','hello'])
 assert.ok(text.includes('leftover'))
 await step('\x15/usage\r',/requests remaining 125/)
 assert.match(text,/first text \d+ ms/)
 input.write('/exit\r')
 assert.equal(await done,0)
 console.log('PASS streaming before completion, Esc, FIFO x3, draft, image routing, rate limits')
}finally{input.end();rmSync(dir,{recursive:true,force:true,maxRetries:5})}
