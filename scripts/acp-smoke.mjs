import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {EventEmitter} from 'node:events'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {mkdtempSync,rmSync} from 'node:fs'
const root=resolve(process.argv[2]||'.')
const {google}=await import(pathToFileURL(join(root,'product/terminal/src/antigravity.mjs')))
const cwd=mkdtempSync(join(tmpdir(),'acp-smoke-'))
const calls=[],answers=[],out=[]
let signed=false,handler
function start(){
 const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null,kill(){this.exitCode=1}})
 const write=data=>child.stdout.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n')
 const configOptions=[['model','neon','carbon'],['thought_level','medium','high'],['mode','default']].map(([id,...items])=>({id,currentValue:items[0],options:items.map(value=>({name:value,value}))}))
 const sessionId='fixture'
 let turn
 child.stdin.on('data',chunk=>{
  const {id,method,params,result}=JSON.parse(chunk)
  if(!method){answers.push(result);write({id:turn,result:{stopReason:'end_turn'}});return}
  calls.push(method)
  const reply=result=>write({id,result})
  switch(method){
   case 'initialize':return reply({protocolVersion:1,authMethods:[{id:'oauth-personal'}]})
   case 'authenticate':assert.deepEqual(params,{methodId:'oauth-personal'});signed=true;return reply({})
   case 'session/new':return signed?reply({sessionId,configOptions}):write({id,error:{code:-32000}})
   case 'session/set_config_option':
    configOptions.find(o=>o.id===params.configId).currentValue=params.value
    return reply({configOptions})
   case 'session/prompt':{
    turn=id
    if(params.prompt[0].text==='cancel')return setImmediate(handler)
    const update=(sessionId,sessionUpdate,text)=>write({method:'session/update',params:{sessionId,update:{sessionUpdate,content:{type:'text',text}}}})
    update('foreign','agent_message_chunk','wrong')
    update(sessionId,'agent_thought_chunk','hidden')
    update(sessionId,'agent_message_chunk','hello')
    update(sessionId,'agent_message_chunk',' world')
    return write({id:777,method:'session/request_permission',params:{sessionId,toolCall:{kind:'edit',title:'Edit cart.js'},options:[{kind:'allow_once',optionId:'once'}]}})
   }
   case 'session/cancel':return write({id:turn,result:{stopReason:'cancelled'}})
   default:throw Error(method)
  }
 })
 return child
}
const inputs=['carbon','high','no','yes']
const sh={workspace:cwd,getMode:()=>'build',writeOut:s=>out.push(s),notice(){},reader:{prompt:async()=>inputs.shift(),setInterruptHandler:f=>{handler=f}}}
try{
 await google(sh,'connect',null,start)
 assert.deepEqual(calls.slice(0,4),['initialize','session/new','authenticate','session/new'])
 assert.equal(sh.forced.model,'carbon')
 await google(sh,'effort')
 assert.equal(sh.forced.effort,'high')
 await google(sh,'prompt','first')
 await google(sh,'prompt','again')
 assert.equal(answers[0].outcome.outcome,'cancelled')
 assert.equal(answers[1].outcome.optionId,'once')
 assert.equal(out.filter(s=>s==='hello world').length,2)
 assert.ok(!out.join('').match(/hidden|wrong/))
 await google(sh,'prompt','cancel')
 assert.equal(calls.at(-1),'session/cancel')
 const n=calls.length
 sh.restrictions={network:'off'}
 await google(sh,'prompt','blocked')
 assert.equal(calls.length,n)
 sh.acp.close()
 console.log('PASS ACP login challenge, session, model, effort, streaming, isolation, permissions, cancel, restrictions')
}finally{rmSync(cwd,{recursive:true,force:true})}