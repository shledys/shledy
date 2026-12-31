//! Dependency-free, position-preserving lexer/masker for Shledy 0.7.
//!
//! The masker never rewrites or removes bytes without leaving a same-sized hole:
//! comments become spaces in `code`, string-like literal contents become spaces
//! in `masked`, and every `\n` / `\r` stays at its original byte offset.

/// Source languages understood by [`mask`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lang {
    JavaScript,
    TypeScript,
    Python,
    Rust,
    Go,
    GdScript,
    CSharp,
    Java,
    Cpp,
    Other,
}

/// The two position-preserving views of a source file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Masked {
    /// Same byte length as input text. Comments (line/block/doc/shebang) replaced
    /// byte-for-byte with ASCII space 0x20, except '\n' and '\r' preserved.
    /// Strings kept verbatim. Other bytes unchanged.
    pub code: Vec<u8>,
    /// Same byte length as input text. Comments blanked as in `code`, AND the
    /// contents of string literals blanked to ASCII space (newlines preserved
    /// inside multiline strings), while keeping the opening/closing delimiter
    /// bytes. Outside strings identical to `code`.
    pub masked: Vec<u8>,
}

/// Extension-based detection on the final path segment, case-insensitive.
///
/// Both `/` and `\` are treated as path separators so Windows-style paths work
/// regardless of the host platform. Only the final segment is inspected.
pub fn detect_lang(path: &str) -> Lang {
    let segment = path.rsplit(|c| c == '/' || c == '\\').next().unwrap_or("");
    let ext = match segment.rfind('.') {
        Some(dot) if dot + 1 < segment.len() => &segment[dot + 1..],
        _ => return Lang::Other,
    };
    if ext.eq_ignore_ascii_case("js")
        || ext.eq_ignore_ascii_case("jsx")
        || ext.eq_ignore_ascii_case("mjs")
        || ext.eq_ignore_ascii_case("cjs")
    {
        Lang::JavaScript
    } else if ext.eq_ignore_ascii_case("ts")
        || ext.eq_ignore_ascii_case("tsx")
        || ext.eq_ignore_ascii_case("mts")
        || ext.eq_ignore_ascii_case("cts")
    {
        Lang::TypeScript
    } else if ext.eq_ignore_ascii_case("py") || ext.eq_ignore_ascii_case("pyw") {
        Lang::Python
    } else if ext.eq_ignore_ascii_case("rs") {
        Lang::Rust
    } else if ext.eq_ignore_ascii_case("go") {
        Lang::Go
    } else if ext.eq_ignore_ascii_case("gd") {
        Lang::GdScript
    } else if ext.eq_ignore_ascii_case("cs") {
        Lang::CSharp
    } else if ext.eq_ignore_ascii_case("java") {
        Lang::Java
    } else if ext.eq_ignore_ascii_case("cpp")
        || ext.eq_ignore_ascii_case("cc")
        || ext.eq_ignore_ascii_case("cxx")
        || ext.eq_ignore_ascii_case("c++")
        || ext.eq_ignore_ascii_case("hpp")
        || ext.eq_ignore_ascii_case("hh")
        || ext.eq_ignore_ascii_case("hxx")
        || ext.eq_ignore_ascii_case("h++")
        || ext.eq_ignore_ascii_case("h")
        || ext.eq_ignore_ascii_case("inl")
    {
        // Heuristic: headers are treated as C++ (including .h, which could also
        // be C or Objective-C; .c is intentionally not claimed).
        Lang::Cpp
    } else {
        Lang::Other
    }
}

/// Mask comments and literals in `text` according to `lang`.
///
/// Guarantees:
/// * both output vectors have exactly `text.len()` bytes,
/// * both output vectors are valid UTF-8,
/// * every `\n` and `\r` remains at its original byte offset in both vectors,
/// * never panics, including on empty input, BOMs, CRLF, Unicode and unterminated
///   constructs,
/// * linear work in the input length (every byte belongs to at most one scanned
///   comment/literal span).
///
/// Intentional simplifications:
/// * JS/TS template literals are blanked as a whole, including every `${...}`
///   interpolation (only the outer backticks survive in `masked`). Nested
///   templates, strings, comments, regexes and balanced braces inside the
///   interpolation are understood only to locate the real closing backtick.
///   Regex flags after a closing `/` are consumed and blanked with the literal.
/// * Python f-strings (and b/f/r/u prefixes generally) are blanked as whole
///   strings; prefix letters stay as code in `masked`. Raw prefixes still treat a
///   backslash-escaped quote as escaped, so the literal does not end early.
/// * Rust raw strings keep their prefix, hashes and quotes as delimiters in
///   `masked`; only the raw content is blanked. A `'` is a char literal only
///   when a complete short pattern follows; otherwise it is left as code so
///   lifetimes (`&'a str`, `'static`, `Foo<'a>`) survive. Byte/C string prefixes
///   (`b"`, `c"`, `b'`) remain outside the quotes as code.
/// * GDScript uses the same comment/string rules as Python; `r`, `&` and `^`
///   prefixes stay outside the quote delimiters as code. Single-quoted literals
///   stop at an unescaped line break; triple-quoted literals are multiline.
/// * JSX/TSX text is lexed with the JS/TS rules (no JSX-text mode), and the JS
///   regex/division decision uses the prescribed previous-significant-token
///   heuristic. Division is always treated as an operator, so a regex literal
///   may follow it. Regex flags are ASCII letters.
/// * C# blanks `//`, `///` XML doc and `/* */` comments; regular, verbatim
///   (`@"..."` with doubled `""` escapes and newlines), interpolated
///   (`$"..."`, `$@"..."`, `@$"..."`) and raw (`"""..."""`) strings
///   and char literals. Interpolated strings are blanked as a whole using the
///   same quote-scanning rules as their non-interpolated face (no hole parsing).
///   Preprocessor lines (`#region`, `#if`, ...) are not comments and stay code.
/// * Java blanks `//`, `/* */`, strings, text blocks (`"""..."""`) and char
///   literals. Annotations (`@Test`) are code.
/// * C++ blanks `//`, `/* */`, strings, raw strings (`R"delim(...)delim"` with
///   0-16 delimiter chars, with `u8R/uR/UR/LR` prefixes), char literals and
///   keeps preprocessor lines (`#include`, `#define`, ...) as code. Literal
///   prefix characters stay outside the masked hole; only content is blanked.
pub fn mask(lang: Lang, text: &str) -> Masked {
    let bytes = text.as_bytes();
    let mut out = Masked {
        code: bytes.to_vec(),
        masked: bytes.to_vec(),
    };
    match lang {
        Lang::JavaScript | Lang::TypeScript => scan_js(bytes, &mut out),
        Lang::Python => scan_hash_comments(bytes, &mut out, true),
        Lang::GdScript => scan_hash_comments(bytes, &mut out, false),
        Lang::Rust => scan_rust(bytes, &mut out),
        Lang::Go => scan_go(bytes, &mut out),
        Lang::CSharp => scan_cs(bytes, &mut out),
        Lang::Java => scan_java(bytes, &mut out),
        Lang::Cpp => scan_cpp(bytes, &mut out),
        Lang::Other => {}
    }
    out
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/// Replace every byte in `buf[start..end]` with 0x20, except `\n` and `\r`.
#[inline]
fn blank(buf: &mut [u8], start: usize, end: usize) {
    if start >= end || start >= buf.len() {
        return;
    }
    let end = end.min(buf.len());
    for byte in &mut buf[start..end] {
        if *byte != b'\n' && *byte != b'\r' {
            *byte = b' ';
        }
    }
}

#[inline]
fn blank_both(out: &mut Masked, start: usize, end: usize) {
    blank(&mut out.code, start, end);
    blank(&mut out.masked, start, end);
}

/// End of a line's content starting at `from`: index of the next `\n` / `\r`,
/// or `src.len()`.
#[inline]
fn line_content_end(src: &[u8], from: usize) -> usize {
    let mut j = from.min(src.len());
    while j < src.len() {
        let b = src[j];
        if b == b'\n' || b == b'\r' {
            break;
        }
        // ECMAScript also treats U+2028 / U+2029 (UTF-8 E2 80 A8/A9) as line terminators.
        // They are consumed as part of the comment terminator so they do not glue to the next token.
        if b == 0xE2 && j + 2 < src.len() && src[j + 1] == 0x80 && (src[j + 2] == 0xA8 || src[j + 2] == 0xA9) {
            return j + 3;
        }
        j += 1;
    }
    j
}

/// Consume a non-string, non-comment ASCII-alphanumeric/underscore/Unicode token.
fn scan_ident(src: &[u8], mut i: usize) -> usize {
    let n = src.len();
    while i < n {
        let b = src[i];
        if b.is_ascii_alphanumeric() || b == b'_' || b >= 0x80 {
            i += 1;
        } else {
            break;
        }
    }
    i
}

#[inline]
fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b >= 0x80
}

// ---------------------------------------------------------------------------
// JavaScript / TypeScript
// ---------------------------------------------------------------------------

const JS_REGEX_KEYWORDS: &[&[u8]] = &[
    b"return", b"case", b"throw", b"typeof", b"delete", b"void", b"in", b"of", b"yield", b"await",
    b"else", b"do", b"default", b"instanceof", b"new", b"extends",
];

#[inline]
fn js_keyword_allows_regex(word: &[u8]) -> bool {
    JS_REGEX_KEYWORDS.iter().any(|kw| *kw == word)
}

#[inline]
fn js_punct_allows_regex(b: u8) -> bool {
    matches!(
        b,
        b'(' | b'['
            | b'{'
            | b','
            | b';'
            | b':'
            | b'='
            | b'&'
            | b'|'
            | b'?'
            | b'+'
            | b'-'
            | b'*'
            | b'%'
            | b'^'
            | b'~'
            | b'<'
            | b'>'
            | b'/'
    )
}

#[inline]
fn is_js_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$' || b >= 0x80
}

fn scan_js_ident(src: &[u8], mut i: usize) -> usize {
    let n = src.len();
    while i < n {
        let b = src[i];
        if b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80 {
            i += 1;
        } else {
            break;
        }
    }
    i
}

fn scan_js_number(src: &[u8], mut i: usize) -> usize {
    let n = src.len();
    while i < n {
        let c = src[i];
        if c.is_ascii_alphanumeric() || c == b'_' {
            if (c == b'e' || c == b'E')
                && i + 1 < n
                && (src[i + 1] == b'+' || src[i + 1] == b'-')
            {
                i += 2;
            } else {
                i += 1;
            }
        } else if c == b'.' {
            i += 1;
        } else {
            break;
        }
    }
    i
}

/// Span of a single- or double-quoted JS/TS string, used for both real strings
/// and strings inside template interpolations.
///
/// Returns `(content_end, next)`. When closed, `content_end` is the index of the
/// closing quote and `next == content_end + 1`. When unterminated at a line end
/// or EOF, `content_end == next` (line terminator index or `len`). Backslash
/// escapes are honored, including backslash-newline line continuations (CRLF
/// counts as one continuation).
fn js_quoted_span(src: &[u8], start: usize, quote: u8) -> (usize, usize) {
    let n = src.len();
    let mut j = start + 1;
    while j < n {
        let c = src[j];
        if c == b'\\' {
            j += 1;
            if j < n {
                if src[j] == b'\r' && j + 1 < n && src[j + 1] == b'\n' {
                    j += 2;
                } else {
                    j += 1;
                }
            }
        } else if c == quote {
            return (j, j + 1);
        } else if c == b'\n' || c == b'\r' {
            return (j, j);
        } else {
            j += 1;
        }
    }
    (n, n)
}

fn scan_js_quoted(src: &[u8], out: &mut Masked, start: usize, quote: u8) -> usize {
    let (content_end, next) = js_quoted_span(src, start, quote);
    blank(&mut out.masked, start + 1, content_end);
    next
}

#[derive(Clone, Copy)]
struct RegexSpan {
    content_start: usize,
    /// Closing `/` index when closed; line-end/EOF index when unterminated.
    content_end: usize,
    /// Index after the closing `/` when closed, otherwise equals `content_end`.
    next: usize,
}

/// Lex one JS regex literal starting at `start` (which must be a `/`).
/// Escapes and `[...]` classes are honored; `//`, `/*`, quotes and slashes inside
/// the literal do not start comments or strings. A newline terminates an
/// unterminated regex.
fn js_regex_span(src: &[u8], start: usize) -> RegexSpan {
    let n = src.len();
    let content_start = start + 1;
    let mut j = content_start;
    let mut in_class = false;
    while j < n {
        let c = src[j];
        if c == b'\n' || c == b'\r' {
            return RegexSpan {
                content_start,
                content_end: j,
                next: j,
            };
        }
        if c == b'\\' {
            if j + 1 < n && src[j + 1] != b'\n' && src[j + 1] != b'\r' {
                j += 2;
                continue;
            }
            // Dangling backslash: blank it as content, but leave a following
            // newline for the outer scanner.
            if j + 1 < n {
                let end = j + 1;
                return RegexSpan {
                    content_start,
                    content_end: end,
                    next: end,
                };
            }
            return RegexSpan {
                content_start,
                content_end: n,
                next: n,
            };
        }
        if in_class {
            if c == b']' {
                in_class = false;
            }
            j += 1;
        } else if c == b'[' {
            in_class = true;
            j += 1;
        } else if c == b'/' {
            return RegexSpan {
                content_start,
                content_end: j,
                next: j + 1,
            };
        } else {
            j += 1;
        }
    }
    RegexSpan {
        content_start,
        content_end: n,
        next: n,
    }
}

fn scan_js_regex(src: &[u8], out: &mut Masked, start: usize) -> usize {
    let span = js_regex_span(src, start);
    blank(&mut out.masked, span.content_start, span.content_end);
    if span.next > span.content_end {
        // Closed literal: consume the flag identifier part and blank it too
        // (flags are lexically IdentifierPart characters).
        let n = src.len();
        let flags_start = span.next;
        let mut k = flags_start;
        while k < n {
            let f = src[k];
            if f.is_ascii_alphanumeric() || f == b'_' || f == b'$' || f >= 0x80 {
                k += 1;
            } else {
                break;
            }
        }
        blank(&mut out.masked, flags_start, k);
        k
    } else {
        span.next
    }
}

struct JsTplExpr {
    depth: usize,
    regex_ok: bool,
    after_dot: bool,
    pending_control: bool,
    paren_ctrl: Vec<bool>,
}

enum JsTplCtx {
    Template,
    Expr(JsTplExpr),
}

/// Record the regex context after a significant expression token. Any token
/// other than `.` ends a pending property dot.
fn tpl_set_regex_ok(stack: &mut [JsTplCtx], value: bool) {
    if let Some(JsTplCtx::Expr(expr)) = stack.last_mut() {
        expr.regex_ok = value;
        expr.after_dot = false;
        expr.pending_control = false;
    }
}

