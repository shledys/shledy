import {test} from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {providers,inspect,endpoint,protocols} from '../../product/090/src/registry.mjs'
import {choices,execute,interactive,taskMode} from '../../product/090/src/mono.mjs'
import {Compatible} from '../product-010/compatible.mjs'
import {resolveSelection} from '../../product/090/src/providers.mjs'
import {normalize} from './codecs.mjs'
const req={model:'demo',input:[{type:'message',role:'user',content:'hello'}],tools:[{name:'read',parameters:{type:'object'},description:'read'}]}
const message={role:'assistant',content:null,tool_calls:[{type:'function',id:'abc',function:{name:'read',arguments:'{}'}}]}
const responses=[
 {model:'demo',choices:[{message,finish_reason:'tool_calls'}],usage:{prompt_tokens:11,completion_tokens:2}},
 {model:'demo',status:'completed',output:[{type:'function_call',call_id:'abc',name:'read',arguments:'{}'}],usage:{input_tokens:11,output_tokens:2}},
 {model:'demo',stop_reason:'tool_use',content:[{type:'tool_use',name:'read',id:'abc',input:{}}],usage:{input_tokens:7,cache_read_input_tokens:4,output_tokens:2}},
 {candidates:[{finishReason:'STOP',content:{parts:[{functionCall:{name:'read',args:{}},thoughtSignature:'opaque'}]}}],usageMetadata:{promptTokenCount:11,candidatesTokenCount:2}}
]
for(const [type,protocol] of protocols.entries())test(protocol+' uses explicit route and replays tools',async()=>{
 let sent
 const c=new Compatible('custom','demo',{SHLEDY_CUSTOM_BASE_URL:'https://test.invalid/v1',SHLEDY_CUSTOM_KEY:'fake',SHLEDY_CUSTOM_PROTOCOL:protocol},async(url,init)=>{
   sent={url,...init};return Response.json(responses[type])
 })
 const r=await c.stream(req,AbortSignal.timeout(1000))
 assert.equal(r.status,'completed')
 assert.equal(r.usage.input_tokens,11)
 assert.equal(r.output[0].name,'read')
 assert.equal(sent.redirect,'error')
 assert.equal(sent.headers[['authorization','authorization','x-api-key','x-goog-api-key'][type]],type<2?'Bearer fake':'fake')
 assert.ok(!sent.body.includes('fake'))
 const next=c.prepare({...req,input:[...req.input,...r.output,{type:'function_call_output',call_id:r.output[0].call_id,output:'returned'}]})
 assert.match(next.body,/returned/)
 if(type===3)assert.match(next.body,/opaque/)
 c.dispose()
})
test('catalog routes never infer subscriptions or unrelated environment keys',()=>{
 const keys=new Map()
 for(const p of providers.filter(p=>p.kind==='api'))for(const m of p.models){
   const r=inspect(p.id,m,{})
   assert.ok(r.credential&&!r.credentialPresent)
   assert.equal(new URL(r.endpoint).protocol,'https:')
   if(keys.has(r.credential))assert.equal(keys.get(r.credential),new URL(r.endpoint).origin)
   keys.set(r.credential,new URL(r.endpoint).origin)
 }
 assert.ok(keys.size>280)
 for(const id of ['chatgpt','opencode-go','openai-chatgpt','github-copilot'])assert.throws(()=>endpoint(id,'demo'))
 assert.throws(()=>new Compatible('groq','openai/gpt-oss-120b',{OPENAI_API_KEY:'fake'}))
 assert.throws(()=>resolveSelection({provider:'groq',model:'fake'}))
})
test('reject incomplete messages and unsafe endpoints',()=>{
 for(const type of [1,2,3])assert.throws(()=>normalize(type,{},'demo',new Map()))
 for(const url of ['http://example.com','https://user:pass@test.invalid','file:///foo','https://test.invalid?key=demo'])assert.throws(()=>endpoint('custom','abc',{SHLEDY_CUSTOM_BASE_URL:url}))
})
test('permissions, effort and budget are enforced',async()=>{
 const sh={getMode:()=> 'review',getSelection:()=>({provider:'opencode-go',model:'deepseek-v4.1-flash',effort:'max'}),writeOut(){},executeInteractiveLine(){assert.fail()}}
 for(const line of ['/apply','/undo','/apply --yes'])await execute(sh,line)
 await assert.rejects(execute(sh,'/effort low'))
 await assert.rejects(execute(sh,'/budget 65'))
 await execute(sh,'/budget 4 35000')
 assert.equal(sh.maxTokens,35000)
 assert.ok(choices('/connect groq',sh.getSelection()).length)
})
test('real TTY editor skips motion on first key, handles slash arrows and restores input',async()=>{
 const input=new PassThrough()
 let raw=false,out=''
 Object.assign(input,{isTTY:true,setRawMode(v){raw=v}})
 const sh={input,env:{},width:100,workspace:'demo',output:{isTTY:true,columns:100,write(s){out+=s}},getMode:()=> 'plan',
 getSelection:()=>({provider:'chatgpt',model:'gpt-6.2-sol',effort:'medium'}),writeOut(s){out+=s+'\n'},executeInteractiveLine:async s=>s==='/exit'?-1:0}
 const running=interactive(sh)
 input.write('/\x1b[B')
 assert.match(out,/shledy/)
 assert.doesNotMatch(out,/\bbuild\b|❯/)
 assert.match(out,/\?1049h/)
 assert.match(out,/30;107m > \/model/)
 input.write('\x15/budget 5 7000\r')
 await new Promise(r=>setImmediate(r))
 input.write('/exit\r')
 assert.equal(await running,0)
 assert.equal(sh.maxTokens,7000)
 assert.equal(raw,false)
 assert.match(out,/\?1049l/)
 assert.deepEqual(choices('/permission ',sh.getSelection()).map(r=>r[0]),['auto','turbo'])
})

