//! Java structural parser: package/imports, types, members, calls and typed-variable hints.

use std::collections::BTreeSet;

use crate::lexer::Lang;
use crate::model::*;
use crate::parse::*;

const JAVA_MODIFIERS: &[&str] = &[
    "public", "private", "protected", "abstract", "static", "final", "sealed", "strictfp",
    "default", "synchronized", "native", "transient", "volatile",
];

const TEST_ANNOTS: &[&str] = &["Test", "ParameterizedTest", "RepeatedTest"];

const JAVA_KEYWORDS: &[&str] = &[
    "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
    "continue", "default", "do", "double", "else", "enum", "extends", "false", "final", "finally",
    "float", "for", "goto", "if", "implements", "import", "instanceof", "int", "interface", "long",
    "native", "new", "package", "private", "protected", "public", "return", "short", "static",
    "strictfp", "super", "switch", "synchronized", "this", "throw", "throws", "transient", "true",
    "try", "void", "volatile", "while", "var", "record", "yield", "sealed", "permits", "non",
    "assert", "module", "open", "requires", "exports", "opens", "uses", "provides", "to", "with",
    "transitive", "when",
];

const JAVA_BUILTIN_TYPES: &[&str] = &[
    "boolean", "byte", "char", "double", "float", "int", "long", "short", "void", "var",
];

const BAD_METHOD_PREFIX: &[&str] = &[
    "if", "for", "foreach", "while", "switch", "catch", "try", "synchronized", "return", "throw",
    "new", "else", "do", "assert", "break", "continue", "case", "default", "yield", "super",
    "this", "class", "interface", "enum", "record", "instanceof",
];

/// True when `rem` consists solely of a generic type-parameter list such as
/// `<T extends Foo & Bar>`, as opposed to a return type ending in '>'.
fn leading_type_params_only(rem: &str) -> bool {
    let b = rem.as_bytes();
    if b.first() != Some(&b'<') {
        return false;
    }
    let mut depth = 0i32;
    for (i, &c) in b.iter().enumerate() {
        match c {
            b'<' => depth += 1,
            b'>' => {
                depth -= 1;
                if depth == 0 {
                    return i + 1 == b.len();
                }
            }
            _ => {}
        }
    }
    false
}

/// Type names include primitive/builtin keywords; only non-type keywords and
/// modifiers are rejected here.
fn valid_java_type(base: &str) -> bool {
    let first = base.split('.').next().unwrap_or(base);
    !matches!(
        first,
        "if" | "for" | "while" | "switch" | "catch" | "try" | "return" | "throw" | "new" | "else"
            | "do" | "assert" | "break" | "continue" | "case" | "default" | "yield" | "super"
            | "this" | "class" | "interface" | "enum" | "record" | "package" | "import"
            | "extends" | "implements" | "throws" | "instanceof" | "static" | "public"
            | "private" | "protected" | "final" | "abstract" | "synchronized" | "native"
            | "transient" | "volatile" | "strictfp" | "sealed" | "non" | "void" | "var"
            | "true" | "false" | "null"
    )
}

struct JTypeScope {
    name: String,
    close_line: u32,
    is_interface: bool,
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
    if JAVA_BUILTIN_TYPES.contains(&ty) || JAVA_KEYWORDS.contains(&name) || JAVA_KEYWORDS.contains(&ty) {
        return;
    }
    if !name.chars().next().map(|c| c.is_alphabetic() || c == '_' || c == '$').unwrap_or(false) {
        return;
    }
    if !typed.iter().any(|(n, t)| n == name && t == ty) {
        typed.push((name.to_string(), ty.to_string()));
    }
    // Qualified type names also yield a simple-name fallback hint.
    let simple = if ty.contains('.') { ty.rsplit('.').next().unwrap_or(ty) } else { ty.rsplit("::").next().unwrap_or(ty) };
    if simple != ty
        && !simple.is_empty()
        && !JAVA_BUILTIN_TYPES.contains(&simple)
        && !JAVA_KEYWORDS.contains(&simple)
        && !typed.iter().any(|(n, t)| n == name && t == simple)
    {
        typed.push((name.to_string(), simple.to_string()));
    }
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80
}

