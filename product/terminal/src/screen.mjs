import {markdown} from './markdown.mjs'
import {footerUsage} from './footer.mjs'
import {activity} from './activity.mjs'
import {basename} from 'node:path'
import {visibleWidth,wrapText} from './render.mjs'
import {VERSION} from './constants.mjs'

const ESC='\x1b[',reset=ESC+'0m',white=ESC+'97m',dim=ESC+'90m',plain=ESC+'37m',selected=ESC+'30;107m'
const safe=s=>String(s).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ')
const fit=(s,n)=>{
 s=safe(s)
 if(visibleWidth(s)<=n)return s
 let t='',w=1
 for(const c of s){w+=visibleWidth(c);if(w>n)break;t+=c}
 return t+'…'
}
const fill=(n,c=' ')=>c.repeat(Math.max(0,n))
const logo=['  ▄██████▄   ',' ██▀    ▀▀   ','  ▀█████▄    ',' ▄▄    ▀██   ','  ▀█████▀  ▄ ']
const label={subscription:'Subscription',api:'API',local:'Local',custom:'Custom endpoint'}
const headers={connect:'Provider',model:'Model',effort:'Reasoning effort',permission:'Permissions',permissions:'Permissions',budget:'Budget'}
const place=(y,x=1)=>ESC+y+';'+x+'H'
export function screen(sh){
 const out=sh.output,write=s=>out.write(s)
 const title=process.title
 let operationRow,operationCounts=new Map()
 let composing=false,queued=0,stopping=false,noticeText='',started=0
 let meter,clock,lastPaint=0,draft='',flush
 function resetDraft(){clearTimeout(flush);flush=null;draft=''}
 let previous=[],input={},options=[],active=0,query='',history=[],offset=0,progress='',busy=false
 let splash=sh.env.SHLEDY_NO_ANIMATION!=='1'&&sh.env.REDUCE_MOTION!=='1',tick=0,timer
 let lastWidth=0,wrapped=[],wrapWidth=0
 function paint(){
   const cols=Math.min(500,out.columns||80),height=Math.min(150,out.rows||24)
   if(cols<25||height<8){write(ESC+'2J'+place(1)+'Shledy');previous=[];return}
   const pad=cols<70?1:3,w=cols-pad*2,mid=Math.floor(height/2)
   const lines=Array(height).fill('')
   function at(i,s){if(i>=0&&i<height)lines[i]=s}
   function center(s){return fill((w-visibleWidth(s))>>1)+s}
   function pair(left,right){const gap=w-visibleWidth(left)-visibleWidth(right);return gap>=2?left+fill(gap)+right:fit(left,w)}
   const rule=dim+fill(w,'─')
   const s=sh.getSelection()
   const project=fit(basename(sh.workspace),Math.floor(w*.35))
   const restricted=(sh.turnMode??sh.getMode())!=='build'
   const badge=sh.acp?"Antigravity · Google permissions":[sh.opts?.team?'Team':'',restricted?'Read-only':'',sh.permission==='turbo'?'Turbo · '+(sh.access?.paths.length??1)+((sh.access?.paths.length??1)===1?' folder':' folders')+(sh.offlinePath||restricted||sh.opts?.allowRun||Object.values(sh.restrictions??{}).some(x=>x!=='default')?' · restricted':' · full access'):'Auto',sh.offlinePath?'Offline test':''].filter(Boolean).join(' · ')
   let cy=height-3,cx=pad+4
   if(splash){
     logo.forEach((r,i)=>{if(tick>=4-i)at(mid-4+i,white+center(i===4&&[1,6].includes(tick)?r.replace('▄',' '):r))})
     at(mid+2,white+fill((w-6)>>1)+'shledy'.slice(0,Math.max(0,tick-3)))
   }else{
     at(0,white+' ▄▄▄ ')
     at(1,white+pair('▀█▄▄    shledy   '+dim+project,dim+badge))
     at(2,white+' ▄▄█▀▪')
     at(3,rule)
     const head=4
     const count=Math.min(options.length,7,Math.max(1,height-14))
     const first=Math.max(0,active-count+1)
     let bottom=height-6
     if(count){
       const base=query.split(' ')[0].slice(1)
       const heading=input.dialog?input.promptText:query.includes(' ')?(base==='connect'&&query.split(' ').length>2?'Model':headers[base]):'Commands'
       for(let i=0;i<count;i++){
         const [key,desc]=options[first+i],on=active===first+i
         const right=desc.replace('• ','✓ ').replace(/^(api|local|subscription|custom) · /,(_,k)=>label[k]+' · ')
         const a=fit(heading==='Permissions'?(key==='auto'?'Auto':'Turbo'):key,Math.floor(w*.52)),b=fit(right,w-visibleWidth(a)-6)
         at(bottom-count+1+i,(on?selected:plain)+(on?' > ':'   ')+a+fill(w-visibleWidth(a)-visibleWidth(b)-5)+(on?'':dim)+b+'  ')
       }
       bottom-=count
       at(bottom,dim+pair((heading||'Commands')+'  '+(active+1)+'/'+options.length,'↑↓ select   Enter open   Esc close'))
       at(--bottom,rule)
       bottom--
     }
     if(!history.length&&!busy&&bottom-head>=11){
       const y=Math.floor((bottom+head)/2)
       logo.forEach((l,i)=>at(y-4+i,white+center(l)))
       at(y+2,white+center('shledy'))
       if(!count)at(y+4,dim+center(fit('Shift+Tab  permissions   /folder  folders   /help',w)))
     }
     if(wrapWidth!==w){wrapped=[];wrapWidth=w}
     if(!wrapped.length)for(const [color,text] of history){
       if(visibleWidth(text)<=w)wrapped.push(color+text)
       else for(const l of wrapText(text,w))wrapped.push(color+fit(l,w))
     }
     const entries=busy?[...wrapped]:wrapped
     if(busy&&draft.trim()&&!/^[{\[]/.test(draft.trimStart())){
       for(const {text:line} of markdown(draft.slice(-4096))){
         const text=safe(line)
         if(visibleWidth(text)<=w)entries.push(plain+text)
         else for(const part of wrapText(text,w))entries.push(plain+fit(part,w))
       }
     }
     if(busy)entries.push(white+fit(stopping?'Stopping…':meter?.line()||progress||'Preparing… '+((performance.now()-started)/1000).toFixed(1)+'s',w))
     if(noticeText&&!input.dialog)entries.push(dim+fit(noticeText,w))
     if(busy&&composing)entries.push(dim+fit((queued?'Queued '+queued+' · ':'')+'Enter queue · Esc stop'+(queued?' and send next':''),w))
     const available=Math.max(0,bottom-head)
     offset=Math.max(0,Math.min(offset,entries.length-available))
     const end=entries.length-offset
     entries.slice(Math.max(0,end-available),end).forEach((r,i)=>at(head+1+i,r))
     if(entries.length>available)at(head,dim+fit('PgUp / PgDn   '+(offset?offset+' lines above latest':'history'),w))
     const confirm=input.promptText&&input.promptText!=='❯ '
     const shown=input.dialog?fit(input.shown||'',Math.max(8,w-32)):confirm?fit(input.shown||'',4):input.shown||''
     const prompt=input.dialog?fit(input.promptText,w-14)+' > ':confirm&&input.promptText.startsWith('Allow')?fit(input.promptText,w-7):confirm?fit(input.promptText.replace(/\s*\[y\/N\]\s*$/,''),w-15)+' [y/N] ':'> '
     const hint=busy?(composing?'Type another message':'Ctrl+C  stop'):'Enter a task or / for commands'
     at(height-5,rule)
     at(height-4,white+' '+prompt+(!confirm&&sh.images?.length?'['+sh.images.length+' image] ':'')+(shown?safe(shown):confirm?'':dim+fit(hint,w-4)))
     at(height-3,rule)
     let stats=footerUsage(sh,s.provider)||'v'+VERSION
     if(visibleWidth(stats)>w)stats=stats.replace('week ','7d ').replace('month ','mo ')
     if(visibleWidth(stats)>w)stats=stats.replaceAll(' · ',' ')
     const model=!sh.forced&&!sh.offlinePath&&!sh.currentSessionId&&s.provider==='chatgpt'?'Choose a provider · /connect':s.provider+' / '+s.model+(s.effort==='none'?'':' · '+s.effort)
     const telemetry=busy&&meter?.stats()
     const enough=visibleWidth(model)+visibleWidth(stats)+2<=w
     const live=telemetry&&visibleWidth(model)+visibleWidth(telemetry)+2<=w
     if(enough){
       at(height-2,plain+pair(model,dim+stats))
       if(telemetry)at(height-1,dim+fit(telemetry,w))
     }else{
       at(height-2,plain+(live?pair(model,dim+telemetry):fit(model,w)))
       at(height-1,dim+fill(w-visibleWidth(fit(stats,w)))+fit(stats,w))
     }
     cx=Math.min(cols,pad+2+visibleWidth(prompt)+(!confirm&&sh.images?.length?('['+sh.images.length+' image] ').length:0)+visibleWidth(shown)-(input.after||0))
   }
   const redraw=lastWidth!==cols||previous.length!==height
   let frame=ESC+'?25l'+(redraw?ESC+'2J':'')
   for(let i=0;i<lines.length;i++)if(redraw||previous[i]!==lines[i])frame+=place(i+1,pad+1)+reset+ESC+'2K'+lines[i]+reset
   previous=lines;lastWidth=cols
   write(frame+place(cy,cx)+((busy&&!composing)||splash?'':ESC+'?25h'))
 }
 function stop(){if(!splash)return;splash=false;clearInterval(timer);previous=[]}
 function append(text,color=plain){
   operationRow=null;operationCounts.clear()
   wrapped=[]
   for(const line of String(text).split(/\r?\n/))history.push([color,safe(line)])
   if(history.length>1500)history=history.slice(-1500)
 }
 function resize(){sh.width=out.columns||80;sh.reader?.repaint();paint()}
 return {
   repaint:paint,
   open(){
     write(ESC+'?1049h'+ESC+'?25l')
     if(out===process.stdout)process.title='shledy'
     out.on?.('resize',resize)
     if(splash)timer=setInterval(()=>{if(++tick>=15)stop();paint()},48)
   },
   close(){
     resetDraft();clearInterval(clock);stop();out.off?.('resize',resize)
     write(reset+ESC+'?25h'+ESC+'?1049l')
     if(out===process.stdout)process.title=title
   },
   menu(line,rows,index){query=line;options=rows;active=index},
   preview(text){
     draft=text.slice(-8192)
     if(busy&&!flush)flush=setTimeout(()=>{flush=null;paint()},45)
   },
   notice(text){progress=text;busy=true;options=[];input={};paint()},
   key(key){stop();if(key==='page-up'||key==='page-down'){offset+=(key==='page-up'?1:-1)*Math.max(2,(out.rows||24)-13);paint();return true}offset=0},
   warn(t){noticeText=t;paint()},
   draft(text,n,stop){composing=true;busy=true;queued=n;stopping=stop;noticeText='';input={shown:[...text].slice(-Math.max(8,(out.columns||80)-30)).join('')};paint()},
   frame(state){composing=false;if(state.shown||state.promptText!=='❯ ')stop();input=state;busy=false;paint()},
   start(line){composing=false;started=performance.now();noticeText='';resetDraft();clearInterval(clock);clock=setInterval(()=>{if(busy)paint()},300);clock.unref?.();stop();meter=null;busy=true;offset=0;progress='';options=[];input={};if(history.length)append('');append('> '+line,white);paint()},
   step(ev){
     if((ev.type==='request'||ev.type==='retry')&&!meter){meter=activity();clock??=setInterval(()=>{if(busy&&meter)paint()},450);clock.unref?.()}
     if(!meter)return
     if(ev.type==='request'||ev.type==='delta'||ev.type==='retry')busy=true
     if(ev.type==='request'||ev.type==='operation'||ev.type==='retry')resetDraft()
     const operation=meter.update(ev)
     if(ev.type==='delta'&&ev.phase==='answer'&&ev.text){
       const first=!draft.length
       draft=(draft+ev.text).slice(-65536)
       if(first){lastPaint=Date.now();paint()}
       else flush??=setTimeout(()=>{flush=null;lastPaint=Date.now();paint()},32)
       return
     }
     if(operation&&ev.type==='operation'){
       if(!operationRow){append('',dim);operationRow=history.at(-1)}
       operationCounts.set(operation,(operationCounts.get(operation)??0)+1)
       operationRow[1]='  └ '+[...operationCounts].map(([name,n])=>name+(n>1?' ×'+n:'')).join(' · ')+(operationCounts.has('PowerShell')||operationCounts.has('Shell')?' · live shell, no undo':'')
       wrapped=[]
     }
     if(ev.type==='delta'&&Date.now()-lastPaint<200)return
     lastPaint=Date.now();paint()
   },
   append,
   async result(result){
     resetDraft();clearInterval(clock);clock=null
     const d=result.data
     if(!d?.sessionId||!Object.hasOwn(d,'answer')){if(result.text)append(result.text);return}
     if(d.answer){
       append('')
       for(const {text,tone} of markdown(d.answer))append(text,tone==='heading'?ESC+'1;97m':tone==='muted'?dim:tone==='code'?white:plain)
     }
     if(d.audit?.review?.length)append('Review requested items '+d.audit.review.join(', ')+' · /quality',white)
     if(d.team?.review){
       const r=d.team.review
       if(d.team.local)append('Local '+d.team.local.backend+' · '+d.team.local.count+' hunks · evidence '+d.team.evidence?.status,dim)
       append('Model review '+r.reviewed+'/'+r.total+' hunks · '+r.status+' · diagnostic '+d.team.check,dim)
       for(const f of r.findings)append(f.path+':'+f.line+' · '+f.issue,dim)
     }
     if(d.workers?.length)append(d.workers.length+' adviser reports · /team show',dim)
     if(d.changed){
       try{
         const data=(await sh.cmdDiff({args:[d.sessionId]})).data
         let n=0
         for(const line of data.diff.split('\n')){
           if(line.startsWith('+++ ')){append('');append('  '+line.slice(4).replace(/^b\//,''),white)}
           else if(/^[+-]/.test(line)&&!line.startsWith('--- '))append('  '+line[0]+'  '+line.slice(1),line.startsWith('+')?white:dim)
           else continue
           if(++n===12){append('  … /diff',dim);break}
         }
       }catch{append('Preview unavailable. /diff',dim)}
       append('')
       append((d.autoApplied?'Applied   +':'Staged   +')+d.diff.insertions+'  -'+d.diff.deletions+'    ·    '+(d.verification==='unverified'?'Tests unverified':(d.audit?.check??'verification')+' '+d.verification))
       append(d.autoApplied?'/diff    /quality    /undo    /why':'/diff    /quality    /why',dim)
     }
     if(!d.complete&&d.lastStop==='INCOMPLETE'&&(d.scope?.requestLimitReached??(d.usage?.physicalPosts===sh.maxRequests))){
       append('Paused at the local request limit. /resume to continue · /budget to adjust',dim)
       return true
     }
     if(!d.complete&&/^(?:SUBSCRIPTION_SHARING_(?:WORKPLACE_INDIVIDUAL_)?USAGE_LIMIT_EXCEEDED|RATE_LIMITED|QUOTA_EXCEEDED|USAGE_LIMIT_EXCEEDED|(?:GO_)?HTTP_429)$/i.test(String(d.lastStop??''))){
       append('Limit reached. Stopped without retrying. Check /usage',dim)
       return true
     }
     if(!d.complete)append('Status   '+d.status+'  '+(d.lastStop||''),white)
   }
 }
}
