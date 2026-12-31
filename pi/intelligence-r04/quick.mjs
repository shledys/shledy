import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {existsSync,writeFileSync,mkdirSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';

const root=fileURLToPath(new URL('../../',import.meta.url)),crate=join(root,'native/intelligence-r04');
const env={...process.env},start=performance.now();
if(process.platform==='win32'&&env.LOCALAPPDATA){
 const dir=join(env.LOCALAPPDATA,'shledy-dev');
 if(existsSync(join(dir,'cargo/bin/cargo.exe'))){
  env.CARGO_HOME=join(dir,'cargo');env.RUSTUP_HOME=join(dir,'rustup');
  const key=Object.keys(env).find(k=>k.toUpperCase()==='PATH')??'Path';
  env[key]=join(dir,'cargo/bin')+';'+process.env.PATH;
 }
}
function exec(cmd,args,cwd=root){
 const out=spawnSync(cmd,args,{cwd,env,encoding:'utf8',windowsHide:true,timeout:120000});
 if(out.error)throw out.error;
 if(out.status!==0){console.error(out.stdout,out.stderr);throw Error('failed: '+args.join(' '))}
 return out.stdout.trim();
}
const args=['--offline','--locked','--release'];
exec('cargo',['build',...args],crate);
const rust=exec('cargo',['test',...args],crate);
const rustChecks=[...rust.matchAll(/ok\. (\d+) passed/g)].reduce((n,m)=>n+Number(m[1]),0);
const js=exec(process.execPath,['--test','--test-reporter=tap','pi/intelligence-r04/engine.test.mjs']);
const nodeChecks=Number(js.match(/# pass (\d+)/)?.[1]);
assert(rustChecks>=5&&nodeChecks>=9);
const check=(file,...params)=>JSON.parse(exec(process.execPath,['pi/intelligence-r04/'+file+'.mjs',...params]));
const result={rustChecks,nodeChecks,r02:check('frozen','--r02'),r03:check('frozen'),transfer:check('transfer'),perf:check('perf')};
result.quickMs=Math.round(performance.now()-start);
const i=process.argv.indexOf('--replay');
if(i>=0){
 const path=process.argv[i+1];assert(path&&existsSync(path));
 for(const limit of [48000,215000]){
 const a=check('replay',path,String(limit));
 assert(a.tasks===38&&a.required>0&&a.covered>=a.required*.98&&a.bytes<=a.baseline*.6);
 result['replay'+limit]=a;
 }
}
result.wallMs=Math.round(performance.now()-start);
if(process.argv.includes('--save')){
 const out=join(root,'reports/intelligence-r04');
 mkdirSync(out,{recursive:true});
 writeFileSync(join(out,'results.json'),JSON.stringify(result,null,2)+'\n');
}
console.log(JSON.stringify(result));