fn is_ident_start_byte(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$' || b >= 0x80
}

fn word_at(s: &str, pos: usize) -> &str {
    let b = s.as_bytes();
    if pos >= b.len() || !is_ident_start_byte(b[pos]) {
        return "";
    }
    let mut j = pos + 1;
    while j < b.len() && is_ident_byte(b[j]) {
        j += 1;
    }
    &s[pos..j]
}

/// Skip Java modifiers (`public`, ..., `non-sealed`) starting at `p`.
fn skip_modifiers(ms: &str, mut p: usize) -> usize {
    let b = ms.as_bytes();
    loop {
        p = skip_hspace(b, p);
        if ms[p..].starts_with("non-sealed") {
            let after = p + 10;
            if after >= b.len() || !is_ident_byte(b[after]) {
                p = after;
                continue;
            }
        }
        let w = word_at(ms, p);
        if !w.is_empty() && JAVA_MODIFIERS.contains(&w) {
            p += w.len();
            continue;
        }
        break;
    }
    p
}

fn strip_leading_modifiers(s: &str) -> &str {
    let b = s.as_bytes();
    let mut p = 0usize;
    loop {
        let mut q = p;
        while q < b.len() && (b[q] == b' ' || b[q] == b'\t') {
            q += 1;
        }
        if s[q..].starts_with("non-sealed") {
            let after = q + 10;
            if after >= b.len() || !is_ident_byte(b[after]) {
                p = after;
                continue;
            }
        }
        let w = word_at(s, q);
        if !w.is_empty() && JAVA_MODIFIERS.contains(&w) {
            p = q + w.len();
            continue;
        }
        break;
    }
    &s[p..]
}

fn java_path_is_test(path: &str) -> bool {
    if path_is_test(path) {
        return true;
    }
    let file = path.rsplit(|c| c == '/' || c == '\\').next().unwrap_or(path);
    let stem = file.rsplit_once('.').map(|(s, _)| s).unwrap_or(file);
    stem.ends_with("Test")
        || stem.ends_with("Tests")
        || stem.ends_with("IT")
        || stem.ends_with("TestCase")
        || stem.ends_with("_test")
        || stem.ends_with(".test")
        || stem.starts_with("Test")
}

/// Read a dotted name `a.b.C` or `a.b.*`; returns (name_without_star, end, star).
fn read_qualified(ms: &str, pos: usize) -> (String, usize, bool) {
    let b = ms.as_bytes();
    let mut p = skip_hspace(b, pos);
    let first = word_at(ms, p);
    if first.is_empty() {
        return (String::new(), p, false);
    }
    let mut name = String::from(first);
    p += first.len();
    let mut star = false;
    loop {
        let q = skip_hspace(b, p);
        if q < b.len() && b[q] == b'.' {
            let q2 = skip_hspace(b, q + 1);
            if q2 < b.len() && b[q2] == b'*' {
                star = true;
                p = q2 + 1;
                break;
            }
            let w = word_at(ms, q2);
            if w.is_empty() {
                break;
            }
            name.push('.');
            name.push_str(w);
            p = q2 + w.len();
            continue;
        }
        break;
    }
    (name, p, star)
}

