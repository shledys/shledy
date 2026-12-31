use crate::lexer::Lang;
use crate::model::*;
use crate::parse::*;

const KEYWORDS: &[&str] = &[
    "break", "default", "func", "interface", "select", "case", "defer", "go", "map", "struct",
    "chan", "else", "goto", "package", "switch", "const", "fallthrough", "if", "range", "type",
    "continue", "for", "import", "return", "var",
];
const BUILTINS: &[&str] = &[
    "append", "cap", "clear", "close", "complex", "copy", "delete", "imag", "len", "make", "max",
    "min", "new", "panic", "print", "println", "real", "recover",
];

fn extract_quoted(code_line: &str, from: usize) -> Option<String> {
    let b = code_line.as_bytes();
    let mut i = from.min(b.len());
    while i < b.len() && b[i] != b'"' && b[i] != b'`' {
        i += 1;
    }
    if i >= b.len() {
        return None;
    }
    let q = b[i];
    let start = i + 1;
    let mut j = start;
    if q == b'`' {
        while j < b.len() && b[j] != b'`' {
            j += 1;
        }
    } else {
        while j < b.len() {
            if b[j] == b'\\' {
                j += 2;
                continue;
            }
            if b[j] == b'"' {
                break;
            }
            j += 1;
        }
    }
    if j > b.len() {
        return None;
    }
    Some(code_line[start..j.min(b.len())].to_string())
}

fn skip_angles(b: &[u8], mut i: usize) -> usize {
    // Go generics use square brackets, handled here for convenience.
    if i < b.len() && b[i] == b'[' {
        let mut depth = 0i32;
        while i < b.len() {
            match b[i] {
                b'[' => depth += 1,
                b']' => {
                    depth -= 1;
                    if depth == 0 {
                        return i + 1;
                    }
                }
                _ => {}
            }
            i += 1;
        }
    }
    i
}

fn parse_import_spec(ctx: &Ctx, line_idx: usize, from_col: usize) -> Option<ImportStmt> {
    let ms = ctx.line(line_idx);
    let code = ctx.code_line(line_idx);
    let mb = ms.as_bytes();
    let mut p = skip_hspace(mb, from_col);
    let mut alias = String::new();
    if p < mb.len() && mb[p] != b'"' && mb[p] != b'`' {
        // alias: ident, '.', or '_'
        if mb[p] == b'.' || mb[p] == b'_' {
            alias.push(mb[p] as char);
            p += 1;
        } else {
            let w = ident_at(ms, p);
            if !w.is_empty() {
                alias = w.to_string();
                p += w.len();
            }
        }
        p = skip_hspace(mb, p);
    }
    if p >= mb.len() || (mb[p] != b'"' && mb[p] != b'`') {
        return None;
    }
    let path = extract_quoted(code, p)?;
    let (kind, local) = match alias.as_str() {
        "" => (ImportKind::Namespace, String::new()),
        "." => (ImportKind::Dot, ".".to_string()),
        "_" => (ImportKind::SideEffect, "_".to_string()),
        a => (ImportKind::Namespace, a.to_string()),
    };
    Some(ImportStmt {
        module: path,
        start_line: (line_idx + 1) as u32,
        end_line: (line_idx + 1) as u32,
        bindings: vec![ImportBinding { local, original: String::new(), kind }],
    })
}

fn receiver_type(inner: &str) -> Option<String> {
    let b = inner.as_bytes();
    let mut idents: Vec<String> = Vec::new();
    let mut i = 0usize;
    let mut depth = 0i32;
    while i < b.len() {
        match b[i] {
            b'[' => { depth += 1; i += 1; }
            b']' => { depth -= 1; i += 1; }
            _ => {
                if depth == 0 && is_ident_start(b[i]) {
                    let j = ident_end(b, i);
                    idents.push(inner[i..j].to_string());
                    i = j;
                } else {
                    i += 1;
                }
            }
        }
    }
    if idents.is_empty() { None } else { Some(idents[idents.len() - 1].clone()) }
}

struct FuncHead {
    name: String,
    name_col: usize,
    qual: Option<String>,
}

