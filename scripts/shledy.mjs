#!/usr/bin/env node
import {fileURLToPath} from 'node:url'
import pkg from '../package.json' with {type:'json'}

// Commands like "shledy providers | Select-Object -First 5" close stdout early.
// Let outstanding work unwind normally. Never abandon a running session.
process.stdout.on('error',error=>{
  if(error.code!=='EPIPE')throw error
})
const args=process.argv.slice(2)
const cmd=args[0]
if(cmd==='update'){console.error('Manual updates only. Install a verified Shledy archive.');process.exit(2)}
if(!args.length&&process.stdin.isTTY&&process.stdout.isTTY&&process.platform==='win32'){
  try{
    const result=await (await import('../pi/integration/channel.mjs')).manage('startup')
    if(result?.version)console.error('Shledy '+result.version+' installed for the next launch.')
  }catch{console.error('Automatic update unavailable. Continuing with the installed version.')}
}
let handled=false
if(['index','profile-check'].includes(cmd)||(['run','resume'].includes(cmd)&&args[1]==='--profile-file')){
  const {configure}=await import('../pi/integration/profile015.mjs')
  try{
    const result=await configure(args)
    if(result){console.log(JSON.stringify(result));handled=true}
  }catch(e){
    console.error('Invalid profile, project or index options. Check file permissions and supported settings.')
    process.exitCode=1
    handled=true
  }
}
process.env.SHLEDY_CORE_ROOT=fileURLToPath(new URL('../',import.meta.url))
const flags=args.slice(0,args.includes('--')?args.indexOf('--'):args.length)
if(flags.some(f=>/^--(?:demo(?:-060)?|offline)(?:=|$)/.test(f))){console.error('Use shledy to start a live session.');process.exitCode=2}
else if(handled){ /* Offline command handled above. */ } else if (['--version','-v'].includes(cmd)) {
  console.log(args.includes('--json') ? JSON.stringify({ok:true,product:pkg.name,version:pkg.version}) : 'Shledy '+pkg.version)
} else if (cmd==='providers'||cmd==='models') {
  const {providers,listing,inspect}=await import('../product/terminal/src/registry.mjs')
  const params=args.slice(1).filter(x=>x!=='--json')
  try {
    const p=providers.find(x=>x.id===params[0])
    if(cmd==='models'&&p?.id==='chatgpt'){
      const {chatCatalog}=await import('../product/terminal/src/connect.mjs')
      const {homedir}=await import('node:os')
      const {join}=await import('node:path')
      try{
        const models=await chatCatalog({authDir:process.env.SHLEDY_090_AUTH_DIR||join(homedir(),'.shledy'),authProfile:'default',notice(){}},false)
        p.models=models.map(m=>m.slug)
        if(!p.models.length||params[1]&&!p.models.includes(params[1]))throw Error()
      }catch{console.error('ChatGPT catalog unavailable. Use /connect to sign in and check model access.');process.exitCode=1}
    }
    const rows=process.exitCode?[]:cmd==='providers'?listing(params[0]):params[1]?[inspect(p.id,params[1])]:p.models
    if(args.includes('--json'))console.log(JSON.stringify(rows))
    else for(const row of rows)console.log(typeof row==='string'?row:row.kind?[row.id,row.kind,row.models,row.name].join('  '):JSON.stringify(row))
  }catch{console.error('Use shledy providers [filter] or shledy models ID [MODEL]');process.exitCode=1}
} else if (cmd==='exec'||cmd==='update') {
  try {
    const run=cmd==='exec'?(await import('../pi/integration/runner.mjs')).terminal:(await import('../pi/integration/update.mjs')).update
    const result=cmd==='update'&&args.length===2&&['--auto-on','--auto-off','--check','--latest','--rollback'].includes(args[1])
      ?await (await import('../pi/integration/channel.mjs')).manage(args[1])
      :await run(args.slice(1))
    console.log(JSON.stringify(result))
    if(result.status==='failed')process.exitCode=1
  } catch(e) {
    console.error(/^[A-Z_]{2,64}$/.test(e.message)?e.message:'Command unavailable or invalid arguments')
    process.exitCode=1
  }
} else if (cmd==='scope') {
  const {preview}=await import('../pi/integration/scope.mjs')
  try { console.log(JSON.stringify(await preview(args.slice(1)),null,2)) }
  catch { console.error('Cannot preview scope. Use shledy scope [--workspace DIR] -- "Task" in a readable project.');process.exitCode=1 }
} else if (cmd==='auth') {
  const {auth}=await import('../pi/integration/auth.mjs')
  try { await auth(args.slice(1)) }
  catch (e) {
    console.error(/^Invalid arguments\.|^Profile already exists\.|^Use a private pipe\.|^Invalid OpenCode Go key$/.test(e.message)?e.message:'Authentication failed. Check the selected profile and credentials.')
    process.exitCode=1
  }
} else if (['core','chat','tui','search'].includes(cmd)) {
  await import('../pi/cli.mjs')
} else if (cmd==='pi') {
  process.argv.splice(2,1)
  await import('../pi/cli.mjs')
} else {
  if(process.stdin.isTTY&&process.stdout.isTTY&&process.env.SHLEDY_PLAIN!=='1')process.env.SHLEDY_MONO='1'
  const {main}=await import('../product/terminal/src/cli.mjs')
  const help=(!cmd&&(!process.stdin.isTTY||!process.stdout.isTTY))||['--help','-h'].includes(cmd)
  if(help&&!args.includes('--json')){
    console.log('Shledy '+pkg.version+'\n\nshledy providers     Provider catalog\nshledy models ID     List models\nshledy scope -- TASK  Preview files offline\nshledy auth --help  Manage provider credentials\nshledy core --help  OpenCode Go isolated patch\nshledy pi --help    Additional CLI tools\n')
  }
  process.exitCode=await main(help&&!cmd?['--help']:args)
}
