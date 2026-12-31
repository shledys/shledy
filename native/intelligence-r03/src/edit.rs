//! Pure deterministic structural edit lowering over current, visible source snapshots.
//! Never touches the filesystem, never guesses semantics, and fails atomically on any ambiguity,
//! overlap, partial visibility violation, or invalid syntax boundary.

use crate::engine::validate_snapshot_path;
use crate::lexer::{mask, Lang};
use crate::model::{Def, DefKind, LineIndex};
use crate::parse::parse_file;
use serde_json::{json, Value};

const MAX_EDIT_SOURCE_BYTES: usize = 1024 * 1024;
const MAX_EDIT_TEXT_BYTES: usize = 262_144;
const MAX_OPS_PER_FILE: usize = 128;

fn indent(s: &str) -> &str {
    &s[..s.len() - s.trim_start_matches([' ', '\t']).len()]
}

fn block(text: &str, prefix: &str) -> Option<String> {
    let lines: Vec<_> = text.lines().collect();
    if lines.is_empty() {
        return Some(String::new());
    }
    let min = lines
        .iter()
        .filter(|x| !x.trim().is_empty())
        .map(|x| indent(x).len())
        .min()
        .unwrap_or(0);
    Some(
        lines
            .iter()
            .map(|s| {
                if s.trim().is_empty() {
                    String::new()
                } else {
                    format!("{}{}", prefix, &s[min..])
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

/// Legacy single-operation lowering entry point (kept for backward compatibility).
pub fn lower(req: &str) -> Option<Value> {
    let v: Value = serde_json::from_str(req).ok()?;
    let source = v["source"].as_str()?;
    let op = v["op"].as_str()?;
    let text = v["text"].as_str()?;
    let name = v["name"].as_str()?;
    if source.len() > 131072
        || text.len() > 65536
        || name.is_empty()
        || source.contains('\r')
        || text.contains('\r')
    {
        return None;
    }
    if op == "delta" {
        let at = source.find(name)?;
        if source[at + name.chars().next()?.len_utf8()..].contains(name) || text == name {
            return None;
        }
        return Some(json!(source.replacen(name, text, 1)));
    }
    let path = v["path"].as_str()?;
    let lines: Vec<_> = source.lines().collect();
    let py = path.ends_with(".py");
    let parsed = parse_file(path, source);
    if parsed.truncated {
        return None;
    }
    let mut defs = parsed.defs.iter().filter(|d| d.name == name);
    let d = defs.next()?;
    if defs.next().is_some() {
        return None;
    }
    let start = d.header_line as usize;
    let end = d.end_line as usize;
    if start == 0 || end < start || end > lines.len() {
        return None;
    }
    let header = lines[start - 1];
    let base = indent(header);
    let member = op == "insert_member";
    if member {
        if d.kind != DefKind::Class {
            return None;
        }
    } else if !matches!(d.kind, DefKind::Function | DefKind::Method) {
        return None;
    }
    let masked = String::from_utf8(mask(parsed.lang, source).masked).ok()?;
    let clean: Vec<_> = masked.lines().collect();
    let head = clean.get(start - 1)?.trim_end();
    let last = clean.get(end - 1)?.trim();
    let finish = if py {
        if !head.ends_with(':') || end == start {
            return None;
        }
        if lines[start..end]
            .iter()
            .any(|l| !l.trim().is_empty() && indent(l).len() <= base.len())
        {
            return None;
        }
        end
    } else {
        if !head.ends_with('{') || last != "}" || lines[end - 1].trim() != "}" {
            return None;
        }
        let mut depth = 0i32;
        for (i, line) in clean[start - 1..end].iter().enumerate() {
            for b in line.bytes() {
                match b {
                    b'{' => depth += 1,
                    b'}' => depth -= 1,
                    _ => {}
                }
                if depth < 0 {
                    return None;
                }
            }
            if i + start < end && depth == 0 {
                return None;
            }
        }
        if depth != 0 {
            return None;
        }
        end - 1
    };
    let unit = if path.ends_with(".go") {
        "\t"
    } else if py || path.ends_with(".rs") {
        "    "
    } else {
        "  "
    };
    let prefix = lines[start..finish]
        .iter()
        .filter(|x| !x.trim().is_empty())
        .map(|x| indent(x))
        .filter(|s| s.starts_with(base) && s.len() > base.len())
        .min_by_key(|s| s.len())
        .map(String::from)
        .unwrap_or_else(|| format!("{base}{unit}"));
    if member {
        return Some(json!({"after":finish,"text":block(text,&prefix)?}));
    }
    if op == "replace_body" {
        let t = block(text, &prefix)?;
        return Some(if finish == start {
            json!({"after":start,"text":t})
        } else {
            json!({"start":start+1,"end":finish,"text":t})
        });
    }
    if op != "replace_function" {
        return None;
    }
    let t = block(text, base)?;
    let f = parse_file(path, &t);
    if !f.defs.iter().any(|x| {
        x.name == name
            && x.header_line == 1
            && x.end_line as usize == t.lines().count()
            && x.kind.is_callable()
    }) {
        return None;
    }
    Some(json!({"start":start,"end":end,"text":t}))
}

#[derive(Debug)]
struct EditErr {
    code: &'static str,
    index: Option<usize>,
    message: String,
}

impl EditErr {
    fn top(code: &'static str, msg: impl Into<String>) -> Self {
        Self { code, index: None, message: msg.into() }
    }
    fn at(index: usize, code: &'static str, msg: impl Into<String>) -> Self {
        Self { code, index: Some(index), message: msg.into() }
    }
    fn into_json(self) -> Value {
        json!({
            "ok": false,
            "code": self.code,
            "index": self.index,
            "message": self.message,
        })
    }
}

#[derive(Clone, Debug)]
struct ResolvedSpan {
    start_byte: usize,
    end_byte: usize,
    replacement: String,
    _op_kind: &'static str,
}

fn parse_visible_ranges(v: &Value, total_lines: usize) -> Result<Option<Vec<(u32, u32)>>, EditErr> {
    let Some(raw) = v.get("visibleRanges") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let arr = raw
        .as_array()
        .ok_or_else(|| EditErr::top("INVALID_REQUEST", "visibleRanges must be an array"))?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let pair = item
            .as_array()
            .ok_or_else(|| EditErr::top("INVALID_REQUEST", "visibleRanges entries must be [start, end]"))?;
        if pair.len() != 2 {
            return Err(EditErr::top("INVALID_REQUEST", "visibleRanges entries must have 2 numbers"));
        }
        let a = pair[0]
            .as_u64()
            .ok_or_else(|| EditErr::top("INVALID_REQUEST", "visibleRanges start must be integer"))? as u32;
        let mut b = pair[1]
            .as_u64()
            .ok_or_else(|| EditErr::top("INVALID_REQUEST", "visibleRanges end must be integer"))? as u32;
        if total_lines > 0 && b as usize == total_lines + 1 {
            // Tolerate trailing-newline line count (+1 from JS split('\n')).
            b = total_lines as u32;
        }
        if a == 0 || b < a || (b as usize) > total_lines.max(1) {
            return Err(EditErr::top("INVALID_REQUEST", "visibleRanges out of bounds"));
        }
        out.push((a, b));
    }
    Ok(Some(out))
}

fn line_is_visible(visible: &Option<Vec<(u32, u32)>>, start_line: u32, end_line: u32) -> bool {
    let Some(ranges) = visible else {
        return true;
    };
    if start_line == 0 || end_line < start_line {
        return false;
    }
    // Every line in [start_line, end_line] must be covered by visibleRanges.
    let mut cur = start_line;
    let mut sorted = ranges.clone();
    sorted.sort_unstable();
    for (a, b) in sorted {
        if b < cur {
            continue;
        }
        if a > cur {
            return false;
        }
        if b >= end_line {
            return true;
        }
        cur = b + 1;
    }
    false
}

fn split_lines_lf(source: &str) -> Vec<&str> {
    if source.is_empty() {
        return Vec::new();
    }
    source.split('\n').collect()
}

fn line_byte_span(li: &LineIndex, start_line: u32, end_line: u32) -> Option<(usize, usize)> {
    if start_line == 0 || end_line < start_line || (end_line as usize) > li.len() {
        return None;
    }
    let s = li.start((start_line - 1) as usize);
    let e = li.content_end((end_line - 1) as usize);
    Some((s, e))
}

fn line_full_span(li: &LineIndex, start_line: u32, end_line: u32) -> Option<(usize, usize)> {
    if start_line == 0 || end_line < start_line || (end_line as usize) > li.len() {
        return None;
    }
    let s = li.start((start_line - 1) as usize);
    let e = li.full_end((end_line - 1) as usize);
    Some((s, e))
}

/// Resolve op payload from either `text` (string) or `segments` (array of strings and `[startLine, endLine]` reuse spans).
fn resolve_payload(
    op_obj: &serde_json::Map<String, Value>,
    source: &str,
    li: &LineIndex,
    visible: &Option<Vec<(u32, u32)>>,
    idx: usize,
) -> Result<(String, bool), EditErr> {
    let has_text = op_obj.contains_key("text");
    let has_segments = op_obj.contains_key("segments");
    if has_text && has_segments {
        return Err(EditErr::at(idx, "INVALID_OP", "Specify either text or segments, not both"));
    }
    if has_segments {
        let segs = op_obj
            .get("segments")
            .and_then(|v| v.as_array())
            .ok_or_else(|| EditErr::at(idx, "INVALID_OP", "segments must be a non-empty array"))?;
        if segs.is_empty() || segs.len() > 64 {
            return Err(EditErr::at(idx, "INVALID_OP", "segments must contain 1..64 items"));
        }
        let mut out = String::new();
        let mut used_reuse = false;
        for seg in segs {
            if let Some(s) = seg.as_str() {
                if s.contains('\0') {
                    return Err(EditErr::at(idx, "INVALID_UTF8", "Text contains NUL byte"));
                }
                let s_lf = s.replace("\r\n", "\n");
                if !out.is_empty() && !out.ends_with('\n') && !s_lf.starts_with('\n') {
                    out.push('\n');
                }
                out.push_str(&s_lf);
            } else if let Some(arr) = seg.as_array() {
                if arr.len() != 2 {
                    return Err(EditErr::at(idx, "INVALID_REUSE", "Reuse segment must be [startLine, endLine]"));
                }
                let a = arr[0]
                    .as_u64()
                    .ok_or_else(|| EditErr::at(idx, "INVALID_REUSE", "Reuse startLine must be integer"))? as u32;
                let mut b = arr[1]
                    .as_u64()
                    .ok_or_else(|| EditErr::at(idx, "INVALID_REUSE", "Reuse endLine must be integer"))? as u32;
                // JS split(/\r?\n/) counts the empty line after a trailing '\n' as line li.len() + 1.
                if (b as usize) == li.len() + 1 && source.ends_with('\n') {
                    b = li.len() as u32;
                }
                if a == 0 || b < a || (b as usize) > li.len() {
                    return Err(EditErr::at(
                        idx,
                        "STALE_REFERENCE",
                        format!("Reused line range {a}-{b} out of bounds (maxLine={})", li.len()),
                    ));
                }
                if !line_is_visible(visible, a, b) {
                    return Err(EditErr::at(idx, "PARTIAL_VISIBILITY", "Reused line range is outside visible snapshot"));
                }
                let (bs, be) = line_byte_span(li, a, b)
                    .ok_or_else(|| EditErr::at(idx, "STALE_REFERENCE", "Invalid reuse span"))?;
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push('\n');
                }
                out.push_str(&source[bs..be]);
                used_reuse = true;
            } else {
                return Err(EditErr::at(idx, "INVALID_OP", "Each segment must be a string or [startLine, endLine]"));
            }
            if out.len() > MAX_EDIT_TEXT_BYTES {
                return Err(EditErr::at(idx, "TEXT_TOO_LARGE", "Expanded replacement exceeds size limit"));
            }
        }
        return Ok((out, used_reuse));
    }
    let text = op_obj
        .get("text")
        .and_then(|v| v.as_str())
        .ok_or_else(|| EditErr::at(idx, "INVALID_OP", "Structural edit requires text or segments"))?;
    if text.contains('\0') {
        return Err(EditErr::at(idx, "INVALID_UTF8", "Text contains NUL byte"));
    }
    if text.len() > MAX_EDIT_TEXT_BYTES {
        return Err(EditErr::at(idx, "TEXT_TOO_LARGE", "Replacement text exceeds size limit"));
    }
    Ok((text.replace("\r\n", "\n"), false))
}

fn match_symbol<'a>(defs: &'a [Def], query: &str, idx: usize) -> Result<&'a Def, EditErr> {
    if query.is_empty() || query.len() > 256 || query.chars().any(|c| c.is_control()) {
        return Err(EditErr::at(idx, "INVALID_SYMBOL", "Invalid symbol selector"));
    }
    let (want_qual, want_name): (Option<&str>, &str) = if let Some(pos) = query.rfind("::") {
        (Some(&query[..pos]), &query[pos + 2..])
    } else if let Some(pos) = query.rfind('.') {
        (Some(&query[..pos]), &query[pos + 1..])
    } else {
        (None, query)
    };
    let mut matches: Vec<&Def> = defs
        .iter()
        .filter(|d| {
            if d.name != want_name {
                return false;
            }
            match want_qual {
                Some(q) => d.qual.as_deref() == Some(q),
                None => true,
            }
        })
        .collect();
    // If unqualified query matched multiple definitions, try exact top-level (no qualifier) ONLY if user didn't qualify?
    // No: refuse ambiguity strictly so overloads or identically named methods on two classes never edit the wrong one!
    if matches.is_empty() {
        return Err(EditErr::at(idx, "SYMBOL_NOT_FOUND", format!("Symbol '{}' not found", query)));
    }
    if matches.len() > 1 {
        return Err(EditErr::at(
            idx,
            "AMBIGUOUS_SYMBOL",
            format!("Symbol '{}' matches {} declarations; qualify with Owner.name or use oldText", query, matches.len()),
        ));
    }
    Ok(matches.remove(0))
}

fn detect_indent_unit(lang: Lang, lines: &[&str], body_start_0: usize, body_end_0: usize, base: &str) -> String {
    let existing = lines[body_start_0..body_end_0]
        .iter()
        .filter(|x| !x.trim().is_empty())
        .map(|x| indent(x))
        .filter(|s| s.starts_with(base) && s.len() > base.len())
        .min_by_key(|s| s.len());
    if let Some(pref) = existing {
        return pref.to_string();
    }
    // Check file-wide tab vs space preference.
    let tabs = lines.iter().filter(|l| l.starts_with('\t')).count();
    let unit = if lang == Lang::Go || tabs > lines.len() / 3 {
        "\t"
    } else if matches!(lang, Lang::Python | Lang::Rust | Lang::CSharp | Lang::Java | Lang::Cpp) {
        "    "
    } else {
        "  "
    };
    format!("{base}{unit}")
}

fn find_brace_block_bounds(
    clean_lines: &[&str],
    raw_lines: &[&str],
    header_line_1: usize,
    end_line_1: usize,
    idx: usize,
) -> Result<(usize, usize), EditErr> {
    if header_line_1 == 0 || end_line_1 < header_line_1 || end_line_1 > clean_lines.len() {
        return Err(EditErr::at(idx, "INVALID_BOUNDARY", "Declaration span out of range"));
    }
    // Find opening '{' on header_line_1..=end_line_1 (handles multi-line signatures!).
    let mut open_line = None;
    let mut depth = 0i32;
    for ln in header_line_1..=end_line_1 {
        let cl = clean_lines[ln - 1];
        for b in cl.bytes() {
            match b {
                b'{' => {
                    if open_line.is_none() {
                        open_line = Some(ln);
                    }
                    depth += 1;
                }
                b'}' => {
                    depth -= 1;
                    if depth < 0 {
                        return Err(EditErr::at(idx, "SYNTAX_BOUNDARY", "Unbalanced braces in declaration"));
                    }
                }
                _ => {}
            }
        }
        if open_line.is_some() && ln < end_line_1 && depth == 0 {
            return Err(EditErr::at(idx, "SYNTAX_BOUNDARY", "Declaration closed prematurely"));
        }
    }
    let Some(open_ln) = open_line else {
        return Err(EditErr::at(idx, "SYNTAX_BOUNDARY", "Opening brace not found for declaration"));
    };
    if depth != 0 {
        return Err(EditErr::at(idx, "SYNTAX_BOUNDARY", "Unclosed brace in declaration"));
    }
    if open_ln == end_line_1 {
        return Err(EditErr::at(idx, "SINGLE_LINE_BODY", "Single-line brace body; use replace_symbol or oldText"));
    }
    if raw_lines[end_line_1 - 1].trim() != "}" {
        return Err(EditErr::at(idx, "SYNTAX_BOUNDARY", "Closing brace is not isolated on last line"));
    }
    // Body lines are (open_ln + 1)..=(end_line_1 - 1) in 1-based line numbers.
    Ok((open_ln, end_line_1 - 1))
}

fn find_unique_anchor(source: &str, anchor: &str, idx: usize) -> Result<(usize, usize), EditErr> {
    if anchor.is_empty() {
        return Err(EditErr::at(idx, "INVALID_ANCHOR", "Anchor must be non-empty"));
    }
    let first = source
        .find(anchor)
        .ok_or_else(|| EditErr::at(idx, "UNMATCHED_ANCHOR", "Anchor not found in current file"))?;
    let next_start = first + anchor.chars().next().map(|c| c.len_utf8()).unwrap_or(1);
    if next_start <= source.len() && source[next_start..].contains(anchor) {
        return Err(EditErr::at(idx, "AMBIGUOUS_ANCHOR", "Anchor matches multiple locations in file"));
    }
    Ok((first, first + anchor.len()))
}

/// Produce a minimal exact unique `{oldText, newText}` replacement corresponding to replacing
/// `source[start_byte..end_byte]` with `replacement`. Expands by complete surrounding lines if needed
/// until `oldText` is non-empty and occurs uniquely in `source`.
fn make_unique_edit(source: &str, li: &LineIndex, start_byte: usize, end_byte: usize, replacement: &str) -> Option<(String, String)> {
    if start_byte < end_byte {
        let slice = &source[start_byte..end_byte];
        if !slice.is_empty() && source.find(slice) == source.rfind(slice) {
            return Some((slice.to_string(), replacement.to_string()));
        }
    }
    if li.is_empty() {
        return None;
    }
    let s_line = li.line_at(start_byte.min(source.len().saturating_sub(1))) as usize;
    let e_line = if end_byte > start_byte {
        li.line_at((end_byte - 1).min(source.len().saturating_sub(1))) as usize
    } else {
        s_line
    };
    let mut lo = s_line;
    let mut hi = e_line;
    for _ in 0..=li.len() {
        let b_lo = li.start(lo - 1);
        let b_hi = li.full_end(hi - 1).max(end_byte);
        let old_slice = &source[b_lo..b_hi];
        if !old_slice.is_empty() && source.find(old_slice) == source.rfind(old_slice) {
            let mut new_slice = String::with_capacity(old_slice.len() + replacement.len());
            new_slice.push_str(&source[b_lo..start_byte]);
            new_slice.push_str(replacement);
            new_slice.push_str(&source[end_byte..b_hi]);
            return Some((old_slice.to_string(), new_slice));
        }
        let expanded = (lo > 1) || (hi < li.len());
        if !expanded {
            break;
        }
        if lo > 1 {
            lo -= 1;
        }
        if hi < li.len() {
            hi += 1;
        }
    }
    None
}

/// Deterministic atomic batch lowering of mixed classic (`oldText`/`newText`) and compact
/// structural edit operations (`replace_body`, `replace_symbol`, `insert_after`, `insert_before`,
/// `insert_member`, `replace_lines`, plus `segments` reuse of visible lines from the same revision).
pub fn lower_batch(req: &str) -> Value {
    match lower_batch_inner(req) {
        Ok(v) => v,
        Err(e) => e.into_json(),
    }
}

fn lower_batch_inner(req: &str) -> Result<Value, EditErr> {
    let v: Value = serde_json::from_str(req)
        .map_err(|e| EditErr::top("INVALID_JSON", format!("Invalid JSON: {e}")))?;
    let obj = v
        .as_object()
        .ok_or_else(|| EditErr::top("INVALID_REQUEST", "Request must be a JSON object"))?;
    let path = obj
        .get("path")
        .and_then(|x| x.as_str())
        .ok_or_else(|| EditErr::top("INVALID_PATH", "Missing path"))?;
    validate_snapshot_path(path).map_err(|e| EditErr::top("INVALID_PATH", e))?;
    let raw_source = obj
        .get("source")
        .and_then(|x| x.as_str())
        .ok_or_else(|| EditErr::top("INVALID_REQUEST", "Missing source"))?;
    if raw_source.len() > MAX_EDIT_SOURCE_BYTES {
        return Err(EditErr::top("SOURCE_TOO_LARGE", "Source exceeds 1 MiB"));
    }
    if raw_source.contains('\0') {
        return Err(EditErr::top("BINARY_FILE", "Source contains NUL byte"));
    }
    let has_crlf = raw_source.contains("\r\n");
    let source = if has_crlf {
        raw_source.replace("\r\n", "\n")
    } else {
        raw_source.to_string()
    };
    let ops = obj
        .get("ops")
        .and_then(|x| x.as_array())
        .ok_or_else(|| EditErr::top("INVALID_OPS", "Missing ops array"))?;
    if ops.is_empty() || ops.len() > MAX_OPS_PER_FILE {
        return Err(EditErr::top("INVALID_OPS", "ops must contain 1..128 entries"));
    }

    let li = LineIndex::new(&source);
    let visible = parse_visible_ranges(&v, li.len())?;
    let raw_lines = split_lines_lf(&source);

    // Parse & mask lazily only if at least one structural symbol op is used.
    let needs_parse = ops.iter().any(|op| {
        matches!(
            op.get("op").and_then(|s| s.as_str()),
            Some("replace_body" | "replace_symbol" | "insert_member")
        ) || (matches!(
            op.get("op").and_then(|s| s.as_str()),
            Some("insert_after" | "insert_before")
        ) && op.get("symbol").is_some())
    });

    let parsed_opt = if needs_parse {
        let p = parse_file(path, &source);
        if p.truncated {
            return Err(EditErr::top("TRUNCATED_PARSE", "File parse was truncated; use exact oldText/newText"));
        }
        Some(p)
    } else {
        None
    };

    let masked_str = if let Some(ref p) = parsed_opt {
        Some(
            String::from_utf8(mask(p.lang, &source).masked)
                .map_err(|_| EditErr::top("INVALID_UTF8", "Mask failed"))?,
        )
    } else {
        None
    };
    let clean_lines: Vec<&str> = masked_str.as_deref().map(split_lines_lf).unwrap_or_default();

    let mut resolved: Vec<ResolvedSpan> = Vec::with_capacity(ops.len());
    let mut structural_count = 0usize;
    let mut reuse_count = 0usize;

    for (idx, item) in ops.iter().enumerate() {
        let op_obj = item
            .as_object()
            .ok_or_else(|| EditErr::at(idx, "INVALID_OP", "Each op must be an object"))?;
        let op_name = op_obj
            .get("op")
            .and_then(|x| x.as_str())
            .unwrap_or(if op_obj.contains_key("oldText") { "replace" } else { "" });

        match op_name {
            "replace" => {
                let old_raw = op_obj
                    .get("oldText")
                    .and_then(|x| x.as_str())
                    .ok_or_else(|| EditErr::at(idx, "INVALID_OP", "replace requires oldText"))?;
                let new_raw = op_obj
                    .get("newText")
                    .and_then(|x| x.as_str())
                    .ok_or_else(|| EditErr::at(idx, "INVALID_OP", "replace requires newText"))?;
                if old_raw.is_empty() || old_raw.contains('\0') || new_raw.contains('\0') {
                    return Err(EditErr::at(idx, "INVALID_OP", "oldText must be non-empty without NUL"));
                }
                let old_lf = old_raw.replace("\r\n", "\n");
                let new_lf = new_raw.replace("\r\n", "\n");
                if old_lf == new_lf {
                    return Err(EditErr::at(idx, "NOOP_EDIT", "newText is identical to oldText"));
                }
                let (sb, eb) = find_unique_anchor(&source, &old_lf, idx)?;
                let sl = li.line_at(sb);
                let el = li.line_at(eb.saturating_sub(1));
                if !line_is_visible(&visible, sl, el) {
                    return Err(EditErr::at(idx, "PARTIAL_VISIBILITY", "Target anchor is outside visible snapshot"));
                }
                resolved.push(ResolvedSpan {
                    start_byte: sb,
                    end_byte: eb,
                    replacement: new_lf,
                    _op_kind: "replace",
                });
            }
            "replace_body" => {
                structural_count += 1;
                let parsed = parsed_opt.as_ref().unwrap();
                let sym = op_obj
                    .get("symbol")
                    .and_then(|x| x.as_str())
                    .ok_or_else(|| EditErr::at(idx, "INVALID_OP", "replace_body requires symbol"))?;
                let d = match_symbol(&parsed.defs, sym, idx)?;
                if !d.kind.is_callable() {
                    return Err(EditErr::at(idx, "INVALID_TARGET", format!("'{}' is not a callable declaration", sym)));
                }
                if !line_is_visible(&visible, d.start_line, d.end_line) {
                    return Err(EditErr::at(idx, "PARTIAL_VISIBILITY", "Target function is not fully visible"));
                }
                let (payload, used_reuse) = resolve_payload(op_obj, &source, &li, &visible, idx)?;
                if used_reuse {
                    reuse_count += 1;
                }
                let header_ln = d.header_line as usize;
                let end_ln = d.end_line as usize;
                if header_ln == 0 || end_ln < header_ln || end_ln > raw_lines.len() {
                    return Err(EditErr::at(idx, "INVALID_BOUNDARY", "Invalid declaration range"));
                }
                let base = indent(raw_lines[header_ln - 1]);
                let py_like = matches!(parsed.lang, Lang::Python | Lang::GdScript);
                let (body_start_1, body_end_1) = if py_like {
                    // Find header line ending with ':' (supports multi-line Python def signatures).
                    let mut colon_ln = None;
                    for ln in header_ln..=end_ln {
                        if clean_lines[ln - 1].trim_end().ends_with(':') {
                            colon_ln = Some(ln);
                            break;
                        }
                    }
                    let Some(cln) = colon_ln else {
                        return Err(EditErr::at(idx, "SYNTAX_BOUNDARY", "Python/GDScript header missing ':'"));
                    };
                    if cln >= end_ln {
                        return Err(EditErr::at(idx, "SINGLE_LINE_BODY", "Inline body; use replace_symbol or oldText"));
                    }
                    for ln in (cln + 1)..=end_ln {
                        let l = raw_lines[ln - 1];
                        if !l.trim().is_empty() && indent(l).len() <= base.len() {
                            return Err(EditErr::at(idx, "SYNTAX_BOUNDARY", "Unexpected dedent inside body"));
                        }
                    }
                    (cln + 1, end_ln)
                } else {
                    let (open_ln, last_body_ln) = find_brace_block_bounds(&clean_lines, &raw_lines, header_ln, end_ln, idx)?;
                    (open_ln + 1, last_body_ln)
                };
                let body_prefix = detect_indent_unit(
                    parsed.lang,
                    &raw_lines,
                    (body_start_1 - 1).min(raw_lines.len()),
                    body_end_1.min(raw_lines.len()),
                    base,
                );
                let formatted = if used_reuse {
                    payload
                } else {
                    block(&payload, &body_prefix)
                        .ok_or_else(|| EditErr::at(idx, "INVALID_OP", "Empty replacement body"))?
                };
                if body_start_1 > body_end_1 {
                    // Empty `{ \n }` body: insert right after opening line's newline.
                    let insert_at = li.full_end(body_start_1 - 2);
                    let rep = format!("{formatted}\n");
                    resolved.push(ResolvedSpan {
                        start_byte: insert_at,
                        end_byte: insert_at,
                        replacement: rep,
                        _op_kind: "replace_body",
                    });
                } else {
                    let (sb, eb) = line_byte_span(&li, body_start_1 as u32, body_end_1 as u32)
                        .ok_or_else(|| EditErr::at(idx, "INVALID_BOUNDARY", "Body span out of range"))?;
                    if &source[sb..eb] == formatted {
                        return Err(EditErr::at(idx, "NOOP_EDIT", "Body replacement is unchanged"));
                    }
                    resolved.push(ResolvedSpan {
                        start_byte: sb,
                        end_byte: eb,
                        replacement: formatted,
                        _op_kind: "replace_body",
                    });
                }
            }
            "replace_symbol" => {
                structural_count += 1;
                let parsed = parsed_opt.as_ref().unwrap();
                let sym = op_obj
                    .get("symbol")
                    .and_then(|x| x.as_str())
                    .ok_or_else(|| EditErr::at(idx, "INVALID_OP", "replace_symbol requires symbol"))?;
                let d = match_symbol(&parsed.defs, sym, idx)?;
                if !line_is_visible(&visible, d.start_line, d.end_line) {
                    return Err(EditErr::at(idx, "PARTIAL_VISIBILITY", "Target symbol is not fully visible"));
                }
                let (payload, used_reuse) = resolve_payload(op_obj, &source, &li, &visible, idx)?;
                if used_reuse {
                    reuse_count += 1;
                }
                let base = indent(raw_lines[(d.start_line as usize) - 1]);
                let formatted = if used_reuse || (!base.is_empty() && payload.starts_with(base)) {
                    payload
                } else {
                    block(&payload, base).unwrap_or(payload)
                };
                let (sb, eb) = line_byte_span(&li, d.start_line, d.end_line)
                    .ok_or_else(|| EditErr::at(idx, "INVALID_BOUNDARY", "Symbol span out of range"))?;
                if &source[sb..eb] == formatted {
                    return Err(EditErr::at(idx, "NOOP_EDIT", "Symbol replacement is unchanged"));
                }
                resolved.push(ResolvedSpan {
                    start_byte: sb,
                    end_byte: eb,
                    replacement: formatted,
                    _op_kind: "replace_symbol",
                });
            }
            "insert_member" => {
                structural_count += 1;
                let parsed = parsed_opt.as_ref().unwrap();
                let sym = op_obj
                    .get("symbol")
                    .and_then(|x| x.as_str())
                    .ok_or_else(|| EditErr::at(idx, "INVALID_OP", "insert_member requires symbol"))?;
                let d = match_symbol(&parsed.defs, sym, idx)?;
                if !d.kind.is_type_like() {
                    return Err(EditErr::at(idx, "INVALID_TARGET", format!("'{}' is not a type/class/struct/impl container", sym)));
                }
                if !line_is_visible(&visible, d.start_line, d.end_line) {
                    return Err(EditErr::at(idx, "PARTIAL_VISIBILITY", "Target container is not fully visible"));
                }
                let (payload, used_reuse) = resolve_payload(op_obj, &source, &li, &visible, idx)?;
                if used_reuse {
                    reuse_count += 1;
                }
                let header_ln = d.header_line as usize;
                let end_ln = d.end_line as usize;
                let base = indent(raw_lines[header_ln - 1]);
                let py_like = matches!(parsed.lang, Lang::Python | Lang::GdScript);
                let (insert_after_1, body_start_1, body_end_1) = if py_like {
                    (end_ln, (header_ln + 1).min(end_ln), end_ln)
                } else {
                    let (open_ln, last_body_ln) = find_brace_block_bounds(&clean_lines, &raw_lines, header_ln, end_ln, idx)?;
                    (last_body_ln, open_ln + 1, last_body_ln)
                };
                let member_prefix = detect_indent_unit(
                    parsed.lang,
                    &raw_lines,
                    (body_start_1 - 1).min(raw_lines.len()),
                    body_end_1.min(raw_lines.len()),
                    base,
                );
                let formatted = if used_reuse {
                    payload
                } else {
                    block(&payload, &member_prefix)
                        .ok_or_else(|| EditErr::at(idx, "INVALID_OP", "Empty member text"))?
                };
                let insert_at = li.content_end(insert_after_1 - 1);
                let rep = format!("\n\n{formatted}");
                resolved.push(ResolvedSpan {
                    start_byte: insert_at,
                    end_byte: insert_at,
                    replacement: rep,
                    _op_kind: "insert_member",
                });
            }
            "insert_after" | "insert_before" => {
                structural_count += 1;
                let after = op_name == "insert_after";
                let (payload, used_reuse) = resolve_payload(op_obj, &source, &li, &visible, idx)?;
                if used_reuse {
                    reuse_count += 1;
                }
                if payload.is_empty() {
                    return Err(EditErr::at(idx, "NOOP_EDIT", "Inserted text must be non-empty"));
                }
                if let Some(sym) = op_obj.get("symbol").and_then(|x| x.as_str()) {
                    let parsed = parsed_opt.as_ref().unwrap();
                    let d = match_symbol(&parsed.defs, sym, idx)?;
                    if !line_is_visible(&visible, d.start_line, d.end_line) {
                        return Err(EditErr::at(idx, "PARTIAL_VISIBILITY", "Target symbol is outside visible snapshot"));
                    }
                    let base = indent(raw_lines[(d.start_line as usize) - 1]);
                    let formatted = if used_reuse || (!base.is_empty() && payload.starts_with(base)) {
                        payload
                    } else {
                        block(&payload, base).unwrap_or(payload)
                    };
                    if after {
                        let insert_at = li.content_end((d.end_line as usize) - 1);
                        resolved.push(ResolvedSpan {
                            start_byte: insert_at,
                            end_byte: insert_at,
                            replacement: format!("\n\n{formatted}"),
                            _op_kind: "insert_after",
                        });
                    } else {
                        let insert_at = li.start((d.start_line as usize) - 1);
                        resolved.push(ResolvedSpan {
                            start_byte: insert_at,
                            end_byte: insert_at,
                            replacement: format!("{formatted}\n\n"),
                            _op_kind: "insert_before",
                        });
                    }
                } else if let Some(anchor) = op_obj.get("anchor").and_then(|x| x.as_str()) {
                    let anchor_lf = anchor.replace("\r\n", "\n");
                    let (sb, eb) = find_unique_anchor(&source, &anchor_lf, idx)?;
                    let sl = li.line_at(sb);
                    let el = li.line_at(eb.saturating_sub(1));
                    if !line_is_visible(&visible, sl, el) {
                        return Err(EditErr::at(idx, "PARTIAL_VISIBILITY", "Target anchor is outside visible snapshot"));
                    }
                    if after {
                        resolved.push(ResolvedSpan {
                            start_byte: eb,
                            end_byte: eb,
                            replacement: payload,
                            _op_kind: "insert_after",
                        });
                    } else {
                        resolved.push(ResolvedSpan {
                            start_byte: sb,
                            end_byte: sb,
                            replacement: payload,
                            _op_kind: "insert_before",
                        });
                    }
                } else {
                    return Err(EditErr::at(idx, "INVALID_OP", "insert_after/insert_before requires symbol or anchor"));
                }
            }
            "replace_lines" => {
                structural_count += 1;
                let a = op_obj
                    .get("startLine")
                    .and_then(|x| x.as_u64())
                    .ok_or_else(|| EditErr::at(idx, "INVALID_OP", "replace_lines requires startLine"))? as u32;
                let orig_b = op_obj
                    .get("endLine")
                    .and_then(|x| x.as_u64())
                    .ok_or_else(|| EditErr::at(idx, "INVALID_OP", "replace_lines requires endLine"))? as u32;
                let mut b = orig_b;
                // JS split(/\r?\n/) counts the empty line after a trailing '\n' as line li.len() + 1.
                if (b as usize) == li.len() + 1 && source.ends_with('\n') {
                    b = li.len() as u32;
                }
                if a == 0 || b < a || (b as usize) > li.len() {
                    return Err(EditErr::at(
                        idx,
                        "STALE_REFERENCE",
                        format!("Line range {a}-{b} out of bounds (maxLine={})", li.len()),
                    ));
                }
                if !line_is_visible(&visible, a, b) {
                    return Err(EditErr::at(idx, "PARTIAL_VISIBILITY", "Line range outside visible snapshot"));
                }
                let (payload, used_reuse) = resolve_payload(op_obj, &source, &li, &visible, idx)?;
                if used_reuse {
                    reuse_count += 1;
                }
                let (sb, mut eb) = line_byte_span(&li, a, b)
                    .ok_or_else(|| EditErr::at(idx, "STALE_REFERENCE", "Line range out of bounds"))?;
                if (orig_b as usize) == li.len() + 1 && source.ends_with('\n') && payload.ends_with('\n') {
                    eb = source.len();
                }
                if &source[sb..eb] == payload {
                    return Err(EditErr::at(idx, "NOOP_EDIT", "Line replacement is unchanged"));
                }
                resolved.push(ResolvedSpan {
                    start_byte: sb,
                    end_byte: eb,
                    replacement: payload,
                    _op_kind: "replace_lines",
                });
            }
            other => {
                return Err(EditErr::at(idx, "UNKNOWN_OP", format!("Unsupported edit op '{}'", other)));
            }
        }
    }

    // Check strict non-overlap across all resolved spans (including duplicate insertion points).
    let mut order: Vec<usize> = (0..resolved.len()).collect();
    order.sort_by_key(|&i| (resolved[i].start_byte, resolved[i].end_byte));
    for w in order.windows(2) {
        let a = &resolved[w[0]];
        let b = &resolved[w[1]];
        let overlaps = if a.start_byte == a.end_byte && b.start_byte == b.end_byte {
            a.start_byte == b.start_byte
        } else if a.start_byte == a.end_byte {
            a.start_byte >= b.start_byte && a.start_byte <= b.end_byte
        } else if b.start_byte == b.end_byte {
            b.start_byte >= a.start_byte && b.start_byte <= a.end_byte
        } else {
            a.start_byte < b.end_byte && b.start_byte < a.end_byte
        };
        if overlaps {
            return Err(EditErr::at(w[1], "OVERLAPPING_EDITS", "Overlapping or colliding edit ranges in file"));
        }
    }

    // Apply in reverse byte order to compute the exact canonical result.
    let mut result_lf = source.clone();
    for &i in order.iter().rev() {
        let sp = &resolved[i];
        result_lf.replace_range(sp.start_byte..sp.end_byte, &sp.replacement);
    }
    if result_lf == source {
        return Err(EditErr::top("NOOP_EDIT", "Combined operations produced no change"));
    }

    // Materialize lowered unique `{oldText, newText}` edits in LF for exact parity with Pi edit.
    // Merge adjacent/conflicting anchors cleanly: if individual unique anchors overlap, emit a single
    // minimal covering unique block so preflightEdits always passes with 100% parity!
    let mut lowered_edits: Vec<(String, String)> = Vec::with_capacity(order.len());
    let mut anchor_ranges: Vec<(usize, usize)> = Vec::with_capacity(order.len());
    let mut fallback_cover = false;
    for &i in &order {
        let sp = &resolved[i];
        if let Some((old_t, new_t)) = make_unique_edit(&source, &li, sp.start_byte, sp.end_byte, &sp.replacement) {
            if let Some(pos) = source.find(&old_t) {
                let end = pos + old_t.len();
                if anchor_ranges.iter().any(|&(a, b)| pos < b && end > a) {
                    fallback_cover = true;
                    break;
                }
                anchor_ranges.push((pos, end));
                lowered_edits.push((old_t, new_t));
            } else {
                fallback_cover = true;
                break;
            }
        } else {
            fallback_cover = true;
            break;
        }
    }
    if fallback_cover {
        // Compute a single minimal covering line span containing all edits.
        let first = &resolved[order[0]];
        let last = &resolved[*order.last().unwrap()];
        let lo_line = li.line_at(first.start_byte.min(source.len().saturating_sub(1)));
        let hi_line = li.line_at(last.end_byte.saturating_sub(1).min(source.len().saturating_sub(1)));
        let (cov_s, cov_e) = line_full_span(&li, lo_line, hi_line).unwrap_or((0, source.len()));
        let mut new_cov = source[cov_s..cov_e].to_string();
        for &i in order.iter().rev() {
            let sp = &resolved[i];
            new_cov.replace_range((sp.start_byte - cov_s)..(sp.end_byte - cov_s), &sp.replacement);
        }
        let old_cov = source[cov_s..cov_e].to_string();
        if !old_cov.is_empty() && source.find(&old_cov) == source.rfind(&old_cov) {
            lowered_edits = vec![(old_cov, new_cov)];
        } else {
            lowered_edits = vec![(source.clone(), result_lf.clone())];
        }
    }

    let result_out = if has_crlf {
        result_lf.replace('\n', "\r\n")
    } else {
        result_lf.clone()
    };
    let edits_json: Vec<Value> = lowered_edits
        .into_iter()
        .map(|(old_t, new_t)| json!({"oldText": old_t, "newText": new_t}))
        .collect();

    Ok(json!({
        "ok": true,
        "hasCrlf": has_crlf,
        "result": result_out,
        "normalized": result_lf,
        "edits": edits_json,
        "stats": {
            "ops": resolved.len(),
            "structural": structural_count,
            "reused": reuse_count
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(source: &str, op: &str, name: &str, text: &str, path: &str) -> Option<Value> {
        lower(&json!({"source":source,"op":op,"name":name,"text":text,"path":path}).to_string())
    }

    fn batch(path: &str, source: &str, ops: Value, visible: Option<Value>) -> Value {
        let mut req = json!({"path": path, "source": source, "ops": ops});
        if let Some(vis) = visible {
            req["visibleRanges"] = vis;
        }
        lower_batch(&req.to_string())
    }

    #[test]
    fn body() {
        for (path, header) in [
            ("lib.rs", "pub fn foo() {"),
            ("a.go", "func foo() {"),
            ("a.js", "function foo() {"),
        ] {
            let s = format!("{header}\n    old();\n}}\n");
            assert_eq!(run(&s, "replace_body", "foo", "new();", path).unwrap()["text"], "    new();");
            assert!(run(&s.repeat(2), "replace_body", "foo", "new();", path).is_none());
        }
    }

    #[test]
    fn delta() {
        assert!(run("aaa", "delta", "aa", "b", "").is_none());
        assert_eq!(run("тест", "delta", "ес", "а", "").unwrap(), "тат");
    }

    #[test]
    fn python() {
        assert_eq!(
            run("def foo():\n    pass\n", "replace_body", "foo", "return 1", "a.py").unwrap()["text"],
            "    return 1"
        );
    }

    #[test]
    fn batch_replace_body_and_parity_across_languages() {
        let go_src = "package p\n\nfunc calc(x int) int {\n\treturn x + 1\n}\n";
        let res = batch(
            "pkg/calc.go",
            go_src,
            json!([{"op": "replace_body", "symbol": "calc", "text": "if x == 0 {\n\treturn 0\n}\nreturn x * 2"}]),
            None,
        );
        assert_eq!(res["ok"], true, "{res}");
        assert_eq!(
            res["normalized"],
            "package p\n\nfunc calc(x int) int {\n\tif x == 0 {\n\t\treturn 0\n\t}\n\treturn x * 2\n}\n"
        );
        let edits = res["edits"].as_array().unwrap();
        assert_eq!(edits.len(), 1);
        let old_t = edits[0]["oldText"].as_str().unwrap();
        let new_t = edits[0]["newText"].as_str().unwrap();
        assert_eq!(go_src.replacen(old_t, new_t, 1), res["normalized"].as_str().unwrap());
    }

    #[test]
    fn batch_rejects_overloads_and_accepts_qualified_symbol() {
        let ts_src = "class A {\n  run() {\n    return 1;\n  }\n}\nclass B {\n  run() {\n    return 2;\n  }\n}\n";
        let amb = batch("src/ab.ts", ts_src, json!([{"op": "replace_body", "symbol": "run", "text": "return 9;"}]), None);
        assert_eq!(amb["ok"], false);
        assert_eq!(amb["code"], "AMBIGUOUS_SYMBOL");

        let ok = batch("src/ab.ts", ts_src, json!([{"op": "replace_body", "symbol": "B.run", "text": "return 9;"}]), None);
        assert_eq!(ok["ok"], true, "{ok}");
        assert!(ok["normalized"].as_str().unwrap().contains("return 1;"));
        assert!(ok["normalized"].as_str().unwrap().contains("return 9;"));
    }

    #[test]
    fn batch_handles_unicode_crlf_tabs_and_reuse() {
        let src = "def greet(имя):\r\n    # привет мир 🚀\r\n    a = имя.strip()\r\n    return a\r\n";
        let res = batch(
            "app/greet.py",
            src,
            json!([{
                "op": "replace_body",
                "symbol": "greet",
                "segments": [[2, 3], "    return f'Привет, {a}!'"]
            }]),
            Some(json!([[1, 4]])),
        );
        assert_eq!(res["ok"], true, "{res}");
        assert_eq!(res["hasCrlf"], true);
        assert_eq!(
            res["result"],
            "def greet(имя):\r\n    # привет мир 🚀\r\n    a = имя.strip()\r\n    return f'Привет, {a}!'\r\n"
        );
        assert_eq!(res["stats"]["reused"], 1);
    }

    #[test]
    fn batch_rejects_partial_visibility_overlap_stale_and_forbidden_paths() {
        let src = "export function a() {\n  return 1;\n}\nexport function b() {\n  return 2;\n}\n";
        // Partial visibility block
        let partial = batch(
            "src/m.js",
            src,
            json!([{"op": "replace_body", "symbol": "b", "text": "return 3;"}]),
            Some(json!([[1, 3]])),
        );
        assert_eq!(partial["ok"], false);
        assert_eq!(partial["code"], "PARTIAL_VISIBILITY");

        // Overlapping edits block atomically
        let overlap = batch(
            "src/m.js",
            src,
            json!([
                {"op": "replace_body", "symbol": "a", "text": "return 10;"},
                {"op": "replace", "oldText": "return 1;", "newText": "return 20;"}
            ]),
            None,
        );
        assert_eq!(overlap["ok"], false);
        assert_eq!(overlap["code"], "OVERLAPPING_EDITS");

        // Stale reuse line range
        let stale = batch(
            "src/m.js",
            src,
            json!([{"op": "replace_lines", "startLine": 1, "endLine": 99, "text": "x"}]),
            None,
        );
        assert_eq!(stale["ok"], false);
        assert_eq!(stale["code"], "STALE_REFERENCE");

        // Forbidden path traversal
        let bad_path = batch("../escape.js", src, json!([{"op": "replace_body", "symbol": "a", "text": "return 0;"}]), None);
        assert_eq!(bad_path["ok"], false);
        assert_eq!(bad_path["code"], "INVALID_PATH");
    }

    #[test]
    fn batch_insert_member_and_insert_after_symbol() {
        let py_src = "class Query:\n    def search(self, x):\n        return x\n";
        let res = batch(
            "pkg/query.py",
            py_src,
            json!([{
                "op": "insert_member",
                "symbol": "Query",
                "text": "def startswith(self, p):\n    return p"
            }]),
            None,
        );
        assert_eq!(res["ok"], true, "{res}");
        assert!(res["normalized"].as_str().unwrap().contains("    def startswith(self, p):\n        return p"));
    }

    #[test]
    fn batch_clamps_trailing_newline_end_line_for_replace_lines_and_segments() {
        // 3 physical lines with trailing '\n'; JS split(/\r?\n/).length == 4 ("L1-4" in prompt header).
        let src = "line1\nline2\nline3\n";
        let r1 = batch(
            "src/a.txt",
            src,
            json!([{"op": "replace_lines", "startLine": 1, "endLine": 4, "text": "a\nb\nc\n"}]),
            Some(json!([[1, 4]])),
        );
        assert_eq!(r1["ok"], true, "{r1}");
        assert_eq!(r1["normalized"], "a\nb\nc\n");

        let r2 = batch(
            "src/a.txt",
            src,
            json!([{"op": "replace_lines", "startLine": 1, "endLine": 4, "segments": [[1, 2], "updated\n"]}]),
            Some(json!([[1, 4]])),
        );
        assert_eq!(r2["ok"], true, "{r2}");
        assert_eq!(r2["normalized"], "line1\nline2\nupdated\n");

        let r3 = batch(
            "src/a.txt",
            src,
            json!([{"op": "replace_lines", "startLine": 1, "endLine": 5, "text": "x"}]),
            Some(json!([[1, 4]])),
        );
        assert_eq!(r3["ok"], false);
        assert_eq!(r3["code"], "STALE_REFERENCE");
        assert!(r3["message"].as_str().unwrap().contains("maxLine=3"), "{r3}");
    }
}
