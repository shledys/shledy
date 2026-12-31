import {randomUUID} from 'node:crypto'
const reject=()=>{throw Error('INVALID_RESPONSE')}
export function encode(type,model,messages,tools,signatures){
 const functions=tools.map(t=>t.function)
 if(!type)return {model,messages,stream:false,...(tools.length?{tools}:{})}
 const input=[],system=[],ids=new Map()
 for(const m of messages){
   if(m.role==='system'){system.push(m.content);continue}
   if(type===1){
     if(m.tool_calls)for(const c of m.tool_calls)input.push({type:'function_call',call_id:c.id,...c.function})
     else if(m.role==='tool')input.push({type:'function_call_output',call_id:m.tool_call_id,output:m.content})
     else input.push(m)
     continue
   }
   const role=m.role==='assistant'?(type===2?'assistant':'model'):'user'
   const field=type===2?'content':'parts'
   if(input.at(-1)?.role!==role)input.push({role,[field]:[]})
   const blocks=input.at(-1)[field]
   if(m.tool_calls)for(const c of m.tool_calls){
     const name=c.function.name,args=JSON.parse(c.function.arguments)
     ids.set(c.id,name)
     blocks.push(type===2?{type:'tool_use',id:c.id,name,input:args}:
       {functionCall:{name,args},...(signatures.has(c.id)?{thoughtSignature:signatures.get(c.id)}:{})})
   }else if(m.role==='tool')blocks.push(type===2?
      {type:'tool_result',tool_use_id:m.tool_call_id,content:m.content}:
      {functionResponse:{name:ids.get(m.tool_call_id),response:{output:m.content}}})
   else blocks.push(type===2?{type:'text',text:m.content}:{text:m.content})
 }
 const instructions=system.join('\n')
 if(type===1)return {model,input,instructions,store:false,tools:functions.map(f=>({type:'function',...f}))}
 if(type===2)return {model,max_tokens:4096,messages:input,...(instructions?{system:instructions}:{}),
   tools:functions.map(({parameters,...rest})=>({...rest,input_schema:parameters}))}
 return {contents:input,...(instructions?{systemInstruction:{parts:[{text:instructions}]}}:{}),
   ...(functions.length?{tools:[{functionDeclarations:functions}]}:{})}
}
export function normalize(type,d,model,signatures){
 if(!type)return d
 if(d.error)reject()
 let text='',usage
 const calls=[]
 function call(id,name,args){calls.push({type:'function',id,function:{name,arguments:args}})}
 const u=d.usage
 if(type===1){
   if(d.status!=='completed'||d.incomplete_details)reject()
   for(const x of d.output){
     if(x.status&&x.status!=='completed')reject()
     if(x.type==='function_call')call(x.call_id,x.name,x.arguments)
     else if(x.type==='message'){for(const b of x.content)if(b.type==='output_text')text+=b.text;else reject()}
     else if(x.type!=='reasoning')reject()
   }
   if(u)usage={prompt_tokens:u.input_tokens,completion_tokens:u.output_tokens,prompt_tokens_details:u.input_tokens_details,completion_tokens_details:u.output_tokens_details}
 }else if(type===2){
   if(!['end_turn','tool_use'].includes(d.stop_reason))reject()
   for(const b of d.content){
     if(b.type==='text')text+=b.text
     else if(b.type==='tool_use')call(b.id,b.name,JSON.stringify(b.input))
     else if(b.type!=='thinking')reject()
   }
   if((d.stop_reason==='tool_use')!==Boolean(calls.length))reject()
   if(u)usage={prompt_tokens:u.input_tokens+(u.cache_creation_input_tokens??0)+(u.cache_read_input_tokens??0),
    completion_tokens:u.output_tokens,prompt_tokens_details:{cached_tokens:u.cache_read_input_tokens}}
 }else{
   if(d.candidates?.length!==1||d.candidates[0].finishReason!=='STOP')reject()
   for(const b of d.candidates[0].content.parts){
     if(b.functionCall){
       const id=randomUUID()
       call(id,b.functionCall.name,JSON.stringify(b.functionCall.args??{}))
       if(b.thoughtSignature)signatures.set(id,b.thoughtSignature)
     }else if(!b.thought&&typeof b.text==='string')text+=b.text
   }
   const g=d.usageMetadata
   if(g)usage={prompt_tokens:g.promptTokenCount,completion_tokens:g.candidatesTokenCount+(g.thoughtsTokenCount??0),
     prompt_tokens_details:{cached_tokens:g.cachedContentTokenCount},completion_tokens_details:{reasoning_tokens:g.thoughtsTokenCount}}
 }
 return {model:d.model??d.modelVersion??model,usage,choices:[{finish_reason:calls.length?'tool_calls':'stop',
   message:{role:'assistant',content:text,tool_calls:calls}}]}
}