/// Parse a `func` header starting at the `func` keyword offset within a masked line.
/// Returns None for anonymous function literals or non-declarations.
fn parse_func_head(ms: &str, line_idx: usize, func_col: usize, ctx: &Ctx) -> Option<FuncHead> {
    let b = ms.as_bytes();
    let mut p = skip_hspace(b, func_col + 4);
    if p >= b.len() {
        return None;
    }
    let mut qual: Option<String> = None;
    if b[p] == b'(' {
        // Could be a method receiver or an anonymous func literal.
        let open_abs = ctx.abs(line_idx, p);
        let close_abs = ctx.close(open_abs)?;
        if close_abs < ctx.li.start(line_idx) || close_abs >= ctx.li.content_end(line_idx) {
            // Multi-line receiver is not supported as a declaration header.
            return None;
        }
        let close_col = close_abs - ctx.li.start(line_idx);
        let q = skip_hspace(b, close_col + 1);
        if q >= b.len() || !is_ident_start(b[q]) {
            return None; // anonymous func literal
        }
        let inner = &ms[p + 1..close_col];
        qual = receiver_type(inner);
        p = q;
    }
    if !is_ident_start(b[p]) {
        return None;
    }
    let name_start = p;
    let name = ident_at(ms, p);
    p += name.len();
    p = skip_hspace(b, p);
    p = skip_angles(b, p);
    p = skip_hspace(b, p);
    if p >= b.len() || b[p] != b'(' {
        return None;
    }
    Some(FuncHead { name: name.to_string(), name_col: name_start, qual })
}

fn parse_imports(ctx: &Ctx, pf: &mut ParsedFile, i: usize) -> Option<usize> {
    let ms = ctx.line(i);
    let trimmed = ms.trim();
    let indent = indent_cols(ms);
    if indent != 0 {
        return None;
    }
    if !(trimmed == "import" || trimmed.starts_with("import ") || trimmed.starts_with("import\t") || trimmed.starts_with("import(")) {
        return None;
    }
    let after = trimmed[6..].trim_start();
    if after.starts_with('(') {
        let open_col = ms.find('(').unwrap_or(0);
        // One-line group, e.g. import ("fmt"): parse inline specs and consume only this line.
        if let Some(rel_close) = ms[open_col..].find(')') {
            let close_col = open_col + rel_close;
            let mut cursor = open_col + 1;
            while cursor < close_col {
                while cursor < close_col && (ms.as_bytes()[cursor] == b' ' || ms.as_bytes()[cursor] == b'\t' || ms.as_bytes()[cursor] == b';') {
                    cursor += 1;
                }
                if cursor >= close_col {
                    break;
                }
                if let Some(stmt) = parse_import_spec(ctx, i, cursor) {
                    if pf.imports.len() < MAX_IMPORTS_PER_FILE { pf.imports.push(stmt); } else { pf.truncated = true; }
                }
                if let Some(rel_semi) = ms[cursor..close_col].find(';') {
                    cursor += rel_semi + 1;
                } else {
                    break;
                }
            }
            return Some(i);
        }
        let n = ctx.li.len();
        let mut j = i + 1;
        let mut found_close = false;
        while j < n {
            let t = ctx.line(j).trim();
            if t.starts_with(')') {
                found_close = true;
                break;
            }
            if !t.is_empty() {
                // spec starts at first non-space (comments are blank in masked)
                let msj = ctx.line(j);
                let off = msj.len() - msj.trim_start().len();
                if let Some(stmt) = parse_import_spec(ctx, j, off) {
                    if pf.imports.len() < MAX_IMPORTS_PER_FILE { pf.imports.push(stmt); } else { pf.truncated = true; }
                }
            }
            j += 1;
        }
        // Unclosed group: never swallow the rest of the file.
        return Some(if found_close { j } else { i });
    }
    // single spec: locate after keyword in original line (not trimmed, for code alignment)
    let kw_col = ms.find("import").unwrap_or(0);
    if let Some(stmt) = parse_import_spec(ctx, i, kw_col + 6) {
        if pf.imports.len() < MAX_IMPORTS_PER_FILE { pf.imports.push(stmt); } else { pf.truncated = true; }
    }
    Some(i)
}

