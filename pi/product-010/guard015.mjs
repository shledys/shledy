import {createHash} from 'node:crypto';

// One account per user turn, shared with advisers and any repair.
export function turnGuard(maxTokens){
  if(maxTokens!==undefined&&(!Number.isSafeInteger(maxTokens)||maxTokens<1))throw Error('INVALID_TOKEN_LIMIT');
  const stats={limit:maxTokens??null,known:0,unknown:0,blocked:null};
  let last='',repeat=0;
  function check(){
    if(maxTokens&&stats.unknown)stats.blocked='USAGE_UNKNOWN';
    if(maxTokens&&stats.known>=maxTokens)stats.blocked='TOKEN_LIMIT';
    if(stats.blocked)throw Error(stats.blocked);
  }
  function observe(r){
    const u=r?.usage;
    if(!r?.usageInvalid&&[u?.input_tokens,u?.output_tokens].every(x=>Number.isSafeInteger(x)&&x>=0))
      stats.known+=u.input_tokens+u.output_tokens;
    else stats.unknown++;
    if(r?.status!=='completed')return;
    const calls=r.output?.filter(x=>x.type==='function_call')??[];
    if(!calls.length){last='';repeat=0;return;}
    const sig=createHash('sha256').update(JSON.stringify(calls.map(c=>[c.name,c.arguments]))).digest('hex');
    repeat=sig===last?repeat+1:1;last=sig;
    if(repeat>=3&&calls.every(c=>/^(read|search|grep|find|list|read_file|readfile|glob)$/i.test(c.name)))stats.blocked='REPEATED_READ';
  }
  return {stats,check,observe};
}