/// First superclass name in a Java header (`extends Base`), if any.
fn java_first_base(ms: &str, from_col: usize) -> Option<String> {
    let b = ms.as_bytes();
    let start = from_col.min(ms.len());
    let brace = ms[start..].find('{').map(|x| start + x).unwrap_or(ms.len());
    let ext = find_word_from(ms, "extends", start)?;
    if ext >= brace {
        return None;
    }
    let q = skip_hspace(b, ext + 7);
    let (name, _end, _) = read_qualified(ms, q);
    let last = name.rsplit('.').next().unwrap_or("");
    if last.is_empty() || !valid_java_type(last) || last == "extends" {
        return None;
    }
    Some(last.to_string())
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

/// Parse a type expression at `pos`: qualified name, optional generics `<...>`,
/// array suffixes `[]` / varargs `...`. Returns base name and end offset.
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
        if q < b.len() && b[q] == b'.' {
            let w = word_at(s, q + 1);
            if w.is_empty() {
                break;
            }
            base.push('.');
            base.push_str(w);
            p = q + 1 + w.len();
        } else {
            break;
        }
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
        if k + 1 < b.len() && b[k] == b'[' && b[k + 1] == b']' {
            p = k + 2;
            continue;
        }
        if k < b.len() && b[k] == b'[' {
            let mut m = k + 1;
            while m < b.len() && (b[m] == b',' || b[m] == b' ' || b[m] == b'\t') {
                m += 1;
            }
            if m < b.len() && b[m] == b']' {
                p = m + 1;
                continue;
            }
        }
        if k + 2 < b.len() && &b[k..k + 3] == b"..." {
            p = k + 3;
            continue;
        }
        break;
    }
    Some((base, p))
}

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
        // strip leading annotations on the parameter
        loop {
            let t2 = t.trim_start();
            if t2.starts_with('@') {
                let b2 = t2.as_bytes();
                let mut q = 1usize;
                while q < b2.len() && (is_ident_byte(b2[q]) || b2[q] == b'.') {
                    q += 1;
                }
                if q == 1 {
                    break;
                }
                let mut r = q;
                while r < b2.len() && (b2[r] == b' ' || b2[r] == b'\t') {
                    r += 1;
                }
                if r < b2.len() && b2[r] == b'(' {
                    if let Some(rel) = t2[r..].find(')') {
                        t = t2[r + rel + 1..].trim_start();
                        continue;
                    }
                }
                t = t2[q..].trim_start();
                continue;
            }
            t = t2;
            break;
        }
        t = strip_leading_modifiers(t).trim_start();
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

/// First declaration marker: '(', '{', '=', ';'. `=>` is not Java syntax.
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

/// Name immediately before the opening paren at `op`, allowing `Name<T>(`.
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
    if e >= end || !is_ident_start_byte(b[e]) {
        return None;
    }
    Some((ms[e..end].to_string(), e))
}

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
            b' ' | b'\t' | b',' | b'.' | b'?' | b'[' | b']' | b':' | b'&' => {}
            _ if is_ident_byte(c) => {}
            _ => return None,
        }
        i += 1;
    }
    None
}

