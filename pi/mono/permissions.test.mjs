import assert from 'node:assert/strict'
import test from 'node:test'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtemp,writeFile,readFile,mkdir,rm,rename} from 'node:fs/promises'
import {permissionTurn,publishGroups} from '../product-010/permissions.mjs'
import {publicUrl,publicIPv4} from '../product-010/public-get.mjs'
import {accessFor} from '../../product/090/src/access.mjs'
import {authorize,switchMode} from '../../product/090/src/grants.mjs'
import {taskMode} from '../../product/090/src/mono.mjs'
import {parseArgv} from '../../product/090/src/shell.mjs'
import {createKeyDecoder} from '../../product/090/src/line-editor.mjs'

async function fixture(t,options={}){
 const base=await mkdtemp(join(tmpdir(),'sh-perm-'))
 t.after(()=>rm(base,{recursive:true,force:true,maxRetries:3}))
 const roots=['primary','a','b'].map(n=>join(base,n))
 for(const root of roots){
   await mkdir(root)
   await writeFile(join(root,'file.js'),'let value=1')
   await writeFile(join(root,'.env'),'test')
   await writeFile(join(root,'.gitignore'),'ignore.js')
   await writeFile(join(root,'ignore.js'),'ignored')
 }
 const sh={workspace:roots[0],permission:'turbo'}
 const access=await accessFor(sh)
 for(const root of roots.slice(1))await access.command('link '+root)
 const turn=permissionTurn({access,authorize:async()=>true,...options})
 const handlers=new Map(),project={tool:{parameters:{properties:{}}},materialize:async()=>new Map([['run.js',Buffer.from('console.log("pass")')]])}
 turn.install({handlers,tools:[],mode:options.mode??'build',project})
 const call=(a,name='folder')=>handlers.get(name)(a,'',new AbortController().signal)
 return {sh,access,call,roots,turn,handlers}
}
const edit=folder=>({folder,changes:[{path:'file.js',action:'replace',oldText:'value=1',newText:'value=2'}]})
test('repeated flags and split Shift+Tab',()=>{
 assert.deepEqual(parseArgv(['--add-dir','a','--add-dir=b']).opts.addDirs,['a','b'])
 const d=createKeyDecoder(true)
 d.feed('\x1b[')
 assert.equal(d.feed('Z')[0].type,'shift-tab')
})
test('never read unlinked, ignored or secret paths, never blind edit',async t=>{
 const {call}=await fixture(t)
 for(const path of ['.env','ignore.js','../file.js','C:\\Windows\\win.ini','private/key.js'])await assert.rejects(call({folder:1,path}))
 await assert.rejects(call({folder:3,path:'file.js'}))
 await assert.rejects(call(edit(1)))
})
test('read-only scope and denied folder',async t=>{
 const {call}=await fixture(t,{mode:'plan',authorize:async(k,v)=>!v.includes(join('a')+' · ')})
 await assert.rejects(call({folder:1,path:'file.js'}))
 await call({folder:2,path:'file.js'})
 await assert.rejects(call(edit(2)))
})
test('preflight conflicts, primary failure compensation, revocation and swapped directory',async t=>{
 const {roots,call,sh,turn,access}=await fixture(t)
 for(const folder of [1,2]){
   await call({folder,path:'file.js'})
   await call(edit(folder))
 }
 const groups=turn.groups()
 const a=join(roots[1],'file.js'),b=join(roots[2],'file.js')
 const publish=()=>publishGroups(access,groups,async()=>{throw Error('PRIMARY')})
 await assert.rejects(publish(),/PRIMARY/)
 assert.equal(await readFile(a,'utf8'),'let value=1')
 await writeFile(b,'concurrent')
 await assert.rejects(publish(),/SOURCE_DRIFTED/)
 assert.equal(await readFile(a,'utf8'),'let value=1')
 assert.equal(await readFile(b,'utf8'),'concurrent')
 await rename(roots[1],roots[1]+'-old')
 await mkdir(roots[1])
 await assert.rejects(call({folder:1,path:'file.js'}))
 switchMode(sh,'auto')
 await assert.rejects(call({folder:2,path:'file.js'}))
})
test('HTTPS only, no local URLs, no credentials, block nonpublic DNS answers',()=>{
 for(const url of ['http://example.com','https://localhost','https://a.local','https://127.1','https://[::1]','https://user:pass@example.com','https://example.com:444','https://example.com/?token=abc'])assert.throws(()=>publicUrl(url))
 assert.equal(publicUrl('https://example.com/docs').pathname,'/docs')
 for(const a of ['0.0.0.0','127.0.0.1','::1','169.254.169.254','168.63.129.16','172.16.2.3','192.168.1.2','100.64.4.3','10.0.0.1','224.0.0.1'])assert.equal(publicIPv4(a),false)
 assert.ok(publicIPv4('8.8.8.8'))
})
test('network and terminal blocked before dispatch, offline omits network entirely',async t=>{
 const {call}=await fixture(t,{authorize:async()=>false})
 await assert.rejects(call({url:'https://example.com'},'https_get'),/ACCESS_DENIED/)
 await assert.rejects(call({action:'node',argv:['run.js']},'terminal'),/ACCESS_DENIED/)
 await assert.rejects(call({action:'bash'},'terminal'))
 const {handlers}=await fixture(t,{terminal:'off',offline:true})
 assert.ok(!handlers.has('terminal')&&!handlers.has('https_get'))
})
test('explicit restrictions override Turbo, only Auto confirms deletion',async t=>{
 const {sh}=await fixture(t)
 sh.writeOut=()=>{}
 assert.equal(await authorize(sh,'delete','file'),true)
 const answers=['','1','2','1']
 sh.reader={readLine:async()=>({type:'line',line:answers.shift()})}
 sh.restrictions={network:'ask'}
 assert.equal(await authorize(sh,'network','url'),false)
 assert.equal(await authorize(sh,'network','url'),true)
 switchMode(sh,'auto')
 assert.equal(await authorize(sh,'delete','file'),false)
 assert.equal(await authorize(sh,'delete','file'),true)
 sh.restrictions.network='off'
 assert.equal(await authorize(sh,'network','url'),false)
})
test('real terminal runs in LPAC and refuses shell arguments',{skip:process.platform!=='win32'},async t=>{
 const {call}=await fixture(t)
 await assert.rejects(call({action:'node',argv:['-e','evil']},'terminal'))
 const r=JSON.parse(await call({action:'node',argv:['run.js']},'terminal'))
 assert.equal(r.attested&&r.reaped,true)
 assert.equal(r.status,'passed')
 assert.match(r.output,/pass/)
})

test('host shell is absent in Auto, offline and read-only turns',async t=>{
 for(const opts of [{},{fullAccess:true,offline:true},{fullAccess:true,mode:'plan'}])assert.equal((await fixture(t,opts)).handlers.has('host_shell'),false)
 assert.ok((await fixture(t,{fullAccess:true})).handlers.has('host_shell'))
 assert.equal(taskMode('Проверь сервер','build',true),'build')
 assert.equal(taskMode('Проверь сервер без изменений','build',true),'review')
 assert.equal(taskMode('run','plan',true),'plan')
})
