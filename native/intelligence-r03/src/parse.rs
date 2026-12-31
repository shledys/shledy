//! Snapshot parsing entry point and shared lexical helpers.

use std::collections::BTreeSet;

use crate::lexer::{detect_lang, mask, Lang};
use crate::model::*;

pub(crate) struct Ctx<'a> {
    pub masked: &'a str,
    pub code: &'a str,
    pub li: &'a LineIndex,
    pub matching: &'a [u32],
}

impl<'a> Ctx<'a> {
    pub fn line(&self, i: usize) -> &'a str {
        &self.masked[self.li.start(i)..self.li.content_end(i)]
    }
    pub fn code_line(&self, i: usize) -> &'a str {
        &self.code[self.li.start(i)..self.li.content_end(i)]
    }
    pub fn abs(&self, line_idx: usize, col: usize) -> usize {
        self.li.start(line_idx) + col
    }
    pub fn close(&self, open: usize) -> Option<usize> {
        close_of(self.matching, open)
    }
    pub fn line_at(&self, abs: usize) -> u32 {
        self.li.line_at(abs)
    }
}

pub fn parse_file(path: &str, text: &str) -> ParsedFile {
    let lang = detect_lang(path);
    parse_text(lang, path, text)
}

pub fn parse_text(lang: Lang, path: &str, text: &str) -> ParsedFile {
    let li = LineIndex::new(text);
    if li.is_empty() {
        return ParsedFile::new(lang);
    }
    let mut m = mask(lang, text);
    // A UTF-8 BOM is preserved by the lexer for byte fidelity, but parsers must
    // treat it as whitespace at the start of line 1. Replacing its three bytes
    // with ASCII spaces keeps every byte offset/length identical.
    if m.masked.starts_with(&[0xEF, 0xBB, 0xBF]) {
        m.masked[0] = b' ';
        m.masked[1] = b' ';
        m.masked[2] = b' ';
    }
    let masked = match std::str::from_utf8(&m.masked) {
        Ok(s) => s,
        Err(_) => {
            let mut pf = ParsedFile::new(lang);
            pf.truncated = true;
            return pf;
        }
    };
    let code = match std::str::from_utf8(&m.code) {
        Ok(s) => s,
        Err(_) => {
            let mut pf = ParsedFile::new(lang);
            pf.truncated = true;
            return pf;
        }
    };
    let mut matching = vec![u32::MAX; text.len()];
    build_matching(masked.as_bytes(), &mut matching);
    let ctx = Ctx { masked, code, li: &li, matching: &matching };
    let mut pf = match lang {
        Lang::JavaScript | Lang::TypeScript => crate::lang_js::parse(lang, path, &ctx),
        Lang::Python => crate::lang_python::parse(path, &ctx),
        Lang::Rust => crate::lang_rust::parse(path, &ctx),
        Lang::Go => crate::lang_go::parse(path, &ctx),
        Lang::GdScript => crate::lang_gd::parse(path, &ctx),
        Lang::CSharp => crate::lang_cs::parse(path, &ctx),
        Lang::Java => crate::lang_java::parse(path, &ctx),
        Lang::Cpp => crate::lang_cpp::parse(path, &ctx),
        Lang::Other => ParsedFile::new(lang),
    };
    finalize(&mut pf, path, &li, masked);
    pf
}

