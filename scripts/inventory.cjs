// Run with npm run inventory. Inspect locked tarballs, including optional targets.
const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert')
const pacote=require(path.resolve(path.dirname(process.env.npm_execpath),'../node_modules/pacote'))
const packages=Object.entries(require('../package-lock.json').packages).filter(([k])=>k)
const result=[]
async function work(){
 while(packages.length){
 const [k,m]=packages.pop()
 const dir=fs.mkdtempSync(path.join(require('os').tmpdir(),'sh-dep-'))
 try{
 assert(m.resolved.startsWith('https://registry.npmjs.org/')&&m.integrity.startsWith('sha512-'))
 await pacote.extract(m.resolved,dir,{integrity:m.integrity,ignoreScripts:true,preferOffline:true,retry:{retries:1}})
 const pkg=JSON.parse(fs.readFileSync(path.join(dir,'package.json')))
 assert.equal(m.version,pkg.version)
 const evidence=fs.readdirSync(dir).filter(x=>/^(license|copying|notice|licence|copyright)/i.test(x))
 result.push({path:k,name:pkg.name,version:m.version,license:m.license,declared:pkg.license,evidence,script:!!m.hasInstallScript,dev:!!m.dev,optional:!!m.optional})
 } finally {fs.rmSync(dir,{force:true,recursive:true,maxRetries:4})}
 }
}
Promise.all(Array.from({length:5},work)).then(()=>{
 result.sort((a,b)=>a.path.localeCompare(b.path,'en'))
 fs.writeFileSync('audit/npm.json',JSON.stringify(result,null,2)+'\n')
 console.log(result.length,'packages. Exceptions',result.filter(x=>!x.evidence.length||x.declared!==x.license).map(x=>x.name))
})