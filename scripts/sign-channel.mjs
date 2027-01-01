// Receive a base64 PKCS8 Ed25519 key through stdin. Never pass it via argv.
import {readFileSync,writeFileSync} from 'node:fs'
import {sign,createHash} from 'node:crypto'
import {decode} from '../pi/integration/channel.mjs'
import pkg from '../package.json' with {type:'json'}
const hash=ext=>createHash('sha256').update(readFileSync('release/shledy-'+pkg.version+'-win-x64.'+ext)).digest('hex')
const payload=JSON.stringify({product:'shledy-win-x64',version:pkg.version,zip:hash('zip'),xz:hash('tar.xz')})
const signature=sign(null,Buffer.from(payload),{key:Buffer.from(readFileSync(0,'utf8').trim(),'base64'),type:'pkcs8',format:'der'}).toString('base64')
const manifest=JSON.stringify({payload,signature})
decode(manifest)
writeFileSync('release/alpha.json',manifest)