import assert from 'node:assert/strict'
import {strategy,requirements,assess,verificationFor,controller,unifiedTools} from '../pi/integration/core6.mjs'
import {markdown} from '../product/terminal/src/markdown.mjs'
import {projectTools} from '../pi/integration/project.mjs'
import {productInstructions} from '../pi/integration/instructions.mjs'
import {diagnosticTurn} from '../pi/integration/diagnose.mjs'
for(const [prompt,mode,files,expected] of [
 ['дарова','build',0,'instant'],['Fix t.py','build',1,'fast'],['Fix async race condition','build',1,'deep'],
 ['Refactor across modules','build',3,'project'],['Edit db.ts','build',6,'standard'],['Check','review',1,'deep']
])assert.equal(strategy(prompt,mode,files),expected)
const c=controller('Fix demo.js','build',1)
function read(name){
 const items=[{type:'function_call',name:'read',call_id:'one',arguments:name},{type:'function_call_output',call_id:'one',output:'data'}]
 c.observe({output:[items[0]]})
 c.frame(items)
 return items.length
}
for(let i=0;i<9;i++)assert.equal(read('demo'+i),2)
assert.equal(read('demo8'),3)
assert.equal(c.metrics.strategy,'standard')
assert.equal(read('demo8'),3)
assert.equal(read('demo8'),3)
assert.throws(()=>read('demo8'),/NO_PROGRESS/)
assert.equal(read('new'),2)
const spec=requirements('Edit demo.js. Do not change tax.js. Add tests.\nUpdate src/цена.ts')
assert.deepEqual(assess(spec,['demo.js','tax.js'],null).map(x=>x.status),['file-edited','protected-path-changed','review','review'])
assert.equal(assess(spec,[],{action:'check',status:'passed'})[2].status,'review')
assert.equal(assess(spec,[],{action:'test',status:'passed'})[2].status,'review')
assert.equal(assess(spec,['demo.test.js'],{action:'test',status:'passed'})[2].status,'tests-passed')
const entries=new Map([['a.js',Buffer.from('x')],['a.test.js',Buffer.from('')]])
for(const [prompt,level,available,expected] of [['fix','fast',['check','test'],'check'],['bug','deep',['test'],'test'],['fix','standard',[],undefined],['Не запускай тесты','deep',['test'],undefined],['Do not run commands','deep',['check'],undefined]])
 assert.equal(verificationFor(prompt,level,available,entries,['a.js']),expected)
const signal=new AbortController().signal
for(const mode of ['build','plan']){
 const project=projectTools({verified:entries,files:new Map(),writable:[],mode})
 const tools=[structuredClone(project.tool)],handlers=new Map([['project',project.call]])
 unifiedTools(tools,handlers,mode)
 assert.equal(handlers.has('project'),false)
 assert.equal(handlers.has('edit'),mode==='build')
 assert.ok(!productInstructions(mode,tools,c.metrics).includes('turn 3'))
 const diag=diagnosticTurn({definitions:tools},'diagnose',[],()=>4)
 assert.deepEqual(diag.tools.map(t=>t.name),['read','search'])
 const call=(name,args)=>handlers.get(name)(args,null,signal)
 await assert.rejects(()=>call('read',{path:'../outside'}))
 await assert.rejects(()=>call('read',{path:'a.js',changes:[]}))
 await assert.rejects(()=>call('read',{path:'a.js',folder:3}))
 if(mode==='build'){
  const edit={changes:[{action:'replace',path:'a.js',oldText:'x',newText:'y'}]}
  await assert.rejects(()=>call('edit',edit))
  await call('read',{path:'a.js'})
  await call('edit',edit)
  assert.equal(JSON.parse(await call('read',{path:'a.js'})).text,'y')
  assert.equal(entries.get('a.js').toString(),'x')
 }
}
const md=markdown('# Title\n**Bold**\n- **Item** and `code`\n```js\n**raw**\n```\n> quote\n[link](https://example.com)\n\x1b[2J')
assert.deepEqual(md.slice(0,7).map(x=>x.text),['Title','Bold','• Item and code','  js','  **raw**','│ quote','link (https://example.com)'])
assert.ok(!md.at(-1).text.includes('\x1b'))
console.log('PASS strategies, novel evidence, loop stop, clauses, check selection, file isolation, diagnostics and Markdown')
