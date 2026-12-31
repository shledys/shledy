/** Pure static pre-write postimage validator for Stage 20.
 * Runs inside createPlan() BEFORE any file is written to disk.
 * Never executes project code, opens external tools, or guesses edits.
 * Returns a compact, exact error location on syntax/structure failure. */

export type PreflightIssue={
 code:'PREFLIGHT_SYNTAX_ERROR';
 path:string;
 line:number;
 kind:string;
 detail:string;
 snippet?:string;
 fingerprint:string;
};

const MAX_VALIDATE_BYTES=512*1024;
const MAX_LINES=20_000;

function trimSnippet(line:string):string{
 const clean=line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g,' ').trimEnd();
 return clean.length>100?clean.slice(0,97)+'...':clean;
}

export function formatPreflightError(issue:PreflightIssue):string{
 const loc=`${issue.path}:${issue.line}`;
 const snip=issue.snippet?` | ${issue.line}: ${issue.snippet}`:'';
 return `${loc}: ${issue.detail}${snip}`;
}

type LogicalLine={
 line:number;
 endLine:number;
 rawFirst:string;
 indentStr:string;
 indentCols:number;
 indentChar:'tab'|'space'|'mixed'|'none';
 code:string;
 rawCode:string;
};

function classifyIndent(indentStr:string):{cols:number;char:'tab'|'space'|'mixed'|'none'}{
 if(!indentStr)return {cols:0,char:'none'};
 let tabs=0,spaces=0;
 for(const c of indentStr){if(c==='\t')tabs++;else if(c===' ')spaces++;}
 const char=tabs&&spaces?'mixed':tabs?'tab':'space';
 const cols=tabs*4+spaces;
 return {cols,char};
}

