//! Cross-file API contract mapping, broken import/export checks, static arity verification,
//! and candidate feature graph extraction — reusing the R03 Analyzer over authorized snapshots.
//!
//! Pure function over request-provided snapshots: zero filesystem access, zero execution.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::engine::{validate_snapshot_path, CachedFile, CachedInner};
use crate::lexer::{detect_lang, mask, Lang};
use crate::model::{Def, DefKind, ImportKind, LineIndex, MAX_INDEXED_FILE_BYTES, MAX_TOTAL_SOURCE_BYTES};
use crate::parse::parse_file;
use crate::rank::Analyzer;

const MAX_CONTRACT_FILES: usize = 256;
const MAX_API_ENTRIES: usize = 96;
const MAX_DEP_EDGES: usize = 192;

#[derive(Clone, Debug)]
struct ParamSpec {
    min_args: usize,
    max_args: Option<usize>,
    has_rest: bool,
    param_names: Vec<String>,
    parseable: bool,
}

fn split_top_level_commas(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth_p = 0i32;
    let mut depth_b = 0i32;
    let mut depth_c = 0i32;
    let mut depth_a = 0i32;
    let mut start = 0usize;
    let bytes = s.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        match b {
            b'(' => depth_p += 1,
            b')' => depth_p -= 1,
            b'[' => depth_b += 1,
            b']' => depth_b -= 1,
            b'{' => depth_c += 1,
            b'}' => depth_c -= 1,
            b'<' => depth_a += 1,
            b'>' => {
                if depth_a > 0 {
                    depth_a -= 1;
                }
            }
            b',' if depth_p == 0 && depth_b == 0 && depth_c == 0 && depth_a == 0 => {
                out.push(&s[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    if start <= s.len() {
        out.push(&s[start..]);
    }
    out
}

/// Extract static parameter count bounds from a callable declaration header in masked text.
fn extract_param_spec(lang: Lang, masked: &str, li: &LineIndex, d: &Def) -> ParamSpec {
    let unparseable = ParamSpec {
        min_args: 0,
        max_args: None,
        has_rest: false,
        param_names: Vec::new(),
        parseable: false,
    };
    if !d.kind.is_callable() || d.header_line == 0 || (d.header_line as usize) > li.len() {
        return unparseable;
    }
    let start_idx = (d.header_line - 1) as usize;
    let end_idx = (start_idx + 8).min(li.len().saturating_sub(1));
    let slice_start = li.start(start_idx);
    let slice_end = li.content_end(end_idx);
    let win = &masked[slice_start..slice_end];
    let name_pos = match win.find(&d.name) {
        Some(p) => p + d.name.len(),
        None => return unparseable,
    };
    let rest = &win[name_pos..];
    // Skip optional generic parameter block `<...>` or `[...]` (Go/Rust/TS) before `(`.
    let bytes = rest.as_bytes();
    let mut p = 0usize;
    while p < bytes.len() && bytes[p].is_ascii_whitespace() {
        p += 1;
    }
    if p < bytes.len() && (bytes[p] == b'<' || (lang == Lang::Go && bytes[p] == b'[')) {
        let open = bytes[p];
        let close = if open == b'<' { b'>' } else { b']' };
        let mut depth = 0i32;
        while p < bytes.len() {
            if bytes[p] == open {
                depth += 1;
            } else if bytes[p] == close {
                depth -= 1;
                if depth == 0 {
                    p += 1;
                    break;
                }
            }
            p += 1;
        }
        while p < bytes.len() && bytes[p].is_ascii_whitespace() {
            p += 1;
        }
    }
    if p >= bytes.len() || bytes[p] != b'(' {
        return unparseable;
    }
    let open = p;
    let mut depth = 0i32;
    let mut close = None;
    for (i, &b) in bytes[open..].iter().enumerate() {
        match b {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    close = Some(open + i);
                    break;
                }
            }
            _ => {}
        }
    }
    let Some(close_pos) = close else {
        return unparseable;
    };
    let inner = rest[open + 1..close_pos].trim();
    if inner.is_empty() {
        return ParamSpec {
            min_args: 0,
            max_args: Some(0),
            has_rest: false,
            param_names: Vec::new(),
            parseable: true,
        };
    }

    let mut min_args = 0usize;
    let mut max_args = 0usize;
    let mut has_rest = false;
    let mut names = Vec::new();
    let parts = split_top_level_commas(inner);
    for (pi, raw_part) in parts.iter().enumerate() {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        // Python positional-only / keyword-only markers
        if lang == Lang::Python && (part == "/" || part == "*") {
            continue;
        }
        // Receiver parameters (`self`, `&self`, `&mut self`, `cls`, `this`)
        if pi == 0 {
            let clean = part.trim_start_matches(['&', '*']).trim();
            let clean = clean.strip_prefix("mut ").unwrap_or(clean).trim();
            let first_tok = clean.split(|c: char| !(c.is_alphanumeric() || c == '_')).next().unwrap_or("");
            if matches!(first_tok, "self" | "cls" | "this") && d.kind == DefKind::Method {
                continue;
            }
        }
        // Variadic / rest / kwargs
        if part.starts_with("...")
            || (lang == Lang::Python && (part.starts_with('*')))
            || (lang == Lang::Go && part.contains("..."))
        {
            has_rest = true;
            continue;
        }
        // Go allows grouped params like `a, b int` — each comma-separated item is one param!
        let has_default = part.contains('=') || part.contains("?:");
        // Extract first identifier (skipping destructuring `{...}` or `[...]`).
        let name = if part.starts_with('{') || part.starts_with('[') {
            "options".to_string()
        } else {
            let cleaned = part.strip_prefix("mut ").unwrap_or(part).trim();
            cleaned
                .split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
                .next()
                .unwrap_or("")
                .to_string()
        };
        if !name.is_empty() {
            names.push(name);
        }
        max_args += 1;
        if !has_default {
            min_args += 1;
        }
    }
    ParamSpec {
        min_args,
        max_args: if has_rest { None } else { Some(max_args) },
        has_rest,
        param_names: names,
        parseable: true,
    }
}

/// Count statically obvious arguments at a single-line call site `callee(...)`.
/// Returns `None` if multi-line, spread/kwargs, or uncertain.
fn count_static_call_args(lang: Lang, masked_line: &str, callee_col: usize, callee_len: usize) -> Option<usize> {
    let start = callee_col.checked_add(callee_len)?;
    if start >= masked_line.len() {
        return None;
    }
    let rest = &masked_line[start..];
    let bytes = rest.as_bytes();
    let mut p = 0usize;
    while p < bytes.len() && (bytes[p] == b' ' || bytes[p] == b'\t') {
        p += 1;
    }
    // Skip generic turbofish or TS type args `<...>` on call site if present.
    if p < bytes.len() && bytes[p] == b'<' {
        let mut depth = 0i32;
        while p < bytes.len() {
            if bytes[p] == b'<' {
                depth += 1;
            } else if bytes[p] == b'>' {
                depth -= 1;
                if depth == 0 {
                    p += 1;
                    break;
                }
            }
            p += 1;
        }
        while p < bytes.len() && (bytes[p] == b' ' || bytes[p] == b'\t') {
            p += 1;
        }
    }
    if p >= bytes.len() || bytes[p] != b'(' {
        return None;
    }
    let open = p;
    let mut depth = 0i32;
    let mut close = None;
    for (i, &b) in bytes[open..].iter().enumerate() {
        match b {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    close = Some(open + i);
                    break;
                }
            }
            _ => {}
        }
    }
    let close_pos = close?;
    let inner = rest[open + 1..close_pos].trim();
    if inner.is_empty() {
        return Some(0);
    }
    let parts = split_top_level_commas(inner);
    let mut count = 0usize;
    for raw in parts {
        let part = raw.trim();
        if part.is_empty() {
            continue;
        }
        // Reject spread/star/kwargs/keyword-only ambiguity -> mark uncertain rather than false positive!
        if part.starts_with("...")
            || part.ends_with("...")
            || (lang == Lang::Python && (part.starts_with('*') || part.contains('=')))
        {
            return None;
        }
        count += 1;
    }
    Some(count)
}