fn add_def(pf: &mut ParsedFile, d: Def) {
    if pf.defs.len() < MAX_DEFS_PER_FILE {
        pf.defs.push(d);
    } else {
        pf.truncated = true;
    }
}

fn parse_type_spec(ctx: &Ctx, pf: &mut ParsedFile, line_idx: usize, name_col: usize) {
    let ms = ctx.line(line_idx);
    let name = ident_at(ms, name_col);
    if name.is_empty() || name == "_" {
        return;
    }
    let b = ms.as_bytes();
    let mut p = skip_hspace(b, name_col + name.len());
    p = skip_angles(b, p);
    p = skip_hspace(b, p);
    let rest = &ms[p..];
    let header_line = (line_idx + 1) as u32;
    let (kind, end_line, is_exported) = if rest.starts_with("struct") {
        let abs = ctx.abs(line_idx, p);
        if let Some(open) = ctx.masked[abs..ctx.li.full_end(line_idx)].find('{').map(|x| abs + x).or_else(|| {
            // opening brace on a following line within the header
            let mut k = line_idx + 1;
            while k < ctx.li.len() && k <= line_idx + 3 {
                let s = ctx.line(k);
                if let Some(x) = s.find('{') {
                    return Some(ctx.li.start(k) + x);
                }
                if !s.trim().is_empty() {
                    break;
                }
                k += 1;
            }
            None
        }) {
            let end = ctx.line_at(ctx.close(open).unwrap_or(open));
            (DefKind::Struct, end, true)
        } else {
            (DefKind::Struct, header_line, true)
        }
    } else if rest.starts_with("interface") {
        let abs = ctx.abs(line_idx, p);
        if let Some(open) = ctx.masked[abs..ctx.li.full_end(line_idx)].find('{').map(|x| abs + x) {
            let end = ctx.line_at(ctx.close(open).unwrap_or(open));
            (DefKind::Interface, end, true)
        } else {
            (DefKind::Interface, header_line, true)
        }
    } else if rest.starts_with('=') || !rest.is_empty() {
        let end = statement_end_line(ctx, ctx.li.start(line_idx), 40);
        (DefKind::Type, end, true)
    } else {
        return;
    };
    let exported = is_exported && name.chars().next().map(|c| c.is_uppercase()).unwrap_or(false);
    let mut d = Def::new(name, None, kind, header_line, end_line, header_line, name_col as u32);
    d.exported = exported;
    add_def(pf, d);
}

fn parse_type_decl(ctx: &Ctx, pf: &mut ParsedFile, i: usize) -> Option<usize> {
    let ms = ctx.line(i);
    let trimmed = ms.trim();
    if indent_cols(ms) != 0 {
        return None;
    }
    if !(trimmed.starts_with("type ") || trimmed.starts_with("type\t") || trimmed.starts_with("type(")) {
        return None;
    }
    let after_kw = trimmed[4..].trim_start();
    if after_kw.starts_with('(') {
        let open_col = ms.find('(').unwrap_or(0);
        if let Some(rel_close) = ms[open_col..].find(')') {
            let close_col = open_col + rel_close;
            let mut cursor = open_col + 1;
            while cursor < close_col {
                while cursor < close_col && (ms.as_bytes()[cursor] == b' ' || ms.as_bytes()[cursor] == b'\t' || ms.as_bytes()[cursor] == b';') {
                    cursor += 1;
                }
                if cursor >= close_col {
                    break;
                }
                let name = ident_at(ms, cursor);
                if name.is_empty() {
                    break;
                }
                parse_type_spec(ctx, pf, i, cursor);
                cursor += name.len();
                if let Some(rel_semi) = ms[cursor..close_col].find(';') {
                    cursor += rel_semi + 1;
                } else {
                    break;
                }
            }
            return Some(i);
        }
        let n = ctx.li.len();
        let mut j = i + 1;
        let mut found_close = false;
        while j < n {
            let t = ctx.line(j).trim();
            if t.starts_with(')') {
                found_close = true;
                break;
            }
            if !t.is_empty() {
                let msj = ctx.line(j);
                let off = msj.len() - msj.trim_start().len();
                let name = ident_at(msj, off);
                if !name.is_empty() {
                    parse_type_spec(ctx, pf, j, off);
                }
            }
            j += 1;
        }
        return Some(if found_close { j } else { i });
    }
    let kw_col = ms.find("type").unwrap_or(0);
    let p = skip_hspace(ms.as_bytes(), kw_col + 4);
    if p < ms.len() && ident_at(ms, p).len() > 0 {
        parse_type_spec(ctx, pf, i, p);
    }
    Some(i)
}