function lexIndentScript(
 path:string,
 text:string,
 lang:'gd'|'py',
):{lines:LogicalLine[];issues:PreflightIssue[]}{
 const rawLines=text.split(/\r?\n/);
 const issues:PreflightIssue[]=[];
 const logical:LogicalLine[]=[];
 const bracketStack:{ch:string;line:number}[]=[];
 const matchClose:Record<string,string>={')':'(',']':'[','}':'{'};
 let multiQuote:''|'"""'|"'''"='';
 let multiStartLine=0;
 let cur:LogicalLine|null=null;
 let continued=false;

 for(let idx=0;idx<rawLines.length&&idx<MAX_LINES;idx++){
  const lineNo=idx+1;
  const raw=rawLines[idx]!;
  const indentMatch=/^[ \t]*/.exec(raw)![0];
  const ind=classifyIndent(indentMatch);
  const inContinuation=bracketStack.length>0||continued||multiQuote!=='';
  let masked='';
  let i=0;
  let lineUnclosedQuote:string|null=null;
  let lineRawCode='';

  while(i<raw.length){
   const ch=raw[i]!;
   const next=raw[i+1]??'';
   const triple=raw.slice(i,i+3);

   if(multiQuote){
    if(ch==='\\'){masked+='  ';lineRawCode+='  ';i+=2;continue;}
    if(triple===multiQuote){
     masked+='   ';lineRawCode+='"" ';
     multiQuote='';i+=3;continue;
    }
    masked+=' ';lineRawCode+=' ';i++;continue;
   }

   if(ch==='#')break;

   const prefixMatch=lang==='gd'
    ?((ch==='r'||ch==='R')&&(next==='"'||next==="'"))
    :(/[rRbBfFuU]/.test(ch)&&(next==='"'||next==="'"||(raw[i+1]&&/[rRbBfFuU]/.test(raw[i+1]!)&&(raw[i+2]==='"'||raw[i+2]==="'"))));
   if(prefixMatch&&!(i>0&&/[\p{L}\p{N}_]/u.test(raw[i-1]!))){
    const isRaw=ch==='r'||ch==='R'||(lang==='py'&&(raw[i+1]==='r'||raw[i+1]==='R'));
    const qStart=(raw[i+1]==='"'||raw[i+1]==="'")?i+1:i+2;
    const qChar=raw[qStart]!;
    const qTriple=raw.slice(qStart,qStart+3);
    if(qTriple==='"""'||qTriple==="'''"){
     multiQuote=qTriple;multiStartLine=lineNo;
     masked+=' '.repeat(qStart-i+3);lineRawCode+='""';
     i=qStart+3;continue;
    }
    let j=qStart+1,closed=false;
    while(j<raw.length){
     if(raw[j]==='\\'){if(!isRaw||raw[j+1]===qChar||raw[j+1]==='\\'){j+=2;continue;}}
     if(raw[j]===qChar){closed=true;j++;break;}
     j++;
    }
    if(!closed){lineUnclosedQuote=qChar;break;}
    masked+=' '.repeat(j-i);lineRawCode+='""';
    i=j;continue;
   }

   if(ch==='"'||ch==="'"){
    if(triple==='"""'||triple==="'''"){
     multiQuote=triple;multiStartLine=lineNo;
     masked+='   ';lineRawCode+='""';
     i+=3;continue;
    }
    let j=i+1,closed=false;
    while(j<raw.length){
     if(raw[j]==='\\'){j+=2;continue;}
     if(raw[j]===ch){closed=true;j++;break;}
     j++;
    }
    if(!closed){lineUnclosedQuote=ch;break;}
    masked+=' '.repeat(j-i);lineRawCode+='""';
    i=j;continue;
   }

   if(ch==='('||ch==='['||ch==='{'){
    bracketStack.push({ch,line:lineNo});
   }else if(ch===')'||ch===']'||ch==='}'){
    const top=bracketStack.at(-1);
    if(!top){
     issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:lineNo,kind:'unmatched-close',detail:`unmatched closing '${ch}'`,snippet:trimSnippet(raw),fingerprint:`unmatched-close:${ch}:${raw.trim()}`});
    }else if(top.ch!==matchClose[ch]){
     issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:lineNo,kind:'mismatched-bracket',detail:`mismatched closing '${ch}' for '${top.ch}' opened at line ${top.line}`,snippet:trimSnippet(raw),fingerprint:`mismatched-bracket:${top.ch}:${ch}:${raw.trim()}`});
     bracketStack.pop();
    }else{
     bracketStack.pop();
    }
   }

   masked+=ch;lineRawCode+=ch;i++;
  }

  if(lineUnclosedQuote){
   issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:lineNo,kind:'unclosed-string',detail:`unclosed string literal (${lineUnclosedQuote})`,snippet:trimSnippet(raw),fingerprint:`unclosed-string:${lineUnclosedQuote}:${raw.trim()}`});
  }

  const trimmedMasked=masked.trimEnd();
  const hasTrailingBackslash=!multiQuote&&trimmedMasked.endsWith('\\');
  const effectiveCode=hasTrailingBackslash?trimmedMasked.slice(0,-1):trimmedMasked;
  const effectiveRaw=hasTrailingBackslash?lineRawCode.trimEnd().slice(0,-1):lineRawCode.trimEnd();

  if(!inContinuation&&effectiveCode.trim()&&ind.char==='mixed'){
   issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:lineNo,kind:'mixed-indent',detail:'mixed tabs and spaces in leading indentation',snippet:trimSnippet(raw),fingerprint:`mixed-indent:${raw.trim()}`});
  }

  if(!cur){
   if(effectiveCode.trim()){
    cur={line:lineNo,endLine:lineNo,rawFirst:raw,indentStr:indentMatch,indentCols:ind.cols,indentChar:ind.char,code:effectiveCode.trim(),rawCode:effectiveRaw.trim()};
   }
  }else{
   cur.endLine=lineNo;
   if(effectiveCode.trim()){cur.code+=' '+effectiveCode.trim();cur.rawCode+=' '+effectiveRaw.trim();}
  }

  continued=hasTrailingBackslash;
  if(cur&&!continued&&bracketStack.length===0&&!multiQuote){logical.push(cur);cur=null;}
 }

 if(cur)logical.push(cur);
 if(multiQuote){
  issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:multiStartLine,kind:'unclosed-multiline-string',detail:`unclosed multiline string (${multiQuote})`,snippet:trimSnippet(rawLines[multiStartLine-1]??''),fingerprint:`unclosed-multiline:${multiQuote}:${(rawLines[multiStartLine-1]??'').trim()}`});
 }
 if(bracketStack.length>0){
  const top=bracketStack.at(-1)!;
  issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:top.line,kind:'unclosed-bracket',detail:`unclosed '${top.ch}'`,snippet:trimSnippet(rawLines[top.line-1]??''),fingerprint:`unclosed-bracket:${top.ch}:${(rawLines[top.line-1]??'').trim()}`});
 }

 return {lines:logical,issues};
}

function stripLeadingAnnotations(code:string):string{
 let s=code.trim();
 while(s.startsWith('@')){
  const m=/^@[A-Za-z_][A-Za-z0-9_]*(?:\s*\([^)]*\))?\s*/.exec(s);
  if(!m)break;
  s=s.slice(m[0].length);
 }
 return s;
}

