import {createHash} from 'node:crypto'
import {smallTalk} from './conversation.mjs'
import {autoAction} from './team026.mjs'

const risk=/migrat|concurr|deadlock|security|race condition|reproduc|diagnos|regress|миграц|воспроиз|диагност|безопас|гонк|регрес|параллел/iu
const tests=/\b(?:test|tests|testing|pytest|spec)\b|тест/iu
const testFile=/(?:^|\/)(?:tests?\/|test_|[^/]*[._-](?:test|spec)[._-])/i
const skipRun=/\b(?:no|without|skip|avoid|never|do not|don.t)\b[^.\n]{0,45}\b(?:run|execute|tests?|commands?|checks?)\b|(?:не |без |пропуст)[^.\n]{0,45}(?:запуск|выполн|тест|проверк|команд)/iu
export function strategy(text,mode,files=0){
 if(smallTalk(text))return 'instant'
 if(/multi[- ]file|across modules|entire project|весь проект|нескольк\p{L}* файл|во всех файл|многофайл/iu.test(text)||text.length>2500||files>20)return 'project'
 if(risk.test(text)||mode==='review')return 'deep'
 if(text.length<150&&files<=2&&!tests.test(text))return 'fast'
 return 'standard'
}
export function requirements(text){
 return text.split(/\n+|;\s*|(?<=[.!?])\s+|\s+(?:and|и)\s+(?=add|fix|update|test|verify|create|исправ|добав|проверь|создай)/iu)
 .map(s=>s.replace(/^\s*(?:[-*•]|\d+[.)])\s+/,'').trim()).filter(Boolean).map((s,index)=>({
  index:index+1,paths:[...new Set(s.match(/[\p{L}\d_./-]+\.(?:[cm]?[jt]sx?|py|rs|go|gd|md|json|css|html)\b/giu)??[])],
  needsTestChange:/(?:add|create|write|добав|напиш|созда)[^.;\n]{0,45}(?:tests?|тест)/iu.test(s),
  tests:tests.test(s)&&!skipRun.test(s),preserve:/do not (?:change|edit)|leave .*alone|не (?:меня|трога|изменя|редактир)/iu.test(s),
  write:/fix|change|edit|write|create|update|исправ|созда|поменя|измени|обнови/iu.test(s)
 }))
}
// Record evidence per clause without treating mentions or file changes as proof of correctness.
export function assess(clauses,changes,check){
 return clauses.map(({index,paths,tests,preserve,write,needsTestChange})=>{
  const touched=paths.filter(p=>changes.some(c=>c===p||c.endsWith('/'+p)))
  let status='unconfirmed'
  if(preserve)status=touched.length?'protected-path-changed':paths.length?'no-matching-change':'unconfirmed'
  else if(write&&paths.length&&touched.length<paths.length)status='review'
  else if(needsTestChange&&!changes.some(p=>testFile.test(p)))status='review'
  else if(tests)status=check?.action==='test'&&check.status==='passed'?'tests-passed':changes.some(p=>testFile.test(p))?'test-edited':'review'
  else if(touched.length)status='file-edited'
  return {index,status}
 })
}
export function verificationFor(text,level,allowed,entries,changed){
 if(skipRun.test(text)||!changed.length)return
 const action=autoAction(allowed,entries,changed)
 if(action==='test'&&level==='fast'&&!tests.test(text)&&!changed.some(p=>testFile.test(p))&&allowed.includes('check'))return 'check'
 return action
}
export function controller(text,mode,size){
 const clauses=requirements(text)
 const metrics={strategy:strategy(text,mode,size),repeated:0,turns:0,pressure:0,firstEdit:null,requirements:clauses.length}
 const seen=new Set()
 let stalled=0,changed=false
 return {metrics,clauses,
  observe(reply){
   metrics.turns++
   if(reply.output?.some(a=>a.type==='function_call'&&['edit','write'].includes(a.name)))metrics.firstEdit??=metrics.turns
  },
  frame(input){
   const calls=new Map(input.filter(x=>x.type==='function_call').map(x=>[x.call_id,x]))
   let fresh=false,reads=0
   for(let i=input.length-1;i>=0&&input[i].type==='function_call_output';i--){
    const e=input[i],c=calls.get(e.call_id)
    if(!c)continue
    if(['edit','write','host_shell','execute'].includes(c.name)&&!/^Rejected/.test(e.output)){
     seen.clear();stalled=0;changed=true;return
    }
    if(!['read','search','edit','write'].includes(c.name))continue
    reads++
    const hash=createHash('sha256').update(c.name+'\0'+c.arguments+'\0'+e.output).digest('hex')
    if(!seen.has(hash)){seen.add(hash);fresh=true}
   }
   if(!reads||fresh){stalled=0;return}
   metrics.repeated++;stalled++
   if(metrics.strategy==='fast')metrics.strategy='standard'
   else if(metrics.strategy==='standard')metrics.strategy='deep'
   if(stalled>=({standard:3,deep:4,project:5}[metrics.strategy]??3))throw Error('NO_PROGRESS')
   metrics.pressure++
   input.push({type:'message',role:'developer',content:metrics.strategy==='deep'&&!changed?'No fresh evidence. Check a missing caller, boundary condition or counterexample. If blocked, describe the missing information.':changed?'Repeated result after edits. Verify outstanding requirements or report remaining uncertainty.':'Identical evidence. Change the query or range, act on verified evidence, or state the blocker.'})
  }
 }
}
export function unifiedTools(tools,handlers,mode){
 const project=handlers.get('project')
 if(!project)return false
 const linked=handlers.get('folder'),folderDef=tools.find(t=>t.name==='folder')
 const folder=folderDef?.parameters.properties.folder
 const change=tools.find(t=>t.name==='project').parameters.properties.changes
 const shared=folder?{folder}:{}
 const path={type:'string'}
 function register(name,description,properties,required,route){
  if(handlers.has(name))throw Error('Duplicate tool')
  const schema={type:'object',properties:{...properties,...shared},required,additionalProperties:false}
  tools.push({name,description:description+(folder?' '+folderDef.description.split('. Use folder')[0]+'. Optional folder number.':''),parameters:schema})
  handlers.set(name,async(args,work,signal)=>{
    signal.throwIfAborted()
    if(!args||Object.keys(args).some(k=>!Object.hasOwn(schema.properties,k))||required.some(k=>!Object.hasOwn(args,k)))throw Error('Invalid arguments')
    if(args.folder!==undefined&&!folder?.enum.includes(args.folder))throw Error('Unknown folder')
    const mapped=route(args)
    const out=args.folder===undefined?await project(mapped,work):await linked({folder:args.folder,...mapped},work,signal)
    return mapped.changes?'Staged. Read the latest revision before further changes.':out
  })
 }
 register('read','Read a file by relative path, starting at a 1-based line.',{path,offset:{type:'integer',minimum:1}},['path'],a=>({path:a.path,offset:a.offset}))
 register('search','Literal text or path search across the snapshot.',{query:{type:'string',minLength:2,maxLength:159}},['query'],a=>({query:a.query}))
 if(mode==='build'&&change){
  register('edit','Stage a batch of changes. Read existing files first. Use unique exact oldText for replace. One operation per path.',{changes:change},['changes'],a=>({changes:a.changes}))
  register('write','Create a new file. Never overwrites.',{path,text:{type:'string'}},['path','text'],a=>({changes:[{action:'create',path:a.path,text:a.text}]}))
 }
 for(const n of ['project','folder']){
  handlers.delete(n)
  const i=tools.findIndex(t=>t.name===n)
  if(i>=0)tools.splice(i,1)
 }
 return true
}