fn tpl_set_ident(stack: &mut [JsTplCtx], regex_ok: bool, control_kw: bool) {
    if let Some(JsTplCtx::Expr(expr)) = stack.last_mut() {
        expr.regex_ok = regex_ok;
        expr.after_dot = false;
        expr.pending_control = control_kw;
    }
}

/// Consume a pending control-flow keyword (if/while/for/with) before its condition '('.
fn tpl_take_pending_control(stack: &mut [JsTplCtx]) -> bool {
    if let Some(JsTplCtx::Expr(expr)) = stack.last_mut() {
        let control = expr.pending_control;
        expr.pending_control = false;
        expr.regex_ok = true;
        expr.after_dot = false;
        control
    } else {
        false
    }
}

fn tpl_push_paren(stack: &mut [JsTplCtx], control: bool) {
    if let Some(JsTplCtx::Expr(expr)) = stack.last_mut() {
        expr.paren_ctrl.push(control);
        expr.regex_ok = true;
        expr.after_dot = false;
        expr.pending_control = false;
    }
}

/// Pop a parenthesis context; a regex may start right after a control-flow condition.
fn tpl_pop_paren(stack: &mut [JsTplCtx]) -> bool {
    if let Some(JsTplCtx::Expr(expr)) = stack.last_mut() {
        let control = expr.paren_ctrl.pop().unwrap_or(false);
        expr.regex_ok = control;
        expr.after_dot = false;
        expr.pending_control = false;
        control
    } else {
        false
    }
}

fn tpl_regex_ok(stack: &[JsTplCtx]) -> bool {
    matches!(stack.last(), Some(JsTplCtx::Expr(expr)) if expr.regex_ok)
}

fn tpl_after_dot(stack: &[JsTplCtx]) -> bool {
    matches!(stack.last(), Some(JsTplCtx::Expr(expr)) if expr.after_dot)
}

fn tpl_mark_dot(stack: &mut [JsTplCtx]) {
    if let Some(JsTplCtx::Expr(expr)) = stack.last_mut() {
        expr.regex_ok = false;
        expr.after_dot = true;
    }
}

fn tpl_clear_dot(stack: &mut [JsTplCtx]) {
    if let Some(JsTplCtx::Expr(expr)) = stack.last_mut() {
        expr.after_dot = false;
    }
}

fn tpl_open_brace(stack: &mut [JsTplCtx]) {
    if let Some(JsTplCtx::Expr(expr)) = stack.last_mut() {
        expr.depth = expr.depth.saturating_add(1);
        expr.regex_ok = true;
        expr.after_dot = false;
    }
}

fn tpl_close_brace(stack: &mut Vec<JsTplCtx>) {
    let mut pop_expr = false;
    if let Some(JsTplCtx::Expr(expr)) = stack.last_mut() {
        if expr.depth <= 1 {
            pop_expr = true;
        } else {
            expr.depth -= 1;
            expr.regex_ok = false;
            expr.after_dot = false;
        }
    }
    if pop_expr {
        stack.pop();
    }
}

/// Locate the closing backtick of a template literal starting at `start`.
///
/// The whole template (including every `${...}` interpolation) is blanked in
/// `masked` except the outer backtick pair. The interpolation scanner mirrors
/// the JS expression token rules closely enough to find balanced braces across
/// nested objects, strings, comments, regex literals and nested template
/// literals; no token from inside the template is exposed.
fn scan_js_template(src: &[u8], out: &mut Masked, start: usize) -> usize {
    let n = src.len();
    let mut stack: Vec<JsTplCtx> = Vec::with_capacity(4);
    stack.push(JsTplCtx::Template);
    let mut j = start + 1;

    let closing = loop {
        if j >= n {
            break None;
        }
        let in_template = matches!(stack.last(), Some(JsTplCtx::Template));
        let c = src[j];

        if in_template {
            if c == b'\\' {
                // Escaped byte in template text (including \` and \${).
                j += 1;
                if j < n {
                    if src[j] == b'\r' && j + 1 < n && src[j + 1] == b'\n' {
                        j += 2;
                    } else {
                        j += 1;
                    }
                }
            } else if c == b'`' {
                if stack.len() == 1 {
                    break Some(j);
                }
                stack.pop();
                // A nested template just closed inside an expression; it is a
                // value for the surrounding expression's regex decision.
                tpl_set_regex_ok(&mut stack, false);
                j += 1;
            } else if c == b'$' && j + 1 < n && src[j + 1] == b'{' {
                stack.push(JsTplCtx::Expr(JsTplExpr {
                    depth: 1,
                    regex_ok: true,
                    after_dot: false,
                    pending_control: false,
                    paren_ctrl: Vec::new(),
                }));
                j += 2;
            } else {
                j += 1;
            }
            continue;
        }

        // Inside a ${ ... } interpolation expression.
        match c {
            b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c => {
                j += 1;
            }
            b'{' => {
                tpl_open_brace(&mut stack);
                j += 1;
            }
            b'}' => {
                tpl_close_brace(&mut stack);
                j += 1;
            }
            b'\'' | b'"' => {
                let (_, next) = js_quoted_span(src, j, c);
                j = next;
                tpl_set_regex_ok(&mut stack, false);
            }
            b'`' => {
                // A nested template literal starts inside this expression.
                stack.push(JsTplCtx::Template);
                j += 1;
            }
            b'/' => {
                if j + 1 < n && src[j + 1] == b'/' {
                    j = line_content_end(src, j + 2);
                } else if j + 1 < n && src[j + 1] == b'*' {
                    let mut k = j + 2;
                    while k + 1 < n && !(src[k] == b'*' && src[k + 1] == b'/') {
                        k += 1;
                    }
                    j = if k + 1 < n { k + 2 } else { n };
                } else if tpl_regex_ok(&stack) {
                    let span = js_regex_span(src, j);
                    j = span.next;
                    tpl_set_regex_ok(&mut stack, false);
                } else {
                    tpl_set_regex_ok(&mut stack, true);
                    j += 1;
                }
            }
            b'0'..=b'9' => {
                j = scan_js_number(src, j);
                tpl_set_regex_ok(&mut stack, false);
            }
            b'+' | b'-' if j + 1 < n && src[j + 1] == c => {
                // ++ and -- are their own tokens, not unary/binary + or -.
                tpl_set_regex_ok(&mut stack, false);
                j += 2;
            }
            b'!' => {
                // Prefix ! keeps the previous regex-allowed context; postfix TS non-null assertion
                // (! after an expression) must not turn the following slash into a regex.
                if j + 1 < n && src[j + 1] == b'=' {
                    tpl_set_regex_ok(&mut stack, true);
                    j += if j + 2 < n && src[j + 2] == b'=' { 3 } else { 2 };
                } else {
                    tpl_clear_dot(&mut stack);
                    j += 1;
                }
            }
            b'(' => {
                let control = tpl_take_pending_control(&mut stack);
                tpl_push_paren(&mut stack, control);
                j += 1;
            }
            b')' => {
                tpl_pop_paren(&mut stack);
                j += 1;
            }
            b'#' => {
                if tpl_after_dot(&stack) {
                    // private member name after '.' (obj.#return): keep property-dot state
                    tpl_mark_dot(&mut stack);
                } else {
                    tpl_set_regex_ok(&mut stack, false);
                }
                j += 1;
            }
            b'.' if j + 1 < n && src[j + 1].is_ascii_digit() => {
                j = scan_js_number(src, j);
                tpl_set_regex_ok(&mut stack, false);
            }
            _ if is_js_ident_start(c) => {
                let ident_start = j;
                j = scan_js_ident(src, j);
                // A keyword after `.` is a property name, not regex context.
                let after_dot_kw = tpl_after_dot(&stack);
                let word = &src[ident_start..j];
                let keyword_regex = !after_dot_kw && js_keyword_allows_regex(word);
                let control_kw = !after_dot_kw
                    && matches!(word, b"if" | b"while" | b"for" | b"with");
                tpl_set_ident(&mut stack, keyword_regex, control_kw);
            }
            _ => {
                if c == b'.' {
                    tpl_mark_dot(&mut stack);
                } else {
                    tpl_set_regex_ok(&mut stack, js_punct_allows_regex(c));
                }
                j += 1;
            }
        }
    };

    match closing {
        Some(close) => {
            blank(&mut out.masked, start + 1, close);
            close + 1
        }
        None => {
            blank(&mut out.masked, start + 1, n);
            n
        }
    }
}

