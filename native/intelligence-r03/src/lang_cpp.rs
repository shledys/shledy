//! C++ structural parser: namespaces, types, functions/methods, macros, includes,
//! gtest/Catch2 test blocks, calls and typed-variable hints.

use std::collections::BTreeSet;

use crate::lexer::Lang;
use crate::model::*;
use crate::parse::*;

const CPP_SPECIFIERS: &[&str] = &[
    "static", "inline", "virtual", "explicit", "constexpr", "consteval", "constinit", "extern",
    "friend", "mutable", "thread_local", "register", "export", "typedef",
];

const CPP_TYPE_QUALIFIERS: &[&str] = &[
    "const", "volatile", "static", "constexpr", "consteval", "constinit", "mutable", "register",
    "thread_local", "extern", "inline", "virtual", "explicit", "friend", "typename", "struct",
    "class", "enum", "union",
];

const CPP_CASTS: &[&str] = &[
    "static_cast", "dynamic_cast", "reinterpret_cast", "const_cast",
];

const CPP_KEYWORDS: &[&str] = &[
    "alignas", "alignof", "and", "and_eq", "asm", "auto", "bitand", "bitor", "bool", "break",
    "case", "catch", "char", "char8_t", "char16_t", "char32_t", "class", "compl", "concept",
    "const", "consteval", "constexpr", "constinit", "const_cast", "continue", "co_await",
    "co_return", "co_yield", "decltype", "default", "delete", "do", "double", "dynamic_cast",
    "else", "enum", "explicit", "export", "extern", "false", "float", "for", "friend", "goto",
    "if", "inline", "int", "long", "mutable", "namespace", "new", "noexcept", "not", "not_eq",
    "nullptr", "operator", "or", "or_eq", "private", "protected", "public", "register",
    "reinterpret_cast", "requires", "return", "short", "signed", "sizeof", "static",
    "static_assert", "static_cast", "struct", "switch", "template", "this", "thread_local",
    "throw", "true", "try", "typedef", "typeid", "typename", "union", "unsigned", "using",
    "virtual", "void", "volatile", "wchar_t", "while", "xor", "xor_eq", "defined", "override",
    "final", "import", "module", "transaction_safe", "reflexpr", "synchronized",
];

const CPP_BUILTIN_TYPES: &[&str] = &[
    "void", "bool", "char", "char8_t", "char16_t", "char32_t", "wchar_t", "short", "int", "long",
    "float", "double", "signed", "unsigned", "auto", "size_t", "ssize_t", "ptrdiff_t",
    "int8_t", "int16_t", "int32_t", "int64_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t",
    "intptr_t", "uintptr_t", "string", "wstring", "u8string", "u16string", "u32string",
    "string_view", "wstring_view", "vector", "map", "multimap", "set", "multiset",
    "unordered_map", "unordered_set", "unordered_multimap", "unordered_multiset", "array",
    "pair", "tuple", "deque", "list", "forward_list", "queue", "priority_queue", "stack",
    "bitset", "function", "variant", "any", "span", "ostream", "istream", "iostream",
    "ofstream", "ifstream", "fstream", "stringstream", "ostringstream", "istringstream",
    "initializer_list", "complex", "valarray", "atomic", "mutex", "condition_variable",
    "thread", "jthread", "future", "promise", "exception", "runtime_error", "logic_error",
    "invalid_argument", "out_of_range", "nullptr_t", "max_align_t", "FILE",
];

const SMART_WRAPPERS: &[&str] = &["unique_ptr", "shared_ptr", "weak_ptr", "optional"];
const MAKE_WRAPPERS: &[&str] = &["make_unique", "make_shared", "make_optional"];

const TEST_MACROS_GTEST: &[&str] = &["TEST", "TEST_F", "TEST_P", "TYPED_TEST", "TYPED_TEST_P"];
const TEST_MACROS_CATCH: &[&str] = &["TEST_CASE", "SCENARIO"];

const BAD_METHOD_PREFIX: &[&str] = &[
    "if", "for", "foreach", "while", "switch", "catch", "try", "return", "throw", "new",
    "delete", "else", "do", "goto", "case", "default", "break", "continue", "co_return",
    "co_await", "co_yield", "using", "typedef", "namespace", "template", "class", "struct",
    "union", "enum", "friend", "static_assert", "sizeof", "alignof", "typeid", "public",
    "private", "protected", "operator", "requires", "concept", "asm", "export",
];

const BAD_FIELD_TYPE_WORDS: &[&str] = &[
    "return", "if", "for", "while", "switch", "case", "else", "do", "try", "catch", "throw",
    "new", "delete", "using", "typedef", "namespace", "template", "friend", "static_assert",
    "public", "private", "protected", "goto", "break", "continue", "operator", "co_return",
    "co_await", "co_yield", "sizeof", "alignof", "typeid", "requires", "concept",
];

struct CppNsScope {
    path: String,
    close_line: u32,
}

struct CppTypeScope {
    name: String,
    full_qual: String,
    close_line: u32,
}

struct CppDefs<'a> {
    pf: &'a mut ParsedFile,
    bodied: Vec<bool>,
    all_headers: BTreeSet<(u32, u32)>,
}

impl<'a> CppDefs<'a> {
    fn add(&mut self, d: Def, has_body: bool) {
        if self.pf.defs.len() < MAX_DEFS_PER_FILE {
            self.all_headers.insert((d.header_line, d.header_col));
            self.pf.defs.push(d);
            self.bodied.push(has_body);
        } else {
            self.pf.truncated = true;
        }
    }
    /// Drop bodyless callable declarations that have a bodied definition with the
    /// same (qual, name) in this file, avoiding declaration/definition duplicates.
    fn drop_bodyless_duplicates(&mut self) {
        let mut keys: BTreeSet<(Option<String>, String)> = BTreeSet::new();
        for (i, d) in self.pf.defs.iter().enumerate() {
            if self.bodied.get(i).copied().unwrap_or(false) && d.kind.is_callable() {
                keys.insert((d.qual.clone(), d.name.clone()));
            }
        }
        if keys.is_empty() {
            return;
        }
        let mut idx = 0usize;
        let mut kept_defs: Vec<Def> = Vec::with_capacity(self.pf.defs.len());
        let mut kept_flags: Vec<bool> = Vec::with_capacity(self.bodied.len());
        for d in self.pf.defs.drain(..) {
            let body = self.bodied.get(idx).copied().unwrap_or(true);
            idx += 1;
            if !body && d.kind.is_callable() && keys.contains(&(d.qual.clone(), d.name.clone())) {
                continue;
            }
            kept_defs.push(d);
            kept_flags.push(body);
        }
        self.pf.defs = kept_defs;
        self.bodied = kept_flags;
    }
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b >= 0x80
}