test('two modes, never relax a read-only session',async()=>{
 const sh={getSelection:()=>({provider:'chatgpt'}),writeOut(){}}
 for(const mode of ['turbo','auto']){
   await execute(sh,'/permission '+mode)
   assert.equal(sh.permission,mode)
 }
 await assert.rejects(execute(sh,'/permission build'))
 assert.equal(taskMode('исправь ошибку','plan'),'plan')
 assert.equal(taskMode('объясни решение без изменений','build'),'plan')
 assert.equal(taskMode('проверь функцию','build'),'review')
 assert.equal(taskMode('исправь ошибку','build'),'build')
})

import {accessFor,applyCompleted} from '../../product/090/src/access.mjs'
import {mkdtemp,mkdir,rename,rm,symlink} from 'node:fs/promises'
import {join,parse} from 'node:path'
import {tmpdir} from 'node:os'
test('folder grants are explicit, scoped to one root, revocable and bound to directory identity',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'mono-grants-'))
 t.after(()=>rm(dir,{recursive:true,force:true}))
 const workspace=join(dir,'project'),peer=join(dir,'peer'),other=join(dir,'other'),stateDir=join(dir,'state')
 for(const d of [workspace,peer,other,stateDir])await mkdir(d)
 const sh={workspace,stateDir,permission:'auto'}
 const a=await accessFor(sh)
 await a.command('add '+peer)
 assert.equal(a.paths.length,1)
 await assert.rejects(a.check(peer))
 sh.permission='turbo'
 await assert.rejects(a.command('add '+dir))
 await assert.rejects(a.command('add '+stateDir))
 await assert.rejects(a.command('add '+parse(dir).root))
 await symlink(other,join(dir,'alias'),'junction')
 await assert.rejects(a.command('add '+join(dir,'alias')))
 await a.command('add '+peer)
 await a.check(peer)
 await assert.rejects(a.check(other))
 await a.command('0')
 await a.check(workspace)
 await a.command('1')
 await rename(peer,peer+'-old')
 await mkdir(peer)
 await assert.rejects(a.check())
 a.revoke()
 assert.equal(a.paths.length,1)
 await a.check(workspace)
})
test('never silently apply failed, interrupted, read-only or stale sessions',async()=>{
 const sh={currentSessionId:'ok',getMode:()=> 'build',getApplyService(){assert.fail()}}
 const base={sessionId:'ok',changed:true,complete:true,mode:'build',answer:'done'}
 for(const patch of [{verification:'failed'},{audit:{issue:'syntax'}},{mode:'plan'},{complete:false},{sessionId:'old'}])
   await applyCompleted(sh,{data:{...base,...patch}})
})

test('/connect, /sessions and /resume provide actionable status and local starter models',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'mono-ux-'))
 t.after(()=>rm(dir,{recursive:true,force:true}))
 const lines=[]
 const sh={
   workspace:dir,stateDir:join(dir,'state'),authDir:join(dir,'auth'),authProfile:'default',env:{},
   permission:'auto',getMode:()=> 'build',
   getSelection:()=>({provider:'chatgpt',model:'gpt-6.2-sol',effort:'medium'}),
   writeOut(s){lines.push(s)},
   store:{async list(){const ws=await (await accessFor(sh)).check();return {sessions:[{sessionId:'s-1',workspace:ws,status:'complete',model:'deepseek-v4.1-flash',provider:'opencode-go',mode:'build',task:'Fix parser edge case in tokenizer'}]}}},
   resolveSessionId:async id=>id||'s-1',
 }
 assert.ok(choices('/connect ollama ',sh.getSelection()).some(r=>r[0]==='qwen2.5-coder:14b'))
 await execute(sh,'/connect')
 assert.match(lines.at(-1),/chatgpt missing/)
 assert.match(lines.at(-1),/opencode-go missing/)
 await execute(sh,'/connect ollama')
 assert.match(lines.at(-1),/\/connect ollama qwen2\.5-coder:14b · local/)
 await execute(sh,'/connect opencode-go')
 assert.match(lines.at(-1),/opencode-go · deepseek-v4\.1-flash · not signed in/)
 await execute(sh,'/sessions')
 assert.match(lines.at(-1),/s-1\s+complete\s+deepseek-v4\.1-flash\s+Fix parser edge case/)
 sh.readReconciledRecord=async()=>({sessionId:'s-1',workspace:dir,status:'complete',model:'deepseek-v4.1-flash',provider:'opencode-go',mode:'build'})
 await execute(sh,'/resume s-1')
 assert.match(lines.at(-1),/Run \/connect opencode-go deepseek-v4\.1-flash then \/resume s-1/)
})
