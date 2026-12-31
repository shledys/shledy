import { stripVTControlCharacters } from "node:util";
import type { Json, JsonObject } from "../contracts/index.js";

export function fail(code: string): never { throw new Error(code); }
export function object(v: unknown): v is JsonObject {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
/** Only ordinary JSON crosses the transport/journal boundary. Undefined optional object fields disappear. */
export function json(v: unknown, depth = 0): Json {
  if (depth > 80) fail("PROTOCOL_DEPTH_LIMIT");
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (Array.isArray(v)) return v.map(x => json(x, depth + 1));
  if (!object(v)) fail("PROTOCOL_INVALID_JSON");
  const out: JsonObject = {};
  for (const k of Object.keys(v)) {
    if (k === "__proto__" || k === "prototype" || k === "constructor") fail("PROTOCOL_INVALID_KEY");
    if (v[k] !== undefined) out[k] = json(v[k], depth + 1);
  }
  return out;
}
const marker = "[REDACTED]";
const isCredentialKey = (s: string) => {
  const name=s.replace(/([a-z])([A-Z])/g,"$1_$2").toLowerCase().replace(/[-\s]/g,"_");
  return /(?:^|_)(?:password|passwd|secret|private_key|api_key|auth_token|access_token|refresh_token|session_token|id_token|authorization|cookie|token)$/.test(name)
    || /^(?:set_cookie|client_secret|client_assertion|code_verifier)$/.test(name);
};
/** Redacts recognizable values, not arbitrary unlabeled secrets. Avoid putting sensitive files in the workspace. */
function redactPlain(s: string): string {
  return s
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, marker)
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+_.=\/-]+/gi, marker)
    .replace(/\b(?:sk-(?:[A-Za-z0-9_-]{10,})|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g, marker)
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{4,}\b/g, marker)
    .replace(/(?<![A-Za-z0-9_])((?:["']?)(?:[\w.-]{1,110}[_-])?(?:api[_-]?key|access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret|token|authorization|cookie)(?:["']?)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|\[REDACTED\]|[^\s,;}\]\r\n]+)/gi,
      (all: string, prefix: string) => {
        // A narrow unquoted TypeScript primitive after a colon is a type, not a credential.
        // "=" assignments, quoted values and non-type characters still use the normal redaction.
        const value=all.slice(prefix.length);
        if(/:\s*$/u.test(prefix)&&/^(?:string|number|boolean|symbol|bigint|unknown|never|any|void|null|undefined)\)*$/u.test(value))return all;
        return prefix+marker;
      });
}
/** Do not let harmless terminal formatting hide an otherwise recognized label/value.
 * Preserve exact authorized literal text when the extra normalization reveals no
 * redaction need; sealed model/credential-bearing inputs still reject via assertClean. */
export function cleanText(s:string):string {
  if(!/[\x1b\x9b]/u.test(s))return redactPlain(s);
  const display=stripVTControlCharacters(s),safe=redactPlain(display);
  return safe===display?redactPlain(s):safe;
}
export function scrub(v: Json): Json {
  if (typeof v === "string") return cleanText(v);
  if (Array.isArray(v)) return v.map(scrub);
  if (!object(v)) return v;
  const out: JsonObject={};
  for(const [k,x] of Object.entries(v)) out[k]=isCredentialKey(k)?marker:scrub(x);
  return out;
}
/** For sealed model items: never rewrite their payload/arguments or decode an opaque reasoning item. */
export function assertClean(v: Json): void {
  if (typeof v === "string") { if(cleanText(v)!==v) fail("SECRET_IN_PROTOCOL_ITEM"); return; }
  if(Array.isArray(v)){for(const x of v)assertClean(x);return;}
  if(!object(v)) return;
  for(const [k,x] of Object.entries(v)) {
    if(isCredentialKey(k)&&x!==null&&x!==marker)fail("SECRET_IN_PROTOCOL_ITEM");
    assertClean(x);
  }
}
export function validIdentifier(v:unknown, code="PROTOCOL_INVALID_ID"): asserts v is string {
  if(typeof v!=="string" || !/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,180}$/.test(v) || v==="." || v==="..")fail(code);
}
