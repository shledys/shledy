use crate::lexer::Lang;
use crate::model::*;
use crate::parse::*;

const KEYWORDS: &[&str] = &[
    "if", "elif", "else", "for", "while", "with", "def", "class", "return", "yield", "lambda",
    "try", "except", "finally", "raise", "assert", "del", "global", "nonlocal", "import", "from",
    "as", "pass", "break", "continue", "and", "or", "not", "in", "is", "await", "async", "match",
    "case", "None", "True", "False",
];

fn is_keyword(w: &str) -> bool {
    KEYWORDS.contains(&w)
}

struct Scope {
    indent: usize,
    name: String,
    is_class: bool,
}

pub(crate) fn parse(_path: &str, ctx: &Ctx) -> ParsedFile {
    let mut pf = ParsedFile::new(Lang::Python);
    let n = ctx.li.len();
    let mut scopes: Vec<Scope> = Vec::new();
    let mut i = 0usize;
    while i < n {
        let ms = ctx.line(i);
        if ms.trim().is_empty() {
            i += 1;
            continue;
        }
        let indent = indent_cols(ms);
        let trimmed = ms.trim();
        let trim_off = ms.len() - ms.trim_start().len();
        // Dedent: pop scopes that no longer contain this line.
        while let Some(top) = scopes.last() {
            if indent <= top.indent {
                scopes.pop();
            } else {
                break;
            }
        }
        if trimmed.starts_with('@') {
            // Decorators are handled by the call scan; the def/class line follows on its own line.
            i += 1;
            continue;
        }
        // Imports
        if (trimmed == "import" || trimmed.starts_with("import ") || trimmed.starts_with("import\t"))
            || trimmed == "from" || trimmed.starts_with("from ") || trimmed.starts_with("from\t")
        {
            let (stmts, end_idx) = parse_import_stmt(ctx, i);
            for mut stmt in stmts {
                if stmt.module != "__future__" {
                    if pf.imports.len() < MAX_IMPORTS_PER_FILE {
                        stmt.start_line = (i + 1) as u32;
                        stmt.end_line = (end_idx + 1) as u32;
                        pf.imports.push(stmt);
                    } else {
                        pf.truncated = true;
                    }
                }
            }
            i = end_idx + 1;
            continue;
        }
        // def / async def
        let def_after_async = trimmed
            .strip_prefix("async")
            .map(|r| r.trim_start())
            .unwrap_or(trimmed);
        if let Some(rest) = def_after_async.strip_prefix("def") {
            let rb = rest.as_bytes();
            if !rest.is_empty() && rb[0].is_ascii_whitespace() {
                let rest_trim = rest.trim_start();
                let name = ident_at(rest_trim, 0);
                if !name.is_empty() {
                    let after = skip_hspace(rest_trim.as_bytes(), name.len());
                    // require parameter list or colon somewhere on the header line
                    let ok = after < rest_trim.len() && rest_trim.as_bytes()[after] == b'(';
                    if ok {
                        let incident = ms.len() - trimmed.len();
                        let def_word_off = if trimmed.starts_with("async") {
                            trimmed.find("def").unwrap_or(0)
                        } else {
                            0
                        };
                        let name_col = def_word_off + (rest.len() - rest_trim.len());
                        let qual = scopes.last().filter(|s| s.is_class).map(|s| s.name.clone());
                        let kind = if qual.is_some() { DefKind::Method } else { DefKind::Function };
                        let end = indent_block_end(ctx.masked, ctx.li, i, indent, n - i - 1);
                        let mut d = Def::new(
                            name,
                            qual.clone(),
                            kind,
                            (i + 1) as u32,
                            end,
                            (i + 1) as u32,
                            (incident + name_col) as u32,
                        );
                        d.is_test = name.starts_with("test") || name.starts_with("Test");
                        d.exported = qual.is_none() && !name.starts_with('_');
                        scopes.push(Scope { indent, name: name.to_string(), is_class: false });
                        if pf.defs.len() < MAX_DEFS_PER_FILE {
                            pf.defs.push(d);
                        } else {
                            pf.truncated = true;
                        }
                        i += 1;
                        continue;
                    }
                }
            }
        }
        // class
        if let Some(rest) = trimmed.strip_prefix("class") {
            let rb = rest.as_bytes();
            if !rest.is_empty() && rb[0].is_ascii_whitespace() {
                let rest_trim = rest.trim_start();
                let name = ident_at(rest_trim, 0);
                if !name.is_empty() {
                    let name_off = trimmed.find("class").unwrap_or(0) + (rest.len() - rest_trim.len());
                    let qual = scopes.last().filter(|s| s.is_class).map(|s| s.name.clone());
                    let end = indent_block_end(ctx.masked, ctx.li, i, indent, n - i - 1);
                    let mut d = Def::new(
                        name,
                        qual,
                        DefKind::Class,
                        (i + 1) as u32,
                        end,
                        (i + 1) as u32,
                        (trim_off + name_off) as u32,
                    );
                    d.exported = scopes.iter().all(|s| !s.is_class) && !name.starts_with('_');
                    // bases
                    let r_off = trimmed.len() - rest_trim.len();
                    let p = skip_hspace(rest_trim.as_bytes(), name.len());
                    if p < rest_trim.len() && rest_trim.as_bytes()[p] == b'(' {
                        if let Some(close) = ctx.close(ctx.abs(i, trim_off + r_off + p)) {
                            let inner_start = ctx.abs(i, trim_off + r_off + p + 1);
                            let inner_end = close;
                            if inner_start <= inner_end && inner_end <= ctx.masked.len() {
                                for part in ctx.masked[inner_start..inner_end].split(',') {
                                    let b = part.trim();
                                    let bw = ident_at(b, 0);
                                    if !bw.is_empty() && !is_keyword(bw) && bw != "object" && bw != "metaclass" {
                                        if !pf.bases.contains(&bw.to_string()) {
                                            pf.bases.push(bw.to_string());
                                        }
                                    }
                                }
                            }
                        }
                    }
                    scopes.push(Scope { indent, name: name.to_string(), is_class: true });
                    if pf.defs.len() < MAX_DEFS_PER_FILE {
                        pf.defs.push(d);
                    } else {
                        pf.truncated = true;
                    }
                    i += 1;
                    continue;
                }
            }
        }
        // top-level constant/variable: NAME [: Type] = value
        if indent == 0 && scopes.is_empty() && is_ident_start(trimmed.as_bytes()[0]) {
            let name = ident_at(trimmed, 0);
            if !name.is_empty() && !is_keyword(name) && name != "_" {
                let nb = trimmed.as_bytes();
                let mut p = skip_hspace(nb, name.len());
                if p < nb.len() && nb[p] != b'.' && nb[p] != b'(' && nb[p] != b',' && nb[p] != b'[' {
                    // find top-level assignment '=' (skipping type annotation)
                    let mut depth = 0i32;
                    let mut eq: Option<usize> = None;
                    while p < nb.len() {
                        match nb[p] {
                            b'(' | b'[' | b'{' => depth += 1,
                            b')' | b']' | b'}' => depth -= 1,
                            b'=' if depth == 0 => {
                                let prev = if p > 0 { nb[p - 1] } else { 0 };
                                let next = if p + 1 < nb.len() { nb[p + 1] } else { 0 };
                                if next != b'=' && !matches!(prev, b'!' | b'<' | b'>' | b'=' | b':') {
                                    eq = Some(p);
                                    break;
                                }
                            }
                            b'#' => break,
                            _ => {}
                        }
                        p += 1;
                    }
                    if let Some(eq_pos) = eq {
                        let rhs = trimmed[eq_pos + 1..].trim_start();
                        let is_lambda = rhs == "lambda" || rhs.starts_with("lambda ") || rhs.starts_with("lambda:");
                        let upper = name.chars().any(|c| c.is_alphabetic())
                            && name.chars().all(|c| c.is_uppercase() || c.is_ascii_digit() || c == '_');
                        let kind = if is_lambda {
                            DefKind::Function
                        } else if upper {
                            DefKind::Constant
                        } else {
                            DefKind::Variable
                        };
                        let abs_start = ctx.li.start(i);
                        let end = statement_end_line(ctx, abs_start, 80);
                        let mut d = Def::new(
                            name,
                            None,
                            kind,
                            (i + 1) as u32,
                            end,
                            (i + 1) as u32,
                            (trim_off) as u32,
                        );
                        d.exported = !name.starts_with('_');
                        if pf.defs.len() < MAX_DEFS_PER_FILE {
                            pf.defs.push(d);
                        } else {
                            pf.truncated = true;
                        }
                        if is_lambda {
                            scopes.push(Scope { indent: 0, name: name.to_string(), is_class: false });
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

fn find_word(s: &str, word: &str) -> Option<usize> {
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

fn parse_import_stmt(ctx: &Ctx, start: usize) -> (Vec<ImportStmt>, usize) {
    let n = ctx.li.len();
    let first = ctx.line(start).trim();
    if first.starts_with("import") {
        // Collect logical line (trailing backslash continuation).
        let mut text = String::new();
        let mut j = start;
        loop {
            let t = ctx.line(j).trim_end();
            if let Some(stripped) = t.strip_suffix('\\') {
                text.push_str(stripped.trim_end());
                text.push(' ');
                if j + 1 < n && j - start < 40 {
                    j += 1;
                    continue;
                }
            } else {
                text.push_str(t);
            }
            break;
        }
        let rest = text.trim_start().strip_prefix("import").unwrap_or("").trim();
        let mut items: Vec<ImportStmt> = Vec::new();
        for part in rest.split(',') {
            let p = part.trim();
            if p.is_empty() {
                continue;
            }
            let mut toks = p.split_whitespace();
            let full = toks.next().unwrap_or("");
            let alias = match (toks.next(), toks.next()) {
                (Some("as"), Some(a)) => a,
                _ => "",
            };
            if full.is_empty() || !full.split('.').all(|s| !s.is_empty() && ident_at(s, 0) == s) {
                continue;
            }
            let local = if alias.is_empty() { full.split('.').next().unwrap_or("") } else { alias };
            // One ImportStmt per dotted module so each binding resolves against its own module.
            items.push(ImportStmt {
                module: full.to_string(),
                start_line: (start + 1) as u32,
                end_line: (j + 1) as u32,
                bindings: vec![ImportBinding {
                    local: local.to_string(),
                    original: full.to_string(),
                    kind: ImportKind::Namespace,
                }],
            });
        }
        return (items, j);
    }
    let mut stmt = ImportStmt {
        module: String::new(),
        start_line: (start + 1) as u32,
        end_line: (start + 1) as u32,
        bindings: Vec::new(),
    };
    // from X import Y
    let mut joined = String::new();
    let mut j = start;
    loop {
        let t = ctx.line(j).trim();
        let t2 = t.strip_suffix('\\').map(|s| s.trim_end()).unwrap_or(t);
        if !joined.is_empty() {
            joined.push(' ');
        }
        joined.push_str(t2);
        if let Some(kw) = find_word(&joined, "import") {
            let tail = joined[kw + 6..].trim();
            let depth: i32 = joined.chars().map(|c| if c == '(' { 1 } else if c == ')' { -1 } else { 0 }).sum();
            if !tail.is_empty() && depth <= 0 && !t.ends_with('\\') {
                break;
            }
        }
        if j + 1 < n && j - start < 60 {
            j += 1;
            continue;
        }
        break;
    }
    let rest = joined.trim_start().strip_prefix("from").unwrap_or("").trim();
    let imp_idx = match find_word(rest, "import") {
        Some(x) => x,
        None => {
            stmt.end_line = (j + 1) as u32;
            return (vec![stmt], j);
        }
    };
    let module = rest[..imp_idx].trim().replace(' ', "");
    let names_part = rest[imp_idx + 6..].trim();
    let names_clean = names_part
        .trim_start_matches('(')
        .trim_end_matches(')')
        .trim();
    stmt.module = module;
    for part in names_clean.split(',') {
        let p = part.trim().trim_end_matches(')').trim();
        if p.is_empty() {
            continue;
        }
        let mut toks = p.split_whitespace();
        let orig = toks.next().unwrap_or("");
        if orig.is_empty() {
            continue;
        }
        if orig == "*" {
            stmt.bindings.push(ImportBinding {
                local: "*".to_string(),
                original: "*".to_string(),
                kind: ImportKind::Glob,
            });
            continue;
        }
        if ident_at(orig, 0) != orig {
            continue;
        }
        let alias = match (toks.next(), toks.next()) {
            (Some("as"), Some(a)) if ident_at(a, 0) == a => a,
            _ => orig,
        };
        stmt.bindings.push(ImportBinding {
            local: alias.to_string(),
            original: orig.to_string(),
            kind: ImportKind::Named,
        });
    }
    stmt.end_line = (j + 1) as u32;
    (vec![stmt], j)
}

fn receiver_chain(masked: &str, ident_start: usize) -> Option<String> {
    let b = masked.as_bytes();
    // Must be preceded (ignoring hspace) by '.'.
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
        if k == 0 || b[k - 1] != b'.' {
            break;
        }
        // previous segment ends before '.'
        let mut e = k - 1;
        while e > 0 && (b[e - 1] == b' ' || b[e - 1] == b'\t') {
            e -= 1;
        }
        if e == 0 || !is_ident_cont(b[e - 1]) {
            return None; // complex receiver such as foo().bar or x[0].bar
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
    let mut i = 0usize;
    while i < n {
        if is_ident_start(b[i]) && (i == 0 || !is_ident_cont(b[i - 1])) {
            let j = ident_end(b, i);
            let name = &ctx.masked[i..j];
            if !is_keyword(name) {
                // skip decorators @name(
                let mut pb = i;
                while pb > 0 && (b[pb - 1] == b' ' || b[pb - 1] == b'\t') {
                    pb -= 1;
                }
                let after_at = pb > 0 && b[pb - 1] == b'@';
                let mut k = j;
                while k < n && (b[k] == b' ' || b[k] == b'\t') {
                    k += 1;
                }
                if !after_at && k < n && b[k] == b'(' {
                    let pw = prev_word(&ctx.masked[..i + name.len()], i);
                    if pw != "def" && pw != "class" && pw != "import" && name != "__import__" {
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