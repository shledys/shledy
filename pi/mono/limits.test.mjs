import test from 'node:test'
import assert from 'node:assert/strict'
import {meters,subscription} from '../../product/090/src/limits.mjs'
import {execute} from '../../product/090/src/mono.mjs'

test('window meters use reported consumption and local reset, no guesses',()=>{
 const rolling={percent:3,status:'ok',resetsAt:'2026-01-01T08:30:00Z'}
 const rows=meters({rolling,weekly:{...rolling,status:'rate-limited',percent:100},monthly:{percent:null}},Date.parse('2026-01-01T06:00:00Z'))
 assert.match(rows[0],/97% left.*3% used.*2h 30m/)
 assert.match(rows[1],/ 0% left.*100% used.*Limited/)
 assert.match(rows[2],/Unavailable/)
})
test('only fixed Go usage endpoint receives credentials and no model request',async()=>{
 let called=0
 const r=await subscription('opencode-go','dir',{credential:async()=> 'fake',request:async(url,o)=>{
   called++
   assert.equal(url,'https://opencode.ai/inference/go/v1/usage')
   assert.equal(o.headers.Authorization,'Bearer fake')
   assert.equal(o.redirect,'error')
   assert.equal(o.body,undefined)
   return Response.json({usage:{weekly:{status:'ok',percent:66}}})
 }})
 assert.equal(called,1)
 assert.match(r[2],/34% left.*Reset unavailable/)
})
test('no credential lookup when offline or incompatible, no leaked errors',async()=>{
 let n=0
 const opts={credential:async()=>{n++;throw Error('secret')}}
 for(const p of ['chatgpt','ollama'])await subscription(p,'.',opts)
 await subscription('opencode-go','.',{...opts,offline:true})
 assert.equal(n,0)
 assert.doesNotMatch(String(await subscription('opencode-go','.',opts)),/secret/)
 assert.equal(n,1)
})
test('usage works without any sessions and honors network off',async()=>{
 const out=[],sh={getSelection:()=>({provider:'opencode-go'}),writeOut:x=>out.push(x),restrictions:{network:'off'}}
 await execute(sh,'/usage')
 await execute(sh,'/usage chatgpt')
 assert.match(out[0],/Offline/)
 assert.match(out[1],/chatgpt.com\/settings\/usage/)
})
