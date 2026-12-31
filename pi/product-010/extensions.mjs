import {lstat,readFile,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {checkedRoot,contained,decodeBytes} from '../../dist/src/workspace/policy.js';

async function trusted(path,source,limit=65536){
  if(!isAbsolute(path)||contained(source,path))throw Error('EXTERNAL_PATH_REQUIRED');
  const st=await lstat(path);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>limit||contained(source,await realpath(path)))throw Error('INVALID_EXTENSION_FILE');
  await checkedRoot(dirname(path));return path;
}
async function document(path,source){
  return decodeBytes(await readFile(await trusted(path,source))).text;
}

// Opt-in owner tools only. No repository discovery, remote URLs or shell expansion.
function validateServer(server){
  if(!server||typeof server.command!=='string'||!Array.isArray(server.args)||server.args.length>64||
    server.args.some(x=>typeof x!=='string'||x.length>2048)||!Array.isArray(server.allow)||
    !server.allow.length||server.allow.length>12||new Set(server.allow).size!==server.allow.length||
    server.allow.some(x=>typeof x!=='string'||!/^[\w-]{1,48}$/.test(x)))throw Error('INVALID_MCP_CONFIG');
}
export async function connect(server,source,signal){
  validateServer(server);
  const exe=await trusted(server.command,source,200*1024*1024);
  const child=spawn(exe,server.args,{cwd:dirname(exe),windowsHide:true,shell:false,stdio:['pipe','pipe','ignore'],
    env:{SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP}});
  const pending=new Map();let id=0,buf='',closed=false;
  const close=()=>{
    if(closed)return;
    closed=true;signal?.removeEventListener('abort',close);
    child.stdin.destroy();child.kill();
    for(const job of pending.values())job.reject(Error('MCP_STOPPED'));
    pending.clear();
  };
  const send=msg=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
  child.on('error',close);child.on('close',close);child.stdin.on('error',close);
  signal?.addEventListener('abort',close,{once:true});
  if(signal?.aborted)close();
  child.stdout.setEncoding('utf8').on('data',chunk=>{
    buf+=chunk;if(buf.length>1048576)return close();
    for(let i;(i=buf.indexOf('\n'))>=0;){
      const line=buf.slice(0,i);buf=buf.slice(i+1);
      try{
        const msg=JSON.parse(line);
        if(msg.jsonrpc!=='2.0')throw Error();
        if(msg.method){
          if(msg.id!==undefined)send({id:msg.id,...(msg.method==='ping'?{result:{}}:{error:{code:-32601,message:'Not supported'}})});
          continue;
        }
        const job=pending.get(msg.id);
        if(job){pending.delete(msg.id);msg.error?job.reject(Error('MCP_ERROR')):job.resolve(msg.result);}
      }catch{close();return;}
    }
  });
  function rpc(method,params){
    if(closed)throw Error('MCP_STOPPED');
    const key=++id;
    const timer=setTimeout(close,10000);
    return new Promise((resolve,reject)=>{pending.set(key,{resolve,reject});send({id:key,method,params});}).finally(()=>clearTimeout(timer));
  }
  try{
    const init=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'shledy',version:'0.20.0-alpha.1'}});
    if(!['2025-11-25','2025-06-18','2025-03-26','2024-11-05'].includes(init.protocolVersion)||!init.capabilities?.tools)throw Error('MCP_INCOMPATIBLE');
    send({method:'notifications/initialized'});
    const list=await rpc('tools/list',{});
    const tools=list.tools.filter(t=>server.allow.includes(t.name)&&/^[\w-]{1,48}$/.test(t.name)&&t.inputSchema?.type==='object');
    if(tools.length!==server.allow.length||new Set(tools.map(t=>t.name)).size!==tools.length)throw Error('MCP_TOOL_UNAVAILABLE');
    return {close,tools,async call(name,args){
      if(!tools.some(t=>t.name===name))throw Error('MCP_DENIED');
      const r=await rpc('tools/call',{name,arguments:args});
      const text=r.content.filter(x=>x.type==='text').map(x=>x.text).join('\n').slice(0,8000);
      return (r.isError?'Tool failed. ':'Untrusted MCP result. ')+decodeBytes(Buffer.from(text)).text;
    }};
  }catch(e){close();throw e;}
}

export async function extensions({config,skill},source,signal){
  let advisers=['implementation planner','edge case analyst'];
  const extras=[],clients=[],handlers=new Map(),definitions=[];
  const close=()=>{for(const c of clients)c.close();};
  try{
    if(skill)extras.push((await document(resolve(skill),source)).slice(0,8000));
    if(config){
      const settings=JSON.parse(await document(resolve(config),source));
      if(!settings||typeof settings!=='object'||Array.isArray(settings)||Object.keys(settings).some(k=>!['guidance','skills','mcpServers','plugins','advisers'].includes(k)))throw Error('INVALID_EXTENSIONS');
      if(settings.advisers!==undefined){
        const roles=settings.advisers;
        if(!Array.isArray(roles)||roles.length!==2||new Set(roles).size!==2||roles.some(x=>!['implementation planner','edge case analyst','compatibility reviewer','performance reviewer','test designer'].includes(x)))throw Error('INVALID_ADVISERS');
        advisers=roles;
      }
      const plugins=settings.plugins??[];
      if(!Array.isArray(plugins)||plugins.length>8)throw Error('INVALID_PLUGIN');
      const serversByName=new Map(Object.entries(settings.mcpServers??{}));
      const skillFiles=new Map(Object.entries(settings.skills??{}));
      const names=new Set();
      for(const path of plugins){
        const plugin=JSON.parse(await document(path,source));
        if(plugin?.version!==1||typeof plugin.name!=='string'||!/^[\w-]{1,16}$/.test(plugin.name)||names.has(plugin.name)||
          Object.keys(plugin).some(k=>!['name','version','skills','guidance'].includes(k)))throw Error('INVALID_PLUGIN');
        names.add(plugin.name);
        if(plugin.guidance)extras.push([plugin.name,String(plugin.guidance).slice(0,1600)]);
        for(const [k,file] of Object.entries(plugin.skills??{})){
          const key=plugin.name+'.'+k;
          if(skillFiles.has(key))throw Error('SKILL_COLLISION');
          skillFiles.set(key,file);
        }
      }
      if(skillFiles.size>16)throw Error('SKILL_LIMIT');
      if(settings.guidance)extras.push(String(settings.guidance).slice(0,4000));
      for(const [key,path] of skillFiles){
        const text=await document(path,source);
        extras.push([key,text.slice(0,4000)]);
      }
      const servers=[...serversByName];
      if(servers.length>6)throw Error('MCP_SERVER_LIMIT');
      for(const [name,s] of servers){
        if(!/^[\w-]{1,24}$/.test(name))throw Error('MCP_NAME');
        validateServer(s);
        await trusted(s.command,source,200*1024*1024);
      }
      for(const [name,s] of servers){
        const c=await connect(s,source,signal);clients.push(c);
        for(const tool of c.tools){
          const id='mcp_'+name+'_'+tool.name;
          if(handlers.has(id))throw Error('MCP_COLLISION');
          definitions.push({name:id,description:String(tool.description??tool.name).slice(0,600),parameters:tool.inputSchema});
          handlers.set(id,args=>c.call(tool.name,args));
        }
      }
    }
    return {extras,close,definitions,handlers,advisers};
  }catch(e){close();throw e;}
}