fn parse_var_const(ctx: &Ctx, pf: &mut ParsedFile, i: usize) -> Option<usize> {
    let ms = ctx.line(i);
    let trimmed = ms.trim();
    if indent_cols(ms) != 0 {
        return None;
    }
    let (kw, kind) = if trimmed.starts_with("const ") || trimmed.starts_with("const(") || trimmed.starts_with("const\t") {
        ("const", DefKind::Constant)
    } else if trimmed.starts_with("var ") || trimmed.starts_with("var(") || trimmed.starts_with("var\t") {
        ("var", DefKind::Variable)
    } else {
        return None;
    };
    let after = trimmed[kw.len()..].trim_start();
    if after.starts_with('(') {
        let open_col = ms.find('(').unwrap_or(0);
        if let Some(rel_close) = ms[open_col..].find(')') {
            let close_col = open_col + rel_close;
            let mut cursor = open_col + 1;
            while cursor < close_col {
                while cursor < close_col && (ms.as_bytes()[cursor] == b' ' || ms.as_bytes()[cursor] == b'\t' || ms.as_bytes()[cursor] == b';') {
                    cursor += 1;
                }
                if cursor >= close_col {
                    break;
                }
                let name = ident_at(ms, cursor);
                if name.is_empty() {
                    break;
                }
                if name != "_" {
                    let end = statement_end_line(ctx, ctx.li.start(i), 40);
                    let mut d = Def::new(name, None, kind, (i + 1) as u32, end, (i + 1) as u32, cursor as u32);
                    d.exported = name.chars().next().map(|c| c.is_uppercase()).unwrap_or(false);
                    add_def(pf, d);
                }
                cursor += name.len();
                if let Some(rel_semi) = ms[cursor..close_col].find(';') {
                    cursor += rel_semi + 1;
                } else {
                    break;
                }
            }
            return Some(i);
        }
        let n = ctx.li.len();
        let mut j = i + 1;
        let mut found_close = false;
        while j < n {
            let msj = ctx.line(j);
            let t = msj.trim();
            if t.starts_with(')') {
                found_close = true;
                break;
            }
            if !t.is_empty() {
                let off = msj.len() - msj.trim_start().len();
                let name = ident_at(msj, off);
                if !name.is_empty() && name != "_" {
                    let end = statement_end_line(ctx, ctx.li.start(j), 20);
                    let mut d = Def::new(name, None, kind, (j + 1) as u32, end, (j + 1) as u32, off as u32);
                    d.exported = name.chars().next().map(|c| c.is_uppercase()).unwrap_or(false);
                    add_def(pf, d);
                }
            }
            j += 1;
        }
        return Some(if found_close { j } else { i });
    }
    let kw_col = ms.find(kw).unwrap_or(0);
    let p = skip_hspace(ms.as_bytes(), kw_col + kw.len());
    let name = ident_at(ms, p);
    if !name.is_empty() && name != "_" {
        let end = statement_end_line(ctx, ctx.li.start(i), 40);
        let mut d = Def::new(name, None, kind, (i + 1) as u32, end, (i + 1) as u32, p as u32);
        d.exported = name.chars().next().map(|c| c.is_uppercase()).unwrap_or(false);
        add_def(pf, d);
    }
    Some(i)
}