function parseFuncParams(header:string):string[]{
 const open=header.indexOf('(');if(open<0)return [];
 let depth=0,close=-1;
 for(let i=open;i<header.length;i++){
  if(header[i]==='(')depth++;
  else if(header[i]===')'){depth--;if(depth===0){close=i;break;}}
 }
 if(close<0)return [];
 const inside=header.slice(open+1,close).trim();
 if(!inside)return [];
 const parts:string[]=[];let cur='',d=0;
 for(const ch of inside){
  if(ch==='('||ch==='['||ch==='{')d++;
  else if(ch===')'||ch===']'||ch==='}')d=Math.max(0,d-1);
  if(ch===','&&d===0){parts.push(cur);cur='';}else cur+=ch;
 }
 if(cur.trim())parts.push(cur);
 const names:string[]=[];
 for(const p of parts){
  const t=p.trim().replace(/^\*+/,'');
  if(!t||t==='/'||t==='*')continue;
  const m=/^([A-Za-z_][A-Za-z0-9_]*)/.exec(t);
  if(m&&m[1]!=='self'&&m[1]!=='cls')names.push(m[1]!);
 }
 return names;
}

function analyzeIndentStructure(path:string,text:string,lang:'gd'|'py'):PreflightIssue[]{
 const {lines,issues}=lexIndentScript(path,text,lang);
 if(issues.length>0)return issues;

 type BlockKind='root'|'class'|'func'|'match'|'block';
 type StmtKind='none'|'if'|'elif'|'else'|'try'|'except'|'for'|'while'|'other';
 type Frame={indent:number;kind:BlockKind;lastStmt:StmtKind;funcs:Map<string,number>;decls:Map<string,number>;params?:Map<string,number>};

 const stack:Frame[]=[{indent:0,kind:'root',lastStmt:'none',funcs:new Map(),decls:new Map()}];
 let expectIndentAfter:{line:number;indent:number;kind:BlockKind;params?:Map<string,number>;snippet:string}|null=null;

 const isClassOrFuncOwner=():Frame=>{
  for(let i=stack.length-1;i>=0;i--)if(stack[i]!.kind==='class'||stack[i]!.kind==='root')return stack[i]!;
  return stack[0]!;
 };
 const enclosingFunc=():Frame|undefined=>{
  for(let i=stack.length-1;i>=0;i--){
   if(stack[i]!.kind==='func')return stack[i]!;
   if(stack[i]!.kind==='class')return undefined;
  }
  return undefined;
 };

 for(let idx=0;idx<lines.length;idx++){
  const st=lines[idx]!;
  const stripped=lang==='gd'?stripLeadingAnnotations(st.code):st.code;
  const ind=st.indentCols;

  if(expectIndentAfter){
   if(ind>expectIndentAfter.indent){
    stack.push({indent:ind,kind:expectIndentAfter.kind,lastStmt:'none',funcs:new Map(),decls:new Map(),...(expectIndentAfter.params?{params:expectIndentAfter.params}:{})});
    expectIndentAfter=null;
   }else{
    issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:expectIndentAfter.line,kind:'expected-indented-block',detail:`expected an indented block after ':'`,snippet:expectIndentAfter.snippet,fingerprint:`expected-block:${expectIndentAfter.snippet}`});
    expectIndentAfter=null;
   }
  }

  let top=stack.at(-1)!;
  if(ind>top.indent){
   issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'unexpected-indent',detail:`unexpected indentation (expected ${top.indent} cols, got ${ind})`,snippet:trimSnippet(st.rawFirst),fingerprint:`unexpected-indent:${st.rawFirst.trim()}`});
  }else if(ind<top.indent){
   while(stack.length>1&&stack.at(-1)!.indent>ind)stack.pop();
   top=stack.at(-1)!;
   if(top.indent!==ind){
    issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'unindent-mismatch',detail:`unindent does not match any outer indentation level (got ${ind} cols)`,snippet:trimSnippet(st.rawFirst),fingerprint:`unindent-mismatch:${st.rawFirst.trim()}`});
   }
  }

  const inMatch=top.kind==='match';
  const endsWithColon=/:$/.test(stripped);

  if(!inMatch){
   if(/^elif\b/.test(stripped)){
    if(top.lastStmt!=='if'&&top.lastStmt!=='elif')issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'orphan-elif',detail:`orphan 'elif' without preceding 'if' at this indentation`,snippet:trimSnippet(st.rawFirst),fingerprint:`orphan-elif:${st.rawFirst.trim()}`});
    if(!/:/.test(stripped))issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'missing-colon',detail:`'elif' header is missing ':'`,snippet:trimSnippet(st.rawFirst),fingerprint:`missing-colon-elif:${st.rawFirst.trim()}`});
    top.lastStmt='elif';
   }else if(/^else\b(?:\s*:|\s*$)/.test(stripped)){
    const validPrev=lang==='py'?(top.lastStmt==='if'||top.lastStmt==='elif'||top.lastStmt==='for'||top.lastStmt==='while'||top.lastStmt==='except'):(top.lastStmt==='if'||top.lastStmt==='elif');
    if(!validPrev)issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'orphan-else',detail:`orphan 'else' without preceding 'if'/'elif' at this indentation`,snippet:trimSnippet(st.rawFirst),fingerprint:`orphan-else:${st.rawFirst.trim()}`});
    if(!/:/.test(stripped))issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'missing-colon',detail:`'else' header is missing ':'`,snippet:trimSnippet(st.rawFirst),fingerprint:`missing-colon-else:${st.rawFirst.trim()}`});
    top.lastStmt='else';
   }else if(/^if\b/.test(stripped)){
    if(!/:/.test(stripped))issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'missing-colon',detail:`'if' header is missing ':'`,snippet:trimSnippet(st.rawFirst),fingerprint:`missing-colon-if:${st.rawFirst.trim()}`});
    top.lastStmt='if';
   }else if(lang==='py'&&/^try\b/.test(stripped)){top.lastStmt='try';}
   else if(lang==='py'&&/^(?:except|finally)\b/.test(stripped)){
    if(top.lastStmt!=='try'&&top.lastStmt!=='except')issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'orphan-except',detail:`orphan 'except'/'finally' without preceding 'try'`,snippet:trimSnippet(st.rawFirst),fingerprint:`orphan-except:${st.rawFirst.trim()}`});
    top.lastStmt='except';
   }else if(/^for\b/.test(stripped)){top.lastStmt='for';}
   else if(/^while\b/.test(stripped)){top.lastStmt='while';}
   else{top.lastStmt='other';}
  }else{top.lastStmt='other';}

  let nextBlockKind:BlockKind='block';
  let nextFuncParams:Map<string,number>|undefined;
  const classMatch=/^(?:class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(stripped);
  const funcMatch=lang==='gd'?/^(?:static\s+)?func\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(stripped):/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(stripped);

  if(classMatch){
   nextBlockKind='class';
   if(lang==='gd'){
    const owner=isClassOrFuncOwner(),cname=classMatch[1]!;
    if(owner.decls.has(cname))issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'duplicate-decl',detail:`duplicate declaration '${cname}' in same scope (first at line ${owner.decls.get(cname)})`,snippet:trimSnippet(st.rawFirst),fingerprint:`dup-class:${cname}`});
    else owner.decls.set(cname,st.line);
   }
  }else if(funcMatch){
   nextBlockKind='func';
   const fname=funcMatch[1]!,owner=isClassOrFuncOwner();
   if(lang==='gd'&&(top.kind==='root'||top.kind==='class')){
    if(owner.funcs.has(fname))issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'duplicate-func',detail:`duplicate function '${fname}' in same class (first at line ${owner.funcs.get(fname)})`,snippet:trimSnippet(st.rawFirst),fingerprint:`dup-func:${owner.indent}:${fname}`});
    else owner.funcs.set(fname,st.line);
   }
   const pmap=new Map<string,number>();
   for(const p of parseFuncParams(stripped)){
    if(pmap.has(p))issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'duplicate-param',detail:`duplicate parameter '${p}' in '${fname}'`,snippet:trimSnippet(st.rawFirst),fingerprint:`dup-param:${fname}:${p}`});
    else pmap.set(p,st.line);
   }
   nextFuncParams=pmap;
  }else if(/^match\b/.test(stripped)){nextBlockKind='match';}
  else if(lang==='gd'){
   const declMatch=/^(?:static\s+)?(var|const|signal)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(stripped);
   if(declMatch){
    const dkind=declMatch[1]!,dname=declMatch[2]!,fn=enclosingFunc();
    if(!fn&&(top.kind==='root'||top.kind==='class')){
     if(top.decls.has(dname))issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'duplicate-member',detail:`duplicate ${dkind} '${dname}' in same class (first at line ${top.decls.get(dname)})`,snippet:trimSnippet(st.rawFirst),fingerprint:`dup-member:${top.indent}:${dname}`});
     else top.decls.set(dname,st.line);
    }else if(fn&&dkind==='var'){
     if(top.decls.has(dname))issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'duplicate-local-var',detail:`duplicate local variable '${dname}' in same scope (first at line ${top.decls.get(dname)})`,snippet:trimSnippet(st.rawFirst),fingerprint:`dup-local:${fn.indent}:${top.indent}:${dname}`});
     else if(top===fn&&fn.params?.has(dname))issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:st.line,kind:'var-param-conflict',detail:`local variable '${dname}' conflicts with parameter at line ${fn.params.get(dname)}`,snippet:trimSnippet(st.rawFirst),fingerprint:`var-param:${fn.indent}:${dname}`});
     else top.decls.set(dname,st.line);
    }
   }
  }

  if(endsWithColon)expectIndentAfter={line:st.line,indent:ind,kind:nextBlockKind,params:nextFuncParams,snippet:trimSnippet(st.rawFirst)};
 }

 if(expectIndentAfter){
  issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:expectIndentAfter.line,kind:'expected-indented-block',detail:`expected an indented block after ':' before end of file`,snippet:expectIndentAfter.snippet,fingerprint:`expected-block-eof:${expectIndentAfter.snippet}`});
 }
 return issues;
}