fn is_ident_start_byte(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b >= 0x80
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

fn skip_modifiers_cpp(s: &str, mut p: usize) -> usize {
    let b = s.as_bytes();
    loop {
        p = skip_hspace(b, p);
        let w = word_at(s, p);
        if !w.is_empty() && CPP_SPECIFIERS.contains(&w) {
            p += w.len();
            continue;
        }
        break;
    }
    p
}

fn strip_leading_specifiers(s: &str) -> &str {
    let b = s.as_bytes();
    let mut p = 0usize;
    loop {
        let mut q = p;
        while q < b.len() && (b[q] == b' ' || b[q] == b'\t') {
            q += 1;
        }
        let w = word_at(s, q);
        if !w.is_empty() && CPP_SPECIFIERS.contains(&w) {
            p = q + w.len();
            continue;
        }
        break;
    }
    &s[p..]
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

/// Base classes listed after ':' in a C++ class header on the same line.
fn cpp_bases_from_header(ms: &str, from_col: usize) -> Vec<String> {
    let b = ms.as_bytes();
    let mut i = from_col.min(b.len());
    while i < b.len() {
        match b[i] {
            b'{' => return Vec::new(),
            b':' => {
                if i + 1 < b.len() && b[i + 1] == b':' {
                    i += 2;
                    continue;
                }
                break;
            }
            _ => i += 1,
        }
    }
    if i >= b.len() {
        return Vec::new();
    }
    let tail = &ms[i + 1..];
    let mut out = Vec::new();
    for part in tail.split(',') {
        let mut seg = part.split('{').next().unwrap_or(part).trim();
        loop {
            let w = word_at(seg, 0);
            if matches!(w, "public" | "private" | "protected" | "virtual") {
                seg = seg[w.len()..].trim_start();
            } else {
                break;
            }
        }
        let seg = match seg.find('<') {
            Some(p) => seg[..p].trim(),
            None => seg.trim(),
        };
        let last = seg.rsplit("::").next().unwrap_or("").trim();
        if !last.is_empty() && word_at(last, 0) == last && !CPP_KEYWORDS.contains(&last) {
            out.push(last.to_string());
        }
    }
    out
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

fn cpp_path_is_test(path: &str) -> bool {
    if path_is_test(path) {
        return true;
    }
    let file = path.rsplit(|c| c == '/' || c == '\\').next().unwrap_or(path);
    let stem = file.rsplit_once('.').map(|(s, _)| s).unwrap_or(file);
    stem.ends_with("Test")
        || stem.ends_with("Tests")
        || stem.ends_with("_test")
        || stem.ends_with("_tests")
        || stem.ends_with("_unittest")
        || stem.ends_with("_spec")
        || stem.ends_with(".test")
        || stem.starts_with("Test")
}

fn path_is_header(path: &str) -> bool {
    let file = path.rsplit(|c| c == '/' || c == '\\').next().unwrap_or(path);
    match file.rfind('.') {
        Some(d) => {
            let ext = &file[d + 1..];
            matches!(ext.to_ascii_lowercase().as_str(), "h" | "hpp" | "hh" | "hxx" | "h++" | "inl")
        }
        None => false,
    }
}

fn push_typed(typed: &mut Vec<(String, String)>, name: &str, ty: &str) {
    if name.is_empty() || ty.is_empty() || name.len() > 64 || ty.len() > 64 {
        return;
    }
    if CPP_KEYWORDS.contains(&name) || CPP_KEYWORDS.contains(&ty) {
        return;
    }
    if !name.chars().next().map(|c| c.is_alphabetic() || c == '_').unwrap_or(false) {
        return;
    }
    if !typed.iter().any(|(n, t)| n == name && t == ty) {
        typed.push((name.to_string(), ty.to_string()));
    }
    // Qualified type names also yield a simple-name fallback hint (ns::Order -> Order).
    let simple = if ty.contains('.') { ty.rsplit('.').next().unwrap_or(ty) } else { ty.rsplit("::").next().unwrap_or(ty) };
    if simple != ty
        && !simple.is_empty()
        && !CPP_BUILTIN_TYPES.contains(&simple)
        && !CPP_KEYWORDS.contains(&simple)
        && !typed.iter().any(|(n, t)| n == name && t == simple)
    {
        typed.push((name.to_string(), simple.to_string()));
    }
}

fn base_last(base: &str) -> &str {
    base.rsplit("::").next().unwrap_or(base)
}

fn is_builtin_type(base: &str) -> bool {
    let last = base_last(base);
    CPP_BUILTIN_TYPES.contains(&last) || CPP_BUILTIN_TYPES.contains(&base)
}

/// Parse a C++ type expression at `pos`: qualifiers, qualified name, optional
/// template args, pointer/reference/array suffixes. Returns (base, args, end).
fn parse_cpp_type(s: &str, pos: usize) -> Option<(String, Option<String>, usize)> {
    let b = s.as_bytes();
    let mut p = skip_hspace(b, pos);
    loop {
        p = skip_hspace(b, p);
        let w = word_at(s, p);
        if !w.is_empty() && CPP_TYPE_QUALIFIERS.contains(&w) {
            p += w.len();
            continue;
        }
        break;
    }
    let first = word_at(s, p);
    if first.is_empty() {
        return None;
    }
    let mut base = String::from(first);
    p += first.len();
    loop {
        let q = skip_hspace(b, p);
        if q + 1 < b.len() && b[q] == b':' && b[q + 1] == b':' {
            let nq = skip_hspace(b, q + 2);
            let w = word_at(s, nq);
            if w.is_empty() {
                break;
            }
            base.push_str("::");
            base.push_str(w);
            p = nq + w.len();
            continue;
        }
        break;
    }
    let mut args: Option<String> = None;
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
            args = Some(s[q + 1..k - 1].to_string());
            p = k;
        }
    }
    loop {
        let k = skip_hspace(b, p);
        if k >= b.len() {
            break;
        }
        match b[k] {
            b'*' | b'&' => p = k + 1,
            b'[' => {
                let mut m = k + 1;
                while m < b.len() && b[m] != b']' {
                    m += 1;
                }
                if m < b.len() {
                    p = m + 1;
                } else {
                    break;
                }
            }
            _ => {
                let w = word_at(s, k);
                if w == "const" || w == "volatile" {
                    p = k + w.len();
                } else {
                    break;
                }
            }
        }
    }
    Some((base, args, p))
}

/// Convert a parsed type into a typed-variable hint, unwrapping smart pointers
/// and std::make_* results. Returns None for builtin/STL value types.
fn type_hint_from(base: &str, args: Option<&str>) -> Option<String> {
    let last = base_last(base);
    if SMART_WRAPPERS.contains(&last) {
        if let Some(a) = args {
            if let Some((inner_base, inner_args, _)) = parse_cpp_type(a.trim(), 0) {
                return type_hint_from(&inner_base, inner_args.as_deref());
            }
        }
        return None;
    }
    if is_builtin_type(base) {
        return None;
    }
    Some(base.to_string())
}

/// Parse a type and return a hint (or None). Handles casts and make_* wrappers.
fn hint_from_type_at(s: &str, pos: usize) -> Option<(String, usize)> {
    let (base, args, end) = parse_cpp_type(s, pos)?;
    let hint = type_hint_from(&base, args.as_deref())?;
    Some((hint, end))
}

/// First top-level marker among '(', '{', '=', ';' with C++ angle-bracket,
/// bracket, and `operator<sym>` awareness.
fn first_sig_cpp(ms: &str, start: usize) -> Option<(u8, usize)> {
    let b = ms.as_bytes();
    let mut i = start.min(b.len());
    let mut bracket = 0i32;
    let mut angle = 0i32;
    while i < b.len() {
        let c = b[i];
        if is_ident_start_byte(c) {
            let w = word_at(ms, i);
            if w == "operator" {
                let mut k = skip_hspace(b, i + w.len());
                if k < b.len() && b[k] == b'(' {
                    // operator()(...) : skip the name parens
                    k += 1;
                } else {
                    while k < b.len() && !b[k].is_ascii_whitespace() && b[k] != b'(' && is_ident_byte(b[k]) == false && b[k] != b'<' && b[k] != b'>' && b[k] != b'=' {
                        k += 1;
                    }
                    // allow symbol operators including <, >, =, (), [], etc.
                    while k < b.len() && !b[k].is_ascii_whitespace() && b[k] != b'(' {
                        k += 1;
                    }
                }
                i = k;
                continue;
            }
            i += w.len();
            continue;
        }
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
            b'(' if angle <= 0 && bracket <= 0 => return Some((b'(', i)),
            b'{' if angle <= 0 && bracket <= 0 => return Some((b'{', i)),
            b';' if angle <= 0 && bracket <= 0 => return Some((b';', i)),
            b'=' if angle <= 0 && bracket <= 0 => {
                if i + 1 < b.len() && (b[i + 1] == b'=' || b[i + 1] == b'>') {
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

/// Strip a leading `template <...>` clause on the same line (returns remaining
/// slice and its byte offset in `ms`), or None when malformed/unclosed.
fn strip_template_prefix(ms: &str, start: usize) -> Option<(usize, bool)> {
    let b = ms.as_bytes();
    let p = skip_hspace(b, start);
    let w = word_at(ms, p);
    if w != "template" {
        return Some((p, false));
    }
    let q = skip_hspace(b, p + w.len());
    if q >= b.len() || b[q] != b'<' {
        return None;
    }
    let mut depth = 0i32;
    let mut k = q;
    while k < b.len() {
        match b[k] {
            b'<' => depth += 1,
            b'>' => {
                depth -= 1;
                if depth == 0 {
                    return Some((k + 1, true));
                }
            }
            _ => {}
        }
        k += 1;
    }
    None
}

/// Skip leading C++ attributes `[[...]]` on the line. Returns new position.
fn skip_attributes_cpp(ctx: &Ctx, li: usize, mut pos: usize) -> usize {
    let ms = ctx.line(li);
    let b = ms.as_bytes();
    loop {
        let p = skip_hspace(b, pos);
        if p + 1 < b.len() && b[p] == b'[' && b[p + 1] == b'[' {
            let open_abs = ctx.abs(li, p);
            if let Some(close_abs) = ctx.close(open_abs) {
                if ctx.line_at(close_abs) == (li + 1) as u32 {
                    pos = (close_abs - ctx.li.start(li)) + 1;
                    continue;
                }
            }
        }
        return p;
    }
}

/// Callable name before `op` allowing templates; returns (name, name_col, is_operator).
fn callable_name_before_cpp(ms: &str, start: usize, op: usize) -> Option<(String, usize, bool)> {
    let b = ms.as_bytes();
    // operator functions: last `operator` keyword before op
    let head = &ms[start..op];
    if let Some(rel) = find_last_word(head, "operator") {
        let op_start = start + rel;
        let sym: String = head[rel + "operator".len()..].chars().filter(|c| !c.is_whitespace()).collect();
        return Some((format!("operator{}", sym), op_start, true));
    }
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
    Some((ms[e..end].to_string(), e, false))
}

fn find_last_word(s: &str, word: &str) -> Option<usize> {
    let b = s.as_bytes();
    let w = word.as_bytes();
    if w.len() > b.len() {
        return None;
    }
    let mut i = b.len() - w.len();
    loop {
        if &b[i..i + w.len()] == w
            && (i == 0 || !is_ident_byte(b[i - 1]))
            && (i + w.len() == b.len() || !is_ident_byte(b[i + w.len()]))
        {
            return Some(i);
        }
        if i == 0 {
            break;
        }
        i -= 1;
    }
    None
}

/// Walk `A::B::` scope qualifiers immediately before `name_col`. Returns
/// (chain segments outermost-first, column where the first chain segment starts).
fn walk_scope_chain(ms: &str, name_col: usize) -> (Vec<String>, usize) {
    let b = ms.as_bytes();
    let mut chain_rev: Vec<String> = Vec::new();
    let mut cur = name_col;
    let mut chain_start = name_col;
    loop {
        let mut k = cur;
        while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') {
            k -= 1;
        }
        if k >= 2 && b[k - 1] == b':' && b[k - 2] == b':' {
            let mut e = k - 2;
            while e > 0 && (b[e - 1] == b' ' || b[e - 1] == b'\t') {
                e -= 1;
            }
            let mut s = e;
            while s > 0 && is_ident_byte(b[s - 1]) {
                s -= 1;
            }
            if s >= e || !is_ident_start_byte(b[s]) {
                break;
            }
            chain_rev.push(ms[s..e].to_string());
            cur = s;
            chain_start = s;
            continue;
        }
        break;
    }
    chain_rev.reverse();
    (chain_rev, chain_start)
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
        let t = part.trim_start();
        if t.is_empty() || t == "void" {
            continue;
        }
        // Function pointer parameter: contains `(*name)`; skip.
        if t.contains("(*") || t.contains("(&") {
            continue;
        }
        let (base_ty, _args, end) = match parse_cpp_type(t, 0) {
            Some(v) => v,
            None => continue,
        };
        let hint = match type_hint_from(&base_ty, _args.as_deref()) {
            Some(h) => h,
            None => continue,
        };
        let mut rest = t[end..].trim_start();
        // names can be prefixed by * or & if the type parser did not consume them
        while rest.starts_with('*') || rest.starts_with('&') {
            rest = rest[1..].trim_start();
        }
        let name = word_at(rest, 0);
        if name.is_empty() {
            continue;
        }
        let after = rest[name.len()..].trim_start();
        if after.is_empty() || after.starts_with('=') || after.starts_with(',') || after.starts_with('[') {
            push_typed(typed, name, &hint);
        }
    }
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
            b' ' | b'\t' | b',' | b'.' | b'?' | b'[' | b']' | b':' | b'*' | b'&' => {}
            _ if is_ident_byte(c) => {}
            _ => return None,
        }
        i += 1;
    }
    None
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

/// Receiver chain before an identifier in C++: `.`, `->` (normalized to `.`) and
/// `::` (kept as `::`), with optional template arguments on earlier segments.
fn cpp_receiver_chain(masked: &str, ident_start: usize) -> Option<String> {
    let b = masked.as_bytes();
    #[derive(Clone, Copy, PartialEq)]
    enum Op {
        Member,
        Scope,
    }
    let mut i = ident_start;
    let mut parts: Vec<(Op, &str)> = Vec::new();
    loop {
        let mut k = i;
        while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') {
            k -= 1;
        }
        let op = if k >= 2 && b[k - 2] == b'-' && b[k - 1] == b'>' {
            k -= 2;
            Op::Member
        } else if k >= 2 && b[k - 2] == b':' && b[k - 1] == b':' {
            k -= 2;
            Op::Scope
        } else if k >= 1 && b[k - 1] == b'.' {
            k -= 1;
            Op::Member
        } else {
            break;
        };
        while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') {
            k -= 1;
        }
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
        parts.push((op, &masked[s..k]));
        i = s;
    }
    if parts.is_empty() {
        return None;
    }
    parts.reverse();
    let mut out = String::from(parts[0].1);
    for (op, seg) in parts.iter().skip(1) {
        match op {
            Op::Scope => out.push_str("::"),
            Op::Member => out.push('.'),
        }
        out.push_str(seg);
    }
    Some(out)
}

