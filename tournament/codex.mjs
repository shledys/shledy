import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import fs from 'node:fs';
import {hashTree} from '../arena/lib/integrity.mjs';

// Only files in the original snapshot are addressable. No execution or arbitrary paths.
export function files(work,writablePaths){
  const snapshot=hashTree(work);
  if(!snapshot.ok)throw Error('invalid source');
  const paths=new Map(snapshot.files.map(f=>[f.path,f.abs]));
  const edits=new Map();
  return {
    call({action,path,oldText,newText}){
      if(action==='list')return [...paths.keys()].join('\n');
      if(!paths.has(path))throw Error('unknown file');
      const text=edits.get(path)??fs.readFileSync(paths.get(path),'utf8');
      if(action==='read')return text.slice(0,60000);
      if(action!=='edit'||!writablePaths.includes(path)||typeof oldText!=='string'||!oldText||
        typeof newText!=='string'||!text.includes(oldText)||text.indexOf(oldText)!==text.lastIndexOf(oldText))
        throw Error('edit rejected');
      const next=text.replace(oldText,()=>newText);
      if(Buffer.byteLength(next)>1024*1024)throw Error('oversize');
      edits.set(path,next);
      return 'applied';
    },
    commit(){
      if(hashTree(work).hash!==snapshot.hash)throw Error('workspace changed');
      for(const [name,text] of edits){
        const p=paths.get(name),s=fs.lstatSync(p);
        if(!s.isFile()||s.nlink!==1)throw Error('unsafe file');
        fs.writeFileSync(p,text);
      }
    }
  };
}
export async function codexTurn({exe,env},work,{model,effort,prompt,writablePaths},timeoutMs){
  const ops=files(work,writablePaths),start=performance.now();
  const proc=spawn(exe,['app-server'],{cwd:env.CODEX_HOME,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const closed=once(proc,'close');
  const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  const timer=setTimeout(()=>proc.kill(),timeoutMs);
  const send=v=>proc.stdin.write(JSON.stringify(v)+'\n');
  proc.stdin.on('error',()=>{});
  async function next(){
    const {value,done}=await lines.next();
    if(done)throw Error('Codex stream closed');
    const v=JSON.parse(value);
    if(v.method==='item/tool/call'){
      let success=false,text='denied';
      try{if(v.params.tool==='files'){text=ops.call(v.params.arguments);success=true;}}catch{}
      send({id:v.id,result:{success,contentItems:[{type:'inputText',text}]}});
    }else if(v.id!==undefined&&v.method)send({id:v.id,error:{code:-32601,message:'disabled'}});
    return v;
  }
  async function request(id,method,params){
    send({id,method,params});
    for(;;){
      const v=await next();
      if(v.id===id&&!v.method){
        if(v.error)throw Error('Codex rejected '+method);
        return v.result;
      }
    }
  }
  try{
    await request(1,'initialize',{clientInfo:{name:'shledy',title:'Shledy Arena',version:'0.7.0'},capabilities:{experimentalApi:true}});
    send({method:'initialized'});
    const tool={name:'files',description:'List files, read a path, or edit a unique oldText to newText. No shell.',
      inputSchema:{type:'object',properties:{action:{type:'string',enum:['list','read','edit']},
        path:{type:'string'},oldText:{type:'string'},newText:{type:'string'}},required:['action'],additionalProperties:false}};
    const t=await request(2,'thread/start',{model,modelProvider:'tournament',ephemeral:true,isolatedDynamicTools:true,
      environments:[],dynamicTools:[tool],baseInstructions:'You are Codex. Work on the requested coding task.',
      developerInstructions:'Use files for the supplied project. Tests run externally.'});
    if(!t.isolatedDynamicTools)throw Error('Codex dynamic isolation unavailable');
    await request(3,'turn/start',{threadId:t.thread.id,input:[{type:'text',text:prompt,text_elements:[]}],effort});
    for(;;){
      const v=await next();
      if(v.method==='turn/completed'){
        if(v.params.turn.status!=='completed')throw Error('Codex turn '+v.params.turn.status);
        ops.commit();
        return {code:v.params.turn.status==='completed'?0:1,timeout:false,seconds:(performance.now()-start)/1000};
      }
    }
  }finally{clearTimeout(timer);proc.stdin.end();proc.kill();await closed;}
}
