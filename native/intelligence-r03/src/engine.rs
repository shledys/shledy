//! Request validation, incremental snapshot cache and JSON entry points.

use std::collections::{HashMap, HashSet};
use std::fmt;

use serde_json::Value;

use crate::lexer::{detect_lang, Lang};
use crate::model::*;
use crate::parse::parse_file;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineError {
    pub code: &'static str,
    pub message: String,
}

impl EngineError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        EngineError { code, message: message.into() }
    }
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for EngineError {}

/// Immutable content of a cached snapshot member (shared across revision-only refreshes and
/// across cached graph analyses).
pub struct CachedInner {
    pub text: String,
    pub lines: LineIndex,
    pub parsed: ParsedFile,
}

/// Cached snapshot member: revision plus shared immutable parsed content.
pub struct CachedFile {
    pub revision: String,
    pub inner: std::sync::Arc<CachedInner>,
}

impl std::ops::Deref for CachedFile {
    type Target = CachedInner;
    fn deref(&self) -> &CachedInner {
        &self.inner
    }
}

#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct EngineStats {
    pub files: usize,
    pub parsed: usize,
    pub reused: usize,
    pub added: usize,
    pub changed: usize,
    pub removed: usize,
    pub skipped_large: usize,
    pub skipped_unsupported: usize,
    pub truncated_files: usize,
    pub cumulative_parsed: u64,
    pub cumulative_reused: u64,
    pub collections: u64,
}

fn bad(msg: impl Into<String>) -> EngineError {
    EngineError::new("INVALID_REQUEST", msg)
}

/// Validate a root-relative snapshot path. Rejects absolute paths, traversal, backslashes,
/// empty/dot segments, drive/ADS colons, control characters and over-long paths.
pub fn validate_snapshot_path(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("empty path".into());
    }
    if path.len() > MAX_PATH_BYTES {
        return Err("path too long".into());
    }
    if path.starts_with('/') || path.starts_with('\\') {
        return Err("absolute path is not allowed".into());
    }
    if path.contains('\\') {
        return Err("backslashes are not allowed; use '/' separators".into());
    }
    if path.contains(':') {
        return Err("colon (drive/stream separator) is not allowed".into());
    }
    if path.chars().any(|c| c.is_control()) {
        return Err("control characters are not allowed in paths".into());
    }
    if path.ends_with('/') {
        return Err("directory-like path is not allowed".into());
    }
    for seg in path.split('/') {
        if seg.is_empty() {
            return Err("empty path segment".into());
        }
        if seg == "." || seg == ".." {
            return Err("traversal segments are not allowed".into());
        }
    }
    Ok(())
}

pub fn validate_symbol(symbol: &str) -> Result<(), String> {
    if symbol.is_empty() || symbol.trim() != symbol {
        return Err("symbol must be a non-empty trimmed string".into());
    }
    if symbol.len() > MAX_SYMBOL_BYTES {
        return Err("symbol too long".into());
    }
    if symbol.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '\u{FEFF}' | '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{2060}')
    }) {
        return Err("symbol must not contain whitespace, control or zero-width format characters".into());
    }
    Ok(())
}

fn read_budget(v: &Value, key: &str, max: usize) -> Result<usize, EngineError> {
    let n = v.get(key).ok_or_else(|| bad(format!("missing budget '{key}'")))?;
    let f = n.as_f64().ok_or_else(|| bad(format!("budget '{key}' must be a number")))?;
    if !f.is_finite() || f.fract() != 0.0 || f < 1.0 || f > max as f64 {
        return Err(bad(format!("budget '{key}' must be an integer in [1, {max}]")));
    }
    Ok(f as usize)
}

