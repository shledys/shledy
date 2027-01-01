import piPackage from '../pi/package.json' with {type:'json'};
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID,randomBytes} from 'node:crypto';
import {files} from './codex.mjs';
import {LocalBudget} from '../dist/src/budget/index.js';
import {GoProvider,GO,FLASH,selectProvider} from '../pi/opencode-go.mjs';
import {hashTree} from '../arena/lib/integrity.mjs';
import {localClient} from './launch.mjs';

const check=(ok,code)=>{if(!ok)throw Error(code);};
const usage=u=>u?{input:u.input_tokens,cached:u.input_tokens_details?.cached_tokens,
  output:u.output_tokens,reasoning:u.output_tokens_details?.reasoning_tokens}:null;

export function projectRequest(data,{model,effort,name},scope){
  check(data.model===model&&data.reasoning?.effort===effort&&data.stream===true,'profile');
  check(!data.previous_response_id&&!data.conversation&&Array.isArray(data.input),'history');
  const input=[],tools=[],seen=new Set();
  const message=(role,content)=>{
    check(['user','developer','system','assistant'].includes(role),'role');
    if(typeof content!=='string'){
      check(Array.isArray(content)&&content.every(x=>['input_text','output_text'].includes(x.type)&&typeof x.text==='string'),'content');
    }
    input.push({type:'message',role,content});
  };
  if(data.instructions)message('system',data.instructions);
  const allowed=name==='codex'?['files']:['read','edit','read_file','edit_file','readfile','editfile','grep','glob','find','list','ls'];
  for(const t of data.tools??[]){
    if(t.type!=='function'||!allowed.includes(t.name?.toLowerCase()))continue;
    check(!seen.has(t.name)&&t.parameters?.type==='object','schema');
    seen.add(t.name);tools.push({name:t.name,description:t.description??'',parameters:t.parameters});
  }
  for(const item of data.input){
    if(item.type==='reasoning')continue;
    if(item.type==='message'||(!item.type&&item.role))message(item.role,item.content);
    else if(item.type==='function_call'){
      check(seen.has(item.name)&&typeof item.arguments==='string','prior tool');
      input.push(item);
    }else if(item.type==='function_call_output'){
      const output=typeof item.output==='string'?item.output:JSON.stringify(item.output);
      check(typeof output==='string','output');input.push({...item,output});
    }else throw Error('unsupported input');
  }
  return {model,effort,scope:{sessionId:scope,turnId:randomUUID()},stage15RoutingId:scope,
    protocolEventId:randomUUID(),tools,input};
}

