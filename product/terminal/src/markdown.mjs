// Only trusted style codes are generated here. Text stays plain until after wrapping.
export function markdown(source){
 const lines=[],plain=String(source).replace(/\r\n?/g,'\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ')
 let fence=''
 for(let s of plain.split('\n')){
   const mark=s.match(/^\s*(```|~~~)([\w.+#-]*)\s*$/)
   if(mark&&(!fence||fence===mark[1])){
     if(!fence&&mark[2])lines.push({text:'  '+mark[2],tone:'muted'})
     fence=fence?'':mark[1];continue
   }
   if(fence){lines.push({tone:'code',text:'  '+s});continue}
   const title=/^#{1,6}\s+/.test(s)||/^\*\*[^*]+\*\*$/.test(s)
   const quote=/^>\s/.test(s)
   s=s.replace(/^#{1,6}\s+/,'').replace(/^>\s/,'│ ').replace(/^(\s*)[-*+]\s/,'$1• ')
   const text=s.replace(/\x60([^\x60]+)\x60|\*\*([^*]+)\*\*|\[([^\]]{1,180})\]\((https?:\/\/[^\s)]{1,1500})\)/g,(_,code,strong,label,url)=>code??strong??(label+' ('+url+')'))
   lines.push({text,tone:title?'heading':quote?'muted':'plain'})
 }
 return lines
}
