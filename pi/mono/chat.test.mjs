import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtemp,writeFile,readdir,rm} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {runProduct} from '../product-010/session.mjs'
import {GoProvider,FLASH} from '../opencode-go.mjs'
import {LocalBudget} from '../../dist/src/budget/index.js'
import {productInstructions} from '../product-010/instructions.mjs'
import {taskMode} from '../../product/090/src/mono.mjs'
import {screen} from '../../product/090/src/screen.mjs'

test('chat mode handles standalone greetings and fragments',()=>{
 for(const s of ['привет','как дела','Hello!','\u0430','?','🙂','Hi, how are you?'])assert.equal(taskMode(s,'build',true),'plan')
 for(const s of ['Привет, исправь код','hello add tests','hi.js'])assert.equal(taskMode(s,'build',true),'build')
})
test('capabilities control prompt and explanations do not require patches',()=>{
 assert.equal(taskMode('почему это происходит?','build',true),'plan')
 const defs=[{name:'host_shell'},{name:'terminal'},{name:'folder'}]
 assert.match(productInstructions('build',defs),/Turbo host_shell/)
 assert.doesNotMatch(productInstructions('build',[]),/host_shell|https_get/)
 for(const mode of ['plan','review'])assert.doesNotMatch(productInstructions(mode,defs),/host_shell|submit_patch/)
 assert.equal(productInstructions('build',defs),productInstructions('build',defs.reverse()))
})
test('real Go adapter streams visible text before completion, never sends source for a greeting',async t=>{
 const d=await mkdtemp(join(tmpdir(),'shledy-greet-')),source=join(d,'src'),state=join(d,'state')
 const {mkdir}=await import('node:fs/promises')
 await mkdir(source);await mkdir(state)
 await writeFile(join(source,'code.js'),'SECRET_PROJECT_CONTENT')
 const budget=new LocalBudget(':memory:')
 let output='',calls=0
 const view=screen({env:{SHLEDY_NO_ANIMATION:'1'},workspace:source,output:{columns:120,rows:30,write(s){output+=s}},getMode:()=> 'build',getSelection:()=>({provider:'opencode-go',model:FLASH,effort:'max'})})
 const provider=new GoProvider({budget,auth:async()=> 'mock',http:async(url,o)=>{
   calls++
   const body=JSON.parse(o.body)
   assert.deepEqual(body.tools,[])
   assert.equal(body.messages[0].role,'system')
   assert.match(body.messages[0].content,/Shledy/)
   assert.deepEqual(body.messages.slice(1),[{role:'user',content:'как дела'}])
   let i=0
   return new Response(new ReadableStream({pull(ctrl){
     if(i===2)assert.match(output,/Hello there/)
     const frame=[{reasoning_content:'hidden'},{content:'Hello there'},{content:'!'}][i]
     if(i===3){ctrl.enqueue(Buffer.from('data: [DONE]\n\n'));ctrl.close();return}
     ctrl.enqueue(Buffer.from('data: '+JSON.stringify({model:FLASH,choices:[{index:0,delta:frame,finish_reason:++i===3?'stop':null}],usage:{prompt_tokens:5,completion_tokens:4}})+'\n\n'))
   }},{highWaterMark:0}),{headers:{'content-type':'text/event-stream'}})
 }})
 t.after(async()=>{view.close();provider.dispose();budget.close();await rm(d,{recursive:true,force:true})})
 view.start('как дела')
 const r=await runProduct({sessionId:randomUUID(),source,state,mode:'plan',task:'как дела',providerId:'opencode-go',model:FLASH,effort:'max',maxRequests:9,deadlineMs:Date.now()+15000,provider,budget,onStep:view.step})
 assert.equal(r.complete,true,JSON.stringify(r.stop))
 assert.equal(r.answer,'Hello there!')
 assert.deepEqual(await readdir(r.workspace.root),[])
 assert.equal(r.receipts.length,1)
 assert.equal(calls,1)
 assert.doesNotMatch(output,/hidden|NO_PATCH/)
})
