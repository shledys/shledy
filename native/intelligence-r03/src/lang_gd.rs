use crate::lexer::Lang;
use crate::model::*;
use crate::parse::*;

const KEYWORDS: &[&str] = &[
    "if", "elif", "else", "for", "while", "match", "when", "return", "class", "class_name",
    "extends", "signal", "var", "const", "enum", "static", "await", "yield", "break", "continue",
    "pass", "and", "or", "not", "in", "is", "as", "self", "super", "func", "true", "false", "null",
    "void", "preload", "load", "assert", "range", "set", "get",
];

struct ClassScope {
    indent: usize,
    name: String,
}

/// Offset in `ms` after any leading `@annotation(...)` prefixes (and whitespace).
fn strip_annotations(ctx: &Ctx, line_idx: usize, ms: &str) -> usize {
    let b = ms.as_bytes();
    let mut p = 0usize;
    loop {
        let ws = skip_hspace(b, p);
        if ws < b.len() && b[ws] == b'@' {
            let mut q = ws + 1;
            let name = ident_at(ms, q);
            if name.is_empty() {
                return ws;
            }
            q += name.len();
            let r = skip_hspace(b, q);
            if r < b.len() && b[r] == b'(' {
                if let Some(close) = ctx.close(ctx.abs(line_idx, r)) {
                    if close >= ctx.li.start(line_idx) && close < ctx.li.content_end(line_idx) {
                        p = close - ctx.li.start(line_idx) + 1;
                        continue;
                    }
                }
            }
            p = q;
            continue;
        }
        return ws;
    }
}

fn first_string_after(code_line: &str, from: usize) -> Option<String> {
    let b = code_line.as_bytes();
    let mut i = from;
    while i < b.len() && b[i] != b'"' && b[i] != b'\'' {
        i += 1;
    }
    if i >= b.len() {
        return None;
    }
    let q = b[i];
    let mut out: Vec<u8> = Vec::new();
    i += 1;
    while i < b.len() {
        let c = b[i];
        if c == b'\\' && i + 1 < b.len() {
            out.push(b[i + 1]);
            i += 2;
            continue;
        }
        if c == q {
            return Some(String::from_utf8_lossy(&out).into_owned());
        }
        out.push(c);
        i += 1;
    }
    None
}