const REGEX_PRECEDING_KEYWORDS=new Set(['return','case','throw','in','of','typeof','void','delete','yield','await','else','do','new']);
const REGEX_PRECEDING_TOKENS=new Set(['','=','=>','(','{','[',',',':',';','!','?','&','|','+','-','~','^','%','*']);

function validateJsTs(path:string,text:string):PreflightIssue[]{
 const issues:PreflightIssue[]=[];
 const stack:{ch:string;line:number}[]=[];
 const matchClose:Record<string,string>={')':'(',']':'[','}':'{'};
 const lines=text.split(/\r?\n/);
 let inBlockComment=false,blockCommentLine=0,inTemplate=false,templateLine=0;
 const templateExprDepths:number[]=[];
 let lastToken='';

 for(let li=0;li<lines.length&&li<MAX_LINES;li++){
  const lineNo=li+1,raw=lines[li]!;
  let i=0;
  while(i<raw.length){
   const ch=raw[i]!,next=raw[i+1]??'';
   if(inBlockComment){if(ch==='*'&&next==='/'){inBlockComment=false;i+=2;continue;}i++;continue;}
   if(inTemplate){
    if(ch==='\\'){i+=2;continue;}
    if(ch==='$'&&next==='{'){templateExprDepths.push(stack.length);stack.push({ch:'{',line:lineNo});inTemplate=false;lastToken='{';i+=2;continue;}
    if(ch==='`'){inTemplate=false;lastToken='s';i++;continue;}
    i++;continue;
   }
   if(ch==='/'&&next==='/')break;
   if(ch==='/'&&next==='*'){inBlockComment=true;blockCommentLine=lineNo;i+=2;continue;}
   if(ch==='"'||ch==="'"){
    let j=i+1,closed=false;
    while(j<raw.length){if(raw[j]==='\\'){j+=2;continue;}if(raw[j]===ch){closed=true;j++;break;}j++;}
    if(!closed){issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:lineNo,kind:'unclosed-string',detail:`unclosed string literal (${ch})`,snippet:trimSnippet(raw),fingerprint:`js-unclosed-str:${ch}:${raw.trim()}`});break;}
    lastToken='s';i=j;continue;
   }
   if(ch==='`'){inTemplate=true;templateLine=lineNo;lastToken='s';i++;continue;}
   if(ch==='='&&next==='>'){lastToken='=>';i+=2;continue;}
   if(ch==='/'&&next!=='/'&&next!=='*'&&(REGEX_PRECEDING_TOKENS.has(lastToken)||REGEX_PRECEDING_KEYWORDS.has(lastToken))){
    let j=i+1,inClass=false,closed=false;
    while(j<raw.length){if(raw[j]==='\\'){j+=2;continue;}if(raw[j]==='['){inClass=true;j++;continue;}if(raw[j]===']'){inClass=false;j++;continue;}if(raw[j]==='/'&&!inClass){closed=true;j++;break;}j++;}
    if(closed){lastToken='r';i=j;continue;}
   }
   if(ch==='('||ch==='['||ch==='{'){stack.push({ch,line:lineNo});lastToken=ch;i++;continue;}
   if(ch===')'||ch===']'||ch==='}'){
    const top=stack.at(-1);
    if(!top)issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:lineNo,kind:'unmatched-close',detail:`unmatched closing '${ch}'`,snippet:trimSnippet(raw),fingerprint:`js-unmatched:${ch}:${raw.trim()}`});
    else if(top.ch!==matchClose[ch]){issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:lineNo,kind:'mismatched-bracket',detail:`mismatched closing '${ch}' for '${top.ch}' opened at line ${top.line}`,snippet:trimSnippet(raw),fingerprint:`js-mismatch:${top.ch}:${ch}:${raw.trim()}`});stack.pop();}
    else{stack.pop();if(ch==='}'&&templateExprDepths.length>0&&templateExprDepths.at(-1)===stack.length){templateExprDepths.pop();inTemplate=true;}}
    lastToken=ch;i++;continue;
   }
   if(/[A-Za-z_$]/.test(ch)){let j=i+1;while(j<raw.length&&/[A-Za-z0-9_$]/.test(raw[j]!))j++;lastToken=raw.slice(i,j);i=j;continue;}
   if(!/\s/.test(ch))lastToken=ch;
   i++;
  }
 }
 if(inBlockComment)issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:blockCommentLine,kind:'unclosed-comment',detail:'unclosed block comment /*',snippet:trimSnippet(lines[blockCommentLine-1]??''),fingerprint:`js-unclosed-comment:${blockCommentLine}`});
 if(inTemplate)issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:templateLine,kind:'unclosed-template',detail:'unclosed template literal (`)',snippet:trimSnippet(lines[templateLine-1]??''),fingerprint:`js-unclosed-tpl:${templateLine}`});
 if(stack.length>0){const top=stack.at(-1)!;issues.push({code:'PREFLIGHT_SYNTAX_ERROR',path,line:top.line,kind:'unclosed-bracket',detail:`unclosed '${top.ch}'`,snippet:trimSnippet(lines[top.line-1]??''),fingerprint:`js-unclosed-brk:${top.ch}:${(lines[top.line-1]??'').trim()}`});}
 return issues;
}

