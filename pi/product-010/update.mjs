
import {spawnSync} from 'node:child_process';
import {resolve,dirname,join} from 'node:path';
import {parseArgs} from 'node:util';
import {readFileSync,mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {checkedRoot} from '../../dist/src/workspace/policy.js';

// Install an owner-selected release side by side. Never replace a running install.
export async function update(args){
  const {values:{archive,sha256,prefix}}=parseArgs({args,options:{archive:{type:'string'},sha256:{type:'string'},prefix:{type:'string'}}});
  if(!archive||!prefix||!/^[a-f0-9]{64}$/.test(sha256))throw Error('INVALID_UPDATE');
  const bytes=readFileSync(resolve(archive));
  if(createHash('sha256').update(bytes).digest('hex')!==sha256)throw Error('CHECKSUM_MISMATCH');
  const dir=resolve(prefix);
  await checkedRoot(dirname(dir));
  const npm=[join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js'),
    ...(process.env.LOCALAPPDATA?[join(process.env.LOCALAPPDATA,'Programs/nodejs/node_modules/npm/bin/npm-cli.js')]:[]),
    join(dirname(process.execPath),'../lib/node_modules/npm/bin/npm-cli.js')].find(existsSync);
  if(!npm)throw Error('NPM_UNAVAILABLE');
  mkdirSync(dir,{mode:0o700});
  const pkg=join(dir,'release.tgz');
  writeFileSync(pkg,bytes,{flag:'wx'});
  const result=spawnSync(process.execPath,[npm,'install','--prefix',dir,'--offline','--ignore-scripts','--no-fund','--no-audit',pkg],{cwd:dir,stdio:'ignore',windowsHide:true,timeout:120000});
  if(result.status!==0)throw Error('OFFLINE_INSTALL_FAILED');
  const mod=join(dir,'node_modules/shledy');
  const manifest=JSON.parse(readFileSync(join(mod,'package.json'),'utf8'));
  const entry=join(mod,'scripts/shledy.mjs');
  if(manifest.name!=='shledy'||!existsSync(entry))throw Error('INVALID_RELEASE');
  const check=spawnSync(process.execPath,[entry,'--version','--json'],{cwd:dir,encoding:'utf8',windowsHide:true,timeout:15000});
  if(check.status!==0||JSON.parse(check.stdout).version!==manifest.version)throw Error('INSTALL_VERIFY_FAILED');
  if(process.platform==='win32'){
    const local=process.env.LOCALAPPDATA;
    const runtime=local&&process.execPath.toLowerCase().startsWith(local.toLowerCase()+'\\')
      ?'%LOCALAPPDATA%'+process.execPath.slice(local.length).replaceAll('%','%%')
      :process.execPath.replaceAll('%','%%');
    const wrapper=['@echo off','setlocal DisableDelayedExpansion','"'+runtime+'" "%~dp0node_modules\\shledy\\scripts\\shledy.mjs" %*','exit /b %errorlevel%',''].join('\r\n');
    writeFileSync(join(dir,'shledy.cmd'),wrapper,{flag:'wx'});
  }
  return {status:'installed',entry,version:manifest.version,sha256};
}