fn extract_calls(ctx: &Ctx, pf: &mut ParsedFile, extra_headers: &BTreeSet<(u32, u32)>) {
    let b = ctx.masked.as_bytes();
    let n = b.len();
    // Lines that belong to preprocessor directives (including backslash continuations)
    // are not code call sites.
    let mut preproc_lines: BTreeSet<u32> = BTreeSet::new();
    {
        let mut cont = false;
        for li in 0..ctx.li.len() {
            let ms = ctx.line(li);
            let trimmed = ms.trim_start();
            if cont || trimmed.starts_with('#') {
                preproc_lines.insert((li + 1) as u32);
                cont = ms.trim_end().ends_with('\\');
            }
        }
    }
    let mut headers: BTreeSet<(u32, u32)> = BTreeSet::new();
    for d in &pf.defs {
        headers.insert((d.header_line, d.header_col));
    }
    for h in extra_headers {
        headers.insert(*h);
    }
    let mut i = 0usize;
    while i < n {
        let c = b[i];
        if is_ident_start(c) && (i == 0 || !is_ident_byte(b[i - 1])) {
            let j = ident_end(b, i);
            let name = &ctx.masked[i..j];
            if !CPP_KEYWORDS.contains(&name) {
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
                    let skip_line = trimmed.starts_with('#') || preproc_lines.contains(&line);
                    let attr_skip = if skip_line {
                        true
                    } else if trimmed.starts_with("[[") {
                        match trimmed.find("]]") {
                            Some(end) => i < line_start + (ms.len() - trimmed.len()) + end + 2,
                            None => true,
                        }
                    } else {
                        false
                    };
                    let tilde = {
                        let mut bk = i;
                        while bk > 0 && (b[bk - 1] == b' ' || b[bk - 1] == b'\t') {
                            bk -= 1;
                        }
                        bk > 0 && b[bk - 1] == b'~'
                    };
                    // Raw-string opener `R"delim(` leaves `delim(` visible in masked text.
                    let raw_delim = {
                        let mut bk = i;
                        while bk > 0 && (b[bk - 1] == b' ' || b[bk - 1] == b'\t') {
                            bk -= 1;
                        }
                        if bk > 0 && b[bk - 1] == b'"' {
                            let q = bk - 1;
                            let mut s = q;
                            while s > 0 && is_ident_byte(b[s - 1]) {
                                s -= 1;
                            }
                            matches!(&ctx.masked[s..q], "R" | "u8R" | "uR" | "UR" | "LR")
                        } else {
                            false
                        }
                    };
                    if !skip_line && !attr_skip && !tilde && !raw_delim && !headers.contains(&(line, col)) && name != "this" {
                        if pf.calls.len() >= MAX_CALLS_PER_FILE {
                            pf.truncated = true;
                            break;
                        }
                        pf.calls.push(CallSite {
                            callee: name.to_string(),
                            receiver: cpp_receiver_chain(ctx.masked, i),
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

/// Parse `#include`, `using namespace`, `using Alias = ...`, `using Ns::Type;`
/// and namespace aliases. Returns true when the line was consumed as an import.
fn parse_cpp_import(ctx: &Ctx, pf: &mut ParsedFile, li: usize, pos: usize) -> bool {
    let ms = ctx.line(li);
    let code = ctx.code_line(li);
    let b = ms.as_bytes();
    let line_no = (li + 1) as u32;
    if b.get(pos) == Some(&b'#') {
        let after = skip_hspace(b, pos + 1);
        let w = word_at(ms, after);
        if w == "include" {
            let q = skip_hspace(b, after + w.len());
            if q < code.len() && (code.as_bytes()[q] == b'"' || code.as_bytes()[q] == b'<') {
                let open = code.as_bytes()[q];
                let close = if open == b'"' { b'"' } else { b'>' };
                let start = q + 1;
                let mut e = start;
                while e < code.len() && code.as_bytes()[e] != close {
                    e += 1;
                }
                if e <= code.len() {
                    let raw = &code[start..e.min(code.len())];
                    if !raw.is_empty() {
                        let module = if open == b'<' { format!("<{}>", raw) } else { raw.to_string() };
                        if pf.imports.len() < MAX_IMPORTS_PER_FILE {
                            pf.imports.push(ImportStmt {
                                module,
                                start_line: line_no,
                                end_line: line_no,
                                bindings: vec![ImportBinding { local: "*".to_string(), original: "*".to_string(), kind: ImportKind::Glob }],
                            });
                        } else {
                            pf.truncated = true;
                        }
                    }
                }
            }
            // #include may continue with other directives only via macro; consume line.
            return true;
        }
        return false;
    }
    let w = word_at(ms, pos);
    if w == "using" {
        let q = skip_hspace(b, pos + w.len());
        let w2 = word_at(ms, q);
        if w2 == "namespace" {
            let r = skip_hspace(b, q + w2.len());
            // namespace path up to ';'
            let mut e = r;
            while e < b.len() && b[e] != b';' {
                e += 1;
            }
            let raw: String = ms[r..e].split_whitespace().collect();
            if !raw.is_empty() {
                let path = raw.replace('.', "::");
                if pf.imports.len() < MAX_IMPORTS_PER_FILE {
                    pf.imports.push(ImportStmt {
                        module: path,
                        start_line: line_no,
                        end_line: line_no,
                        bindings: vec![ImportBinding { local: "*".to_string(), original: "*".to_string(), kind: ImportKind::Glob }],
                    });
                } else {
                    pf.truncated = true;
                }
            }
            return true;
        }
        if w2 == "static_assert" {
            return false;
        }
        // using Alias = Ns::Type;  OR  using Ns::Type;
        let rest = &ms[q..];
        if let Some(eq) = rest.find('=') {
            let lhs = rest[..eq].trim();
            let rhs_all = rest[eq + 1..].trim();
            let rhs_end = rhs_all.find(';').unwrap_or(rhs_all.len());
            let rhs = rhs_all[..rhs_end].trim();
            if !lhs.is_empty() && word_at(lhs, 0) == lhs && !rhs.is_empty() {
                let clean_rhs: String = rhs.chars().filter(|c| !c.is_whitespace()).collect();
                let orig = clean_rhs.rsplit("::").next().unwrap_or("").to_string();
                if pf.imports.len() < MAX_IMPORTS_PER_FILE {
                    pf.imports.push(ImportStmt {
                        module: clean_rhs,
                        start_line: line_no,
                        end_line: line_no,
                        bindings: vec![ImportBinding { local: lhs.to_string(), original: orig, kind: ImportKind::Named }],
                    });
                } else {
                    pf.truncated = true;
                }
                return true;
            }
            return true;
        }
        // using Ns::Type;  (using-declaration)
        let semi = rest.find(';');
        let raw = match semi {
            Some(e) => &rest[..e],
            None => rest,
        };
        let clean: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
        if clean.contains("::") {
            let local = clean.rsplit("::").next().unwrap_or("").to_string();
            if !local.is_empty() {
                if pf.imports.len() < MAX_IMPORTS_PER_FILE {
                    pf.imports.push(ImportStmt {
                        module: clean,
                        start_line: line_no,
                        end_line: line_no,
                        bindings: vec![ImportBinding { local: local.clone(), original: local, kind: ImportKind::Named }],
                    });
                } else {
                    pf.truncated = true;
                }
            }
            return true;
        }
        // using Alias = ... handled above; plain using declaration skip.
        return semis_ok(rest);
    }
    if w == "namespace" {
        // namespace alias: namespace fs = std::filesystem;
        let q = skip_hspace(b, pos + w.len());
        let alias = word_at(ms, q);
        if !alias.is_empty() {
            let after_alias = skip_hspace(b, q + alias.len());
            if after_alias < b.len() && b[after_alias] == b'=' {
                let rhs = &ms[after_alias + 1..];
                let end = rhs.find(';').unwrap_or(rhs.len());
                let clean: String = rhs[..end].chars().filter(|c| !c.is_whitespace()).collect();
                if !clean.is_empty() && !clean.starts_with('(') {
                    if pf.imports.len() < MAX_IMPORTS_PER_FILE {
                        pf.imports.push(ImportStmt {
                            module: clean,
                            start_line: line_no,
                            end_line: line_no,
                            bindings: vec![ImportBinding {
                                local: alias.to_string(),
                                original: "__module__".to_string(),
                                kind: ImportKind::Namespace,
                            }],
                        });
                    } else {
                        pf.truncated = true;
                    }
                }
                return true;
            }
        }
    }
    false
}

fn semis_ok(s: &str) -> bool {
    s.contains(';') || s.contains('=')
}

/// Parse a gtest/Catch2 test block starting at the macro name `pos`.
/// Returns true when consumed.
fn parse_test_block(ctx: &Ctx, defs: &mut CppDefs, li: usize, pos: usize) -> bool {
    let ms = ctx.line(li);
    let code = ctx.code_line(li);
    let b = ms.as_bytes();
    let w = word_at(ms, pos);
    let is_gtest = TEST_MACROS_GTEST.contains(&w);
    let is_catch = TEST_MACROS_CATCH.contains(&w);
    if !is_gtest && !is_catch {
        return false;
    }
    let q = skip_hspace(b, pos + w.len());
    if q >= b.len() || b[q] != b'(' {
        return false;
    }
    let open_abs = ctx.abs(li, q);
    let close_abs = match ctx.close(open_abs) {
        Some(c) => c,
        None => return false,
    };
    let open_b = match find_body_brace(ctx, close_abs + 1, 20000) {
        Some(o) => o,
        None => return false,
    };
    let close_b = ctx.close(open_b).unwrap_or(open_b);
    let end_line = ctx.line_at(close_b);
    let header_line = (li + 1) as u32;
    let name = if is_gtest {
        // First two identifiers inside the macro parens, from the masked line.
        let close_col = if ctx.line_at(close_abs) == header_line {
            (close_abs - ctx.li.start(li)).min(ms.len())
        } else {
            ms.len()
        };
        let inner = if q + 1 <= close_col { &ms[q + 1..close_col] } else { "" };
        let mut parts: Vec<&str> = Vec::new();
        for part in inner.split(',') {
            let p = part.trim();
            let id = word_at(p, 0);
            if !id.is_empty() {
                parts.push(id);
            }
        }
        match parts.as_slice() {
            [a, b2, ..] => format!("{}.{}", a, b2),
            [a] => (*a).to_string(),
            _ => format!("test_{}", header_line),
        }
    } else {
        // Catch2 string literal content from the unmasked code view.
        let cb = code.as_bytes();
        let mut start_q = None;
        let mut k = q + 1;
        while k < cb.len() && k < code.len() {
            if cb[k] == b'"' {
                start_q = Some(k);
                break;
            }
            if cb[k] == b')' {
                break;
            }
            k += 1;
        }
        let mut text = String::new();
        if let Some(sq) = start_q {
            let mut e = sq + 1;
            while e < cb.len() {
                if cb[e] == b'\\' && e + 1 < cb.len() {
                    e += 1;
                    let first = cb[e];
                    let step = if first < 0x80 {
                        1
                    } else if first < 0xE0 {
                        2
                    } else if first < 0xF0 {
                        3
                    } else {
                        4
                    };
                    e = (e + step).min(cb.len());
                    continue;
                }
                if cb[e] == b'"' {
                    break;
                }
                e += 1;
            }
            if e <= cb.len() && sq + 1 <= e {
                text = code[sq + 1..e.min(code.len())].to_string();
            }
        }
        if text.is_empty() {
            format!("test_{}", header_line)
        } else {
            text
        }
    };
    let mut d = Def::new(name, None, DefKind::Function, header_line, end_line, header_line, pos as u32);
    d.is_test = true;
    d.exported = true;
    defs.add(d, true);
    true
}

pub(crate) fn parse(path: &str, ctx: &Ctx) -> ParsedFile {
    let mut pf = ParsedFile::new(Lang::Cpp);
    let file_test = cpp_path_is_test(path);
    let header_file = path_is_header(path);
    let n = ctx.li.len();
    let mut ns_stack: Vec<CppNsScope> = Vec::new();
    let mut ty_stack: Vec<CppTypeScope> = Vec::new();
    let mut typed: Vec<(String, String)> = Vec::new();
    let mut defs = CppDefs { pf: &mut pf, bodied: Vec::new(), all_headers: BTreeSet::new() };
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
        let pos = skip_hspace(b, 0);
        if pos >= b.len() {
            i += 1;
            continue;
        }
        let cur_ns = ns_stack.last().map(|s| s.path.clone()).unwrap_or_default();
        let cur_type: Option<(String, String, u32)> = ty_stack
            .last()
            .map(|t| (t.name.clone(), t.full_qual.clone(), t.close_line));

        // Preprocessor directives and #define macros.
        if b[pos] == b'#' {
            let after = skip_hspace(b, pos + 1);
            let w = word_at(ms, after);
            if w == "include" {
                parse_cpp_import(ctx, defs.pf, i, pos);
                i += 1;
                continue;
            }
            if w == "define" {
                let p = skip_hspace(b, after + w.len());
                let name = word_at(ms, p);
                if !name.is_empty() {
                    let mut end_idx = i;
                    while end_idx + 1 < n && ctx.line(end_idx).trim_end().ends_with('\\') && end_idx - i < 64 {
                        end_idx += 1;
                    }
                    let mut d = Def::new(name, None, DefKind::Macro, line_no, (end_idx + 1) as u32, line_no, p as u32);
                    d.exported = true;
                    defs.add(d, true);
                    i = end_idx + 1;
                    continue;
                }
            }
            i += 1;
            continue;
        }

        // Imports (#include, using..., namespace alias).
        if b[pos] == b'#' || word_at(ms, pos) == "using" || word_at(ms, pos) == "namespace" {
            if parse_cpp_import(ctx, defs.pf, i, pos) {
                // #include is a preprocessor line; using/namespace-alias lines are complete statements.
                i += 1;
                continue;
            }
        }

        // Namespace block: `namespace X {`, `inline namespace v {`, `namespace a::b {`.
        {
            let mut p = pos;
            let w0 = word_at(ms, p);
            if w0 == "inline" {
                let q = skip_hspace(b, p + w0.len());
                if word_at(ms, q) == "namespace" {
                    p = q;
                }
            }
            if word_at(ms, p) == "namespace" {
                // Block namespace (aliases were already consumed as imports).
                let q = skip_hspace(b, p + 9);
                let mut segments: Vec<String> = Vec::new();
                let mut k = q;
                let anon = k < b.len() && b[k] == b'{';
                if !anon {
                    let first = word_at(ms, k);
                    if !first.is_empty() {
                        segments.push(first.to_string());
                        k += first.len();
                        loop {
                            let kk = skip_hspace(b, k);
                            if kk + 1 < b.len() && b[kk] == b':' && b[kk + 1] == b':' {
                                let nn = word_at(ms, kk + 2);
                                if nn.is_empty() {
                                    break;
                                }
                                let nq = skip_hspace(b, kk + 2);
                                let _ = nq;
                                segments.push(nn.to_string());
                                k = skip_hspace(b, kk + 2) + nn.len();
                                continue;
                            }
                            break;
                        }
                    }
                    k = skip_hspace(b, k);
                    if k < b.len() && (b[k] == b'=' || b[k] == b';') {
                        // alias or invalid; skip line
                        i += 1;
                        continue;
                    }
                }
                // Find opening brace (same line or shortly after).
                let mut open_abs: Option<usize> = None;
                if k < b.len() && b[k] == b'{' {
                    open_abs = Some(ctx.abs(i, k));
                } else {
                    let start_abs = ctx.abs(i, k.min(b.len()));
                    let limit = (start_abs + 400).min(ctx.masked.len());
                    let mut m = start_abs;
                    while m < limit {
                        match ctx.masked.as_bytes()[m] {
                            b'{' => {
                                open_abs = Some(m);
                                break;
                            }
                            b';' | b'}' => break,
                            _ => m += 1,
                        }
                    }
                }
                if let Some(open) = open_abs {
                    let close_abs = ctx.close(open).unwrap_or(open);
                    let end_line = ctx.line_at(close_abs);
                    let full = if segments.is_empty() {
                        cur_ns.clone()
                    } else {
                        let chain = segments.join("::");
                        if cur_ns.is_empty() { chain } else { format!("{}::{}", cur_ns, chain) }
                    };
                    if !segments.is_empty() {
                        let display_name = full.clone();
                        let mut d = Def::new(display_name, None, DefKind::Module, line_no, end_line, line_no, q as u32);
                        d.exported = true;
                        defs.add(d, true);
                    }
                    ns_stack.push(CppNsScope { path: full, close_line: end_line });
                }
                i += 1;
                continue;
            }
        }

        // Template prefix + attributes.
        let mut tp = pos;
        let mut template_stripped = false;
        if word_at(ms, tp) == "template" {
            match strip_template_prefix(ms, tp) {
                Some((after_t, true)) => {
                    tp = after_t;
                    template_stripped = true;
                }
                Some((after_t, false)) => tp = after_t,
                None => {
                    // template <> spans lines; skip this line and let the declaration line be parsed later.
                    i += 1;
                    continue;
                }
            }
        }
        let after_attr = skip_attributes_cpp(ctx, i, tp);
        let _ = template_stripped;
        let head_pos = after_attr;
        if head_pos >= b.len() {
            i += 1;
            continue;
        }

        // --- test blocks (file/namespace scope; not inside class bodies) ---
        if cur_type.is_none() {
            let w = word_at(ms, head_pos);
            if TEST_MACROS_GTEST.contains(&w) || TEST_MACROS_CATCH.contains(&w) {
                if parse_test_block(ctx, &mut defs, i, head_pos) {
                    // Compute the body end line to skip the block.
                    let q = skip_hspace(b, head_pos + w.len());
                    if q < b.len() && b[q] == b'(' {
                        if let Some(cp) = ctx.close(ctx.abs(i, q)) {
                            if let Some(ob) = find_body_brace(ctx, cp + 1, 20000) {
                                let end_line = ctx.line_at(ctx.close(ob).unwrap_or(ob));
                                i = (end_line as usize).max(i + 1);
                                continue;
                            }
                        }
                    }
                    i += 1;
                    continue;
                }
            }
        }

        // --- type declarations: class / struct / union / enum ---
        {
            let w = word_at(ms, head_pos);
            let is_enum = w == "enum";
            let is_type_kw = matches!(w, "class" | "struct" | "union") || is_enum;
            if is_type_kw {
                let mut p = skip_hspace(b, head_pos + w.len());
                if is_enum {
                    let w2 = word_at(ms, p);
                    if w2 == "class" || w2 == "struct" {
                        p = skip_hspace(b, p + w2.len());
                    }
                }
                p = skip_attributes_cpp(ctx, i, p);
                // Collect name candidates before `{`, `:`, `;`, `(`.
                let mut idents: Vec<(String, usize)> = Vec::new();
                let mut q = p;
                let mut stop = b'?';
                let mut stop_at = b.len();
                while q < b.len() {
                    let c = b[q];
                    if c == b'{' || c == b':' || c == b';' || c == b'(' {
                        stop = c;
                        stop_at = q;
                        break;
                    }
                    if is_ident_start_byte(c) {
                        let iw = word_at(ms, q);
                        if iw == "alignas" {
                            let qq = skip_hspace(b, q + iw.len());
                            if qq < b.len() && b[qq] == b'(' {
                                if let Some(cl) = ctx.close(ctx.abs(i, qq)) {
                                    if ctx.line_at(cl) == line_no {
                                        q = (cl - ctx.li.start(i)) + 1;
                                        continue;
                                    }
                                }
                            }
                        }
                        if !matches!(iw, "final" | "alignas" | "sealed") {
                            idents.push((iw.to_string(), q));
                        }
                        q += iw.len();
                        continue;
                    }
                    q += 1;
                }
                let _ = (skip_hspace(b, stop_at), stop_at);
                // A type definition may put its '{' (or base-list ':') on a later line.
                let looks_like_type = stop == b'{' || stop == b':' || stop == b'?';
                if !idents.is_empty() && looks_like_type && stop != b'(' {
                    let (name, name_col) = if idents.len() == 1 {
                        idents[0].clone()
                    } else {
                        let first = &idents[0].0;
                        let macro_like = first.chars().all(|c| c.is_ascii_uppercase() || c == '_' || c.is_ascii_digit())
                            && first.chars().any(|c| c.is_ascii_uppercase());
                        if macro_like {
                            idents[idents.len() - 1].clone()
                        } else {
                            idents[0].clone()
                        }
                    };
                    // Verify there is no top-level '(' before '{' unless it is alignas(...)
                    let name_end_abs = ctx.abs(i, name_col + name.len());
                    let brace = find_body_brace(ctx, name_end_abs, 4000);
                    if let Some(open) = brace {
                        // Ensure the brace belongs to this declaration: the text before it
                        // must not contain a top-level '(' (would be a function).
                        let paren_before = {
                            let seg = &ctx.masked[name_end_abs..open];
                            let sb = seg.as_bytes();
                            let mut bad = false;
                            let mut k = 0usize;
                            let mut angle = 0i32;
                            while k < sb.len() {
                                match sb[k] {
                                    b'<' => angle += 1,
                                    b'>' => {
                                        if angle > 0 {
                                            angle -= 1;
                                        }
                                    }
                                    b'(' if angle <= 0 => {
                                        bad = true;
                                        break;
                                    }
                                    _ => {}
                                }
                                k += 1;
                            }
                            bad
                        };
                        if !paren_before {
                            let close_abs = ctx.close(open).unwrap_or(open);
                            let end_line = ctx.line_at(close_abs);
                            let kind = if is_enum {
                                DefKind::Enum
                            } else if w == "class" {
                                DefKind::Class
                            } else {
                                DefKind::Struct
                            };
                            let qual = match ty_stack.last() {
                                Some(t) => Some(t.full_qual.clone()),
                                None => if cur_ns.is_empty() { None } else { Some(cur_ns.clone()) },
                            };
                            let mut d = Def::new(name.clone(), qual.clone(), kind, line_no, end_line, line_no, name_col as u32);
                            d.exported = true;
                            defs.add(d, true);
                            if ty_stack.is_empty() && defs.pf.bases.is_empty() && kind != DefKind::Enum {
                                let bases = cpp_bases_from_header(ms, name_col + name.len());
                                if !bases.is_empty() {
                                    defs.pf.bases = bases;
                                }
                            }
                            if kind == DefKind::Enum {
                                i = (end_line as usize).max(i + 1);
                                continue;
                            }
                            let full_qual = match &qual {
                                Some(qn) if !qn.is_empty() => format!("{}::{}", qn, name),
                                _ => name.clone(),
                            };
                            ty_stack.push(CppTypeScope { name: name.clone(), full_qual, close_line: end_line });
                            i += 1;
                            continue;
                        }
                    }
                } else if is_type_kw && w != "enum" && stop == b';' {
                    // Forward declaration `class Foo;` – skip.
                    i += 1;
                    continue;
                }
            }
        }

        let in_type = cur_type.as_ref().map(|(_, _, cl)| line_no <= *cl).unwrap_or(false);
        let rg = first_sig_cpp(ms, head_pos);

        // --- class member scope: methods and fields ---
        if in_type {
            let (type_name, type_full, _) = cur_type.clone().unwrap();
            let _ = type_full;
            if let Some((b'(', op)) = rg {
                if let Some((mut name, mut name_col, _is_op)) = callable_name_before_cpp(ms, head_pos, op) {
                    // destructor
                    if name_col > head_pos && b[name_col - 1] == b'~' {
                        name_col -= 1;
                        name = format!("~{}", name);
                    }
                    let (chain, chain_start) = walk_scope_chain(ms, name_col);
                    let prefix = &ms[head_pos..chain_start];
                    let rem = strip_leading_specifiers(prefix).trim();
                    if !has_bad_word(prefix) {
                        let is_dtor = name.starts_with('~');
                        let is_ctor = chain.is_empty() && rem.is_empty() && name == type_name;
                        let is_method = is_dtor || (!rem.is_empty() && !rem.contains('='));
                        if is_ctor || is_method {
                            let qual = if chain.is_empty() {
                                Some(type_name.clone())
                            } else {
                                Some(chain[chain.len() - 1].clone())
                            };
                            if let Some(el) = finish_cpp_callable(ctx, i, op, qual.clone(), name.clone(), name_col, true, file_test, &mut typed) {
                                let mut d = Def::new(name, qual, DefKind::Method, line_no, el.0, line_no, name_col as u32);
                                d.is_test = file_test;
                                d.exported = true;
                                defs.add(d, el.1);
                                i = (el.0 as usize).max(i + 1);
                                continue;
                            }
                        }
                    }
                }
            }
            // field / constant declaration
            if let Some((mk, mcol)) = rg {
                if mk == b'=' || mk == b';' || mk == b'{' || mk == b',' {
                    let raw_before = ms[head_pos..mcol].trim_end();
                    let before = cut_top_level_comma(raw_before).trim_end();
                    let bb = before.as_bytes();
                    let mut ne = before.len();
                    while ne > 0 && is_ident_byte(bb[ne - 1]) {
                        ne -= 1;
                    }
                    let fname = &before[ne..];
                    if !fname.is_empty() && !CPP_KEYWORDS.contains(&fname) {
                        let type_part = before[..ne].trim_end();
                        let first_w = word_at(type_part, 0);
                        if !first_w.is_empty() && !BAD_FIELD_TYPE_WORDS.contains(&first_w) {
                            if let Some((base_ty, args, _end)) = parse_cpp_type(type_part, 0) {
                                let hint = type_hint_from(&base_ty, args.as_deref());
                                let is_const = type_part.split_whitespace().any(|w| w == "const" || w == "constexpr");
                                let kind = if is_const { DefKind::Constant } else { DefKind::Variable };
                                let end_line = statement_end_line(ctx, ctx.li.start(i), 40);
                                let name_col_abs = head_pos + ne;
                                let mut d = Def::new(fname, Some(type_name.clone()), kind, line_no, end_line, line_no, name_col_abs as u32);
                                d.exported = true;
                                defs.add(d, false);
                                if let Some(h) = hint {
                                    push_typed(&mut typed, fname, &h);
                                }
                                i = (end_line as usize).max(i + 1);
                                continue;
                            }
                        }
                    }
                }
            }
            // Other member lines (access specifiers, using, friend, static_assert): skip.
            i += 1;
            continue;
        }

        // --- file/namespace scope: function definitions / declarations ---
        if let Some((b'(', op)) = rg {
            let first_w = word_at(ms, head_pos);
            if !BAD_FIELD_TYPE_WORDS.contains(&first_w) {
                if let Some((mut name, mut name_col, _is_op)) = callable_name_before_cpp(ms, head_pos, op) {
                    if name_col > head_pos && b[name_col - 1] == b'~' {
                        name_col -= 1;
                        name = format!("~{}", name);
                    }
                    let (chain, chain_start) = walk_scope_chain(ms, name_col);
                    let prefix = &ms[head_pos..chain_start];
                    let rem = strip_leading_specifiers(prefix).trim();
                    if !has_bad_word(prefix) && !rem.contains('=') {
                        let is_free = chain.is_empty();
                        let ok = if is_free {
                            !rem.is_empty() && !rem.ends_with('~')
                        } else {
                            true
                        };
                        if ok {
                            if let Some((el, has_body)) = finish_cpp_callable(ctx, i, op, None, name.clone(), name_col, false, file_test, &mut typed) {
                                if has_body || header_file {
                                    let qual = if chain.is_empty() {
                                        None
                                    } else {
                                        Some(chain[chain.len() - 1].clone())
                                    };
                                    let kind = if chain.is_empty() { DefKind::Function } else { DefKind::Method };
                                    let mut d = Def::new(name, qual, kind, line_no, el, line_no, name_col as u32);
                                    d.is_test = file_test;
                                    d.exported = true;
                                    defs.add(d, has_body);
                                }
                                i = (el as usize).max(i + 1);
                                continue;
                            }
                        }
                    }
                }
            }
            i += 1;
            continue;
        }

        // Out-of-line constructors/destructors/operators whose header may start with `Foo::Foo(`
        // are already covered above. Everything else at this scope is ignored.
        i += 1;
    }

    defs.drop_bodyless_duplicates();
    let all_headers = defs.all_headers.clone();
    scan_typed_vars(ctx, &mut typed);
    defs.pf.typed_vars = typed;
    extract_calls(ctx, &mut defs.pf, &all_headers);
    let mut out = ParsedFile::new(Lang::Cpp);
    std::mem::swap(&mut out, defs.pf);
    out
}

/// Return the prefix of `s` before its first top-level comma (outside <>, [], ()).
fn cut_top_level_comma(s: &str) -> &str {
    let b = s.as_bytes();
    let mut angle = 0i32;
    let mut paren = 0i32;
    let mut bracket = 0i32;
    let mut i = 0usize;
    while i < b.len() {
        match b[i] {
            b'<' => angle += 1,
            b'>' => {
                if angle > 0 {
                    angle -= 1;
                }
            }
            b'(' => paren += 1,
            b')' => paren -= 1,
            b'[' => bracket += 1,
            b']' => bracket -= 1,
            b',' if angle <= 0 && paren <= 0 && bracket <= 0 => return &s[..i],
            _ => {}
        }
        i += 1;
    }
    s
}

/// Resolve body/span for a C++ callable whose parameter list opens at column `op`
/// on line `li`. Returns (end_line, has_body) and records parameter typed hints.
fn finish_cpp_callable(
    ctx: &Ctx,
    li: usize,
    op: usize,
    _qual: Option<String>,
    _name: String,
    _name_col: usize,
    _in_type: bool,
    _file_test: bool,
    typed: &mut Vec<(String, String)>,
) -> Option<(u32, bool)> {
    let open_abs = ctx.abs(li, op);
    let close_abs = ctx.close(open_abs)?;
    collect_params(ctx, open_abs, close_abs, typed);
    let ml = ctx.masked.len();
    let limit = (close_abs + 1 + 20000).min(ml);
    let mb = ctx.masked.as_bytes();
    let mut k = close_abs + 1;
    let mut bracelet: Option<usize> = None;
    let mut semi: Option<usize> = None;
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
                bracelet = Some(k);
                break;
            }
            b';' => {
                semi = Some(k);
                break;
            }
            b'}' => break,
            _ => k += 1,
        }
    }
    if let Some(open) = bracelet {
        let close = ctx.close(open).unwrap_or(open);
        let end_line = ctx.line_at(close);
        Some((end_line, true))
    } else if let Some(s) = semi {
        Some((ctx.line_at(s), false))
    } else {
        None
    }
}

/// C++ typed-variable hints from declarations, range-for, catch, auto and new.
fn scan_typed_vars(ctx: &Ctx, typed: &mut Vec<(String, String)>) {
    let n = ctx.li.len();
    for li in 0..n {
        let ms = ctx.line(li);
        let b = ms.as_bytes();
        let mut pos = skip_hspace(b, 0);
        if pos >= b.len() || b[pos] == b'#' {
            continue;
        }
        pos = skip_attributes_cpp(ctx, li, pos);
        if pos >= b.len() {
            continue;
        }
        // Declarations at line start and after one-line block separators.
        scan_cpp_decl_segment(&ms[pos..], typed);
        let mut q = pos;
        while q < b.len() {
            if matches!(b[q], b'{' | b'}' | b';') {
                let nq = skip_hspace(b, q + 1);
                if nq > q + 1 && nq < b.len() {
                    scan_cpp_decl_segment(&ms[nq..], typed);
                }
            }
            q += 1;
        }
        // range-for `for (const Type& x : items)` and catch `catch (const Type& e)`
        let kw_at = [find_word_ms(ms, "for"), find_word_ms(ms, "catch")]
            .into_iter()
            .flatten()
            .min();
        if let Some(kw) = kw_at {
            let tail = &ms[kw..];
            if let Some(op) = tail.find('(') {
                let inner = tail[op + 1..].trim_start();
                let (base, args, end) = match parse_cpp_type(inner, 0) {
                    Some(v) => v,
                    None => (String::new(), None, 0),
                };
                if !base.is_empty() && base_last(&base) != "auto" {
                    let mut rest = inner[end..].trim_start();
                    while rest.starts_with('*') || rest.starts_with('&') {
                        rest = rest[1..].trim_start();
                    }
                    let name = word_at(rest, 0);
                    if !name.is_empty() {
                        let after = rest[name.len()..].trim_start();
                        if after.starts_with(':') || after.starts_with(')') || after.starts_with('=') {
                            if let Some(hint) = type_hint_from(&base, args.as_deref()) {
                                push_typed(typed, name, &hint);
                            }
                        }
                    }
                }
            }
        }
        // `lhs = new Type(...)` assignments
        let mut search = 0usize;
        while let Some(idx) = find_word_from(ms, "new", search) {
            search = idx + 3;
            let after_new = skip_hspace(b, idx + 3);
            let before_ok = idx == 0 || !is_ident_byte(b[idx - 1]);
            if !before_ok || b[idx] != b'n' {
                continue;
            }
            if after_new >= b.len() || !is_ident_start_byte(b[after_new]) {
                continue;
            }
            let (base, args, _end) = match parse_cpp_type(ms, after_new) {
                Some(v) => v,
                None => continue,
            };
            let hint = match type_hint_from(&base, args.as_deref()) {
                Some(h) => h,
                None => continue,
            };
            let mut k = idx;
            while k > 0 && (b[k - 1] == b' ' || b[k - 1] == b'\t') {
                k -= 1;
            }
            if k == 0 || b[k - 1] != b'=' {
                continue;
            }
            let prev = if k >= 2 { b[k - 2] } else { 0 };
            if matches!(prev, b'=' | b'!' | b'<' | b'>') {
                continue;
            }
            let mut lhs_end = k - 1;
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
            if CPP_KEYWORDS.contains(&lhs) {
                continue;
            }
            push_typed(typed, lhs, &hint);
        }
    }
}

/// Try to read one variable declaration at the start of `s`.
fn scan_cpp_decl_segment(s: &str, typed: &mut Vec<(String, String)>) {
    let b = s.as_bytes();
    let first = word_at(s, 0);
    let bad_lead = matches!(
        first,
        "if" | "for" | "while" | "switch" | "catch" | "try" | "return" | "throw" | "new"
            | "delete" | "else" | "do" | "goto" | "case" | "default" | "break" | "continue"
            | "using" | "typedef" | "namespace" | "template" | "class" | "struct" | "union"
            | "enum" | "friend" | "static_assert" | "public" | "private" | "protected"
            | "operator" | "co_return" | "co_await" | "co_yield"
    );
    if bad_lead || first.is_empty() {
        return;
    }
    if first == "auto" {
        let mut p = skip_hspace(b, 4);
        while p < b.len() && (b[p] == b'*' || b[p] == b'&') {
            p += 1;
        }
        p = skip_hspace(b, p);
        let name = word_at(s, p);
        if !name.is_empty() {
            let q = skip_hspace(b, p + name.len());
            if q < b.len() && b[q] == b'=' {
                let rhs_pos = skip_hspace(b, q + 1);
                if let Some((hint, _)) = auto_rhs_hint(s, rhs_pos) {
                    push_typed(typed, name, &hint);
                }
            }
        }
        return;
    }
    let p2 = skip_modifiers_cpp(s, 0);
    if let Some((base, args, end)) = parse_cpp_type(s, p2) {
        let first_t = base_last(&base);
        if CPP_KEYWORDS.contains(&first_t) {
            return;
        }
        let hint = match type_hint_from(&base, args.as_deref()) {
            Some(h) => h,
            None => return,
        };
        let rest = s[end..].trim_start();
        let name = word_at(rest, 0);
        if name.is_empty() || CPP_KEYWORDS.contains(&name) {
            return;
        }
        let after = rest[name.len()..].trim_start();
        let after = if after.starts_with('[') {
            match after.find(']') {
                Some(e) => after[e + 1..].trim_start(),
                None => after,
            }
        } else {
            after
        };
        let ok_end = after.is_empty()
            || after.starts_with('=')
            || after.starts_with(';')
            || after.starts_with(',')
            || after.starts_with('(')
            || after.starts_with('{')
            || after.starts_with(')')
            || after.starts_with(':');
        if ok_end && !after.starts_with('(') && !after.starts_with("::") {
            push_typed(typed, name, &hint);
        }
    }
}
/// Hint for `auto x = <rhs>` starting at `rhs_pos`.
fn auto_rhs_hint(ms: &str, rhs_pos: usize) -> Option<(String, usize)> {
    let b = ms.as_bytes();
    let p = skip_hspace(b, rhs_pos);
    if p >= b.len() {
        return None;
    }
    // new Type(...)
    let w = word_at(ms, p);
    if w == "new" {
        let q = skip_hspace(b, p + 3);
        return hint_from_type_at(ms, q);
    }
    if CPP_CASTS.contains(&w) {
        let q = skip_hspace(b, p + w.len());
        if q < b.len() && b[q] == b'<' {
            let mut depth = 0i32;
            let mut k = q;
            while k < b.len() {
                match b[k] {
                    b'<' => depth += 1,
                    b'>' => {
                        depth -= 1;
                        if depth == 0 {
                            return hint_from_type_at(ms, q + 1);
                        }
                    }
                    _ => {}
                }
                k += 1;
            }
        }
        return None;
    }
    let (base, args, end) = parse_cpp_type(ms, p)?;
    let last = base_last(&base);
    if MAKE_WRAPPERS.contains(&last) {
        if let Some(a) = args.as_deref() {
            let (ib, iargs, _) = parse_cpp_type(a.trim(), 0)?;
            let hint = type_hint_from(&ib, iargs.as_deref())?;
            return Some((hint, end));
        }
        return None;
    }
    let hint = type_hint_from(&base, args.as_deref())?;
    let q = skip_hspace(b, end);
    if q < b.len() && (b[q] == b'(' || b[q] == b'{') && !base.starts_with("std::") {
        // Direct construction / functional cast `Order(...)` or `ns::Order{...}`.
        return Some((hint, end));
    }
    None
}