fn parse_snapshot_map(arr: &Value, label: &str) -> Result<HashMap<String, Arc<CachedFile>>, String> {
    let items = arr
        .as_array()
        .ok_or_else(|| format!("{label} must be an array"))?;
    if items.len() > MAX_CONTRACT_FILES {
        return Err(format!("{label} exceeds {MAX_CONTRACT_FILES} files"));
    }
    let mut out = HashMap::with_capacity(items.len());
    let mut total_bytes = 0usize;
    for (i, item) in items.iter().enumerate() {
        let o = item
            .as_object()
            .ok_or_else(|| format!("{label}[{i}] must be an object"))?;
        let path = o
            .get("path")
            .and_then(|x| x.as_str())
            .ok_or_else(|| format!("{label}[{i}].path must be a string"))?;
        validate_snapshot_path(path).map_err(|e| format!("{label}[{i}].path: {e}"))?;
        let rev = o.get("revision").and_then(|x| x.as_str()).unwrap_or("");
        let text = o
            .get("text")
            .and_then(|x| x.as_str())
            .ok_or_else(|| format!("{label}[{i}].text must be a string"))?;
        total_bytes = total_bytes.saturating_add(text.len());
        if total_bytes > MAX_TOTAL_SOURCE_BYTES {
            return Err("snapshot exceeds total size limit".into());
        }
        if text.len() > MAX_INDEXED_FILE_BYTES || detect_lang(path) == Lang::Other {
            continue;
        }
        let lines = LineIndex::new(text);
        let parsed = parse_file(path, text);
        let inner = Arc::new(CachedInner {
            text: text.to_string(),
            lines,
            parsed,
        });
        out.insert(
            path.to_string(),
            Arc::new(CachedFile {
                revision: rev.to_string(),
                inner,
            }),
        );
    }
    Ok(out)
}

