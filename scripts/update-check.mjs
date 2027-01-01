import {decode,run,newer} from '../pi/integration/channel.mjs'
import {mkdtempSync,readFileSync,writeFileSync,mkdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
const old='0.1.0-alpha.6-11b327cb6d99'
assert(newer('0.1.0-alpha.10','0.1.0-alpha.9'))
assert(!newer('0.1.0-alpha.7','0.1.0-alpha.10'))
const base=mkdtempSync(join(tmpdir(),'shledy-update-'))
const cmd=join(base,'bin/shledy.cmd')
const launch='@echo off\r\n"%~dp0..\\'+old+'\\node.exe" "%~dp0..\\'+old+'\\scripts\\shledy.mjs" %*'
try{
 mkdirSync(join(base,'bin'))
 writeFileSync(cmd,launch)
 const offline=async()=>{throw Error('offline')}
 const call=(a,f=offline)=>run(base,old,a,f)
 await assert.rejects(call('startup'),/offline/)
 await call('--auto-off')
 assert.equal((await call('startup')).status,'disabled')
 await call('--auto-on')
 const manifest=readFileSync('release/alpha.json','utf8')
 const data=decode(manifest)
 assert.throws(()=>decode(manifest.replace(data.version,'9.9.9-alpha.7')),/INVALID_SIGNATURE/)
 assert((await call('--check',async()=>manifest)).available)
 await assert.rejects(call('startup',async name=>name==='alpha.json'?manifest:Buffer.from('bad')),/CHECKSUM_MISMATCH/)
 const check=call('--check',async()=>manifest)
 await assert.rejects(call('startup'),/UPDATE_BUSY/)
 await check
 assert.equal(readFileSync(cmd,'utf8'),launch)
 console.log('PASS version order, offline, opt-out, signature, hash, check only, lock, unchanged launcher')
 if(process.argv.includes('--full')){
  const out=await call('startup',async name=>readFileSync(join('release',name)))
  assert.equal(out.status,'installed')
  const id=data.version+'-'+data.zip.slice(0,12)
  assert.equal(readFileSync(cmd,'utf8'),launch.replaceAll(old,id))
  assert(!(await run(base,id,'--check',async()=>manifest)).available)
  console.log('PASS verified upgrade and no duplicate')
 }
}finally{rmSync(base,{recursive:true,force:true,maxRetries:5})}