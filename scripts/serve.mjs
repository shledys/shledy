import pkg from '../package.json' with {type:'json'}
import {createServer} from 'node:http'
import {createReadStream,statSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
const test=process.argv.includes('--test')
const base=new URL('../',import.meta.url)
const types={html:'text/html',css:'text/css',js:'text/javascript',svg:'image/svg+xml',ps1:'text/plain',zip:'application/zip'}
createServer((req,res)=>{
 const url=new URL(req.url,'http://127.0.0.1')
 const old={'/index.html':'/','/docs.html':'/docs','/docs/':'/docs'}
 if(old[url.pathname]){res.writeHead(308,{Location:old[url.pathname]+url.search}).end();return}
 const path=url.pathname==='/'?'index.html':/^\/docs(?:\/[a-z0-9-]+){0,2}$/.test(url.pathname)?'docs.html':url.pathname.slice(1)
 const release=path==='install.ps1'||['zip','tar.xz'].some(ext=>path==='releases/shledy-'+pkg.version+'-win-x64.'+ext)
 if(!/^[a-zA-Z0-9.-]+\.(html|css|js|svg)$/.test(path)&&!release){res.writeHead(404).end();return}
 const file=fileURLToPath(new URL(release?'release/'+path.split('/').at(-1):'site/'+path,base))
 const s=statSync(file,{throwIfNoEntry:false})
 if(!s?.isFile()){res.writeHead(404).end();return}
 res.writeHead(200,{'Content-Length':s.size,'Content-Type':types[path.split('.').at(-1)]??'application/x-xz','X-Content-Type-Options':'nosniff','Cache-Control':'no-store'})
 createReadStream(file).pipe(res)
}).listen(test?0:8791,'127.0.0.1',function(){console.log('http://127.0.0.1:'+this.address().port)})