function validateJson(path:string,text:string):PreflightIssue[]{
 try{JSON.parse(text);return [];}catch(e){
  const msg=e instanceof Error?e.message:'invalid JSON';
  const posMatch=/position (\d+)/i.exec(msg);
  const line=posMatch?text.slice(0,Number(posMatch[1])).split(/\r?\n/).length:1;
  return [{code:'PREFLIGHT_SYNTAX_ERROR',path,line,kind:'invalid-json',detail:`invalid JSON (${msg.slice(0,120)})`,fingerprint:`json:${msg.slice(0,80)}`}];
 }
}

function rawIssues(path:string,text:string):PreflightIssue[]{
 if(Buffer.byteLength(text,'utf8')>MAX_VALIDATE_BYTES)return [];
 const lower=path.toLowerCase();
 if(lower.endsWith('.gd'))return analyzeIndentStructure(path,text,'gd');
 if(lower.endsWith('.py'))return analyzeIndentStructure(path,text,'py');
 if(lower.endsWith('.json'))return validateJson(path,text);
 if(/\.(?:[cm]?[jt]sx?)$/.test(lower))return validateJsTs(path,text);
 return [];
}

function extractGdFunctions(path:string,text:string){
 const {lines,issues}=lexIndentScript(path,text,'gd');
 if(issues.length>0)return null;
 type FnInfo={name:string;ownerIndent:number;indent:number;params:Set<string>;locals:Set<string>;loopVars:Set<string>;bodyLines:LogicalLine[]};
 const fns=new Map<string,FnInfo>();
 const classDecls=new Set<string>();
 let active:FnInfo|null=null;
 let activeMatchIndent:number|null=null;

 for(const st of lines){
  const stripped=stripLeadingAnnotations(st.code);
  const ind=st.indentCols;
  if(active&&ind<=active.indent){active=null;activeMatchIndent=null;}
  if(activeMatchIndent!==null&&ind<=activeMatchIndent)activeMatchIndent=null;

  const funcMatch=/^(?:static\s+)?func\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(stripped);
  if(funcMatch){
   const fname=funcMatch[1]!;
   classDecls.add(fname);
   const key=`${ind}:${fname}`;
   const info:FnInfo={name:fname,ownerIndent:ind,indent:ind,params:new Set(parseFuncParams(stripped)),locals:new Set(),loopVars:new Set(),bodyLines:[]};
   if(!fns.has(key))fns.set(key,info);
   active=info;
   activeMatchIndent=null;
   continue;
  }

  if(!active){
   const topDecl=/^(?:static\s+)?(?:var|const|signal|enum|class|class_name)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(stripped);
   if(topDecl)classDecls.add(topDecl[1]!);
   continue;
  }

  active.bodyLines.push(st);
  if(/^match\b/.test(stripped)){activeMatchIndent=ind;continue;}
  const localDecl=/^(?:var|const)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(stripped);
  if(localDecl){active.locals.add(localDecl[1]!);continue;}
  const loopDecl=/^for\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[^=\s]+)?\s+in\b/.exec(stripped);
  if(loopDecl){active.loopVars.add(loopDecl[1]!);continue;}
  if(activeMatchIndent!==null&&/:$/.test(stripped)){
   for(const m of stripped.matchAll(/\bvar\s+([A-Za-z_][A-Za-z0-9_]*)\b/g))active.locals.add(m[1]!);
  }
 }
 return {fns,classDecls};
}

