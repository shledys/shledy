import type {JsonObject, ToolCall, ToolDefinition} from '../contracts/index.js';
import {obj, rev} from './focused-progress.js';
import {hash} from './projection.js';

export type VisibleRows = {revision: string; rows: Map<number, string>; bad: boolean};
export type LineBinding = {callId: string; originals: string[]; digest: string};

export function compactSchema(tool: ToolDefinition): ToolDefinition {
  if (tool.name==='search' && obj(tool.parameters.properties) && tool.parameters.properties.symbol) {
    return {...tool,description:tool.description+' Unknown location? {map:"symbol or code keywords",path?,limit?,context?:0..12} (without query/also) ranks definitions, callers and signals across files. Map alone is navigation only.',
      parameters:{...tool.parameters,properties:{...tool.parameters.properties,map:{type:'string',minLength:1,maxLength:120}}}};
  }
  if (tool.name !== 'edit') return tool;
  const properties = tool.parameters.properties;
  if (!obj(properties) || !obj(properties.operations)) throw Error('INVALID_EDIT_SCHEMA');
  const line = {type:'integer',minimum:1};
  const range = {
    type:'object', properties:{start:line,end:line,newText:{type:'string'}},
    required:['start','end','newText'], additionalProperties:false,
  };
  const insert = {
    type:'object', properties:{after:{type:'integer',minimum:0},newText:{type:'string',minLength:1}},
    required:['after','newText'], additionalProperties:false,
  };
  const del = {
    type:'object', properties:{delStart:line,delEnd:line},
    required:['delStart','delEnd'], additionalProperties:false,
  };
  return {
    name:'edit',
    description:'For one file send path + revision once and operations: {start,end,newText} (replace visible 1-based lines), {after,newText} (insert after line N, 0 to prepend), or {delStart,delEnd} (delete lines). Do not mix with exact ops. For partial lines, multiple files or creation use exact operations without top-level path/revision (null oldText/revision to create).',
    parameters:{...tool.parameters,properties:{
      ...properties,path:{type:'string'},revision:{type:'string'},
      operations:{...properties.operations,items:{anyOf:[range,insert,del,properties.operations.items!]}}
    }},
  };
}

export function isLineEdit(c: ToolCall): boolean {
  return c.name==='edit' && (Object.hasOwn(c.args,'path') || Object.hasOwn(c.args,'revision'));
}