fn def_sig_key(d: &Def) -> String {
    match &d.qual {
        Some(q) => format!("{q}.{}", d.name),
        None => d.name.clone(),
    }
}

/// Analyze cross-file contract consistency between `before` and `after` snapshots.
/// Returns a bounded JSON report with:
///   - `changedApis`: added/modified/removed APIs with param bounds & callers/callees
///   - `brokenImports`: proven unresolved named imports after removing/renaming symbols
///   - `arityMismatches`: proven static arity mismatches at cross-file call sites
///   - `dependencies`: 1-hop cross-file producer/consumer edges
///   - `uncertain`: explicit list of files/calls whose semantics could not be statically proven
pub fn analyze_contract(req: &str) -> Value {
    match analyze_contract_inner(req) {
        Ok(v) => v,
        Err(msg) => json!({ "ok": false, "error": msg }),
    }
}

fn analyze_contract_inner(req: &str) -> Result<Value, String> {
    let v: Value = serde_json::from_str(req).map_err(|e| format!("Invalid JSON: {e}"))?;
    let obj = v.as_object().ok_or("Request must be an object")?;
    let before_map = parse_snapshot_map(obj.get("before").ok_or("Missing before")?, "before")?;
    let after_map = parse_snapshot_map(obj.get("after").ok_or("Missing after")?, "after")?;
    let changed_set: HashSet<String> = obj
        .get("changed")
        .and_then(|x| x.as_array())
        .ok_or("Missing changed array")?
        .iter()
        .filter_map(|x| x.as_str().map(String::from))
        .collect();

    let before_a = Analyzer::build(&before_map);
    let after_a = Analyzer::build(&after_map);

    let mut masked_before: HashMap<String, String> = HashMap::new();
    let mut masked_after: HashMap<String, String> = HashMap::new();
    let mut uncertain: Vec<Value> = Vec::new();

    for (p, cf) in &after_map {
        if cf.parsed.truncated {
            uncertain.push(json!({"path": p, "reason": "truncated-parse"}));
        }
        if let Ok(m) = String::from_utf8(mask(cf.parsed.lang, &cf.text).masked) {
            masked_after.insert(p.clone(), m);
        }
    }
    for (p, cf) in &before_map {
        if changed_set.contains(p) {
            if let Ok(m) = String::from_utf8(mask(cf.parsed.lang, &cf.text).masked) {
                masked_before.insert(p.clone(), m);
            }
        }
    }

    // 1. Collect changed API definitions (added, modified, removed) across changed files.
    let mut changed_apis: Vec<Value> = Vec::new();
    let mut removed_symbols_by_file: HashMap<String, HashSet<String>> = HashMap::new();
    let mut after_symbols_by_file: HashMap<String, HashSet<String>> = HashMap::new();
    let mut changed_param_specs: HashMap<(String, String), (ParamSpec, Option<ParamSpec>, u32, bool)> = HashMap::new();

    let mut sorted_changed: Vec<&String> = changed_set.iter().collect();
    sorted_changed.sort();

    for path in &sorted_changed {
        let b_cf = before_map.get(*path);
        let a_cf = after_map.get(*path);

        let mut b_defs: HashMap<String, &Def> = HashMap::new();
        if let Some(cf) = b_cf {
            for d in &cf.parsed.defs {
                if !d.is_test {
                    b_defs.insert(def_sig_key(d), d);
                }
            }
        }
        let mut a_defs: HashMap<String, &Def> = HashMap::new();
        let mut after_names: HashSet<String> = HashSet::new();
        if let Some(cf) = a_cf {
            for d in &cf.parsed.defs {
                if !d.is_test {
                    a_defs.insert(def_sig_key(d), d);
                    after_names.insert(d.name.clone());
                }
            }
            // Also record re-exported bindings (`export { foo } from ...`, Python imports, Rust `pub use`)
            // so valid re-exports are never flagged as removed!
            for imp in &cf.parsed.imports {
                for b in &imp.bindings {
                    if !b.local.is_empty() && b.local != "*" {
                        after_names.insert(b.local.clone());
                    }
                    if !b.original.is_empty() && b.original != "*" && b.original != "__module__" {
                        after_names.insert(b.original.clone());
                    }
                }
            }
        }
        after_symbols_by_file.insert((*path).clone(), after_names.clone());

        let mut removed = HashSet::new();
        for (k, bd) in &b_defs {
            if !a_defs.contains_key(k) && !after_names.contains(&bd.name) {
                removed.insert(bd.name.clone());
                if changed_apis.len() < MAX_API_ENTRIES {
                    changed_apis.push(json!({
                        "path": path,
                        "symbol": k,
                        "name": bd.name,
                        "kind": bd.kind.label(),
                        "status": "removed",
                        "exported": bd.exported,
                        "line": bd.start_line
                    }));
                }
            }
        }
        if !removed.is_empty() {
            removed_symbols_by_file.insert((*path).clone(), removed);
        }

        if let Some(cf) = a_cf {
            let m_after = masked_after.get(*path).map(String::as_str).unwrap_or("");
            let m_before = masked_before.get(*path).map(String::as_str).unwrap_or("");
            for (k, ad) in &a_defs {
                let before_def = b_defs.get(k).copied();
                let after_body = {
                    let s = cf.lines.start((ad.start_line as usize).saturating_sub(1));
                    let e = cf.lines.content_end((ad.end_line as usize).saturating_sub(1).min(cf.lines.len().saturating_sub(1)));
                    &cf.text[s..e]
                };
                let status = match before_def {
                    None => "added",
                    Some(bd) => {
                        let bcf = b_cf.unwrap();
                        let bs = bcf.lines.start((bd.start_line as usize).saturating_sub(1));
                        let be = bcf.lines.content_end((bd.end_line as usize).saturating_sub(1).min(bcf.lines.len().saturating_sub(1)));
                        if &bcf.text[bs..be] == after_body {
                            "unchanged"
                        } else {
                            "modified"
                        }
                    }
                };
                if status == "unchanged" {
                    continue;
                }
                let a_spec = extract_param_spec(cf.parsed.lang, m_after, &cf.lines, ad);
                let b_spec = before_def.and_then(|bd| {
                    b_cf.map(|bcf| extract_param_spec(bcf.parsed.lang, m_before, &bcf.lines, bd))
                });
                let header = if ad.header_line >= 1 && (ad.header_line as usize) <= cf.lines.len() {
                    let i = (ad.header_line - 1) as usize;
                    cf.text[cf.lines.start(i)..cf.lines.content_end(i)].trim().to_string()
                } else {
                    String::new()
                };
                if ad.kind.is_callable() && ad.qual.is_none() {
                    changed_param_specs.insert(
                        ((*path).clone(), ad.name.clone()),
                        (a_spec.clone(), b_spec.clone(), ad.header_line, ad.exported),
                    );
                }
                if changed_apis.len() < MAX_API_ENTRIES {
                    changed_apis.push(json!({
                        "path": path,
                        "symbol": k,
                        "name": ad.name,
                        "kind": ad.kind.label(),
                        "status": status,
                        "exported": ad.exported,
                        "startLine": ad.start_line,
                        "endLine": ad.end_line,
                        "header": header,
                        "params": {
                            "parseable": a_spec.parseable,
                            "minArgs": a_spec.min_args,
                            "maxArgs": a_spec.max_args,
                            "hasRest": a_spec.has_rest,
                            "names": a_spec.param_names
                        }
                    }));
                }
            }
        }
    }

    // 2. Proven check: broken named cross-file imports pointing at symbols removed/missing from a changed file.
    let mut broken_imports: Vec<Value> = Vec::new();
    for fi in 0..after_a.file_count() {
        let from_path = after_a.path_of(fi);
        let cf = after_a.cached_file(fi);
        for (ii, imp) in cf.parsed.imports.iter().enumerate() {
            let targets = after_a.resolved_import_targets(fi, ii);
            if targets.is_empty() {
                continue;
            }
            // Only check imports that resolve cleanly to a SINGLE local target file (no ambiguous barrels).
            if targets.len() != 1 {
                continue;
            }
            let tfi = targets[0];
            let target_path = after_a.path_of(tfi);
            if target_path == from_path {
                continue;
            }
            let Some(target_syms) = after_symbols_by_file.get(target_path) else {
                continue;
            };
            let target_cf = after_a.cached_file(tfi);
            // Skip if target file uses star re-export (`export * from ...`) or `__all__` dynamic exports.
            let has_star_reexport = target_cf.text.contains("export *") || target_cf.text.contains("pub use *");
            if has_star_reexport {
                continue;
            }
            for b in &imp.bindings {
                if b.kind != ImportKind::Named {
                    continue;
                }
                let sym = if b.original.is_empty() || b.original == "__module__" {
                    b.local.as_str()
                } else {
                    b.original.as_str()
                };
                if sym.is_empty() || sym == "*" {
                    continue;
                }
                if !target_syms.contains(sym) {
                    // Confirm symbol is NOT defined anywhere in target_cf text as an exported identifier
                    // (guards against `export const x = ...` or `module.exports.x` patterns the parser missed).
                    let maybe_present = target_cf.text.contains(sym);
                    let was_removed = removed_symbols_by_file
                        .get(target_path)
                        .map(|s| s.contains(sym))
                        .unwrap_or(false);
                    if was_removed || !maybe_present {
                        broken_imports.push(json!({
                            "code": "BROKEN_IMPORT",
                            "path": from_path,
                            "line": imp.start_line,
                            "symbol": sym,
                            "targetPath": target_path,
                            "wasRemoved": was_removed
                        }));
                    } else {
                        uncertain.push(json!({
                            "path": from_path,
                            "line": imp.start_line,
                            "reason": format!("unverified-export:{sym}->{target_path}")
                        }));
                    }
                }
            }
        }
    }

    // 3. Proven check: static arity mismatches at direct call sites of changed functions.
    let mut arity_mismatches: Vec<Value> = Vec::new();
    let mut dependencies: Vec<Value> = Vec::new();
    let mut seen_edges: HashSet<(String, u32, String, String)> = HashSet::new();

    for fi in 0..after_a.file_count() {
        let p = after_a.path_of(fi);
        if !changed_set.contains(p) {
            continue;
        }
        let f_ids = after_a.def_ids_in_file(fi);
        for &def_id in f_ids {
            let d = after_a.def_by_id(def_id);
            if d.is_test || !d.kind.is_callable() {
                continue;
            }
            // Collect 1-hop cross-file callers + check static arity on changed top-level functions.
            let spec_entry = if d.qual.is_none() {
                changed_param_specs.get(&(p.to_string(), d.name.clone()))
            } else {
                None
            };
            // Only enforce arity check when the function name is unique inside its file (no overloads).
            let overloaded_in_file = f_ids
                .iter()
                .filter(|&&oid| after_a.def_by_id(oid).name == d.name && after_a.def_by_id(oid).qual == d.qual)
                .count()
                > 1;

            for (caller_opt, cfi, cline, conf) in after_a.caller_refs_of(def_id) {
                let caller_path = after_a.path_of(cfi);
                let caller_sym = caller_opt
                    .map(|cid| def_sig_key(after_a.def_by_id(cid)))
                    .unwrap_or_else(|| "<top>".to_string());
                if caller_path != p && dependencies.len() < MAX_DEP_EDGES {
                    let key = (caller_path.to_string(), cline, p.to_string(), def_sig_key(d));
                    if seen_edges.insert(key) {
                        dependencies.push(json!({
                            "kind": "caller",
                            "fromPath": caller_path,
                            "fromLine": cline,
                            "fromSymbol": caller_sym,
                            "toPath": p,
                            "toLine": d.header_line,
                            "toSymbol": def_sig_key(d),
                            "confidence": (conf * 100.0).round() / 100.0
                        }));
                    }
                }

                // Check static arity on high-confidence resolved calls when signature is parseable and unambiguous.
                if conf >= 0.90 && !overloaded_in_file {
                    if let Some((a_spec, b_spec_opt, def_line, _exported)) = spec_entry {
                        // Trigger strict arity check when signature actually changed OR arity is strictly fixed and caller is in a changed/imported file.
                        let sig_changed = match b_spec_opt {
                            Some(bs) if bs.parseable => bs.min_args != a_spec.min_args || bs.max_args != a_spec.max_args,
                            _ => true,
                        };
                        if a_spec.parseable && sig_changed && !a_spec.has_rest {
                            let ccf = after_a.cached_file(cfi);
                            if let Some(m_caller) = masked_after.get(caller_path) {
                                if cline >= 1 && (cline as usize) <= ccf.lines.len() {
                                    let li_idx = (cline - 1) as usize;
                                    let mline = &m_caller[ccf.lines.start(li_idx)..ccf.lines.content_end(li_idx)];
                                    // Find matching call site on `cline`
                                    for call in &ccf.parsed.calls {
                                        if call.line == cline && call.callee == d.name && call.receiver.is_none() {
                                            if let Some(actual) = count_static_call_args(ccf.parsed.lang, mline, call.col as usize, call.callee.len()) {
                                                let too_few = actual < a_spec.min_args;
                                                let too_many = a_spec.max_args.map(|mx| actual > mx).unwrap_or(false);
                                                if too_few || too_many {
                                                    arity_mismatches.push(json!({
                                                        "code": "ARITY_MISMATCH",
                                                        "path": caller_path,
                                                        "line": cline,
                                                        "symbol": d.name,
                                                        "actual": actual,
                                                        "expectedMin": a_spec.min_args,
                                                        "expectedMax": a_spec.max_args,
                                                        "defPath": p,
                                                        "defLine": def_line
                                                    }));
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Collect 1-hop cross-file callees.
            for (callee_id, cline, conf) in after_a.call_edges_from(def_id) {
                let tfi = after_a.def_fi_of(callee_id);
                let target_path = after_a.path_of(tfi);
                let td = after_a.def_by_id(callee_id);
                if target_path != p && !td.is_test && dependencies.len() < MAX_DEP_EDGES {
                    let key = (p.to_string(), cline, target_path.to_string(), def_sig_key(td));
                    if seen_edges.insert(key) {
                        dependencies.push(json!({
                            "kind": "callee",
                            "fromPath": p,
                            "fromLine": cline,
                            "fromSymbol": def_sig_key(d),
                            "toPath": target_path,
                            "toLine": td.header_line,
                            "toSymbol": def_sig_key(td),
                            "confidence": (conf * 100.0).round() / 100.0
                        }));
                    }
                }
            }
        }
    }

    // Also include callers from BEFORE snapshot whose target was removed in AFTER snapshot!
    for fi in 0..before_a.file_count() {
        let p = before_a.path_of(fi);
        let Some(removed) = removed_symbols_by_file.get(p) else {
            continue;
        };
        for &def_id in before_a.def_ids_in_file(fi) {
            let d = before_a.def_by_id(def_id);
            if d.is_test || !removed.contains(&d.name) {
                continue;
            }
            for (_caller_opt, cfi, cline, conf) in before_a.caller_refs_of(def_id) {
                if conf < 0.85 {
                    continue;
                }
                let caller_path = before_a.path_of(cfi);
                if caller_path == p || changed_set.contains(caller_path) {
                    continue;
                }
                // Unchanged caller file still references a symbol removed from `p`!
                if let Some(after_caller) = after_map.get(caller_path) {
                    if after_caller.text.contains(&d.name) {
                        let already = broken_imports
                            .iter()
                            .any(|x| x["path"] == caller_path && x["symbol"] == d.name);
                        if !already {
                            broken_imports.push(json!({
                                "code": "DANGLING_CALLER",
                                "path": caller_path,
                                "line": cline,
                                "symbol": d.name,
                                "targetPath": p,
                                "wasRemoved": true
                            }));
                        }
                    }
                }
            }
        }
    }

    Ok(json!({
        "ok": true,
        "backend": "rust",
        "changedApis": changed_apis,
        "brokenImports": broken_imports,
        "arityMismatches": arity_mismatches,
        "dependencies": dependencies,
        "uncertain": uncertain
    }))
}

/// Extract graph-level reranker features for candidate spans directly from a cached Analyzer
/// (zero re-parsing!). Given `{ writable: [path...], spans: [{path, startLine, endLine}] }`,
/// returns per-span structural graph signals: definition count, exported flag, direct caller/callee
/// links to writable targets, import/export links to writable targets, and downstream consumer count.
pub fn extract_graph_features(a: &Analyzer, req: &str) -> Value {
    let Ok(v) = serde_json::from_str::<Value>(req) else {
        return json!({"ok": false, "error": "invalid json"});
    };
    let writable_set: HashSet<usize> = v
        .get("writable")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|p| p.as_str().and_then(|s| a.path_index(s)))
                .collect()
        })
        .unwrap_or_default();
    let Some(spans) = v.get("spans").and_then(|x| x.as_array()) else {
        return json!({"ok": false, "error": "missing spans"});
    };

    // Precompute which files import or are imported by any writable file.
    let mut imported_by_writable: HashSet<usize> = HashSet::new();
    let mut imports_writable: HashSet<usize> = HashSet::new();
    for fi in 0..a.file_count() {
        let cf = a.cached_file(fi);
        for ii in 0..cf.parsed.imports.len() {
            for &tfi in a.resolved_import_targets(fi, ii) {
                if writable_set.contains(&fi) && tfi != fi {
                    imported_by_writable.insert(tfi);
                }
                if writable_set.contains(&tfi) && fi != tfi {
                    imports_writable.insert(fi);
                }
            }
        }
    }

    let mut out = Vec::with_capacity(spans.len());
    for sp in spans {
        let p = sp.get("path").and_then(|x| x.as_str()).unwrap_or("");
        let start = sp.get("startLine").and_then(|x| x.as_u64()).unwrap_or(1) as u32;
        let end = sp.get("endLine").and_then(|x| x.as_u64()).unwrap_or(start as u64) as u32;
        let Some(fi) = a.path_index(p) else {
            out.push(json!({
                "found": false, "exported": false, "isDef": false,
                "writableCallers": 0, "writableCallees": 0,
                "importedByWritable": false, "importsWritable": false,
                "consumerCount": 0, "bytes": 0
            }));
            continue;
        };
        let cf = a.cached_file(fi);
        let bytes = cf.lines.span_bytes(start, end);
        let mut is_def = false;
        let mut exported = false;
        let mut writable_callers = 0usize;
        let mut writable_callees = 0usize;
        let mut consumer_files: HashSet<usize> = HashSet::new();
        let mut symbols: Vec<String> = Vec::new();
        for &def_id in a.def_ids_in_file(fi) {
            let d = a.def_by_id(def_id);
            if d.end_line < start || d.start_line > end {
                continue;
            }
            is_def = true;
            if d.exported {
                exported = true;
            }
            if symbols.len() < 4 && !d.name.is_empty() {
                symbols.push(d.name.clone());
            }
            for (_caller, cfi, _line, conf) in a.caller_refs_of(def_id) {
                if conf < 0.5 {
                    continue;
                }
                if writable_set.contains(&cfi) {
                    writable_callers += 1;
                }
                if cfi != fi {
                    consumer_files.insert(cfi);
                }
            }
            for (callee_id, _line, conf) in a.call_edges_from(def_id) {
                if conf < 0.5 {
                    continue;
                }
                let tfi = a.def_fi_of(callee_id);
                if writable_set.contains(&tfi) {
                    writable_callees += 1;
                }
            }
        }
        out.push(json!({
            "found": true,
            "exported": exported,
            "isDef": is_def,
            "writableCallers": writable_callers,
            "writableCallees": writable_callees,
            "importedByWritable": imported_by_writable.contains(&fi),
            "importsWritable": imports_writable.contains(&fi),
            "consumerCount": consumer_files.len(),
            "bytes": bytes,
            "symbols": symbols
        }));
    }
    json!({"ok": true, "features": out})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_broken_import_and_arity_mismatch_across_files() {
        let before = json!([
            {"path": "src/math.js", "revision": "1", "text": "export function scale(a, b) {\n  return a * b;\n}\nexport function helper() { return 1; }\n"},
            {"path": "src/app.js", "revision": "1", "text": "import { scale, helper } from './math.js';\nexport function run(x) {\n  return scale(x, 2) + helper();\n}\n"}
        ]);
        let after = json!([
            {"path": "src/math.js", "revision": "2", "text": "export function scale(a, b, factor) {\n  return a * b * factor;\n}\n"},
            {"path": "src/app.js", "revision": "1", "text": "import { scale, helper } from './math.js';\nexport function run(x) {\n  return scale(x, 2) + helper();\n}\n"}
        ]);
        let out = analyze_contract(&json!({"before": before, "after": after, "changed": ["src/math.js"]}).to_string());
        assert_eq!(out["ok"], true, "{out}");
        let broken = out["brokenImports"].as_array().unwrap();
        assert!(broken.iter().any(|b| b["symbol"] == "helper" && b["path"] == "src/app.js"), "{out}");
        let arity = out["arityMismatches"].as_array().unwrap();
        assert!(arity.iter().any(|a| a["symbol"] == "scale" && a["actual"] == 2 && a["expectedMin"] == 3), "{out}");
    }

    #[test]
    fn clean_refactor_has_zero_false_positives() {
        let before = json!([
            {"path": "src/math.js", "revision": "1", "text": "export function oldCalc(a, b) {\n  return a + b;\n}\n"},
            {"path": "src/app.js", "revision": "1", "text": "import { oldCalc } from './math.js';\nexport function run(x) {\n  return oldCalc(x, 1);\n}\n"}
        ]);
        let after = json!([
            {"path": "src/math.js", "revision": "2", "text": "export function newCalc(a, b, c = 0) {\n  return a + b + c;\n}\n"},
            {"path": "src/app.js", "revision": "2", "text": "import { newCalc } from './math.js';\nexport function run(x) {\n  return newCalc(x, 1);\n}\n"}
        ]);
        let out = analyze_contract(&json!({"before": before, "after": after, "changed": ["src/math.js", "src/app.js"]}).to_string());
        assert_eq!(out["ok"], true, "{out}");
        assert!(out["brokenImports"].as_array().unwrap().is_empty(), "{out}");
        assert!(out["arityMismatches"].as_array().unwrap().is_empty(), "{out}");
    }
}
