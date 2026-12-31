import {parseArgs} from 'node:util';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {lstat,mkdir,readFile,unlink} from 'node:fs/promises';
import {checkedFutureDirectory,checkedRoot} from '../../dist/src/workspace/policy.js';
import {writeDurable} from '../../dist/src/workspace/files.js';
import {LocalBudget} from '../../dist/src/budget/index.js';
import {SiwcProvider} from '../../dist/src/provider/index.js';
import {goProfileDir,normalizeProviderName,providerAvailability} from '../../product/090/src/providers.mjs';

const usage='shledy auth status | login chatgpt [--auth-profile NAME] | login opencode-go --stdin | logout PROVIDER --yes';
const fail=()=>{throw Error('Invalid arguments. '+usage);};
const validKey=k=>typeof k==='string'&&/^oc_sk_[A-Za-z0-9_-]{24,250}$/.test(k);
async function readKey(stream){
  if(stream.isTTY)throw Error('Use a private pipe. Do not put credentials in command arguments.');
  let data='';
  for await(const part of stream){
    data+=part;
    if(data.length>512)throw Error('Invalid key');
  }
  if(!validKey(data.trim()))throw Error('Invalid OpenCode Go key');
  return data.trim();
}
export async function manageGo(dir,action,input){
  const root=await checkedFutureDirectory(dir);
  const file=join(root,'auth.json');
  let previous;
  try{
    const st=await lstat(file);
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>16384)throw Error('Unsafe credential path');
    previous=JSON.parse(await readFile(file,'utf8'));
    if(!previous||Object.keys(previous).length!==1||previous['opencode-go']?.type!=='api_key'||
      !validKey(previous['opencode-go'].key))throw Error('Cannot replace a shared or unknown credential file');
  }catch(e){if(e.code!=='ENOENT')throw e;}
  if(action==='logout'){
    if(previous)await unlink(file);
    return;
  }
  if(action!=='login')fail();
  if(previous)throw Error('Profile already exists. Log out explicitly before replacing it.');
  const key=await readKey(input);
  await mkdir(root,{recursive:true,mode:0o700});
  await checkedRoot(root);
  await writeDurable(file,JSON.stringify({'opencode-go':{type:'api_key',key}}),0o600,true);
}

export async function auth(args){
  if(!args.length||args[0]==='--help'){console.log(usage);return;}
  const {values:v,positionals:p}=parseArgs({args,allowPositionals:true,options:{
    'auth-profile':{type:'string'},yes:{type:'boolean'},stdin:{type:'boolean'}}});
  const [action,provider]=p;
  const profile=v['auth-profile']??'default';
  if(!/^[a-zA-Z0-9_-]{1,64}$/.test(profile)||p.length>2)fail();
  const stateDir=resolve(process.env.SHLEDY_090_AUTH_DIR||join(homedir(),'.shledy'));
  const goDir=goProfileDir({...process.env,SHLEDY_090_GO_PROFILE_DIR:''});
  if(action==='status'&&p.length===1&&!v.stdin&&!v.yes){
    for(const a of providerAvailability({coreOk:true,authDir:stateDir,goDir,profile}))
      console.log(a.id+' '+(a.credentialPresent?'credential file present (not validated)':'no credential file'));
    return;
  }
  const id=normalizeProviderName(provider);
  if(!id||!['login','logout'].includes(action)||Boolean(v.yes)!==(action==='logout')||
     Boolean(v.stdin)!==(id==='opencode-go'&&action==='login'))fail();
  if(id==='opencode-go'){
    if(v['auth-profile'])fail();
    await manageGo(goDir,action,process.stdin);
    console.log(action==='login'?'OpenCode Go key stored locally.':'OpenCode Go key removed locally.');
    return;
  }
  const budget=new LocalBudget(':memory:');
  const client=new SiwcProvider({stateDir,profile,budget,experimentalRouting:'both'});
  try{
    if(action==='logout')await client.logout();
    else await client.login({onVisit:url=>console.log('Continue in your browser\n'+url)});
    console.log(action==='logout'?'Signed out of ChatGPT.':'Signed in to ChatGPT.');
  }finally{await client.dispose();budget.close();}
}
