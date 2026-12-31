import type {Workspace} from '../contracts/index.js';
import {cleanText} from '../context/sanitize.js';
import {symbols,type FileSymbols} from './project-symbols.js';
import {workspaceMeta} from '../workspace/files.js';
import {decodeBytes,digest,listAllowedTextFiles} from '../workspace/policy.js';
import {sensitive} from './local.js';

const codeFile=/\.(?:gd|[cm]?[jt]sx?|py|rs|cs|java|cpp|cc|cxx|c\+\+|hpp|hh|hxx|h\+\+|inl)$/u;

export class SymbolCatalog {
  // Bounded, in-process, one workspace. Never reuse a posting solely by path,
  // timestamps or inode. Every lookup rechecks the allowed tree and raw hashes.
  private key='';
  private files=new Map<string,FileSymbols>();
  clear(){this.key='';this.files=new Map();}
  async snapshot(w:Workspace,signal?:AbortSignal){
    signal?.throwIfAborted();
    const meta=await workspaceMeta(w);
    const key=JSON.stringify([w.id,w.root]);
    const previous=this.key===key?this.files:new Map<string,FileSymbols>();
    const files=new Map<string,FileSymbols>();
    let sites=0,rebuilt=0,partial=meta.partial,sourceBytes=0;
    const listing=await listAllowedTextFiles(w.root,(path,b)=>{
      if(!codeFile.test(path))return;
      if(sites>=40000||files.size>=1024||sourceBytes+b.length>8*1024*1024||
         cleanText(path)!==path||path.length>300){partial=true;return;}
      sourceBytes+=b.length;
      const revision=digest(b);
      let file=previous.get(path);
      if(!file||file.revision!==revision){
        const text=decodeBytes(b).text;
        if(cleanText(text)!==text||sensitive(text)){partial=true;return;}
        file=symbols(path,text,revision);rebuilt++;
      }
      partial||=file.partial;
      sites+=file.sites.length;
      files.set(path,file);
    },signal);
    partial||=listing.partial;
    signal?.throwIfAborted();
    this.files=files;this.key=key;
    return {files,sites,rebuilt,partial};
  }
}

// Only for the initial navigation hint, before any tool is allowed to edit.
// Follow the same admission order and byte caps as SymbolCatalog.snapshot.
export function initialSources(entries:readonly {path:string;bytes:Buffer}[],partial:boolean,signal?:AbortSignal){
  const sources:[string,string][]=[];
  let sourceBytes=0;
  signal?.throwIfAborted();
  for(const {path,bytes} of entries){
    signal?.throwIfAborted();
    if(!codeFile.test(path))continue;
    if(sources.length>=1024||sourceBytes+bytes.length>8*1024*1024||
       cleanText(path)!==path||path.length>300){partial=true;continue;}
    sourceBytes+=bytes.length;
    const text=decodeBytes(bytes).text;
    if(cleanText(text)!==text||sensitive(text)){partial=true;continue;}
    sources.push([path,text]);
  }
  return {sources,partial};
}