// Keep the provider response byte-for-byte in history. The journal binds the
// original lines separately so a crash cannot re-resolve them against a new tree.
function inflate(c:ToolCall, originals:string[], positioned:boolean):ToolCall {
  const {path,revision,operations,finalSummary}=c.args;
  if (!Array.isArray(operations) || originals.length!==operations.length) throw Error('INVALID_LINE_BINDING');
  const starts:number[]=[];
  return {...c,...(positioned?{boundStarts:starts}:{}),args:{
    operations:operations.map((op,i)=>{
      if (!obj(op)) throw Error('INVALID_LINE_BINDING');
      const keys=Object.keys(op);
      if (keys.length===2 && Object.hasOwn(op,'after') && Object.hasOwn(op,'newText') && typeof op.newText==='string' && op.newText.length>0) {
        const after=Number(op.after);
        if (!Number.isSafeInteger(after)||after<0) throw Error('INVALID_LINE_BINDING');
        const anchor=after===0?1:after;
        const oldText=originals[i]!,lines=oldText.split('\n');
        let newText:string,start:number;
        if (lines.length===1) {
          newText=after===0?op.newText+'\n'+oldText:oldText+'\n'+op.newText;
          start=anchor;
        } else if (lines.length===2) {
          if (lines[0]!.trim()) {
            if (after===0) throw Error('INVALID_LINE_BINDING');
            newText=oldText+'\n'+op.newText;
            start=anchor-1;
          } else if (lines[1]!.trim()) {
            newText=after===0?op.newText+'\n'+oldText:lines[0]+'\n'+op.newText+'\n'+lines[1];
            start=anchor;
          } else throw Error('INVALID_LINE_BINDING');
        } else throw Error('INVALID_LINE_BINDING');
        starts.push(start);
        return {path:path!,revision:revision!,oldText,newText};
      }
      if (keys.length===2 && Object.hasOwn(op,'delStart') && Object.hasOwn(op,'delEnd')) {
        const delStart=Number(op.delStart),delEnd=Number(op.delEnd);
        if (!Number.isSafeInteger(delStart)||!Number.isSafeInteger(delEnd)||delStart<1||delEnd<delStart) throw Error('INVALID_LINE_BINDING');
        const raw=originals[i]!;
        if (!raw.startsWith('<\n')&&!raw.startsWith('>\n')) throw Error('INVALID_LINE_BINDING');
        const before=raw[0]==='<';
        if (before&&delStart<2) throw Error('INVALID_LINE_BINDING');
        const oldText=raw.slice(2),lines=oldText.split('\n');
        if (lines.length!==delEnd-delStart+2) throw Error('INVALID_LINE_BINDING');
        const newText=before?lines[0]!:lines.at(-1)!;
        starts.push(before?delStart-1:delStart);
        return {path:path!,revision:revision!,oldText,newText};
      }
      if (keys.length!==3||!Object.hasOwn(op,'start')||!Object.hasOwn(op,'end')||typeof op.newText!=='string') throw Error('INVALID_LINE_BINDING');
      const oldText=originals[i]!,lines=oldText.split('\n');
      let newText=op.newText;
      // A blank-only replacement borrows one unmodified visible neighbour.
      // Its position is unambiguous because it is the only nonblank line.
      const length=Number(op.end)-Number(op.start)+1;
      if(lines.length===length+1){
        if(lines[0]!.trim())newText=lines[0]+'\n'+newText;
        else newText+='\n'+lines.at(-1);
      }else if(lines.length!==length)throw Error('INVALID_LINE_BINDING');
      const start=Number(op.start)-(lines.length>length&&lines[0]!.trim()?1:0);
      starts.push(start);
      return {path:path!,revision:revision!,oldText,newText};
    }),
    ...(finalSummary!==undefined?{finalSummary}:{})
  }};
}