/// Validate and convert a JSON request value. Sources, targets and task text are copied.
pub fn validate_request_value(v: &Value) -> Result<Request, EngineError> {
    let obj = v.as_object().ok_or_else(|| bad("request must be a JSON object"))?;
    let task = match obj.get("task") {
        Some(Value::String(s)) => s.clone(),
        Some(_) => return Err(bad("task must be a string")),
        None => return Err(bad("missing task")),
    };
    if task.len() > MAX_TASK_BYTES {
        return Err(bad(format!("task exceeds {MAX_TASK_BYTES} bytes")));
    }
    let max_bytes = read_budget(v, "maxBytes", MAX_OUTPUT_BYTES)?;
    let max_ranges = read_budget(v, "maxRanges", MAX_OUTPUT_RANGES)?;
    let raw_sources = obj
        .get("sources")
        .ok_or_else(|| bad("missing sources array"))?
        .as_array()
        .ok_or_else(|| bad("sources must be an array"))?;
    if raw_sources.len() > MAX_SOURCES {
        return Err(bad(format!("sources exceed {MAX_SOURCES} files")));
    }
    let mut sources = Vec::with_capacity(raw_sources.len());
    let mut seen: HashSet<&str> = HashSet::with_capacity(raw_sources.len());
    let mut total_bytes = 0usize;
    for (idx, s) in raw_sources.iter().enumerate() {
        let so = s.as_object().ok_or_else(|| bad(format!("sources[{idx}] must be an object")))?;
        let path = match so.get("path") {
            Some(Value::String(p)) => p,
            _ => return Err(bad(format!("sources[{idx}].path must be a string"))),
        };
        validate_snapshot_path(path).map_err(|e| bad(format!("sources[{idx}].path: {e}")))?;
        let revision = match so.get("revision") {
            Some(Value::String(r)) => r,
            _ => return Err(bad(format!("sources[{idx}].revision must be a string"))),
        };
        if revision.len() > MAX_REVISION_BYTES {
            return Err(bad(format!("sources[{idx}].revision too long")));
        }
        if revision.chars().any(|c| c.is_control()) {
            return Err(bad(format!("sources[{idx}].revision contains control characters")));
        }
        let text = match so.get("text") {
            Some(Value::String(t)) => t,
            _ => return Err(bad(format!("sources[{idx}].text must be a string"))),
        };
        if !seen.insert(path.as_str()) {
            return Err(bad(format!("duplicate or conflicting source path: {path}")));
        }
        total_bytes = total_bytes.saturating_add(text.len());
        if total_bytes > MAX_TOTAL_SOURCE_BYTES {
            return Err(bad(format!("snapshot text exceeds {MAX_TOTAL_SOURCE_BYTES} bytes")));
        }
        sources.push(SourceInput { path: path.clone(), revision: revision.clone(), text: text.clone() });
    }
    let raw_targets = obj
        .get("targets")
        .ok_or_else(|| bad("missing targets array"))?
        .as_array()
        .ok_or_else(|| bad("targets must be an array"))?;
    if raw_targets.len() > MAX_TARGETS {
        return Err(bad(format!("targets exceed {MAX_TARGETS} entries")));
    }
    let mut targets = Vec::with_capacity(raw_targets.len());
    for (idx, t) in raw_targets.iter().enumerate() {
        let to = t.as_object().ok_or_else(|| bad(format!("targets[{idx}] must be an object")))?;
        let path = match to.get("path") {
            Some(Value::String(p)) => p,
            _ => return Err(bad(format!("targets[{idx}].path must be a string"))),
        };
        validate_snapshot_path(path).map_err(|e| bad(format!("targets[{idx}].path: {e}")))?;
        let symbol = match to.get("symbol") {
            Some(Value::String(s)) => s,
            _ => return Err(bad(format!("targets[{idx}].symbol must be a string"))),
        };
        validate_symbol(symbol).map_err(|e| bad(format!("targets[{idx}].symbol: {e}")))?;
        targets.push(TargetInput { path: path.clone(), symbol: symbol.clone() });
    }
    let cochange = crate::cochange::CoChangeGraph::from_json(obj.get("cochange"))
        .map_err(|e| bad(format!("cochange: {e}")))?;
    Ok(Request { task, sources, targets, max_bytes, max_ranges, cochange })
}

/// Per-instance incremental engine. Instances never share state.
pub struct Engine {
    files: HashMap<String, std::sync::Arc<CachedFile>>,
    analysis: Option<crate::rank::Analyzer>,
    pub stats: EngineStats,
}

impl Default for Engine {
    fn default() -> Self {
        Engine::new()
    }
}

impl Engine {
    pub fn new() -> Self {
        Engine { files: HashMap::new(), analysis: None, stats: EngineStats::default() }
    }

    pub fn file_count(&self) -> usize {
        self.files.len()
    }

