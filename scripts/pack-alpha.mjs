// Assemble the product from runtime import graphs, never by packing the checkout.
import {build} from 'esbuild';
import {mkdtempSync,readFileSync,mkdirSync,rmSync,copyFileSync,writeFileSync,existsSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';

const root=fileURLToPath(new URL('../',import.meta.url));
const read=p=>JSON.parse(readFileSync(join(root,p),'utf8'));
const pkg=read('package.json');
const stage=mkdtempSync(join(tmpdir(),'sh-pack-'));
const out=resolve(process.argv[2]??join(root,'dist','alpha'));
const npm=process.env.npm_execpath??join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js');
const check=(ok,msg)=>{if(!ok)throw Error(msg);};
try{
  const {metafile}=await build({absWorkingDir:root,entryPoints:['scripts/shledy.mjs','pi/product-010/session.mjs','pi/product-010/compatible.mjs',
    'pi/core-080/extension.mjs','pi/apply.mjs','pi/engine.mjs','pi/opencode-go.mjs','pi/ui-format.mjs'],
    platform:'node',bundle:true,packages:'external',format:'esm',metafile:true,write:false,outdir:'tmp',logLevel:'silent'});
  const inputs=Object.keys(metafile.inputs).map(p=>p.replaceAll('\\','/'));
  const files=new Set();
  function add(rel,src=rel){
    check(!rel.split('/').some(x=>!x||x==='..'||x.startsWith('.')||x==='node_modules'),'Unsafe file '+rel);
    const path=join(root,src),target=join(stage,rel);
    const st=lstatSync(path);
    check(st.isFile()&&!st.isSymbolicLink(),'Unsafe input '+src);
    mkdirSync(dirname(target),{recursive:true});
    copyFileSync(path,target);
    files.add(rel);
  }
  for(const p of inputs){
    if(p==='package.json'||p==='pi/package.json')continue;
    check(/^(?:scripts\/shledy\.mjs|pi\/.+\.mjs|dist\/src\/.+\.js|product\/090\/src\/.+\.mjs|arena\/lib\/(?:ledger|contracts|integrity)\.mjs|tournament\/(?:bridge|codex|competitors|launch)\.mjs)$/.test(p)&&
      !/(?:^|\/)(?:tests?|reports?|fixtures?|bench|qa)(?:\/|\.)|\.test\./.test(p),'Unexpected runtime file '+p);
    add(p);
  }
  add('LICENSE');add('licenses/OpenCode-MIT.txt');add('pi/mono/shledy.svg');add('docs/mono-020.md');add('README.md','docs/alpha-010.md');
  for(const l of ['FreeHand-MIT.txt','FreeHand-THIRD_PARTY_NOTICES.md'])add('licenses/'+l);
  const native='native/intelligence-r03/target/release/shledy_intelligence_r03.node';
  const r04Exe='native/intelligence-r04/target/release/shledy-intelligence-r04.exe';
  if(process.platform==='win32'&&process.arch==='x64'&&existsSync(join(root,native)))add(native);
  if(process.platform==='win32'&&process.arch==='x64'&&existsSync(join(root,r04Exe)))add(r04Exe);
  if(process.platform==='win32'&&process.arch==='x64'){
    const broker='native/windows/build/arena/arena.exe';
    check(createHash('sha256').update(readFileSync(join(root,broker))).digest('hex')==='8033054680082d4cab3b1a07f0ef644fb13cd2f7f4e84d527bf39e698e9e8e95','Windows isolation helper mismatch');
    add(broker);
  }
  const pi=read('pi/package.json');
  const dependencies={...pi.dependencies,'@earendil-works/pi-tui':pi.dependencies['@earendil-works/pi-coding-agent'],
    ...read('pi/core-071/parser/package.json').dependencies,jose:pkg.dependencies.jose};
  for(const value of Object.values(metafile.inputs))for(const item of value.imports){
    if(item.external&&!item.path.startsWith('node:'))check(Object.hasOwn(dependencies,item.path)||Object.hasOwn(pkg.optionalDependencies,item.path),'Missing dependency '+item.path);
  }
  function manifest(p,data){
    writeFileSync(join(stage,p),JSON.stringify(data,null,2)+'\n');
    files.add(p);
  }
  manifest('pi/package.json',{name:pi.name,private:true,type:'module',version:pkg.version});
  manifest('package.json',{name:pkg.name,version:pkg.version,description:pkg.description,private:true,
    type:'module',license:pkg.license,engines:pkg.engines,bin:{shledy:pkg.bin.shledy},
    ...(files.has(native)?{os:['win32'],cpu:['x64']}:{}),dependencies,optionalDependencies:pkg.optionalDependencies});
  mkdirSync(out,{recursive:true});
  check(existsSync(npm),'Use npm run pack:alpha');
  const res=spawnSync(process.execPath,[npm,'pack','--offline','--json','--ignore-scripts','--pack-destination',out],{cwd:stage,encoding:'utf8',windowsHide:true});
  check(res.status===0,res.stderr);
  const [info]=JSON.parse(res.stdout);
  const actual=new Set(info.files.map(x=>x.path));
  check(actual.size===files.size&&[...files].every(p=>actual.has(p)),'Archive content mismatch');
  const archive=join(out,info.filename);
  console.log(JSON.stringify({archive,sha256:createHash('sha256').update(readFileSync(archive)).digest('hex'),
    files:files.size,bytes:info.size,unpacked:info.unpackedSize,rust:files.has(native),r04:files.has(r04Exe)},null,2));
}finally{rmSync(stage,{recursive:true,force:true,maxRetries:4});}
