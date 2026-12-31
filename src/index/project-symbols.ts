// Lexical navigation, not name resolution. Keep identifiers and coordinates only.
export type Site = {
  name:string;
  line:number;
  kind:'def'|'type'|'signal'|'call'|'connect'|'emit'|'field';
  owner?:string;
  handler?:string;
};
export type FileSymbols = {revision:string;sites:Site[];partial:boolean;lines:number};
const ident=/^[\p{L}_$][\p{L}\p{N}_$]{0,95}$/u;
const token=/[\p{L}_$][\p{L}\p{N}_$]*|=>|[().:{}=,]/gu;
const modifiers=new Set('public private protected static async export default pub abstract override final virtual readonly'.split(' '));
const skip=new Set('if while for switch catch match return function func def fn elif assert super new'.split(' '));
const dynamic=new Map<string,Site['kind']>([['call','call'],['call_deferred','call'],['emit_signal','emit'],['connect','connect']]);
const typed=new Set(['class','class_name','interface','struct','enum','trait']);
const functions=new Set(['func','def','function','fn']);
const isId=(s:string|undefined):s is string=>!!s&&ident.test(s);

export function symbols(path:string,text:string,revision:string):FileSymbols {
  const gd=path.endsWith('.gd'),python=path.endsWith('.py'),indented=gd||python;
  let quote='',block=false,depth=0;
  let owner:{name:string;indent:number;depth:number}|undefined;
  const sites:Site[]=[];
  const rows=text.split('\n');
  if(rows.at(-1)==='')rows.pop();
  const partial=()=>({revision,sites,lines:rows.length,partial:true});
  for(let i=0;i<rows.length;i++){
    const row=rows[i]!;
    if(i>=30000||row.length>8192||sites.length>=3000)return partial();
    // Mask comments and strings before tokenization. Preserve only a literal
    // identifier in the first argument of known Godot dispatch methods.
    let code='';
    for(let j=0;j<row.length;j++){
      const c=row[j]!,next=row[j+1];
      if(block){
        if(c==='*'&&next==='/'){block=false;j++;}
        continue;
      }
      if(quote){
        if(c==='\\'){j++;continue;}
        if(row.startsWith(quote,j)){j+=quote.length-1;quote='';}
        continue;
      }
      if(indented?c==='#':c==='/'&&next==='/')break;
      if(!indented&&c==='/'&&next==='*'){block=true;code+=' ';j++;continue;}
      if(c==='"'||c==="'"||c==='`'){
        if(gd&&/\b(?:call|call_deferred|connect|emit_signal)\s*\(\s*&?\s*$/u.test(code.slice(-72))){
          const end=row.indexOf(c,j+1);
          if(end>j&&end-j<=97&&isId(row.slice(j+1,end)))code+=' '+row.slice(j+1,end)+' ';
        }
        quote=indented&&row.startsWith(c.repeat(3),j)?c.repeat(3):c;
        j+=quote.length-1;code+=' ';continue;
      }
      code+=c;
    }
    if(quote.length===1&&quote!=='`')quote='';
    if(gd)code=code.replace(/^(\s*)(?:@[\p{L}_][\p{L}\p{N}_]*(?:\s*\([^()]*\))?\s*)+/u,'$1');
    const t:string[]=code.match(token)??[];
    if(!t.length)continue;
    const indent=/^\s*/u.exec(row)![0].length;
    if(indented&&owner&&indent<=owner.indent&&isId(t[0]))owner=undefined;
    let k=0;
    while(modifiers.has(t[k]??''))k++;
    const keyword=t[k]??'';
    let kind:Site['kind']|undefined;
    if(functions.has(keyword))kind='def';
    else if(typed.has(keyword))kind='type';
    else if(gd&&keyword==='signal')kind='signal';
    else if(['let','const','var'].includes(keyword)){
      if(!indented&&t.includes('=>'))kind='def';
      else if(!owner)kind='field';
    }else if(!indented&&isId(keyword)&&!skip.has(keyword)&&t[k+1]==='('&&t.includes('{')){
      kind='def';k--;
    }
    const decl=kind?t[k+1]:undefined;
    if(kind&&isId(decl)){
      sites.push({line:i+1,name:decl,kind});
      if(kind==='def')owner={name:decl,indent,depth};
    }
    for(let j=0;j<t.length;j++){
      const name=t[j]!;
      if(!indented){
        if(name==='{')depth++;
        if(name==='}'){
          depth=Math.max(0,depth-1);
          if(owner&&depth<=owner.depth)owner=undefined;
        }
      }
      if(!isId(name)||skip.has(name)||(decl&&j===k+1))continue;
      const link=(kind:Site['kind'],target:string,argIndex?:number)=>{
        const handler=argIndex===undefined?undefined:t[argIndex];
        sites.push({line:i+1,name:target,kind,...owner&&{owner:owner.name},
          ...(argIndex!==undefined&&isId(handler)&&t[argIndex+1]===')'?{handler}:{})});
      };
      if(gd&&t[j+1]==='.'&&(t[j+2]==='emit'||t[j+2]==='connect'&&t[j+5]!==',')&&t[j+3]==='('){
        if(t[j+2]==='connect')link('connect',name,j+4);
        else link('emit',name);
      }else if(t[j+1]==='('){
        const verb=gd?dynamic.get(name):undefined;
        const arg=t[j+2];
        // signal.connect(handler) names the signal on the left, while
        // node.connect("signal", handler) supplies it as the first argument.
        if(verb&&isId(arg)&&(name!=='connect'||t[j-1]!=='.'||t[j+3]===','))link(verb,arg,verb==='connect'?j+4:undefined);
        else if(!gd||!['emit','connect'].includes(name))link('call',name);
      }
    }
    if(!indented&&owner&&depth<=owner.depth&&t.includes('=>')&&!t.includes('{'))owner=undefined;
  }
  return {revision,sites,lines:rows.length,partial:!!quote||block};
}