pub(crate) fn parse(path: &str, ctx: &Ctx) -> ParsedFile {
    let mut pf = ParsedFile::new(Lang::Go);
    let n = ctx.li.len();
    let is_test_file = path.ends_with("_test.go");
    let mut i = 0usize;
    while i < n {
        let ms = ctx.line(i);
        let trimmed = ms.trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }
        // package declaration
        if trimmed.starts_with("package") && trimmed[7..].starts_with(|c: char| c.is_whitespace()) {
            let after = &trimmed[7..];
            let lead = after.len() - after.trim_start().len();
            let name = ident_at(after.trim_start(), 0);
            if !name.is_empty() {
                pf.module_name = Some(name.to_string());
            }
            let _ = lead;
            i += 1;
            continue;
        }
        if let Some(end) = parse_imports(ctx, &mut pf, i) {
            i = end + 1;
            continue;
        }
        if let Some(end) = parse_type_decl(ctx, &mut pf, i) {
            i = end + 1;
            continue;
        }
        if let Some(end) = parse_var_const(ctx, &mut pf, i) {
            i = end + 1;
            continue;
        }
        // func declarations (only at line start, allowing leading whitespace for methods? top-level only)
        if indent_cols(ms) == 0 {
            let kw = if trimmed.starts_with("func") { Some(0usize) } else { None };
            if let Some(_) = kw {
                let after_ok = trimmed.len() == 4 || trimmed.as_bytes()[4].is_ascii_whitespace() || trimmed.as_bytes()[4] == b'(';
                if after_ok {
                    let func_col = ms.find("func").unwrap_or(0);
                    if let Some(head) = parse_func_head(ms, i, func_col, ctx) {
                        let open_paren_col = {
                            let b = ms.as_bytes();
                            let mut p = head.name_col + head.name.len();
                            p = skip_hspace(b, p);
                            p = skip_angles(b, p);
                            skip_hspace(b, p)
                        };
                        let open_abs = ctx.abs(i, open_paren_col);
                        if open_paren_col < ms.len() && ms.as_bytes()[open_paren_col] == b'(' {
                            if let Some(close_abs) = ctx.close(open_abs) {
                                if let Some(open_brace) = find_body_brace_go(ctx, close_abs + 1, 4000) {
                                    if let Some(close_brace) = ctx.close(open_brace) {
                                        let end_line = ctx.line_at(close_brace);
                                        let header_line = (i + 1) as u32;
                                        let kind = if head.qual.is_some() { DefKind::Method } else { DefKind::Function };
                                        let mut d = Def::new(head.name.clone(), head.qual, kind, header_line, end_line, header_line, head.name_col as u32);
                                        let is_test_name = head.name.starts_with("Test") || head.name.starts_with("Benchmark") || head.name.starts_with("Example") || head.name.starts_with("Fuzz");
                                        d.is_test = is_test_file && is_test_name;
                                        d.exported = head.name.chars().next().map(|c| c.is_uppercase()).unwrap_or(false);
                                        add_def(&mut pf, d);
                                    }
                                }
                            }
                        }
                    }
                }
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
    let mut headers: Vec<(u32, u32)> = pf.defs.iter().map(|d| (d.header_line, d.header_col)).collect();
    headers.sort_unstable();
    let mut i = 0usize;
    while i < n {
        if is_ident_start(b[i]) && (i == 0 || !is_ident_cont(b[i - 1])) {
            let j = ident_end(b, i);
            let name = &ctx.masked[i..j];
            if !KEYWORDS.contains(&name) && !BUILTINS.contains(&name) {
                let mut k = j;
                while k < n && (b[k] == b' ' || b[k] == b'\t') { k += 1; }
                if k < n && b[k] == b'(' {
                    let line = ctx.line_at(i);
                    let line_start = ctx.li.start((line - 1) as usize);
                    let col = (i - line_start) as u32;
                    if headers.binary_search(&(line, col)).is_ok() {
                        i = j;
                        continue;
                    }
                    let pw = prev_word(&ctx.masked[..i + name.len()], i);
                    if matches!(pw, "func" | "type" | "package" | "import" | "var" | "const") {
                        i = j;
                        continue;
                    }
                    if pf.calls.len() >= MAX_CALLS_PER_FILE {
                        pf.truncated = true;
                        break;
                    }
                    pf.calls.push(CallSite {
                        callee: name.to_string(),
                        receiver: receiver_chain(ctx.masked, i),
                        line,
                        col,
                        is_new: false,
                        caller_def: None,
                    });
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }
}