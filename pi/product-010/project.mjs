import {join} from 'node:path';
import {canChange,validateRelative,decodeBytes,readAllowedBytes,digest} from '../../dist/src/workspace/policy.js';
import {optionalBytes} from '../../dist/src/workspace/files.js';
import {visible} from './scope.mjs';
import {changeSet} from './publish.mjs';

const op={type:'object',properties:{action:{type:'string',enum:['create','rename','delete','replace']},path:{type:'string'},to:{type:'string'},text:{type:'string'},oldText:{type:'string'},newText:{type:'string'}},required:['action','path'],additionalProperties:false};
const tool={name:'project',description:'For files outside the initial snapshot, search with query or read by path (1-based offset). For file management use changes: create with text, rename with to, delete, or replace unique oldText with newText. Read before changing an existing file. Changes are staged together. Do not mix with Pi tools in one response.',
 parameters:{type:'object',properties:{query:{type:'string'},path:{type:'string'},offset:{type:'integer',minimum:1},changes:{type:'array',items:op,maxItems:32}},additionalProperties:false}};
function requireOk(condition){if(!condition)throw Error('Rejected project operation. Check scope, paths and exact text.');}
export function projectTools({workspace,verified,files,writable,writablePaths,mode='build'}){
  const extra=new Map(),seen=new Set(),counts={search:0,read:0,batches:0};
  const allowed=writablePaths?new Set(writablePaths):null;
  const inventory=new Set([...verified.keys()].map(p=>p.toLowerCase()));
  async function current(p,work,view=extra){
    if(view.has(p))return view.get(p);
    if(files.has(p))return readAllowedBytes(work,p);
    return verified.get(p)??null;
  }
  async function materialize(work){
    const entries=new Map(verified);
    for(const p of files.keys())entries.set(p,await readAllowedBytes(work,p));
    for(const [p,b] of extra)b===null?entries.delete(p):entries.set(p,b);
    return entries;
  }
  async function call(args,work){
    requireOk(args&&typeof args==='object'&&['path','query','changes'].filter(k=>Object.hasOwn(args,k)).length===1);
    if(args.query!==undefined){
      const q=args.query;
      requireOk(typeof q==='string'&&q.length>=2&&q.length<160);
      const needle=q.toLowerCase(),hits=[];
      counts.search++;
      for(const [p,b] of await materialize(work)){
        if(p.toLowerCase().includes(needle))hits.push([p]);
        else{
          const s=b.toString('utf8'),i=s.toLowerCase().indexOf(needle);
          if(i>=0)hits.push([p,s.slice(0,i).split('\n').length,s.slice(Math.max(0,i-50),i+90)]);
        }
        if(hits.length>=40)break;
      }
      return JSON.stringify(hits).slice(0,5600);
    }
    if(args.path!==undefined){
      const p=validateRelative(args.path),b=await current(p,work);
      requireOk(b!==null);
      const offset=args.offset??1;
      requireOk(Number.isSafeInteger(offset)&&offset>=1);
      const lines=decodeBytes(b).text.split('\n');
      const text=lines.slice(offset-1,offset+159).join('\n').slice(0,12000);
      requireOk(text.length||b.length===0);
      const record=seenText.get(p)??[];
      if(record.length<24)record.push(text);
      seenText.set(p,record);seen.add(p);counts.read++;
      return JSON.stringify({path:p,offset,lines:lines.length,text});
    }
    requireOk(mode==='build'&&Array.isArray(args.changes)&&args.changes.length>0&&args.changes.length<=32);
    const batch=new Map(extra),used=new Set();
    const claim=p=>{
      validateRelative(p);const k=p.toLowerCase();
      requireOk(canChange(p)&&!used.has(k)&&(!allowed||allowed.has(p)));
      used.add(k);
    };
    const add=async(p,b)=>{
      requireOk(!inventory.has(p.toLowerCase())&&![...batch.keys()].some(s=>s.toLowerCase()===p.toLowerCase()));
      requireOk(!await optionalBytes(workspace.sourceRoot,p));
      requireOk((await visible(workspace.sourceRoot,[p])).has(p));
      batch.set(p,b);
    };
    for(const c of args.changes){
      const p=c.path;claim(p);
      if(c.action==='create'){
        requireOk(typeof c.text==='string');
        await add(p,Buffer.from(c.text));continue;
      }
      const old=await current(p,work,batch);
      requireOk(old!==null&&(seen.has(p)||batch.has(p)));
      if(c.action==='rename'){claim(c.to);await add(c.to,old);batch.set(p,null);}
      else if(c.action==='delete')batch.set(p,null);
      else{
        requireOk(c.action==='replace'&&typeof c.newText==='string'&&typeof c.oldText==='string'&&c.oldText.length);
        const {text,bom,raw}=decodeBytes(old),at=text.indexOf(c.oldText);
        requireOk(at>=0&&text.indexOf(c.oldText,at+1)===-1&&
          (batch.has(p)||seenText.get(p)?.some(s=>s.includes(c.oldText))));
        let next=text.slice(0,at)+c.newText.replace(/\r\n?/g,'\n')+text.slice(at+c.oldText.length);
        if(raw.includes('\r\n'))next=next.replaceAll('\n','\r\n');
        batch.set(p,Buffer.from((bom?'\ufeff':'')+next));
      }
    }
    requireOk(batch.size<=96);
    let bytes=0;
    for(const b of batch.values())if(b){decodeBytes(b);bytes+=b.length;requireOk(b.length<=1048576&&bytes<=5242880);}
    for(const [p,b] of batch)extra.set(p,b);
    counts.batches++;
    return 'Changes staged on the private copy. Use project for any follow-up to these paths.';
  }
  const seenText=new Map();
  return {extra,counts,materialize,call,tool,
    async stage(work){
      const updated=await materialize(work),plan=[];
      for(const path of new Set([...verified.keys(),...updated.keys()])){
        const expected=verified.get(path)??null,next=updated.get(path)??null;
        if(expected===next||expected&&next&&expected.equals(next))continue;
        requireOk(canChange(path)&&(!allowed||allowed.has(path))&&(extra.has(path)||writable.includes(path)));
        plan.push({path,expected,next});
      }
      await changeSet(workspace.root,plan);
      return plan.map(x=>x.path);
    }
  };
}
