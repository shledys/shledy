import {sqlitePath} from "../workspace/sqlite-path.js";
import { mkdirSync, lstatSync, openSync, closeSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { CompactEncrypt, compactDecrypt } from 'jose';
import { Failure } from '../provider/http.js';

export interface KeyStore { get(id:string):Promise<Uint8Array|null>;set(id:string,bytes:Uint8Array):Promise<void> }
class SystemKeys implements KeyStore {
 private async entry(id:string){
  try{
   // Optional native component: no plaintext/keyutils fallback on headless Linux.
   const {AsyncEntry}=await import('@napi-rs/keyring');
   if(!['win32','darwin','linux'].includes(process.platform))throw Error();
   return new AsyncEntry('local-coding-agent/siwc/v1',id,process.platform==='linux'?{linux:{store:'secret-service'}}:undefined);
  }catch{throw unavailable();}
 }
 async get(id:string){try{const v=await(await this.entry(id)).getSecret();return v==null?null:Uint8Array.from(v);}catch{throw unavailable();}}
 async set(id:string,bytes:Uint8Array){try{await(await this.entry(id)).setSecret(bytes);}catch{throw unavailable();}}
}
const unavailable=()=>new Failure('secure_store_unavailable','Secure user key store unavailable. Unlock it, or explicitly use --memory-only in this process.');
export type Tokens={access:string|null;refresh:string|null;idToken:string;nonce:string;scopes:string[];expires:number;earliestRefresh:number};
export type Registration={clientId:string;subjectHash:string};
type Row=Registration&{sealed:string|null;generation:number};
type Stored=Registration&{tokens:Tokens|null};
type Change<T>={value:T;save?:Stored};
export type View={reg:Registration|null;tokens:Tokens|null;generation:number;hostId:string};
const kvSQL='CREATE TABLE IF NOT EXISTS host (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS profiles(label TEXT PRIMARY KEY, clientId TEXT NOT NULL UNIQUE, subjectHash TEXT NOT NULL, sealed TEXT, generation INTEGER NOT NULL);';
export function digest(x:string){return createHash('sha256').update(x).digest('hex');}
function own(path:string,dir:boolean){
 const s=lstatSync(path);if((dir?!s.isDirectory():!s.isFile())||s.isSymbolicLink()||(!dir&&s.nlink!==1)||
 (process.platform!=='win32'&&((s.mode&0o077)!==0||(process.getuid&&s.uid!==process.getuid()))))throw new Failure('unsafe_auth_storage');
}
function busy(e:unknown){return typeof e==='object'&&e!==null&&'errcode' in e&&typeof e.errcode==='number'&&[5,6].includes(e.errcode&255);}
export class Vault{
 private readonly base:string;private readonly dbPath:string;private readonly keys:KeyStore;
 private memory=new Map<string,Tokens>();
 constructor(stateDir:string,keys?:KeyStore){this.base=resolve(stateDir,'auth');this.dbPath=join(this.base,'profiles.db');this.keys=keys??new SystemKeys();}
 releaseMemory():void{this.memory.clear();}
 private prepare(){
  const root=dirname(this.base);mkdirSync(root,{recursive:true,mode:0o700});const rs=lstatSync(root);
  if(!rs.isDirectory()||rs.isSymbolicLink()||(process.platform!=='win32'&&(rs.mode&0o022)!==0))throw new Failure('unsafe_auth_storage');
  mkdirSync(this.base,{recursive:true,mode:0o700});own(this.base,true);
  try{closeSync(openSync(this.dbPath,'wx',0o600));}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
  own(this.dbPath,false);
  for(const suffix of ['-journal','-wal','-shm']){const side=this.dbPath+suffix;const st=lstatSync(side,{throwIfNoEntry:false});if(st&&(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||(process.platform!=='win32'&&process.getuid&&st.uid!==process.getuid())))throw new Failure('unsafe_auth_storage');}
 }
 // OS file locking in SQLite works across processes, including on Windows; no stale PID lock after crash.
 // Never block Node's event loop on a writer that may itself be awaiting an HTTP response.
 private async transaction<T>(fn:(db:DatabaseSync)=>Promise<T>,signal?:AbortSignal):Promise<T>{
  this.prepare();const until=Date.now()+60_000;
  for(;;){if(signal?.aborted)throw new Failure('aborted');const db=new DatabaseSync(sqlitePath(this.dbPath));
   let began=false;
   try{db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; BEGIN IMMEDIATE');began=true;db.exec(kvSQL);
    const r=await fn(db);db.exec('COMMIT');return r;
   }catch(e){if(began){try{db.exec('ROLLBACK');}catch{}}
    // If a transaction/rotation started, do not repeat a remote exchange even on a local failure.
    if(began||!busy(e)||Date.now()>=until)throw e;
   }finally{db.close();}
   await delay(20,undefined,{signal}).catch(()=>{throw new Failure('aborted');});
  }
 }
 private async key(id:string,create:boolean):Promise<Uint8Array>{
  try{let k=await this.keys.get(id);if(!k&&create){const fresh=Uint8Array.from(randomBytes(32));await this.keys.set(id,fresh);k=await this.keys.get(id);if(!k||!Buffer.from(k).equals(fresh))throw unavailable();}
   if(!k||k.length!==32)throw unavailable();return k;
  }catch{throw unavailable();}
 }
 private host(db:DatabaseSync):string{
  let x=db.prepare('SELECT value FROM host WHERE id=1').get()?.value;
  if(!x){x='urn:uuid:'+randomUUID();db.prepare('INSERT INTO host VALUES(1,?)').run(x);}
  if(typeof x!=='string'||!/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x))throw new Failure('invalid_host_id');
  return x;
 }
 async eraseUnreadable(label:string,memory:boolean){
  // Explicit logout still drops the ciphertext if the OS vault was locked/lost. Never invent a remote acknowledgement.
  await this.transaction(async db=>{if(!memory)db.prepare('UPDATE profiles SET sealed=NULL,generation=generation+1 WHERE label=?').run(label);});this.memory.delete(label);
 }
 async use<T>(label:string,memory:boolean,prepareKey:boolean,fn:(v:View)=>Promise<Change<T>>,signal?:AbortSignal):Promise<T>{
  let memCommit:Tokens|null|undefined;const res=await this.transaction(async db=>{
   const hostId=this.host(db),keyId=digest(hostId+'\0'+label);const row=db.prepare('SELECT clientId,subjectHash,sealed,generation FROM profiles WHERE label=?').get(label) as Row|undefined;
   let key:Uint8Array|undefined;if(!memory&&(prepareKey||row?.sealed))key=await this.key(keyId,!row?.sealed);
   let tokens:Tokens|null=memory?this.memory.get(label)??null:null;
   if(!memory&&row?.sealed){try{
    const out=await compactDecrypt(row.sealed,key!,{keyManagementAlgorithms:['dir'],contentEncryptionAlgorithms:['A256GCM']});
    if(out.protectedHeader.kid!==keyId)throw Error();const data=JSON.parse(new TextDecoder().decode(out.plaintext)) as Stored;
    if(data.clientId!==row.clientId||data.subjectHash!==row.subjectHash||!data.tokens||typeof data.tokens.idToken!=='string'||!Array.isArray(data.tokens.scopes)||!Number.isFinite(data.tokens.expires))throw Error();
    tokens=data.tokens;
   }catch{throw new Failure('credential_record_unreadable');}}
   const r=await fn({reg:row?{clientId:row.clientId,subjectHash:row.subjectHash}:null,tokens,generation:row?.generation??0,hostId});
   if(r.save){const st=r.save;
    // A profile and issued registration may only be associated after verified OAuth identity.
    if(row&&(row.clientId!==st.clientId||row.subjectHash!==st.subjectHash))throw new Failure('profile_identity_mismatch');
    const used=db.prepare('SELECT label FROM profiles WHERE clientId=? AND label<>?').get(st.clientId,label);
    if(used)throw new Failure('registration_belongs_to_other_profile');
    let sealed:string|null=memory?row?.sealed??null:null;
    if(memory){memCommit=st.tokens;}else if(st.tokens){
     key??=await this.key(keyId,!row?.sealed);sealed=await new CompactEncrypt(new TextEncoder().encode(JSON.stringify(st))).setProtectedHeader({alg:'dir',enc:'A256GCM',kid:keyId}).encrypt(key);
    }
    db.prepare('INSERT INTO profiles VALUES(?,?,?,?,1) ON CONFLICT(label) DO UPDATE SET sealed=excluded.sealed,generation=generation+1').run(label,st.clientId,st.subjectHash,sealed);
   }return r.value;
  },signal);
  if(memCommit!==undefined){if(memCommit)this.memory.set(label,memCommit);else this.memory.delete(label);}return res;
 }
}