pub(crate) fn parse(_path: &str, ctx: &Ctx) -> ParsedFile {
    let mut pf = ParsedFile::new(Lang::GdScript);
    let n = ctx.li.len();
    let mut classes: Vec<ClassScope> = Vec::new();
    let mut func_indents: Vec<usize> = Vec::new();
    let mut i = 0usize;
    while i < n {
        let ms = ctx.line(i);
        if ms.trim().is_empty() {
            i += 1;
            continue;
        }
        let indent = indent_cols(ms);
        while let Some(top) = classes.last() {
            if indent <= top.indent {
                classes.pop();
            } else {
                break;
            }
        }
        while let Some(&fi) = func_indents.last() {
            if indent <= fi {
                func_indents.pop();
            } else {
                break;
            }
        }
        let p = strip_annotations(ctx, i, ms);
        let rest = &ms[p..];
        let trimmed = rest.trim_start();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }
        let off = p + (rest.len() - trimmed.len());
        let first = ident_at(trimmed, 0);

        // extends
        if first == "extends" {
            let after = trimmed[7..].trim();
            let base = if after.starts_with('"') || after.starts_with('\'') {
                // String contents are blanked in the masked line; read the literal from the code view.
                let code_line = ctx.code_line(i);
                let qpos = code_line[off + 7..]
                    .find(|c| c == '"' || c == '\'')
                    .map(|x| off + 7 + x);
                qpos.and_then(|q| first_string_after(code_line, q)).unwrap_or_default()
            } else {
                ident_at(after, 0).to_string()
            };
            if !base.is_empty() {
                pf.bases.push(base.clone());
                let local = if base.contains('/') {
                    base.rsplit('/').next().unwrap_or("").trim_end_matches(".gd").to_string()
                } else {
                    base.clone()
                };
                pf.imports.push(ImportStmt {
                    module: base,
                    start_line: (i + 1) as u32,
                    end_line: (i + 1) as u32,
                    bindings: vec![ImportBinding { local, original: String::new(), kind: ImportKind::Namespace }],
                });
            }
            i += 1;
            continue;
        }
        // class_name Name
        if first == "class_name" {
            let name = ident_at(trimmed, 10).trim_start();
            let name_pos = trimmed[10..].find(|c: char| c.is_alphanumeric() || c == '_').map(|x| x + 10);
            let name = if let Some(np) = name_pos { ident_at(trimmed, np) } else { name };
            if !name.is_empty() {
                pf.module_name = Some(name.to_string());
                let mut d = Def::new(name, None, DefKind::Class, (i + 1) as u32, (i + 1) as u32, (i + 1) as u32, (off + name_pos.unwrap_or(0)) as u32);
                d.exported = true;
                if pf.defs.len() < MAX_DEFS_PER_FILE { pf.defs.push(d); } else { pf.truncated = true; }
            }
            i += 1;
            continue;
        }
        // inner class Name:
        if first == "class" {
            let rest2 = &trimmed[5..];
            let lead = rest2.len() - rest2.trim_start().len();
            let name = ident_at(rest2.trim_start(), 0);
            if !name.is_empty() {
                let qual = classes.last().map(|c| c.name.clone());
                let end = indent_block_end(ctx.masked, ctx.li, i, indent, n - i - 1);
                let mut d = Def::new(name, qual, DefKind::Class, (i + 1) as u32, end, (i + 1) as u32, (off + 5 + lead) as u32);
                d.exported = true;
                if pf.defs.len() < MAX_DEFS_PER_FILE { pf.defs.push(d); } else { pf.truncated = true; }
                classes.push(ClassScope { indent, name: name.to_string() });
                i += 1;
                continue;
            }
        }
        // enum Name { ... } or enum { ... }
        if first == "enum" {
            let after = &trimmed[4..];
            let lead = after.len() - after.trim_start().len();
            let name = ident_at(after.trim_start(), 0);
            let name = if name.is_empty() { "enum" } else { name };
            let abs_start = ctx.abs(i, off);
            let end = if let Some(open) = ctx.masked[abs_start..li_end(ctx, i)].find('{').map(|x| abs_start + x) {
                ctx.line_at(ctx.close(open).unwrap_or(open))
            } else {
                (i + 1) as u32
            };
            let d = Def::new(name, classes.last().map(|c| c.name.clone()), DefKind::Enum, (i + 1) as u32, end, (i + 1) as u32, (off + 4 + lead) as u32);
            if pf.defs.len() < MAX_DEFS_PER_FILE { pf.defs.push(d); } else { pf.truncated = true; }
            i += 1;
            continue;
        }
        // static func / func
        let func_kw = trimmed.strip_prefix("static").map(|r| r.trim_start()).unwrap_or(trimmed);
        if func_kw.starts_with("func") && func_kw[4..].starts_with(|c: char| c.is_whitespace()) {
            let after = &func_kw[4..];
            let lead = after.len() - after.trim_start().len();
            let name = ident_at(after.trim_start(), 0);
            if !name.is_empty() {
                let base_off = off + (trimmed.len() - func_kw.len());
                let qual = classes.last().map(|c| c.name.clone());
                let kind = if qual.is_some() { DefKind::Method } else { DefKind::Function };
                let end = indent_block_end(ctx.masked, ctx.li, i, indent, n - i - 1);
                let mut d = Def::new(name, qual, kind, (i + 1) as u32, end, (i + 1) as u32, (base_off + 4 + lead) as u32);
                d.is_test = name.starts_with("test_") || name == "test";
                d.exported = !name.starts_with('_');
                if pf.defs.len() < MAX_DEFS_PER_FILE { pf.defs.push(d); } else { pf.truncated = true; }
                func_indents.push(indent);
                i += 1;
                continue;
            }
        }
        // signal name
        if first == "signal" {
            let after = &trimmed[6..];
            let lead = after.len() - after.trim_start().len();
            let name = ident_at(after.trim_start(), 0);
            if !name.is_empty() {
                let d = Def::new(name, classes.last().map(|c| c.name.clone()), DefKind::Signal, (i + 1) as u32, (i + 1) as u32, (i + 1) as u32, (off + 6 + lead) as u32);
                if pf.defs.len() < MAX_DEFS_PER_FILE { pf.defs.push(d); } else { pf.truncated = true; }
            }
            i += 1;
            continue;
        }
        // var / const (only outside function bodies)
        if (first == "var" || first == "const") && func_indents.is_empty() {
            let kwlen = first.len();
            let after = &trimmed[kwlen..];
            let lead = after.len() - after.trim_start().len();
            let name = ident_at(after.trim_start(), 0);
            if !name.is_empty() {
                let kind = if first == "const" { DefKind::Constant } else { DefKind::Variable };
                let abs_start = ctx.abs(i, off);
                let end = statement_end_line(ctx, abs_start, 40);
                let mut d = Def::new(name, classes.last().map(|c| c.name.clone()), kind, (i + 1) as u32, end, (i + 1) as u32, (off + kwlen + lead) as u32);
                d.exported = !name.starts_with('_');
                if pf.defs.len() < MAX_DEFS_PER_FILE { pf.defs.push(d); } else { pf.truncated = true; }
                // preload/load import binding
                let code_line = ctx.code_line(i);
                if let Some(ppos) = find_ident(&code_line, "preload").or_else(|| find_ident(&code_line, "load")) {
                    if let Some(s) = first_string_after(&code_line, ppos) {
                        if !s.is_empty() {
                            pf.imports.push(ImportStmt {
                                module: s,
                                start_line: (i + 1) as u32,
                                end_line: (i + 1) as u32,
                                bindings: vec![ImportBinding { local: name.to_string(), original: String::new(), kind: ImportKind::Namespace }],
                            });
                        }
                    }
                }
            }
            i += 1;
            continue;
        }
        i += 1;
    }
    extract_calls(ctx, &mut pf);
    pf
}

