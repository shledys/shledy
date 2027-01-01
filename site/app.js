const $=s=>document.querySelector(s)
const command='irm https://shledy.com/install.ps1 | iex'
const icon='<svg viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.6" fill="none"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 5V4q0-1-2-1H5Q3 3 3 5v9q0 2 2 2h1"/></svg>'
$('header').innerHTML='<a class="brand" href="index.html"><img src="shledy.svg" alt="">shledy</a><nav><a href="docs.html">Docs</a><a href="docs.html#release">Changelog</a><a href="https://github.com/shledys/shledy" target="_blank" rel="noopener noreferrer">GitHub <span aria-hidden="true">↗</span></a><button aria-label="Search docs"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="8" cy="8" r="6"/><path d="m13 13 5 5"/></svg><span>Search docs</span><kbd>Ctrl K</kbd></button></nav>'
$('footer').innerHTML='<a href="index.html">Shledy / 0.1 Alpha</a><a href="docs.html#security">Security ↗</a><a href="docs.html#license">License ↗</a>'
const keys=Object.keys(pages)
function install(){
 const btn=document.createElement('button')
 btn.className='install'
 btn.setAttribute('aria-label','Copy install command')
 btn.innerHTML='<code>'+command+'</code>'+icon
 $('.install').replaceWith(btn)
 btn.onclick=async()=>{try{await navigator.clipboard.writeText(command);btn.querySelector('code').textContent='Copied to clipboard';setTimeout(()=>btn.querySelector('code').textContent=command,1500)}catch{window.prompt('Copy the command',command)}}
}
function docs(){
 const hash=location.hash.slice(1)
 const key=keys.includes(hash)?hash:hash.startsWith('cmd-')?'commands':'install'
 const [title,body]=pages[key],next=keys[keys.indexOf(key)+1]
 document.title=title+' — Shledy'
 $('aside').innerHTML='<b>Documentation</b>'+keys.map(k=>'<a class="'+(k===key?'active':'')+'" href="#'+k+'">'+pages[k][0]+'</a>').join('')
 $('article').innerHTML='<div class="kicker">Shledy / Docs</div><h1>'+title+'</h1>'+body+(next?'<a class="next" href="#'+next+'">Next &nbsp;→&nbsp; '+pages[next][0]+'</a>':'')
 if($('.install'))install()
 $('aside .active').scrollIntoView({inline:'nearest',block:'nearest'})
 scrollTo(0,0)
 if(hash.startsWith('cmd-'))document.getElementById(hash)?.scrollIntoView({block:'center'})
}
const box=document.createElement('dialog')
document.body.appendChild(box)
box.innerHTML='<input type="search" aria-label="Search documentation" placeholder="Find a command or guide…"><div id="hits"></div><button>Close · Esc</button>'
const field=$('dialog input')
function search(){
 const q=field.value.trim().toLowerCase()
 const hits=Object.entries(commands).filter(([k])=>q&&('/'+k).includes(q)).map(([k])=>'<a href="docs.html#cmd-'+k+'">/'+k+'</a>')
 $('#hits').innerHTML=hits.concat(keys.filter(k=>pages[k].join(' ').toLowerCase().includes(q)).map(k=>'<a href="docs.html#'+k+'">'+pages[k][0]+'</a>')).join('')||'<p>No results. Try “model” or “diff”.</p>'
}
field.oninput=search
$('nav button').onclick=()=>{field.value='';search();box.showModal();field.focus()}
box.onclick=e=>{if(e.target.closest('a,button'))box.close()}
document.addEventListener('keydown',e=>{
 if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();$('nav button').click()}
 if(box.open&&e.key==='Enter'&&e.target===field&&$('#hits a')){
  e.preventDefault()
  const url=$('#hits a').href
  box.close()
  location.assign(url)
 }
})
if($('article')){docs();window.onhashchange=docs}else{
 install()
 const examples=['› Where is the cart subtotal calculated?\n\n  Read  src/cart.ts\n  Read  tests/cart.test.ts\n\nThe subtotal adds unit prices but ignores quantity.','› /plan Inspect the subtotal | Fix quantity | Add a test\n\n  [next]  Inspect the subtotal\n  [    ]  Fix quantity\n  [    ]  Add a test\n\n› /next','› /diff\n\n  src/cart.ts\n  − return sum + item.price\n  + return sum + item.price * item.quantity\n\n  tests/cart.test.ts   +1 case']
 let ix=0,timer
 function show(i,play){
 clearInterval(timer);ix=i
 document.querySelectorAll('#tabs button').forEach((el,n)=>el.setAttribute('aria-pressed',n===i))
 const t=examples[i],out=$('#screen')
 out.textContent=t
 if(play&&!matchMedia('(prefers-reduced-motion: reduce)').matches){let n=0;timer=setInterval(()=>{out.textContent=t.slice(0,n+=3);if(n>=t.length)clearInterval(timer)},15)}
 }
 document.querySelectorAll('#tabs button').forEach((b,i)=>b.onclick=()=>show(i,true))
 $('#replay').onclick=()=>show(ix,true);show(0)
 const canvas=$('canvas'),c=canvas.getContext('2d')
 const path=new Path2D('M29 0H155V30H182V64H126V38H58V79H125V103H153V126H182V176H153V212H26V180H0V145H54V173H122V118H29V85H0V30H29Z M189 176H223V212H189Z')
 function draw(t){
 c.clearRect(0,0,1000,900)
 c.save();c.translate(98,174);c.transform(3.07,-.24,0,3.07,0,0)
 for(let j=56;j>=0;j--){c.save();c.translate(j*.7,-j*.59);c.fillStyle=j?'#000':'#fafafa';c.fill(path);c.lineWidth=.24;c.strokeStyle='#fafafa';c.stroke(path);c.restore()}
 c.clip(path)
 for(let x=0;x<230;x+=2.75)for(let y=0;y<220;y+=2.75){
 let f=(1+Math.sin(x*.038+y*.023+t))*.5
 c.fillStyle='#000';c.fillRect(x,y,.24+1.38*f,.24+1.38*f)
 }
 c.restore()
 }
 draw(0)
 if(!matchMedia('(prefers-reduced-motion: reduce)').matches){let t=0;setInterval(()=>{if(!document.hidden&&canvas.getBoundingClientRect().bottom>0)draw(t+=.048)},90)}
}