    /// Replace the snapshot with `req.sources`, reusing unchanged parses and the cached graph
    /// when the indexed text/path topology is unchanged, then rank.
    pub fn collect(&mut self, req: &Request) -> Response {
        let mut old = std::mem::take(&mut self.files);
        let prev_analysis = self.analysis.take();
        let mut new_files: HashMap<String, std::sync::Arc<CachedFile>> =
            HashMap::with_capacity(req.sources.len());
        let mut evicted_skipped = 0usize;
        let mut topology_changed = false;
        let mut content_changed_path: Option<String> = None;
        let mut graph_structural = false;
        let mut st = EngineStats {
            cumulative_parsed: self.stats.cumulative_parsed,
            cumulative_reused: self.stats.cumulative_reused,
            collections: self.stats.collections + 1,
            ..EngineStats::default()
        };
        for src in &req.sources {
            let lang = detect_lang(&src.path);
            if src.text.len() > MAX_INDEXED_FILE_BYTES {
                if old.remove(&src.path).is_some() {
                    evicted_skipped += 1;
                    topology_changed = true;
                    graph_structural = true;
                }
                st.skipped_large += 1;
                continue;
            }
            if lang == Lang::Other {
                if old.remove(&src.path).is_some() {
                    evicted_skipped += 1;
                    topology_changed = true;
                    graph_structural = true;
                }
                st.skipped_unsupported += 1;
                continue;
            }
            match old.remove(&src.path) {
                Some(prev) if prev.text == src.text => {
                    // Same text (even if revision changed): reuse the shared parsed content.
                    st.reused += 1;
                    st.cumulative_reused += 1;
                    let entry = if prev.revision == src.revision {
                        prev
                    } else {
                        std::sync::Arc::new(CachedFile {
                            revision: src.revision.clone(),
                            inner: std::sync::Arc::clone(&prev.inner),
                        })
                    };
                    new_files.insert(src.path.clone(), entry);
                }
                Some(_prev) => {
                    // Changed content; revision is irrelevant to cache correctness.
                    topology_changed = true;
                    if content_changed_path.is_none() {
                        content_changed_path = Some(src.path.clone());
                    } else if content_changed_path.as_deref() != Some(src.path.as_str()) {
                        graph_structural = true;
                    }
                    st.changed += 1;
                    let lines = LineIndex::new(&src.text);
                    let parsed = parse_file(&src.path, &src.text);
                    if parsed.truncated {
                        st.truncated_files += 1;
                    }
                    st.parsed += 1;
                    st.cumulative_parsed += 1;
                    let inner = std::sync::Arc::new(CachedInner { text: src.text.clone(), lines, parsed });
                    new_files.insert(
                        src.path.clone(),
                        std::sync::Arc::new(CachedFile { revision: src.revision.clone(), inner }),
                    );
                }
                None => {
                    topology_changed = true;
                    graph_structural = true;
                    st.added += 1;
                    let lines = LineIndex::new(&src.text);
                    let parsed = parse_file(&src.path, &src.text);
                    if parsed.truncated {
                        st.truncated_files += 1;
                    }
                    st.parsed += 1;
                    st.cumulative_parsed += 1;
                    let inner = std::sync::Arc::new(CachedInner { text: src.text.clone(), lines, parsed });
                    new_files.insert(
                        src.path.clone(),
                        std::sync::Arc::new(CachedFile { revision: src.revision.clone(), inner }),
                    );
                }
            }
        }
        if !old.is_empty() {
            topology_changed = true;
            graph_structural = true;
        }
        st.removed = old.len().saturating_add(evicted_skipped);
        st.files = new_files.len();
        self.files = new_files;
        self.stats = st;
        let analysis = if topology_changed {
            let prev_ref = if graph_structural { None } else { prev_analysis.as_ref() };
            let changed_ref = if graph_structural { None } else { content_changed_path.as_deref() };
            crate::rank::Analyzer::build_cached(&self.files, prev_ref, changed_ref)
        } else {
            prev_analysis.unwrap_or_else(|| crate::rank::Analyzer::build(&self.files))
        };
        let response = crate::rank::rank_with_analyzer(&analysis, &self.files, req);
        self.analysis = Some(analysis);
        response
    }

    /// JSON entry point used by the N-API bridge and native tests.
    pub fn collect_json(&mut self, input: &str) -> Result<String, EngineError> {
        if input.len() > MAX_REQUEST_BYTES {
            return Err(EngineError::new("REQUEST_TOO_LARGE", format!("request exceeds {MAX_REQUEST_BYTES} bytes")));
        }
        let value: Value = serde_json::from_str(input)
            .map_err(|e| EngineError::new("INVALID_JSON", format!("request is not valid JSON: {e}")))?;
        let req = validate_request_value(&value)?;
        let resp = self.collect(&req);
        serde_json::to_string(&resp).map_err(|e| EngineError::new("INTERNAL", format!("serialize response: {e}")))
    }

    pub fn stats_json(&self) -> String {
        let mut v = serde_json::to_value(&self.stats).unwrap_or(Value::Null);
        if let Some(o) = v.as_object_mut() {
            o.insert("version".into(), Value::String(crate::VERSION.into()));
            o.insert("abi".into(), Value::from(crate::ABI_VERSION));
        }
        serde_json::to_string(&v).unwrap_or_else(|_| "{}".into())
    }

    pub fn graph_features_json(&self, input: &str) -> Result<String, EngineError> {
        let Some(ref analysis) = self.analysis else {
            return Ok("{\"ok\":false,\"error\":\"no cached analysis\"}".into());
        };
        let out = crate::contract::extract_graph_features(analysis, input);
        serde_json::to_string(&out).map_err(|e| EngineError::new("INTERNAL", format!("serialize features: {e}")))
    }
}