fn li_end(ctx: &Ctx, i: usize) -> usize {
    ctx.li.content_end(i)
}

fn find_ident(s: &str, word: &str) -> Option<usize> {
    let b = s.as_bytes();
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

fn receiver_chain(masked: &str, ident_start: usize) -> Option<String> {
    let b = masked.as_bytes();
    let mut i = ident_start;
    let mut segs: Vec<&str> = Vec::new();
    loop {
        if i == 0 { break; }
        let mut k = i;
        while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') { k -= 1; }
        if k == 0 || b[k - 1] != b'.' { break; }
        let mut e = k - 1;
        while e > 0 && (b[e - 1] == b' ' || b[e - 1] == b'\t') { e -= 1; }
        if e == 0 || !is_ident_cont(b[e - 1]) { return None; }
        let mut s = e;
        while s > 0 && is_ident_cont(b[s - 1]) { s -= 1; }
        if !is_ident_start(b[s]) { return None; }
        segs.push(&masked[s..e]);
        i = s;
    }
    if segs.is_empty() { return None; }
    segs.reverse();
    Some(segs.join("."))
}

fn extract_calls(ctx: &Ctx, pf: &mut ParsedFile) {
    let b = ctx.masked.as_bytes();
    let n = b.len();
    let mut i = 0usize;
    while i < n {
        if is_ident_start(b[i]) && (i == 0 || !is_ident_cont(b[i - 1])) {
            let j = ident_end(b, i);
            let name = &ctx.masked[i..j];
            if !KEYWORDS.contains(&name) {
                let mut pb = i;
                while pb > 0 && (b[pb - 1] == b' ' || b[pb - 1] == b'\t') { pb -= 1; }
                let after_at = pb > 0 && b[pb - 1] == b'@';
                let mut k = j;
                while k < n && (b[k] == b' ' || b[k] == b'\t') { k += 1; }
                if !after_at && k < n && b[k] == b'(' {
                    let pw = prev_word(&ctx.masked[..i + name.len()], i);
                    if pw != "func" && pw != "class" && pw != "signal" && pw != "enum" && pw != "var" && pw != "const" {
                        if pf.calls.len() >= MAX_CALLS_PER_FILE {
                            pf.truncated = true;
                            break;
                        }
                        let line = ctx.line_at(i);
                        let line_start = ctx.li.start(line as usize - 1);
                        pf.calls.push(CallSite {
                            callee: name.to_string(),
                            receiver: receiver_chain(ctx.masked, i),
                            line,
                            col: (i - line_start) as u32,
                            is_new: false,
                            caller_def: None,
                        });
                    }
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }
}