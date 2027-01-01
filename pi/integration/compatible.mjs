
import {transcript,decode,boundedJson} from '../opencode-go.mjs';

import {endpoint} from '../../product/terminal/src/registry.mjs'
import {encode,normalize} from '../mono/codecs.mjs'
// Explicit credentials only. A subscription failure never falls back here.
export class Compatible{
  #type; #memo=new Map(); #key; #url; #http; #model;
  constructor(id,model,env=process.env,http=fetch){
    const {url,key,type}=endpoint(id,model,env); this.#type=type;
    if(!url||!model||!/^[\w./:-]{1,100}$/.test(model))throw Error('INVALID_PROVIDER');
    if(key&&(!env[key]||!/^[!-~]{1,2048}$/.test(env[key])))throw Error('CREDENTIAL_NOT_CONFIGURED');
    this.#key=key?env[key]:undefined;
    this.#url=url;this.#http=http;this.#model=model;
  }
  prepare(req){
    if(req.model!==this.#model)throw Error('MODEL_MISMATCH');
    const messages=transcript(req.input,this.#memo).map(({reasoning_content,...msg})=>reasoning_content?{...msg,reasoning_content}:msg);
    const tools=req.tools.map(({name,description,parameters})=>({type:'function',function:{name,description,parameters}}));
    const payload=encode(this.#type,this.#model,messages,tools,this.#memo)
    if(req.images?.length){
      const parts=req.images.map(({mimeType,data})=>{
        const url='data:'+mimeType+';base64,'+data
        if(this.#type===2)return {type:'image',source:{type:'base64',media_type:mimeType,data}}
        if(!this.#type)return {type:'image_url',image_url:{url}}
        throw Error('Unsupported image protocol')
      })
      const target=payload.messages.findLast(m=>m.role==='user')
      if(!target)throw Error('Missing user message')
      target.content=[...(Array.isArray(target.content)?target.content:[{type:'text',text:target.content}]),...parts]
    }
    const body=JSON.stringify(payload);
    if(Buffer.byteLength(body)>460000+(req.images??[]).reduce((n,i)=>n+i.data.length,0))throw Error('CONTEXT_LIMIT');
    return {body,headers:{}};
  }
  async stream(req,signal,notify){
    const {body}=this.prepare(req);
    signal.throwIfAborted();
    const headers={'content-type':'application/json'};
    if(this.#type===2){headers['anthropic-version']='2023-06-01';if(this.#key)headers['x-api-key']=this.#key;}
    else if(this.#type===3&&this.#key)headers['x-goog-api-key']=this.#key;
    else if(this.#key)headers.authorization='Bearer '+this.#key;
    try{
      const response=await this.#http(this.#url,{signal,method:'POST',headers,body,redirect:'error'});
      const left=response.headers?.get?.('x-ratelimit-remaining-requests')??response.headers?.get?.('anthropic-ratelimit-requests-remaining')
      notify?.({type:'limits',fields:/^\d{1,16}$/.test(left)?{'x-ratelimit-remaining-requests':left}:{}})
      if(!response.ok){await response.body?.cancel();return {status:'failed',code:'HTTP_'+response.status};}
      const data=normalize(this.#type,await boundedJson(response),this.#model,this.#memo);
      if(typeof data.model!=='string'||!/^[\w./:-]{1,160}$/.test(data.model))throw Error('INVALID_RESPONSE');
      const result=decode(data,this.#memo,x=>x,data.model);
      return {...result,observedModel:this.#model,servedModel:data.model};
    }catch{return {status:'failed',code:signal.aborted?'ABORTED':'PROVIDER_UNAVAILABLE'};}
  }
  dispose(){this.#memo.clear();this.#key=undefined;}
}
