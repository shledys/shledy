import fs from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {spawn} from 'node:child_process';
import {competitor,clients} from './competitors.mjs';
import {codexTurn} from './codex.mjs';
import {copyTree,hashTree} from '../arena/lib/integrity.mjs';

const write=(path,obj)=>fs.writeFileSync(path,JSON.stringify(obj),{flag:'wx'});
// A controller owns the metered loopback bridge. It must enforce tool policy
// and budgets before forwarding. CLI arguments never come from a saved file.
export function command({name,model,effort,prompt,home,paths,url,key}) {
  if(!clients.includes(name)||!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(url)||
    !/^[\w.-]+$/.test(model)||!/^(low|medium|high|max|xhigh)$/.test(effort)||
    !/^[a-zA-Z0-9_-]{16,128}$/.test(key)||!prompt?.trim()||prompt.startsWith('-'))throw Error('invalid local bridge');
  const env={CI:'1',NO_COLOR:'1',PI_SKIP_VERSION_CHECK:'1',OMP_SKIP_VERSION_CHECK:'1',
    OPENCODE_DISABLE_AUTOUPDATE:'1',OPENCODE_DISABLE_MODELS_FETCH:'1',OPENCODE_DISABLE_DEFAULT_PLUGINS:'1',
    OPENCODE_DISABLE_LSP:'1',LOCAL_TOURNAMENT:key};
  for(const k of ['SystemRoot','WINDIR','SystemDrive','PATHEXT','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE','OS'])
    if(process.env[k])env[k]=process.env[k];
  env.PATH=join(process.env.SystemRoot,'System32');
  for(const k of ['USERPROFILE','HOME','APPDATA','LOCALAPPDATA','TEMP','TMP','XDG_DATA_HOME','XDG_STATE_HOME',
    'XDG_CONFIG_HOME','XDG_CACHE_HOME','PI_CODING_AGENT_DIR','OMP_CODING_AGENT_DIR','CODEX_HOME']){
    env[k]=['USERPROFILE','HOME'].includes(k)?home:join(home,k);
    fs.mkdirSync(env[k],{recursive:true});
  }
  if(name==='omp'){env.OMP_CODING_AGENT_DIR=env.PI_CODING_AGENT_DIR;env.PI_EDIT_VARIANT='replace';}
  const target='tournament/'+model;
  let exe=paths[name],args;
  if(name==='pi'||name==='omp'){
    const pi=name==='pi';
    const info={id:model,name:model,reasoning:true,input:['text'],contextWindow:500000,maxTokens:32000,
      ...(pi&&effort==='max'?{thinkingLevelMap:{max:'max'}}:{}),
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
    write(join(pi?env.PI_CODING_AGENT_DIR:env.OMP_CODING_AGENT_DIR,pi?'models.json':'models.yml'),
      {providers:{tournament:{baseUrl:url,api:'openai-responses',apiKey:key,models:[info]}}});
    args=[exe,'--model',target,'--thinking',effort,'--no-session','--no-extensions','--no-skills','--no-context-files',
      '--tools',pi?'read,grep,find,ls,edit':'read,grep,glob,edit','--mode','json','-p',
      ...(pi?['--no-mcp','--no-prompt-templates','--no-themes']:['--no-prewalk','--no-title','--no-lsp','--no-rules','--no-pty']),prompt];
    exe=pi?process.execPath:paths.bun;
  }else if(name==='freehand'){
    env.FREEHAND_HOME=join(home,'freehand');
    env.PYTHONUTF8='1';
    env.FREEHAND_BASH=paths.bash;
    args=['--json','--provider','openai-responses','--api-base',url,'--api-key-env','LOCAL_TOURNAMENT',
      '--model',model,'--effort',effort,'-p',prompt];
  }else if(name==='opencode'){
    env.OPENCODE_CONFIG=join(home,'opencode.json');
    const provider={npm:'@ai-sdk/openai',name:'Local',options:{baseURL:url,apiKey:key},models:{
      [model]:{name:model,reasoning:true,limit:{context:500000,output:32000},options:{reasoningEffort:effort,store:false},variants:{[effort]:{reasoningEffort:effort}}}}};
    write(env.OPENCODE_CONFIG,{provider:{tournament:provider},model:target,small_model:target,
      permission:{'*':'deny',read:'allow',glob:'allow',grep:'allow',list:'allow',edit:'allow',external_directory:'deny'},share:'disabled'});
    args=['run','--format','json','--model',target+'#'+effort,prompt];
  }else{
    fs.writeFileSync(join(env.CODEX_HOME,'config.toml'),[
      'model_provider="tournament"','model_reasoning_effort="'+effort+'"','[model_providers.tournament]',
      'name="Local"','base_url="'+url+'"','env_key="LOCAL_TOURNAMENT"','wire_api="responses"',
      'supports_websockets=false','request_max_retries=0','stream_max_retries=0'].join('\n'));
    args=['exec','--skip-git-repo-check','--ephemeral','--json','--sandbox','read-only','-m',model,
      '-c','features.shell_tool=false','-c','features.multi_agent=false','-c','features.code_mode=false',prompt];
  }
  if(!isAbsolute(exe)||(['pi','omp'].includes(name)&&!isAbsolute(args[0])))throw Error('absolute installation path required');
  return {exe,args,env};
}
export function execute({exe,args,env},cwd,timeoutMs,abortSignal){
  return new Promise((resolve,reject)=>{
    const child=spawn(exe,args,{cwd,env,windowsHide:true,shell:false,stdio:['ignore','pipe','pipe'],timeout:timeoutMs});
    child.stdout.resume();child.stderr.resume();
    const stop=()=>child.kill();
    abortSignal?.addEventListener('abort',stop,{once:true});
    if(abortSignal?.aborted)stop();
    child.once('close',()=>abortSignal?.removeEventListener('abort',stop));
    const start=performance.now();
    child.once('error',reject);
    child.once('close',(code,signal)=>resolve({code,timeout:signal==='SIGTERM',seconds:(performance.now()-start)/1000}));
  });
}
export function localClient({name,version,paths,openBridge,configure080,timeoutMs=180000,signal}){
  if(typeof openBridge!=='function')throw Error('requires trusted controller');
  return competitor({name,version,async launch(input){
    const {state,source,id,prompt,model,effort,suiteId,fingerprint,permissions,writablePaths}=input;
    const dynamic=name==='codex' && (writablePaths.length>0||model==='deepseek-v4.1-flash');
    const work=join(state,name==='freehand'?'worktree':'work');
    copyTree(source,work);
    const bridge=await openBridge({id,name,model,effort,writablePaths,permissions,source,work});
    try{
      const cmd=command({name,paths,model,effort,prompt,home:join(state,'home'),url:bridge.url,key:bridge.key});
      if(configure080)await configure080(cmd,input);
      const end=dynamic?await codexTurn(cmd,work,input,timeoutMs):await execute(cmd,work,timeoutMs,signal);
      const {calls,normal,answer}=await bridge.finish();
      write(join(state,'calls.json'),calls);
      write(join(state,'end.json'),{...end,posts:calls.length,normal});
      write(join(state,'arena.json'),{name,version,id,model,effort,suiteId,fingerprint,permissions,answer,
        sourceHash:hashTree(source).hash,candidateHash:hashTree(work).hash});
      return state;
    }finally{await bridge.close();}
  }});
}
