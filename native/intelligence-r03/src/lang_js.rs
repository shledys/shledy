use crate::lexer::Lang;
use crate::model::*;
use crate::parse::*;

const KEYWORDS: &[&str] = &[
    "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do",
    "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "import",
    "in", "instanceof", "let", "new", "null", "return", "super", "switch", "this", "throw", "true",
    "try", "typeof", "var", "void", "while", "with", "yield", "async", "await", "of", "static",
    "as", "from", "implements", "interface", "package", "private", "protected", "public",
    "readonly", "declare", "abstract", "type", "namespace", "module", "keyof", "infer", "is",
    "satisfies", "requires",
];

const RESERVED_NAMES: &[&str] = &[
    "if", "for", "while", "switch", "catch", "return", "function", "class", "const", "let", "var",
    "import", "export", "new", "super", "this", "else", "do", "try", "finally", "throw", "case",
    "default", "break", "continue", "delete", "typeof", "void", "await", "yield", "with", "debugger",
];

#[derive(Clone)]
struct ClassScope {
    close_abs: usize,
    name: String,
    body_depth: i32,
}

fn depth_per_line(masked: &str, li: &LineIndex) -> Vec<i32> {
    let mut depth = 0i32;
    let mut out = Vec::with_capacity(li.len());
    for idx in 0..li.len() {
        out.push(depth);
        let line = &masked[li.start(idx)..li.content_end(idx)];
        for b in line.bytes() {
            match b {
                b'{' => depth += 1,
                b'}' => depth -= 1,
                _ => {}
            }
        }
        if depth < 0 {
            depth = 0;
        }
    }
    out
}

fn is_word(s: &str, pos: usize, word: &str) -> bool {
    let b = s.as_bytes();
    let w = word.as_bytes();
    if pos + w.len() > b.len() || &b[pos..pos + w.len()] != w {
        return false;
    }
    if pos > 0 && is_ident_cont(b[pos - 1]) {
        return false;
    }
    if pos + w.len() < b.len() && is_ident_cont(b[pos + w.len()]) {
        return false;
    }
    true
}

fn skip_angles_same_line(ms: &str, p: usize) -> Option<usize> {
    let b = ms.as_bytes();
    if p >= b.len() || b[p] != b'<' {
        return Some(p);
    }
    let mut depth = 0i32;
    let mut brace = 0i32;
    let mut paren = 0i32;
    let mut bracket = 0i32;
    let mut i = p;
    while i < b.len() {
        match b[i] {
            b'\n' => return None,
            b'<' => depth += 1,
            b'>' if i > 0 && matches!(b[i - 1], b'=' | b'-') => {}
            b'>' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i + 1);
                }
            }
            b'{' => brace += 1,
            b'}' => {
                if brace == 0 {
                    return None;
                }
                brace -= 1;
            }
            b'(' => paren += 1,
            b')' => {
                if paren == 0 {
                    return None;
                }
                paren -= 1;
            }
            b'[' => bracket += 1,
            b']' => {
                if bracket == 0 {
                    return None;
                }
                bracket -= 1;
            }
            b';' if brace == 0 && paren == 0 && bracket == 0 => return None,
            _ => {}
        }
        i += 1;
    }
    None
}

/// Find the body opening brace after a JS/TS parameter list, skipping an optional return type
/// annotation (including object type literals such as object return types).
fn find_js_body_brace(ctx: &Ctx, from_abs: usize, max_bytes: usize) -> Option<usize> {
    let b = ctx.masked.as_bytes();
    let n = b.len();
    let mut p = skip_ws(b, from_abs.min(n));
    let end = (from_abs + max_bytes).min(n);
    if p >= end {
        return None;
    }
    if b[p] != b':' {
        return find_body_brace(ctx, p, max_bytes);
    }
    p += 1;
    let mut expecting_type = true;
    while p < end {
        while p < end && b[p].is_ascii_whitespace() {
            p += 1;
        }
        if p >= end {
            return None;
        }
        let c = b[p];
        match c {
            b';' => return None,
            b'{' => {
                if expecting_type {
                    let close = ctx.close(p)?;
                    p = close + 1;
                    expecting_type = false;
                } else {
                    return Some(p);
                }
            }
            b'(' | b'[' => {
                let close = ctx.close(p)?;
                p = close + 1;
                expecting_type = false;
            }
            b'<' => {
                let mut depth = 0i32;
                let mut k = p;
                while k < end {
                    match b[k] {
                        b'<' => depth += 1,
                        b'>' if k > 0 && matches!(b[k - 1], b'=' | b'-') => {}
                        b'>' => {
                            depth -= 1;
                            if depth == 0 {
                                k += 1;
                                break;
                            }
                        }
                        _ => {}
                    }
                    k += 1;
                }
                if depth != 0 {
                    return None;
                }
                p = k;
                expecting_type = false;
            }
            b'=' if p + 1 < end && b[p + 1] == b'>' => {
                p += 2;
                expecting_type = true;
            }
            b'|' | b'&' | b'?' | b':' | b',' => {
                p += 1;
                expecting_type = true;
            }
            b'.' => {
                p += 1;
                expecting_type = true;
            }
            _ if is_ident_start(c) || c == b'$' => {
                let w_end = ident_end(b, p);
                let w = &ctx.masked[p..w_end];
                p = w_end;
                expecting_type = matches!(w, "keyof" | "typeof" | "readonly" | "infer" | "unique" | "new" | "abstract" | "asserts");
            }
            _ => {
                p += 1;
            }
        }
    }
    None
}

struct Prefix {
    col: usize,
    word: String,
    exported: bool,
    default: bool,
}

fn scan_decl_prefix(ms: &str, allowed: &[&str], stops: &[&str]) -> Option<Prefix> {
    let b = ms.as_bytes();
    let mut p = skip_hspace(b, 0);
    let mut exported = false;
    let mut default = false;
    loop {
        p = skip_hspace(b, p);
        let w = ident_at(ms, p);
        if w.is_empty() {
            return None;
        }
        if stops.contains(&w) {
            return Some(Prefix { col: p, word: w.to_string(), exported, default });
        }
        if allowed.contains(&w) {
            if w == "export" {
                exported = true;
            }
            if w == "default" {
                default = true;
            }
            p += w.len();
            continue;
        }
        return None;
    }
}

