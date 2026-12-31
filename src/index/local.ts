/** Local, lexical index. A text occurrence is not proof of a resolved symbol. */
import { createHash } from "node:crypto";
import { isAbsolute, win32 } from "node:path";
import type { Evidence } from "../contracts/index.js";

export function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
const identifierRE = /[\p{L}_$][\p{L}\p{M}\p{N}_$]*/gu;
const wordRE = /[\p{L}\p{N}_$][\p{L}\p{M}\p{N}_$]*/gu;
export const isIdentifier = (s: string): boolean =>
  s.length <= 192 && /^[\p{L}_$][\p{L}\p{M}\p{N}_$]*$/u.test(s);
export function canonicalRelative(p: unknown): p is string {
  if (typeof p !== "string" || p.length === 0 || p.length > 4096 || isAbsolute(p) || win32.isAbsolute(p)) return false;
  return !/[\\:\x00-\x1f\x7f]/u.test(p) && p.split("/").every(s => s !== "" && s !== "." && s !== "..");
}
/** In addition to the shared a3 file/access policy. Don't echo matches in errors. */
export function sensitive(text: string): boolean {
  if (/-----BEGIN [^-\r\n]*(?:PRIVATE KEY|OPENSSH)[^-\r\n]*-----|\b(?:Bearer\s+[^\s'"]{6,}|sk-(?:proj-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/iu.test(text)) return true;
  const assignment=/(?:^|[^\w])(?:[\w-]*[_-])?(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|authorization)(?:[_-][\w-]+)?["']?\s*([:=])\s*(["']?)([^\s,;()}'"\]]{3,})/giu;
  for (const [,separator,quote,value] of text.matchAll(assignment)) {
    // Common TypeScript annotations are not literal values; quoted equivalents remain restricted.
    if (separator===":" && !quote && /^(?:string|number|boolean|symbol|bigint|null|undefined|unknown|never|any)$/u.test(value!)) continue;
    return true;
  }
  return false;
}
export function asLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r\n|[\r\n]/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}
const folded = (s:string) => s.normalize("NFKC").toLowerCase();
export const symbolTerm = (s:string):string => "s"+digest(s);
export function factTerms(s:string, limit = 1024):string[] {
  const parts = new Set<string>();
  for (const m of s.matchAll(wordRE)) {
    if (m[0].length <= 192) parts.add("f"+digest(folded(m[0])));
    if (parts.size >= limit) break;
  }
  return [...parts];
}
type Posting = { line:number; terms:string };
export function indexLines(lines: string[]): { postings: Posting[]; partial:boolean } {
  const out:Posting[]=[];
  const cache=new Map<string,string>();
  let count=0, partial=false;
  for (let i=0;i<lines.length;i++){
    if (i>=4096 || count>=24_000){partial=true;break;}
    const terms=new Set<string>();
    for (const m of lines[i]!.matchAll(identifierRE)) {
      if(m[0].length>192){partial=true;continue;}
      if(terms.size>=64 || count>=24_000){partial=true;break;}
      let t=cache.get(m[0]);
      if(!t){ t=symbolTerm(m[0]); if(cache.size<2048)cache.set(m[0],t); }
      if(!terms.has(t)){terms.add(t);count++;}
    }
    if(terms.size) out.push({line:i+1,terms:[...terms].join(" ")});
  }
  return {postings:out,partial};
}
/** Optional boundaries only. No AST/LSP indexes or remote services start in the MVP. */
export interface SyntaxIndexAdapter {
  readonly version: string;
  definitions(snapshot: {path:string;revision:string;text:string}): Promise<Evidence[]>;
}
export interface SemanticIndexAdapter {
  readonly version: string;
  definitionsAt(site: Evidence, signal?: AbortSignal): Promise<{evidence:Evidence[];complete:boolean}>;
}

/** Suppress stopword-only queries; hashed FTS postings still preserve exact identifier spelling separately. */
const stopwords=new Set("a an the and or of for with to is are in on that this from as и в во на за для из с со по как что это к от о".split(" "));
export function recallTerms(s:string):string[]{
  const q:string[]=[];
  for(const m of s.slice(0,4000).matchAll(/[\p{L}\p{N}_$][\p{L}\p{M}\p{N}_$]*/gu)){
    if(!stopwords.has(m[0].normalize("NFKC").toLowerCase()))q.push(m[0]);
    if(q.length>=64)break;
  }
  return factTerms(q.join(" "),16);
}
