import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createIntelligence as r03, loadNativeTools as loadR03Tools} from '../intelligence-r03/index.mjs';
import {createIntelligence as r02} from '../intelligence-070/index.mjs';
import {createIntelligence as createR04, executable as R04_EXE} from '../intelligence-r04/index.mjs';

export {R04_EXE, createR04};

const R03_ADDON=fileURLToPath(new URL('../../native/intelligence-r03/target/release/shledy_intelligence_r03.node',import.meta.url));
let cachedTools=null;

function r03OrR02({primary,previous}){
 const current=primary({addonPath:R03_ADDON});
 if(current.backend==='rust')return {...current,generation:'r03'};
 void current.close();
 const old=previous({addonPath:fileURLToPath(new URL('../../native/intelligence-070/target/release/shledy_intelligence_070.node',import.meta.url))});
 return {...old,generation:old.backend==='rust'?'r02':'unavailable'};
}

function r04Collector({r04,r04Executable,primary,previous}){
 let engine=null,fallback=null,closed=false;
 const getFallback=()=>{
   if(!fallback)fallback=r03OrR02({primary,previous});
   return fallback;
 };
 return {
   backend:'rust',
   generation:'r04',
   async collect(request){
     if(closed)throw Error('INTELLIGENCE_CLOSED');
     try{
       if(!engine)engine=r04('shledy',{executable:r04Executable});
       const sources=Array.isArray(request?.sources)?request.sources:[];
       if(!sources.length)return {backend:'rust',generation:'r04',ranges:[],abstained:true};
       await engine.sync({sources,writable:sources.map(s=>s.path)});
       const plan=await engine.plan({
         task:request.task,
         targets:request.targets??[],
         maxBytes:request.maxBytes,
         maxRanges:request.maxRanges,
         ...(request.cochange?{cochange:request.cochange}:{}),
       });
       const ranges=(plan?.blocks??[])
         .filter(b=>b.level===2)
         .map(b=>({path:b.path,revision:b.revision,startLine:b.startLine,endLine:b.endLine}));
       if(ranges.length&&!plan.abstained){
         return {backend:'rust',generation:'r04',ranges,strategy:plan.strategy,abstained:false};
       }
     }catch{
       if(engine){try{await engine.close();}catch{} engine=null;}
     }
     return getFallback().collect(request);
   },
   async close(){
     closed=true;
     const e=engine;engine=null;
     const f=fallback;fallback=null;
     if(e)try{await e.close();}catch{}
     if(f)try{await f.close();}catch{}
   }
 };
}

// Load only the builds beside this Core. Never resolve native code relative to a candidate.
export function intelligence({primary=r03,previous=r02,r04=createR04,r04Executable=R04_EXE,env=process.env}={}){
 const mode=String(env?.SHLEDY_INTELLIGENCE??'').trim().toLowerCase();
 if(mode!=='r03'&&typeof r04Executable==='string'&&r04Executable&&existsSync(r04Executable)){
   return r04Collector({r04,r04Executable,primary,previous});
 }
 return r03OrR02({primary,previous});
}

export function nativeTools(options){
 if(options&&Object.hasOwn(options,'addonPath'))return loadR03Tools(options);
 if(!cachedTools)cachedTools=loadR03Tools({addonPath:R03_ADDON});
 return cachedTools;
}