/// Receiver chain before an identifier: `a.b.method`, `a.b.<T>method`.
fn java_receiver_chain(masked: &str, ident_start: usize) -> Option<String> {
    let b = masked.as_bytes();
    let mut i = ident_start;
    let mut segs: Vec<&str> = Vec::new();
    loop {
        let mut k = i;
        while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') {
            k -= 1;
        }
        // Java explicit type arguments before method name: `obj.<T>method`
        if k > 0 && b[k - 1] == b'>' {
            match skip_angle_back(b, k) {
                Some(lt) => {
                    k = lt;
                    while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') {
                        k -= 1;
                    }
                }
                None => break,
            }
        }
        if k == 0 || b[k - 1] != b'.' {
            break;
        }
        k -= 1;
        while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') {
            k -= 1;
        }
        if k == 0 || !is_ident_byte(b[k - 1]) {
            break;
        }
        let mut s = k;
        while s > 0 && is_ident_byte(b[s - 1]) {
            s -= 1;
        }
        if !is_ident_start_byte(b[s]) {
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

fn scan_typed_vars(ctx: &Ctx, typed: &mut Vec<(String, String)>) {
    let n = ctx.li.len();
    for li in 0..n {
        let ms = ctx.line(li);
        let b = ms.as_bytes();
        let mut pos = skip_hspace(b, 0);
        if pos >= b.len() {
            continue;
        }
        // strip leading annotations (same line)
        loop {
            let p = skip_hspace(b, pos);
            if p < b.len() && b[p] == b'@' && word_at(ms, p + 1) != "interface" {
                let (_, end, _) = read_qualified(ms, p + 1);
                if end == p + 1 {
                    break;
                }
                let mut q = skip_hspace(b, end);
                if q < b.len() && b[q] == b'(' {
                    let open_abs = ctx.abs(li, q);
                    if let Some(close_abs) = ctx.close(open_abs) {
                        if ctx.line_at(close_abs) == (li + 1) as u32 {
                            q = skip_hspace(b, (close_abs - ctx.li.start(li)) + 1);
                        } else {
                            pos = b.len();
                            break;
                        }
                    } else {
                        pos = b.len();
                        break;
                    }
                }
                pos = q;
                continue;
            }
            break;
        }
        if pos >= b.len() {
            continue;
        }
        let s = &ms[pos..];
        // Explicit declarations at line start and after one-line block separators.
        scan_java_decl_segment(s, typed);
        {
            let mut q = pos;
            while q < b.len() {
                if matches!(b[q], b'{' | b'}' | b';') {
                    let nq = skip_hspace(b, q + 1);
                    if nq > q + 1 && nq < b.len() {
                        scan_java_decl_segment(&ms[nq..], typed);
                    }
                }
                q += 1;
            }
        }
        // for (Type x : items), catch (Type e), try (Type r = ...)
        let kw_at = [
            find_word_ms(ms, "for"),
            find_word_ms(ms, "catch"),
        ]
        .into_iter()
        .flatten()
        .min();
        if let Some(kw) = kw_at {
            let tail = &ms[kw..];
            if let Some(op) = tail.find('(') {
                let inner = tail[op + 1..].trim_start();
                let inner = strip_leading_modifiers(inner);
                if let Some((base_ty, end)) = parse_type_expr(inner, 0) {
                    let rest = inner[end..].trim_start();
                    let name = word_at(rest, 0);
                    if !name.is_empty() {
                        let after = rest[name.len()..].trim_start();
                        if after.is_empty()
                            || after.starts_with(')')
                            || after.starts_with(':')
                            || after.starts_with('=')
                            || after.starts_with(';')
                        {
                            push_typed(typed, name, &base_ty);
                        }
                    }
                }
            }
        }
        // new Type( / new Type[ / new Type<...>( assignments and initializers
        let mut search = 0usize;
        while let Some(idx) = find_word_from(ms, "new", search) {
            search = idx + 3;
            let after_new = skip_hspace(b, idx + 3);
            if after_new >= b.len() || !is_ident_start_byte(b[after_new]) {
                continue;
            }
            let (base_ty, _end) = match parse_type_expr(ms, after_new) {
                Some(v) => v,
                None => continue,
            };
            if !valid_java_type(&base_ty) {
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
            if JAVA_KEYWORDS.contains(&lhs) || JAVA_MODIFIERS.contains(&lhs) {
                continue;
            }
            push_typed(typed, lhs, &base_ty);
        }
    }
}

/// Try to read one explicit variable declaration at the start of `s`.
fn scan_java_decl_segment(s: &str, typed: &mut Vec<(String, String)>) {
    let p2 = skip_modifiers(s, 0);
    let first = word_at(s, p2);
    let bad_lead = matches!(
        first,
        "if" | "for" | "while" | "switch" | "catch" | "try" | "return" | "throw" | "new"
            | "else" | "do" | "assert" | "break" | "continue" | "case" | "default" | "yield"
            | "super" | "this" | "class" | "interface" | "enum" | "record" | "package"
            | "import" | "extends" | "implements" | "instanceof" | "synchronized"
    );
    if bad_lead || first == "var" || first.is_empty() {
        return;
    }
    if let Some((base_ty, end)) = parse_type_expr(s, p2) {
        if !valid_java_type(&base_ty) {
            return;
        }
        let rest = s[end..].trim_start();
        let name = word_at(rest, 0);
        if name.is_empty() || JAVA_MODIFIERS.contains(&name) {
            return;
        }
        let after = rest[name.len()..].trim_start();
        let ok_end = after.is_empty()
            || after.starts_with('=')
            || after.starts_with(';')
            || after.starts_with(',')
            || after.starts_with(')')
            || after.starts_with(':');
        if ok_end {
            push_typed(typed, name, &base_ty);
        }
    }
}

/// Byte offset just past leading annotations `@Name(...)` on a line.
fn leading_annotation_end_abs(ctx: &Ctx, line_idx: usize) -> usize {
    let ms = ctx.line(line_idx);
    let b = ms.as_bytes();
    let line_start = ctx.li.start(line_idx);
    let mut pos = skip_hspace(b, 0);
    let mut end = line_start + pos;
    loop {
        let p = skip_hspace(b, pos);
        if p < b.len() && b[p] == b'@' && word_at(ms, p + 1) != "interface" {
            let (name, q, _) = read_qualified(ms, p + 1);
            if name.is_empty() {
                break;
            }
            let qq = skip_hspace(b, q);
            if qq < b.len() && b[qq] == b'(' {
                let open = line_start + qq;
                if let Some(close) = ctx.close(open) {
                    if ctx.line_at(close) == (line_idx + 1) as u32 {
                        end = close + 1;
                        pos = (close - line_start) + 1;
                        continue;
                    }
                }
                break;
            }
            end = line_start + q;
            pos = q;
            continue;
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
            if !JAVA_KEYWORDS.contains(&name) {
                // Skip annotation names: `@Test(` is not a call.
                let mut back = i;
                while back > 0 && (b[back - 1] == b' ' || b[back - 1] == b'\t') {
                    back -= 1;
                }
                let after_at = back > 0 && b[back - 1] == b'@';
                if !after_at {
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
                        // Calls inside leading annotation argument lists are not call sites.
                        let in_annotation = i < leading_annotation_end_abs(ctx, line_idx);
                        if !in_annotation && !headers.contains(&(line, col)) && name != "this" && name != "super" {
                            if pf.calls.len() >= MAX_CALLS_PER_FILE {
                                pf.truncated = true;
                                break;
                            }
                            pf.calls.push(CallSite {
                                callee: name.to_string(),
                                receiver: java_receiver_chain(ctx.masked, i),
                                line,
                                col,
                                is_new: false,
                                caller_def: None,
                            });
                        }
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
    let mut pf = ParsedFile::new(Lang::Java);
    let file_test = java_path_is_test(path);
    let n = ctx.li.len();
    let mut ty_stack: Vec<JTypeScope> = Vec::new();
    let mut pending_test = false;
    let mut typed: Vec<(String, String)> = Vec::new();
    let mut i = 0usize;
    while i < n {
        let line_no = (i + 1) as u32;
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
        // Leading annotations.
        let mut skip_to_line: Option<usize> = None;
        loop {
            let p = skip_hspace(b, pos);
            if p < b.len() && b[p] == b'@' && word_at(ms, p + 1) != "interface" {
                let (name, end, _) = read_qualified(ms, p + 1);
                if name.is_empty() {
                    break;
                }
                let last = name.rsplit('.').next().unwrap_or("");
                if TEST_ANNOTS.contains(&last) {
                    pending_test = true;
                }
                let q = skip_hspace(b, end);
                if q < b.len() && b[q] == b'(' {
                    let open_abs = ctx.abs(i, q);
                    if let Some(close_abs) = ctx.close(open_abs) {
                        let close_line = ctx.line_at(close_abs) as usize;
                        if close_line == i + 1 {
                            pos = skip_hspace(b, (close_abs - ctx.li.start(i)) + 1);
                        } else {
                            pos = b.len();
                            skip_to_line = Some(close_line);
                            break;
                        }
                    } else {
                        pos = b.len();
                        break;
                    }
                } else {
                    pos = q;
                }
                continue;
            }
            break;
        }
        if let Some(cl) = skip_to_line {
            pending_test = pending_test || false;
            i = cl;
            continue;
        }
        if pos >= b.len() || ms[pos..].trim().is_empty() {
            // Annotation-only / blank line: keep pending_test for the next declaration.
            i += 1;
            continue;
        }
        let rest = &ms[pos..];

        // --- package ---
        if rest.starts_with("package") && (rest.len() == 7 || !is_ident_byte(b[pos + 7])) {
            let q = skip_hspace(b, pos + 7);
            let (name, _end, _) = read_qualified(ms, q);
            if !name.is_empty() {
                pf.module_name = Some(name.clone());
                let mut d = Def::new(name, None, DefKind::Module, line_no, line_no, line_no, q as u32);
                d.exported = true;
                add_def(&mut pf, d);
            }
            pending_test = false;
            i += 1;
            continue;
        }

        // --- imports ---
        if rest.starts_with("import") && (rest.len() == 6 || !is_ident_byte(b[pos + 6])) {
            let mut q = skip_hspace(b, pos + 6);
            let mut is_static = false;
            let w = word_at(ms, q);
            if w == "static" {
                is_static = true;
                q = skip_hspace(b, q + w.len());
            }
            let (name, end, star) = read_qualified(ms, q);
            if !name.is_empty() {
                let tail = skip_hspace(b, end);
                let has_semi = tail < b.len() && b[tail] == b';';
                if has_semi {
                    let (module, bindings) = if star {
                        (name.clone(), vec![ImportBinding { local: "*".to_string(), original: "*".to_string(), kind: ImportKind::Glob }])
                    } else if is_static {
                        let (module, sym) = match name.rsplit_once('.') {
                            Some((m, s)) => (m.to_string(), s.to_string()),
                            None => (name.clone(), name.clone()),
                        };
                        (module, vec![ImportBinding { local: sym.clone(), original: sym, kind: ImportKind::Named }])
                    } else {
                        let sym = name.rsplit('.').next().unwrap_or("").to_string();
                        (name.clone(), vec![ImportBinding { local: sym.clone(), original: sym, kind: ImportKind::Named }])
                    };
                    if pf.imports.len() < MAX_IMPORTS_PER_FILE {
                        pf.imports.push(ImportStmt { module, start_line: line_no, end_line: line_no, bindings });
                    } else {
                        pf.truncated = true;
                    }
                }
            }
            pending_test = false;
            i += 1;
            continue;
        }

        // --- type declarations ---
        {
            let mut p = skip_modifiers(ms, pos);
            let mut kind_opt: Option<DefKind> = None;
            let name_col;
            let name;
            if b.get(p) == Some(&b'@') && word_at(ms, p + 1) == "interface" {
                p = skip_hspace(b, p + 1 + 9);
                name_col = p;
                name = word_at(ms, p);
                kind_opt = Some(DefKind::Interface);
            } else {
                let kw = word_at(ms, p);
                if matches!(kw, "class" | "interface" | "enum" | "record") {
                    kind_opt = Some(match kw {
                        "interface" => DefKind::Interface,
                        "enum" => DefKind::Enum,
                        _ => DefKind::Class,
                    });
                    p = skip_hspace(b, p + kw.len());
                    name_col = p;
                    name = word_at(ms, p);
                } else {
                    name_col = 0;
                    name = "";
                }
            }
            if kind_opt.is_some() && !name.is_empty() {
                let kind = kind_opt.unwrap();
                // Top-level types keep qual = None (the package lives in module_name);
                // nested types carry their immediately enclosing type's simple name.
                let type_qual: Option<String> = ty_stack.last().map(|t| t.name.clone());
                let name_end_abs = ctx.abs(i, name_col + name.len());
                let brace = find_body_brace(ctx, name_end_abs, 4000);
                let end_line = match brace {
                    Some(open) => {
                        let close_abs = ctx.close(open).unwrap_or(open);
                        ctx.line_at(close_abs)
                    }
                    None => statement_end_line(ctx, ctx.li.start(i), 20),
                };
                let mut d = Def::new(name, type_qual, kind, line_no, end_line, line_no, name_col as u32);
                d.exported = true;
                add_def(&mut pf, d);
                if ty_stack.is_empty() && pf.bases.is_empty() && kind == DefKind::Class {
                    if let Some(base) = java_first_base(ms, name_col + name.len()) {
                        pf.bases.push(base);
                    }
                }
                pending_test = false;
                if kind == DefKind::Enum {
                    i = (end_line as usize).max(i + 1);
                    continue;
                }
                if brace.is_some() {
                    ty_stack.push(JTypeScope {
                        name: name.to_string(),
                        close_line: end_line,
                        is_interface: kind == DefKind::Interface,
                    });
                }
                i += 1;
                continue;
            }
        }

        let cur_type: Option<(String, u32, bool)> = ty_stack.last().map(|t| (t.name.clone(), t.close_line, t.is_interface));
        let is_member_scope = cur_type.as_ref().map(|(_, cl, _)| line_no <= *cl).unwrap_or(false);
        if is_member_scope {
            let (type_name, _, in_interface) = cur_type.unwrap();
            let sig = first_sig(ms, pos);
            if let Some((b'(', op)) = sig {
                if let Some((name, name_col)) = callable_name_before(ms, pos, op) {
                    let prefix = &ms[pos..name_col];
                    let rem = strip_leading_modifiers(prefix).trim();
                    if !has_bad_word(prefix) {
                        let type_param_only = leading_type_params_only(rem);
                        let is_ctor = name == type_name && (rem.is_empty() || type_param_only) && !ms[pos..].starts_with('~');
                        let is_method = !rem.is_empty() && !rem.contains('=') && !type_param_only;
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
                                        b'}' => break,
                                        _ => k += 1,
                                    }
                                }
                                let end_line = match marker {
                                    Some((b'{', open_b)) => Some(ctx.line_at(ctx.close(open_b).unwrap_or(open_b))),
                                    Some((b';', semi)) => Some(ctx.line_at(semi)),
                                    _ => None,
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
            // --- field / constant ---
            if let Some((mk, mcol)) = sig {
                if mk == b'=' || mk == b';' {
                    let before = ms[pos..mcol].trim_end();
                    let before_b = before.as_bytes();
                    let mut ne = before.len();
                    while ne > 0 && is_ident_byte(before_b[ne - 1]) {
                        ne -= 1;
                    }
                    let fname = &before[ne..];
                    if !fname.is_empty() && !JAVA_MODIFIERS.contains(&fname) {
                        let type_part = before[..ne].trim_end();
                        let rem = strip_leading_modifiers(type_part).trim();
                        if !rem.is_empty() && !has_bad_word(type_part) {
                            if let Some((base_ty, _te)) = parse_type_expr(rem, 0) {
                                if valid_java_type(&base_ty) {
                                    let name_col_abs = pos + ne;
                                    let is_static_final = type_part.split_whitespace().any(|w| w == "final")
                                        && type_part.split_whitespace().any(|w| w == "static");
                                    let is_const = in_interface || is_static_final;
                                    let kind = if is_const { DefKind::Constant } else { DefKind::Variable };
                                    let end_line = statement_end_line(ctx, ctx.li.start(i), 40);
                                    let mut d = Def::new(fname, Some(type_name.clone()), kind, line_no, end_line, line_no, name_col_abs as u32);
                                    d.exported = true;
                                    add_def(&mut pf, d);
                                    push_typed(&mut typed, fname, &base_ty);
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
        pending_test = false;
        i += 1;
    }

    scan_typed_vars(ctx, &mut typed);
    pf.typed_vars = typed;
    extract_calls(ctx, &mut pf);
    pf
}