function maskJsTsLines(text:string):string[]{
 const lines=text.split(/\r?\n/);
 const out:string[]=[];
 let inBlock=false,inTpl=false;
 const tplDepths:number[]=[];
 let braceDepth=0;
 let lastTok='';
 for(let li=0;li<lines.length&&li<MAX_LINES;li++){
  const raw=lines[li]!;
  let res='';
  let i=0;
  while(i<raw.length){
   const ch=raw[i]!,next=raw[i+1]??'';
   if(inBlock){if(ch==='*'&&next==='/'){inBlock=false;res+='  ';i+=2;continue;}res+=' ';i++;continue;}
   if(inTpl){
    if(ch==='\\'){res+='  ';i+=2;continue;}
    if(ch==='$'&&next==='{'){tplDepths.push(braceDepth);braceDepth++;inTpl=false;res+='  ';lastTok='{';i+=2;continue;}
    if(ch==='`'){inTpl=false;res+=' ';lastTok='s';i++;continue;}
    res+=' ';i++;continue;
   }
   if(ch==='/'&&next==='/')break;
   if(ch==='/'&&next==='*'){inBlock=true;res+='  ';i+=2;continue;}
   if(ch==='"'||ch==="'"){
    let j=i+1;
    while(j<raw.length){if(raw[j]==='\\'){j+=2;continue;}if(raw[j]===ch){j++;break;}j++;}
    res+=' '.repeat(j-i);lastTok='s';i=j;continue;
   }
   if(ch==='`'){inTpl=true;res+=' ';lastTok='s';i++;continue;}
   if(ch==='='&&next==='>'){res+='=>';lastTok='=>';i+=2;continue;}
   if(ch==='/'&&next!=='/'&&next!=='*'&&(REGEX_PRECEDING_TOKENS.has(lastTok)||REGEX_PRECEDING_KEYWORDS.has(lastTok))){
    let j=i+1,inCls=false,closed=false;
    while(j<raw.length){if(raw[j]==='\\'){j+=2;continue;}if(raw[j]==='['){inCls=true;j++;continue;}if(raw[j]===']'){inCls=false;j++;continue;}if(raw[j]==='/'&&!inCls){closed=true;j++;break;}j++;}
    if(closed){res+=' '.repeat(j-i);lastTok='r';i=j;continue;}
   }
   if(ch==='{'){braceDepth++;lastTok='{';res+=ch;i++;continue;}
   if(ch==='}'){
    braceDepth=Math.max(0,braceDepth-1);
    if(tplDepths.length>0&&tplDepths.at(-1)===braceDepth){tplDepths.pop();inTpl=true;res+=' ';lastTok='s';i++;continue;}
    lastTok='}';res+=ch;i++;continue;
   }
   if(/[A-Za-z_$]/.test(ch)){let j=i+1;while(j<raw.length&&/[A-Za-z0-9_$]/.test(raw[j]!))j++;const tok=raw.slice(i,j);res+=tok;lastTok=tok;i=j;continue;}
   if(!/\s/.test(ch))lastTok=ch;
   res+=ch;i++;
  }
  out.push(res);
 }
 return out;
}