fn scan_js(src: &[u8], out: &mut Masked) {
    let n = src.len();
    let mut i = 0;
    // Previous-significant-token heuristic: at file start a regex may follow.
    let mut regex_ok = true;
    // True between `.` and the following identifier (possibly across
    // whitespace/comments): that identifier is a property name, so even a
    // keyword such as `return` in `obj.return / 2` must not enter regex context.
    let mut after_dot = false;

    while i < n {
        // A UTF-8 BOM at byte 0 is whitespace; it neither becomes part of nor
        // enables a shebang (shebangs are recognized at byte 0 only).
        if i == 0 && n >= 3 && src[0] == 0xEF && src[1] == 0xBB && src[2] == 0xBF {
            i = 3;
            continue;
        }
        let b = src[i];
        match b {
            b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c => {
                i += 1;
            }
            b'#' if i == 0 && i + 1 < n && src[i + 1] == b'!' => {
                let end = line_content_end(src, i + 2);
                blank_both(out, i, end);
                i = end;
            }
            b'/' => {
                if i + 1 < n && src[i + 1] == b'/' {
                    let end = line_content_end(src, i + 2);
                    blank_both(out, i, end);
                    i = end;
                } else if i + 1 < n && src[i + 1] == b'*' {
                    let mut j = i + 2;
                    while j + 1 < n && !(src[j] == b'*' && src[j + 1] == b'/') {
                        j += 1;
                    }
                    let end = if j + 1 < n { j + 2 } else { n };
                    blank_both(out, i, end);
                    i = end;
                } else if regex_ok {
                    i = scan_js_regex(src, out, i);
                    regex_ok = false;
                    after_dot = false;
                } else {
                    // Division operator: regex is allowed after it.
                    regex_ok = true;
                    after_dot = false;
                    i += 1;
                }
            }
            b'\'' | b'"' => {
                i = scan_js_quoted(src, out, i, b);
                regex_ok = false;
                after_dot = false;
            }
            b'`' => {
                i = scan_js_template(src, out, i);
                regex_ok = false;
                after_dot = false;
            }
            b'0'..=b'9' => {
                i = scan_js_number(src, i);
                regex_ok = false;
                after_dot = false;
            }
            b'+' | b'-' if i + 1 < n && src[i + 1] == b => {
                // ++ and -- are their own tokens: a slash after a postfix
                // increment/decrement is division, not a regex start.
                regex_ok = false;
                after_dot = false;
                i += 2;
            }
            b'.' if i + 1 < n && src[i + 1].is_ascii_digit() => {
                i = scan_js_number(src, i);
                regex_ok = false;
                after_dot = false;
            }
            b'!' => {
                if i + 1 < n && src[i + 1] == b'=' {
                    regex_ok = true;
                    i += if i + 2 < n && src[i + 2] == b'=' { 3 } else { 2 };
                } else {
                    // Prefix ! keeps context; postfix TS non-null assertion leaves regex_ok false.
                    i += 1;
                }
                after_dot = false;
            }
            b'#' => {
                if !after_dot {
                    regex_ok = false;
                }
                // After '.', '#privateName' is still a property name: keep after_dot for keywords.
                i += 1;
            }
            _ if is_js_ident_start(b) => {
                let start = i;
                i = scan_js_ident(src, i);
                regex_ok =
                    !after_dot && js_keyword_allows_regex(&src[start..i]);
                after_dot = false;
            }
            _ => {
                regex_ok = js_punct_allows_regex(b);
                after_dot = b == b'.';
                i += 1;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Python and GDScript (# comments, single/double/triple quoted strings)
// ---------------------------------------------------------------------------

fn scan_hash_comments(src: &[u8], out: &mut Masked, python: bool) {
    let n = src.len();
    let mut i = 0;
    while i < n {
        let b = src[i];
        if b == b'#' {
            let end = line_content_end(src, i + 1);
            blank_both(out, i, end);
            i = end;
        } else if b == b'"' || b == b'\'' {
            if python && python_fstring_prefix(src, i) {
                i = scan_python_fstring(src, out, i, b);
            } else {
                i = scan_quoted_or_triple(src, out, i, b);
            }
        } else {
            i += 1;
        }
    }
}

/// True when the quote at `quote_start` is preceded by a Python string prefix containing f/F.
fn python_fstring_prefix(src: &[u8], quote_start: usize) -> bool {
    let mut p = quote_start;
    while p > 0 && src[p - 1].is_ascii_alphabetic() {
        p -= 1;
    }
    if p == quote_start {
        return false;
    }
    if p > 0 && (src[p - 1].is_ascii_alphanumeric() || src[p - 1] == b'_') {
        return false;
    }
    let mut has_f = false;
    for &b in &src[p..quote_start] {
        let l = b.to_ascii_lowercase();
        if l == b'f' {
            has_f = true;
        } else if !matches!(l, b'r' | b'b' | b'u') {
            return false;
        }
    }
    has_f
}

/// Skip a nested ordinary/triple quoted string while scanning an f-string replacement field.
fn skip_python_nested_string(src: &[u8], start: usize) -> usize {
    let n = src.len();
    if start >= n {
        return n;
    }
    let q = src[start];
    let triple = start + 2 < n && src[start + 1] == q && src[start + 2] == q;
    if triple {
        let mut j = start + 3;
        while j < n {
            if src[j] == b'\\' {
                j = (j + 2).min(n);
            } else if j + 2 < n && src[j] == q && src[j + 1] == q && src[j + 2] == q {
                return j + 3;
            } else {
                j += 1;
            }
        }
        n
    } else {
        let mut j = start + 1;
        while j < n {
            let c = src[j];
            if c == b'\\' {
                j = (j + 2).min(n);
            } else if c == q {
                return j + 1;
            } else if c == b'\n' || c == b'\r' {
                return j;
            } else {
                j += 1;
            }
        }
        n
    }
}

/// Scan a Python f-string literal (PEP 701 aware): same-quote nested strings inside {...}
/// replacement fields are skipped so the outer literal closes at the right quote. The whole
/// literal content is blanked in masked.
fn scan_python_fstring(src: &[u8], out: &mut Masked, start: usize, quote: u8) -> usize {
    let n = src.len();
    let triple = start + 2 < n && src[start + 1] == quote && src[start + 2] == quote;
    let content_start = start + if triple { 3 } else { 1 };
    let mut j = content_start;
    let mut expr_depth = 0i32;
    while j < n {
        let c = src[j];
        if expr_depth == 0 {
            if c == b'\\' {
                j = (j + 2).min(n);
                continue;
            }
            if triple {
                if c == quote && j + 2 < n && src[j + 1] == quote && src[j + 2] == quote {
                    blank(&mut out.masked, content_start, j);
                    return j + 3;
                }
            } else {
                if c == quote {
                    blank(&mut out.masked, content_start, j);
                    return j + 1;
                }
                if c == b'\n' || c == b'\r' {
                    blank(&mut out.masked, content_start, j);
                    return j;
                }
            }
            if c == b'{' {
                if j + 1 < n && src[j + 1] == b'{' {
                    j += 2;
                    continue;
                }
                expr_depth = 1;
                j += 1;
                continue;
            }
            if c == b'}' && j + 1 < n && src[j + 1] == b'}' {
                j += 2;
                continue;
            }
            j += 1;
        } else {
            if c == b'"' || c == b'\'' {
                j = skip_python_nested_string(src, j);
                continue;
            }
            if c == b'#' {
                j = line_content_end(src, j + 1);
                continue;
            }
            if c == b'{' {
                expr_depth += 1;
                j += 1;
            } else if c == b'}' {
                expr_depth -= 1;
                j += 1;
            } else {
                j += 1;
            }
        }
    }
    blank(&mut out.masked, content_start, n);
    n
}

/// Scan one Python/GDScript string starting at `start` (the quote byte).
/// * `"""..."""` / `'''...'''` are multiline; escapes are honored.
/// * Ordinary `"..."` / `'...'` stop at an unescaped line break; escaped
///   newlines continue the literal (as in Python), and unterminated literals
///   stop at the line end or EOF.
/// Prefix letters (`r`, `b`, `f`, `u`, ... for Python; `r`, `&`, `^` for
/// GDScript) were already passed as ordinary code bytes. Escapes inside raw
/// prefixed strings are still skipped so `\"` cannot end the literal early.
fn scan_quoted_or_triple(src: &[u8], out: &mut Masked, start: usize, quote: u8) -> usize {
    let n = src.len();
    let triple = start + 2 < n && src[start + 1] == quote && src[start + 2] == quote;
    if triple {
        let content_start = start + 3;
        let mut j = content_start;
        while j < n {
            let c = src[j];
            if c == b'\\' {
                j = (j + 2).min(n);
            } else if c == quote && j + 2 < n && src[j + 1] == quote && src[j + 2] == quote {
                blank(&mut out.masked, content_start, j);
                return j + 3;
            } else {
                j += 1;
            }
        }
        blank(&mut out.masked, content_start, n);
        n
    } else {
        let mut j = start + 1;
        while j < n {
            let c = src[j];
            if c == b'\\' {
                j += 1;
                if j < n {
                    if src[j] == b'\r' && j + 1 < n && src[j + 1] == b'\n' {
                        j += 2;
                    } else {
                        j += 1;
                    }
                }
            } else if c == quote {
                blank(&mut out.masked, start + 1, j);
                return j + 1;
            } else if c == b'\n' || c == b'\r' {
                blank(&mut out.masked, start + 1, j);
                return j;
            } else {
                j += 1;
            }
        }
        blank(&mut out.masked, start + 1, n);
        n
    }
}

// ---------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------

/// End index of a possibly nested Rust block comment starting at `start` (`/*`).
fn rust_block_comment_end(src: &[u8], start: usize) -> usize {
    let n = src.len();
    let mut j = start + 2;
    let mut depth: usize = 1;
    while j < n {
        if j + 1 < n && src[j] == b'/' && src[j + 1] == b'*' {
            depth = depth.saturating_add(1);
            j += 2;
        } else if j + 1 < n && src[j] == b'*' && src[j + 1] == b'/' {
            depth -= 1;
            j += 2;
            if depth == 0 {
                return j;
            }
        } else {
            j += 1;
        }
    }
    n
}

struct RustRawSpan {
    content_start: usize,
    content_end: usize,
    next: usize,
}

/// Recognize a raw Rust string starting at `start`: `r"`, `r#*"`, `br#*"`,
/// `cr#*"`. Returns `None` for raw identifiers (`r#type`) and non-raw tokens.
fn rust_raw_string_span(src: &[u8], start: usize) -> Option<RustRawSpan> {
    let n = src.len();
    let prefix_len = if src.get(start) == Some(&b'r') {
        1
    } else if matches!(src.get(start), Some(&b'b') | Some(&b'c'))
        && src.get(start + 1) == Some(&b'r')
    {
        2
    } else {
        return None;
    };

    let hashes_start = start + prefix_len;
    let mut quote = hashes_start;
    while quote < n && src[quote] == b'#' {
        quote += 1;
    }
    if quote >= n || src[quote] != b'"' {
        return None;
    }
    let hash_count = quote - hashes_start;
    let content_start = quote + 1;

    let mut j = content_start;
    while j < n {
        if src[j] == b'"' {
            let after = j + 1;
            let mut matched = 0usize;
            while matched < hash_count && after + matched < n && src[after + matched] == b'#' {
                matched += 1;
            }
            if matched == hash_count {
                return Some(RustRawSpan {
                    content_start,
                    content_end: j,
                    next: after + hash_count,
                });
            }
        }
        j += 1;
    }

    // Unterminated raw string: keep the opening delimiter, blank to EOF.
    Some(RustRawSpan {
        content_start,
        content_end: n,
        next: n,
    })
}

fn scan_rust_string(src: &[u8], out: &mut Masked, start: usize) -> usize {
    let n = src.len();
    let mut j = start + 1;
    while j < n {
        let c = src[j];
        if c == b'\\' {
            j = (j + 2).min(n);
        } else if c == b'"' {
            blank(&mut out.masked, start + 1, j);
            return j + 1;
        } else {
            j += 1;
        }
    }
    blank(&mut out.masked, start + 1, n);
    n
}

#[inline]
fn utf8_scalar_len(first: u8) -> usize {
    if first < 0x80 {
        1
    } else if first < 0xE0 {
        2
    } else if first < 0xF0 {
        3
    } else {
        4
    }
}

/// If a complete Rust char literal starts at `start` (a `'`), return the index
/// just past its closing `'`. Otherwise return `None` (the tick is a lifetime
/// or stray code and is left untouched).
///
/// A char literal is recognized only for a short valid-looking pattern:
/// * an escape: `\` + at least one byte and at most 12 bytes before `'`
///   (covers `'\n'`, `'\x7f'`, `'\u{1F600}'`, `'\''`, `'\\'`, ...), or
/// * exactly one Unicode scalar value followed immediately by `'`.
///
/// Newlines are never crossed. Lifetimes such as `&'a str`, `'static` and
/// `Foo<'a>` therefore remain code.
fn rust_char_literal_end(src: &[u8], start: usize) -> Option<usize> {
    let n = src.len();
    let p = start + 1;
    if p >= n {
        return None;
    }
    let first = src[p];
    if first == b'\'' || first == b'\n' || first == b'\r' {
        return None;
    }

    if first == b'\\' {
        let after_backslash = p + 1;
        if after_backslash >= n {
            return None;
        }
        let fb = src[after_backslash];
        if fb == b'\n' || fb == b'\r' {
            return None;
        }
        // Closing quote q must satisfy 1 <= q - (p + 1) <= 12, i.e.
        // p + 2 <= q <= p + 13.
        let max_q = p.saturating_add(13).min(n - 1);
        let mut q = p + 2;
        while q <= max_q {
            let c = src[q];
            if c == b'\'' {
                return Some(q + 1);
            }
            if c == b'\n' || c == b'\r' {
                return None;
            }
            q += 1;
        }
        return None;
    }

    let len = utf8_scalar_len(first);
    let close = p + len;
    if close < n && src[close] == b'\'' {
        Some(close + 1)
    } else {
        None
    }
}

fn scan_rust_number(src: &[u8], mut i: usize) -> usize {
    let n = src.len();
    while i < n {
        let c = src[i];
        if c.is_ascii_alphanumeric() || c == b'_' {
            i += 1;
        } else {
            break;
        }
    }
    i
}

fn scan_rust(src: &[u8], out: &mut Masked) {
    let n = src.len();
    let mut i = 0;
    while i < n {
        let b = src[i];
        if b == b'/' && i + 1 < n && src[i + 1] == b'/' {
            let end = line_content_end(src, i + 2);
            blank_both(out, i, end);
            i = end;
        } else if b == b'/' && i + 1 < n && src[i + 1] == b'*' {
            let end = rust_block_comment_end(src, i);
            blank_both(out, i, end);
            i = end;
        } else if b == b'"' {
            i = scan_rust_string(src, out, i);
        } else if b == b'\'' {
            if let Some(next) = rust_char_literal_end(src, i) {
                // Keep both delimiter quotes, blank the content (escapes too).
                blank(&mut out.masked, i + 1, next - 1);
                i = next;
            } else {
                // Lifetime tick or stray apostrophe: leave as code.
                i += 1;
            }
        } else if b == b'r' || b == b'b' || b == b'c' {
            if let Some(raw) = rust_raw_string_span(src, i) {
                // Keep opening prefix/hashes/quote and closing quote/hashes.
                blank(&mut out.masked, raw.content_start, raw.content_end);
                i = raw.next;
            } else {
                // Includes raw identifiers (r#type) and byte/C string prefixes
                // (b"...", c"..."), whose quote is handled on the next step.
                i = scan_ident(src, i);
            }
        } else if is_ident_start(b) {
            i = scan_ident(src, i);
        } else if b.is_ascii_digit() {
            i = scan_rust_number(src, i);
        } else {
            i += 1;
        }
    }
}

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------

fn scan_go_quoted_or_rune(src: &[u8], out: &mut Masked, start: usize, quote: u8) -> usize {
    let n = src.len();
    let mut j = start + 1;
    while j < n {
        let c = src[j];
        if c == b'\n' || c == b'\r' {
            // Go interpreted strings and rune literals cannot cross a raw line
            // break. Leave the line break for the outer scanner.
            blank(&mut out.masked, start + 1, j);
            return j;
        }
        if c == b'\\' {
            if j + 1 < n && src[j + 1] != b'\n' && src[j + 1] != b'\r' {
                j += 2;
            } else {
                // Dangling backslash: include it in the blanked content, then
                // let the line break terminate the literal on the next step.
                j += 1;
            }
        } else if c == quote {
            blank(&mut out.masked, start + 1, j);
            return j + 1;
        } else {
            j += 1;
        }
    }
    blank(&mut out.masked, start + 1, n);
    n
}

fn scan_go(src: &[u8], out: &mut Masked) {
    let n = src.len();
    let mut i = 0;
    while i < n {
        let b = src[i];
        if b == b'/' && i + 1 < n && src[i + 1] == b'/' {
            let end = line_content_end(src, i + 2);
            blank_both(out, i, end);
            i = end;
        } else if b == b'/' && i + 1 < n && src[i + 1] == b'*' {
            // Go block comments do not nest.
            let mut j = i + 2;
            while j + 1 < n && !(src[j] == b'*' && src[j + 1] == b'/') {
                j += 1;
            }
            let end = if j + 1 < n { j + 2 } else { n };
            blank_both(out, i, end);
            i = end;
        } else if b == b'"' {
            i = scan_go_quoted_or_rune(src, out, i, b'"');
        } else if b == b'\'' {
            i = scan_go_quoted_or_rune(src, out, i, b'\'');
        } else if b == b'`' {
            // Raw string: no escapes, spans lines, closes at the next backtick.
            let mut j = i + 1;
            while j < n && src[j] != b'`' {
                j += 1;
            }
            if j < n {
                blank(&mut out.masked, i + 1, j);
                i = j + 1;
            } else {
                blank(&mut out.masked, i + 1, n);
                i = n;
            }
        } else {
            i += 1;
        }
    }
}

// ---------------------------------------------------------------------------
// C#, Java, C++ shared pieces
// ---------------------------------------------------------------------------

/// End of a C-line-comment body starting at `from`: the next LF or CR, or EOF.
/// Unlike JS, C#/Java/C++ line comments do not end at U+2028/U+2029.
#[inline]
fn line_end_c(src: &[u8], from: usize) -> usize {
    let mut j = from.min(src.len());
    while j < src.len() && src[j] != b'\n' && src[j] != b'\r' {
        j += 1;
    }
    j
}

/// End of a non-nested C-style block comment starting at `start` (`/*`).
fn c_block_comment_end(src: &[u8], start: usize) -> usize {
    let n = src.len();
    let mut j = start.saturating_add(2);
    while j + 1 < n {
        if src[j] == b'*' && src[j + 1] == b'/' {
            return j + 2;
        }
        j += 1;
    }
    n
}

/// Scan a double-quoted string with backslash escapes starting at `quote`.
/// Stops before an unescaped raw line break (unless `continuation` is set and the
/// backslash directly precedes the break, as in C++ line splicing). The opening
/// and closing quotes stay in place; the content (escapes included) is blanked.
/// Unterminated strings are blanked to EOF (or up to the line break).
fn scan_c_escaped_string(src: &[u8], out: &mut Masked, quote: usize, continuation: bool) -> usize {
    let n = src.len();
    let mut j = quote + 1;
    while j < n {
        let c = src[j];
        if c == b'\\' {
            if j + 1 >= n {
                j += 1;
                continue;
            }
            let nb = src[j + 1];
            if nb == b'\n' || nb == b'\r' {
                if continuation {
                    if nb == b'\r' && j + 2 < n && src[j + 2] == b'\n' {
                        j += 3;
                    } else {
                        j += 2;
                    }
                    continue;
                }
                j += 1;
                continue;
            }
            j += 2;
        } else if c == b'"' {
            blank(&mut out.masked, quote + 1, j);
            return j + 1;
        } else if c == b'\n' || c == b'\r' {
            blank(&mut out.masked, quote + 1, j);
            return j;
        } else {
            j += 1;
        }
    }
    blank(&mut out.masked, quote + 1, n);
    n
}

/// Char literal recognition shared by C#, Java and C++: a short literal starting
/// at `start` (`'`) is blanked inside the quotes; a stray tick is left as code.
fn scan_c_char(src: &[u8], out: &mut Masked, start: usize) -> usize {
    if let Some(next) = rust_char_literal_end(src, start) {
        blank(&mut out.masked, start + 1, next.saturating_sub(1));
        next
    } else {
        start + 1
    }
}

// ---------------------------------------------------------------------------
// C#
// ---------------------------------------------------------------------------

/// Scan a C# verbatim string starting at the opening quote (the `@` prefix has
/// already been seen). `""` is an escaped quote; backslashes are literal; the
/// literal may span lines.
fn scan_cs_verbatim(src: &[u8], out: &mut Masked, quote: usize) -> usize {
    let n = src.len();
    let mut j = quote + 1;
    while j < n {
        if src[j] == b'"' {
            if j + 1 < n && src[j + 1] == b'"' {
                j += 2;
                continue;
            }
            blank(&mut out.masked, quote + 1, j);
            return j + 1;
        }
        j += 1;
    }
    blank(&mut out.masked, quote + 1, n);
    n
}

/// Scan a C# raw string literal: `quote_start` points at the first quote of a
/// run of `delim_len >= 3` quotes. Content is blanked up to the next quote run
/// of at least `delim_len` quotes (the whole closing run is consumed).
fn scan_cs_raw(src: &[u8], out: &mut Masked, quote_start: usize, delim_len: usize) -> usize {
    let n = src.len();
    let content_start = quote_start.saturating_add(delim_len).min(n);
    let mut j = content_start;
    while j < n {
        if src[j] == b'"' {
            let mut k = j;
            while k < n && src[k] == b'"' {
                k += 1;
            }
            if k - j >= delim_len {
                blank(&mut out.masked, content_start, j);
                return k;
            }
            j = k;
        } else {
            j += 1;
        }
    }
    blank(&mut out.masked, content_start, n);
    n
}

fn scan_cs(src: &[u8], out: &mut Masked) {
    let n = src.len();
    let mut i = 0;
    while i < n {
        let b = src[i];
        if b == b'/' && i + 1 < n && src[i + 1] == b'/' {
            let end = line_end_c(src, i + 2);
            blank_both(out, i, end);
            i = end;
        } else if b == b'/' && i + 1 < n && src[i + 1] == b'*' {
            let end = c_block_comment_end(src, i);
            blank_both(out, i, end);
            i = end;
        } else if b == b'@' && i + 1 < n && src[i + 1] == b'"' {
            i = scan_cs_verbatim(src, out, i + 1);
        } else if b == b'@' && i + 2 < n && src[i + 1] == b'$' && src[i + 2] == b'"' {
            i = scan_cs_verbatim(src, out, i + 2);
        } else if b == b'$' {
            if i + 2 < n && src[i + 1] == b'@' && src[i + 2] == b'"' {
                i = scan_cs_verbatim(src, out, i + 2);
            } else {
                // One or more '$' prefixes (interpolated / raw interpolated).
                let mut q = i + 1;
                while q < n && src[q] == b'$' {
                    q += 1;
                }
                if q < n && src[q] == b'"' {
                    let mut r = q;
                    while r < n && src[r] == b'"' {
                        r += 1;
                    }
                    let run = r - q;
                    if run >= 3 {
                        i = scan_cs_raw(src, out, q, run);
                    } else {
                        // '$"..."' is quote-scanned like a regular string.
                        i = scan_c_escaped_string(src, out, q, false);
                    }
                } else {
                    i += 1;
                }
            }
        } else if b == b'"' {
            let mut r = i;
            while r < n && src[r] == b'"' {
                r += 1;
            }
            let run = r - i;
            if run >= 3 {
                i = scan_cs_raw(src, out, i, run);
            } else {
                i = scan_c_escaped_string(src, out, i, false);
            }
        } else if b == b'\'' {
            i = scan_c_char(src, out, i);
        } else if is_ident_start(b) {
            i = scan_ident(src, i);
        } else {
            i += 1;
        }
    }
}

// ---------------------------------------------------------------------------
// Java
// ---------------------------------------------------------------------------

/// Scan a Java text block starting at the first of its three opening quotes.
/// Backslash escapes are skipped while looking for the closing `"""`.
fn scan_java_text_block(src: &[u8], out: &mut Masked, start: usize) -> usize {
    let n = src.len();
    let content_start = start.saturating_add(3).min(n);
    let mut j = content_start;
    while j < n {
        let c = src[j];
        if c == b'\\' {
            j = (j + 2).min(n);
            continue;
        }
        if c == b'"' && j + 2 < n && src[j + 1] == b'"' && src[j + 2] == b'"' {
            blank(&mut out.masked, content_start, j);
            return j + 3;
        }
        j += 1;
    }
    blank(&mut out.masked, content_start, n);
    n
}

fn scan_java(src: &[u8], out: &mut Masked) {
    let n = src.len();
    let mut i = 0;
    while i < n {
        let b = src[i];
        if b == b'/' && i + 1 < n && src[i + 1] == b'/' {
            let end = line_end_c(src, i + 2);
            blank_both(out, i, end);
            i = end;
        } else if b == b'/' && i + 1 < n && src[i + 1] == b'*' {
            let end = c_block_comment_end(src, i);
            blank_both(out, i, end);
            i = end;
        } else if b == b'"' {
            if i + 2 < n && src[i + 1] == b'"' && src[i + 2] == b'"' {
                i = scan_java_text_block(src, out, i);
            } else {
                i = scan_c_escaped_string(src, out, i, false);
            }
        } else if b == b'\'' {
            i = scan_c_char(src, out, i);
        } else {
            i += 1;
        }
    }
}

// ---------------------------------------------------------------------------
// C++
// ---------------------------------------------------------------------------

/// Recognize a C++ raw string whose opening quote is at `quote`. The grammar is
/// `"delim(content)delim"` where `delim` is 0..=16 characters without
/// whitespace, parentheses or backslash. Returns
/// `(content_start, content_end, next_index)`, or `None` when the token is not
/// a valid raw-string opener (the caller then treats the quote as a normal one).
fn cpp_raw_string_span(src: &[u8], quote: usize) -> Option<(usize, usize, usize)> {
    let n = src.len();
    if quote >= n || src[quote] != b'"' {
        return None;
    }
    let dstart = quote + 1;
    let mut j = dstart;
    while j < n && j - dstart <= 16 {
        let c = src[j];
        if c == b'(' {
            break;
        }
        if c == b')' || c == b'\\' || c == b' ' || c == b'\t' || c == b'\n' || c == b'\r' || c == 0x0b || c == 0x0c {
            return None;
        }
        j += 1;
    }
    if j >= n || src[j] != b'(' || j - dstart > 16 {
        return None;
    }
    let delim = &src[dstart..j];
    let content_start = j + 1;
    let mut k = content_start;
    while k < n {
        if src[k] == b')' {
            let after = k + 1;
            let end_delim = after + delim.len();
            if end_delim < n && &src[after..end_delim] == delim && src[end_delim] == b'"' {
                return Some((content_start, k, end_delim + 1));
            }
        }
        k += 1;
    }
    // Unterminated raw string: blank the rest of the file.
    Some((content_start, n, n))
}

fn cpp_is_raw_prefix(p: &[u8]) -> bool {
    matches!(p, b"R" | b"u8R" | b"uR" | b"UR" | b"LR")
}

fn scan_cpp(src: &[u8], out: &mut Masked) {
    let n = src.len();
    let mut i = 0;
    while i < n {
        let b = src[i];
        if b == b'/' && i + 1 < n && src[i + 1] == b'/' {
            let end = line_end_c(src, i + 2);
            blank_both(out, i, end);
            i = end;
        } else if b == b'/' && i + 1 < n && src[i + 1] == b'*' {
            let end = c_block_comment_end(src, i);
            blank_both(out, i, end);
            i = end;
        } else if b == b'"' {
            i = scan_c_escaped_string(src, out, i, true);
        } else if b == b'\'' {
            // Char literal, escape/hex/unicode literal, or a digit separator such
            // as 1'000 (left untouched because no closing tick follows).
            i = scan_c_char(src, out, i);
        } else if is_ident_start(b) {
            let j = scan_ident(src, i);
            if j < n && src[j] == b'"' && cpp_is_raw_prefix(&src[i..j]) {
                if let Some((cs, ce, next)) = cpp_raw_string_span(src, j) {
                    blank(&mut out.masked, cs, ce);
                    i = next;
                } else {
                    // Not a valid raw opener: treat the quote as a normal string,
                    // leaving the prefix identifier as code.
                    i = scan_c_escaped_string(src, out, j, true);
                }
            } else {
                i = j;
            }
        } else {
            i += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn has(hay: &[u8], needle: &str) -> bool {
        let needle = needle.as_bytes();
        if needle.is_empty() {
            return true;
        }
        hay.windows(needle.len()).any(|w| w == needle)
    }

    fn sp(n: usize) -> String {
        " ".repeat(n)
    }

    fn text(bytes: &[u8]) -> &str {
        std::str::from_utf8(bytes).expect("output must be valid UTF-8")
    }

    fn assert_invariants(input: &str, out: &Masked) {
        assert_eq!(out.code.len(), input.len(), "code length must match input");
        assert_eq!(out.masked.len(), input.len(), "masked length must match input");
        assert!(
            std::str::from_utf8(&out.code).is_ok(),
            "code must stay valid UTF-8"
        );
        assert!(
            std::str::from_utf8(&out.masked).is_ok(),
            "masked must stay valid UTF-8"
        );
        for (i, &b) in input.as_bytes().iter().enumerate() {
            if b == b'\n' || b == b'\r' {
                assert_eq!(out.code[i], b, "code byte at newline offset {i} changed");
                assert_eq!(
                    out.masked[i], b,
                    "masked byte at newline offset {i} changed"
                );
            }
        }
    }

    fn checked(lang: Lang, input: &str) -> Masked {
        let out = mask(lang, input);
        assert_invariants(input, &out);
        out
    }

    #[test]
    fn detect_lang_extensions_case_and_final_segment() {
        let cases: &[(&str, Lang)] = &[
            ("app.js", Lang::JavaScript),
            ("component.jsx", Lang::JavaScript),
            ("mod.mjs", Lang::JavaScript),
            ("old.cjs", Lang::JavaScript),
            ("APP.JS", Lang::JavaScript),
            ("Component.JsX", Lang::JavaScript),
            ("main.ts", Lang::TypeScript),
            ("view.tsx", Lang::TypeScript),
            ("mod.mts", Lang::TypeScript),
            ("legacy.cts", Lang::TypeScript),
            ("TYPES.TS", Lang::TypeScript),
            ("script.py", Lang::Python),
            ("gui.pyw", Lang::Python),
            ("SCRIPT.PY", Lang::Python),
            ("lib.rs", Lang::Rust),
            ("LIB.RS", Lang::Rust),
            ("main.go", Lang::Go),
            ("MAIN.GO", Lang::Go),
            ("player.gd", Lang::GdScript),
            ("PLAYER.GD", Lang::GdScript),
            ("README", Lang::Other),
            ("notes.txt", Lang::Other),
            ("archive.tar.gz", Lang::Other),
            ("noext", Lang::Other),
            ("", Lang::Other),
            ("foo.", Lang::Other),
            ("foo.js~", Lang::Other),
            ("foo.jsx.bak", Lang::Other),
            ("src/app.js", Lang::JavaScript),
            ("C:\\Users\\dev\\main.rs", Lang::Rust),
            ("C:\\Users\\dev\\main.RS", Lang::Rust),
            ("folder/script.pyw", Lang::Python),
            ("src.js/README", Lang::Other),
            ("src.js/README.md", Lang::Other),
            ("dir.pyw/", Lang::Other),
        ];
        for &(path, want) in cases {
            assert_eq!(detect_lang(path), want, "path = {path:?}");
        }
    }

    #[test]
    fn empty_input_all_languages() {
        let langs = [
            Lang::JavaScript,
            Lang::TypeScript,
            Lang::Python,
            Lang::Rust,
            Lang::Go,
            Lang::GdScript,
            Lang::Other,
        ];
        for lang in langs {
            let out = mask(lang, "");
            assert!(out.code.is_empty(), "code not empty for {lang:?}");
            assert!(out.masked.is_empty(), "masked not empty for {lang:?}");
        }
    }

    #[test]
    fn other_language_passthrough_is_verbatim() {
        let input = "// comment\r\n\"string\" 'x' /* block */ # hash `raw`\nconst re = /a/;\n";
        let out = mask(Lang::Other, input);
        assert_eq!(out.code, input.as_bytes());
        assert_eq!(out.masked, input.as_bytes());
    }

    #[test]
    fn js_shebang_only_at_byte_zero() {
        let input = "#!/usr/bin/env node\n// tail\nconst x = 1;\n";
        let out = checked(Lang::JavaScript, input);
        let expected = format!(
            "{}\n{}\nconst x = 1;\n",
            sp("#!/usr/bin/env node".len()),
            sp("// tail".len())
        );
        assert_eq!(text(&out.code), expected);
        assert_eq!(text(&out.masked), expected);

        // A hashbang after other bytes is ordinary code, not a comment.
        let input = "const a = 1;\n#! not a shebang\nconst b = 2; // gone\n";
        let out = checked(Lang::TypeScript, input);
        assert!(has(&out.code, "#! not a shebang"));
        assert!(has(&out.masked, "#! not a shebang"));
        assert!(!has(&out.code, "gone"));
        assert!(!has(&out.masked, "gone"));
        assert!(has(&out.masked, "const a = 1;"));
    }

    #[test]
    fn js_exact_mask_layout() {
        let input = "let a = \"xy\"; // c\nlet b = 'z';\n";
        let out = checked(Lang::JavaScript, input);
        let expected_code = format!("let a = \"xy\";{}\nlet b = 'z';\n", sp(5));
        let expected_masked = format!(
            "let a = \"{}\";{}\nlet b = '{}';\n",
            sp(2),
            sp(5),
            sp(1)
        );
        assert_eq!(text(&out.code), expected_code);
        assert_eq!(text(&out.masked), expected_masked);
    }

    #[test]
    fn js_comments_and_strings_basic() {
        let input = r##"const a = 1; // fakeCallComment()
/* block fakeCallBlock1()
   more fakeCallBlock2() */
const s = "fakeCallDouble() // still string";
const t = 'it\'s fakeCallSingle()';
const after = realCall(); // tail fakeCallTail()
"##;
        let out = checked(Lang::JavaScript, input);
        for gone in [
            "fakeCallComment",
            "fakeCallBlock1",
            "fakeCallBlock2",
            "fakeCallTail",
            "tail fakeCallTail",
        ] {
            assert!(!has(&out.code, gone), "{gone} leaked into code");
            assert!(!has(&out.masked, gone), "{gone} leaked into masked");
        }
        assert!(has(&out.code, "fakeCallDouble() // still string"));
        assert!(has(&out.code, "it\\'s fakeCallSingle()"));
        assert!(has(&out.code, "const after = realCall();"));
        assert!(!has(&out.masked, "fakeCall"));
        assert!(!has(&out.masked, "//"));
        assert!(!has(&out.masked, "/*"));
        assert!(has(&out.masked, "const s = \""));
        assert!(has(&out.masked, "\";\nconst t = '"));
        assert!(has(&out.masked, "';\nconst after = realCall();"));
    }

    #[test]
    fn js_string_escapes_and_line_end_handling() {
        // Escaped quotes stay inside the literal; all content and escapes blank.
        let input = r#"const s = "a\"b"; const t = 'c'; // gone"#;
        let out = checked(Lang::JavaScript, input);
        assert_eq!(
            text(&out.code),
            format!("const s = \"a\\\"b\"; const t = 'c';{}", sp(8))
        );
        assert_eq!(
            text(&out.masked),
            format!(
                "const s = \"{}\"; const t = '{}';{}",
                sp(4),
                sp(1),
                sp(8)
            )
        );

        // Unterminated single-line literals stop at the line break, not at EOF.
        let input = "let a = \"oops\nlet b = 1; // tail\nlet c = 'bad\nlet d = 2;\n";
        let out = checked(Lang::JavaScript, input);
        assert_eq!(
            text(&out.code),
            format!(
                "let a = \"oops\nlet b = 1;{}\nlet c = 'bad\nlet d = 2;\n",
                sp(8)
            )
        );
        assert_eq!(
            text(&out.masked),
            format!(
                "let a = \"{}\nlet b = 1;{}\nlet c = '{}\nlet d = 2;\n",
                sp(4),
                sp(8),
                sp(3)
            )
        );

        // Backslash-newline is a legal line continuation inside JS strings.
        let input = "let s = \"line1\\\nline2\";\nlet after = 1;\n";
        let out = checked(Lang::JavaScript, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(
            text(&out.masked),
            format!(
                "let s = \"{}\n{}\";\nlet after = 1;\n",
                sp(6),
                sp(5)
            )
        );

        // The CRLF form of the same continuation.
        let input = "let s = \"a\\\r\nb\";\r\nnext();\r\n";
        let out = checked(Lang::JavaScript, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(
            text(&out.masked),
            format!("let s = \"{}\r\n{}\";\r\nnext();\r\n", sp(2), sp(1))
        );
    }

    #[test]
    fn js_template_literal_multiline_escapes_and_interpolation() {
        let input = r#"const t = `line1
line2 \` still ${fakeCall("x")} and ${ {a: 1, s: "}"} } tail`;
const after = realCall();
"#;
        let out = checked(Lang::JavaScript, input);
        assert_eq!(text(&out.code), input);

        let open = input.find('`').unwrap();
        let close = input.rfind('`').unwrap();
        let mut expected = input.as_bytes().to_vec();
        blank(&mut expected, open + 1, close);
        assert_eq!(out.masked, expected);

        let masked = text(&out.masked);
        assert_eq!(masked.matches('`').count(), 2);
        assert!(!has(&out.masked, "fakeCall"));
        assert!(!has(&out.masked, "line1"));
        assert!(!has(&out.masked, "line2"));
        assert!(!has(&out.masked, "still"));
        assert!(!has(&out.masked, "tail"));
        assert!(masked.starts_with("const t = `"));
        assert!(masked.contains("`;\nconst after = realCall();\n"));
    }

    #[test]
    fn js_template_nested_templates_comments_and_regex_in_interpolation() {
        let input = r####"const t = `a ${ `inner ${f(1, {y: 2})}` } b ${ name => `${fakeCall(name)}` } c ${ /* ` */ 1 } d ${ /`/.test(x) } e`;
const after = realCall(); // tail
"####;
        let out = checked(Lang::JavaScript, input);

        let mut expected_code = input.as_bytes().to_vec();
        let comment = input.find("// tail").unwrap();
        blank(&mut expected_code, comment, comment + "// tail".len());
        assert_eq!(out.code, expected_code);

        let mut expected_masked = input.as_bytes().to_vec();
        let open = input.find('`').unwrap();
        let close = input.rfind('`').unwrap();
        blank(&mut expected_masked, open + 1, close);
        blank(&mut expected_masked, comment, comment + "// tail".len());
        assert_eq!(out.masked, expected_masked);

        assert!(has(&out.code, "fakeCall(name)"));
        assert!(!has(&out.masked, "fakeCall"));
        assert_eq!(text(&out.masked).matches('`').count(), 2);
        assert!(has(&out.masked, "const after = realCall();"));
    }

    #[test]
    fn js_template_and_regex_unterminated() {
        // Unterminated template runs to EOF; opening backtick survives.
        let input = "const t = `open\nfakeCall()\n${x}\n";
        let out = checked(Lang::JavaScript, input);
        assert_eq!(text(&out.code), input);
        let open = input.find('`').unwrap();
        let mut expected = input.as_bytes().to_vec();
        blank(&mut expected, open + 1, input.len());
        assert_eq!(out.masked, expected);
        assert_eq!(text(&out.masked).matches('`').count(), 1);
        assert!(!has(&out.masked, "fakeCall"));

        // Dangling backslash before a newline: unterminated regex at line end;
        // the backslash is blanked, the newline and next statement survive.
        let input = "const re = /abc\\\nconst ok = 1;\n";
        let out = checked(Lang::JavaScript, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(
            text(&out.masked),
            format!("const re = /{}\nconst ok = 1;\n", sp(4))
        );

        // Plain unterminated regex at newline.
        let input = "const re = /abc\nnext();\n";
        let out = checked(Lang::JavaScript, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(
            text(&out.masked),
            format!("const re = /{}\nnext();\n", sp(3))
        );

        // Unterminated regex at EOF (no newline at all).
        let input = "const re = /abc";
        let out = checked(Lang::JavaScript, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(text(&out.masked), format!("const re = /{}", sp(3)));
    }

    #[test]
    fn js_regex_vs_division_and_decoys() {
        let input = r####"const re = /fakeCall\(/;
const tricky = /\/\/ not comment \/\* also [a/b]"'`]+/g;
const x = a / b / c;
const y = (a + b) / 2;
const z = a / /divRegexDecoy\(/.source.length;
const after = realCall();
"####;
        let out = checked(Lang::JavaScript, input);

        // No real comments exist: regex-contained //, /*, quotes and slashes
        // must remain verbatim in `code`.
        assert_eq!(text(&out.code), input);

        let masked = text(&out.masked);
        assert_eq!(
            masked.lines().next().unwrap(),
            format!("const re = /{}/;", sp("fakeCall\\(".len()))
        );
        assert!(!has(&out.masked, "fakeCall"));
        assert!(!has(&out.masked, "divRegexDecoy"));
        assert!(!has(&out.masked, "not comment"));
        assert!(!has(&out.masked, "also"));
        assert!(!has(&out.masked, "/g;"));
        assert!(has(&out.masked, "const x = a / b / c;"));
        assert!(has(&out.masked, "const y = (a + b) / 2;"));
        assert!(has(&out.masked, "const z = a / /"));
        assert!(has(&out.masked, ".source.length;"));
        assert!(has(&out.masked, "const after = realCall();"));
    }

    #[test]
    fn js_postfix_increment_is_not_regex_context() {
        let input = "const a = count++ / total;\nconst b = count-- / total;\nconst c = count++ + /fakeCall\\(/;\nconst d = count++ / /fakeCall2\\(/.source.length;\n";
        let out = checked(Lang::JavaScript, input);
        assert_eq!(text(&out.code), input);
        // If ++/-- fell through to the '+'/'-' rule, the slash after count++
        // would start a regex and blank the rest of the division expression.
        assert!(has(&out.masked, "const a = count++ / total;"));
        assert!(has(&out.masked, "const b = count-- / total;"));
        assert!(has(&out.masked, "const c = count++ + /"));
        assert!(has(&out.masked, "const d = count++ / /"));
        assert!(!has(&out.masked, "fakeCall"));
        assert!(!has(&out.masked, "fakeCall2"));
    }

    #[test]
    fn js_keyword_property_names_are_not_regex_context() {
        let input = r####"const a = obj.return / 2;
const b = obj.delete / 2;
const c = obj. /* comment */ in / 2;
const d = `x ${obj.return / 2} y ${obj.await / 2}`;
const e = realCall();
"####;
        let out = checked(Lang::JavaScript, input);
        let masked = text(&out.masked);
        assert!(has(&out.masked, "const a = obj.return / 2;"));
        assert!(has(&out.masked, "const b = obj.delete / 2;"));
        assert!(has(&out.masked, "const c = obj."));
        assert!(has(&out.masked, " / 2;"));
        assert!(has(&out.masked, "const d = `"));
        assert!(has(&out.masked, "const e = realCall();"));
        assert!(!has(&out.masked, "comment"));
        assert_eq!(masked.matches('`').count(), 2);
        // The interpolations (including their keywords and divisions) are
        // blanked as part of the template literal.
        assert!(!has(&out.masked, "obj.await"));
        assert!(!has(&out.masked, "y $"));
    }

    #[test]
    fn js_regex_after_keywords() {
        let cases: &[(&str, &str)] = &[
            ("decoyReturn", r"return /decoyReturn\(/;"),
            ("decoyCase", r"case /decoyCase\(/:"),
            ("decoyThrow", r"throw /decoyThrow\(/;"),
            ("decoyTypeof", r"typeof /decoyTypeof\(/;"),
            ("decoyDelete", r"delete /decoyDelete\(/.x;"),
            ("decoyVoid", r"void /decoyVoid\(/;"),
            ("decoyIn", r"x in /decoyIn\(/;"),
            ("decoyOf", r"for (x of /decoyOf\(/);"),
            ("decoyYield", r"yield /decoyYield\(/;"),
            ("decoyAwait", r"await /decoyAwait\(/;"),
            ("decoyElse", r"else /decoyElse\(/;"),
            ("decoyDo", r"do /decoyDo\(/;"),
        ];
        for &(decoy, src) in cases {
            let out = checked(Lang::JavaScript, src);
            assert_eq!(text(&out.code), src, "code changed for {src}");
            assert!(has(&out.code, decoy), "decoy missing from code for {src}");
            assert!(
                !has(&out.masked, decoy),
                "regex decoy {decoy} leaked into masked for {src}"
            );
        }
    }

    #[test]
    fn js_regex_after_punctuation() {
        let cases: &[(&str, &str)] = &[
            ("decoyBrace", r"function f() { /decoyBrace\(/; }"),
            ("decoyBracket", r"const a = [/decoyBracket\(/];"),
            ("decoyParen", r"f(/decoyParen\(/);"),
            ("decoyComma", r"f(1, /decoyComma\(/);"),
            ("decoySemi", r"let a = 1; /decoySemi\(/;"),
            ("decoyColon", r"const o = {k: /decoyColon\(/};"),
            ("decoyEq", r"const a = /decoyEq\(/;"),
            ("decoyBang", r"const a = !/decoyBang\(/;"),
            ("decoyAmp", r"const a = x & /decoyAmp\(/;"),
            ("decoyPipe", r"const a = x | /decoyPipe\(/;"),
            (
                "decoyQuestion",
                r"const a = x ? /decoyQuestion\(/ : /decoyQuestion2\(/;",
            ),
            ("decoyPlus", r"const a = x + /decoyPlus\(/;"),
            ("decoyMinus", r"const a = x - /decoyMinus\(/;"),
            ("decoyStar", r"const a = x * /decoyStar\(/;"),
            ("decoyPercent", r"const a = x % /decoyPercent\(/;"),
            ("decoyCaret", r"const a = x ^ /decoyCaret\(/;"),
            ("decoyTilde", r"const a = ~/decoyTilde\(/;"),
            ("decoyLt", r"const a = x < /decoyLt\(/;"),
            ("decoyGt", r"const a = x > /decoyGt\(/;"),
            ("decoyArrow", r"const f = x => /decoyArrow\(/;"),
        ];
        for &(decoy, src) in cases {
            let out = checked(Lang::JavaScript, src);
            assert_eq!(text(&out.code), src, "code changed for {src}");
            assert!(has(&out.code, decoy), "decoy missing from code for {src}");
            assert!(
                !has(&out.masked, decoy),
                "regex decoy {decoy} leaked into masked for {src}"
            );
        }
    }

    #[test]
    fn python_exact_layout_basic() {
        let input = "x = \"ab\"  # c\ny = 'z' + \"\"\"q\"\"\"\n";
        let out = checked(Lang::Python, input);
        let expected_code = format!("x = \"ab\"{}\ny = 'z' + \"\"\"q\"\"\"\n", sp(5));
        let expected_masked = format!(
            "x = \"{}\"{}\ny = '{}' + \"\"\"{}\"\"\"\n",
            sp(2),
            sp(5),
            sp(1),
            sp(1)
        );
        assert_eq!(text(&out.code), expected_code);
        assert_eq!(text(&out.masked), expected_masked);
    }

    #[test]
    fn python_comments_prefixes_and_triple_quotes() {
        let input = r####"# top fakeCall0() comment
doc = """triple fakeCall1()
line two # still string fakeCall2()
end"""
other = '''single-quoted fakeCall3() with it's inside
last fakeCall4()'''
raw = r"raw \" escaped quote fakeCall5()"   # trailing fakeCall6()
bytes = rb'raw bytes \' fakeCall7()'
fmt = f"interp {fakeCall8()} and fakeCall9() end"
plain = u"unicode fakeCall10()"
after = realCall()
"####;
        let out = checked(Lang::Python, input);

        // Comments are blanked in code; strings (including # inside strings)
        // remain verbatim in code.
        for gone in [
            "fakeCall0",
            "trailing fakeCall6",
            "top fakeCall0",
        ] {
            assert!(!has(&out.code, gone), "{gone} leaked into code");
            assert!(!has(&out.masked, gone), "{gone} leaked into masked");
        }
        for kept in [
            "fakeCall1()",
            "line two # still string fakeCall2()",
            "with it's inside",
            "fakeCall3()",
            "fakeCall4()",
            "escaped quote fakeCall5()",
            "fakeCall7()",
            "fakeCall8()",
            "fakeCall9()",
            "fakeCall10()",
            "after = realCall()",
        ] {
            assert!(has(&out.code, kept), "{kept} missing from code");
        }

        let masked = text(&out.masked);
        assert!(!has(&out.masked, "fakeCall"));
        for gone in [
            "triple fakeCall1",
            "line two",
            "still string",
            "single-quoted fakeCall3",
            "with it",
            "last fakeCall4",
            "escaped",
            "raw bytes",
            "interp",
            "unicode",
            "still",
        ] {
            assert!(!has(&out.masked, gone), "{gone} leaked into masked");
        }
        assert!(has(&out.masked, "doc = \"\"\""));
        assert!(has(&out.masked, "raw = r\""));
        assert!(has(&out.masked, "bytes = rb'"));
        assert!(has(&out.masked, "fmt = f\""));
        assert!(has(&out.masked, "plain = u\""));
        assert!(has(&out.masked, "after = realCall()\n"));
        assert!(has(&out.masked, "\"\"\"\nother = '''"));
        assert!(has(&out.masked, "'''\nraw = r\""));
        assert_eq!(masked.matches("\"\"\"").count(), 2);
        assert_eq!(masked.matches("'''").count(), 2);
    }

    #[test]
    fn python_unterminated_strings_and_continuation() {
        // Single-line unterminated literals stop at their line break.
        let input = "a = \"oops\nb = 'bad\nc = 2\n";
        let out = checked(Lang::Python, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(
            text(&out.masked),
            format!("a = \"{}\nb = '{}\nc = 2\n", sp(4), sp(3))
        );

        // Backslash-newline continuation (LF).
        let input = "d = \"line1\\\nline2\"\ne = 3\n";
        let out = checked(Lang::Python, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(
            text(&out.masked),
            format!("d = \"{}\n{}\"\ne = 3\n", sp(6), sp(5))
        );

        // Backslash-CRLF continuation.
        let input = "d = \"a\\\r\nb\";\r\ne = 4;\r\n";
        let out = checked(Lang::Python, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(
            text(&out.masked),
            format!("d = \"{}\r\n{}\";\r\ne = 4;\r\n", sp(2), sp(1))
        );

        // Unterminated triple quote: blank through EOF, keeping opening run
        // and all newlines.
        let input = "t = \"\"\"open fakeCall()\nsecond line\n";
        let out = checked(Lang::Python, input);
        assert_eq!(text(&out.code), input);
        let start = input.find("\"\"\"").unwrap() + 3;
        let mut expected = input.as_bytes().to_vec();
        blank(&mut expected, start, input.len());
        assert_eq!(out.masked, expected);
        assert!(has(&out.masked, "t = \"\"\""));
        assert!(!has(&out.masked, "fakeCall"));
    }

    #[test]
    fn python_fstring_blanks_whole_literal() {
        let input = r#"x = f"value {fakeCall(1)} and {x + 1}" + realCall()"#;
        let out = checked(Lang::Python, input);
        assert_eq!(text(&out.code), input);
        assert!(!has(&out.masked, "fakeCall"));
        assert!(!has(&out.masked, "{"));
        assert!(!has(&out.masked, "value"));
        assert!(has(&out.masked, "x = f\""));
        assert!(has(&out.masked, "\" + realCall()"));
        assert_eq!(text(&out.masked).matches('"').count(), 2);
    }

    #[test]
    fn rust_nested_block_comments_exact() {
        let input = "/* a /* b */ c */ let x = 1;\n/* d */ let y = 2;\n";
        let out = checked(Lang::Rust, input);
        let expected = format!("{} let x = 1;\n{} let y = 2;\n", sp(17), sp(7));
        assert_eq!(text(&out.code), expected);
        assert_eq!(text(&out.masked), expected);
    }

    #[test]
    fn rust_comments_attributes_and_decoys() {
        let input = r####"/// doc fakeCall1()
//! inner fakeCall2()
let a = 1; // tail fakeCall3()
/* outer fakeCall4()
   /* nested fakeCall5() */
   still comment fakeCall6()
*/
#[derive(Debug, Clone)]
#![allow(dead_code)]
#[doc = "attr fakeCall7()"]
fn realCall() {}
"####;
        let out = checked(Lang::Rust, input);
        for n in 1..=6 {
            let decoy = format!("fakeCall{n}");
            assert!(!has(&out.code, &decoy), "{decoy} leaked into code");
            assert!(!has(&out.masked, &decoy), "{decoy} leaked into masked");
        }
        assert!(has(&out.code, "fakeCall7()"));
        assert!(!has(&out.masked, "fakeCall7"));
        assert!(!has(&out.code, "still comment"));
        assert!(!has(&out.masked, "still comment"));

        assert!(has(&out.code, "#[derive(Debug, Clone)]"));
        assert!(has(&out.code, "#![allow(dead_code)]"));
        assert!(has(&out.code, "#[doc = \"attr fakeCall7()\"]"));
        assert!(has(&out.masked, "#[derive(Debug, Clone)]"));
        assert!(has(&out.masked, "#![allow(dead_code)]"));
        assert!(has(&out.masked, "#[doc = \""));
        assert!(has(&out.masked, "let a = 1;"));
        assert!(has(&out.masked, "fn realCall() {}"));
    }

    #[test]
    fn rust_raw_strings_hashes_and_multiline() {
        let input = r####"let a = r"raw fakeCallA() \n not escape";
let cmt = r#"// fakeLineComment /* fakeBlockComment */ fakeCallF()"#;
let b = r#"quoted "inside" fakeCallB()"#;
let c = r##"one "# not enough fakeCallC() end"##;
let d = br#"byte raw fakeCallD()"#;
let e = cr##"c raw fakeCallE()"##;
let m = r#"line1
line2 "quoted" fakeCallM()
"#;
let after = realCall();
"####;
        let out = checked(Lang::Rust, input);
        // No comments exist outside raw strings; comment-like raw text stays
        // verbatim in code.
        assert_eq!(text(&out.code), input);

        let masked = text(&out.masked);
        assert!(!has(&out.masked, "fakeCall"));
        for gone in [
            "fakeLineComment",
            "fakeBlockComment",
            "not escape",
            "inside",
            "not enough",
            "byte raw",
            "c raw",
            "line1",
            "line2",
            "quoted",
        ] {
            assert!(!has(&out.masked, gone), "{gone} leaked into masked");
        }
        // Opening and closing raw delimiters survive in masked.
        assert!(has(&out.masked, "let a = r\""));
        assert!(has(&out.masked, "\";\nlet cmt = r#\""));
        assert!(has(&out.masked, "let cmt = r#\""));
        assert!(has(&out.masked, "\"#;\nlet b = r#\""));
        assert!(has(&out.masked, "\"#;\nlet c = r##\""));
        assert!(has(&out.masked, "\"##;\nlet d = br#\""));
        assert!(has(&out.masked, "\"#;\nlet e = cr##\""));
        assert!(has(&out.masked, "\"##;\nlet m = r#\""));
        assert!(has(&out.masked, "let m = r#\""));
        assert!(has(&out.masked, "\"#;\nlet after = realCall();\n"));
        assert!(has(&out.masked, "let after = realCall();"));
        assert_eq!(masked.matches("br#\"").count(), 1);
        assert_eq!(masked.matches("cr##\"").count(), 1);
    }

    #[test]
    fn rust_raw_identifiers_are_not_raw_strings() {
        let input = "let r#type = r#\"fakeCall()\"#;\nlet x = r#match;\nlet y = br#\"fakeCall2()\"#;\n";
        let out = checked(Lang::Rust, input);
        assert_eq!(text(&out.code), input);
        assert!(has(&out.masked, "let r#type = r#\""));
        assert!(has(&out.masked, "let x = r#match;"));
        assert!(has(&out.masked, "let y = br#\""));
        assert!(has(&out.code, "fakeCall()"));
        assert!(has(&out.code, "fakeCall2()"));
        assert!(!has(&out.masked, "fakeCall"));
    }

    #[test]
    fn rust_strings_chars_and_lifetimes() {
        let input = r####"fn f<'a>(x: &'a str) -> &'static str {
    let s = "hello \"fakeCallS()\" \\ world";
    let multi = "line1
line2 fakeCallM()";
    let b = b"byte fakeCallB()";
    let c = c"cstr fakeCallC()";
    let c1 = 'a';
    let c2 = '\n';
    let c3 = '\x7f';
    let c4 = '\u{1F600}';
    let c5 = '😀';
    let c6 = '\'';
    let c7 = '\\';
    let bz = b'z';
    x
}
struct Foo<'a> { s: &'a str }
"####;
        let out = checked(Lang::Rust, input);
        assert_eq!(text(&out.code), input);

        let masked = text(&out.masked);
        // Lifetimes are code, not unterminated char literals.
        assert!(masked.contains("fn f<'a>(x: &'a str) -> &'static str {"));
        assert!(masked.contains("struct Foo<'a> { s: &'a str }"));

        // String and char contents are gone from masked.
        assert!(!has(&out.masked, "fakeCall"));
        for gone in [
            "hello", "world", "line1", "line2", "byte", "cstr", "1F600",
        ] {
            assert!(!has(&out.masked, gone), "{gone} leaked into masked");
        }
        assert!(!has(&out.masked, "😀"));

        // Delimiters and prefixes survive.
        assert!(has(&out.masked, "let s = \""));
        assert!(has(&out.masked, "\";\n    let multi = \""));
        assert!(has(&out.masked, "\";\n    let b = b\""));
        assert!(has(&out.masked, "\";\n    let c = c\""));

        assert!(masked.contains(&format!("let c1 = '{}';", sp(1))));
        assert!(masked.contains(&format!("let c2 = '{}';", sp(2))));
        assert!(masked.contains(&format!("let c3 = '{}';", sp(4))));
        assert!(masked.contains(&format!("let c4 = '{}';", sp(9))));
        assert!(masked.contains(&format!("let c5 = '{}';", sp(4))));
        assert!(masked.contains(&format!("let c6 = '{}';", sp(2))));
        assert!(masked.contains(&format!("let c7 = '{}';", sp(2))));
        assert!(masked.contains(&format!("let bz = b'{}';", sp(1))));
    }

    #[test]
    fn rust_unterminated_constructs() {
        // Unterminated nested block comment: the inner */ only closes depth 2.
        let input = "let a = 1; /* outer /* inner */ still\nfakeCall()\n";
        let out = checked(Lang::Rust, input);
        let comment_start = input.find("/*").unwrap();
        let mut expected = input.as_bytes().to_vec();
        blank(&mut expected, comment_start, input.len());
        assert_eq!(out.code, expected);
        assert_eq!(out.masked, expected);
        assert!(!has(&out.masked, "fakeCall"));

        // Unterminated normal string runs to EOF.
        let input = "let s = \"open\nfakeCall2()\n";
        let out = checked(Lang::Rust, input);
        assert_eq!(text(&out.code), input);
        let after_quote = input.find('"').unwrap() + 1;
        let mut expected = input.as_bytes().to_vec();
        blank(&mut expected, after_quote, input.len());
        assert_eq!(out.masked, expected);
        assert!(!has(&out.masked, "fakeCall2"));

        // Unterminated raw string keeps its opening delimiter.
        let input = "let r = r##\"open\nfakeCall3()\n";
        let out = checked(Lang::Rust, input);
        assert_eq!(text(&out.code), input);
        let open = input.find("r##\"").unwrap();
        let content_start = open + "r##\"".len();
        let mut expected = input.as_bytes().to_vec();
        blank(&mut expected, content_start, input.len());
        assert_eq!(out.masked, expected);
        assert!(has(&out.masked, "let r = r##\""));
        assert!(!has(&out.masked, "fakeCall3"));

        // Stray apostrophes / lifetimes at EOF remain code.
        let input = "let x = &'a str; let y = '";
        let out = checked(Lang::Rust, input);
        assert_eq!(out.code, input.as_bytes());
        assert_eq!(out.masked, input.as_bytes());
    }

    #[test]
    fn go_comments_strings_and_runes() {
        let input = r####"package main

// fakeCall1()
/* fakeCall2()
   still comment fakeCall3() */
var s = "hello \"fakeCall4()\" \\ // not a comment"
var r = 'a'
var n = '\n'
var u = '\u1234'
var x = '\x7f'
var emoji = '😀'
var after = realCall() // tail fakeCall5()
"####;
        let out = checked(Lang::Go, input);

        // Real comments are gone from code; the // inside the string is not a
        // comment and remains verbatim.
        for gone in [
            "fakeCall1",
            "fakeCall2",
            "fakeCall3",
            "fakeCall5",
            "still comment",
            "tail fakeCall5",
        ] {
            assert!(!has(&out.code, gone), "{gone} leaked into code");
            assert!(!has(&out.masked, gone), "{gone} leaked into masked");
        }
        assert!(has(&out.code, "fakeCall4()"));
        assert!(has(&out.code, "// not a comment"));
        assert!(has(&out.code, "var after = realCall()"));

        let masked = text(&out.masked);
        assert!(!has(&out.masked, "fakeCall"));
        assert!(!has(&out.masked, "hello"));
        assert!(!has(&out.masked, "not a comment"));
        assert!(has(&out.masked, "var after = realCall()"));

        let s_line_src = input
            .lines()
            .find(|line| line.starts_with("var s = "))
            .unwrap();
        let open = s_line_src.find('"').unwrap();
        let content_len = s_line_src.len() - open - 2;
        let s_line_masked = masked
            .lines()
            .find(|line| line.starts_with("var s = "))
            .unwrap();
        assert_eq!(s_line_masked, format!("var s = \"{}\"", sp(content_len)));

        assert!(masked.contains(&format!("var r = '{}'\n", sp(1))));
        assert!(masked.contains(&format!("var n = '{}'\n", sp(2))));
        assert!(masked.contains(&format!("var u = '{}'\n", sp(6))));
        assert!(masked.contains(&format!("var x = '{}'\n", sp(4))));
        assert!(masked.contains(&format!("var emoji = '{}'\n", sp(4))));
        assert!(has(&out.masked, "\"\nvar r = ' '"));
        assert_eq!(masked.matches('"').count(), 2);
        assert_eq!(masked.matches('\'').count(), 10);
    }

    #[test]
    fn go_raw_backtick_multiline() {
        let input = r####"package main
var s = `line one // fakeCall1()
/* fakeCall2() */
"quotes" 'runes' fakeCall3()
line last`
var after = realCall()
"####;
        let out = checked(Lang::Go, input);
        // Comment-like tokens inside the raw string are string content, not
        // comments, so code stays verbatim.
        assert_eq!(text(&out.code), input);

        let open = input.find('`').unwrap();
        let close = input.rfind('`').unwrap();
        let mut expected = input.as_bytes().to_vec();
        blank(&mut expected, open + 1, close);
        assert_eq!(out.masked, expected);
        assert!(!has(&out.masked, "fakeCall"));
        assert_eq!(text(&out.masked).matches('`').count(), 2);
        assert!(has(&out.masked, "package main\nvar s = `"));
        assert!(has(&out.masked, "`\nvar after = realCall()\n"));
    }

    #[test]
    fn go_non_nested_block_comment() {
        let input = "/* outer /* inner */ var a = realCall() /* fakeCall() */\nvar b = 1;\n";
        let out = checked(Lang::Go, input);
        let first_end = input.find("*/").unwrap() + 2;
        let second_start = input.find("/* fakeCall").unwrap();
        let mut expected = input.as_bytes().to_vec();
        blank(&mut expected, 0, first_end);
        blank(
            &mut expected,
            second_start,
            second_start + "/* fakeCall() */".len(),
        );
        assert_eq!(out.code, expected);
        assert_eq!(out.masked, expected);
        assert!(has(&out.masked, "var a = realCall()"));
        assert!(has(&out.masked, "var b = 1;"));
        assert!(!has(&out.code, "inner"));
        assert!(!has(&out.code, "fakeCall"));
        assert!(!has(&out.masked, "fakeCall"));
    }

    #[test]
    fn go_unterminated_constructs() {
        // Interpreted string stops at its line break, not at EOF.
        let input = "var s = \"oops\nvar after = 1\n";
        let out = checked(Lang::Go, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(
            text(&out.masked),
            format!("var s = \"{}\nvar after = 1\n", sp(4))
        );

        // Rune literal likewise stops at its line break.
        let input = "var r = 'x\nvar after = 2\n";
        let out = checked(Lang::Go, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(
            text(&out.masked),
            format!("var r = '{}\nvar after = 2\n", sp(1))
        );

        // Unterminated block comment runs to EOF.
        let input = "/* open fakeCall()\nstill\n";
        let out = checked(Lang::Go, input);
        let mut expected = input.as_bytes().to_vec();
        blank(&mut expected, 0, input.len());
        assert_eq!(out.code, expected);
        assert_eq!(out.masked, expected);

        // Unterminated raw string runs to EOF but keeps its opening backtick.
        let input = "var raw = `open\nfakeCall2()\n";
        let out = checked(Lang::Go, input);
        assert_eq!(text(&out.code), input);
        let start = input.find('`').unwrap() + 1;
        let mut expected = input.as_bytes().to_vec();
        blank(&mut expected, start, input.len());
        assert_eq!(out.masked, expected);
        assert!(has(&out.masked, "var raw = `"));
        assert!(!has(&out.masked, "fakeCall2"));

        // Unterminated rune literal at EOF.
        let input = "var r = 'x";
        let out = checked(Lang::Go, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(text(&out.masked), format!("var r = '{}", sp(1)));
    }

    #[test]
    fn gdscript_comments_strings_prefixes_and_annotations() {
        let input = r####"# fakeCall0()
@export var name: String = "fakeCall1() # not comment"
@onready var single = 'it\'s fakeCall2()'
var raw = r"raw fakeCall3() \" still"
var node = &"node fakeCall4()"
var path = ^"path fakeCall5()"
var after = realCall() # tail fakeCall6()
"####;
        let out = checked(Lang::GdScript, input);

        for gone in ["fakeCall0", "fakeCall6", "tail fakeCall6"] {
            assert!(!has(&out.code, gone), "{gone} leaked into code");
            assert!(!has(&out.masked, gone), "{gone} leaked into masked");
        }
        assert!(!has(&out.code, "tail"));
        for kept in [
            "fakeCall1()",
            "# not comment",
            "fakeCall2()",
            "fakeCall3()",
            "fakeCall4()",
            "fakeCall5()",
            "realCall()",
        ] {
            assert!(has(&out.code, kept), "{kept} missing from code");
        }

        let masked = text(&out.masked);
        assert!(!has(&out.masked, "fakeCall"));
        assert!(!has(&out.masked, "not comment"));
        assert!(!has(&out.masked, "tail"));
        assert!(!has(&out.masked, "still"));
        // Annotations are code, and r/&/^ prefixes survive before the kept quote.
        assert!(has(&out.masked, "@export var name: String = \""));
        assert!(has(&out.masked, "@onready var single = '"));
        assert!(has(&out.masked, "var raw = r\""));
        assert!(has(&out.masked, "var node = &\""));
        assert!(has(&out.masked, "var path = ^\""));
        assert!(has(&out.masked, "var after = realCall()"));
        assert_eq!(masked.matches('"').count(), 8);
        assert_eq!(masked.matches('\'').count(), 2);
    }

    #[test]
    fn gdscript_triple_quotes_raw_prefix_and_multiline() {
        let input = r####"var doc = """line one fakeCall1()
# not comment fakeCall2()
line three"""
var rawdoc = r"""raw prefix fakeCall3() \" still
second raw"""
var other = '''single fakeCall4()
last'''
var after = realCall()
# trailing fakeCall5()
"####;
        let out = checked(Lang::GdScript, input);

        assert!(!has(&out.code, "fakeCall5"));
        assert!(!has(&out.code, "trailing"));
        for kept in [
            "fakeCall1()",
            "# not comment fakeCall2()",
            "fakeCall3()",
            "fakeCall4()",
            "var after = realCall()",
        ] {
            assert!(has(&out.code, kept), "{kept} missing from code");
        }

        let masked = text(&out.masked);
        assert!(!has(&out.masked, "fakeCall"));
        assert!(!has(&out.masked, "not comment"));
        assert!(!has(&out.masked, "still"));
        assert!(!has(&out.masked, "trailing"));
        assert!(has(&out.masked, "var doc = \"\"\""));
        assert!(has(&out.masked, "var rawdoc = r\"\"\""));
        assert!(has(&out.masked, "var other = '''"));
        assert!(has(&out.masked, "\"\"\"\nvar rawdoc = r\"\"\""));
        assert!(has(&out.masked, "\"\"\"\nvar other = '''"));
        assert!(has(&out.masked, "'''\nvar after = realCall()"));
        assert!(has(&out.masked, "var after = realCall()"));
        assert_eq!(masked.matches("\"\"\"").count(), 4);
        assert_eq!(masked.matches("'''").count(), 2);
    }

    #[test]
    fn gdscript_unterminated_constructs() {
        let input = "var a = \"oops\nvar b = 1\n";
        let out = checked(Lang::GdScript, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(
            text(&out.masked),
            format!("var a = \"{}\nvar b = 1\n", sp(4))
        );

        let input = "var a = 'bad\nvar b = 2\n";
        let out = checked(Lang::GdScript, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(
            text(&out.masked),
            format!("var a = '{}\nvar b = 2\n", sp(3))
        );

        let input = "var t = \"\"\"open fakeCall()\nmore\n";
        let out = checked(Lang::GdScript, input);
        assert_eq!(text(&out.code), input);
        let start = input.find("\"\"\"").unwrap() + 3;
        let mut expected = input.as_bytes().to_vec();
        blank(&mut expected, start, input.len());
        assert_eq!(out.masked, expected);
        assert!(has(&out.masked, "var t = \"\"\""));
        assert!(!has(&out.masked, "fakeCall"));

        let input = "var q = \"open";
        let out = checked(Lang::GdScript, input);
        assert_eq!(text(&out.code), input);
        assert_eq!(text(&out.masked), format!("var q = \"{}", sp(4)));
    }

    #[test]
    fn mixed_invariants_all_languages_preserve_layout() {
        let samples: &[(Lang, &str)] = &[
            (
                Lang::JavaScript,
                "// коммент 😀\r\nconst s = \"汉字\";\r\nconst t = `многострочный\r\nтекст`;\r\nconst re = /привет/gi;\r\n",
            ),
            (
                Lang::TypeScript,
                "/* 注释 */\r\nlet x: string = 'значение';\r\nconst re = /漢字/g;\r\n",
            ),
            (
                Lang::Python,
                "# комментарий 汉字\r\ns = \"эмодзи 😀\"\r\n'''много\r\nстрочно'''\r\nsingle = 'тест' # хвост\r\n",
            ),
            (
                Lang::Rust,
                "// комментарий 😀\r\nlet s = \"汉字\";\r\nlet r = r#\"строка\r\nещё\"#;\r\nlet c = '😀'; // хвост\r\n",
            ),
            (
                Lang::Go,
                "// коммент\r\nvar s = \"汉字\"\r\nvar raw = `строка\r\nещё`\r\nvar r = '😀'\r\n",
            ),
            (
                Lang::GdScript,
                "# коммент 😀\r\nvar s = \"汉字\"\r\nvar t = \"\"\"много\r\nстрочно\"\"\"\r\nvar x = 'тест' # хвост\r\n",
            ),
            (Lang::Other, "// untouched 😀\r\n\"汉字\"\r\n"),
        ];
        for &(lang, input) in samples {
            let out = checked(lang, input);
            let nl = |bytes: &[u8]| -> Vec<u8> {
                bytes
                    .iter()
                    .copied()
                    .filter(|&b| b == b'\n' || b == b'\r')
                    .collect()
            };
            assert_eq!(nl(&out.code), nl(input.as_bytes()), "code newlines for {lang:?}");
            assert_eq!(
                nl(&out.masked),
                nl(input.as_bytes()),
                "masked newlines for {lang:?}"
            );
            if lang == Lang::Other {
                assert_eq!(out.code, input.as_bytes());
                assert_eq!(out.masked, input.as_bytes());
            }
        }

        // A lone CR also ends a line comment without being rewritten.
        let out = checked(Lang::JavaScript, "// lone CR\rconst after = 1;\n");
        assert!(has(&out.masked, "const after = 1;"));
        assert_eq!(
            out.masked[10],
            b'\r',
            "lone CR must stay at its original offset"
        );
    }

    #[test]
    fn unicode_in_comments_strings_and_code_all_languages() {
        let cases: &[(Lang, &str, &str, &str, &str)] = &[
            (
                Lang::JavaScript,
                "const перем = \"汉字😀\"; // Привет\n",
                "Привет",
                "汉字😀",
                "перем",
            ),
            (
                Lang::TypeScript,
                "let перем: string = '漢字😀'; /* Привет */\n",
                "Привет",
                "漢字😀",
                "перем",
            ),
            (
                Lang::Python,
                "перем = \"汉字😀\"  # Привет\n",
                "Привет",
                "汉字😀",
                "перем",
            ),
            (
                Lang::Rust,
                "let перем = \"汉字😀\"; // Привет\n",
                "Привет",
                "汉字😀",
                "перем",
            ),
            (
                Lang::Go,
                "var перем = \"汉字😀\" // Привет\n",
                "Привет",
                "汉字😀",
                "перем",
            ),
            (
                Lang::GdScript,
                "var перем = \"汉字😀\" # Привет\n",
                "Привет",
                "汉字😀",
                "перем",
            ),
        ];
        for &(lang, input, comment_decoy, string_decoy, code_ident) in cases {
            let out = checked(lang, input);
            assert_eq!(out.code.len(), input.len());
            assert_eq!(out.masked.len(), input.len());
            assert!(
                !has(&out.code, comment_decoy),
                "comment decoy survived in code for {lang:?}"
            );
            assert!(
                !has(&out.masked, comment_decoy),
                "comment decoy survived in masked for {lang:?}"
            );
            assert!(
                has(&out.code, string_decoy),
                "string content missing from code for {lang:?}"
            );
            assert!(
                !has(&out.masked, string_decoy),
                "string content survived in masked for {lang:?}"
            );
            assert!(
                has(&out.code, code_ident),
                "non-ASCII code identifier changed for {lang:?}"
            );
            assert!(
                has(&out.masked, code_ident),
                "non-ASCII code identifier changed in masked for {lang:?}"
            );
        }
    }

    #[test]
    fn bom_inputs_are_preserved_and_safe() {
        let bom = "\u{FEFF}";
        let langs = [
            Lang::JavaScript,
            Lang::TypeScript,
            Lang::Python,
            Lang::Rust,
            Lang::Go,
            Lang::GdScript,
            Lang::Other,
        ];
        // A BOM-only file passes through every scanner untouched.
        for lang in langs {
            let out = checked(lang, bom);
            assert_eq!(out.code, bom.as_bytes(), "BOM changed in code for {lang:?}");
            assert_eq!(
                out.masked,
                bom.as_bytes(),
                "BOM changed in masked for {lang:?}"
            );
        }

        let cases: [(Lang, String); 6] = [
            (
                Lang::JavaScript,
                format!("{bom}// comment fakeCall()\r\nconst s = \"汉字😀\";"),
            ),
            (
                Lang::TypeScript,
                format!("{bom}/* fakeCall() */ let s = \"x\";"),
            ),
            (
                Lang::Python,
                format!("{bom}# comment fakeCall()\ns = \"汉字\"\n"),
            ),
            (
                Lang::Rust,
                format!("{bom}// comment fakeCall()\nlet s = \"汉字\";\n"),
            ),
            (Lang::Go, format!("{bom}// comment fakeCall()\nvar s = \"汉字\"\n")),
            (
                Lang::GdScript,
                format!("{bom}# comment fakeCall()\nvar s = \"汉字\"\n"),
            ),
        ];
        for (lang, input) in cases {
            let out = checked(lang, &input);
            assert!(
                out.code.starts_with(bom.as_bytes()),
                "BOM not preserved in code for {lang:?}"
            );
            assert!(
                out.masked.starts_with(bom.as_bytes()),
                "BOM not preserved in masked for {lang:?}"
            );
            assert!(!has(&out.masked, "fakeCall"));
            assert!(!has(&out.code, "fakeCall"));
        }
    }

    #[test]
    fn unterminated_constructs_at_eof_are_safe() {
        let cases: &[(Lang, &str)] = &[
            (Lang::JavaScript, "/* open fakeCall()\n"),
            (Lang::JavaScript, "`open ${fakeCall()"),
            (Lang::JavaScript, "/open fakeCall()"),
            (Lang::TypeScript, "'open fakeCall()"),
            (Lang::Python, "\"\"\"open fakeCall()"),
            (Lang::Python, "'open fakeCall()"),
            (Lang::Rust, "/* open /* nested */ fakeCall()"),
            (Lang::Rust, "r##\"open fakeCall()"),
            (Lang::Rust, "let s = \"open fakeCall()"),
            (Lang::Rust, "'\\u{1F600"),
            (Lang::Go, "/* open fakeCall()"),
            (Lang::Go, "`open fakeCall()"),
            (Lang::Go, "\"open fakeCall()"),
            (Lang::Go, "'a"),
            (Lang::GdScript, "\"\"\"open fakeCall()"),
            (Lang::GdScript, "'open fakeCall()"),
        ];
        for &(lang, input) in cases {
            let out = checked(lang, input);
            assert!(
                !has(&out.masked, "fakeCall"),
                "decoy survived in masked for {lang:?}: {input:?}"
            );
        }
    }

    // ---- R02: C#, Java, C++ ----

    #[test]
    fn r02_detect_lang_new_extensions() {
        let cases: &[(&str, Lang)] = &[
            ("Program.cs", Lang::CSharp),
            ("PROGRAM.CS", Lang::CSharp),
            ("src/Billing/Invoice.cs", Lang::CSharp),
            ("C:\\src\\Invoice.CS", Lang::CSharp),
            ("Main.java", Lang::Java),
            ("MAIN.JAVA", Lang::Java),
            ("src/main/java/a/b/Invoice.java", Lang::Java),
            ("main.cpp", Lang::Cpp),
            ("main.cc", Lang::Cpp),
            ("main.cxx", Lang::Cpp),
            ("main.c++", Lang::Cpp),
            ("MAIN.CPP", Lang::Cpp),
            ("ledger.hpp", Lang::Cpp),
            ("ledger.hh", Lang::Cpp),
            ("ledger.hxx", Lang::Cpp),
            ("ledger.h++", Lang::Cpp),
            ("ledger.h", Lang::Cpp),
            ("inline.inl", Lang::Cpp),
            ("INLINE.INL", Lang::Cpp),
            ("main.c", Lang::Other),
            ("Class1.cs.bak", Lang::Other),
            ("cs", Lang::Other),
            ("java/README", Lang::Other),
            ("hpp/readme.txt", Lang::Other),
        ];
        for &(path, want) in cases {
            assert_eq!(detect_lang(path), want, "path = {path:?}");
        }
    }

    #[test]
    fn r02_cs_layout_comments_strings_chars_and_preprocessor() {
        // Exact layout: comments and string/char contents become spaces, newlines stay.
        let input = "var s = \"abc\"; // x\r\nchar c = '\\n';\n";
        let out = checked(Lang::CSharp, input);
        assert_eq!(text(&out.code), "var s = \"abc\";     \r\nchar c = '\\n';\n");
        assert_eq!(text(&out.masked), "var s = \"   \";     \r\nchar c = '  ';\n");

        let sample = concat!(
            "using System; // fakeLine()\n",
            "/// <summary>fakeDoc()</summary>\n",
            "/* fakeBlock() */\n",
            "#region fakeRegion()\n",
            "#if DEBUG // tailFake()\n",
            "[Fact]\n",
            "public void Real() {\n",
            "    var s = \"fakeStr() \\\" still\";\n",
            "    var s2 = \"http://fakeUrl()\";\n",
            "    var v = @\"verbatim \"\"fakeVerb()\"\" \n",
            "still fakeVerb2()\";\n",
            "    var i = $\"interp {fakeInterp()} \\\" call\";\n",
            "    var iv = $@\"interp verb \"\"fakeIv()\"\" \n",
            "next fakeIv2()\";\n",
            "    var iv2 = @$\"also \"\"fakeIv3()\"\"\";\n",
            "    var raw = \"\"\"\n",
            "        raw fakeRaw() \"quoted\" \n",
            "        \"\"\";\n",
            "    var raw2 = $$\"\"\"\n",
            "        raw fakeRaw2()\n",
            "        \"\"\";\n",
            "    var empty = \"\"; var verbEmpty = @\"\";\n",
            "    char c = '\\n'; char u = '\\u1234'; char q = '\\''; char z = 'a';\n",
            "    RealCall();\n",
            "}\n",
            "#endif\n"
        );
        let out = checked(Lang::CSharp, sample);
        let masked = text(&out.masked);
        for decoy in ["fakeLine", "fakeDoc", "fakeBlock", "tailFake"] {
            assert!(!has(&out.code, decoy), "comment decoy leaked into code: {decoy}");
            assert!(!has(&out.masked, decoy), "comment decoy survived mask: {decoy}");
        }
        for decoy in [
            "fakeStr", "fakeUrl", "fakeVerb", "fakeVerb2", "fakeInterp", "fakeIv", "fakeIv2",
            "fakeIv3", "fakeRaw", "fakeRaw2",
        ] {
            assert!(!has(&out.masked, decoy), "string decoy survived mask: {decoy}");
        }
        // String contents are still present in code (only comments were removed there).
        for present in ["fakeStr()", "fakeVerb()", "fakeInterp()", "fakeRaw()", "fakeUrl()"] {
            assert!(has(&out.code, present), "string content missing from code: {present}");
        }
        // Code and preprocessor lines survive in masked.
        for kept in [
            "using System;", "#region", "#if DEBUG", "[Fact]", "public void Real()", "RealCall();",
            "char c = '  ';", "char u = '      ';", "char q = '  ';", "char z = ' ';",
            "var empty = \"\"; var verbEmpty = @\"\";", "#endif",
        ] {
            assert!(has(&out.masked, kept), "expected code/preprocessor survived: {kept}\n{masked}");
        }
        // Raw-string delimiters stay, content (including quotes inside) is blanked.
        assert!(!masked.contains("quoted"), "quotes inside raw content must be blanked");
        assert!(masked.contains("var raw = \"\"\""), "raw opending delimiter kept");
        // Newlines in verbatim/raw multiline strings are preserved at their offsets.
        let nl_in = sample.bytes().filter(|&b| b == b'\n').count();
        let nl_out = out.masked.iter().filter(|&&b| b == b'\n').count();
        assert_eq!(nl_in, nl_out);
    }

    #[test]
    fn r02_cs_stray_tick_and_unterminated_constructs() {
        // A stray apostrophe or comment markers in strings must not confuse the scanner.
        let out = checked(Lang::CSharp, "var x = it's; var s = \"// not comment /* nor */\"; // real\nRealCall();");
        let masked = text(&out.masked);
        assert!(masked.contains("RealCall();"));
        assert!(masked.contains("var x = it's;"));
        assert!(!masked.contains("not comment"));
        let cases: &[&str] = &[
            "/* open fakeCall()\n",
            "\"open fakeCall()",
            "\"open fakeCall()\nRealCall();\n",
            "@\"open fakeCall()\nstill fakeCall()",
            "$\"open fakeCall()",
            "$@\"open fakeCall()",
            "@$\"open fakeCall()",
            "\"\"\"open fakeCall()\nstill fakeCall()",
            "$\"\"\"open fakeCall()",
            "'\\u{1F600",
            "'",
            "var s = \"unterminated\\",
        ];
        for input in cases {
            let out = checked(Lang::CSharp, input);
            assert!(!has(&out.masked, "fakeCall"), "decoy not blanked for {input:?}");
        }
        // Regular string does not cross a raw newline: code after the line break survives.
        let out = checked(Lang::CSharp, "var s = \"open fakeCall()\nRealCall();\n");
        assert!(has(&out.masked, "RealCall();"), "regular C# string must stop at line break");
    }

    #[test]
    fn r02_java_comments_strings_text_blocks_chars_and_annotations() {
        let input = "String s = \"ab\\\"c\"; // x\nchar c = '\\n'; /* y */\n";
        let out = checked(Lang::Java, input);
        assert_eq!(text(&out.code), "String s = \"ab\\\"c\";     \nchar c = '\\n';        \n");
        assert_eq!(text(&out.masked), "String s = \"     \";     \nchar c = '  ';        \n");

        let sample = concat!(
            "package a.b;\n",
            "import org.junit.Test;\n",
            "// fakeLine()\n",
            "/* fakeBlock() */\n",
            "@Test\n",
            "@ParameterizedTest\n",
            "public class FooTest {\n",
            "    @org.junit.jupiter.api.Test\n",
            "    public void testThing() {\n",
            "        String s = \"fakeStr() \\\" still\";\n",
            "        String url = \"http://fakeUrl()\";\n",
            "        String tb = \"\"\"\n",
            "            text fakeTextBlock() \\\"\\\"\\\" not closing?\n",
            "            \"\"\";\n",
            "        char c = '\\n'; char u = '\\u1234'; char q = '\\''; char e = '\\\\';\n",
            "        realCall();\n",
            "    }\n",
            "}\n"
        );
        let out = checked(Lang::Java, sample);
        let masked = text(&out.masked);
        for decoy in ["fakeLine", "fakeBlock"] {
            assert!(!has(&out.code, decoy), "comment decoy leaked into code: {decoy}");
            assert!(!has(&out.masked, decoy), "comment decoy survived mask: {decoy}");
        }
        for decoy in ["fakeStr", "fakeUrl", "fakeTextBlock"] {
            assert!(!has(&out.masked, decoy), "string decoy survived mask: {decoy}");
        }
        assert!(has(&out.code, "fakeStr()"));
        for kept in [
            "@Test", "@ParameterizedTest", "@org.junit.jupiter.api.Test", "public class FooTest",
            "String s = \"   ", "realCall();", "char c = '  ';", "char u = '      ';",
            "char q = '  ';", "char e = '  ';", "package a.b;",
        ] {
            assert!(has(&out.masked, kept), "expected kept: {kept}\n{masked}");
        }
        let cases: &[&str] = &[
            "/* open fakeCall()\n",
            "\"open fakeCall()",
            "\"open fakeCall()\nrealCall();\n",
            "\"\"\"open fakeCall()\nstill fakeCall()",
            "\"\"\"open fakeCall() x\\\" still fakeCall()",
            "'\\u{1F600",
            "'",
        ];
        for input in cases {
            let out = checked(Lang::Java, input);
            assert!(!has(&out.masked, "fakeCall"), "decoy not blanked for {input:?}");
        }
        // Regular Java string stops at the raw line break.
        let out = checked(Lang::Java, "String s = \"open fakeCall()\nrealCall();\n");
        assert!(has(&out.masked, "realCall();"));
    }

    #[test]
    fn r02_cpp_comments_strings_raw_strings_chars_and_preprocessor() {
        let input = "const char* s = \"ab\\\"c\"; // x\nint n = 1'000'000; /* y */\n";
        let out = checked(Lang::Cpp, input);
        assert_eq!(text(&out.code), "const char* s = \"ab\\\"c\";     \nint n = 1'000'000;        \n");
        assert_eq!(text(&out.masked), "const char* s = \"     \";     \nint n = 1'000'000;        \n");

        let sample = concat!(
            "#include <vector> // fakeLine()\n",
            "#include \"billing/ledger.hpp\" /* fakeBlock() */\n",
            "#define CHECK(x) do { /* fakeMacro() */ verify(x); } while (0)\n",
            "// fakeSlash()\n",
            "const char* s = \"fakeStr() \\\" still\";\n",
            "const char* url = \"http://fakeUrl()\";\n",
            "const char* r = R\"delim(raw fakeRaw() // not comment )\" still)delim\";\n",
            "const char* r2 = u8R\"(unicode fakeRaw2())\";\n",
            "const char* r3 = LR\"x(fakeRaw3())x\";\n",
            "int n = 1'000'000;\n",
            "char c = '\\n'; char h = '\\x41'; char u = '\\u1234'; char big = '\\U0001F600'; char q = '\\'';\n",
            "void realCall() { }\n"
        );
        let out = checked(Lang::Cpp, sample);
        let masked = text(&out.masked);
        for decoy in ["fakeLine", "fakeBlock", "fakeMacro", "fakeSlash"] {
            assert!(!has(&out.code, decoy), "comment decoy leaked into code: {decoy}");
            assert!(!has(&out.masked, decoy), "comment decoy survived mask: {decoy}");
        }
        for decoy in ["fakeStr", "fakeUrl", "fakeRaw", "fakeRaw2", "fakeRaw3"] {
            assert!(!has(&out.masked, decoy), "string/raw decoy survived mask: {decoy}");
        }
        assert!(has(&out.code, "raw fakeRaw() // not comment"));
        assert!(has(&out.code, "#include \"billing/ledger.hpp\""), "include path kept in code");
        for kept in [
            "#include <vector>", "#include \"", "#define CHECK(x) do {",
            "verify(x);", "int n = 1'000'000;", "R\"delim(", ")delim\"", "u8R\"(   ", "void realCall() { }",
            "char c = '  ';", "char h = '    ';", "char u = '      ';", "char q = '  ';",
        ] {
            assert!(has(&out.masked, kept), "expected kept: {kept}\n{masked}");
        }
        // Digit separators are not char literals: bytes stay identical.
        assert!(masked.contains("1'000'000"));
        let cases: &[&str] = &[
            "/* open fakeCall()\n",
            "\"open fakeCall()",
            "\"open fakeCall()\nvoid realCall() {}\n",
            "R\"delim(open fakeCall()\nstill fakeCall()",
            "R\"(open fakeCall()",
            "u8R\"tag(open fakeCall()",
            "'\\U0001F600",
            "'",
            "const char* s = \"unterminated\\",
        ];
        for input in cases {
            let out = checked(Lang::Cpp, input);
            assert!(!has(&out.masked, "fakeCall"), "decoy not blanked for {input:?}");
        }
        // Regular C++ string stops at raw line break, but backslash-newline splices.
        let out = checked(Lang::Cpp, "const char* s = \"open fakeCall()\nvoid realCall() {}\n");
        assert!(has(&out.masked, "realCall();") == false);
        assert!(has(&out.masked, "void realCall() {}"));
        let out = checked(Lang::Cpp, "const char* s = \"open \\\nfakeCall()\";\nvoid realCall() {}\n");
        assert!(!has(&out.masked, "fakeCall"));
        assert!(has(&out.masked, "void realCall() {}"));
    }

    #[test]
    fn r02_unicode_bom_and_mixed_new_languages() {
        let bom = "\u{FEFF}";
        let samples: &[(Lang, String)] = &[
            (Lang::CSharp, format!("{bom}// коммент 😀 fakeCall()\r\nnamespace Тест {{ var s = \"汉字😀\"; var r = \"\"\"\r\nстрока fakeCall()\r\n\"\"\"; }}")),
            (Lang::Java, format!("{bom}/* 注释 fakeCall() */\r\nclass Тест {{ String s = \"汉字😀\"; String t = \"\"\"\r\nтекст fakeCall()\r\n\"\"\"; }}")),
            (Lang::Cpp, format!("{bom}// комментарий fakeCall()\r\n// строка\r\nconst char* s = R\"т(汉字😀 fakeCall())\";\r\nvoid тест() {{}}")),
        ];
        for (lang, input) in samples {
            let out = checked(*lang, input);
            assert!(out.code.starts_with(bom.as_bytes()), "BOM preserved in code for {lang:?}");
            assert!(out.masked.starts_with(bom.as_bytes()), "BOM preserved in masked for {lang:?}");
            assert!(!has(&out.masked, "fakeCall"), "decoy leaked into masked for {lang:?}");
        }
        // Non-ASCII identifiers and string content survive in the right views for C#.
        let cs = "var перем = \"汉字😀\"; // Привет\n";
        let out = checked(Lang::CSharp, cs);
        assert!(has(&out.code, "汉字😀"));
        assert!(!has(&out.masked, "汉字😀"));
        assert!(!has(&out.masked, "Привет"));
        assert!(has(&out.masked, "перем"));
        // Empty input for every new language.
        for lang in [Lang::CSharp, Lang::Java, Lang::Cpp] {
            let out = mask(lang, "");
            assert!(out.code.is_empty() && out.masked.is_empty());
        }
    }
}