// Accept only an exact relative spelling from the sealed tree after conversion.
export function localPath(item,work,paths,client){
 const a=JSON.parse(item.arguments);
 const prefix=work.replaceAll('\\','/')+'/';
 for(const key of ['path','filePath','file_path','file']){
   if(typeof a[key]!=='string')continue;
   const value=a[key].replaceAll('\\','/');
   const rel=value.startsWith(prefix)?value.slice(prefix.length):value.replace(/^\.\//,'');
   if(paths.has(rel))a[key]=rel;
   else if(['grep','find','ls','glob','list'].includes(item.name)){
     const dir=rel.replace(/\/$/,'');
     if(value===prefix||value===prefix.slice(0,-1)||value==='./')a[key]='.';
     else if(dir&&[...paths].some(p=>p.startsWith(dir+'/')))a[key]=dir;
   }
   else if(client==='omp'&&item.name==='read'&&key==='path'){
     const m=/^([^:]+):((?:[1-9]\d{0,5}(?:[-+]\d{0,6})?|-[1-9]\d{0,5})(?:,(?:[1-9]\d{0,5}(?:[-+]\d{0,6})?|-[1-9]\d{0,5})){0,11})(?::raw)?$/.exec(rel);
     if(m&&paths.has(m[1])){
       a.path=rel;
       const proof={...item,arguments:JSON.stringify({...a,path:m[1]})};
       item.arguments=JSON.stringify(a);
       return proof;
     }
   }
 }
 item.arguments=JSON.stringify(a);
}
export function guardCall(item,tools,paths,writable){
  check(tools.some(t=>t.name===item.name),'unoffered');
  const a=JSON.parse(item.arguments);
  check(a&&typeof a==='object'&&!Array.isArray(a),'arguments');
  const kind=item.name.toLowerCase()==='files'?a.action:item.name.toLowerCase();
  const edit=['edit','edit_file','editfile'].includes(kind);
  const read=['read','read_file','readfile'].includes(kind);
  const search=['grep','glob','find','ls','list'].includes(kind);
  check(read||edit||search,'tool');
  const keys=['path','filePath','file_path','file'].filter(k=>Object.hasOwn(a,k));
  check(keys.length<=1,'ambiguous path');
  const path=a[keys[0]];
  if(edit||read)check(paths.has(path)&&(!edit||writable.includes(path)),'scope');
  if(search){
    check(path===undefined||path==='.'||paths.has(path)||(typeof path==='string'&&path.length>0&&[...paths].some(p=>p.startsWith(path+'/'))),'search scope');
    // grep treats pattern as text/regex, never a filesystem selector.
    if(kind==='grep'&&a.pattern!==undefined)check(typeof a.pattern==='string'&&a.pattern.length<=2048&&!a.pattern.includes('\0'),'grep pattern');
    for(const field of (kind==='grep'?['glob','include']:['pattern','glob','include']))if(a[field]!==undefined)
      check(typeof a[field]==='string'&&!/[:\\]|^\s*\/|\.\./.test(a[field]),'search path');
  }
  const fields=edit?['oldText','newText','oldString','newString','old_string','new_string','replaceAll','replace_all','edits']:
    read?['offset','limit','startLine','endLine']:['pattern','query','glob','include','limit','context','ignoreCase','literal','caseSensitive','hidden','case','skip','gitignore'];
  check(Object.keys(a).every(k=>keys.includes(k)||fields.includes(k)||k==='action'),'extra fields');
  if(a.edits!==undefined)check(Array.isArray(a.edits)&&a.edits.every(e=>Object.keys(e).every(k=>
    ['oldText','newText','oldString','newString','old_string','new_string'].includes(k))),'nested edit');
}

function emit(res,result,model=FLASH){
  const id='resp_'+randomUUID(),base={id,object:'response',model,created_at:Math.floor(Date.now()/1000)};
  let seq=0;
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});
  function send(type,o){res.write('event: '+type+'\ndata: '+JSON.stringify({type,sequence_number:seq++,...o})+'\n\n');}
  send('response.created',{response:{...base,status:'in_progress',output:[]}});
  const output=result.output.map((item,output_index)=>{
    const msg=item.type==='message',item_id=(msg?'msg_':'fc_')+randomUUID();
    const done={...item,id:item_id,status:'completed'};
    const pos={item_id,output_index};
    send('response.output_item.added',{output_index,item:{...done,status:'in_progress',...(msg?{content:[]}:{arguments:''})}});
    if(msg){
      const part={...item.content[0],annotations:[]};
      done.content=[part];
      send('response.content_part.added',{...pos,content_index:0,part:{...part,text:''}});
      send('response.output_text.delta',{...pos,content_index:0,delta:part.text});
      send('response.output_text.done',{...pos,content_index:0,text:part.text});
      send('response.content_part.done',{...pos,content_index:0,part});
    }else{
      send('response.function_call_arguments.delta',{...pos,delta:item.arguments});
      send('response.function_call_arguments.done',{...pos,arguments:item.arguments,name:item.name});
    }
    send('response.output_item.done',{output_index,item:done});
    return done;
  });
  const u=result.usage;
  send('response.completed',{response:{...base,status:'completed',output,
    ...(u?{usage:{...u,total_tokens:u.input_tokens+u.output_tokens}}:{})}});
  res.end();
}