fn extract_js_string(code_line: &str, quote_col: usize) -> Option<String> {
    let b = code_line.as_bytes();
    if quote_col >= b.len() {
        return None;
    }
    let q = b[quote_col];
    if q != b'"' && q != b'\'' && q != b'`' {
        return None;
    }
    let mut out: Vec<u8> = Vec::new();
    let mut i = quote_col + 1;
    while i < b.len() {
        let c = b[i];
        if c == b'\\' && i + 1 < b.len() {
            let e = b[i + 1];
            match e {
                b'n' => out.push(b'\n'),
                b't' => out.push(b'\t'),
                b'r' => out.push(b'\r'),
                b'\\' => out.push(b'\\'),
                b'\'' => out.push(b'\''),
                b'"' => out.push(b'"'),
                b'`' => out.push(b'`'),
                other => out.push(other),
            }
            i += 2;
            continue;
        }
        if c == q {
            return Some(String::from_utf8_lossy(&out).into_owned());
        }
        out.push(c);
        i += 1;
    }
    Some(String::from_utf8_lossy(&out).into_owned())
}

/// Extract the first quoted string from `code` within byte range [from, to).
fn first_string_in_range(code: &str, from_abs: usize, to_abs: usize) -> Option<String> {
    let b = code.as_bytes();
    let end = to_abs.min(b.len());
    let mut i = from_abs.min(end);
    while i < end {
        if b[i] == b'"' || b[i] == b'\'' || b[i] == b'`' {
            // find end quote on same line
            let line_end = b[i..end].iter().position(|&c| c == b'\n').map(|x| i + x).unwrap_or(end);
            let seg = &code[i..line_end];
            let s = extract_js_string(seg, 0)?;
            return Some(s);
        }
        i += 1;
    }
    None
}

fn add_def(pf: &mut ParsedFile, d: Def) {
    if pf.defs.len() < MAX_DEFS_PER_FILE {
        pf.defs.push(d);
    } else {
        pf.truncated = true;
    }
}

fn add_import(pf: &mut ParsedFile, stmt: ImportStmt) {
    if pf.imports.len() < MAX_IMPORTS_PER_FILE {
        pf.imports.push(stmt);
    } else {
        pf.truncated = true;
    }
}

/// Classify a right-hand side as function/arrow, class expression, or plain value.
enum RhsKind {
    Function { end_line: u32 },
    Class { end_line: u32, close_abs: usize },
    Value,
}

fn classify_rhs(ctx: &Ctx, rhs_abs: usize) -> RhsKind {
    let b = ctx.masked.as_bytes();
    let n = b.len();
    let mut p = skip_ws(b, rhs_abs.min(n));
    if p >= n {
        return RhsKind::Value;
    }
    let w = ident_at(ctx.masked, p);
    if w == "async" {
        p = skip_ws(b, p + 5);
    }
    if p < n && is_word(ctx.masked, p, "function") {
        p = skip_ws(b, p + 8);
        if p < n && b[p] == b'*' {
            p = skip_ws(b, p + 1);
        }
        let nm = ident_at(ctx.masked, p);
        if !nm.is_empty() {
            p = skip_ws(b, p + nm.len());
        }
        if p < n && b[p] == b'(' {
            if let Some(close) = ctx.close(p) {
                if let Some(open) = find_js_body_brace(ctx, close + 1, 4000) {
                    if let Some(cl) = ctx.close(open) {
                        return RhsKind::Function { end_line: ctx.line_at(cl) };
                    }
                }
            }
        }
        return RhsKind::Value;
    }
    if p < n && is_word(ctx.masked, p, "class") {
        p = skip_ws(b, p + 5);
        let nm = ident_at(ctx.masked, p);
        if !nm.is_empty() && nm != "extends" && nm != "implements" {
            p = skip_ws(b, p + nm.len());
        }
        let mut q = p;
        let limit = (p + 2000).min(n);
        while q < limit && b[q] != b'{' && b[q] != b';' {
            q += 1;
        }
        if q < limit && b[q] == b'{' {
            if let Some(cl) = ctx.close(q) {
                return RhsKind::Class { end_line: ctx.line_at(cl), close_abs: cl };
            }
        }
        return RhsKind::Value;
    }
    // arrow function: first top-level `=>`
    let limit = (p + 6000).min(n);
    let mut q = p;
    let mut depth = 0i32;
    let mut newlines = 0usize;
    while q < limit {
        let c = b[q];
        if c == b'\n' {
            newlines += 1;
            if newlines > 30 {
                break;
            }
        }
        match c {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => {
                if depth == 0 {
                    break;
                }
                depth -= 1;
            }
            b';' if depth == 0 => break,
            b'=' if depth == 0 && q + 1 < limit && b[q + 1] == b'>' => {
                let r = skip_ws(b, q + 2);
                if r < n && b[r] == b'{' {
                    if let Some(cl) = ctx.close(r) {
                        return RhsKind::Function { end_line: ctx.line_at(cl) };
                    }
                    return RhsKind::Value;
                }
                if r >= n {
                    return RhsKind::Value;
                }
                let end_line = statement_end_line(ctx, r, 50);
                return RhsKind::Function { end_line };
            }
            _ => {}
        }
        q += 1;
    }
    RhsKind::Value
}

fn skip_ws_bytes(b: &[u8], i: usize) -> usize {
    skip_ws(b, i)
}
const _: fn(&[u8], usize) -> usize = skip_ws_bytes;

