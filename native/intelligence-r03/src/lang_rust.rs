use crate::lexer::Lang;
use crate::model::*;
use crate::parse::*;

const KEYWORDS: &[&str] = &[
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern",
    "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub",
    "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe",
    "use", "where", "while", "union", "macro_rules", "try", "yield", "Some", "Ok", "Err", "None",
    "dyn", "box",
];

struct Scope {
    close: usize,
    name: String,
    body_depth: i32,
    kind: ScopeKind,
    cfg_test: bool,
}

#[derive(PartialEq, Eq, Clone, Copy)]
enum ScopeKind {
    Impl,
    Trait,
    Module,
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

/// Skip `pub` / `pub(...)` visibility. Returns (new_offset, had_pub).
fn strip_visibility(ms: &str, start: usize) -> (usize, bool) {
    let b = ms.as_bytes();
    let p = skip_hspace(b, start);
    if ms[p..].starts_with("pub") && (p + 3 >= b.len() || !is_ident_cont(b[p + 3])) {
        let mut q = skip_hspace(b, p + 3);
        if q < b.len() && b[q] == b'(' {
            let mut depth = 0i32;
            while q < b.len() {
                match b[q] {
                    b'(' => depth += 1,
                    b')' => {
                        depth -= 1;
                        if depth == 0 {
                            q += 1;
                            break;
                        }
                    }
                    _ => {}
                }
                q += 1;
            }
        }
        return (skip_hspace(b, q), true);
    }
    (p, false)
}

fn skip_angle_brackets(b: &[u8], mut i: usize) -> usize {
    if i >= b.len() || b[i] != b'<' {
        return i;
    }
    let mut depth = 0i32;
    while i < b.len() {
        match b[i] {
            b'<' => depth += 1,
            b'>' if i > 0 && matches!(b[i - 1], b'-' | b'=') => {}
            b'>' => {
                depth -= 1;
                if depth == 0 {
                    return i + 1;
                }
            }
            _ => {}
        }
        i += 1;
    }
    i
}

/// Rust identifier including optional raw prefix r# (kept verbatim in names).
fn rust_ident(s: &str, i: usize) -> (&str, usize) {
    let b = s.as_bytes();
    if i >= b.len() {
        return ("", i);
    }
    if b[i] == b'r' && i + 1 < b.len() && b[i + 1] == b'#' {
        if i + 2 < b.len() && is_ident_start(b[i + 2]) {
            let end = ident_end(b, i + 2);
            return (&s[i..end], end);
        }
    }
    if is_ident_start(b[i]) {
        let end = ident_end(b, i);
        return (&s[i..end], end);
    }
    ("", i)
}

/// Column of `fn` when the line prefix is only Rust item modifiers, otherwise None.
fn fn_keyword_col(ms: &str, start: usize) -> Option<usize> {
    let b = ms.as_bytes();
    let mut p = skip_hspace(b, start);
    loop {
        if p >= b.len() {
            return None;
        }
        if is_ident_start(b[p]) {
            let w = ident_at(ms, p);
            let q = p + w.len();
            if w == "fn" {
                return Some(p);
            }
            if matches!(w, "async" | "unsafe" | "const" | "extern" | "default" | "auto") {
                p = skip_hspace(b, q);
                // Skip extern ABI string literal, if present.
                if p < b.len() && (b[p] == b'"' || b[p] == b'\'') {
                    let qch = b[p];
                    p += 1;
                    while p < b.len() && b[p] != qch {
                        p += 1;
                    }
                    if p < b.len() {
                        p += 1;
                    }
                    p = skip_hspace(b, p);
                }
                continue;
            }
            return None;
        }
        return None;
    }
}

fn parse_use_tree(src: &str) -> Vec<(String, ImportBinding)> {
    let b = src.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    parse_use_item(b, &mut i, &mut Vec::new(), &mut out);
    out
}

fn skip_use_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && b[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn parse_use_item(b: &[u8], i: &mut usize, prefix: &mut Vec<String>, out: &mut Vec<(String, ImportBinding)>) {
    *i = skip_use_ws(b, *i);
    let base_len = prefix.len();
    loop {
        *i = skip_use_ws(b, *i);
        if *i >= b.len() {
            break;
        }
        if b[*i] == b'{' {
            *i += 1;
            loop {
                let save = *i;
                *i = skip_use_ws(b, *i);
                if *i >= b.len() || b[*i] == b'}' {
                    if *i < b.len() {
                        *i += 1;
                    }
                    break;
                }
                if b[*i] == b',' {
                    *i += 1;
                    continue;
                }
                let before = prefix.len();
                parse_use_item(b, i, prefix, out);
                prefix.truncate(before);
                *i = skip_use_ws(b, *i);
                if *i < b.len() && b[*i] == b',' {
                    *i += 1;
                    continue;
                }
                if *i == save {
                    break;
                }
            }
            break;
        }
        if b[*i] == b'*' {
            *i += 1;
            let module = prefix.join("::");
            out.push((module, ImportBinding { local: "*".to_string(), original: "*".to_string(), kind: ImportKind::Glob }));
            break;
        }
        if !is_ident_start(b[*i]) {
            // skip unexpected byte
            *i += 1;
            continue;
        }
        let s = *i;
        // raw identifier r#foo
        if b[*i] == b'r' && *i + 1 < b.len() && b[*i + 1] == b'#' {
            *i += 2;
            let j = ident_end(b, *i);
            let seg = format!("r#{}", &std::str::from_utf8(&b[*i..j]).unwrap_or(""));
            prefix.push(seg);
            *i = j;
            // continue below to check :: / as
        } else {
            let j = ident_end(b, *i);
            let seg = std::str::from_utf8(&b[s..j]).unwrap_or("").to_string();
            prefix.push(seg);
            *i = j;
        }
        *i = skip_use_ws(b, *i);
        let has_sep = *i + 1 < b.len() && b[*i] == b':' && b[*i + 1] == b':';
        if has_sep {
            *i += 2;
            continue;
        }
        // optional "as alias"
        let mut alias: Option<String> = None;
        if *i + 2 <= b.len() && &b[*i..(*i + 2).min(b.len())] == b"as" && (*i + 2 >= b.len() || !is_ident_cont(b[*i + 2])) && (*i == 0 || !is_ident_cont(b[*i - 1])) {
            *i += 2;
            *i = skip_use_ws(b, *i);
            let j = ident_end(b, *i);
            alias = Some(std::str::from_utf8(&b[*i..j]).unwrap_or("").to_string());
            *i = j;
        }
        let last = prefix.last().cloned().unwrap_or_default();
        if last == "self" && prefix.len() >= 2 {
            let module_segs = &prefix[..prefix.len() - 1];
            let module = module_segs.join("::");
            let prev = module_segs.last().cloned().unwrap_or_default();
            let local = alias.unwrap_or(prev);
            out.push((module, ImportBinding { local, original: "__module__".to_string(), kind: ImportKind::Namespace }));
        } else {
            let module_segs = &prefix[..prefix.len().saturating_sub(1)];
            let module = module_segs.join("::");
            let local = alias.unwrap_or_else(|| last.clone());
            out.push((module, ImportBinding { local, original: last, kind: ImportKind::Named }));
        }
        // A comma terminates this leaf item; the enclosing group loop consumes it.
        *i = skip_use_ws(b, *i);
        break;
    }
    prefix.truncate(base_len);
}

struct PendingAttrs {
    lines: Vec<String>,
}
fn compact_attr(l: &str) -> String {
    l.chars().filter(|c| !c.is_whitespace()).collect()
}

/// True for #[test] / #[tokio::test] style item attributes (not cfg predicates).
fn is_item_test_attr(compact: &str) -> bool {
    if compact.starts_with("#[cfg(") {
        return false;
    }
    let inner = compact.strip_prefix("#[").and_then(|s| s.strip_suffix(']')).unwrap_or(compact);
    inner == "test" || inner.ends_with("::test") || inner.contains("::test(")
}

/// True when #[cfg(...)] enables test builds (cfg(test), cfg(all(test, ...)), cfg(any(test, ...))),
/// and false for cfg(not(test)).
fn cfg_enables_test(compact: &str) -> bool {
    let inner = match compact.strip_prefix("#[cfg(").and_then(|s| s.strip_suffix(")]")) {
        Some(i) => i.trim(),
        None => return false,
    };
    if inner == "test" {
        return true;
    }
    if inner.starts_with("not(") {
        return false;
    }
    if inner.starts_with("all(") || inner.starts_with("any(") {
        return inner.contains("test") && !inner.contains("not(test)");
    }
    false
}

impl PendingAttrs {
    fn has_test(&self) -> bool {
        self.lines.iter().any(|l| is_item_test_attr(&compact_attr(l)))
    }
    fn has_cfg_test(&self) -> bool {
        self.lines.iter().any(|l| cfg_enables_test(&compact_attr(l)))
    }
    fn clear(&mut self) {
        self.lines.clear();
    }
}

fn add_def(pf: &mut ParsedFile, d: Def) {
    if pf.defs.len() < MAX_DEFS_PER_FILE {
        pf.defs.push(d);
    } else {
        pf.truncated = true;
    }
}

fn add_imports(pf: &mut ParsedFile, items: Vec<(String, ImportBinding)>, start_line: u32, end_line: u32) {
    for (module, binding) in items {
        if pf.imports.len() >= MAX_IMPORTS_PER_FILE {
            pf.truncated = true;
            break;
        }
        pf.imports.push(ImportStmt { module, start_line, end_line, bindings: vec![binding] });
    }
}

fn impl_target_name(header: &str) -> Option<String> {
    let b = header.as_bytes();
    let mut i = skip_hspace(b, 0);
    if i + 4 <= b.len() && &b[i..i + 4] == b"impl" && (i + 4 == b.len() || !is_ident_cont(b[i + 4])) {
        i += 4;
    } else {
        return None;
    }
    i = skip_hspace(b, i);
    i = skip_angle_brackets(b, i);
    i = skip_hspace(b, i);
    // find top-level `for`
    let mut depth = 0i32;
    let mut for_pos: Option<usize> = None;
    let mut j = i;
    while j < b.len() {
        match b[j] {
            b'<' => depth += 1,
            b'>' => depth -= 1,
            b'{' => break,
            _ => {
                if depth == 0 && b[j] == b'f' && j + 3 <= b.len() && &b[j..j + 3] == b"for" && (j == 0 || !is_ident_cont(b[j - 1])) && (j + 3 == b.len() || !is_ident_cont(b[j + 3])) {
                    for_pos = Some(j + 3);
                    break;
                }
            }
        }
        j += 1;
    }
    let start = for_pos.unwrap_or(i);
    // first identifier of the implementing type (skip &, mut, lifetimes, paths)
    let mut k = start;
    let mut depth_angle = 0i32;
    while k < b.len() {
        let c = b[k];
        match c {
            b'<' => depth_angle += 1,
            b'>' => {
                if depth_angle > 0 {
                    depth_angle -= 1;
                }
            }
            b'{' => break,
            b'\'' => {
                // lifetime: skip ident
                k += 1;
                while k < b.len() && is_ident_cont(b[k]) {
                    k += 1;
                }
                continue;
            }
            _ => {}
        }
        if depth_angle == 0 && is_ident_start(c) {
            let j = ident_end(b, k);
            let w = &header[k..j];
            if matches!(w, "mut" | "dyn" | "where" | "impl" | "const" | "unsafe" | "for") {
                k = j;
                continue;
            }
            // For paths take the last segment: check if followed by :: ident
            if j + 1 < b.len() && b[j] == b':' && b[j + 1] == b':' {
                k = j + 2;
                continue;
            }
            return Some(w.to_string());
        }
        k += 1;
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
        let sep_len = if k >= 2 && b[k - 2] == b':' && b[k - 1] == b':' {
            2
        } else if k >= 1 && b[k - 1] == b'.' {
            1
        } else {
            break;
        };
        let mut e = k - sep_len;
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
    Some(segs.join("::"))
}

fn extract_calls(ctx: &Ctx, pf: &mut ParsedFile) {
    let b = ctx.masked.as_bytes();
    let n = b.len();
    let mut headers: Vec<(u32, u32)> = pf.defs.iter().map(|d| (d.header_line, d.header_col)).collect();
    headers.sort_unstable();
    let mut i = 0usize;
    while i < n {
        if is_ident_start(b[i]) && (i == 0 || !is_ident_cont(b[i - 1])) {
            let (name, j) = rust_ident(ctx.masked, i);
            if !name.is_empty() && !KEYWORDS.contains(&name) {
                let k = skip_hspace(b, j);
                let mut is_call = false;
                if k < n && b[k] == b'(' {
                    is_call = true;
                } else if k + 2 < n && b[k] == b':' && b[k + 1] == b':' {
                    // turbofish name::<...>(
                    let mut m = skip_hspace(b, k + 2);
                    if m < n && b[m] == b'<' {
                        m = skip_angle_brackets(b, m);
                        m = skip_hspace(b, m);
                        if m < n && b[m] == b'(' {
                            is_call = true;
                        }
                    }
                }
                if is_call {
                    let line = ctx.line_at(i);
                    let line_start = ctx.li.start((line - 1) as usize);
                    let col = (i - line_start) as u32;
                    let line_text = ctx.line((line - 1) as usize).trim_start();
                    let is_attr_line = line_text.starts_with("#[") || line_text.starts_with("#![");
                    let pw = prev_word(&ctx.masked[..i + name.len()], i);
                    if !is_attr_line && headers.binary_search(&(line, col)).is_err() && pw != "fn" && pw != "macro_rules" {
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
            }
            i = j;
        } else {
            i += 1;
        }
    }
}

pub(crate) fn parse(path: &str, ctx: &Ctx) -> ParsedFile {
    let mut pf = ParsedFile::new(Lang::Rust);
    let n = ctx.li.len();
    let depths = depth_per_line(ctx.masked, ctx.li);
    let mut scopes: Vec<Scope> = Vec::new();
    let mut attrs = PendingAttrs { lines: Vec::new() };
    let file_test = path_is_test(path);
    let mut i = 0usize;
    while i < n {
        let ms = ctx.line(i);
        let line_abs_start = ctx.li.start(i);
        // pop finished scopes
        while let Some(s) = scopes.last() {
            if s.close < line_abs_start {
                scopes.pop();
            } else {
                break;
            }
        }
        let trimmed = ms.trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }
        if trimmed.starts_with("#[") {
            attrs.lines.push(trimmed.to_string());
            i += 1;
            continue;
        }
        if trimmed.starts_with("#!") {
            i += 1;
            continue;
        }
        let depth = depths[i];
        let (after_vis, had_pub) = strip_visibility(ms, 0);
        let vis_off = ms.len() - ms[after_vis..].len();
        let rest = &ms[after_vis..];
        let first = ident_at(rest, 0);
        let host_cfg_test = scopes.iter().any(|s| s.cfg_test && s.close >= line_abs_start);
        let host_qual = scopes.iter().rev().find(|s| s.close >= line_abs_start && s.body_depth == depth && matches!(s.kind, ScopeKind::Impl | ScopeKind::Trait)).map(|s| (s.name.clone(), s.kind));

        // use
        if first == "use" {
            let rest_after = &rest[3..];
            if !rest_after.is_empty() && rest_after.as_bytes()[0].is_ascii_whitespace() {
                let mut text = String::new();
                let mut j = i;
                let end_idx;
                loop {
                    let t = ctx.line(j);
                    let start_col = if j == i { vis_off + 3 } else { 0 };
                    let seg = &t[start_col.min(t.len())..];
                    text.push_str(seg);
                    text.push(' ');
                    if seg.contains(';') {
                        end_idx = j;
                        break;
                    }
                    if j + 1 < n && j - i < 24 {
                        j += 1;
                        continue;
                    }
                    end_idx = j;
                    break;
                }
                if let Some(semi) = text.find(';') {
                    text.truncate(semi);
                }
                let items = parse_use_tree(&text);
                add_imports(&mut pf, items, (i + 1) as u32, (end_idx + 1) as u32);
                attrs.clear();
                i = end_idx + 1;
                continue;
            }
        }
        // mod
        if first == "mod" && rest[3..].starts_with(|c: char| c.is_whitespace()) {
            let after = &rest[3..];
            let lead = after.len() - after.trim_start().len();
            let name = ident_at(after.trim_start(), 0);
            if !name.is_empty() {
                let name_col = vis_off + 3 + lead;
                let after_name = &after[lead + name.len()..];
                let t = after_name.trim_start();
                let is_inline = t.starts_with('{');
                let header_line = (i + 1) as u32;
                if is_inline {
                    let brace_off = after_name.find('{').map(|x| after_name[..x].len()).unwrap_or(0);
                    let open_abs = ctx.abs(i, vis_off + 3 + lead + name.len() + brace_off);
                    if let Some(close_abs) = ctx.close(open_abs) {
                        let end_line = ctx.line_at(close_abs);
                        let mut d = Def::new(name, None, DefKind::Module, header_line, end_line, header_line, name_col as u32);
                        d.exported = had_pub;
                        add_def(&mut pf, d);
                        let cfg = attrs.has_cfg_test() || host_cfg_test;
                        scopes.push(Scope { close: close_abs, name: name.to_string(), body_depth: depth + 1, kind: ScopeKind::Module, cfg_test: cfg });
                    }
                } else if t.starts_with(';') {
                    let mut d = Def::new(name, None, DefKind::Module, header_line, header_line, header_line, name_col as u32);
                    d.exported = had_pub;
                    add_def(&mut pf, d);
                    add_imports(
                        &mut pf,
                        vec![("mod:".to_string() + name, ImportBinding { local: name.to_string(), original: "__module__".to_string(), kind: ImportKind::Namespace })],
                        header_line,
                        header_line,
                    );
                }
                attrs.clear();
                i += 1;
                continue;
            }
        }
        // impl (optionally unsafe impl)
        {
            let maybe_impl = if first == "impl" {
                Some(vis_off)
            } else if first == "unsafe" {
                let q = skip_hspace(ms.as_bytes(), after_vis + 6);
                if ident_at(ms, q) == "impl" { Some(q) } else { None }
            } else {
                None
            };
            if let Some(impl_off) = maybe_impl {
                let open_abs = {
                    let b = ms.as_bytes();
                    let mut p = impl_off + 4;
                    let mut found = None;
                    while p < ms.len() {
                        if b[p] == b'{' {
                            // skip braces that belong to const generic defaults? very rare
                            found = Some(ctx.abs(i, p));
                            break;
                        }
                        p += 1;
                    }
                    found
                };
                if let Some(open_abs) = open_abs {
                    if let Some(close_abs) = ctx.close(open_abs) {
                        let header = &ms[impl_off..];
                        let name = impl_target_name(header).unwrap_or_else(|| "impl".to_string());
                        let cfg = attrs.has_cfg_test() || host_cfg_test;
                        scopes.push(Scope { close: close_abs, name, body_depth: depth + 1, kind: ScopeKind::Impl, cfg_test: cfg });
                    }
                }
                attrs.clear();
                // The impl header line itself does not contain fn on the same line normally; continue.
                i += 1;
                continue;
            }
        }
        // trait definition
        if first == "trait" && rest[5..].starts_with(|c: char| c.is_whitespace()) {
            let after = &rest[5..];
            let lead = after.len() - after.trim_start().len();
            let name = ident_at(after.trim_start(), 0);
            if !name.is_empty() {
                let name_col = vis_off + 5 + lead;
                // find opening brace outside generics
                let b = ms.as_bytes();
                let mut p = vis_off + 5 + lead + name.len();
                let mut angle = 0i32;
                while p < b.len() {
                    match b[p] {
                        b'<' => angle += 1,
                        b'>' => angle -= 1,
                        b'{' if angle <= 0 => break,
                        _ => {}
                    }
                    p += 1;
                }
                let header_line = (i + 1) as u32;
                if p < b.len() && b[p] == b'{' {
                    let open_abs = ctx.abs(i, p);
                    if let Some(close_abs) = ctx.close(open_abs) {
                        let end_line = ctx.line_at(close_abs);
                        let mut d = Def::new(name, None, DefKind::Trait, header_line, end_line, header_line, name_col as u32);
                        d.exported = had_pub;
                        add_def(&mut pf, d);
                        let cfg = attrs.has_cfg_test() || host_cfg_test;
                        scopes.push(Scope { close: close_abs, name: name.to_string(), body_depth: depth + 1, kind: ScopeKind::Trait, cfg_test: cfg });
                    }
                }
                attrs.clear();
                i += 1;
                continue;
            }
        }
        // fn item
        if let Some(fn_col) = fn_keyword_col(ms, after_vis) {
            let b = ms.as_bytes();
            let mut p = skip_hspace(b, fn_col + 2);
            let raw_name_col = p;
            let (name, name_end) = rust_ident(ms, p);
            if name.is_empty() {
                attrs.clear();
                i += 1;
                continue;
            }
            let header_col = raw_name_col;
            p = skip_hspace(b, name_end);
            p = skip_angle_brackets(b, p);
            p = skip_hspace(b, p);
            let header_line = (i + 1) as u32;
            let mut end_line = header_line;
            let mut has_body = false;
            if p < b.len() && b[p] == b'(' {
                let open_abs = ctx.abs(i, p);
                if let Some(close_abs) = ctx.close(open_abs) {
                    if let Some(body_open) = find_body_brace(ctx, close_abs + 1, 4000) {
                        if let Some(body_close) = ctx.close(body_open) {
                            has_body = true;
                            end_line = ctx.line_at(body_close);
                        }
                    }
                }
            }
            let in_trait_body = host_qual.as_ref().map(|(_, k)| *k == ScopeKind::Trait).unwrap_or(false) && host_qual.is_some();
            if has_body || in_trait_body {
                let (qual, kind) = match &host_qual {
                    Some((q, _)) => (Some(q.clone()), DefKind::Method),
                    None => (None, DefKind::Function),
                };
                let mut d = Def::new(name, qual, kind, header_line, if has_body { end_line } else { header_line }, header_line, header_col as u32);
                d.exported = had_pub;
                let attr_test = attrs.has_test() || attrs.has_cfg_test();
                d.is_test = attr_test || host_cfg_test || (file_test && name.starts_with("test_"));
                add_def(&mut pf, d);
            }
            attrs.clear();
            i += 1;
            continue;
        }
        // struct / union / enum
        if matches!(first, "struct" | "union" | "enum") && rest[first.len()..].starts_with(|c: char| c.is_whitespace()) {
            let after = &rest[first.len()..];
            let lead = after.len() - after.trim_start().len();
            let name = ident_at(after.trim_start(), 0);
            if !name.is_empty() {
                let name_col = vis_off + first.len() + lead;
                let b = ms.as_bytes();
                let mut p = vis_off + first.len() + lead + name.len();
                let mut angle = 0i32;
                let mut open: Option<usize> = None;
                let mut semi = false;
                while p < b.len() {
                    match b[p] {
                        b'<' => angle += 1,
                        b'>' => angle -= 1,
                        b'{' if angle <= 0 => {
                            open = Some(p);
                            break;
                        }
                        b';' if angle <= 0 => {
                            semi = true;
                            break;
                        }
                        _ => {}
                    }
                    p += 1;
                }
                let header_line = (i + 1) as u32;
                let kind = if first == "enum" { DefKind::Enum } else { DefKind::Struct };
                let end_line = if let Some(op) = open {
                    let abs = ctx.abs(i, op);
                    ctx.line_at(ctx.close(abs).unwrap_or(abs))
                } else if semi {
                    header_line
                } else {
                    statement_end_line(ctx, ctx.li.start(i), 10)
                };
                let mut d = Def::new(name, None, kind, header_line, end_line, header_line, name_col as u32);
                d.exported = had_pub;
                add_def(&mut pf, d);
                attrs.clear();
                i += 1;
                continue;
            }
        }
        // type alias
        if first == "type" && rest[4..].starts_with(|c: char| c.is_whitespace()) {
            let after = &rest[4..];
            let lead = after.len() - after.trim_start().len();
            let name = ident_at(after.trim_start(), 0);
            if !name.is_empty() {
                let name_col = vis_off + 4 + lead;
                let end_line = statement_end_line(ctx, ctx.li.start(i), 30);
                let mut d = Def::new(name, None, DefKind::Type, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
                d.exported = had_pub;
                add_def(&mut pf, d);
                attrs.clear();
                i += 1;
                continue;
            }
        }
        // const / static
        if (first == "const" || first == "static") && rest[first.len()..].starts_with(|c: char| c.is_whitespace()) {
            let after = &rest[first.len()..];
            let lead = after.len() - after.trim_start().len();
            let mut q = lead;
            let mut nm = ident_at(after, q);
            if nm.is_empty() {
                attrs.clear();
                i += 1;
                continue;
            }
            let mut name_col = vis_off + first.len() + q;
            if nm == "mut" {
                q = skip_hspace(after.as_bytes(), q + 3);
                nm = ident_at(after, q);
                name_col = vis_off + first.len() + q;
            }
            if !nm.is_empty() {
                let end_line = statement_end_line(ctx, ctx.li.start(i), 60);
                let mut d = Def::new(nm, None, DefKind::Constant, (i + 1) as u32, end_line, (i + 1) as u32, name_col as u32);
                d.exported = had_pub;
                add_def(&mut pf, d);
                attrs.clear();
                i += 1;
                continue;
            }
        }
        // macro_rules! name { ... }
        if first == "macro_rules" {
            let b = ms.as_bytes();
            let mut p = skip_hspace(b, vis_off + first.len());
            if p < b.len() && b[p] == b'!' {
                p = skip_hspace(b, p + 1);
                let name = ident_at(ms, p);
                if !name.is_empty() {
                    let name_col = p;
                    let mut open = None;
                    let mut q = p + name.len();
                    while q < b.len() {
                        if b[q] == b'{' || b[q] == b'(' {
                            open = Some(q);
                            break;
                        }
                        q += 1;
                    }
                    let header_line = (i + 1) as u32;
                    let end_line = if let Some(op) = open {
                        let abs = ctx.abs(i, op);
                        ctx.line_at(ctx.close(abs).unwrap_or(abs))
                    } else {
                        header_line
                    };
                    let d = Def::new(name, None, DefKind::Macro, header_line, end_line, header_line, name_col as u32);
                    add_def(&mut pf, d);
                    attrs.clear();
                    i += 1;
                    continue;
                }
            }
        }
        // extern crate ...
        if first == "extern" {
            attrs.clear();
            i += 1;
            continue;
        }
        // Unknown non-attribute code line inside/outside items.
        attrs.clear();
        i += 1;
    }
    extract_calls(ctx, &mut pf);
    pf
}