export function createGateway({maxRequests=9,timeoutMs=180000,http,auth,onAttempt=()=>{},diagnose=()=>{},product}={},shledy){
  check(Boolean(http)===Boolean(auth),'inject mock credentials and transport together');
  check(Number.isInteger(maxRequests)&&maxRequests>=1&&maxRequests<=64&&Number.isInteger(timeoutMs)&&timeoutMs>0&&timeoutMs<=(product?1800000:900000),'limits');
  function make(nativeClientTools,identity){
    const budget=new LocalBudget(':memory:');
    const p=new GoProvider({budget,http,auth,nativeClientTools});
    const stream=p.stream.bind(p);
    p.stream=async(req,signal)=>{
      const result=await stream(req,signal);
      onAttempt({...identity,status:result.status,code:result.code,usage:usage(result.usage)});
      return result;
    };
    const dispose=p.dispose.bind(p);
    p.dispose=()=>{dispose();budget.close();};
    return p;
  }
  async function openBridge(input){
    const {source,model,effort,writablePaths}=input;
    // FreeHand exposes only Bash. In this explicitly labelled mode the bridge
    // handles bounded file operations itself and never emits a shell call.
    const virtual=input.name==='freehand'&&input.permissions==='brokered-files';
    const ops=virtual?files(input.work,writablePaths):null;
    if(product)check(input.name==='pi'&&input.permissions==='brokered-files'&&model===product.model&&effort===product.effort,'product profile');
    else check(model===FLASH&&effort==='max','profile');
    const snapshot=hashTree(source);
    check(snapshot.ok,'source');
    const paths=new Set(snapshot.files.map(f=>f.path));
    const id=product?.sessionId??randomUUID(),key=randomBytes(32).toString('hex'),calls=[];
    const p=product??make(true,{id:input.id,name:input.name}),cancel=new AbortController(),deadlineMs=product?.deadlineMs??Date.now()+timeoutMs;
    let busy=false,halt=false,normal=false,answer,active;
    const toolCalls=new Set();
    const server=createServer({maxHeaderSize:16384},(req,res)=>{
      if(req.method!=='POST'||req.url!=='/v1/responses'||req.headers.authorization!=='Bearer '+key||
        req.headers.origin||req.headers.host!=='127.0.0.1:'+server.address().port){res.writeHead(403).end();return;}
      if(busy||halt||calls.length>=maxRequests||Date.now()>=deadlineMs){res.writeHead(429).end();return;}
      busy=true;
      active=(async()=>{
        let row;
        try{
          const parts=[];let bytes=0;
          for await(const chunk of req){bytes+=chunk.length;check(bytes<=1000000,'size');parts.push(chunk);}
          const data=JSON.parse(Buffer.concat(parts));
          diagnose(input.name,{model:data.model,effort:data.reasoning?.effort,tools:data.tools?.map(t=>t.name??t.type)});
          if(product?.systemPrompt)data.instructions=product.systemPrompt;
          const request=projectRequest(data,input,id);
          if(!product?.systemPrompt&&input.permissions==='brokered-files'&&request.tools.length){
            request.input.unshift({type:'message',role:'developer',content:'Isolated task. Use project-relative file paths. No shell. Writable: '+JSON.stringify(writablePaths)+'. Use only supplied tools. Batch related reads. After editing finish with a short answer.'});
          }
          if(input.permissions==='no-tools')request.tools=[];
          if(virtual){
            request.input.push({type:'message',role:'developer',content:'The host has replaced bash with the files tool. Use files actions list, read, edit only. Use project-relative paths. Edit using oldText and newText. Finish with a brief textual answer.'});
            request.tools=[{name:'files',description:'List project files, read a file by path, or replace unique oldText with newText.',
              parameters:{type:'object',properties:{action:{type:'string',enum:['list','read','edit']},path:{type:'string'},
                oldText:{type:'string'},newText:{type:'string'}},required:['action'],additionalProperties:false}}];
          }else if(input.permissions!=='no-tools'&&!request.tools.length&&data.tools?.length)throw Error('missing file tools');
          const host=product?.tools;
          if(host){
            if(host.unified)request.tools=[];
            request.tools.push(...host.definitions);
            if(host.notes)request.input.push({type:'message',role:'user',content:host.notes});
          }
          const diagnostic=product?.diagnostic;
          if(diagnostic){
            request.input=[...diagnostic.input];
            request.tools=diagnostic.tools;
          }
          const submission=product?.submission;
          submission?.offer(request);
          for(;;){
          try{product?.progress?.frame(request.input)}catch(err){if(err.message==='NO_PROGRESS'&&product.controller)product.controller.metrics.stopped=true;throw err}
          product?.pace?.guide(request.input);
          check(calls.length<maxRequests&&Date.now()<deadlineMs,'limit');
          const outbound=host?.reduce?{...request,input:host.reduce(request.input)}:request;
          check(Buffer.byteLength(p.prepare(outbound).body)<=460000,'context');
          const signal=AbortSignal.any([cancel.signal,...(product?[product.signal]:[]),AbortSignal.timeout(Math.max(1,deadlineMs-Date.now()))]);
          signal.throwIfAborted();
          const finalReply=diagnostic&&product.remaining()===1&&calls.length>0;
          const result=await p.stream(outbound,signal);
          product?.pace?.observe(result);
          row={post:calls.length+1,state:result.status,actual:result.observedModel,usage:usage(result.usage)};
          calls.push(row);
          check(result.status==='completed','upstream');
          let actions=result.output.filter(x=>x.type==='function_call');
          if(diagnostic){check(actions.every(a=>request.tools.some(t=>t.name===a.name)),'diagnostic tool');if(finalReply&&actions.length)check(false,'limit');}
          let denied;
          const submit=actions.find(a=>a.name==='submit_patch');
          if(submit&&submission){
            check(request.tools.some(t=>t.name==='submit_patch')&&!toolCalls.has(submit.call_id),'unexpected submission');
            if(actions.length!==1){
              denied='submit_patch must be the sole operation';
            }else{
              toolCalls.add(submit.call_id);
              const outcome=await submission.accept(submit,input.work);
              if(!outcome.proposal){
                // Failed or review-requested batches never reach Pi. Only the local controller holds candidate edits.
                if(!outcome.review)submission.repairFrame(request,outcome.feedback);
                const label=outcome.review?'Host contract review (untrusted static witnesses). ':'Host preflight (untrusted diagnostics). ';
                request.input.push({type:'message',role:'user',content:label+outcome.feedback});
                if(!submission.available)request.tools=request.tools.filter(t=>t.name!=='submit_patch');
                request.scope.turnId=randomUUID();request.protocolEventId=randomUUID();
                row=undefined;
                continue;
              }
              // Normalize the submitted arguments into the existing checked Pi proposal.
              // The SDK performs the actual edits, revision checks and local review.
              result.output=[{type:'message',role:'assistant',content:[{type:'output_text',text:outcome.proposal}]}];
              actions=[];
            }
          }
          for(const item of actions){
            check(!toolCalls.has(item.call_id),'duplicate tool');
            toolCalls.add(item.call_id);
            if(submission&&item.name==='submit_patch'&&denied)continue;
            if(host?.unified&&!host.has(item.name)){denied='unknown tool';continue;}
            if(host?.has(item.name)){
              if(actions.some(a=>!host.has(a.name)))denied='mixed Pi and host operations';
              continue;
            }
            const proof=localPath(item,input.work,paths,input.name);
            if(host?.blocked(item))denied='path changed by project tool';
            try{guardCall(proof??item,request.tools,paths,writablePaths);}
            catch(error){
              if(!['scope','search scope','search path','extra fields'].includes(error.message))throw error;
              denied=error.message;
            }
          }
          if(denied){
            // Never forward any part of a rejected batch. Allow a counted correction.
            diagnose(input.name,{error:'policy '+denied});
            request.input.push(...result.output);
            for(const action of actions)request.input.push({type:'function_call_output',call_id:action.call_id,
              output:'Batch rejected before execution ('+denied+'). Use exact project-relative paths, no absolute paths. Writable files: '+JSON.stringify(writablePaths)+'. Use only offered parameters.'});
            request.scope.turnId=randomUUID();
            request.protocolEventId=randomUUID();
            row=undefined;
            continue;
          }
          if(actions.some(a=>a.name==='edit'||a.name==='write'||a.name==='project'&&JSON.parse(a.arguments).changes)){
            submission?.invalidate();
            if(submission)request.tools=request.tools.filter(t=>t.name!=='submit_patch');
          }
          if(host&&actions.length&&actions.every(item=>host.has(item.name))){
            request.input.push(...result.output);
            for(const a of actions){
              const output=await (diagnostic??host).invoke(a,input.work,signal);
              request.input.push({type:'function_call_output',call_id:a.call_id,output});
            }
            diagnostic?.advance(request.input);
            request.scope.turnId=randomUUID();
            request.protocolEventId=randomUUID();
            row=undefined;
            continue;
          }
          if(virtual&&actions.length){
            request.input.push(...result.output);
            for(const action of actions){
              let output;
              try{output=ops.call(JSON.parse(action.arguments));}catch{output='Rejected file operation';}
              request.input.push({type:'function_call_output',call_id:action.call_id,output});
            }
            request.scope.turnId=randomUUID();
            request.protocolEventId=randomUUID();
            row=undefined;
            continue;
          }
          const auxiliary=!virtual&&!request.tools.length&&input.permissions!=='no-tools';
          if(!auxiliary)normal=actions.length===0;
          if(!auxiliary&&normal){
            const text=result.output.find(x=>x.type==='message')?.content[0].text;
            if(typeof text==='string'&&/<[｜|]DSML[｜|]/i.test(text)){normal=false;halt=true;}
            else if(product)product.onAnswer(text);
            else try{answer=JSON.parse(text);}catch{answer=undefined;}
          }
          emit(res,result,model);
          break;
          }
        }catch(err){
          diagnose(input.name,{error:err.message});
          halt=true;normal=false;
          if(row?.state==='completed')row.state='blocked';
          if(!res.headersSent)res.writeHead(400);
          res.end();
        }finally{busy=false;}
      })();
    });
    server.requestTimeout=timeoutMs;
    try{
      await p.begin({source,model,effort,sessionId:id,maxRequests,deadlineMs});
      server.listen(0,'127.0.0.1');await once(server,'listening');
    }catch(e){p.dispose();throw e;}
    return {url:'http://127.0.0.1:'+server.address().port+'/v1',key,
      async finish(){await active;if(ops&&!halt)ops.commit();return {calls,normal:normal&&!halt,answer};},
      async close(){cancel.abort();server.close();server.closeAllConnections();await active;p.dispose();}};
  }
  return {openBridge,
    core({name='shledy',version=piPackage.version,rust=true}={}){
      return shledy({name,version,maxRequests,timeoutMs,core:{intelligence070:rust,core070:'adaptive',cycle060:true},
        providerFactory:async opts=>{selectProvider({provider:GO,...opts});return make(false,{id:opts.id,name});}});
    },
    client(opts){
      const agent=localClient({...opts,openBridge,timeoutMs,signal:product?.signal});
      if(opts.name!=='freehand')return {...agent,adapter:opts.name==='codex'?'isolated-files':'filtered-cli'};
      return {...agent,adapter:'brokered-files',run:input=>{
        check(input.permissions==='brokered-files','explicit brokered-files mode required');
        return agent.run(input);
      }};
    }};
}