function extractJsTsFunctions(text:string){
 const rawLines=text.split(/\r?\n/);
 const masked=maskJsTsLines(text);
 type JsFn={name:string;params:Set<string>;locals:Set<string>;bodyLines:{line:number;code:string;raw:string}[]};
 const fns=new Map<string,JsFn>();
 const moduleDecls=new Set<string>();
 let depth=0;
 let active:{fn:JsFn;startDepth:number}|null=null;

 for(let idx=0;idx<masked.length;idx++){
  const lineNo=idx+1;
  const code=masked[idx]!;
  const raw=rawLines[idx]??'';
  const trimmed=code.trim();

  if(!active&&depth===0){
   const fnMatch=/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(trimmed);
   if(fnMatch){
    const fname=fnMatch[1]!;
    moduleDecls.add(fname);
    const openCount=(code.match(/\{/g)??[]).length;
    const closeCount=(code.match(/\}/g)??[]).length;
    if(openCount>0&&openCount>closeCount){
     const fn:JsFn={name:fname,params:new Set(parseFuncParams(trimmed)),locals:new Set(),bodyLines:[]};
     if(!fns.has(fname))fns.set(fname,fn);
     active={fn,startDepth:0};
    }
   }else{
    const modDecl=/^(?:export\s+)?(?:const|let|var|class|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(trimmed);
    if(modDecl)moduleDecls.add(modDecl[1]!);
   }
  }else if(active){
   const localDecl=/^(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(trimmed);
   if(localDecl)active.fn.locals.add(localDecl[1]!);
   const forDecl=/^for\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(trimmed);
   if(forDecl)active.fn.locals.add(forDecl[1]!);
   active.fn.bodyLines.push({line:lineNo,code,raw});
  }

  for(const ch of code){if(ch==='{')depth++;else if(ch==='}')depth=Math.max(0,depth-1);}
  if(active&&depth<=active.startDepth)active=null;
 }
 return {fns,moduleDecls};
}

function findDeletedLocalIssues(path:string,beforeText:string,afterText:string):PreflightIssue[]{
 if(Buffer.byteLength(beforeText,'utf8')>MAX_VALIDATE_BYTES||Buffer.byteLength(afterText,'utf8')>MAX_VALIDATE_BYTES)return [];
 const lower=path.toLowerCase();
 const issues:PreflightIssue[]=[];

 if(lower.endsWith('.gd')){
  const before=extractGdFunctions(path,beforeText);
  const after=extractGdFunctions(path,afterText);
  if(!before||!after)return [];
  for(const [key,bFn] of before.fns){
   const aFn=after.fns.get(key);
   if(!aFn)continue;
   for(const localName of bFn.locals){
    if(aFn.locals.has(localName)||aFn.params.has(localName)||aFn.loopVars.has(localName)||after.classDecls.has(localName))continue;
    const refRe=new RegExp(`(?<![.\\p{L}\\p{N}_$])${localName}(?![\\p{L}\\p{N}_$])`,'u');
    for(const st of aFn.bodyLines){
     const stripped=stripLeadingAnnotations(st.code);
     if(/^(?:func|signal|class)\s+/.test(stripped))continue;
     if(refRe.test(stripped)){
      issues.push({
       code:'PREFLIGHT_SYNTAX_ERROR',
       path,
       line:st.line,
       kind:'deleted-local-still-used',
       detail:`local '${localName}' was removed from '${aFn.name}' but is still referenced here (check edit line range)`,
       snippet:trimSnippet(st.rawFirst),
       fingerprint:`deleted-local:${key}:${localName}`,
      });
      break;
     }
    }
   }
  }
  return issues;
 }

 if(/\.(?:[cm]?[jt]sx?)$/.test(lower)){
  const before=extractJsTsFunctions(beforeText);
  const after=extractJsTsFunctions(afterText);
  for(const [key,bFn] of before.fns){
   const aFn=after.fns.get(key);
   if(!aFn)continue;
   for(const localName of bFn.locals){
    if(aFn.locals.has(localName)||aFn.params.has(localName)||after.moduleDecls.has(localName))continue;
    const refRe=new RegExp(`(?<![.\\w$])${localName}(?![\\w$]|\\s*:(?!:))`);
    for(const st of aFn.bodyLines){
     const stripped=st.code.trim();
     if(!stripped||/^(?:function|class|type|interface)\s+/.test(stripped))continue;
     if(refRe.test(stripped)){
      issues.push({
       code:'PREFLIGHT_SYNTAX_ERROR',
       path,
       line:st.line,
       kind:'deleted-local-still-used',
       detail:`local '${localName}' was removed from '${aFn.name}' but is still referenced here (check edit line range)`,
       snippet:trimSnippet(st.raw),
       fingerprint:`deleted-local:${key}:${localName}`,
      });
      break;
     }
    }
   }
  }
  return issues;
 }

 return [];
}

export function validatePostimage(path:string,afterText:string,beforeText:string|null):PreflightIssue|null{
 const after=rawIssues(path,afterText);
 if(after.length){
  if(beforeText===null)return after[0]!;
  const beforeSet=new Set(rawIssues(path,beforeText).map(i=>i.fingerprint));
  const novel=after.find(i=>!beforeSet.has(i.fingerprint));
  if(novel)return novel;
 }
 if(beforeText!==null){
  const deleted=findDeletedLocalIssues(path,beforeText,afterText);
  if(deleted.length)return deleted[0]!;
 }
 return null;
}
