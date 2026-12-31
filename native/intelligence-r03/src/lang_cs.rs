//! C# structural parser: namespaces, types, members, imports, calls and typed-variable hints.

use std::collections::BTreeSet;

use crate::lexer::Lang;
use crate::model::*;
use crate::parse::*;

const MODIFIERS: &[&str] = &[
    "public", "private", "protected", "internal", "static", "async", "virtual", "override",
    "abstract", "sealed", "partial", "new", "unsafe", "extern", "readonly", "const", "volatile",
    "required", "file", "ref", "out", "in", "params", "this", "scoped",
];

const TEST_ATTRS: &[&str] = &["Test", "Fact", "Theory", "TestMethod", "DataTestMethod"];

const BAD_METHOD_PREFIX: &[&str] = &[
    "if", "for", "foreach", "while", "switch", "catch", "using", "lock", "return", "throw", "new",
    "await", "else", "do", "try", "fixed", "checked", "unchecked", "delegate", "event", "operator",
    "class", "struct", "interface", "enum", "record", "namespace", "where", "yield", "base", "this",
    "implicit", "explicit", "sizeof", "typeof", "nameof", "stackalloc", "is", "as", "when", "with",
    "init", "get", "set", "add", "remove", "alias", "global", "extern",
];

const CS_KEYWORDS: &[&str] = &[
    "abstract", "as", "base", "bool", "break", "byte", "case", "catch", "char", "checked", "class",
    "const", "continue", "decimal", "default", "delegate", "do", "double", "else", "enum", "event",
    "explicit", "extern", "false", "finally", "fixed", "float", "for", "foreach", "goto", "if",
    "implicit", "in", "int", "interface", "internal", "is", "lock", "long", "namespace", "new",
    "null", "object", "operator", "out", "override", "params", "private", "protected", "public",
    "readonly", "ref", "return", "sbyte", "sealed", "short", "sizeof", "stackalloc", "static",
    "string", "struct", "switch", "this", "throw", "true", "try", "typeof", "uint", "ulong",
    "unchecked", "unsafe", "ushort", "using", "virtual", "void", "volatile", "while", "await",
    "yield", "var", "dynamic", "nameof", "when", "async", "partial", "record", "init", "with",
    "and", "or", "not", "required", "file", "scoped", "nint", "nuint", "global",
    "__arglist", "__makeref", "__reftype", "__refvalue",
];

const CS_BUILTIN_TYPES: &[&str] = &[
    "bool", "byte", "sbyte", "char", "decimal", "double", "float", "int", "uint", "long", "ulong",
    "short", "ushort", "object", "string", "void", "var", "dynamic", "nint", "nuint",
];

/// True when `base` can be a C# type name (builtin type keywords like int,
/// decimal or string are valid types; control/declaration keywords are not).
fn valid_cs_type(base: &str) -> bool {
    let first = base.split('.').next().unwrap_or(base);
    !matches!(
        first,
        "if" | "for" | "foreach" | "while" | "switch" | "catch" | "using" | "lock" | "return"
            | "throw" | "new" | "await" | "else" | "do" | "try" | "fixed" | "checked"
            | "unchecked" | "delegate" | "event" | "class" | "struct" | "interface" | "enum"
            | "record" | "namespace" | "where" | "yield" | "base" | "this" | "operator"
            | "implicit" | "explicit" | "sizeof" | "typeof" | "nameof" | "stackalloc" | "is"
            | "as" | "when" | "with" | "init" | "get" | "set" | "add" | "remove" | "alias"
            | "global" | "extern" | "public" | "private" | "protected" | "internal" | "static"
            | "readonly" | "const" | "volatile" | "virtual" | "override" | "abstract" | "sealed"
            | "partial" | "async" | "unsafe" | "required" | "file" | "ref" | "out" | "in"
            | "params" | "scoped" | "null" | "true" | "false" | "void" | "var" | "dynamic"
    )
}

struct CsNsScope {
    full: String,
    close_line: u32,
}

struct CsTypeScope {
    name: String,
    full_qual: String,
    close_line: u32,
}

fn add_def(pf: &mut ParsedFile, d: Def) {
    if pf.defs.len() < MAX_DEFS_PER_FILE {
        pf.defs.push(d);
    } else {
        pf.truncated = true;
    }
}

fn push_typed(typed: &mut Vec<(String, String)>, name: &str, ty: &str) {
    if name.is_empty() || ty.is_empty() || name.len() > 64 || ty.len() > 64 {
        return;
    }
    if CS_BUILTIN_TYPES.contains(&ty) || CS_KEYWORDS.contains(&name) || CS_KEYWORDS.contains(&ty) {
        return;
    }
    if !name.chars().next().map(|c| c.is_alphabetic() || c == '_').unwrap_or(false) {
        return;
    }
    if !typed.iter().any(|(n, t)| n == name && t == ty) {
        typed.push((name.to_string(), ty.to_string()));
    }
    // Qualified type names also yield a simple-name fallback hint (Billing.Helper -> Helper).
    let simple = if ty.contains('.') { ty.rsplit('.').next().unwrap_or(ty) } else { ty.rsplit("::").next().unwrap_or(ty) };
    if simple != ty
        && !simple.is_empty()
        && !CS_BUILTIN_TYPES.contains(&simple)
        && !CS_KEYWORDS.contains(&simple)
        && !typed.iter().any(|(n, t)| n == name && t == simple)
    {
        typed.push((name.to_string(), simple.to_string()));
    }
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b >= 0x80
}

fn word_at(s: &str, pos: usize) -> &str {
    let b = s.as_bytes();
    if pos >= b.len() || !(b[pos].is_ascii_alphabetic() || b[pos] == b'_' || b[pos] >= 0x80) {
        return "";
    }
    let mut j = pos + 1;
    while j < b.len() && is_ident_byte(b[j]) {
        j += 1;
    }
    &s[pos..j]
}

