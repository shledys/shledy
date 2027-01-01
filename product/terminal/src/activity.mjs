const number=n=>n.toLocaleString('en-US')
const phases={thinking:'Thinking',answer:'Writing response',tool:'Preparing tool call'}
const actions={host_shell:'PowerShell',read:'Reading',search:'Searching',edit:'Editing',folder:'Folder',terminal:'Terminal',project:'Project files',verify:'Checking',https_get:'HTTPS',retry:'Reconnecting'}
export function activity(now=()=>performance.now(),wall=()=>Date.now()){
 let start=now(),request=start,bytes=0,replayBytes=0,ms=0,output=0,thinking=0,known=false,phase='Preparing',ordinal=0,stream=false,retry=null
 return {
  update(e){
    if(e.type==='request'){
      retry=null;ordinal=e.ordinal;request=now();bytes=0;replayBytes=0;stream=true;phase='Waiting for model'
    }else if(e.type==='retry'){
      stream=false;phase='Reconnecting'
      retry={attempt:e.attempt,maxAttempts:e.maxAttempts,retryAt:e.retryAt}
    }else if(e.type==='dispatched'){phase='Waiting for model';request=now()
    }else if(e.type==='delta'){
      retry=null;bytes+=e.bytes;if(e.phase==='thinking')replayBytes+=e.bytes;phase=phases[e.phase]??'Generating'
    }else if(e.type==='receipt'){
      retry=null;stream=false;phase='Processing response'
      const n=e.usage?.output_tokens,r=e.usage?.output_tokens_details?.reasoning_tokens
      if(Number.isSafeInteger(n)&&n>=0){ms+=e.ms;output+=n}
      if(Number.isSafeInteger(r)&&r>=0){thinking+=r;known=true}
    }else if(e.type==='operation'||e.type==='tool'){
      phase=actions[e.name]??'Tool'
      if(e.status)phase+=' · '+e.status
      return phase
    }
  },
  line(){
    if(retry){
      const secs=Math.max(1,Math.ceil((retry.retryAt-wall())/1000))
      return `Model unavailable, retrying in ${secs}s (attempt ${retry.attempt}/${retry.maxAttempts})`
    }
    const t=now()
    return phase+'   ·   '+Math.floor((t-start)/1000)+'s'+(ordinal?'   ·   turn '+ordinal:'')+
      (stream&&bytes===0&&t-request>=5000?'   ·   waiting '+Math.floor((t-request)/1000)+'s':'')
  },
  stats(){
    const live=stream&&bytes>0
    const speed=live?'≈'+(bytes/4*1000/Math.max(500,now()-request)).toFixed(1):ms?(output*1000/ms).toFixed(1):'—'
    const count=(value,extra,has)=>live&&extra?'≈'+number(value+Math.ceil(extra/4)):has?number(value):'—'
    return speed+' tok/s  ·  reasoning '+count(thinking,replayBytes,known)+'  ·  output '+count(output,bytes,ms>0)
  }
 }
}