fn parse_function_decl(ctx: &Ctx, i: usize, ms: &str) -> Option<Def> {
    let pre = scan_decl_prefix(ms, &["export", "default", "declare", "abstract", "async"], &["function"])?;
    let b = ms.as_bytes();
    let fcol = pre.col;
    let mut p = skip_hspace(b, fcol + 8);
    if p < b.len() && b[p] == b'*' {
        p = skip_hspace(b, p + 1);
    }
    let name;
    let name_col;
    if p < b.len() && is_ident_start(b[p]) {
        name = ident_at(ms, p);
        name_col = p;
        p = skip_hspace(b, p + name.len());
    } else if pre.default {
        name = "default";
        name_col = fcol;
    } else {
        return None;
    }
    if p < b.len() && b[p] == b'<' {
        p = skip_hspace(b, skip_angles_same_line(ms, p)?);
    }
    if p >= b.len() || b[p] != b'(' {
        return None;
    }
    let open_abs = ctx.abs(i, p);
    let close = ctx.close(open_abs)?;
    let body_open = find_js_body_brace(ctx, close + 1, 3000)?;
    let body_close = ctx.close(body_open)?;
    let end_line = ctx.line_at(body_close);
    let mut d = Def::new(name, None, DefKind::Function, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
    d.exported = pre.exported;
    d.is_default_export = pre.default;
    Some(d)
}

struct ClassDecl {
    def: Def,
    close_abs: usize,
    name: String,
}

fn parse_class_decl(ctx: &Ctx, i: usize, ms: &str) -> Option<ClassDecl> {
    let pre = scan_decl_prefix(ms, &["export", "default", "declare", "abstract"], &["class"])?;
    let b = ms.as_bytes();
    let ccol = pre.col;
    let mut p = skip_hspace(b, ccol + 5);
    let mut name = "";
    let mut name_col = ccol;
    if p < b.len() && is_ident_start(b[p]) {
        let w = ident_at(ms, p);
        if w != "extends" && w != "implements" {
            name = w;
            name_col = p;
            p = skip_hspace(b, p + w.len());
        }
    }
    if name.is_empty() {
        if pre.default {
            name = "default";
        } else {
            return None;
        }
    }
    // find opening brace (extends/implements clause may include generics/object types)
    let mut q = p;
    let limit = (p + 4000).min(b.len());
    while q < limit && b[q] != b'{' {
        if b[q] == b';' {
            return None;
        }
        q += 1;
    }
    if q >= limit {
        return None;
    }
    let open_abs = ctx.abs(i, q);
    let close_abs = ctx.close(open_abs)?;
    let end_line = ctx.line_at(close_abs);
    let mut d = Def::new(name, None, DefKind::Class, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
    d.exported = pre.exported;
    d.is_default_export = pre.default;
    Some(ClassDecl { def: d, close_abs, name: name.to_string() })
}

fn parse_ts_type_decl(ctx: &Ctx, i: usize, ms: &str) -> Option<Def> {
    let pre = scan_decl_prefix(ms, &["export", "default", "declare"], &["interface", "enum", "namespace", "type"])?;
    let b = ms.as_bytes();
    let kw = pre.word.as_str();
    let kwlen = kw.len();
    let mut p = skip_hspace(b, pre.col + kwlen);
    let name = ident_at(ms, p);
    if name.is_empty() {
        return None;
    }
    let name_col = p;
    p = skip_hspace(b, p + name.len());
    let kind = match kw {
        "interface" => DefKind::Interface,
        "enum" => DefKind::Enum,
        "namespace" => DefKind::Module,
        _ => DefKind::Type,
    };
    let end_line = if kw == "type" {
        statement_end_line(ctx, ctx.abs(i, pre.col), 60)
    } else {
        // find `{` (for interface/namespace, may have extends)
        let mut q = p;
        while q < b.len() && b[q] != b'{' && b[q] != b';' {
            q += 1;
        }
        if q < b.len() && b[q] == b'{' {
            let open_abs = ctx.abs(i, q);
            ctx.line_at(ctx.close(open_abs).unwrap_or(open_abs))
        } else {
            (i + 1) as u32
        }
    };
    let mut d = Def::new(name, None, kind, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
    d.exported = pre.exported;
    d.is_default_export = pre.default;
    Some(d)
}

/// Parse `import ...` at line i; returns statement and last consumed line index.
/// Supports default, namespace, named, side-effect, import-equals-require, and TS `type` imports.
fn parse_import_stmt(ctx: &Ctx, i: usize) -> Option<(ImportStmt, usize)> {
    let ms = ctx.line(i);
    let trimmed = ms.trim_start();
    if !is_word(trimmed, 0, "import") {
        return None;
    }
    let after = trimmed[6..].trim_start();
    if after.starts_with('(') || after.starts_with('.') || after.starts_with(':') {
        return None;
    }
    let n = ctx.li.len();
    // Find line j containing `from '<mod>'`, `require('<mod>')`, or `import '<mod>'`.
    let mut module: Option<String> = None;
    let mut module_line = i;
    let mut side_effect = false;
    let mut import_equals = false;
    let mut j = i;
    let max_j = (i + 24).min(n - 1);
    while j <= max_j {
        let mline = ctx.line(j);
        let cline = ctx.code_line(j);
        let mb = mline.as_bytes();
        // side-effect: import 'mod' (only on first line, directly after import)
        if j == i {
            let p0 = skip_hspace(mb, ms.find("import").unwrap_or(0) + 6);
            if p0 < mb.len() && (mb[p0] == b'"' || mb[p0] == b'\'') {
                module = extract_js_string(cline, p0);
                module_line = j;
                side_effect = true;
                break;
            }
        }
        // locate `from` or `require` on this line followed by a quote
        let mut scan = 0usize;
        while scan < mb.len() {
            if is_word(mline, scan, "from") {
                let q = skip_hspace(mb, scan + 4);
                if q < mb.len() && (mb[q] == b'"' || mb[q] == b'\'') {
                    module = extract_js_string(cline, q);
                    module_line = j;
                    break;
                }
            }
            if is_word(mline, scan, "require") {
                let q = skip_hspace(mb, scan + 7);
                if q < mb.len() && mb[q] == b'(' {
                    let r = skip_hspace(mb, q + 1);
                    if r < mb.len() && (mb[r] == b'"' || mb[r] == b'\'') {
                        module = extract_js_string(cline, r);
                        module_line = j;
                        import_equals = mline.contains('=');
                        break;
                    }
                }
            }
            scan += 1;
        }
        if module.is_some() {
            break;
        }
        j += 1;
    }
    let module = module?;
    // Build masked header from import line(s) up to module line, up to before the module quote/from.
    let mut head = String::new();
    for k in i..=module_line {
        let l = ctx.line(k);
        let piece = if k == module_line {
            // cut before `from` / `require` / opening quote (side effect)
            let mut cut = l.len();
            for kw in ["from", "require"] {
                let mut s = 0usize;
                while s < l.len() {
                    if is_word(l, s, kw) {
                        let q = skip_hspace(l.as_bytes(), s + kw.len());
                        let q2 = if kw == "require" && q < l.len() && l.as_bytes()[q] == b'(' { skip_hspace(l.as_bytes(), q + 1) } else { q };
                        if q2 < l.len() && (l.as_bytes()[q2] == b'"' || l.as_bytes()[q2] == b'\'') {
                            if kw == "require" && s > 0 && l.as_bytes()[s - 1] != b'=' && !l[..s].trim_end().ends_with('=') {
                                // `import x = require(...)` still cut at require
                            }
                            cut = cut.min(s);
                        }
                    }
                    s += 1;
                }
            }
            if k == i {
                let p0 = l.find("import").map(|x| x + 6).unwrap_or(0);
                let q = skip_hspace(l.as_bytes(), p0);
                if q < l.len() && (l.as_bytes()[q] == b'"' || l.as_bytes()[q] == b'\'') {
                    cut = cut.min(q);
                }
            }
            &l[..cut]
        } else {
            l
        };
        if !head.is_empty() {
            head.push(' ');
        }
        head.push_str(piece);
    }
    let head = head.trim_start();
    let head = head.strip_prefix("import").unwrap_or(head).trim();
    let mut bindings: Vec<ImportBinding> = Vec::new();
    if !side_effect {
        let clause = if import_equals {
            // `x = require(...)`
            head.split('=').next().unwrap_or("").trim()
        } else {
            // cut at `from`
            let mut cut = head.len();
            let mut s = 0usize;
            while s < head.len() {
                if is_word(head, s, "from") {
                    cut = s;
                    break;
                }
                s += 1;
            }
            head[..cut].trim()
        };
        let clause = clause.strip_prefix("type ").unwrap_or(clause).trim();
        if side_effect {
            // nothing
        } else if import_equals {
            let local = ident_at(clause, 0);
            if !local.is_empty() {
                bindings.push(ImportBinding { local: local.to_string(), original: "__module__".to_string(), kind: ImportKind::Namespace });
            }
        } else if clause.starts_with('*') {
            // * as ns
            let mut ns = "";
            if let Some(pos) = clause.find(" as ") {
                let rest = clause[pos + 4..].trim();
                ns = ident_at(rest, 0);
            }
            if !ns.is_empty() {
                bindings.push(ImportBinding { local: ns.to_string(), original: "*".to_string(), kind: ImportKind::Namespace });
            }
        } else {
            // split top level commas outside braces
            let mut parts: Vec<String> = Vec::new();
            let mut depth = 0i32;
            let mut cur = String::new();
            for ch in clause.chars() {
                match ch {
                    '{' => {
                        depth += 1;
                        cur.push(ch);
                    }
                    '}' => {
                        depth -= 1;
                        cur.push(ch);
                    }
                    ',' if depth == 0 => {
                        parts.push(std::mem::take(&mut cur));
                    }
                    _ => cur.push(ch),
                }
            }
            if !cur.trim().is_empty() {
                parts.push(cur);
            }
            for part in parts {
                let p = part.trim();
                if p.is_empty() {
                    continue;
                }
                if p.starts_with('{') {
                    let inner = p.trim_start_matches('{').trim_end_matches('}');
                    for item in inner.split(',') {
                        let it = item.trim();
                        let it = it.strip_prefix("type ").unwrap_or(it).trim();
                        if it.is_empty() {
                            continue;
                        }
                        let mut toks = it.split_whitespace();
                        let orig = toks.next().unwrap_or("");
                        if orig.is_empty() || ident_at(orig, 0) != orig {
                            continue;
                        }
                        let local = match (toks.next(), toks.next()) {
                            (Some("as"), Some(a)) if ident_at(a, 0) == a => a,
                            _ => orig,
                        };
                        bindings.push(ImportBinding { local: local.to_string(), original: orig.to_string(), kind: ImportKind::Named });
                    }
                } else if p.starts_with('*') {
                    // namespace import in a combined clause such as import React, * as NS from ...
                    let mut ns = "";
                    if let Some(pos) = p.find(" as ") {
                        let rest = p[pos + 4..].trim();
                        ns = ident_at(rest, 0);
                    }
                    if !ns.is_empty() {
                        bindings.push(ImportBinding { local: ns.to_string(), original: "*".to_string(), kind: ImportKind::Namespace });
                    }
                } else {
                    // default import name
                    let w = ident_at(p, 0);
                    if !w.is_empty() && w != "type" {
                        bindings.push(ImportBinding { local: w.to_string(), original: "default".to_string(), kind: ImportKind::Default });
                    }
                }
            }
        }
    }
    Some((
        ImportStmt {
            module,
            start_line: (i + 1) as u32,
            end_line: (module_line + 1) as u32,
            bindings,
        },
        module_line,
    ))
}

/// Parse `export ... from '...'` re-exports. Returns statement + end line.
fn parse_reexport(ctx: &Ctx, i: usize) -> Option<(ImportStmt, usize)> {
    let ms = ctx.line(i);
    let trimmed = ms.trim_start();
    if !is_word(trimmed, 0, "export") {
        return None;
    }
    let after = trimmed[6..].trim_start();
    let after = after.strip_prefix("type ").unwrap_or(after).trim_start();
    if !(after.starts_with('{') || after.starts_with('*')) {
        return None;
    }
    // must contain `from` with string within following lines
    let n = ctx.li.len();
    let mut module: Option<String> = None;
    let mut module_line = i;
    let max_j = (i + 24).min(n - 1);
    let mut j = i;
    while j <= max_j {
        let mline = ctx.line(j);
        let cline = ctx.code_line(j);
        let mb = mline.as_bytes();
        let mut s = 0usize;
        while s < mb.len() {
            if is_word(mline, s, "from") {
                let q = skip_hspace(mb, s + 4);
                if q < mb.len() && (mb[q] == b'"' || mb[q] == b'\'') {
                    module = extract_js_string(cline, q);
                    module_line = j;
                    break;
                }
            }
            s += 1;
        }
        if module.is_some() {
            break;
        }
        j += 1;
    }
    let module = module?;
    // Build clause
    let mut head = String::new();
    for k in i..=module_line {
        let l = ctx.line(k);
        let piece = if k == module_line {
            let mut cut = l.len();
            let mut s = 0usize;
            while s < l.len() {
                if is_word(l, s, "from") {
                    let q = skip_hspace(l.as_bytes(), s + 4);
                    if q < l.len() && (l.as_bytes()[q] == b'"' || l.as_bytes()[q] == b'\'') {
                        cut = cut.min(s);
                    }
                }
                s += 1;
            }
            &l[..cut]
        } else {
            l
        };
        if !head.is_empty() {
            head.push(' ');
        }
        head.push_str(piece);
    }
    let head = head.trim_start().strip_prefix("export").unwrap_or("").trim();
    let head = head.strip_prefix("type ").unwrap_or(head).trim();
    let mut bindings = Vec::new();
    if let Some(rest) = head.strip_prefix('*') {
        let rest = rest.trim();
        if let Some(ns) = rest.strip_prefix("as ") {
            let nsname = ident_at(ns.trim(), 0);
            if !nsname.is_empty() {
                bindings.push(ImportBinding { local: nsname.to_string(), original: "*".to_string(), kind: ImportKind::Namespace });
            }
        } else {
            bindings.push(ImportBinding { local: "*".to_string(), original: "*".to_string(), kind: ImportKind::Glob });
        }
    } else if head.starts_with('{') {
        let inner = head.trim_start_matches('{').trim_end_matches('}');
        for item in inner.split(',') {
            let it = item.trim();
            let it = it.strip_prefix("type ").unwrap_or(it).trim();
            if it.is_empty() {
                continue;
            }
            let mut toks = it.split_whitespace();
            let orig = toks.next().unwrap_or("");
            if orig.is_empty() || ident_at(orig, 0) != orig {
                continue;
            }
            let local = match (toks.next(), toks.next()) {
                (Some("as"), Some(a)) if ident_at(a, 0) == a => a,
                _ => orig,
            };
            bindings.push(ImportBinding { local: local.to_string(), original: orig.to_string(), kind: ImportKind::Named });
        }
    }
    Some((
        ImportStmt { module, start_line: (i + 1) as u32, end_line: (module_line + 1) as u32, bindings },
        module_line,
    ))
}

fn try_parse_test_block(ctx: &Ctx, i: usize, ms: &str) -> Option<Def> {
    let trimmed = ms.trim_start();
    let off = ms.len() - trimmed.len();
    let b = trimmed.as_bytes();
    let w = ident_at(trimmed, 0);
    if !matches!(w, "test" | "it" | "describe") {
        return None;
    }
    let mut p = w.len();
    loop {
        p = skip_hspace(b, p);
        if p < b.len() && b[p] == b'.' {
            let q = skip_hspace(b, p + 1);
            let m = ident_at(trimmed, q);
            if m.is_empty() {
                return None;
            }
            p = skip_hspace(b, q + m.len());
        } else {
            break;
        }
    }
    if p >= b.len() || b[p] != b'(' {
        return None;
    }
    let mut open_abs = ctx.abs(i, off + p);
    let mut close = ctx.close(open_abs)?;
    // Curried test calls: test.each(table)('name', cb), describe.each(table)(...), etc.
    // Follow immediately following argument lists and use the last call's span/title.
    let mb = ctx.masked.as_bytes();
    loop {
        let next = skip_ws(mb, close + 1);
        if next < mb.len() && mb[next] == b'(' {
            if let Some(close2) = ctx.close(next) {
                open_abs = next;
                close = close2;
                continue;
            }
        }
        break;
    }
    let title = first_string_in_range(ctx.code, open_abs + 1, (open_abs + 400).min(close));
    let name = match title {
        Some(t) => format!("{} {}", w, t.chars().take(64).collect::<String>()),
        None => w.to_string(),
    };
    let start_line = (i + 1) as u32;
    let end_line = ctx.line_at(close);
    // header column is the keyword position
    let mut d = Def::new(name, None, DefKind::Function, start_line, end_line, start_line, off as u32);
    d.is_test = true;
    Some(d)
}

enum VarResult {
    None,
    Import(ImportStmt),
    Def(Def),
    DefWithClass(Def, usize, String),
}

/// Parse a `const/let/var` declaration at top level (after optional export/declare prefix).
fn parse_var_decl(ctx: &Ctx, i: usize, ms: &str) -> VarResult {
    let pre = match scan_decl_prefix(ms, &["export", "declare"], &["const", "let", "var"]) {
        Some(p) => p,
        None => return VarResult::None,
    };
    let b = ms.as_bytes();
    let kw = pre.word.as_str();
    let p = skip_hspace(b, pre.col + kw.len());
    if p >= b.len() {
        return VarResult::None;
    }
    // destructuring
    if b[p] == b'{' || b[p] == b'[' {
        if b[p] == b'{' {
            let close_abs = match ctx.close(ctx.abs(i, p)) {
                Some(c) => c,
                None => return VarResult::None,
            };
            let close_col = if close_abs >= ctx.li.start(i) && close_abs < ctx.li.content_end(i) {
                close_abs - ctx.li.start(i)
            } else {
                return VarResult::None;
            };
            let mut q = skip_hspace(b, close_col + 1);
            // optional type annotation before '='
            let mut eq = None;
            let mut depth = 0i32;
            while q < b.len() {
                match b[q] {
                    b'<' => depth += 1,
                    b'>' if q > 0 && b[q - 1] == b'=' => {}
                    b'>' => depth -= 1,
                    b'(' | b'[' | b'{' => depth += 1,
                    b')' | b']' | b'}' => depth -= 1,
                    b'=' if depth == 0 && (q + 1 >= b.len() || (b[q + 1] != b'>' && b[q + 1] != b'=')) => {
                        eq = Some(q);
                        break;
                    }
                    b';' => break,
                    _ => {}
                }
                q += 1;
            }
            let eq = match eq {
                Some(e) => e,
                None => return VarResult::None,
            };
            let rhs_abs = skip_ws(ctx.masked.as_bytes(), ctx.abs(i, eq + 1));
            if is_word(ctx.masked, rhs_abs, "require") {
                let rb = ctx.masked.as_bytes();
                let mut qq = skip_ws(rb, rhs_abs + 7);
                if qq < rb.len() && rb[qq] == b'(' {
                    qq = skip_ws(rb, qq + 1);
                    if qq < rb.len() && (rb[qq] == b'"' || rb[qq] == b'\'') {
                        let line_idx = (ctx.line_at(qq) - 1) as usize;
                        let col = qq - ctx.li.start(line_idx);
                        if let Some(module) = extract_js_string(ctx.code_line(line_idx), col) {
                            let inner = &ms[p + 1..close_col];
                            let mut bindings = Vec::new();
                            for item in inner.split(',') {
                                let it = item.trim();
                                if it.is_empty() || it.starts_with("...") {
                                    continue;
                                }
                                let mut toks = it.split(|c: char| c == ':' || c == '=').map(|x| x.trim());
                                let key = toks.next().unwrap_or("");
                                let local = toks.next().unwrap_or(key);
                                let local = ident_at(local, 0);
                                if !key.is_empty() && ident_at(key, 0) == key && !local.is_empty() {
                                    bindings.push(ImportBinding { local: local.to_string(), original: key.to_string(), kind: ImportKind::Named });
                                }
                            }
                            return VarResult::Import(ImportStmt {
                                module,
                                start_line: (i + 1) as u32,
                                end_line: (i + 1) as u32,
                                bindings,
                            });
                        }
                    }
                }
            }
        }
        return VarResult::None;
    }
    let name = ident_at(ms, p);
    if name.is_empty() || RESERVED_NAMES.contains(&name) {
        return VarResult::None;
    }
    let name_col = p;
    let mut q = skip_hspace(b, p + name.len());
    // optional definite assignment '!' (TS)
    if q < b.len() && b[q] == b'!' {
        q = skip_hspace(b, q + 1);
    }
    // find top-level `=` skipping type annotation (may span lines)
    let abs_q = ctx.abs(i, q);
    let mb = ctx.masked.as_bytes();
    let mut r = abs_q;
    let limit = (abs_q + 4000).min(mb.len());
    let mut depth = 0i32;
    let mut newlines = 0usize;
    let mut eq_abs: Option<usize> = None;
    while r < limit {
        let c = mb[r];
        if c == b'\n' {
            newlines += 1;
            if newlines > 12 {
                break;
            }
        }
        match c {
            b'{' | b'(' | b'[' => depth += 1,
            b'}' | b')' | b']' => {
                if depth == 0 {
                    break;
                }
                depth -= 1;
            }
            b';' if depth == 0 => break,
            b'=' if depth == 0 => {
                let next = if r + 1 < mb.len() { mb[r + 1] } else { 0 };
                let prev = if r > 0 { mb[r - 1] } else { 0 };
                if next != b'>' && next != b'=' && !matches!(prev, b'=' | b'!' | b'<' | b'>') {
                    eq_abs = Some(r);
                    break;
                }
            }
            _ => {}
        }
        r += 1;
    }
    let eq_abs = match eq_abs {
        Some(e) => e,
        None => return VarResult::None,
    };
    let rhs_abs = skip_ws(mb, eq_abs + 1);
    // require(...) module alias
    if is_word(ctx.masked, rhs_abs, "require") {
        let mut qq = skip_ws(mb, rhs_abs + 7);
        if qq < mb.len() && mb[qq] == b'(' {
            qq = skip_ws(mb, qq + 1);
            if qq < mb.len() && (mb[qq] == b'"' || mb[qq] == b'\'') {
                let line_idx = (ctx.line_at(qq) - 1) as usize;
                let col = qq - ctx.li.start(line_idx);
                if let Some(module) = extract_js_string(ctx.code_line(line_idx), col) {
                    return VarResult::Import(ImportStmt {
                        module,
                        start_line: (i + 1) as u32,
                        end_line: (i + 1) as u32,
                        bindings: vec![ImportBinding { local: name.to_string(), original: "__module__".to_string(), kind: ImportKind::Namespace }],
                    });
                }
            }
        }
    }
    match classify_rhs(ctx, rhs_abs) {
        RhsKind::Function { end_line } => {
            let mut d = Def::new(name, None, DefKind::Function, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
            d.exported = pre.exported || pre.default;
            d.is_default_export = pre.default;
            VarResult::Def(d)
        }
        RhsKind::Class { end_line, close_abs } => {
            let mut d = Def::new(name, None, DefKind::Class, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
            d.exported = pre.exported || pre.default;
            d.is_default_export = pre.default;
            VarResult::DefWithClass(d, close_abs, name.to_string())
        }
        RhsKind::Value => {
            let end_line = statement_end_line(ctx, ctx.li.start(i), 80);
            let kind = if kw == "const" { DefKind::Constant } else { DefKind::Variable };
            let mut d = Def::new(name, None, kind, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
            d.exported = pre.exported || pre.default;
            d.is_default_export = pre.default;
            VarResult::Def(d)
        }
    }
}

/// Parse `exports.foo = ...` / `module.exports.foo = ...` at top level.
fn parse_exports_assign(ctx: &Ctx, i: usize, ms: &str) -> Option<VarResult> {
    let trimmed = ms.trim_start();
    let off = ms.len() - trimmed.len();
    let rest_col;
    if is_word(trimmed, 0, "exports") {
        rest_col = 7;
    } else if is_word(trimmed, 0, "module") {
        let mut p = skip_hspace(trimmed.as_bytes(), 6);
        if p < trimmed.len() && trimmed.as_bytes()[p] == b'.' {
            p = skip_hspace(trimmed.as_bytes(), p + 1);
            if is_word(trimmed, p, "exports") {
                rest_col = p + 7;
            } else {
                return None;
            }
        } else {
            return None;
        }
    } else {
        return None;
    }
    let b = trimmed.as_bytes();
    let mut p = skip_hspace(b, rest_col);
    if p >= b.len() || b[p] != b'.' {
        return None;
    }
    p = skip_hspace(b, p + 1);
    let name = ident_at(trimmed, p);
    if name.is_empty() {
        return None;
    }
    let name_col = off + p;
    p = skip_hspace(b, p + name.len());
    if p >= b.len() || b[p] != b'=' || (p + 1 < b.len() && b[p + 1] == b'=') {
        return None;
    }
    let rhs_col = skip_hspace(b, p + 1);
    let rhs_abs = ctx.abs(i, off + rhs_col);
    match classify_rhs(ctx, rhs_abs) {
        RhsKind::Function { end_line } => {
            let mut d = Def::new(name, None, DefKind::Function, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
            d.exported = true;
            Some(VarResult::Def(d))
        }
        RhsKind::Class { end_line, close_abs } => {
            let mut d = Def::new(name, None, DefKind::Class, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
            d.exported = true;
            Some(VarResult::DefWithClass(d, close_abs, name.to_string()))
        }
        RhsKind::Value => {
            let end_line = statement_end_line(ctx, ctx.li.start(i), 80);
            let mut d = Def::new(name, None, DefKind::Constant, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
            d.exported = true;
            Some(VarResult::Def(d))
        }
    }
}

struct MemberResult {
    def: Def,
    nested_class: Option<(usize, String)>,
}

/// Try to parse a class method or arrow-function field at class-body depth.
fn parse_class_member(ctx: &Ctx, i: usize, ms: &str, cls_name: &str) -> Option<MemberResult> {
    let b = ms.as_bytes();
    let mut p = skip_hspace(b, 0);
    // modifiers
    loop {
        let w = ident_at(ms, p);
        if w.is_empty() {
            break;
        }
        if matches!(w, "public" | "private" | "protected" | "static" | "async" | "abstract" | "readonly" | "override" | "declare" | "accessor") {
            let q = skip_hspace(b, p + w.len());
            // `static` could be a method named static: require something after it
            if q >= b.len() {
                return None;
            }
            p = q;
            continue;
        }
        if w == "get" || w == "set" {
            let q = skip_hspace(b, p + w.len());
            let nxt = ident_at(ms, q);
            if !nxt.is_empty() && !RESERVED_NAMES.contains(&nxt) {
                let after = skip_hspace(b, q + nxt.len());
                if after < b.len() && (b[after] == b'(' || b[after] == b'<' || b[after] == b'=' || b[after] == b':') {
                    p = q;
                    continue;
                }
            }
            break;
        }
        break;
    }
    if p < b.len() && b[p] == b'*' {
        p = skip_hspace(b, p + 1);
    }
    if p >= b.len() {
        return None;
    }
    let name = ident_at(ms, p);
    if name.is_empty() || RESERVED_NAMES.contains(&name) {
        return None;
    }
    let name_col = p;
    let mut q = skip_hspace(b, p + name.len());
    if q < b.len() && b[q] == b'?' {
        q = skip_hspace(b, q + 1);
    }
    if q < b.len() && b[q] == b'<' {
        q = skip_hspace(b, skip_angles_same_line(ms, q)?);
    }
    if q >= b.len() {
        return None;
    }
    if b[q] == b'(' {
        let open_abs = ctx.abs(i, q);
        let close = ctx.close(open_abs)?;
        let body_open = find_js_body_brace(ctx, close + 1, 3000)?;
        let close_brace = ctx.close(body_open)?;
        let end_line = ctx.line_at(close_brace);
        let mut d = Def::new(name, Some(cls_name.to_string()), DefKind::Method, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
        d.exported = false;
        return Some(MemberResult { def: d, nested_class: None });
    }
    if b[q] == b'=' || b[q] == b':' {
        // find top-level '=' on/after q (skipping type annotation)
        let mb = ctx.masked.as_bytes();
        let abs_q = ctx.abs(i, q);
        let limit = (abs_q + 3000).min(mb.len());
        let mut r = abs_q;
        let mut depth = 0i32;
        let mut newlines = 0usize;
        let mut eq_abs = None;
        while r < limit {
            let c = mb[r];
            if c == b'\n' {
                newlines += 1;
                if newlines > 10 {
                    break;
                }
            }
            match c {
                b'{' | b'(' | b'[' | b'<' => depth += 1,
                b'}' | b')' | b']' | b'>' if !(c == b'>' && r > 0 && mb[r - 1] == b'=') => {
                    if depth > 0 {
                        depth -= 1;
                    }
                }
                b';' if depth == 0 => break,
                b'=' if depth == 0 => {
                    let next = if r + 1 < mb.len() { mb[r + 1] } else { 0 };
                    let prev = if r > 0 { mb[r - 1] } else { 0 };
                    if next != b'>' && next != b'=' && !matches!(prev, b'=' | b'!' | b'<' | b'>') {
                        eq_abs = Some(r);
                        break;
                    }
                }
                _ => {}
            }
            r += 1;
        }
        let eq_abs = eq_abs?;
        let rhs_abs = skip_ws(mb, eq_abs + 1);
        match classify_rhs(ctx, rhs_abs) {
            RhsKind::Function { end_line } => {
                let mut d = Def::new(name, Some(cls_name.to_string()), DefKind::Method, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
                d.exported = false;
                return Some(MemberResult { def: d, nested_class: None });
            }
            RhsKind::Class { end_line, close_abs } => {
                let mut d = Def::new(name, Some(cls_name.to_string()), DefKind::Class, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
                d.exported = false;
                return Some(MemberResult { def: d, nested_class: Some((close_abs, name.to_string())) });
            }
            RhsKind::Value => return None,
        }
    }
    None
}

pub(crate) fn parse(lang: Lang, _path: &str, ctx: &Ctx) -> ParsedFile {
    let mut pf = ParsedFile::new(lang);
    let n = ctx.li.len();
    let depths = depth_per_line(ctx.masked, ctx.li);
    let mut classes: Vec<ClassScope> = Vec::new();
    let mut i = 0usize;
    while i < n {
        let line_start_abs = ctx.li.start(i);
        while let Some(c) = classes.last() {
            if c.close_abs < line_start_abs {
                classes.pop();
            } else {
                break;
            }
        }
        let ms = ctx.line(i);
        let trimmed = ms.trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }
        let depth = depths[i];
        // class member at the class-body depth
        if let Some(cls) = classes.iter().rev().find(|c| c.close_abs >= line_start_abs && c.body_depth == depth).cloned() {
            if !trimmed.starts_with('@') {
                if let Some(mr) = parse_class_member(ctx, i, ms, &cls.name) {
                    add_def(&mut pf, mr.def);
                    if let Some((close_abs, cname)) = mr.nested_class {
                        let body_depth = depth + 1;
                        classes.push(ClassScope { close_abs, name: cname, body_depth });
                    }
                    i += 1;
                    continue;
                }
            }
            i += 1;
            continue;
        }
        // imports / re-exports (top-level)
        if depth == 0 && trimmed.starts_with("import") && !trimmed.starts_with("import(") && !trimmed.starts_with("import.") {
            if let Some((stmt, end_idx)) = parse_import_stmt(ctx, i) {
                add_import(&mut pf, stmt);
                i = end_idx + 1;
                continue;
            }
        }
        if depth == 0 && trimmed.starts_with("export") {
            if let Some((stmt, end_idx)) = parse_reexport(ctx, i) {
                add_import(&mut pf, stmt);
                i = end_idx + 1;
                continue;
            }
        }
        // test / it / describe blocks
        if let Some(d) = try_parse_test_block(ctx, i, ms) {
            add_def(&mut pf, d);
            i += 1;
            continue;
        }
        // function declaration
        if let Some(d) = parse_function_decl(ctx, i, ms) {
            add_def(&mut pf, d);
            i += 1;
            continue;
        }
        // class declaration
        if let Some(cd) = parse_class_decl(ctx, i, ms) {
            let body_depth = depths[i] + 1;
            let cname = cd.name.clone();
            add_def(&mut pf, cd.def);
            classes.push(ClassScope { close_abs: cd.close_abs, name: cname, body_depth });
            i += 1;
            continue;
        }
        // TS interface/enum/namespace/type
        if let Some(d) = parse_ts_type_decl(ctx, i, ms) {
            add_def(&mut pf, d);
            i += 1;
            continue;
        }
        // exports.foo = ...
        if let Some(vr) = parse_exports_assign(ctx, i, ms) {
            match vr {
                VarResult::Def(d) => add_def(&mut pf, d),
                VarResult::DefWithClass(d, close_abs, cname) => {
                    add_def(&mut pf, d);
                    classes.push(ClassScope { close_abs, name: cname, body_depth: depth + 1 });
                }
                VarResult::Import(stmt) => add_import(&mut pf, stmt),
                VarResult::None => {}
            }
            i += 1;
            continue;
        }
        // variable declarations (const/let/var) at top level only
        if depth == 0 {
            match parse_var_decl(ctx, i, ms) {
                VarResult::Def(d) => {
                    add_def(&mut pf, d);
                }
                VarResult::DefWithClass(d, close_abs, cname) => {
                    add_def(&mut pf, d);
                    classes.push(ClassScope { close_abs, name: cname, body_depth: depth + 1 });
                }
                VarResult::Import(stmt) => add_import(&mut pf, stmt),
                VarResult::None => {}
            }
        }
        i += 1;
    }
    extract_calls(ctx, &mut pf);
    pf
}

fn receiver_chain(masked: &str, ident_start: usize) -> Option<String> {
    let b = masked.as_bytes();
    let mut i = ident_start;
    let mut segs: Vec<&str> = Vec::new();
    loop {
        if i == 0 {
            break;
        }
        let mut k = i;
        while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') {
            k -= 1;
        }
        let sep_len = if k >= 2 && b[k - 2] == b'?' && b[k - 1] == b'.' {
            2
        } else if k >= 1 && b[k - 1] == b'.' {
            1
        } else {
            break;
        };
        let mut e = k - sep_len;
        while e > 0 && (b[e - 1] == b' ' || b[e - 1] == b'\t') {
            e -= 1;
        }
        if e == 0 || !is_ident_cont(b[e - 1]) {
            return None;
        }
        let mut s = e;
        while s > 0 && is_ident_cont(b[s - 1]) {
            s -= 1;
        }
        if !is_ident_start(b[s]) {
            return None;
        }
        segs.push(&masked[s..e]);
        i = s;
    }
    if segs.is_empty() {
        return None;
    }
    segs.reverse();
    Some(segs.join("."))
}

fn extract_calls(ctx: &Ctx, pf: &mut ParsedFile) {
    let b = ctx.masked.as_bytes();
    let n = b.len();
    let mut headers: Vec<(u32, u32)> = Vec::new();
    for d in &pf.defs {
        if d.kind.is_callable() || d.kind.is_type_like() {
            headers.push((d.header_line, d.header_col));
        }
    }
    headers.sort_unstable();
    let mut i = 0usize;
    while i < n {
        if is_ident_start(b[i]) && (i == 0 || !is_ident_cont(b[i - 1])) {
            let j = ident_end(b, i);
            let name = &ctx.masked[i..j];
            if !KEYWORDS.contains(&name) && name != "require" && name != "test" && name != "it" && name != "describe" {
                let k = skip_hspace(b, j);
                if k < n && b[k] == b'(' {
                    let line = ctx.line_at(i);
                    let line_idx = (line - 1) as usize;
                    let line_start = ctx.li.start(line_idx);
                    let col = (i - line_start) as u32;
                    let mut skip = headers.binary_search(&(line, col)).is_ok();
                    // decorator calls @foo(
                    if !skip {
                        let mut pb = i;
                        while pb > 0 && (b[pb - 1] == b' ' || b[pb - 1] == b'\t') {
                            pb -= 1;
                        }
                        if pb > 0 && b[pb - 1] == b'@' {
                            skip = true;
                        }
                    }
                    if !skip {
                        let open_abs = i + (k - i);
                        if let Some(close) = ctx.close(open_abs) {
                            let after = skip_ws(b, close + 1);
                            if after < n {
                                match b[after] {
                                    b'{' => skip = true, // method / object-method syntax
                                    b':' => {
                                        // TS signature unless a ternary `?` precedes on this line
                                        let seg = &ctx.masked[line_start..i];
                                        let boundary = seg.rfind(|c: char| matches!(c, ';' | '{' | '}' | '\n')).map(|x| x + 1).unwrap_or(0);
                                        if !seg[boundary..].contains('?') {
                                            skip = true;
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    if !skip {
                        if pf.calls.len() >= MAX_CALLS_PER_FILE {
                            pf.truncated = true;
                            break;
                        }
                        let is_new = prev_word(&ctx.masked[..i], i) == "new";
                        pf.calls.push(CallSite {
                            callee: name.to_string(),
                            receiver: receiver_chain(ctx.masked, i),
                            line,
                            col,
                            is_new,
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