fn skip_modifiers(ms: &str, mut p: usize) -> usize {
    let b = ms.as_bytes();
    loop {
        p = skip_hspace(b, p);
        let w = word_at(ms, p);
        if !w.is_empty() && MODIFIERS.contains(&w) {
            p += w.len();
            continue;
        }
        break;
    }
    p
}

fn cs_path_is_test(path: &str) -> bool {
    if path_is_test(path) {
        return true;
    }
    let file = path.rsplit(|c| c == '/' || c == '\\').next().unwrap_or(path);
    let stem = file.rsplit_once('.').map(|(s, _)| s).unwrap_or(file);
    stem.ends_with("Test")
        || stem.ends_with("Tests")
        || stem.ends_with("_test")
        || stem.ends_with("_tests")
        || stem.ends_with(".test")
        || stem.ends_with(".tests")
        || stem.starts_with("Test")
}

/// True when a C# attribute section body (text between [ and ]) names one of the
/// recognized test attributes, including qualified forms such as Xunit.Fact.
fn cs_attrs_have_test(inner: &str) -> bool {
    let b = inner.as_bytes();
    let mut depth = 0i32;
    let mut seg_start = 0usize;
    let check = |seg: &str| -> bool {
        let mut s = seg.trim();
        if let Some(c) = s.find(':') {
            if s[..c].chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_') {
                s = s[c + 1..].trim_start();
            }
        }
        let sb = s.as_bytes();
        let mut j = 0usize;
        while j < sb.len() && !matches!(sb[j], b'(' | b' ' | b'\t') {
            j += 1;
        }
        let name = &s[..j];
        let last = name.rsplit('.').next().unwrap_or("");
        TEST_ATTRS.contains(&last)
    };
    let mut i = 0usize;
    while i < b.len() {
        match b[i] {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => depth -= 1,
            b',' if depth <= 0 => {
                if check(&inner[seg_start..i]) {
                    return true;
                }
                seg_start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    check(&inner[seg_start..])
}

/// Parse a qualified type name at `pos` in `s`: `A.B.C`, `A::B`, optional generic
/// argument list `<...>`, then suffix loop of `?`, `*`, `[]`/`[,]`. Returns the
/// base qualified name (no generic args, no suffixes) and the end byte offset.
fn parse_type_expr(s: &str, pos: usize) -> Option<(String, usize)> {
    let b = s.as_bytes();
    let mut p = skip_hspace(b, pos);
    let first = word_at(s, p);
    if first.is_empty() {
        return None;
    }
    let mut base = String::from(first);
    p += first.len();
    loop {
        let q = skip_hspace(b, p);
        let sep = if q + 1 < b.len() && b[q] == b':' && b[q + 1] == b':' {
            2
        } else if q < b.len() && b[q] == b'.' {
            1
        } else {
            break;
        };
        let nq = q + sep;
        let nxt = word_at(s, nq);
        if nxt.is_empty() {
            break;
        }
        base.push_str(if sep == 2 { "::" } else { "." });
        base.push_str(nxt);
        p = nq + nxt.len();
    }
    let q = skip_hspace(b, p);
    if q < b.len() && b[q] == b'<' {
        let mut depth = 0i32;
        let mut k = q;
        let limit = (q + 512).min(b.len());
        let mut ok = false;
        while k < limit {
            match b[k] {
                b'<' => depth += 1,
                b'>' => {
                    depth -= 1;
                    if depth == 0 {
                        ok = true;
                        k += 1;
                        break;
                    }
                }
                b';' | b'{' | b'}' | b'=' | b'(' | b')' if depth == 0 => break,
                _ => {}
            }
            k += 1;
        }
        if ok {
            p = k;
        }
    }
    loop {
        let k = skip_hspace(b, p);
        if k >= b.len() {
            break;
        }
        match b[k] {
            b'?' | b'*' => p = k + 1,
            b'[' => {
                let mut m = k + 1;
                while m < b.len() && (b[m] == b',' || b[m] == b' ' || b[m] == b'\t') {
                    m += 1;
                }
                if m < b.len() && b[m] == b']' {
                    p = m + 1;
                } else {
                    break;
                }
            }
            _ => break,
        }
    }
    Some((base, p))
}

/// Collect `name -> type` hints from a parameter list between two absolute parens.
fn collect_params(ctx: &Ctx, open_abs: usize, close_abs: usize, typed: &mut Vec<(String, String)>) {
    if close_abs <= open_abs + 1 || close_abs > ctx.masked.len() {
        return;
    }
    let inner = &ctx.masked[open_abs + 1..close_abs];
    let b = inner.as_bytes();
    let mut depth = 0i32;
    let mut angle = 0i32;
    let mut seg_start = 0usize;
    let mut parts: Vec<&str> = Vec::new();
    let mut i = 0usize;
    while i < b.len() {
        match b[i] {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => depth -= 1,
            b'<' => angle += 1,
            b'>' => {
                if angle > 0 {
                    angle -= 1;
                }
            }
            b',' if depth <= 0 && angle <= 0 => {
                parts.push(&inner[seg_start..i]);
                seg_start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    parts.push(&inner[seg_start..]);
    for part in parts {
        let mut t = part.trim_start();
        loop {
            let t2 = t.trim_start();
            if t2.starts_with('[') {
                if let Some(end) = t2.find(']') {
                    t = t2[end + 1..].trim_start();
                    continue;
                }
            }
            t = t2;
            break;
        }
        loop {
            let w = word_at(t, 0);
            if !w.is_empty() && matches!(w, "ref" | "out" | "in" | "params" | "this" | "scoped" | "readonly") {
                t = t[w.len()..].trim_start();
                continue;
            }
            break;
        }
        if t.is_empty() {
            continue;
        }
        let (base_ty, end) = match parse_type_expr(t, 0) {
            Some(v) => v,
            None => continue,
        };
        let rest = t[end..].trim_start();
        let name = word_at(rest, 0);
        if name.is_empty() {
            continue;
        }
        let after = rest[name.len()..].trim_start();
        if after.is_empty() || after.starts_with('=') || after.starts_with(',') {
            push_typed(typed, name, &base_ty);
        }
    }
}

/// Find the first significant declaration marker at or after `start`: '(', '{',
/// '=>' (returned as b'>'), '=' or ';'.
fn first_sig(ms: &str, start: usize) -> Option<(u8, usize)> {
    let b = ms.as_bytes();
    let mut i = start.min(b.len());
    let mut paren = 0i32;
    let mut bracket = 0i32;
    let mut angle = 0i32;
    while i < b.len() {
        let c = b[i];
        match c {
            b'<' => {
                angle += 1;
                i += 1;
            }
            b'>' => {
                if angle > 0 {
                    angle -= 1;
                }
                i += 1;
            }
            b'(' if angle <= 0 => {
                if paren == 0 && bracket == 0 {
                    return Some((b'(', i));
                }
                paren += 1;
                i += 1;
            }
            b')' => {
                if paren > 0 {
                    paren -= 1;
                }
                i += 1;
            }
            b'[' => {
                bracket += 1;
                i += 1;
            }
            b']' => {
                if bracket > 0 {
                    bracket -= 1;
                }
                i += 1;
            }
            b'{' if paren == 0 && bracket == 0 && angle <= 0 => return Some((b'{', i)),
            b';' if paren == 0 && bracket == 0 => return Some((b';', i)),
            b'=' if paren == 0 && bracket == 0 && angle <= 0 => {
                if i + 1 < b.len() && b[i + 1] == b'>' {
                    return Some((b'>', i));
                }
                if i + 1 < b.len() && b[i + 1] == b'=' {
                    i += 2;
                    continue;
                }
                return Some((b'=', i));
            }
            _ => i += 1,
        }
    }
    None
}

/// Extract the declared callable name immediately before an opening paren at
/// `op`, allowing a generic parameter list `Name<T>(`.
fn callable_name_before(ms: &str, start: usize, op: usize) -> Option<(String, usize)> {
    let b = ms.as_bytes();
    let mut e = op;
    while e > start && (b[e - 1] == b' ' || b[e - 1] == b'\t') {
        e -= 1;
    }
    if e <= start {
        return None;
    }
    if b[e - 1] == b'>' {
        let mut depth = 0i32;
        let mut k = e - 1;
        let mut found = None;
        loop {
            if b[k] == b'>' {
                depth += 1;
            } else if b[k] == b'<' {
                depth -= 1;
                if depth == 0 {
                    found = Some(k);
                    break;
                }
            }
            if k == start {
                break;
            }
            k -= 1;
        }
        let lt = found?;
        e = lt;
        while e > start && (b[e - 1] == b' ' || b[e - 1] == b'\t') {
            e -= 1;
        }
    }
    let end = e;
    while e > start && is_ident_byte(b[e - 1]) {
        e -= 1;
    }
    if e >= end || !(b[e].is_ascii_alphabetic() || b[e] == b'_' || b[e] >= 0x80) {
        return None;
    }
    Some((ms[e..end].to_string(), e))
}

fn has_bad_word(prefix: &str) -> bool {
    let b = prefix.as_bytes();
    let mut i = 0usize;
    while i < b.len() {
        if b[i].is_ascii_alphabetic() || b[i] == b'_' {
            let mut j = i + 1;
            while j < b.len() && is_ident_byte(b[j]) {
                j += 1;
            }
            if BAD_METHOD_PREFIX.contains(&&prefix[i..j]) {
                return true;
            }
            i = j;
        } else {
            i += 1;
        }
    }
    false
}

fn find_word_from(s: &str, word: &str, from: usize) -> Option<usize> {
    let b = s.as_bytes();
    let w = word.as_bytes();
    let mut i = from.min(b.len());
    while i + w.len() <= b.len() {
        if &b[i..i + w.len()] == w
            && (i == 0 || !is_ident_byte(b[i - 1]))
            && (i + w.len() == b.len() || !is_ident_byte(b[i + w.len()]))
        {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn find_word_ms(s: &str, word: &str) -> Option<usize> {
    find_word_from(s, word, 0)
}

/// Collect typed-variable hints from declarations, assignments and new expressions.
fn scan_typed_vars(ctx: &Ctx, typed: &mut Vec<(String, String)>) {
    let n = ctx.li.len();
    for li in 0..n {
        let ms = ctx.line(li);
        let b = ms.as_bytes();
        let mut pos = skip_hspace(b, 0);
        if pos >= b.len() || b[pos] == b'#' {
            continue;
        }
        loop {
            let p = skip_hspace(b, pos);
            if p < b.len() && b[p] == b'[' {
                let open_abs = ctx.abs(li, p);
                if let Some(close_abs) = ctx.close(open_abs) {
                    if ctx.line_at(close_abs) == (li + 1) as u32 {
                        pos = (close_abs - ctx.li.start(li)) + 1;
                        continue;
                    }
                }
            }
            break;
        }
        if pos >= b.len() {
            continue;
        }
        let s = &ms[pos..];
        // 1) explicit declarations at line start and after one-line block separators
        scan_cs_decl_segment(s, typed);
        {
            let mut q = pos;
            while q < b.len() {
                if matches!(b[q], b'{' | b'}' | b';') {
                    let nq = skip_hspace(b, q + 1);
                    if nq > q + 1 && nq < b.len() {
                        scan_cs_decl_segment(&ms[nq..], typed);
                    }
                }
                q += 1;
            }
        }
        // 2) foreach (Type name in ...) / catch (Type name)
        let kw_at = match (find_word_ms(ms, "foreach"), find_word_ms(ms, "catch")) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        if let Some(kw) = kw_at {
            let tail = &ms[kw..];
            if let Some(op) = tail.find('(') {
                let inner = tail[op + 1..].trim_start();
                if let Some((base_ty, end)) = parse_type_expr(inner, 0) {
                    let rest = inner[end..].trim_start();
                    let name = word_at(rest, 0);
                    if !name.is_empty() {
                        let after = rest[name.len()..].trim_start();
                        if after.is_empty() || after.starts_with(')') || after.starts_with("in ") || after.starts_with("in\t") {
                            push_typed(typed, name, &base_ty);
                        }
                    }
                }
            }
        }
        // 3) assignments / initializers with `new Type(` / `new Type {` / `new Type[`
        let mut search = 0usize;
        while let Some(idx) = find_word_from(ms, "new", search) {
            search = idx + 3;
            let after_new = skip_hspace(b, idx + 3);
            if after_new >= b.len() || !(b[after_new].is_ascii_alphabetic() || b[after_new] == b'_') {
                continue;
            }
            let (base_ty, _end) = match parse_type_expr(ms, after_new) {
                Some(v) => v,
                None => continue,
            };
            if !valid_cs_type(&base_ty) {
                continue;
            }
            let mut k = idx;
            while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') {
                k -= 1;
            }
            let mut eq = None;
            let mut m = k;
            while m > 0 {
                let c = b[m - 1];
                if c == b'=' {
                    let prev = if m >= 2 { b[m - 2] } else { 0 };
                    let next = if m < b.len() { b[m] } else { 0 };
                    if prev != b'=' && prev != b'!' && prev != b'<' && prev != b'>' && next != b'=' && next != b'>' {
                        eq = Some(m - 1);
                    }
                    break;
                }
                if !(is_ident_byte(c) || c == b' ' || c == b'\t' || c == b'.') {
                    break;
                }
                m -= 1;
            }
            let eq = match eq {
                Some(e) => e,
                None => continue,
            };
            let mut lhs_end = eq;
            while lhs_end > 0 && (b[lhs_end - 1] == b' ' || b[lhs_end - 1] == b'\t') {
                lhs_end -= 1;
            }
            let mut lhs_start = lhs_end;
            while lhs_start > 0 && is_ident_byte(b[lhs_start - 1]) {
                lhs_start -= 1;
            }
            if lhs_start >= lhs_end {
                continue;
            }
            let lhs = &ms[lhs_start..lhs_end];
            if CS_KEYWORDS.contains(&lhs) || MODIFIERS.contains(&lhs) {
                continue;
            }
            push_typed(typed, lhs, &base_ty);
        }
    }
}

/// Try to read one explicit variable declaration at the start of `s`.
fn scan_cs_decl_segment(s: &str, typed: &mut Vec<(String, String)>) {
    let p2 = skip_modifiers(s, 0);
    let first = word_at(s, p2);
    let bad_lead = matches!(
        first,
        "if" | "for" | "foreach" | "while" | "switch" | "catch" | "using" | "lock" | "return"
            | "throw" | "new" | "await" | "else" | "do" | "try" | "fixed" | "checked"
            | "unchecked" | "yield" | "case" | "goto" | "namespace" | "class" | "struct"
            | "interface" | "enum" | "record" | "delegate" | "event" | "where" | "break"
            | "continue" | "default" | "stackalloc" | "sizeof" | "typeof" | "nameof" | "is"
            | "as" | "when" | "with"
    );
    if bad_lead || first == "var" || first.is_empty() {
        return;
    }
    if let Some((base_ty, end)) = parse_type_expr(s, p2) {
        if !valid_cs_type(&base_ty) {
            return;
        }
        let rest = s[end..].trim_start();
        let name = word_at(rest, 0);
        if name.is_empty() || MODIFIERS.contains(&name) {
            return;
        }
        let after = rest[name.len()..].trim_start();
        let ok_end = after.is_empty()
            || after.starts_with('=')
            || after.starts_with(';')
            || after.starts_with(',')
            || after.starts_with('{')
            || after.starts_with(')')
            || after.starts_with("in ")
            || after.starts_with("in\t")
            || after == "in";
        if ok_end {
            push_typed(typed, name, &base_ty);
        }
    }
}

/// Receiver chain before an identifier: `a.b.Method`, `a?.b.Method`, `a!.Method`,
/// `obj.Get<T>().Method`. Returns segments joined with '.'.
fn cs_receiver_chain(masked: &str, ident_start: usize) -> Option<String> {
    let b = masked.as_bytes();
    let mut i = ident_start;
    let mut segs: Vec<&str> = Vec::new();
    loop {
        let mut k = i;
        while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') {
            k -= 1;
        }
        if k == 0 || b[k - 1] != b'.' {
            break;
        }
        k -= 1;
        while k > 0 && (b[k - 1] == b'?' || b[k - 1] == b'!') {
            k -= 1;
        }
        while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') {
            k -= 1;
        }
        if k > 0 && b[k - 1] == b'>' {
            match skip_angle_back(b, k) {
                Some(ns) => k = ns,
                None => break,
            }
            while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') {
                k -= 1;
            }
        }
        if k == 0 || !is_ident_byte(b[k - 1]) {
            break;
        }
        let mut s = k;
        while s > 0 && is_ident_byte(b[s - 1]) {
            s -= 1;
        }
        if !(b[s].is_ascii_alphabetic() || b[s] == b'_' || b[s] >= 0x80) {
            break;
        }
        segs.push(&masked[s..k]);
        i = s;
    }
    if segs.is_empty() {
        None
    } else {
        segs.reverse();
        Some(segs.join("."))
    }
}

/// `end_gt` is just past a '>'; finds the index of the matching '<'.
fn skip_angle_back(b: &[u8], end_gt: usize) -> Option<usize> {
    let mut depth = 0i32;
    let mut k = end_gt;
    let lower = end_gt.saturating_sub(256);
    while k > lower {
        k -= 1;
        match b[k] {
            b'>' => depth += 1,
            b'<' => {
                depth -= 1;
                if depth == 0 {
                    return Some(k);
                }
            }
            b';' | b'{' | b'}' => return None,
            _ => {}
        }
    }
    None
}

/// If `s` starts with a generic argument list at `p` ('<'), return the index just
/// past the matching '>'.
fn skip_generic_args(s: &str, p: usize) -> Option<usize> {
    let b = s.as_bytes();
    if p >= b.len() || b[p] != b'<' {
        return None;
    }
    let mut depth = 0i32;
    let mut i = p;
    let limit = (p + 160).min(b.len());
    while i < limit {
        let c = b[i];
        match c {
            b'<' => depth += 1,
            b'>' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i + 1);
                }
            }
            b' ' | b'\t' | b',' | b'.' | b'?' | b'[' | b']' | b':' => {}
            _ if is_ident_byte(c) => {}
            _ => return None,
        }
        i += 1;
    }
    None
}

/// Byte offset just past all leading attribute sections `[...]` on a line.
fn leading_attr_end_abs(ctx: &Ctx, line_idx: usize) -> usize {
    let ms = ctx.line(line_idx);
    let b = ms.as_bytes();
    let line_start = ctx.li.start(line_idx);
    let mut p = skip_hspace(b, 0);
    let mut end = line_start + p;
    loop {
        if p < b.len() && b[p] == b'[' {
            let open = line_start + p;
            if let Some(close) = ctx.close(open) {
                if ctx.line_at(close) == (line_idx + 1) as u32 {
                    end = close + 1;
                    p = skip_hspace(b, (close - line_start) + 1);
                    continue;
                }
            }
        }
        break;
    }
    end
}

fn extract_calls(ctx: &Ctx, pf: &mut ParsedFile) {
    let b = ctx.masked.as_bytes();
    let n = b.len();
    let mut headers: BTreeSet<(u32, u32)> = BTreeSet::new();
    for d in &pf.defs {
        headers.insert((d.header_line, d.header_col));
    }
    let mut i = 0usize;
    while i < n {
        let c = b[i];
        if is_ident_start(c) && (i == 0 || !is_ident_byte(b[i - 1])) {
            let j = ident_end(b, i);
            let name = &ctx.masked[i..j];
            if !CS_KEYWORDS.contains(&name) {
                let mut k = j;
                while k < n && (b[k] == b' ' || b[k] == b'\t') {
                    k += 1;
                }
                if k < n && b[k] == b'<' {
                    if let Some(after) = skip_generic_args(ctx.masked, k) {
                        k = after;
                        while k < n && (b[k] == b' ' || b[k] == b'\t') {
                            k += 1;
                        }
                    }
                }
                if k < n && b[k] == b'(' {
                    let line = ctx.line_at(i);
                    let line_idx = (line - 1) as usize;
                    let line_start = ctx.li.start(line_idx);
                    let col = (i - line_start) as u32;
                    let ms = ctx.line(line_idx);
                    let trimmed = ms.trim_start();
                    let skip_line = trimmed.starts_with('#');
                    let attr_skip = if skip_line {
                        true
                    } else {
                        i < leading_attr_end_abs(ctx, line_idx)
                    };
                    if !skip_line
                        && !attr_skip
                        && !headers.contains(&(line, col))
                        && name != "base"
                        && name != "this"
                    {
                        if pf.calls.len() >= MAX_CALLS_PER_FILE {
                            pf.truncated = true;
                            break;
                        }
                        pf.calls.push(CallSite {
                            callee: name.to_string(),
                            receiver: cs_receiver_chain(ctx.masked, i),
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

fn current_namespace(ns_file: &Option<String>, ns_stack: &[CsNsScope]) -> Option<String> {
    if let Some(s) = ns_stack.last() {
        Some(s.full.clone())
    } else {
        ns_file.clone()
    }
}

fn qual_join(base: &Option<String>, name: &str) -> String {
    match base {
        Some(b) if !b.is_empty() => format!("{}.{}", b, name),
        _ => name.to_string(),
    }
}

fn strip_leading_modifiers(s: &str) -> &str {
    let b = s.as_bytes();
    let mut p = 0usize;
    loop {
        let mut q = p;
        while q < b.len() && (b[q] == b' ' || b[q] == b'\t') {
            q += 1;
        }
        let w = word_at(s, q);
        if !w.is_empty() && MODIFIERS.contains(&w) {
            p = q + w.len();
            continue;
        }
        break;
    }
    &s[p..]
}

/// Parse a C# using directive: namespace using, using static, or alias.
/// Returns true when the line was consumed as an import.
fn parse_cs_using(pf: &mut ParsedFile, ms: &str, pos: usize, line_no: u32) -> bool {
    let b = ms.as_bytes();
    let mut q = skip_hspace(b, pos + 5);
    let mut is_static = false;
    let w = word_at(ms, q);
    if w == "static" {
        is_static = true;
        q = skip_hspace(b, q + w.len());
    }
    let (name, mut end) = match read_cs_qualified(ms, q) {
        Some(v) => v,
        None => return false,
    };
    let qq = skip_hspace(b, end);
    if qq < b.len() && b[qq] == b'=' {
        // using Alias = Target;
        let r = skip_hspace(b, qq + 1);
        let (target, tend) = match read_cs_qualified(ms, r) {
            Some(v) => v,
            None => return true,
        };
        let after = skip_hspace(b, tend);
        if after < b.len() && b[after] == b';' {
            let orig = target.rsplit('.').next().unwrap_or("").to_string();
            if pf.imports.len() < MAX_IMPORTS_PER_FILE {
                pf.imports.push(ImportStmt {
                    module: target,
                    start_line: line_no,
                    end_line: line_no,
                    bindings: vec![ImportBinding { local: name, original: orig, kind: ImportKind::Named }],
                });
            } else {
                pf.truncated = true;
            }
        }
        return true;
    }
    if qq < b.len() && b[qq] == b';' {
        // using Ns.Sub;  /  using static Ns.Type;
        end = qq;
        let _ = end;
        if pf.imports.len() < MAX_IMPORTS_PER_FILE {
            pf.imports.push(ImportStmt {
                module: name,
                start_line: line_no,
                end_line: line_no,
                bindings: vec![ImportBinding {
                    local: "*".to_string(),
                    original: if is_static { "static".to_string() } else { "*".to_string() },
                    kind: ImportKind::Glob,
                }],
            });
        } else {
            pf.truncated = true;
        }
        return true;
    }
    false
}

/// First base class name in a C# type header (`: Base<T>, IFace`), if any.
fn cs_first_base(ms: &str, from_col: usize) -> Option<String> {
    let b = ms.as_bytes();
    let mut i = from_col.min(b.len());
    let where_pos = find_word_from(ms, "where", i).unwrap_or(b.len());
    let limit = where_pos.min(b.len());
    let mut angle = 0i32;
    let mut paren = 0i32;
    while i < limit {
        match b[i] {
            b'<' => angle += 1,
            b'>' => {
                if angle > 0 {
                    angle -= 1;
                }
            }
            b'(' => paren += 1,
            b')' => paren -= 1,
            b':' if angle == 0 && paren == 0 => {
                if i + 1 < limit && b[i + 1] == b':' {
                    i += 2;
                    continue;
                }
                let rest = &ms[i + 1..limit];
                let mut a = 0i32;
                let mut seg_end = rest.len();
                for (k, &c) in rest.as_bytes().iter().enumerate() {
                    match c {
                        b'<' => a += 1,
                        b'>' => {
                            if a > 0 {
                                a -= 1;
                            }
                        }
                        b',' if a == 0 => {
                            seg_end = k;
                            break;
                        }
                        _ => {}
                    }
                }
                let mut seg = rest[..seg_end].trim();
                if let Some(p) = seg.find('(') {
                    seg = &seg[..p];
                }
                if let Some(p) = seg.find('<') {
                    seg = &seg[..p];
                }
                let seg = seg.trim();
                let last = seg.rsplit('.').next().unwrap_or(seg).trim();
                let last = last.rsplit("::").next().unwrap_or(last).trim();
                if !last.is_empty() && word_at(last, 0) == last && valid_cs_type(last) && !MODIFIERS.contains(&last) {
                    return Some(last.to_string());
                }
                return None;
            }
            b'{' | b';' if angle == 0 && paren == 0 => return None,
            _ => {}
        }
        i += 1;
    }
    None
}

fn read_cs_qualified(ms: &str, pos: usize) -> Option<(String, usize)> {
    let b = ms.as_bytes();
    let mut q = skip_hspace(b, pos);
    let first = word_at(ms, q);
    if first.is_empty() {
        return None;
    }
    let mut name = first.to_string();
    q += first.len();
    loop {
        let qq = skip_hspace(b, q);
        if qq < b.len() && b[qq] == b'.' {
            let nn = word_at(ms, qq + 1);
            if nn.is_empty() {
                break;
            }
            name.push('.');
            name.push_str(nn);
            q = qq + 1 + nn.len();
        } else {
            break;
        }
    }
    Some((name, q))
}

pub(crate) fn parse(path: &str, ctx: &Ctx) -> ParsedFile {
    let mut pf = ParsedFile::new(Lang::CSharp);
    let file_test = cs_path_is_test(path);
    let n = ctx.li.len();
    let mut ns_file: Option<String> = None;
    let mut ns_stack: Vec<CsNsScope> = Vec::new();
    let mut ty_stack: Vec<CsTypeScope> = Vec::new();
    let mut pending_test = false;
    let mut typed: Vec<(String, String)> = Vec::new();
    let mut i = 0usize;
    while i < n {
        let line_no = (i + 1) as u32;
        while ns_stack.last().map(|s| s.close_line < line_no).unwrap_or(false) {
            ns_stack.pop();
        }
        while ty_stack.last().map(|s| s.close_line < line_no).unwrap_or(false) {
            ty_stack.pop();
        }
        let ms = ctx.line(i);
        let b = ms.as_bytes();
        let mut pos = skip_hspace(b, 0);
        if pos >= b.len() {
            i += 1;
            continue;
        }
        if b[pos] == b'#' {
            i += 1;
            continue;
        }
        // Leading attribute sections.
        loop {
            let p = skip_hspace(b, pos);
            if p < b.len() && b[p] == b'[' {
                let open_abs = ctx.abs(i, p);
                if let Some(close_abs) = ctx.close(open_abs) {
                    if ctx.line_at(close_abs) == line_no {
                        let close_col = close_abs - ctx.li.start(i);
                        if close_col > p && cs_attrs_have_test(&ms[p + 1..close_col]) {
                            pending_test = true;
                        }
                        pos = skip_hspace(b, close_col + 1);
                        continue;
                    }
                }
                break;
            }
            break;
        }
        if pos >= b.len() || ms[pos..].trim().is_empty() {
            i += 1;
            continue;
        }
        let rest = &ms[pos..];

        // --- using directives (including C# 10 `global using`) ---
        {
            let mut using_pos = None;
            if rest.starts_with("using") && (rest.len() == 5 || !is_ident_byte(b[pos + 5])) {
                using_pos = Some(pos);
            } else {
                let w0 = word_at(ms, pos);
                if w0 == "global" {
                    let q = skip_hspace(b, pos + w0.len());
                    let w1 = word_at(ms, q);
                    if w1 == "using" && (q + w1.len() >= b.len() || !is_ident_byte(b[q + w1.len()])) {
                        using_pos = Some(q);
                    }
                }
            }
            if let Some(up) = using_pos {
                if parse_cs_using(&mut pf, ms, up, line_no) {
                    pending_test = false;
                    i += 1;
                    continue;
                }
            }
        }

        // --- namespace ---
        if rest.starts_with("namespace") && (rest.len() == 9 || !is_ident_byte(b[pos + 9])) {
            let mut q = skip_hspace(b, pos + 9);
            let name_start = q;
            let name = word_at(ms, q);
            if !name.is_empty() {
                let mut full = name.to_string();
                q += name.len();
                loop {
                    let qq = skip_hspace(b, q);
                    if qq < b.len() && b[qq] == b'.' {
                        let nn = word_at(ms, qq + 1);
                        if nn.is_empty() {
                            break;
                        }
                        full.push('.');
                        full.push_str(nn);
                        q = qq + 1 + nn.len();
                    } else {
                        break;
                    }
                }
                let parent = current_namespace(&ns_file, &ns_stack);
                let full_path = match parent {
                    Some(p) if !p.is_empty() => format!("{}.{}", p, full),
                    _ => full,
                };
                let after = skip_hspace(b, q);
                if after < b.len() && b[after] == b';' {
                    ns_file = Some(full_path.clone());
                    let mut d = Def::new(full_path, None, DefKind::Module, line_no, line_no, line_no, name_start as u32);
                    d.exported = true;
                    add_def(&mut pf, d);
                    pending_test = false;
                    i += 1;
                    continue;
                }
                let mut open_abs = None;
                if after < b.len() && b[after] == b'{' {
                    open_abs = Some(ctx.abs(i, after));
                } else {
                    let start_abs = ctx.abs(i, after);
                    let limit = (start_abs + 400).min(ctx.masked.len());
                    let mut k = start_abs;
                    while k < limit {
                        match ctx.masked.as_bytes()[k] {
                            b'{' => {
                                open_abs = Some(k);
                                break;
                            }
                            b';' | b'}' => break,
                            _ => k += 1,
                        }
                    }
                }
                if let Some(open) = open_abs {
                    let close_abs = ctx.close(open).unwrap_or(open);
                    let end_line = ctx.line_at(close_abs);
                    let mut d = Def::new(full_path.clone(), None, DefKind::Module, line_no, end_line, line_no, name_start as u32);
                    d.exported = true;
                    add_def(&mut pf, d);
                    ns_stack.push(CsNsScope { full: full_path, close_line: end_line });
                    pending_test = false;
                    i += 1;
                    continue;
                }
            }
            pending_test = false;
            i += 1;
            continue;
        }

        // --- type declarations ---
        {
            let mut p = skip_modifiers(ms, pos);
            let kw0 = word_at(ms, p);
            let mut kw = kw0;
            let mut kind_opt: Option<DefKind> = None;
            let mut name_col = 0usize;
            let mut name = "";
            if matches!(kw, "class" | "interface" | "enum" | "struct") {
                p += kw.len();
                kind_opt = Some(match kw {
                    "class" => DefKind::Class,
                    "interface" => DefKind::Interface,
                    "enum" => DefKind::Enum,
                    _ => DefKind::Struct,
                });
                p = skip_hspace(b, p);
                name_col = p;
                name = word_at(ms, p);
            } else if kw == "record" {
                p += kw.len();
                p = skip_hspace(b, p);
                let w2 = word_at(ms, p);
                let kind = if w2 == "struct" {
                    p += w2.len();
                    DefKind::Struct
                } else if w2 == "class" {
                    p += w2.len();
                    DefKind::Class
                } else {
                    DefKind::Class
                };
                p = skip_hspace(b, p);
                name_col = p;
                name = word_at(ms, p);
                kw = "record";
                kind_opt = Some(kind);
            }
            if kind_opt.is_some() && !name.is_empty() {
                let kind = kind_opt.unwrap();
                let parent_ns = current_namespace(&ns_file, &ns_stack);
                let qual = match ty_stack.last() {
                    Some(t) => Some(t.full_qual.clone()),
                    None => parent_ns,
                };
                let name_end_abs = ctx.abs(i, name_col + name.len());
                let brace = find_body_brace(ctx, name_end_abs, 4000);
                let (end_line, has_body) = match brace {
                    Some(open) => {
                        let close_abs = ctx.close(open).unwrap_or(open);
                        (ctx.line_at(close_abs), true)
                    }
                    None => (statement_end_line(ctx, ctx.li.start(i), 30), false),
                };
                let mut d = Def::new(name, qual.clone(), kind, line_no, end_line, line_no, name_col as u32);
                d.exported = true;
                add_def(&mut pf, d);
                if ty_stack.is_empty() && pf.bases.is_empty() && kind == DefKind::Class {
                    if let Some(base) = cs_first_base(ms, name_col + name.len()) {
                        pf.bases.push(base);
                    }
                }
                pending_test = false;
                if kind == DefKind::Enum {
                    i = (end_line as usize).max(i + 1);
                    continue;
                }
                if has_body {
                    let full_qual = qual_join(&qual, name);
                    ty_stack.push(CsTypeScope { name: name.to_string(), full_qual, close_line: end_line });
                }
                if kw == "record" {
                    let after_name = skip_hspace(b, name_col + name.len());
                    if after_name < b.len() && b[after_name] == b'(' {
                        let open_abs = ctx.abs(i, after_name);
                        if let Some(close_abs) = ctx.close(open_abs) {
                            if ctx.line_at(close_abs) == line_no {
                                collect_params(ctx, open_abs, close_abs, &mut typed);
                            }
                        }
                    }
                }
                i += 1;
                continue;
            }
        }

        let cur_type: Option<(String, u32)> = ty_stack.last().map(|t| (t.name.clone(), t.close_line));
        let is_member_scope = cur_type.as_ref().map(|(_, cl)| line_no <= *cl).unwrap_or(false);

        if is_member_scope {
            let type_name = cur_type.as_ref().unwrap().0.clone();
            let sig = first_sig(ms, pos);

            // --- method / constructor candidate ---
            if let Some((b'(', op)) = sig {
                if let Some((name, name_col)) = callable_name_before(ms, pos, op) {
                    let prefix = &ms[pos..name_col];
                    let rem = strip_leading_modifiers(prefix).trim();
                    if !has_bad_word(prefix) {
                        let is_ctor = rem.is_empty() && name == type_name && !ms[pos..].starts_with('~');
                        let is_method = !rem.is_empty() && !rem.contains('=') && !rem.ends_with('~');
                        if is_ctor || is_method {
                            let open_abs = ctx.abs(i, op);
                            if let Some(close_abs) = ctx.close(open_abs) {
                                let limit = (close_abs + 1 + 8000).min(ctx.masked.len());
                                let mb = ctx.masked.as_bytes();
                                let mut k = close_abs + 1;
                                let mut marker: Option<(u8, usize)> = None;
                                while k < limit {
                                    match mb[k] {
                                        b' ' | b'\t' | b'\r' | b'\n' => k += 1,
                                        b'(' | b'[' => {
                                            if let Some(c) = ctx.close(k) {
                                                k = c + 1;
                                            } else {
                                                k += 1;
                                            }
                                        }
                                        b'{' => {
                                            marker = Some((b'{', k));
                                            break;
                                        }
                                        b';' => {
                                            marker = Some((b';', k));
                                            break;
                                        }
                                        b'=' if k + 1 < mb.len() && mb[k + 1] == b'>' => {
                                            marker = Some((b'>', k));
                                            break;
                                        }
                                        b'}' => {
                                            marker = Some((b'}', k));
                                            break;
                                        }
                                        _ => k += 1,
                                    }
                                }
                                let end_line = match marker {
                                    Some((b'{', open_b)) => Some(ctx.line_at(ctx.close(open_b).unwrap_or(open_b))),
                                    Some((b'>', arrow)) => Some(statement_end_line(ctx, arrow, 100)),
                                    Some((b';', semi)) => Some(ctx.line_at(semi)),
                                    _ => Some(line_no),
                                };
                                if let Some(el) = end_line {
                                    let mut d = Def::new(name.clone(), Some(type_name.clone()), DefKind::Method, line_no, el, line_no, name_col as u32);
                                    d.is_test = pending_test || file_test;
                                    d.exported = true;
                                    add_def(&mut pf, d);
                                    collect_params(ctx, open_abs, close_abs, &mut typed);
                                    pending_test = false;
                                    i = (el as usize).max(i + 1);
                                    continue;
                                }
                            }
                        }
                    }
                }
            }

            // --- property / field / constant ---
            if let Some((mk, mcol)) = sig {
                if mk == b'{' || mk == b'>' || mk == b'=' || mk == b';' {
                    let before = ms[pos..mcol].trim_end();
                    let before_b = before.as_bytes();
                    let mut ne = before.len();
                    while ne > 0 && is_ident_byte(before_b[ne - 1]) {
                        ne -= 1;
                    }
                    let pname = &before[ne..];
                    if !pname.is_empty() && !MODIFIERS.contains(&pname) && pname != "this" && pname != "event" {
                        let type_part = before[..ne].trim_end();
                        let rem = strip_leading_modifiers(type_part).trim();
                        let has_event = find_word_ms(type_part, "event").is_some()
                            || find_word_ms(type_part, "delegate").is_some();
                        if !rem.is_empty() && !has_bad_word(type_part) && !has_event {
                            if let Some((base_ty, _te)) = parse_type_expr(rem, 0) {
                                if valid_cs_type(&base_ty) {
                                    let name_col_abs = pos + ne;
                                    let is_const = type_part.split_whitespace().any(|w| w == "const");
                                    let kind = if is_const { DefKind::Constant } else { DefKind::Variable };
                                    let end_line = if mk == b'{' {
                                        let open_abs = ctx.abs(i, mcol);
                                        ctx.line_at(ctx.close(open_abs).unwrap_or(open_abs))
                                    } else if mk == b'>' {
                                        let arrow_abs = ctx.abs(i, mcol);
                                        statement_end_line(ctx, arrow_abs, 60)
                                    } else {
                                        statement_end_line(ctx, ctx.li.start(i), 40)
                                    };
                                    let mut d = Def::new(pname, Some(type_name.clone()), kind, line_no, end_line, line_no, name_col_abs as u32);
                                    d.exported = true;
                                    add_def(&mut pf, d);
                                    push_typed(&mut typed, pname, &base_ty);
                                    pending_test = false;
                                    i = (end_line as usize).max(i + 1);
                                    continue;
                                }
                            }
                        }
                    }
                }
            }
            pending_test = false;
            i += 1;
            continue;
        }

        // --- file/namespace scope: top-level / local functions ---
        if let Some((b'(', op)) = first_sig(ms, pos) {
            if let Some((name, name_col)) = callable_name_before(ms, pos, op) {
                let prefix = &ms[pos..name_col];
                let rem = strip_leading_modifiers(prefix).trim();
                if !rem.is_empty() && !has_bad_word(prefix) && !rem.contains('=') {
                    let open_abs = ctx.abs(i, op);
                    if let Some(close_abs) = ctx.close(open_abs) {
                        let limit = (close_abs + 1 + 8000).min(ctx.masked.len());
                        let mb = ctx.masked.as_bytes();
                        let mut k = close_abs + 1;
                        let mut body: Option<usize> = None;
                        let mut arrow: Option<usize> = None;
                        while k < limit {
                            match mb[k] {
                                b'(' | b'[' => {
                                    if let Some(c) = ctx.close(k) {
                                        k = c + 1;
                                    } else {
                                        k += 1;
                                    }
                                }
                                b'{' => {
                                    body = Some(k);
                                    break;
                                }
                                b';' => break,
                                b'=' if k + 1 < mb.len() && mb[k + 1] == b'>' => {
                                    arrow = Some(k);
                                    break;
                                }
                                _ => k += 1,
                            }
                        }
                        let end_line = if let Some(open_b) = body {
                            Some(ctx.line_at(ctx.close(open_b).unwrap_or(open_b)))
                        } else if let Some(arrow) = arrow {
                            Some(statement_end_line(ctx, arrow, 100))
                        } else {
                            None
                        };
                        if let Some(el) = end_line {
                            let mut d = Def::new(name.clone(), None, DefKind::Function, line_no, el, line_no, name_col as u32);
                            d.is_test = pending_test || file_test;
                            d.exported = true;
                            add_def(&mut pf, d);
                            collect_params(ctx, open_abs, close_abs, &mut typed);
                            pending_test = false;
                            i = (el as usize).max(i + 1);
                            continue;
                        }
                    }
                }
            }
        }
        pending_test = false;
        i += 1;
    }

    // Build local copy of new-expression hints even if parser never touched those lines.
    let mut extra: Vec<(String, String)> = Vec::new();
    scan_typed_vars(ctx, &mut extra);
    for (n, t) in extra {
        push_typed(&mut typed, &n, &t);
    }
    pf.typed_vars = typed;
    extract_calls(ctx, &mut pf);
    pf
}