/** Public measurement schema only: no stable identifiers, digests, headers, raw strings or absolute times.
 * Logical whole items and physical HTTP JSON bytes are not rendered model tokens. */
export const stage14BlockNames=['settings','tools','topInstructions','developer','user','assistant','reasoning','toolCall','toolResult','other','syntax'] as const;
export type Stage14Bytes=Record<typeof stage14BlockNames[number],number>;
export type Stage14Wire={v:1;serializer:'resolved-http-sse-v14';placement:'developer'|'instructions'|'both'|'none';startGapMs:number|null;afterPreviousEndMs:number|null;blockBytes:Stage14Bytes};
type Counts={settings:{bytes:number}[];tools:{bytes:number}[];topInstructions?:{bytes:number};input:{bytes:number}[];topology:{roles:readonly string[]};wireBytes:number};
const empty=():Stage14Bytes=>({settings:0,tools:0,topInstructions:0,developer:0,user:0,assistant:0,reasoning:0,toolCall:0,toolResult:0,other:0,syntax:0});
const sum=(t:readonly {bytes:number}[])=>t.reduce((v,a)=>v+a.bytes,0);
const placement=(b:Stage14Bytes):Stage14Wire['placement']=>b.developer?(b.topInstructions?'both':'developer'):(b.topInstructions?'instructions':'none');
/** Key:value bytes for settings/tools/topInstructions; each input item's JSON value is classified
 * by its role; syntax gets braces, separators and the input label. These are disjoint byte counts. */
export function measureStage14(s:Counts):Stage14Wire{
 const b=empty();b.topInstructions=s.topInstructions?Buffer.byteLength('"instructions":')+s.topInstructions.bytes:0;b.settings=sum(s.settings)-b.topInstructions;b.tools=sum(s.tools);
 for(let i=0;i<s.input.length;i++){const role=s.topology.roles[i],k=role==='tool-call'?'toolCall':role==='tool-result'?'toolResult':
    role==='developer'||role==='user'||role==='assistant'||role==='reasoning'?role:'other';b[k]+=s.input[i]!.bytes;}
 b.syntax=s.wireBytes-stage14BlockNames.reduce((a,k)=>a+b[k],0);if(b.syntax<0||b.settings<0)throw Error('STAGE14_INVALID_BYTE_PARTITION');
 return {v:1,serializer:'resolved-http-sse-v14',placement:placement(b),startGapMs:null,afterPreviousEndMs:null,blockBytes:b};
}
const dict=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const integer=(n:unknown):n is number=>typeof n==='number'&&n>=0&&Number.isSafeInteger(n);
export function readStage14Wire(v:unknown,wireBytes:number):Stage14Wire|undefined{
 if(!dict(v)||v.v!==1||v.serializer!=='resolved-http-sse-v14'||!dict(v.blockBytes))return;
 const b=empty();let total=0;for(const k of stage14BlockNames){const val=v.blockBytes[k];if(!integer(val)||val>wireBytes||!Number.isSafeInteger(total+=val))return;b[k]=val;}
 if(total!==wireBytes||v.placement!==placement(b))return;const p=v.startGapMs,a=v.afterPreviousEndMs;
 if(!(p===null||integer(p))||!(a===null||integer(a))||a!==null&&(p===null||a>p))return;
 return {v:1,serializer:'resolved-http-sse-v14',placement:placement(b),startGapMs:p,afterPreviousEndMs:a,blockBytes:b};
}
