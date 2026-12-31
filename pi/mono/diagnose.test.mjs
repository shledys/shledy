import test from 'node:test'
import assert from 'node:assert/strict'
import {investigation,diagnosticTurn,excerpt} from '../product-010/diagnose.mjs'
import {taskMode} from '../../product/090/src/mono.mjs'
import {screen} from '../../product/090/src/screen.mjs'
import {createKeyDecoder} from '../../product/090/src/line-editor.mjs'

test('require both diagnosis and explicit no-edit scope',()=>{
 for(const t of ['Воспроизведи баг без правок','Только диагностика','Reproduce it, do not edit'])assert.ok(investigation(t))
 for(const t of ['Reproduce and fix','Исправь ошибку','без правок'])assert.ok(!investigation(t))
})
test('taskMode keeps Turbo diagnostic turns in build while preserving Auto and review rules',()=>{
 assert.equal(taskMode('Найди и воспроизведи баг без правок','build',true),'build')
 assert.equal(taskMode('Reproduce it, do not edit','build',true),'build')
 assert.equal(taskMode('Воспроизведи баг без правок','build',false),'plan')
 assert.equal(taskMode('Проверь сервер без изменений','build',true),'review')
 assert.equal(taskMode('объясни решение без изменений','build',false),'plan')
})
test('short output exact, long output preserves both ends and internal failures',()=>{
 assert.equal(excerpt('ok',500),'ok')
 const s=excerpt('start'+'x'.repeat(7000)+'\nERROR: broken\n'+'y'.repeat(7000)+'end',4200)
 assert.match(s,/^start.*Partial.*ERROR: broken.*end$/s)
 assert.ok(s.length<4200)
})
test('paginated snapshot, original schema intact, no staged edits, command status retained',async()=>{
 const defs=[{name:'host_shell',description:'shell'},{name:'project',parameters:{properties:{changes:{}}}},{name:'edit'}]
 const lines=Array.from({length:160},(_,i)=>String(i)+'x'.repeat(80))
 let calls=0
 const d=diagnosticTurn({definitions:defs,notes:'conventions',async invoke(c){
   calls++
   return JSON.stringify(c.name==='project'?{offset:10,lines:160,text:lines.join('\n')}:{exitCode:2,output:'x'.repeat(15000)+'done'})
 }},'test',['file.js'],()=>3)
 assert.equal(d.input.at(-1).content,'conventions')
 assert.ok(defs[1].parameters.properties.changes)
 assert.ok(!d.tools[1].parameters.properties.changes)
 await d.invoke({name:'project',arguments:'{"changes":[]}'})
 await d.invoke({name:'edit',arguments:'{}'})
 assert.equal(calls,0)
 const page=JSON.parse(await d.invoke({name:'project',arguments:'{"path":"file.js","offset":10}'}))
 assert.equal(page.text,lines.slice(0,page.nextOffset-10).join('\n'))
 assert.equal(page.endLine,page.nextOffset-1)
 const sh=JSON.parse(await d.invoke({name:'host_shell',arguments:'{"command":"echo hi"}'}))
 assert.equal(sh.exitCode,2)
 assert.ok(sh.truncated&&sh.output.endsWith('done'))
 assert.equal(d.stats.partial,2)
 assert.ok(d.stats.sentBytes<d.stats.rawBytes/2)
})
test('diagnosticTurn formats Map line counts, dedupes identical project calls, and emits pacing nudges',async()=>{
 const defs=[{name:'host_shell',description:'shell'},{name:'project',parameters:{properties:{path:{},offset:{}}}}]
 let calls=0,left=5
 const files=new Map([['game/a.gd',{buf:Buffer.from('l1\nl2\nl3')}],['game/b.gd',{buf:Buffer.from('only1')}]])
 const d=diagnosticTurn({definitions:defs,async invoke(c){
   calls++
   return JSON.stringify(c.name==='project'?{offset:1,lines:3,text:'l1\nl2\nl3'}:{exitCode:0,output:'ok'})
 }},'reproduce bug, no edits',files,()=>left)
 assert.match(d.input[2].content,/game\/a\.gd \(3 lines\)/)
 assert.match(d.input[2].content,/game\/b\.gd \(1 lines\)/)
 const first=await d.invoke({name:'project',arguments:'{"path":"game/a.gd","offset":1}'})
 const dup=await d.invoke({name:'project',arguments:'{"offset":1,"path":"game/a.gd"}'})
 assert.equal(calls,1)
 assert.equal(d.stats.deduped,1)
 assert.match(dup,/Already returned above \(call #1\)/)
 assert.match(first,/l1/)
 // host_shell is never deduped
 await d.invoke({name:'host_shell',arguments:'{"command":"echo 1"}'})
 await d.invoke({name:'host_shell',arguments:'{"command":"echo 1"}'})
 assert.equal(calls,3)
 // advance() appends hints to last function_call_output (never mid-conversation developer/system)
 const items=[{type:'function_call_output',call_id:'c1',output:'ok'}]
 d.advance(items)
 assert.equal(items.length,1)
 assert.equal(items[0].output,'ok')
 left=2
 d.advance(items)
 assert.equal(items.length,1)
 assert.match(items[0].output,/\[Shledy: 2 requests left/)
 left=1
 d.advance(items)
 assert.equal(items.length,1)
 assert.match(items[0].output,/\[Shledy: FINAL REQUEST \(1 left\)/)
 // Get-Content via host_shell does NOT suppress batch-2 probe nudge
 const d2=diagnosticTurn({definitions:defs,async invoke(){return '{}'}},'reproduce bug, no edits',['a.gd'],()=>5)
 await d2.invoke({name:'host_shell',arguments:'{"command":"Get-Content a.gd"}'})
 const items2=[{type:'function_call_output',call_id:'c2',output:'file text'}]
 d2.advance(items2)
 d2.advance(items2)
 assert.equal(items2.length,1)
 assert.match(items2[0].output,/minimal reproduction probe via host_shell/)
 // real probe command suppresses batch-2 probe nudge
 const d3=diagnosticTurn({definitions:defs,async invoke(){return '{}'}},'reproduce bug, no edits',['a.gd'],()=>5)
 await d3.invoke({name:'host_shell',arguments:'{"command":"godot --headless --script probe.gd"}'})
 const items3=[{type:'function_call_output',call_id:'c3',output:'probe ok'}]
 d3.advance(items3)
 d3.advance(items3)
 assert.equal(items3[0].output,'probe ok')
})
test('screen collapses repeated tool operations and shows single request-limit pause',async()=>{
 let out=''
 const sh={env:{SHLEDY_NO_ANIMATION:'1'},workspace:'demo',maxRequests:12,permission:'turbo',
   output:{columns:120,rows:30,write(s){out+=s}},getMode:()=>'build',
   getSelection:()=>({provider:'opencode-go',model:'deepseek-v4.1-flash',effort:'max'})}
 const view=screen(sh)
 view.start('find bug')
 view.step({type:'request',ordinal:1})
 view.step({type:'operation',name:'project'})
 view.step({type:'operation',name:'project'})
 view.step({type:'operation',name:'host_shell'})
 view.step({type:'operation',name:'host_shell'})
 assert.match(out,/Project files ×2 · PowerShell ×2 · live shell, no undo/)
 out=''
 const explained=await view.result({data:{sessionId:'s1',answer:'',complete:false,status:'incomplete',lastStop:'INCOMPLETE',scope:{requestLimitReached:true},usage:{physicalPosts:12}}})
 view.frame({promptText:'❯ ',shown:''})
 assert.equal(explained,true)
 assert.match(out,/Paused at the local request limit/)
 assert.doesNotMatch(out,/Status\s+incomplete/)
 view.close()
})
test('createKeyDecoder decodes split multibyte UTF-8 Cyrillic cleanly',()=>{
 const dec=createKeyDecoder(true)
 const buf=Buffer.from('баг','utf8')
 const a1=dec.feed(buf.subarray(0,1))
 const a2=dec.feed(buf.subarray(1,3))
 const a3=dec.feed(buf.subarray(3))
 const chars=[...a1,...a2,...a3].filter(a=>a.type==='char').map(a=>a.ch).join('')
 assert.equal(chars,'баг')
})
