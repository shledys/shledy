import {win32} from 'node:path';
/** SQLite on Windows may fail when the ordinary spelling plus a journal suffix
 * exceeds Win32 MAX_PATH although Node's filesystem APIs accept it. Pass the
 * extended spelling only for an already validated absolute local drive path;
 * keep the normal spelling for all filesystem-policy and metadata checks.
 * This is not permission to accept arbitrary device/UNC or model paths. */
export function sqlitePath(path:string, platform:string=process.platform):string {
 if(platform!=='win32'||path.length<240||!/^[A-Z]:\\/i.test(path))return path;
 return win32.toNamespacedPath(path);
}
