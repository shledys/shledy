/** Owner-registered Stage16 scope is host-only. It narrows actual mutations,
 * does not grant permissions or turn a permission-only prompt into work. */
import {validateRelative} from '../workspace/policy.js';
import {classifyIntent} from './intent.js';
import {stage14TaskPaths} from './stage14-progress.js';
export function isStage16OwnerWriteScope(x:unknown):x is string[]{
 if(!Array.isArray(x)||!x.length||x.length>32||new Set(x).size!==x.length||process.platform==="win32"&&new Set(x.map(v=>typeof v==="string"?v.toLowerCase():v)).size!==x.length)return false;
 return x.every(v=>{try{return typeof v==='string'&&validateRelative(v)===v&&!/[?*]/u.test(v);}catch{return false;}});
}
/** A single exact registered file can disambiguate a missing lexical write
 * hint only if the whole owner task positively requests a tree change and
 * the owner literally mentions that exact file. No basename/suffix alias,
 * permission-only text, multiple registered targets or broad guessing. */
export function stage16RegisteredTarget(task:string,scope:unknown):string[]{
 if(!isStage16OwnerWriteScope(scope)||scope.length!==1)return [];
 const intent=classifyIntent(task,true);
 if(intent.goal!=='change'||intent.constraints.noTreeWrites)return [];
 return stage14TaskPaths(task).mentions.includes(scope[0]!)?[scope[0]!]:[];
}