export function bindLines(c:ToolCall, visible:ReadonlyMap<string,VisibleRows>,issues?:Map<string,string>):LineBinding|undefined {
  const fail=(reason:string)=>{issues?.set(c.callId,reason);return undefined;};
  const {path,revision,operations}=c.args;
  if (!isLineEdit(c)||typeof path!=='string'||!rev(revision)||
      Object.keys(c.args).some(k=>!['path','revision','operations','finalSummary'].includes(k))||
      !Array.isArray(operations)||!operations.length||operations.length>32) return;
  const source=visible.get(path);
  if (!source||source.bad) return fail('No reliable visible rows. Read the target ranges first.');
  if (source.revision!==revision) return fail('Revision differs from visible source. Recheck the affected ranges before retrying.');
  const originals:string[]=[];
  const seen=new Set<number>();
  const blanks:{index:number;start:number;end:number;kind:'replace'|'insert'}[]=[];
  const deletes:{index:number;start:number;end:number}[]=[];
  const collectRange=(start:number,end:number):string|undefined=>{
    const lines:string[]=[];
    for (let i=start;i<=end;i++) {
      const line=source.rows.get(i);
      if (seen.has(i)) return fail('Operations overlap at L'+i+'. Merge them against the original numbering.'),undefined;
      if (line===undefined) {
        // Bound the hint even for a malformed request with an enormous end.
        let last=i;
        while(last<end&&last-i<79&&!source.rows.has(last+1))last++;
        return fail('Missing visible source L'+i+'-'+last+'. Read this gap before retrying.'),undefined;
      }
      seen.add(i);
      lines.push(line);
    }
    return lines.join('\n');
  };
  for (const op of operations) {
    if (!obj(op)) return;
    const keys=Object.keys(op);
    if (keys.length===2 && Object.hasOwn(op,'after') && Object.hasOwn(op,'newText') && typeof op.newText==='string') {
      const {after,newText}=op;
      if (typeof after!=='number'||!Number.isSafeInteger(after)||after<0) return fail('Use non-negative integer after >= 0.');
      if (!newText.length) return fail('Insert requires non-empty newText.');
      const anchor=after===0?1:after;
      const literal=collectRange(anchor,anchor);
      if (literal===undefined) return;
      if (!literal.trim()) blanks.push({index:originals.length,start:anchor,end:anchor,kind:'insert'});
      originals.push(literal);
      continue;
    }
    if (keys.length===2 && Object.hasOwn(op,'delStart') && Object.hasOwn(op,'delEnd')) {
      const {delStart,delEnd}=op;
      if (typeof delStart!=='number'||typeof delEnd!=='number'||!Number.isSafeInteger(delStart)||
          !Number.isSafeInteger(delEnd)||delStart<1||delEnd<delStart) return fail('Use positive inclusive delete bounds, delStart <= delEnd.');
      const literal=collectRange(delStart,delEnd);
      if (literal===undefined) return;
      deletes.push({index:originals.length,start:delStart,end:delEnd});
      originals.push(literal);
      continue;
    }
    if (keys.length!==3||!Object.hasOwn(op,'start')||!Object.hasOwn(op,'end')||typeof op.newText!=='string') return;
    const {start,end}=op;
    if (typeof start!=='number'||typeof end!=='number'||!Number.isSafeInteger(start)||
        !Number.isSafeInteger(end)||start<1||end<start) return fail('Use positive inclusive line bounds, start <= end.');
    const literal=collectRange(start,end);
    if (literal===undefined) return;
    if (!literal.trim()) blanks.push({index:originals.length,start,end,kind:'replace'});
    originals.push(literal);
  }
  // Reserve every requested line first. Anchors must not overlap another edit.
  for(const {index,start,end,kind} of blanks){
    const n=[start-1,end+1].find(k=>k>=1&&!seen.has(k)&&source.rows.get(k)?.trim());
    if(n===undefined)return fail((kind==='insert'?'Blank anchor L'+start:'Blank range L'+start+'-'+end)+' needs a free visible nonblank neighbour. Merge adjacent changes or read the neighbour.');
    seen.add(n);
    const anchor=source.rows.get(n)!;
    originals[index]=n<start?anchor+'\n'+originals[index]:originals[index]+'\n'+anchor;
  }
  for(const {index,start,end} of deletes){
    const n=[start-1,end+1].find(k=>k>=1&&!seen.has(k)&&source.rows.get(k)!==undefined);
    if(n===undefined)return fail('Delete L'+start+'-'+end+' needs a free visible adjacent line. Merge adjacent changes or read a neighbour.');
    seen.add(n);
    const anchor=source.rows.get(n)!;
    originals[index]=n<start?'<\n'+anchor+'\n'+originals[index]:'>\n'+originals[index]+'\n'+anchor;
  }
  return {callId:c.callId, originals, digest:hash(JSON.stringify(["position-v2",c.args,originals]))};
}

export function resolveLineEdit(c:ToolCall, bindings:unknown): ToolCall|undefined {
  if (!isLineEdit(c)) return c;
  if (!Array.isArray(bindings)) return;
  const saved=bindings.filter(x=>obj(x)&&x.callId===c.callId);
  if (saved.length!==1) return;
  const {originals,digest}=saved[0];
  if (!Array.isArray(originals)||!originals.every(x=>typeof x==='string'))return;
  // Old journals must preserve exact-match plan IDs on crash recovery.
  const positioned=hash(JSON.stringify(['position-v2',c.args,originals]))===digest;
  if(!positioned&&hash(JSON.stringify([c.args,originals]))!==digest)return;
  return inflate(c,originals,positioned);
}
