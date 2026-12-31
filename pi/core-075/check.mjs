import {preflightSyntax} from '../core-070/quality.mjs';
// Scope to newly introduced unconditional duplicate top-level declarations.
// Never import or execute a candidate, and skip uncertain conditional forms.
export async function check075(path,text,old){
 const syntax=await preflightSyntax(path,text,old);
 if(syntax)return syntax;
 if(!old||text.length>180000||text===old)return;
 const lang=({rs:'rust',go:'go',py:'python',pyw:'python',ts:'TypeScript',tsx:'Tsx',js:'JavaScript',mjs:'JavaScript',cjs:'JavaScript'})[path.split('.').pop()];
 if(!lang)return;
 const {duplicate075}=await import('../core-071/parser/index.mjs');
 const issue=duplicate075(lang,text);
 if(issue&&!duplicate075(lang,old))return 'Duplicate top-level declaration near '+path+':'+issue+'. Nothing written. Replace the original declaration instead of adding a second one.';
}
