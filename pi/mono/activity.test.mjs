import {activity} from '../../product/090/src/activity.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
test('live estimates replaced by receipts, no reasoning double-count',()=>{
 let t=0
 const m=activity(()=>t)
 m.update({type:'request',ordinal:1})
 t=1000
 m.update({type:'delta',phase:'thinking',bytes:400})
 assert.match(m.line(),/Thinking/)
 assert.match(m.stats(),/≈100.0 tok\/s/)
 m.update({type:'receipt',ms:2000,usage:{output_tokens:150,output_tokens_details:{reasoning_tokens:110}}})
 assert.equal(m.stats(),'75.0 tok/s  ·  reasoning 110  ·  output 150')
 m.update({type:'operation',name:'host_shell'})
 assert.match(m.line(),/PowerShell/)
 m.update({type:'request',ordinal:2})
 m.update({type:'receipt',ms:1000,usage:{output_tokens:30,output_tokens_details:{reasoning_tokens:10}}})
 assert.equal(m.stats(),'60.0 tok/s  ·  reasoning 120  ·  output 180')
})
