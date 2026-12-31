import fs from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';

const ensure=ok=>{if(!ok)throw Error('Patch validation failed')};
const hash=x=>createHash('sha256').update(x).digest('hex');
export const instructions='Preferred single-turn mode: instead of calling tools, reply with exactly one JSON object {"summary":"short change summary","finalEdits":[{"path":"relative file","edits":[{"oldText":"exact unique original substring","newText":"replacement"}]}]}. The host applies this final answer and checks it. Include every changed file once, use short disjoint anchors, preserve indentation and escape strings. No Markdown. Use ordinary edit tools instead only if you need intermediate feedback.';

export function proposal(message){
 if(message?.role!=='assistant'||message.stopReason!=='stop'||!Array.isArray(message.content)||message.content.some(x=>x.type==='toolCall'))return;
 const text=message.content.filter(x=>x.type==='text').map(x=>x.text).join('').trim();
 if(!text.includes('"finalEdits"'))return;
 ensure(Buffer.byteLength(text)<=1048576);
 const obj=JSON.parse(text.replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i,'$1'));
 ensure(typeof obj.summary==='string'&&obj.summary.trim()&&Array.isArray(obj.finalEdits)&&obj.finalEdits.length&&obj.finalEdits.length<=32);
 return obj.finalEdits;
}

// Validate the whole proposal before the first native Pi edit. No fuzzy matching,
// dynamic paths, or writes to dependencies. The workspace is an isolated copy.
export async function submit(batch,config,root,editor,guard,applied){
 const seen=new Set(),ready=[];
 const validate=p=>{
   const parts=p.split('/');
   ensure(!/[:\\\0]/.test(p)&&!/^[@~]/.test(p)&&parts.every(a=>a&&a!=='.'&&a!=='..'));
   for(let i=1;i<=parts.length;i++)ensure(!fs.lstatSync(join(root,...parts.slice(0,i))).isSymbolicLink());
   const f=join(root,p),st=fs.statSync(f);
   ensure(st.isFile()&&st.nlink===1);
   const raw=fs.readFileSync(f);
   ensure(Object.hasOwn(config.revisions,p)&&hash(raw)===config.revisions[p]);
   return raw.toString('utf8').replace(/^\uFEFF/,'').replaceAll('\r\n','\n');
 };
 for(const {path:p,edits} of batch){
   ensure(typeof p==='string'&&config.writable.includes(p)&&!seen.has(p)&&config.plan.targets.some(t=>t.path===p&&t.complete));
   seen.add(p);
   ensure(Array.isArray(edits)&&edits.length&&edits.length<=128);
   const text=validate(p),ranges=[];
   const input={path:p,edits:edits.map(({oldText,newText})=>{
     ensure(typeof oldText==='string'&&typeof newText==='string'&&oldText&&oldText!==newText&&!newText.includes('\0'));
     const start=text.indexOf(oldText),end=start+oldText.length;
     ensure(start>=0&&start===text.lastIndexOf(oldText)&&!ranges.some(([a,b])=>start<b&&end>a));
     ranges.push([start,end]);return {oldText,newText};
   })};
   const event={toolName:'edit',input,toolCallId:'proposal-'+ready.length};
   ensure(!(await guard(event))?.block);
   ready.push(event);
 }
 for(const e of ready){
   validate(e.input.path);
   await editor.execute(e.toolCallId,e.input);
   await applied(e);
 }
}
