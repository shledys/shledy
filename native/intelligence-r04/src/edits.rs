use super::*;
use crate::context::slice;
use r03::lexer::Lang;

// A lexical preflight, not a substitute for compiling the proposed result.
fn balanced(lang: Lang, source: &str) -> bool {
    let mut stack = Vec::new();
    for byte in r03::lexer::mask(lang, source).masked {
        match byte {
            b'{' => stack.push(b'}'),
            b'[' => stack.push(b']'),
            b'(' => stack.push(b')'),
            b'}' | b']' | b')' => {
                if stack.pop() != Some(byte) {
                    return false;
                }
            }
            _ => (),
        }
    }
    stack.is_empty()
}
impl Project {
    // Returns a transaction proposal, never writes to the user's working tree.
    pub(crate) fn preview(&self, v: &V) -> Result<V> {
        if v["turn"].as_u64() != Some(self.turn) {
            return Err("stale plan");
        }
        let ops = list(v, "operations")?;
        if ops.is_empty() || ops.len() > 32 {
            return Err("invalid batch");
        }
        let mut changes: BTreeMap<String, Vec<(usize, usize, String)>> = BTreeMap::new();
        let mut symbols = Vec::new();
        for e in ops {
            let p = string(e, "path")?;
            if !self.writable.contains(p) {
                return Err("read only");
            }
            let f = &self.files[p];
            let name = string(e, "symbol")?;
            let op = string(e, "kind")?;
            let text = string(e, "text")?;
            if !matches!(
                op,
                "replace_body" | "replace_function" | "insert_member" | "prepend_body"
            ) || text.contains(['\0', '\r'])
                || text.len() > 65536
            {
                return Err("invalid edit");
            }
            if f.revision != e["revision"] || f.parsed.truncated || f.text.len() > 131072 {
                return Err("stale or incomplete");
            }
            let mut defs = f.parsed.defs.iter().filter(|d| d.name == name);
            let d = defs.next().ok_or("missing symbol")?;
            if defs.next().is_some()
                || !self
                    .visible
                    .iter()
                    .any(|(s, a, b)| s == p && *a <= d.start_line && *b >= d.end_line)
            {
                return Err("ambiguous or hidden");
            }
            let src = f.text.replace("\r\n", "\n");
            let crlf = f.text.contains("\r\n");
            if src.contains('\r')
                || crlf && src.matches('\n').count() != f.text.matches("\r\n").count()
            {
                return Err("mixed newlines");
            }
            let src = src.trim_start_matches('\u{feff}');
            let kind = if op == "prepend_body" {
                "replace_body"
            } else {
                op
            };
            let lower = r03::edit::lower(
                &json!({"source":src,"op":kind,"path":p,"name":name,"text":text}).to_string(),
            )
            .ok_or("uncertain boundary")?;
            let insert = lower["after"].as_u64().is_some() || op == "prepend_body";
            let (a, b) = if insert {
                let line = lower["after"].as_u64().unwrap_or(d.header_line as u64) as u32;
                if !f.lines.valid_span(line, line)
                    || line < d.header_line
                    || line > d.end_line
                    || !slice(f, line, line).ends_with('\n')
                {
                    return Err("invalid insertion");
                }
                let at = f.lines.full_end(line as usize - 1);
                (at, at)
            } else {
                let first = lower["start"].as_u64().ok_or("bad span")? as u32;
                let last = lower["end"].as_u64().ok_or("bad span")? as u32;
                if !f.lines.valid_span(first, last) || first < d.header_line || last > d.end_line {
                    return Err("outside symbol");
                }
                let bom = usize::from(first == 1 && f.text.starts_with('\u{feff}')) * 3;
                (
                    f.lines.start(first as usize - 1) + bom,
                    f.lines.content_end(last as usize - 1),
                )
            };
            let mut after = string(&lower, "text")?.to_string();
            if insert {
                after.push('\n')
            }
            if crlf {
                after = after.replace('\n', "\r\n")
            }
            if f.text[a..b] == after {
                return Err("no change");
            }
            let group = changes.entry(p.into()).or_default();
            if group
                .iter()
                .any(|(x, y, _)| (*x <= b && a <= *y) && (*x == *y || a == b || *x < b && a < *y))
            {
                return Err("overlap");
            }
            group.push((a, b, after));
            if !balanced(f.parsed.lang, text) {
                return Err("unbalanced fragment");
            }
            symbols.push((p, name, d.kind));
        }
        let mut patches = vec![];
        for (p, mut group) in changes {
            let f = &self.files[&p];
            let mut next = f.text.clone();
            group.sort_by_key(|r| std::cmp::Reverse(r.0));
            let mut edits = vec![];
            for (a, b, text) in group {
                edits.push(
                    json!({"startByte":a,"endByte":b,"expected":&f.text[a..b],"replacement":text}),
                );
                next.replace_range(a..b, &text);
            }
            if next.len() > 1048576 {
                return Err("file too large");
            }
            let parsed = parse_file(&p, &next);
            if parsed.truncated || parsed.lang == Lang::Other || !balanced(parsed.lang, &next) {
                return Err("unsupported");
            }
            for (_, name, kind) in symbols.iter().filter(|s| s.0 == p) {
                if parsed
                    .defs
                    .iter()
                    .filter(|d| d.name == *name && d.kind == *kind)
                    .count()
                    != 1
                {
                    return Err("symbol lost");
                }
            }
            // Guard neighbouring declarations, including accidental changes of indentation/scope.
            for d in &f.parsed.defs {
                if !parsed
                    .defs
                    .iter()
                    .any(|x| x.name == d.name && x.qual == d.qual && x.kind == d.kind)
                {
                    return Err("declaration lost");
                }
            }
            patches.push(json!({"path":p,"revision":f.revision,"edits":edits}));
        }
        Ok(json!({"patches":patches,"requiresVerification":true}))
    }
}