/// Build matching offsets for `{}`, `()` and `[]` in one linear pass over masked text.
pub(crate) fn build_matching(masked: &[u8], out: &mut [u32]) {
    let mut stack: Vec<(u8, usize)> = Vec::new();
    for (i, &b) in masked.iter().enumerate() {
        match b {
            b'{' | b'(' | b'[' => stack.push((b, i)),
            b'}' | b')' | b']' => {
                let want = match b {
                    b'}' => b'{',
                    b')' => b'(',
                    _ => b'[',
                };
                if let Some(&(open, pos)) = stack.last() {
                    if open == want {
                        stack.pop();
                        out[pos] = i as u32;
                        out[i] = pos as u32;
                    } else if matches!(open, b'{' | b'(' | b'[') {
                        // Tolerate a mismatched closer inside broken code: unwind to a matching opener.
                        if let Some(idx) = stack.iter().rposition(|(o, _)| *o == want) {
                            let (_, pos2) = stack[idx];
                            stack.truncate(idx);
                            out[pos2] = i as u32;
                            out[i] = pos2 as u32;
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

pub(crate) fn close_of(matching: &[u32], open: usize) -> Option<usize> {
    matching.get(open).copied().filter(|v| *v != u32::MAX).map(|v| v as usize)
}


pub(crate) fn is_ident_start(c: u8) -> bool {
    c.is_ascii_alphabetic() || c == b'_' || c == b'$' || c >= 0x80
}

pub(crate) fn is_ident_cont(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_' || c == b'$' || c >= 0x80
}

/// Read an identifier starting at `i` as a borrowed slice (empty if none).
pub(crate) fn ident_at(s: &str, i: usize) -> &str {
    let b = s.as_bytes();
    if i >= b.len() || !is_ident_start(b[i]) {
        return "";
    }
    let mut j = i + 1;
    while j < b.len() && is_ident_cont(b[j]) {
        j += 1;
    }
    &s[i..j]
}

pub(crate) fn ident_end(b: &[u8], i: usize) -> usize {
    if i >= b.len() || !is_ident_start(b[i]) {
        return i;
    }
    let mut j = i + 1;
    while j < b.len() && is_ident_cont(b[j]) {
        j += 1;
    }
    j
}

pub(crate) fn skip_hspace(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && (b[i] == b' ' || b[i] == b'\t' || b[i] == b'\r') {
        i += 1;
    }
    i
}

pub(crate) fn skip_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && b[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

pub(crate) fn skip_ws_back(b: &[u8], mut i: usize) -> usize {
    while i > 0 && b[i - 1].is_ascii_whitespace() {
        i -= 1;
    }
    i
}

pub(crate) fn prev_word(s: &str, pos: usize) -> &str {
    let b = s.as_bytes();
    let mut i = pos.min(b.len());
    while i > 0 && (b[i - 1] == b' ' || b[i - 1] == b'\t') {
        i -= 1;
    }
    let end = i;
    while i > 0 && is_ident_cont(b[i - 1]) {
        i -= 1;
    }
    &s[i..end]
}


pub(crate) fn indent_cols(s: &str) -> usize {
    let mut c = 0usize;
    for b in s.bytes() {
        match b {
            b' ' => c += 1,
            b'\t' => c = (c / 4 + 1) * 4,
            _ => break,
        }
    }
    c
}

/// 1-based end line of an indentation block that starts on `header_idx` (0-based).
pub(crate) fn indent_block_end(masked: &str, li: &LineIndex, header_idx: usize, header_indent: usize, max_scan: usize) -> u32 {
    let n = li.len();
    let mut end = header_idx;
    let limit = (header_idx + 1 + max_scan).min(n);
    let mut j = header_idx + 1;
    while j < limit {
        let s = &masked[li.start(j)..li.content_end(j)];
        let trimmed_s = s.trim();
        if trimmed_s.is_empty() {
            j += 1;
            continue;
        }
        // A line consisting only of closing quotes (e.g. a column-0 triple-quote terminator)
        // belongs to a multiline string opened inside the block; it is not a real dedent.
        if trimmed_s.len() <= 4 && trimmed_s.chars().all(|c| c == '"' || c == '\'') {
            end = j;
            j += 1;
            continue;
        }
        if indent_cols(s) <= header_indent {
            break;
        }
        end = j;
        j += 1;
    }
    (end + 1) as u32
}

/// Scan forward from `from` to the first top-level `;` or logical statement end.
/// Bracket pairs are skipped via the matching table.
pub(crate) fn statement_end_line(ctx: &Ctx, from_abs: usize, max_lines: usize) -> u32 {
    let b = ctx.masked.as_bytes();
    let max_abs = (from_abs + max_lines * 400).min(b.len());
    let mut i = from_abs.min(b.len());
    while i < max_abs {
        let c = b[i];
        match c {
            b'(' | b'[' | b'{' => {
                if let Some(close) = ctx.close(i) {
                    i = close + 1;
                    continue;
                }
                i += 1;
            }
            b';' => return ctx.line_at(i),
            b'\n' => {
                // Continue when the previous non-space char implies a continuation.
                let p = skip_ws_back(&b[..i], i);
                let prev = if p > from_abs { b[p - 1] } else { 0 };
                let cont = matches!(prev, b'=' | b'+' | b'-' | b'*' | b'/' | b'&' | b'|' | b'?' | b':' | b',' | b'(' | b'.' | b'\\' | b'<' | b'>');
                if cont {
                    i += 1;
                    continue;
                }
                // look ahead for a chained member access
                let j = skip_ws(b, i + 1);
                if j < b.len() && matches!(b[j], b'.' | b'?' | b':') {
                    i += 1;
                    continue;
                }
                let end = if i > from_abs { i - 1 } else { i };
                return ctx.line_at(end);
            }
            _ => i += 1,
        }
    }
    ctx.line_at(max_abs.saturating_sub(1))
}

/// Split an identifier into lowercase search tokens (camelCase, snake_case, kebab).
pub(crate) fn split_tokens(s: &str, out: &mut Vec<String>) {
    let mut cur = String::new();
    let mut prev_lower_or_digit = false;
    for ch in s.chars() {
        if ch.is_alphanumeric() || ch == '_' || ch == '$' {
            if ch == '_' || ch == '$' {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
                prev_lower_or_digit = false;
                continue;
            }
            if ch.is_uppercase() && prev_lower_or_digit && !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            cur.extend(ch.to_lowercase());
            prev_lower_or_digit = ch.is_lowercase() || ch.is_numeric();
        } else if !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
            prev_lower_or_digit = false;
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
}

pub(crate) fn identifier_words(masked: &str, li: &LineIndex, start_line: u32, end_line: u32, cap: usize) -> Vec<String> {
    let mut set: BTreeSet<String> = BTreeSet::new();
    let n = li.len();
    let s = (start_line as usize).saturating_sub(1).min(n);
    let e = (end_line as usize).min(n).min(s + 400);
    for idx in s..e {
        let line = &masked[li.start(idx)..li.content_end(idx)];
        let b = line.as_bytes();
        let mut i = 0usize;
        while i < b.len() {
            if is_ident_start(b[i]) {
                let j = ident_end(b, i);
                let raw = &line[i..j];
                let mut toks = Vec::new();
                split_tokens(raw, &mut toks);
                for t in toks {
                    if t.len() >= 2 && t.len() <= 48 {
                        set.insert(t);
                    }
                    if set.len() >= cap * 2 {
                        break;
                    }
                }
                i = j;
            } else {
                i += 1;
            }
        }
        if set.len() >= cap * 2 {
            break;
        }
    }
    set.into_iter().take(cap).collect()
}

fn find_word_col(line: &str, word: &str) -> Option<usize> {
    let b = line.as_bytes();
    let w = word.as_bytes();
    let mut i = 0usize;
    while i + w.len() <= b.len() {
        if &b[i..i + w.len()] == w
            && (i == 0 || !is_ident_cont(b[i - 1]))
            && (i + w.len() == b.len() || !is_ident_cont(b[i + w.len()]))
        {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn skip_type_skips(line: &str, mut p: usize) -> usize {
    let b = line.as_bytes();
    loop {
        while p < b.len() && b[p].is_ascii_whitespace() {
            p += 1;
        }
        if p < b.len() && matches!(b[p], b'&' | b'*' | b'?' | b'!') {
            p += 1;
            continue;
        }
        let w = ident_at(line, p);
        if matches!(w, "mut" | "ref" | "dyn" | "impl") {
            p += w.len();
            continue;
        }
        break;
    }
    p
}

/// Read the first identifier of a type expression starting at `p`.
fn type_at(line: &str, p: usize) -> Option<(String, usize)> {
    let p = skip_type_skips(line, p);
    let first = ident_at(line, p);
    if first.is_empty() {
        return None;
    }
    let mut name = first.to_string();
    let mut end = p + first.len();
    // Qualified type names such as pkg.Type (Go selectors, namespace-qualified classes).
    while end < line.len() && line.as_bytes()[end] == b'.' {
        let next = ident_at(line, end + 1);
        if next.is_empty() {
            break;
        }
        name.push('.');
        name.push_str(next);
        end += 1 + next.len();
    }
    Some((name, end))
}

fn add_typed(out: &mut Vec<(String, String)>, name: &str, ty: &str) {
    const BAD: &[&str] = &[
        "if", "for", "while", "return", "var", "const", "let", "new", "self", "this", "true", "false",
        "null", "int", "float", "str", "bool", "string", "String", "number", "boolean", "any", "unknown",
        "void", "never", "object", "def", "class", "func", "function", "None", "super", "await", "async",
        "u8", "u16", "u32", "u64", "usize", "i8", "i16", "i32", "i64", "isize", "f32", "f64", "Vec",
        "Option", "Result", "bool", "char", "map", "slice", "error", "any",
    ];
    if name.is_empty() || ty.is_empty() || name.len() > 64 || ty.len() > 64 {
        return;
    }
    if BAD.contains(&name) || BAD.contains(&ty) || name.contains(' ') || ty.contains(' ') {
        return;
    }
    if !name.chars().next().map(|c| c.is_alphabetic() || c == '_').unwrap_or(false) || !ty.chars().next().map(|c| c.is_alphabetic() || c == '_').unwrap_or(false) {
        return;
    }
    if !out.iter().any(|(n, t)| n == name && t == ty) {
        out.push((name.to_string(), ty.to_string()));
    }
}

fn matching_paren(line: &str, open: usize) -> Option<usize> {
    let b = line.as_bytes();
    if open >= b.len() || b[open] != b'(' {
        return None;
    }
    let mut depth = 0i32;
    let mut i = open;
    while i < b.len() {
        match b[i] {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// Parse `name: Type, ...` (Python/Rust/TS) or `name Type, ...` (Go) parameter lists.
fn collect_params(line: &str, open: usize, out: &mut Vec<(String, String)>, require_colon: bool) {
    let close = match matching_paren(line, open) {
        Some(c) => c,
        None => return,
    };
    let inner = &line[open + 1..close];
    for part in inner.split(',') {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        let pb = p.as_bytes();
        let mut off = 0usize;
        if p.starts_with("...") {
            off = 3;
        }
        if off < pb.len() && matches!(pb[off], b'&' | b'*') {
            off += 1;
        }
        let name = ident_at(p, off);
        if name.is_empty() || matches!(name, "self" | "cls" | "this" | "mut" | "ref") {
            continue;
        }
        let mut q = off + name.len();
        while q < pb.len() && pb[q] == b' ' {
            q += 1;
        }
        if q < pb.len() && pb[q] == b':' {
            if let Some((ty, _)) = type_at(p, q + 1) {
                add_typed(out, name, &ty);
            }
        } else if !require_colon && q < pb.len() {
            // Go style name Type (pointer/ampersand prefixes are skipped by type_at)
            if let Some((ty, _)) = type_at(p, q) {
                add_typed(out, name, &ty);
            }
        }
    }
}

fn add_new_expr(rhs: &str, out: &mut Vec<(String, String)>, name: &str) {
    let t = rhs.trim_start();
    let rest = if let Some(r) = t.strip_prefix("new") {
        if r.starts_with(' ') || r.starts_with('\t') || r.starts_with('(') {
            r.trim_start()
        } else {
            return;
        }
    } else {
        return;
    };
    let w = ident_at(rest, 0);
    if !w.is_empty() {
        add_typed(out, name, w);
    }
}

fn add_from_rhs(line: &str, start: usize, out: &mut Vec<(String, String)>, name: &str) {
    let b = line.as_bytes();
    let mut p = start.min(b.len());
    while p < b.len() && (b[p] == b' ' || b[p] == b'\t') {
        p += 1;
    }
    let rest = &line[p..];
    let w = ident_at(rest, 0);
    if w.is_empty() {
        return;
    }
    let after = rest[w.len()..].trim_start();
    if after.starts_with('(') {
        if !matches!(w, "await" | "not" | "lambda" | "new") {
            add_typed(out, name, w);
        }
    } else if let Some(after_dot) = after.strip_prefix('.') {
        let nxt = ident_at(after_dot, 0);
        if nxt == "new" {
            add_typed(out, name, w);
        }
    } else if w == "await" {
        add_from_rhs(rest, 5, out, name);
    }
}

fn collect_typed_vars(lang: crate::lexer::Lang, masked: &str, li: &LineIndex) -> Vec<(String, String)> {
    use crate::lexer::Lang;
    let mut out: Vec<(String, String)> = Vec::new();
    let n = li.len();
    for i in 0..n {
        let line = &masked[li.start(i)..li.content_end(i)];
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let b = line.as_bytes();
        match lang {
            Lang::GdScript => {
                if let Some(fc) = find_word_col(trimmed, "func") {
                    if let Some(op) = trimmed[fc..].find('(').map(|x| fc + x) {
                        collect_params(trimmed, op, &mut out, true);
                    }
                }
                if let Some(vc) = find_word_col(line, "var") {
                    let mut q = vc + 3;
                    while q < b.len() && b[q] == b' ' {
                        q += 1;
                    }
                    let name = ident_at(line, q);
                    if !name.is_empty() {
                        q += name.len();
                        while q < b.len() && b[q] == b' ' {
                            q += 1;
                        }
                        if q < b.len() && b[q] == b':' {
                            q += 1;
                            if q < b.len() && b[q] == b'=' {
                                add_from_rhs(line, q + 1, &mut out, name);
                            } else if let Some((ty, _)) = type_at(line, q) {
                                add_typed(&mut out, name, &ty);
                            }
                        } else if q < b.len() && b[q] == b'=' {
                            add_from_rhs(line, q + 1, &mut out, name);
                        }
                    }
                }
            }
            Lang::Python => {
                if let Some(fc) = find_word_col(trimmed, "def") {
                    if let Some(op) = trimmed[fc..].find('(').map(|x| fc + x) {
                        collect_params(trimmed, op, &mut out, true);
                    }
                }
                // annotated declarations: name: Type = ... / self.name: Type = ...
                let mut p = 0usize;
                while p < b.len() {
                    if b[p] == b':' && !(p + 1 < b.len() && b[p + 1] == b'=') {
                        let mut e = p;
                        while e > 0 && b[e - 1] == b' ' {
                            e -= 1;
                        }
                        let mut s = e;
                        while s > 0 && is_ident_cont(b[s - 1]) {
                            s -= 1;
                        }
                        if s < e && is_ident_start(b[s]) {
                            let mut name_start = s;
                            if s >= 5 && &b[s - 5..s] == b"self." {
                                name_start = s - 5;
                            }
                            if let Some((ty, after_ty)) = type_at(line, p + 1) {
                                let rest = line[after_ty.min(line.len())..].trim_start();
                                if rest.starts_with('=') && !rest.starts_with("==") {
                                    add_typed(&mut out, &line[name_start..e], &ty);
                                }
                            }
                        }
                    }
                    p += 1;
                }
                // assignments: name = Type(...) / self.name = Type(...)
                if let Some(eq) = find_assign_eq(line) {
                    let lhs = line[..eq].trim_end();
                    let tail_start = lhs.rfind(|c: char| !(c.is_alphanumeric() || c == '_' || c == '.')).map(|x| x + 1).unwrap_or(0);
                    let name = &lhs[tail_start..];
                    let ok = !name.is_empty() && name.rsplit('.').all(|seg| !seg.is_empty() && ident_at(seg, 0) == seg);
                    if ok {
                        let rhs = line[eq + 1..].trim_start();
                        add_from_rhs(rhs, 0, &mut out, name);
                    }
                }
            }
            Lang::JavaScript | Lang::TypeScript => {
                // Function/method parameters with type annotations.
                if trimmed.contains('(') {
                    let open = if let Some(op) = trimmed.find('(') {
                        if trimmed[op..].contains(':') { Some(op) } else { None }
                    } else {
                        None
                    };
                    if let Some(op) = open {
                        collect_params(trimmed, op, &mut out, true);
                    }
                }
                for kw in ["const", "let", "var"] {
                    if let Some(kc) = find_word_col(line, kw) {
                        let mut q = kc + kw.len();
                        while q < b.len() && b[q] == b' ' {
                            q += 1;
                        }
                        let name = ident_at(line, q);
                        if name.is_empty() {
                            continue;
                        }
                        q += name.len();
                        while q < b.len() && b[q] == b' ' {
                            q += 1;
                        }
                        if q < b.len() && b[q] == b':' {
                            if let Some((ty, after)) = type_at(line, q + 1) {
                                add_typed(&mut out, name, &ty);
                                let rest = line[after.min(line.len())..].trim_start();
                                if let Some(r) = rest.strip_prefix('=') {
                                    add_new_expr(r.trim_start(), &mut out, name);
                                }
                            }
                        } else if q < b.len() && b[q] == b'=' {
                            add_new_expr(line[q + 1..].trim_start(), &mut out, name);
                        }
                    }
                }
                // class fields: [modifiers] name: Type / name = new Type(
                let mut t = trimmed;
                for _ in 0..4 {
                    let w = ident_at(t, 0);
                    if matches!(w, "public" | "private" | "protected" | "readonly" | "static" | "override" | "declare" | "accessor") {
                        t = t[w.len()..].trim_start();
                    } else {
                        break;
                    }
                }
                let fname = ident_at(t, 0);
                if !fname.is_empty() {
                    let after = t[fname.len()..].trim_start();
                    if let Some(rest) = after.strip_prefix(':') {
                        if let Some((ty, _)) = type_at(rest, 0) {
                            add_typed(&mut out, fname, &ty);
                        }
                    } else if let Some(rest) = after.strip_prefix('=') {
                        add_new_expr(rest.trim_start(), &mut out, fname);
                    }
                }
            }
            Lang::Rust => {
                if let Some(fc) = find_word_col(trimmed, "fn") {
                    if let Some(op) = trimmed[fc..].find('(').map(|x| fc + x) {
                        collect_params(trimmed, op, &mut out, true);
                    }
                }
                if let Some(lc) = find_word_col(line, "let") {
                    let mut q = lc + 3;
                    while q < b.len() && b[q] == b' ' {
                        q += 1;
                    }
                    if line[q..].starts_with("mut ") {
                        q += 4;
                    }
                    let name = ident_at(line, q);
                    if !name.is_empty() {
                        q += name.len();
                        while q < b.len() && b[q] == b' ' {
                            q += 1;
                        }
                        if q < b.len() && b[q] == b':' {
                            if let Some((ty, _)) = type_at(line, q + 1) {
                                add_typed(&mut out, name, &ty);
                            }
                        } else if q < b.len() && b[q] == b'=' {
                            let rest = line[q + 1..].trim_start();
                            let w = ident_at(rest, 0);
                            if !w.is_empty() {
                                let after = rest[w.len()..].trim_start();
                                if after.starts_with("::") || after.starts_with('{') {
                                    add_typed(&mut out, name, w);
                                }
                            }
                        }
                    }
                }
            }
            Lang::Go => {
                if trimmed.starts_with("func") {
                    if let Some(op) = line.find('(') {
                        if let Some(cl) = matching_paren(line, op) {
                            let after = line[cl + 1..].trim_start();
                            if !ident_at(after, 0).is_empty() {
                                // method: receiver list plus parameter list
                                collect_params(line, op, &mut out, false);
                                if let Some(op2) = line[cl + 1..].find('(').map(|x| cl + 1 + x) {
                                    collect_params(line, op2, &mut out, false);
                                }
                            } else {
                                collect_params(line, op, &mut out, false);
                            }
                        }
                    }
                }
                if let Some(vc) = find_word_col(line, "var") {
                    let mut q = vc + 3;
                    while q < b.len() && b[q] == b' ' {
                        q += 1;
                    }
                    let name = ident_at(line, q);
                    if !name.is_empty() {
                        let mut next = q + name.len();
                        while next < b.len() && b[next] == b' ' {
                            next += 1;
                        }
                        if next < b.len() && b[next] == b'=' {
                            go_rhs_type(line, next + 1, &mut out, name);
                        } else if let Some((ty, after_ty)) = type_at(line, q + name.len()) {
                            // Prefer a concrete composite/new RHS type hint when present:
                            // var w Writer = CSVWriter{} should resolve to CSVWriter.
                            let mut r = after_ty.min(line.len());
                            while r < line.len() && (line.as_bytes()[r] == b' ' || line.as_bytes()[r] == b'\t') {
                                r += 1;
                            }
                            if r < line.len() && line.as_bytes()[r] == b'=' {
                                go_rhs_type(line, r + 1, &mut out, name);
                            }
                            add_typed(&mut out, name, &ty);
                        }
                    }
                }
                if let Some(pos) = line.find(":=") {
                    let lhs = line[..pos].trim_end();
                    let name_start = lhs.rfind(|c: char| !(c.is_alphanumeric() || c == '_')).map(|x| x + 1).unwrap_or(0);
                    let name = &lhs[name_start..];
                    if !name.is_empty() && ident_at(name, 0) == name {
                        go_rhs_type(line, pos + 2, &mut out, name);
                    }
                }
            }
            Lang::CSharp | Lang::Java | Lang::Cpp | Lang::Other => {}
        }
    }
    out
}

/// Infer a Go variable's type from its initializer: &pkg.Type{}, pkg.Type{},
/// pkg.NewType(...) / NewType(...) / newType(...), or a direct constructor/conversion call.
fn go_rhs_type(line: &str, start: usize, out: &mut Vec<(String, String)>, name: &str) {
    let b = line.as_bytes();
    let mut p = start.min(b.len());
    while p < b.len() && (b[p] == b' ' || b[p] == b'\t') {
        p += 1;
    }
    while p < b.len() && (b[p] == b'&' || b[p] == b'*') {
        p += 1;
    }
    let w1 = ident_at(line, p);
    if w1.is_empty() {
        return;
    }
    let mut q = p + w1.len();
    let mut qual: Option<&str> = None;
    let mut w2 = w1;
    if q < b.len() && b[q] == b'.' {
        let nxt = ident_at(line, q + 1);
        if !nxt.is_empty() {
            qual = Some(w1);
            w2 = nxt;
            q += 1 + nxt.len();
        }
    }
    while q < b.len() && b[q] == b' ' {
        q += 1;
    }
    if q < b.len() && b[q] == b'{' {
        let ty = match qual {
            Some(qq) => format!("{}.{}", qq, w2),
            None => w2.to_string(),
        };
        add_typed(out, name, &ty);
    } else if q < b.len() && b[q] == b'(' {
        if (w2.starts_with("new") || w2.starts_with("New")) && w2.len() > 3 {
            let rest = &w2[3..];
            let mut chars = rest.chars();
            if let Some(first) = chars.next() {
                let tyname: String = if w2.starts_with("New") {
                    rest.to_string()
                } else {
                    first.to_lowercase().chain(chars).collect()
                };
                let ty = match qual {
                    Some(qq) => format!("{}.{}", qq, tyname),
                    None => tyname,
                };
                add_typed(out, name, &ty);
            }
        } else {
            let ty = match qual {
                Some(qq) => format!("{}.{}", qq, w2),
                None => w2.to_string(),
            };
            add_typed(out, name, &ty);
        }
    }
}

fn find_assign_eq(line: &str) -> Option<usize> {
    let b = line.as_bytes();
    let mut depth = 0i32;
    let mut i = 1usize;
    while i < b.len() {
        match b[i] {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => depth -= 1,
            b'=' if depth == 0 && !matches!(b[i - 1], b'=' | b'!' | b'<' | b'>' | b':') => {
                if i + 1 >= b.len() || b[i + 1] != b'=' {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}
pub(crate) fn path_is_test(path: &str) -> bool {
    let p = path.to_ascii_lowercase();
    let file = p.rsplit('/').next().unwrap_or(&p);
    p.starts_with("tests/")
        || p.starts_with("test/")
        || p.contains("/tests/")
        || p.contains("/test/")
        || p.contains("/__tests__/")
        || p.starts_with("__tests__/")
        || file.contains(".test.")
        || file.contains(".spec.")
        || file.ends_with("_test.go")
        || file.ends_with("_test.py")
        || file.ends_with("_test.gd")
        || (file.starts_with("test_") && (file.ends_with(".py") || file.ends_with(".gd")))
        || file == "tests.py"
        || (file.ends_with(".rs") && p.starts_with("tests/"))
}

/// True when a call at byte column `call_col` on a definition header line lies after the
/// body/suite marker ('{' or ':') at top level. Calls in parameter defaults/annotations before
/// the marker are evaluated at definition time, not inside the function body.
fn call_on_header_in_body(header: &str, call_col: usize) -> bool {
    let b = header.as_bytes();
    let mut depth = 0i32;
    let mut i = 0usize;
    while i < b.len() {
        match b[i] {
            b'(' | b'[' => depth += 1,
            b')' | b']' => depth -= 1,
            b'{' | b':' if depth == 0 => return call_col > i,
            b'=' if depth == 0 && i + 1 < b.len() && b[i + 1] == b'>' => return call_col > i + 1,
            _ => {}
        }
        i += 1;
    }
    false
}

fn finalize(pf: &mut ParsedFile, path: &str, li: &LineIndex, masked: &str) {
    let file_test = path_is_test(path);
    // Bound import/binding counts per file (bounds resolution work on adversarial snapshots).
    if pf.imports.len() > MAX_IMPORTS_PER_FILE {
        pf.imports.truncate(MAX_IMPORTS_PER_FILE);
        pf.truncated = true;
    }
    let mut total_bindings = 0usize;
    let mut kept_imports: Vec<ImportStmt> = Vec::with_capacity(pf.imports.len());
    for mut imp in pf.imports.drain(..) {
        let room = MAX_TOTAL_IMPORT_BINDINGS_PER_FILE.saturating_sub(total_bindings);
        if imp.bindings.len() > room {
            imp.bindings.truncate(room);
            pf.truncated = true;
        }
        total_bindings += imp.bindings.len();
        if total_bindings >= MAX_TOTAL_IMPORT_BINDINGS_PER_FILE {
            pf.truncated = true;
        }
        kept_imports.push(imp);
    }
    pf.imports = kept_imports;
    for d in pf.defs.iter_mut() {
        // clamp spans
        let max_line = li.len() as u32;
        d.start_line = d.start_line.clamp(1, max_line.max(1));
        d.end_line = d.end_line.clamp(d.start_line, max_line.max(1));
        d.header_line = d.header_line.clamp(1, max_line.max(1));
        if file_test {
            if d.kind.is_callable() || d.kind.is_type_like() {
                d.is_test = d.is_test || d.kind.is_callable();
            }
        }
    }
    for d in pf.defs.iter_mut() {
        d.words = identifier_words(masked, li, d.start_line, d.end_line, 96);
    }
    if !matches!(pf.lang, crate::lexer::Lang::CSharp | crate::lexer::Lang::Java | crate::lexer::Lang::Cpp) {
        pf.typed_vars = collect_typed_vars(pf.lang, masked, li);
    }
    // Final deterministic definition order BEFORE call sites are mapped to definition indices.
    pf.defs.sort_by(|a, b| {
        (a.start_line, a.header_line, a.header_col, &a.name, a.kind as u8)
            .cmp(&(b.start_line, b.header_line, b.header_col, &b.name, b.kind as u8))
    });
    // Assign each call to the innermost enclosing definition (excluding type containers when a
    // callable/test block encloses it more tightly).
    for call in pf.calls.iter_mut() {
        let mut best: Option<(usize, u32)> = None; // (idx, span length)
        for (idx, d) in pf.defs.iter().enumerate() {
            if !d.kind.is_callable() {
                continue;
            }
            if d.start_line <= call.line && call.line <= d.end_line && d.header_line <= call.line {
                if call.line == d.header_line {
                    let h = (d.header_line as usize).saturating_sub(1).min(li.len().saturating_sub(1));
                    let header = &masked[li.start(h)..li.content_end(h)];
                    if !call_on_header_in_body(header, call.col as usize) {
                        continue;
                    }
                }
                let len = d.end_line.saturating_sub(d.start_line);
                match best {
                    None => best = Some((idx, len)),
                    Some((bidx, blen)) => {
                        let prefer = if len < blen { true } else if len == blen { idx > bidx } else { false };
                        if prefer {
                            best = Some((idx, len));
                        }
                    }
                }
            }
        }
        call.caller_def = best.map(|(i, _)| i);
    }
    // Stable deterministic call order and dedupe identical call sites. The column is part of
    // the key so a default-argument call and a later body call to the same function on one line
    // stay distinct for caller attribution.
    let mut seen: BTreeSet<(u32, u32, String, Option<String>)> = BTreeSet::new();
    let mut out = Vec::with_capacity(pf.calls.len());
    for c in pf.calls.drain(..) {
        let key = (c.line, c.col, c.callee.clone(), c.receiver.clone());
        if seen.insert(key) {
            out.push(c);
        }
    }
    out.sort_by(|a, b| {
        (a.line, a.col, &a.callee, &a.receiver)
            .cmp(&(b.line, b.col, &b.callee, &b.receiver))
    });
    pf.calls = out;
}

/// Find the body `{` after a closed parameter list. Stops at `;` (bodyless declaration).
pub(crate) fn find_body_brace(ctx: &Ctx, from_abs: usize, max_bytes: usize) -> Option<usize> {
    let b = ctx.masked.as_bytes();
    let end = (from_abs + max_bytes).min(b.len());
    let mut i = from_abs.min(b.len());
    while i < end {
        match b[i] {
            b'{' => return Some(i),
            b';' => return None,
            b'(' | b'[' => {
                if let Some(c) = ctx.close(i) {
                    i = c + 1;
                    continue;
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    None
}

/// Like `find_body_brace` but skips `interface{...}` / `struct{...}` type literals (Go).
pub(crate) fn find_body_brace_go(ctx: &Ctx, from_abs: usize, max_bytes: usize) -> Option<usize> {
    let b = ctx.masked.as_bytes();
    let end = (from_abs + max_bytes).min(b.len());
    let mut i = from_abs.min(b.len());
    while i < end {
        if is_ident_start(b[i]) {
            let j = ident_end(b, i);
            let w = &ctx.masked[i..j];
            if w == "interface" || w == "struct" {
                let k = skip_ws(b, j);
                if k < end && b[k] == b'{' {
                    if let Some(c) = ctx.close(k) {
                        i = c + 1;
                        continue;
                    }
                }
            }
            i = j;
            continue;
        }
        match b[i] {
            b'{' => return Some(i),
            b';' => return None,
            b'(' | b'[' => {
                if let Some(c) = ctx.close(i) {
                    i = c + 1;
                    continue;
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    None
}
