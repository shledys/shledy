import {get} from 'node:https'
import {lookup} from 'node:dns/promises'
import {isIP} from 'node:net'
import {decodeBytes} from '../../dist/src/workspace/policy.js'

function deny(){throw Error('NETWORK_DENIED')}
export function publicUrl(input){
 if(typeof input!=='string'||input.length>1024||/[\s\\\x00-\x1f]/.test(input))deny()
 const u=new URL(input)
 if(u.protocol!=='https:'||u.port||u.username||u.password||u.hash||
    !/^[a-z0-9.-]+\.[a-z]{2,63}$/.test(u.hostname)||/(^|\.)(localhost|internal|local|lan|home|arpa|onion)$/.test(u.hostname)||
    /token|password|secret|api[_-]?key|signature/i.test(decodeURIComponent(u.search)))deny()
 return u
}
export function publicIPv4(ip){
 if(isIP(ip)!==4)return false
 const [a,b,c]=ip.split('.').map(Number)
 return a>0&&a<224&&a!==10&&a!==127&&!(a===100&&b>=64&&b<128)&&!(a===169&&b===254)&&
   !(a===172&&b>=16&&b<=31)&&!(a===192&&[0,88,168].includes(b))&&
   !(a===198&&(b===18||b===19||b===51&&c===100))&&!(a===203&&b===0&&c===113)&&ip!=='168.63.129.16'
}
export async function publicGet(input,signal){
 const u=publicUrl(input)
 const timeout=AbortSignal.timeout(12000)
 const stop=signal?AbortSignal.any([signal,timeout]):timeout
 stop.throwIfAborted()
 const addresses=await lookup(u.hostname,{family:4,all:true})
 if(!addresses.length||addresses.some(a=>!publicIPv4(a.address)))deny()
 stop.throwIfAborted()
 // Connect only to the checked address. Keep Host, SNI and TLS validation on the original name.
 return new Promise((ok,no)=>{
   const req=get(u,{agent:false,signal:stop,family:4,rejectUnauthorized:true,
     lookup:(host,opts,cb)=>cb(null,addresses[0].address,4),headers:{Accept:'text/*, application/json'}},res=>{
     if(res.statusCode!==200||! /^(text\/|application\/(json|xml|javascript))/i.test(res.headers['content-type']??'')){
       res.destroy();no(Error('HTTP_DENIED'));return
     }
     const chunks=[]
     let size=0
     res.on('error',no).on('data',chunk=>{
       if((size+=chunk.length)>524288)res.destroy(Error('TOO_LARGE'))
       else chunks.push(chunk)
     }).on('end',()=>{
       try{ok(JSON.stringify({untrusted:true,text:decodeBytes(Buffer.concat(chunks)).text.slice(0,12000)}))}catch(e){no(e)}
     })
   })
   req.on('error',no)
 })
}
