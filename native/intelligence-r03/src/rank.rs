//! Deterministic graph resolution, task scoring, candidate generation and budgeted selection.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use crate::engine::CachedFile;
use crate::lexer::Lang;
use crate::model::*;
use crate::parse::split_tokens;

type DefId = usize;

#[derive(Clone, Debug)]
struct CallerRef {
    caller: Option<DefId>,
    fi: usize,
    line: u32,
    confidence: f32,
}

#[derive(Clone, Debug)]
struct CallEdge {
    callee: DefId,
    line: u32,
    confidence: f32,
}

fn role_rank(r: Role) -> u8 {
    match r {
        Role::Definition => 0,
        Role::Test => 1,
        Role::Caller => 2,
        Role::Callee => 3,
        Role::Import => 4,
        Role::Related => 5,
    }
}

fn dirname(path: &str) -> &str {
    match path.rfind('/') {
        Some(i) => &path[..i],
        None => "",
    }
}

fn basename(path: &str) -> &str {
    match path.rfind('/') {
        Some(i) => &path[i + 1..],
        None => path,
    }
}

fn split_chain(receiver: &str) -> Vec<&str> {
    let b = receiver.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < b.len() {
        if b[i] == b':' || b[i] == b'.' {
            i += 1;
            continue;
        }
        let s = i;
        while i < b.len() && b[i] != b':' && b[i] != b'.' {
            i += 1;
        }
        if i > s {
            out.push(&receiver[s..i]);
        }
    }
    out
}

fn join_base(base: &str, rest: &str) -> String {
    if base.is_empty() {
        rest.to_string()
    } else if rest.is_empty() {
        base.to_string()
    } else {
        format!("{}/{}", base, rest)
    }
}

/// Resolve a relative spec against a directory, never escaping the snapshot root.
fn join_rel(dir: &str, spec: &str) -> Option<String> {
    let mut segs: Vec<&str> = if dir.is_empty() { Vec::new() } else { dir.split('/').collect() };
    for s in spec.split('/') {
        match s {
            "" | "." => {}
            ".." => {
                if segs.pop().is_none() {
                    return None;
                }
            }
            other => segs.push(other),
        }
    }
    Some(segs.join("/"))
}

fn stem_english(t: &str) -> Option<String> {
    let b = t.as_bytes();
    if b.len() > 6 && t.ends_with("ing") {
        return Some(t[..b.len() - 3].to_string());
    }
    if b.len() > 5 && t.ends_with("ied") {
        return Some(format!("{}y", &t[..b.len() - 3]));
    }
    if b.len() > 5 && t.ends_with("ed") {
        return Some(t[..b.len() - 2].to_string());
    }
    if b.len() > 5 && t.ends_with("es") && !t.ends_with("ses") {
        return Some(t[..b.len() - 2].to_string());
    }
    if b.len() > 4 && t.ends_with('s') && !t.ends_with("ss") && !t.ends_with("us") {
        return Some(t[..b.len() - 1].to_string());
    }
    None
}

const STOPWORDS: &[&str] = &[
    "the", "and", "for", "with", "that", "this", "from", "into", "when", "where", "should", "must",
    "fix", "fixes", "fixed", "fixing", "add", "adds", "added", "adding", "update", "updates",
    "updated", "change", "changes", "changed", "make", "makes", "made", "use", "uses", "used",
    "using", "bug", "bugs", "issue", "issues", "error", "errors", "problem", "problems", "code",
    "function", "functions", "method", "methods", "class", "classes", "file", "files", "test",
    "tests", "testing", "please", "need", "needs", "want", "wants", "not", "but", "are", "was",
    "were", "has", "have", "had", "will", "would", "can", "could", "all", "any", "its", "their",
    "then", "than", "there", "here", "also", "only", "just", "about", "after", "before", "while",
    "does", "did", "done", "doing", "wrong", "correct", "correctly", "behavior", "behaviour",
    "properly", "work", "works", "working", "broken", "without", "instead", "value", "values",
    "return", "returns", "returned", "new", "old", "one", "two", "how", "why", "what", "who",
    "which", "keep", "keeps", "still", "same", "other", "more", "most", "less", "least", "very",
    "get", "gets", "set", "sets", "let", "lets", "out", "off", "per", "via", "too", "may", "might",
];

const PATH_STOPWORDS: &[&str] = &["src", "lib", "tests", "test", "spec", "index", "main", "app"];

struct TaskScorer {
    concepts: Vec<Vec<String>>,
}

fn whole_words(task: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in task.chars() {
        if ch.is_alphanumeric() || ch == '_' {
            for lc in ch.to_lowercase() {
                cur.push(lc);
            }
        } else if !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Upper bound on task concepts scored per definition. Keeps scoring bounded for 60 KB tasks
/// (the task text itself is still length-checked in validation).
const MAX_TASK_CONCEPTS: usize = 128;

impl TaskScorer {
    fn new(task: &str) -> Self {
        let mut raw = Vec::new();
        split_tokens(task, &mut raw);
        let mut concepts: Vec<Vec<String>> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let add_concept = |t: String, concepts: &mut Vec<Vec<String>>, seen: &mut HashSet<String>| {
            if concepts.len() >= MAX_TASK_CONCEPTS {
                return;
            }
            if t.len() < 2 || STOPWORDS.contains(&t.as_str()) || t.chars().all(|c| c.is_ascii_digit()) {
                return;
            }
            if !seen.insert(t.clone()) {
                return;
            }
            let mut variants = vec![t.clone()];
            if let Some(st) = stem_english(&t) {
                if st.len() >= 3 && !STOPWORDS.contains(&st.as_str()) {
                    variants.push(st);
                }
            }
            concepts.push(variants);
        };
        for t in raw {
            if concepts.len() >= MAX_TASK_CONCEPTS {
                break;
            }
            add_concept(t, &mut concepts, &mut seen);
        }
        if concepts.len() < MAX_TASK_CONCEPTS {
            for w in whole_words(task) {
                if concepts.len() >= MAX_TASK_CONCEPTS {
                    break;
                }
                add_concept(w, &mut concepts, &mut seen);
            }
        }
        TaskScorer { concepts }
    }

    fn is_empty(&self) -> bool {
        self.concepts.is_empty()
    }

    /// Returns (raw weighted match, number of concepts matched exactly by the definition name).
    fn raw(&self, d: &Def, path: &str) -> (f32, u32) {
        if self.concepts.is_empty() {
            return (0.0, 0);
        }
        let mut name_toks = Vec::new();
        split_tokens(&d.name, &mut name_toks);
        let name_lower = d.name.to_lowercase();
        let mut qual_toks = Vec::new();
        if let Some(q) = &d.qual {
            split_tokens(q, &mut qual_toks);
        }
        let mut path_toks = Vec::new();
        for seg in path.split('/') {
            split_tokens(seg, &mut path_toks);
        }
        path_toks.retain(|t| t.len() >= 3 && !PATH_STOPWORDS.contains(&t.as_str()));
        let mut total = 0.0f32;
        let mut exact_name = 0u32;
        for variants in &self.concepts {
            let mut best = 0.0f32;
            let mut exact = false;
            for t in variants {
                let w = if name_lower == *t || name_toks.iter().any(|n| n == t) {
                    3.0
                } else if name_toks.iter().any(|n| n.len() >= 4 && t.len() >= 4 && (n.starts_with(t.as_str()) || t.starts_with(n.as_str()))) {
                    2.0
                } else if qual_toks.iter().any(|n| n == t) {
                    1.3
                } else if qual_toks.iter().any(|n| n.len() >= 4 && t.len() >= 4 && (n.starts_with(t.as_str()) || t.starts_with(n.as_str()))) {
                    1.0
                } else if path_toks.iter().any(|n| n == t) {
                    1.0
                } else if d.words.binary_search(t).is_ok() {
                    0.65
                } else if d.words.iter().any(|w| w.len() >= 4 && t.len() >= 4 && (w.starts_with(t.as_str()) || t.starts_with(w.as_str()))) {
                    0.35
                } else {
                    0.0
                };
                if w > best {
                    best = w;
                }
                if w >= 3.0 {
                    exact = true;
                }
            }
            total += best;
            if exact {
                exact_name += 1;
            }
        }
        (total, exact_name)
    }

    fn score(&self, d: &Def, path: &str) -> f32 {
        let denom = 3.0 * self.concepts.len().max(1) as f32;
        (self.raw(d, path).0 / denom).clamp(0.0, 1.0)
    }
}

pub struct Analyzer {
    file_list: Vec<Arc<CachedFile>>,
    paths: Vec<String>,
    path_idx: HashMap<String, usize>,
    def_fi: Vec<usize>,
    def_di: Vec<usize>,
    file_def_ids: Vec<Vec<DefId>>,
    top_defs_by_name: HashMap<String, Vec<DefId>>,
    type_by_name: HashMap<String, Vec<DefId>>,
    methods_by_name: HashMap<String, Vec<DefId>>,
    import_targets: Vec<Vec<Vec<usize>>>,
    typed_vars: HashMap<(usize, String), Vec<String>>,
    go_dirs: HashMap<String, Vec<usize>>,
    gd_classes: HashMap<String, Vec<usize>>,
    callers_of: Vec<Vec<CallerRef>>,
    calls_from: Vec<Vec<CallEdge>>,
}

impl Analyzer {
    /// Read-only edges over already resolved definitions. IDs stay local to this snapshot.
    pub fn definitions(&self) -> impl Iterator<Item = (usize, &str, &Def)> {
        (0..self.def_di.len()).map(|i| (i, self.path(self.def_fi(i)), self.def(i)))
    }
    pub fn resolved_calls(&self) -> impl Iterator<Item = (usize, usize, u32, f32)> + '_ {
        self.calls_from.iter().enumerate().flat_map(|(src, list)| {
            list.iter().map(move |e| (src, e.callee, e.line, e.confidence))
        })
    }
    pub fn resolved_imports(&self) -> impl Iterator<Item = (&str, &str)> {
        self.import_targets.iter().enumerate().flat_map(move |(src, list)| {
            list.iter().flatten().map(move |&dst| (self.path(src), self.path(dst)))
        })
    }
    pub(crate) fn file_count(&self) -> usize {
        self.file_list.len()
    }
    pub(crate) fn path_of(&self, fi: usize) -> &str {
        &self.paths[fi]
    }
    pub(crate) fn cached_file(&self, fi: usize) -> &Arc<CachedFile> {
        &self.file_list[fi]
    }
    pub(crate) fn def_ids_in_file(&self, fi: usize) -> &[DefId] {
        &self.file_def_ids[fi]
    }
    pub(crate) fn def_by_id(&self, id: DefId) -> &Def {
        self.def(id)
    }
    pub(crate) fn def_fi_of(&self, id: DefId) -> usize {
        self.def_fi[id]
    }
    pub(crate) fn resolved_import_targets(&self, fi: usize, ii: usize) -> &[usize] {
        self.import_targets
            .get(fi)
            .and_then(|v| v.get(ii))
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }
    pub(crate) fn caller_refs_of(&self, id: DefId) -> Vec<(Option<DefId>, usize, u32, f32)> {
        self.callers_of
            .get(id)
            .map(|v| v.iter().map(|c| (c.caller, c.fi, c.line, c.confidence)).collect())
            .unwrap_or_default()
    }
    pub(crate) fn call_edges_from(&self, id: DefId) -> Vec<(DefId, u32, f32)> {
        self.calls_from
            .get(id)
            .map(|v| v.iter().map(|c| (c.callee, c.line, c.confidence)).collect())
            .unwrap_or_default()
    }
    pub(crate) fn path_index(&self, path: &str) -> Option<usize> {
        self.path_idx.get(path).copied()
    }
    fn def(&self, id: DefId) -> &Def {
        &self.file_list[self.def_fi[id]].parsed.defs[self.def_di[id]]
    }
    fn def_fi(&self, id: DefId) -> usize {
        self.def_fi[id]
    }
    fn lang(&self, fi: usize) -> Lang {
        self.file_list[fi].parsed.lang
    }
    fn path(&self, fi: usize) -> &str {
        &self.paths[fi]
    }
    pub fn build(files: &HashMap<String, Arc<CachedFile>>) -> Self {
        Self::build_cached(files, None, None)
    }

    /// Build the graph, optionally reusing resolved import targets for unchanged files when a
    /// single content edit cannot affect other files' module resolution.
    pub fn build_cached(
        files: &HashMap<String, Arc<CachedFile>>,
        prev: Option<&Analyzer>,
        changed_path: Option<&str>,
    ) -> Self {
        let mut paths: Vec<String> = files.keys().cloned().collect();
        paths.sort();
        let mut path_idx = HashMap::with_capacity(paths.len());
        let mut file_list: Vec<Arc<CachedFile>> = Vec::with_capacity(paths.len());
        for (i, p) in paths.iter().enumerate() {
            path_idx.insert(p.clone(), i);
            file_list.push(Arc::clone(&files[p]));
        }
        let mut go_dirs: HashMap<String, Vec<usize>> = HashMap::new();
        let mut gd_classes: HashMap<String, Vec<usize>> = HashMap::new();
        for (fi, f) in file_list.iter().enumerate() {
            match f.parsed.lang {
                Lang::Go => {
                    if !paths[fi].ends_with("_test.go") {
                        go_dirs.entry(dirname(&paths[fi]).to_string()).or_default().push(fi);
                    }
                }
                Lang::GdScript => {
                    if let Some(name) = &f.parsed.module_name {
                        gd_classes.entry(name.clone()).or_default().push(fi);
                    }
                }
                _ => {}
            }
        }
        let mut def_fi = Vec::new();
        let mut def_di = Vec::new();
        let mut file_def_ids: Vec<Vec<DefId>> = vec![Vec::new(); paths.len()];
        let mut top_defs_by_name: HashMap<String, Vec<DefId>> = HashMap::new();
        let mut type_by_name: HashMap<String, Vec<DefId>> = HashMap::new();
        let mut methods_by_name: HashMap<String, Vec<DefId>> = HashMap::new();
        for (fi, f) in file_list.iter().enumerate() {
            for di in 0..f.parsed.defs.len() {
                let d = &f.parsed.defs[di];
                let id = def_fi.len();
                def_fi.push(fi);
                def_di.push(di);
                file_def_ids[fi].push(id);
                if !d.is_test && !d.name.contains(' ') {
                    if d.qual.is_none() {
                        top_defs_by_name.entry(d.name.clone()).or_default().push(id);
                    }
                    if (d.qual.is_some() && d.kind == DefKind::Method)
                        || (f.parsed.lang == Lang::GdScript && d.qual.is_none() && d.kind.is_callable())
                    {
                        methods_by_name.entry(d.name.clone()).or_default().push(id);
                    }
                    if d.kind.is_type_like() {
                        type_by_name.entry(d.name.clone()).or_default().push(id);
                    }
                }
            }
        }
        let total_defs = def_fi.len();
        let mut typed_vars: HashMap<(usize, String), Vec<String>> = HashMap::new();
        for (fi, f) in file_list.iter().enumerate() {
            for (name, ty) in &f.parsed.typed_vars {
                typed_vars.entry((fi, name.clone())).or_default().push(ty.clone());
            }
        }
        let mut a = Analyzer {
            file_list,
            paths,
            path_idx,
            def_fi,
            def_di,
            file_def_ids,
            top_defs_by_name,
            type_by_name,
            methods_by_name,
            import_targets: vec![Vec::new(); files.len()],
            typed_vars,
            go_dirs,
            gd_classes,
            callers_of: vec![Vec::new(); total_defs],
            calls_from: vec![Vec::new(); total_defs],
        };
        // Resolve import module targets. On a single-file content edit in path/module-name
        // static languages, unchanged files keep their resolved import targets.
        let mut imports_reused = false;
        if let (Some(prev), Some(cp)) = (prev, changed_path) {
            if prev.paths == a.paths {
                if let Some(&cfi) = a.path_idx.get(cp) {
                    let old_lang = prev.lang(cfi);
                    let new_lang = a.lang(cfi);
                    let static_paths_lang = matches!(
                        new_lang,
                        Lang::JavaScript | Lang::TypeScript | Lang::Python | Lang::Rust | Lang::Go
                    );
                    let gd_same_name = new_lang == Lang::GdScript
                        && old_lang == Lang::GdScript
                        && prev.file_list[cfi].parsed.module_name == a.file_list[cfi].parsed.module_name;
                    if old_lang == new_lang && (static_paths_lang || gd_same_name) {
                        for fi in 0..a.file_list.len() {
                            if fi != cfi {
                                a.import_targets[fi] = prev.import_targets[fi].clone();
                            }
                        }
                        let specs: Vec<String> = a.file_list[cfi]
                            .parsed
                            .imports
                            .iter()
                            .map(|i| i.module.clone())
                            .collect();
                        let mut resolved = Vec::with_capacity(specs.len());
                        for spec in specs {
                            resolved.push(a.resolve_module(cfi, &spec));
                        }
                        a.import_targets[cfi] = resolved;
                        imports_reused = true;
                    }
                }
            }
        }
        if !imports_reused {
            for fi in 0..a.file_list.len() {
                let specs: Vec<String> = a.file_list[fi].parsed.imports.iter().map(|i| i.module.clone()).collect();
                let mut resolved = Vec::with_capacity(specs.len());
                for spec in specs {
                    resolved.push(a.resolve_module(fi, &spec));
                }
                a.import_targets[fi] = resolved;
            }
        }
        // Resolve every call site into edges, then install them.
        struct PendingEdge {
            caller: Option<DefId>,
            fi: usize,
            line: u32,
            targets: Vec<(DefId, f32)>,
        }
        let mut pending: Vec<PendingEdge> = Vec::new();
        for fi in 0..a.file_list.len() {
            let calls_len = a.file_list[fi].parsed.calls.len();
            for ci in 0..calls_len {
                let call = &a.file_list[fi].parsed.calls[ci];
                let caller = call.caller_def.and_then(|di| a.file_def_ids[fi].get(di).copied());
                let targets = a.resolve_call(fi, call);
                if !targets.is_empty() {
                    pending.push(PendingEdge { caller, fi, line: call.line, targets });
                }
            }
        }
        for e in pending {
            if let Some(caller) = e.caller {
                for (callee, conf) in &e.targets {
                    if *callee == caller {
                        continue;
                    }
                    a.callers_of[*callee].push(CallerRef { caller: Some(caller), fi: e.fi, line: e.line, confidence: *conf });
                    a.calls_from[caller].push(CallEdge { callee: *callee, line: e.line, confidence: *conf });
                }
            } else {
                for (callee, conf) in &e.targets {
                    a.callers_of[*callee].push(CallerRef { caller: None, fi: e.fi, line: e.line, confidence: *conf });
                }
            }
        }
        for v in a.callers_of.iter_mut() {
            v.sort_by(|x, y| {
                (x.caller.unwrap_or(usize::MAX), x.fi, x.line, (x.confidence * 1000.0) as i32)
                    .cmp(&(y.caller.unwrap_or(usize::MAX), y.fi, y.line, (y.confidence * 1000.0) as i32))
            });
            v.dedup_by(|x, y| x.caller == y.caller && x.fi == y.fi && x.line == y.line);
        }
        for v in a.calls_from.iter_mut() {
            v.sort_by(|x, y| (x.callee, x.line, -(x.confidence * 1000.0) as i32).cmp(&(y.callee, y.line, -(y.confidence * 1000.0) as i32)));
            v.dedup_by(|x, y| x.callee == y.callee && x.line == y.line);
        }
        a
    }

    // ---- module resolution ----
    fn resolve_module(&self, from_fi: usize, spec: &str) -> Vec<usize> {
        let lang = self.lang(from_fi);
        let from = self.path(from_fi);
        let mut out: Vec<usize> = Vec::new();
        match lang {
            Lang::JavaScript | Lang::TypeScript => self.resolve_js(from, spec, &mut out),
            Lang::Python => self.resolve_py(from, spec, &mut out),
            Lang::Rust => self.resolve_rust(from, spec, &mut out),
            Lang::Go => self.resolve_go(spec, &mut out),
            Lang::GdScript => self.resolve_gd(from, spec, &mut out),
            Lang::CSharp => self.resolve_cs(spec, &mut out),
            Lang::Java => self.resolve_java(spec, &mut out),
            Lang::Cpp => self.resolve_cpp(from, spec, &mut out),
            Lang::Other => {}
        }
        out.sort_unstable();
        out.dedup();
        out
    }

    fn add_candidate_path(&self, cand: &str, out: &mut Vec<usize>) {
        if let Some(fi) = self.path_idx.get(cand) {
            out.push(*fi);
        }
    }

    fn resolve_js(&self, from: &str, spec: &str, out: &mut Vec<usize>) {
        let exts = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
        let mut bases: Vec<String> = Vec::new();
        if spec.starts_with('.') {
            if let Some(b) = join_rel(dirname(from), spec) {
                bases.push(b);
            }
        } else {
            let cleaned = spec.trim_start_matches("@/").trim_start_matches("~/").trim_start_matches('#');
            bases.push(spec.to_string());
            bases.push(cleaned.to_string());
            bases.push(format!("src/{}", cleaned));
        }
        for b in bases {
            let mut tries: Vec<String> = Vec::new();
            tries.push(b.clone());
            for e in exts {
                tries.push(format!("{}{}", b, e));
            }
            for e in exts {
                tries.push(format!("{}/index{}", b, e));
            }
            // TS ESM style: './foo.js' -> './foo.ts'
            for (from_e, to_es) in [(".js", &[".ts", ".tsx"][..]), (".jsx", &[".tsx"][..]), (".mjs", &[".mts"][..]), (".cjs", &[".cts"][..])] {
                if let Some(stripped) = b.strip_suffix(from_e) {
                    for te in to_es {
                        tries.push(format!("{}{}", stripped, te));
                    }
                }
            }
            for t in tries {
                self.add_candidate_path(&t, out);
            }
        }
    }

    fn py_candidates(&self, base: &str, out: &mut Vec<usize>) -> bool {
        let mut found = false;
        for c in [format!("{}.py", base), format!("{}/__init__.py", base)] {
            if let Some(fi) = self.path_idx.get(&c) {
                out.push(*fi);
                found = true;
            }
        }
        found
    }

    fn resolve_py(&self, from: &str, spec: &str, out: &mut Vec<usize>) {
        let dots = spec.chars().take_while(|c| *c == '.').count();
        let rest = &spec[dots..];
        let rest_path = rest.replace('.', "/");
        if dots > 0 {
            let mut dir = dirname(from).to_string();
            for _ in 1..dots {
                if dir.is_empty() {
                    return;
                }
                dir = dirname(&dir).to_string();
            }
            let base = join_base(&dir, &rest_path);
            if !base.is_empty() && self.py_candidates(&base, out) {
                return;
            }
        } else {
            for prefix in ["", "src/"] {
                let base = join_base(prefix.trim_end_matches('/'), &rest_path);
                if !base.is_empty() && self.py_candidates(&base, out) {
                    return;
                }
            }
        }
        // suffix fallback only when unique
        if rest_path.is_empty() {
            return;
        }
        let mut matches: Vec<usize> = Vec::new();
        let py_suffix = format!("/{}.py", rest_path);
        let py_exact = format!("{}.py", rest_path);
        let init_suffix = format!("/{}/__init__.py", rest_path);
        let init_exact = format!("{}/__init__.py", rest_path);
        for (i, p) in self.paths.iter().enumerate() {
            if p.ends_with(&py_suffix) || p == &py_exact || p.ends_with(&init_suffix) || p == &init_exact {
                matches.push(i);
            }
        }
        if matches.len() == 1 {
            out.extend(matches);
        }
    }

    fn rust_crate_root(&self, from: &str) -> String {
        let mut cur = dirname(from).to_string();
        loop {
            let lib = join_base(&cur, "lib.rs");
            let main = join_base(&cur, "main.rs");
            if self.path_idx.contains_key(&lib) || self.path_idx.contains_key(&main) {
                return cur;
            }
            if cur.is_empty() {
                break;
            }
            cur = dirname(&cur).to_string();
        }
        if self.path_idx.contains_key("src/lib.rs") || self.path_idx.contains_key("src/main.rs") {
            return "src".to_string();
        }
        String::new()
    }

    fn rust_module_dir(&self, from: &str) -> String {
        let dir = dirname(from);
        let file = basename(from);
        if matches!(file, "mod.rs" | "lib.rs" | "main.rs") {
            dir.to_string()
        } else {
            let stem = file.strip_suffix(".rs").unwrap_or(file);
            join_base(dir, stem)
        }
    }

    fn resolve_rust(&self, from: &str, spec: &str, out: &mut Vec<usize>) {
        if let Some(rest) = spec.strip_prefix("mod:") {
            let md = self.rust_module_dir(from);
            for c in [join_base(&md, &format!("{}.rs", rest)), join_base(&md, &format!("{}/mod.rs", rest))] {
                self.add_candidate_path(&c, out);
            }
            return;
        }
        let segs: Vec<&str> = spec.split("::").filter(|s| !s.is_empty()).collect();
        if segs.is_empty() {
            return;
        }
        let crate_root = self.rust_crate_root(from);
        let (base, rest): (String, &[&str]) = match segs[0] {
            "crate" => (crate_root.clone(), &segs[1..]),
            "self" => (self.rust_module_dir(from), &segs[1..]),
            "super" => {
                let mut md = self.rust_module_dir(from);
                let mut k = 0usize;
                while k < segs.len() && segs[k] == "super" {
                    md = dirname(&md).to_string();
                    k += 1;
                }
                (md, &segs[k..])
            }
            _ => (crate_root.clone(), &segs[..]),
        };
        let rel = rest.join("/");
        let mut candidates: Vec<String> = Vec::new();
        if rel.is_empty() {
            candidates.push(join_base(&base, "lib.rs"));
            candidates.push(join_base(&base, "main.rs"));
            candidates.push(join_base(&base, "mod.rs"));
        } else {
            candidates.push(join_base(&base, &format!("{}.rs", rel)));
            candidates.push(join_base(&base, &format!("{}/mod.rs", rel)));
        }
        for c in candidates {
            self.add_candidate_path(&c, out);
        }
        if out.is_empty() && !matches!(segs[0], "crate" | "self" | "super") {
            // 2018-style path relative to current module dir
            let md = self.rust_module_dir(from);
            for c in [join_base(&md, &format!("{}.rs", rel)), join_base(&md, &format!("{}/mod.rs", rel))] {
                self.add_candidate_path(&c, out);
            }
        }
        if out.is_empty() {
            // unique suffix fallback
            let last = rest.last().unwrap_or(&"");
            let tail = format!("{}.rs", last);
            let tail_suffix = format!("/{}", tail);
            let mod_suffix = format!("/{}/mod.rs", last);
            let mut matches = Vec::new();
            for (i, p) in self.paths.iter().enumerate() {
                if p == &tail || p.ends_with(&tail_suffix) || p.ends_with(&mod_suffix) {
                    matches.push(i);
                }
            }
            if matches.len() == 1 {
                out.extend(matches);
            }
        }
    }

    fn resolve_go(&self, spec: &str, out: &mut Vec<usize>) {
        let spec = spec.trim();
        if spec.is_empty() {
            return;
        }
        let mut best: Option<(&str, usize)> = None;
        let mut ties = false;
        for d in self.go_dirs.keys() {
            let d = d.as_str();
            if d.is_empty() {
                continue;
            }
            let matches = spec == d
                || (spec.len() > d.len() + 1
                    && spec.ends_with(d)
                    && spec.as_bytes()[spec.len() - d.len() - 1] == b'/');
            if matches {
                let n = d.bytes().filter(|&b| b == b'/').count() + 1;
                match best {
                    None => {
                        best = Some((d, n));
                        ties = false;
                    }
                    Some((_, bn)) if n > bn => {
                        best = Some((d, n));
                        ties = false;
                    }
                    Some((_, bn)) if n == bn => ties = true,
                    _ => {}
                }
            }
        }
        if let Some((d, _)) = best {
            if !ties {
                if let Some(files) = self.go_dirs.get(d) {
                    out.extend(files.iter().copied());
                }
            }
        }
    }

    fn resolve_gd(&self, _from: &str, spec: &str, out: &mut Vec<usize>) {
        if let Some(rel) = spec.strip_prefix("res://") {
            let cleaned = rel.trim_start_matches("./");
            if let Some(fi) = self.path_idx.get(cleaned) {
                out.push(*fi);
                return;
            }
            let mut matches = Vec::new();
            for (i, p) in self.paths.iter().enumerate() {
                if p == cleaned || p.ends_with(&format!("/{}", cleaned)) {
                    matches.push(i);
                }
            }
            if matches.len() == 1 {
                out.extend(matches);
            }
            return;
        }
        // class_name lookup (precomputed index)
        if let Some(matches) = self.gd_classes.get(spec) {
            if matches.len() == 1 {
                out.extend(matches.iter().copied());
            }
        }
    }

    // ---- C# / Java / C++ module resolution (R02) ----
    fn new_file_namespace(&self, fi: usize) -> Option<String> {
        let p = &self.file_list[fi].parsed;
        match p.lang {
            Lang::Java => p.module_name.clone().filter(|s| !s.is_empty()),
            Lang::CSharp => {
                for d in &p.defs {
                    if d.kind == DefKind::Module && !d.name.is_empty() {
                        return Some(d.name.clone());
                    }
                }
                for d in &p.defs {
                    if d.kind.is_type_like() {
                        if let Some(q) = &d.qual {
                            if !q.is_empty() {
                                return Some(q.clone());
                            }
                        }
                    }
                }
                None
            }
            Lang::Cpp => {
                for d in &p.defs {
                    if d.kind == DefKind::Module && !d.name.is_empty() {
                        return Some(d.name.clone());
                    }
                }
                for d in &p.defs {
                    if let Some(q) = &d.qual {
                        if !q.is_empty() {
                            return Some(q.clone());
                        }
                    }
                }
                None
            }
            _ => None,
        }
    }

    fn resolve_cs(&self, spec: &str, out: &mut Vec<usize>) {
        let spec = spec.trim().trim_start_matches("global::");
        if spec.is_empty() {
            return;
        }
        let mut type_hits = Vec::new();
        let mut ns_hits = Vec::new();
        let mut child_hits = Vec::new();
        let (ns, ty) = match spec.rsplit_once('.') {
            Some((a, b)) => (Some(a), b),
            None => (None, spec),
        };
        for (fi, f) in self.file_list.iter().enumerate() {
            if f.parsed.lang != Lang::CSharp {
                continue;
            }
            let mut type_match = false;
            let mut exact_ns = false;
            let mut child_ns = false;
            for d in &f.parsed.defs {
                if d.kind == DefKind::Module {
                    if d.name == spec {
                        exact_ns = true;
                    } else if d.name.starts_with(&format!("{}.", spec)) {
                        child_ns = true;
                    }
                }
                if d.kind.is_type_like() && !d.is_test && d.name == ty {
                    let q = d.qual.as_deref().unwrap_or("");
                    if let Some(ns) = ns {
                        if q == ns || q.ends_with(&format!(".{}", ns)) || (!q.is_empty() && ns.ends_with(&format!(".{}", q))) {
                            type_match = true;
                        }
                    } else {
                        type_match = true;
                    }
                }
            }
            if type_match {
                type_hits.push(fi);
            }
            if exact_ns {
                ns_hits.push(fi);
            } else if child_ns {
                child_hits.push(fi);
            }
        }
        if !ns_hits.is_empty() {
            out.extend(ns_hits);
            out.extend(child_hits);
            out.extend(type_hits);
        } else {
            out.extend(type_hits);
            out.extend(child_hits);
        }
        out.sort_unstable();
        out.dedup();
    }

    fn resolve_java(&self, spec: &str, out: &mut Vec<usize>) {
        let spec = spec.trim();
        if spec.is_empty() {
            return;
        }
        let mut type_hits = Vec::new();
        let mut pkg_hits = Vec::new();
        let mut fallback = Vec::new();
        let split = spec.rsplit_once('.');
        for (fi, f) in self.file_list.iter().enumerate() {
            if f.parsed.lang != Lang::Java {
                continue;
            }
            let m = f.parsed.module_name.as_deref();
            if m == Some(spec) {
                pkg_hits.push(fi);
            }
            if let Some((pkg, ty)) = split {
                let has_type = f.parsed.defs.iter().any(|d| d.kind.is_type_like() && !d.is_test && d.name == ty);
                if has_type && m == Some(pkg) {
                    type_hits.push(fi);
                } else if has_type && m.map(|x| x.ends_with(pkg) || pkg.ends_with(x)).unwrap_or(false) && m.is_some() {
                    fallback.push(fi);
                }
            }
        }
        if !type_hits.is_empty() {
            out.extend(type_hits);
            out.extend(pkg_hits);
        } else if !pkg_hits.is_empty() {
            out.extend(pkg_hits);
        } else {
            out.extend(fallback);
        }
        out.sort_unstable();
        out.dedup();
    }

    fn resolve_cpp(&self, from: &str, spec: &str, out: &mut Vec<usize>) {
        let spec = spec.trim();
        if spec.is_empty() || spec.starts_with('<') {
            return;
        }
        let norm = spec.replace('\\', "/");
        let norm = norm.trim_start_matches("./");
        if norm.contains("::") {
            let (prefix, last) = match norm.rsplit_once("::") {
                Some(v) => v,
                None => ("", norm),
            };
            let mut type_hits = Vec::new();
            let mut ns_hits = Vec::new();
            for (fi, f) in self.file_list.iter().enumerate() {
                if f.parsed.lang != Lang::Cpp {
                    continue;
                }
                let mut in_ns = false;
                let mut has_type = false;
                for d in &f.parsed.defs {
                    if d.kind == DefKind::Module
                        && (d.name == norm || d.name.starts_with(&format!("{}::", norm)))
                    {
                        ns_hits.push(fi);
                        in_ns = true;
                        break;
                    }
                    if d.kind.is_type_like() && !d.is_test && d.name == last {
                        let q = d.qual.as_deref().unwrap_or("");
                        if q == prefix
                            || q.starts_with(&format!("{}::", prefix))
                            || (!q.is_empty() && q.ends_with(&format!("::{}", prefix)))
                        {
                            has_type = true;
                        }
                    }
                    if let Some(q) = &d.qual {
                        if q == norm || q.starts_with(&format!("{}::", norm)) {
                            in_ns = true;
                        }
                    }
                }
                if has_type {
                    type_hits.push(fi);
                }
                if in_ns {
                    ns_hits.push(fi);
                }
            }
            if !type_hits.is_empty() {
                out.extend(type_hits);
                out.extend(ns_hits);
            } else {
                out.extend(ns_hits);
            }
            out.sort_unstable();
            out.dedup();
            return;
        }
        // Include path.
        let rel = join_rel(dirname(from), norm);
        if let Some(rel) = rel {
            if let Some(fi) = self.path_idx.get(&rel) {
                out.push(*fi);
                return;
            }
        }
        if let Some(fi) = self.path_idx.get(norm) {
            out.push(*fi);
            return;
        }
        let suffix = format!("/{}", norm);
        let matches: Vec<usize> = self
            .paths
            .iter()
            .enumerate()
            .filter(|(_, p)| p.ends_with(&suffix) || p.as_str() == norm)
            .map(|(i, _)| i)
            .collect();
        if matches.len() == 1 {
            out.push(matches[0]);
        }
    }

    // ---- symbol resolution ----
    fn find_symbol(&self, module_files: &[usize], name: &str, depth: u8, visited: &mut HashSet<(usize, String)>) -> Vec<DefId> {
        let mut out: Vec<DefId> = Vec::new();
        if depth > 4 {
            return out;
        }
        for &fi in module_files {
            let key = (fi, name.to_string());
            if !visited.insert(key) {
                continue;
            }
            let f = &self.file_list[fi];
            let mut defs: Vec<DefId> = Vec::new();
            for &id in &self.file_def_ids[fi] {
                let d = self.def(id);
                let qualified_type_ok = d.kind.is_type_like()
                    && matches!(f.parsed.lang, Lang::CSharp | Lang::Java | Lang::Cpp);
                if d.is_test || d.name.contains(' ') || (d.qual.is_some() && !qualified_type_ok) {
                    continue;
                }
                if d.name == name {
                    defs.push(id);
                }
            }
            if name == "default" && defs.is_empty() {
                let mut defaults: Vec<DefId> = Vec::new();
                for &id in &self.file_def_ids[fi] {
                    let d = self.def(id);
                    if !d.is_test && !d.name.contains(' ') && d.is_default_export {
                        defaults.push(id);
                    }
                }
                if defaults.is_empty() {
                    let exported: Vec<DefId> = self.file_def_ids[fi]
                        .iter()
                        .copied()
                        .filter(|id| {
                            let d = self.def(*id);
                            !d.is_test && !d.name.contains(' ') && d.qual.is_none() && d.exported && (d.kind.is_callable() || d.kind.is_type_like())
                        })
                        .collect();
                    if exported.len() == 1 {
                        defaults = exported;
                    }
                }
                defs = defaults;
            }
            if !defs.is_empty() {
                // Prefer callable/type-like over constants/variables when names collide.
                let preferred: Vec<DefId> = defs.iter().copied().filter(|id| {
                    let k = self.def(*id).kind;
                    k.is_callable() || k.is_type_like()
                }).collect();
                out.extend(if preferred.is_empty() { defs } else { preferred });
                continue;
            }
            // Follow re-exports and glob imports (barrels / package __init__).
            if depth < 4 {
                for (ii, imp) in f.parsed.imports.iter().enumerate() {
                    for b in &imp.bindings {
                        let follow = match b.kind {
                            ImportKind::Glob => Some(name.to_string()),
                            ImportKind::Named if b.local == name && !b.original.starts_with("__") => Some(b.original.clone()),
                            ImportKind::Namespace if b.local == name && b.original == "*" => Some(name.to_string()),
                            _ => None,
                        };
                        if let Some(orig) = follow {
                            if orig == name && b.kind == ImportKind::Glob {
                                let targets = self.import_targets.get(fi).and_then(|v| v.get(ii)).cloned().unwrap_or_default();
                                let sub = self.find_symbol(&targets, &orig, depth + 1, visited);
                                out.extend(sub);
                            } else if b.kind != ImportKind::Namespace {
                                let targets = self.import_targets.get(fi).and_then(|v| v.get(ii)).cloned().unwrap_or_default();
                                let sub = self.find_symbol(&targets, &orig, depth + 1, visited);
                                out.extend(sub);
                            }
                        }
                    }
                }
            }
        }
        out.sort_unstable();
        out.dedup();
        out
    }

    fn file_methods(&self, fi: usize, class_opt: Option<&str>, name: &str) -> Vec<DefId> {
        let mut out = Vec::new();
        let lang = self.lang(fi);
        for &id in &self.file_def_ids[fi] {
            let d = self.def(id);
            if d.is_test || d.name != name || !d.kind.is_callable() {
                continue;
            }
            let ok = match class_opt {
                None => true,
                Some(c) => {
                    if d.qual.as_deref() == Some(c) {
                        true
                    } else {
                        lang == Lang::GdScript && d.qual.is_none()
                    }
                }
            };
            if ok {
                out.push(id);
            }
        }
        out
    }

    fn global_methods(&self, class_opt: Option<&str>, name: &str) -> Vec<DefId> {
        let mut out = Vec::new();
        if let Some(ids) = self.methods_by_name.get(name) {
            for &id in ids {
                let d = self.def(id);
                if d.is_test || d.name.contains(' ') {
                    continue;
                }
                if let Some(c) = class_opt {
                    if d.qual.as_deref() != Some(c) {
                        continue;
                    }
                }
                out.push(id);
            }
        }
        out.sort_unstable();
        out.dedup();
        out
    }

    fn base_method(&self, fi: usize, _class: &str, method: &str, depth: u8) -> Option<DefId> {
        if depth == 0 {
            return None;
        }
        if matches!(self.lang(fi), Lang::CSharp | Lang::Java | Lang::Cpp) {
            let bases = self.file_list[fi].parsed.bases.clone();
            for base in bases {
                for (bfi, class_opt) in self.type_targets(fi, &base) {
                    let cname = class_opt.unwrap_or_else(|| base.rsplit("::").next().unwrap_or(&base).rsplit('.').next().unwrap_or(&base).to_string());
                    if let Some(id) = self.file_methods(bfi, Some(&cname), method).first().copied() {
                        return Some(id);
                    }
                    if let Some(id) = self.base_method(bfi, &cname, method, depth - 1) {
                        return Some(id);
                    }
                }
            }
            return None;
        }
        let bases = self.file_list[fi].parsed.bases.clone();
        for base in bases {
            // resolve base to (file, class_name)
            let mut candidates: Vec<(usize, String)> = Vec::new();
            if base.contains('/') || base.starts_with("res://") {
                for ft in self.resolve_module(fi, &base) {
                    let cname = self.file_list[ft].parsed.module_name.clone().unwrap_or_else(|| basename(&base).trim_end_matches(".gd").to_string());
                    candidates.push((ft, cname));
                }
            } else {
                // same-file class
                for &id in &self.file_def_ids[fi] {
                    let d = self.def(id);
                    if d.name == base && d.kind.is_type_like() && d.qual.is_none() {
                        candidates.push((fi, base.clone()));
                        break;
                    }
                }
                // imported binding local == base
                for (ii, imp) in self.file_list[fi].parsed.imports.iter().enumerate() {
                    if imp.bindings.iter().any(|b| b.local == base) {
                        let targets = self.import_targets.get(fi).and_then(|v| v.get(ii)).cloned().unwrap_or_default();
                        if !targets.is_empty() {
                            let syms = self.find_symbol(&targets, &base, 0, &mut HashSet::new());
                            for s in &syms {
                                let sf = self.def_fi(*s);
                                candidates.push((sf, base.clone()));
                            }
                            if syms.is_empty() {
                                for t in targets {
                                    candidates.push((t, base.clone()));
                                }
                            }
                        }
                    }
                }
                if candidates.is_empty() {
                    if let Some(ids) = self.top_defs_by_name.get(&base) {
                        let types: Vec<DefId> = ids.iter().copied().filter(|id| self.def(*id).kind.is_type_like()).collect();
                        if types.len() == 1 {
                            candidates.push((self.def_fi(types[0]), base.clone()));
                        }
                    }
                }
            }
            for (bfi, bclass) in candidates {
                let found = self.file_methods(bfi, Some(&bclass), method);
                if let Some(id) = found.first().copied() {
                    return Some(id);
                }
                if let Some(id) = self.base_method(bfi, &bclass, method, depth - 1) {
                    return Some(id);
                }
            }
        }
        None
    }

    /// Resolve a type/class/script alias name visible from file fi to candidate (file, class qualifier).
    fn type_targets(&self, fi: usize, ty: &str) -> Vec<(usize, Option<String>)> {
        let mut out: Vec<(usize, Option<String>)> = Vec::new();
        let lang = self.lang(fi);
        if matches!(lang, Lang::CSharp | Lang::Java | Lang::Cpp) {
            let (qual, short) = if lang == Lang::Cpp {
                match ty.rsplit_once("::") {
                    Some((a, b)) => (Some(a), b),
                    None => (None, ty),
                }
            } else {
                match ty.rsplit_once('.') {
                    Some((a, b)) => (Some(a), b),
                    None => (None, ty),
                }
            };
            let mut hits: Vec<(usize, Option<String>)> = Vec::new();
            // Local type (may carry namespace qualification in C#/C++).
            for &id in &self.file_def_ids[fi] {
                let d = self.def(id);
                if !d.is_test && d.kind.is_type_like() && d.name == short {
                    hits.push((fi, Some(d.name.clone())));
                }
            }
            // Imported/included targets and their declared types.
            for (ii, _imp) in self.file_list[fi].parsed.imports.iter().enumerate() {
                let targets = match self.import_targets.get(fi).and_then(|v| v.get(ii)) {
                    Some(t) => t.clone(),
                    None => continue,
                };
                for t in targets {
                    for &id in &self.file_def_ids[t] {
                        let d = self.def(id);
                        if !d.is_test && d.kind.is_type_like() && d.name == short {
                            if let Some(q) = qual {
                                let dq = d.qual.as_deref().unwrap_or("");
                                let m = self.file_list[t].parsed.module_name.as_deref().unwrap_or("");
                                let ok = dq == q
                                    || dq.ends_with(&format!("::{}", q))
                                    || dq.ends_with(&format!(".{}", q))
                                    || m == q
                                    || m.ends_with(&format!(".{}", q));
                                if !ok {
                                    continue;
                                }
                            }
                            hits.push((t, Some(d.name.clone())));
                        }
                    }
                }
            }
            // Same namespace / package implicit visibility.
            let cur_ns = self.new_file_namespace(fi);
            if let Some(ns) = &cur_ns {
                for fj in 0..self.file_list.len() {
                    if fj == fi || self.lang(fj) != lang {
                        continue;
                    }
                    let other_ns = self.new_file_namespace(fj);
                    if other_ns.as_deref() != Some(ns.as_str()) {
                        continue;
                    }
                    for &id in &self.file_def_ids[fj] {
                        let d = self.def(id);
                        if !d.is_test && d.kind.is_type_like() && d.name == short {
                            hits.push((fj, Some(d.name.clone())));
                        }
                    }
                }
            }
            // Unique global type by simple name (also handles qualified alias when unique).
            if let Some(ids) = self.type_by_name.get(short) {
                let types: Vec<DefId> = ids
                    .iter()
                    .copied()
                    .filter(|id| self.def(*id).kind.is_type_like() && !self.def(*id).is_test && self.lang(self.def_fi(*id)) == lang)
                    .collect();
                if types.len() == 1 {
                    let d = self.def(types[0]);
                    let q = d.qual.as_deref().unwrap_or("");
                    let qual_ok = match qual {
                        None => true,
                        Some(qq) => q == qq || q.ends_with(&format!("::{}", qq)) || q.ends_with(&format!(".{}", qq)),
                    };
                    if qual_ok {
                        hits.push((self.def_fi(types[0]), Some(d.name.clone())));
                    }
                }
            }
            hits.sort_unstable();
            hits.dedup();
            if !hits.is_empty() {
                return hits;
            }
        }
        // Qualified type such as Go pkg.Type or a namespace-qualified class pkg.Type.
        if let Some((qual, short)) = ty.split_once('.') {
            for (ii, imp) in self.file_list[fi].parsed.imports.iter().enumerate() {
                let targets = match self.import_targets.get(fi).and_then(|v| v.get(ii)) {
                    Some(t) => t.clone(),
                    None => continue,
                };
                for b in &imp.bindings {
                    if !matches!(b.kind, ImportKind::Namespace | ImportKind::Default | ImportKind::Named) {
                        continue;
                    }
                    let effective = if b.local.is_empty() {
                        targets.iter().find_map(|t| self.file_list[*t].parsed.module_name.clone()).unwrap_or_default()
                    } else {
                        b.local.clone()
                    };
                    if effective != qual {
                        continue;
                    }
                    if lang == Lang::Go {
                        for t in &targets {
                            for &id in &self.file_def_ids[*t] {
                                let d = self.def(id);
                                if !d.is_test && d.qual.is_none() && d.kind.is_type_like() && d.name == short {
                                    out.push((*t, Some(short.to_string())));
                                }
                            }
                        }
                    } else {
                        for s in self.find_symbol(&targets, short, 0, &mut HashSet::new()) {
                            let d = self.def(s);
                            if d.kind.is_type_like() {
                                out.push((self.def_fi(s), Some(d.name.clone())));
                            }
                        }
                    }
                }
            }
            if !out.is_empty() {
                out.sort_unstable();
                out.dedup();
                return out;
            }
        }
        // 1. local type definition
        for &id in &self.file_def_ids[fi] {
            let d = self.def(id);
            if !d.is_test && d.qual.is_none() && d.kind.is_type_like() && d.name == ty {
                out.push((fi, Some(ty.to_string())));
            }
        }
        // 2. import bindings naming this type/script
        for (ii, imp) in self.file_list[fi].parsed.imports.iter().enumerate() {
            let targets = match self.import_targets.get(fi).and_then(|v| v.get(ii)) {
                Some(t) => t.clone(),
                None => continue,
            };
            for b in &imp.bindings {
                if b.local != ty || !matches!(b.kind, ImportKind::Named | ImportKind::Default | ImportKind::Namespace) {
                    continue;
                }
                if lang == Lang::GdScript {
                    for t in &targets {
                        out.push((*t, None));
                    }
                    continue;
                }
                if matches!(b.kind, ImportKind::Namespace) {
                    for t in &targets {
                        out.push((*t, Some(ty.to_string())));
                    }
                    continue;
                }
                let orig = if b.original.is_empty() || b.original == "__module__" { ty } else { b.original.as_str() };
                for s in self.find_symbol(&targets, orig, 0, &mut HashSet::new()) {
                    let d = self.def(s);
                    if d.kind.is_type_like() {
                        out.push((self.def_fi(s), Some(d.name.clone())));
                    }
                }
            }
        }
        // 3. GDScript global class_name
        if lang == Lang::GdScript {
            for (i, f) in self.file_list.iter().enumerate() {
                if f.parsed.lang == Lang::GdScript && f.parsed.module_name.as_deref() == Some(ty) {
                    out.push((i, None));
                }
            }
        }
        // 4. unique global type definition
        if let Some(ids) = self.top_defs_by_name.get(ty) {
            let types: Vec<DefId> = ids.iter().copied().filter(|id| self.def(*id).kind.is_type_like() && !self.def(*id).is_test).collect();
            if types.len() == 1 {
                out.push((self.def_fi(types[0]), Some(ty.to_string())));
            }
        }
        out.sort_unstable();
        out.dedup();
        out
    }

    fn resolve_typed_receiver(&self, fi: usize, receiver: &str, segs: &[&str], callee: &str) -> Vec<(DefId, f32)> {
        let mut keys: Vec<String> = vec![receiver.to_string()];
        if let Some(last) = segs.last() {
            if !keys.iter().any(|k| k == last) {
                keys.push((*last).to_string());
            }
        }
        let mut out: Vec<(DefId, f32)> = Vec::new();
        for key in keys {
            let types = match self.typed_vars.get(&(fi, key)) {
                Some(t) => t.clone(),
                None => continue,
            };
            for ty in types {
                for (tf, class_opt) in self.type_targets(fi, &ty) {
                    let found = match &class_opt {
                        Some(c) => self.file_methods(tf, Some(c.as_str()), callee),
                        None => self.file_methods(tf, None, callee),
                    };
                    if let Some(id) = found.first().copied() {
                        out.push((id, 0.90));
                        continue;
                    }
                    if let Some(c) = &class_opt {
                        let gm = self.global_methods(Some(c.as_str()), callee);
                        if gm.len() == 1 {
                            out.push((gm[0], 0.86));
                        }
                    }
                }
            }
            if !out.is_empty() {
                break;
            }
        }
        out.sort_unstable_by_key(|x| (x.0, -(x.1 * 1000.0) as i32));
        out.dedup_by_key(|x| x.0);
        out
    }

    fn prefer_cpp_impl(&self, id: DefId) -> DefId {
        let d = self.def(id);
        if !matches!(self.lang(self.def_fi(id)), Lang::Cpp) {
            return id;
        }
        if !matches!(d.kind, DefKind::Function | DefKind::Method) || d.end_line > d.start_line {
            return id;
        }
        let mut impls: Vec<DefId> = Vec::new();
        for fj in 0..self.file_list.len() {
            if self.lang(fj) != Lang::Cpp {
                continue;
            }
            for &jid in &self.file_def_ids[fj] {
                let e = self.def(jid);
                if e.is_test || e.name != d.name || e.kind != d.kind || e.qual != d.qual {
                    continue;
                }
                if e.end_line > e.start_line {
                    impls.push(jid);
                }
            }
        }
        impls.sort_unstable();
        impls.dedup();
        if impls.len() == 1 {
            impls[0]
        } else {
            id
        }
    }

    fn resolve_call(&self, fi: usize, call: &CallSite) -> Vec<(DefId, f32)> {
        let out = self.resolve_call_raw(fi, call);
        if self.lang(fi) != Lang::Cpp {
            return out;
        }
        out.into_iter().map(|(id, c)| (self.prefer_cpp_impl(id), c)).collect()
    }

    fn resolve_call_raw(&self, fi: usize, call: &CallSite) -> Vec<(DefId, f32)> {
        let mut out: Vec<(DefId, f32)> = Vec::new();
        let f = &self.file_list[fi];
        let decls = &f.parsed;
        let callee = call.callee.as_str();
        let receiver = match &call.receiver {
            None => {
                // 1. same-file top-level definition
                let mut loc: Vec<DefId> = Vec::new();
                for &id in &self.file_def_ids[fi] {
                    let d = self.def(id);
                    if !d.is_test && d.qual.is_none() && d.name == callee && !d.name.contains(' ') {
                        loc.push(id);
                    }
                }
                if !loc.is_empty() {
                    let pref: Vec<DefId> = loc.iter().copied().filter(|id| {
                        let k = self.def(*id).kind;
                        k.is_callable() || k.is_type_like()
                    }).collect();
                    let chosen = if pref.is_empty() { loc } else { pref };
                    out.push((chosen[0], 0.98));
                    return out;
                }
                // 1b. C#/Java/C++: sibling methods, constructors and same-file methods.
                if matches!(decls.lang, Lang::CSharp | Lang::Java | Lang::Cpp) {
                    if let Some(cdi) = call.caller_def {
                        if let Some(cd) = decls.defs.get(cdi) {
                            if let Some(cq) = cd.qual.as_deref() {
                                let loc = self.file_methods(fi, Some(cq), callee);
                                if let Some(id) = loc.first().copied() {
                                    out.push((id, 0.95));
                                    return out;
                                }
                            }
                        }
                    }
                    for &id in &self.file_def_ids[fi] {
                        let d = self.def(id);
                        if !d.is_test && d.kind.is_type_like() && d.name == callee {
                            out.push((id, 0.94));
                            return out;
                        }
                    }
                    let loc_any = self.file_methods(fi, None, callee);
                    if loc_any.len() == 1 {
                        out.push((loc_any[0], 0.88));
                        return out;
                    }
                }
                // 2. imported named/default symbols
                for (ii, imp) in decls.imports.iter().enumerate() {
                    for b in &imp.bindings {
                        if matches!(b.kind, ImportKind::Named | ImportKind::Default) && b.local == callee {
                            let targets = self.import_targets.get(fi).and_then(|v| v.get(ii)).cloned().unwrap_or_default();
                            if targets.is_empty() {
                                continue;
                            }
                            let orig = if b.original.is_empty() || b.original == "__module__" { callee } else { b.original.as_str() };
                            let syms = self.find_symbol(&targets, orig, 0, &mut HashSet::new());
                            for s in syms {
                                out.push((s, 0.95));
                            }
                        }
                    }
                }
                if !out.is_empty() {
                    out.sort_unstable_by_key(|x| x.0);
                    out.dedup_by_key(|x| x.0);
                    return out;
                }
                // 2b. C#/Java/C++: glob/static/namespace imports and same namespace/package files.
                if matches!(decls.lang, Lang::CSharp | Lang::Java | Lang::Cpp) {
                    let mut gl: Vec<(DefId, f32)> = Vec::new();
                    for (ii, imp) in decls.imports.iter().enumerate() {
                        let targets = match self.import_targets.get(fi).and_then(|v| v.get(ii)) {
                            Some(t) => t.clone(),
                            None => continue,
                        };
                        if targets.is_empty() {
                            continue;
                        }
                        for b in &imp.bindings {
                            if matches!(b.kind, ImportKind::Glob) {
                                let static_like = b.original == "static" || decls.lang == Lang::Java;
                                for t in &targets {
                                    for s in self.find_symbol(&[*t], callee, 0, &mut HashSet::new()) {
                                        gl.push((s, 0.93));
                                    }
                                    let class_names: Vec<String> = self.file_def_ids[*t]
                                        .iter()
                                        .filter_map(|&id| {
                                            let d = self.def(id);
                                            if d.kind.is_type_like() && !d.is_test {
                                                Some(d.name.clone())
                                            } else {
                                                None
                                            }
                                        })
                                        .collect();
                                    for cn in class_names {
                                        for m in self.file_methods(*t, Some(&cn), callee) {
                                            gl.push((m, if static_like { 0.90 } else { 0.86 }));
                                        }
                                    }
                                }
                            } else if matches!(b.kind, ImportKind::Named) && b.local == callee {
                                // static method named import (Java import static a.b.C.m / C# using static)
                                let orig = if b.original.is_empty() { callee } else { b.original.as_str() };
                                for t in &targets {
                                    for s in self.find_symbol(&[*t], orig, 0, &mut HashSet::new()) {
                                        gl.push((s, 0.94));
                                    }
                                    let class_names: Vec<String> = self.file_def_ids[*t]
                                        .iter()
                                        .filter_map(|&id| {
                                            let d = self.def(id);
                                            if d.kind.is_type_like() && !d.is_test { Some(d.name.clone()) } else { None }
                                        })
                                        .collect();
                                    for cn in class_names {
                                        for m in self.file_methods(*t, Some(&cn), orig) {
                                            gl.push((m, 0.92));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if gl.is_empty() {
                        // Same namespace (C#) or package (Java) implicit visibility.
                        if let Some(ns) = self.new_file_namespace(fi) {
                            for fj in 0..self.file_list.len() {
                                if fj == fi || self.lang(fj) != decls.lang {
                                    continue;
                                }
                                if self.new_file_namespace(fj).as_deref() != Some(ns.as_str()) {
                                    continue;
                                }
                                for &id in &self.file_def_ids[fj] {
                                    let d = self.def(id);
                                    if d.is_test || d.name.contains(' ') || d.name != callee {
                                        continue;
                                    }
                                    let k = d.kind;
                                    if k.is_callable() || k.is_type_like() {
                                        if d.qual.is_none() || d.kind.is_type_like() {
                                            gl.push((id, 0.88));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if !gl.is_empty() {
                        gl.sort_unstable_by_key(|x| (x.0, -(x.1 * 1000.0) as i32));
                        gl.dedup_by_key(|x| x.0);
                        return gl;
                    }
                }
                // 3. dot imports
                for (ii, imp) in decls.imports.iter().enumerate() {
                    for b in &imp.bindings {
                        if b.kind == ImportKind::Dot {
                            let targets = self.import_targets.get(fi).and_then(|v| v.get(ii)).cloned().unwrap_or_default();
                            for s in self.find_symbol(&targets, callee, 0, &mut HashSet::new()) {
                                out.push((s, 0.94));
                            }
                        }
                    }
                }
                if !out.is_empty() {
                    out.sort_unstable_by_key(|x| x.0);
                    out.dedup_by_key(|x| x.0);
                    return out;
                }
                // 4. Go: same package directory
                if decls.lang == Lang::Go {
                    let dir = dirname(self.path(fi));
                    let mut found: Vec<DefId> = Vec::new();
                    let dir_files: &[usize] = self.go_dirs.get(dir).map(|v| v.as_slice()).unwrap_or(&[]);
                    for &fj in dir_files {
                        if fj == fi {
                            continue;
                        }
                        if self.file_list[fj].parsed.module_name != decls.module_name {
                            continue;
                        }
                        for &id in &self.file_def_ids[fj] {
                            let d = self.def(id);
                            if !d.is_test && d.qual.is_none() && d.kind.is_callable() && d.name == callee {
                                found.push(id);
                            }
                        }
                    }
                    if !found.is_empty() {
                        found.sort_unstable();
                        found.dedup();
                        for id in found {
                            out.push((id, 0.95));
                        }
                        return out;
                    }
                }
                // 5. global unique top-level definition
                let mut cands: Vec<DefId> = Vec::new();
                if let Some(ids) = self.top_defs_by_name.get(callee) {
                    for &id in ids {
                        let d = self.def(id);
                        if !d.is_test && !d.name.contains(' ') {
                            cands.push(id);
                        }
                    }
                }
                let callable: Vec<DefId> = cands.iter().copied().filter(|id| {
                    let k = self.def(*id).kind;
                    k.is_callable() || k.is_type_like()
                }).collect();
                let chosen = if callable.is_empty() { cands } else { callable };
                if chosen.len() == 1 {
                    out.push((chosen[0], 0.72));
                }
                return out;
            }
            Some(rx) => rx,
        };
        let segs = split_chain(receiver);
        if segs.is_empty() {
            return out;
        }
        let first = segs[0];
        let caller_id = call.caller_def.and_then(|di| self.file_def_ids[fi].get(di).copied());
        let caller_qual = caller_id.and_then(|id| self.def(id).qual.clone());

        // C#/Java/C++: base/super dispatch to superclass implementation first.
        if matches!(decls.lang, Lang::CSharp | Lang::Java | Lang::Cpp)
            && matches!(first, "base" | "super")
            && segs.len() == 1
        {
            if let Some(cq) = caller_qual.as_deref() {
                if let Some(id) = self.base_method(fi, cq, callee, 2) {
                    out.push((id, 0.94));
                    return out;
                }
                let gm = self.global_methods(Some(cq), callee);
                if gm.len() == 1 {
                    out.push((gm[0], 0.82));
                    return out;
                }
            }
        }
        // self/this/Self/super
        if matches!(first, "self" | "this" | "Self" | "super") && segs.len() == 1 {
            if decls.lang == Lang::GdScript && caller_qual.is_none() && matches!(first, "self" | "super") {
                if first == "self" {
                    let loc = self.file_methods(fi, None, callee);
                    if let Some(id) = loc.first().copied() {
                        out.push((id, 0.96));
                        return out;
                    }
                }
                if first == "super" {
                    if let Some(base) = decls.bases.first() {
                        for ft in self.resolve_module(fi, base) {
                            let found = self.file_methods(ft, None, callee);
                            if let Some(id) = found.first().copied() {
                                out.push((id, 0.92));
                                return out;
                            }
                        }
                    }
                    let loc = self.file_methods(fi, None, callee);
                    if let Some(id) = loc.first().copied() {
                        out.push((id, 0.85));
                        return out;
                    }
                }
            }
            if let Some(cq) = caller_qual.as_deref() {
                let loc = self.file_methods(fi, Some(cq), callee);
                if let Some(id) = loc.first().copied() {
                    out.push((id, 0.98));
                    return out;
                }
                if let Some(id) = self.base_method(fi, cq, callee, 2) {
                    out.push((id, 0.90));
                    return out;
                }
                let glob = self.global_methods(Some(cq), callee);
                if glob.len() == 1 {
                    out.push((glob[0], 0.82));
                    return out;
                }
            }
            if decls.lang == Lang::GdScript && matches!(first, "self" | "super") {
                let loc = self.file_methods(fi, None, callee);
                if let Some(id) = loc.first().copied() {
                    out.push((id, 0.90));
                    return out;
                }
            }
            if decls.lang == Lang::Rust && matches!(first, "self" | "Self") && segs.len() == 1 {
                if let Some(cq) = caller_qual.as_deref() {
                    let loc = self.file_methods(fi, Some(cq), callee);
                    if let Some(id) = loc.first().copied() {
                        out.push((id, 0.97));
                        return out;
                    }
                    if let Some(id) = self.base_method(fi, cq, callee, 1) {
                        out.push((id, 0.9));
                        return out;
                    }
                }
            }
        }

        // Rust crate/self/super path receiver
        if decls.lang == Lang::Rust && matches!(first, "crate" | "self" | "super") {
            let spec = segs.join("::");
            let targets = self.resolve_module(fi, &spec);
            if !targets.is_empty() {
                let syms = self.find_symbol(&targets, callee, 0, &mut HashSet::new());
                if !syms.is_empty() {
                    for s in syms {
                        out.push((s, 0.94));
                    }
                    return out;
                }
            }
        }

        // imported bindings / namespace aliases
        let mut found: Vec<(DefId, f32)> = Vec::new();
        for (ii, imp) in decls.imports.iter().enumerate() {
            let targets = match self.import_targets.get(fi).and_then(|v| v.get(ii)) {
                Some(t) => t.clone(),
                None => continue,
            };
            if targets.is_empty() {
                continue;
            }
            for b in &imp.bindings {
                if !matches!(b.kind, ImportKind::Namespace | ImportKind::Default | ImportKind::Named) {
                    continue;
                }
                let effective = if b.local.is_empty() {
                    targets.iter().find_map(|t| self.file_list[*t].parsed.module_name.clone()).unwrap_or_default()
                } else {
                    b.local.clone()
                };
                if effective != first {
                    continue;
                }
                if matches!(b.kind, ImportKind::Namespace | ImportKind::Default) {
                    if callee == "new" || callee == "default" {
                        continue;
                    }
                    let full_rx = segs.join(".");
                    let mut module_sets: Vec<Vec<usize>> = Vec::new();
                    if segs.len() == 1 || b.original == full_rx || b.original == "__module__" || b.original == "*" {
                        module_sets.push(targets.clone());
                    }
                    if segs.len() > 1 {
                        let base_spec = if b.original == "*" || b.original.is_empty() || b.original == "__module__" || b.original == full_rx {
                            imp.module.clone()
                        } else {
                            b.original.clone()
                        };
                        let extra = &segs[1..];
                        if !extra.is_empty() {
                            let spec = match decls.lang {
                                Lang::Python => format!("{}.{}", base_spec, extra.join(".")),
                                Lang::Rust => format!("{}::{}", base_spec, extra.join("::")),
                                _ => format!("{}/{}", base_spec, extra.join("/")),
                            };
                            let t2 = self.resolve_module(fi, &spec);
                            if !t2.is_empty() {
                                module_sets.push(t2);
                            }
                        }
                    }
                    for ms in module_sets {
                        for s in self.find_symbol(&ms, callee, 0, &mut HashSet::new()) {
                            found.push((s, 0.94));
                        }
                        if matches!(b.kind, ImportKind::Default) && segs.len() == 1 {
                            for d_id in self.find_symbol(&ms, "default", 0, &mut HashSet::new()) {
                                if self.def(d_id).kind.is_type_like() {
                                    let cname = self.def(d_id).name.clone();
                                    for m in self.file_methods(self.def_fi(d_id), Some(&cname), callee) {
                                        found.push((m, 0.90));
                                    }
                                    let gm = self.global_methods(Some(&cname), callee);
                                    if gm.len() == 1 {
                                        found.push((gm[0], 0.85));
                                    }
                                }
                            }
                        }
                    }
                } else if matches!(b.kind, ImportKind::Named) && segs.len() == 1 {
                    // Imported symbol used as class/namespace.
                    if callee == "new" {
                        continue;
                    }
                    let orig = if b.original.is_empty() || b.original == "__module__" { callee } else { b.original.as_str() };
                    let syms = self.find_symbol(&targets, orig, 0, &mut HashSet::new());
                    for s in &syms {
                        let d = self.def(*s);
                        if d.kind.is_type_like() {
                            for m in self.file_methods(self.def_fi(*s), Some(&d.name), callee) {
                                found.push((m, 0.90));
                            }
                            let gm = self.global_methods(Some(&d.name), callee);
                            if gm.len() == 1 {
                                found.push((gm[0], 0.85));
                            }
                        }
                    }
                    // submodule / namespace path
                    let sep = match decls.lang {
                        Lang::Python => ".",
                        Lang::Rust => "::",
                        _ => "/",
                    };
                    let mod_spec = if imp.module.is_empty() || imp.module.starts_with("mod:") {
                        b.original.clone()
                    } else {
                        format!("{}{}{}", imp.module, sep, b.original)
                    };
                    if !mod_spec.is_empty() && mod_spec != orig {
                        let t2 = self.resolve_module(fi, &mod_spec);
                        if !t2.is_empty() {
                            for s in self.find_symbol(&t2, callee, 0, &mut HashSet::new()) {
                                found.push((s, 0.90));
                            }
                        }
                    }
                }
            }
            if !found.is_empty() {
                break;
            }
        }
        if !found.is_empty() {
            found.sort_unstable_by_key(|x| (x.0, -(x.1 * 1000.0) as i32));
            found.dedup_by_key(|x| x.0);
            return found;
        }

        // C#/Java/C++: Class.Method(), Alias.Method(), ns::func(), Ns.Type.Method()
        if matches!(decls.lang, Lang::CSharp | Lang::Java | Lang::Cpp) {
            let mut cand_types: Vec<(usize, Option<String>)> = self.type_targets(fi, first);
            if let Some(last) = segs.last() {
                if segs.len() > 1 && *last != first {
                    for h in self.type_targets(fi, last) {
                        if !cand_types.contains(&h) {
                            cand_types.push(h);
                        }
                    }
                }
            }
            for (tf, class_opt) in &cand_types {
                let cname = class_opt.clone().unwrap_or_else(|| first.to_string());
                if let Some(id) = self.file_methods(*tf, Some(&cname), callee).first().copied() {
                    out.push((id, 0.92));
                    return out;
                }
                if let Some(id) = self.global_methods(Some(&cname), callee).into_iter().next() {
                    if class_opt.is_some() {
                        out.push((id, 0.86));
                        return out;
                    }
                }
            }
            let spec = if decls.lang == Lang::Cpp {
                segs.join("::")
            } else {
                segs.join(".")
            };
            let targets = self.resolve_module(fi, &spec);
            if !targets.is_empty() {
                let syms = self.find_symbol(&targets, callee, 0, &mut HashSet::new());
                if !syms.is_empty() {
                    for s in syms {
                        out.push((s, 0.90));
                    }
                    return out;
                }
            }
        }
        // Receiver is a typed local variable / field / parameter (var x: T, x = new T()).
        {
            let typed = self.resolve_typed_receiver(fi, receiver, &segs, callee);
            if !typed.is_empty() {
                return typed;
            }
        }
        // Receiver is a local type name
        let mut local_types: Vec<DefId> = Vec::new();
        for &id in &self.file_def_ids[fi] {
            let d = self.def(id);
            if !d.is_test && d.qual.is_none() && d.kind.is_type_like() && d.name == first {
                local_types.push(id);
            }
        }
        for t in local_types {
            let cname = self.def(t).name.clone();
            let loc = self.file_methods(self.def_fi(t), Some(&cname), callee);
            if let Some(id) = loc.first().copied() {
                out.push((id, 0.92));
                return out;
            }
            let gm = self.global_methods(Some(&cname), callee);
            if gm.len() == 1 {
                out.push((gm[0], 0.88));
                return out;
            }
        }
        // Global unique type with that name
        if let Some(ids) = self.top_defs_by_name.get(first) {
            let types: Vec<DefId> = ids.iter().copied().filter(|id| self.def(*id).kind.is_type_like() && !self.def(*id).is_test).collect();
            if types.len() == 1 {
                let cname = self.def(types[0]).name.clone();
                let loc = self.file_methods(self.def_fi(types[0]), Some(&cname), callee);
                if let Some(id) = loc.first().copied() {
                    out.push((id, 0.88));
                    return out;
                }
                let gm = self.global_methods(Some(&cname), callee);
                if gm.len() == 1 {
                    out.push((gm[0], 0.84));
                    return out;
                }
            }
        }
        // GDScript: any script function in the same file (another instance / singleton call)
        if decls.lang == Lang::GdScript {
            let loc = self.file_methods(fi, None, callee);
            if let Some(id) = loc.first().copied() {
                out.push((id, 0.82));
                return out;
            }
        }
        // Go: methods in the same directory/package
        if decls.lang == Lang::Go {
            let dir = dirname(self.path(fi));
            let mut cands: Vec<DefId> = Vec::new();
            let dir_files: &[usize] = self.go_dirs.get(dir).map(|v| v.as_slice()).unwrap_or(&[]);
            for &fj in dir_files {
                for &id in &self.file_def_ids[fj] {
                    let d = self.def(id);
                    if !d.is_test && d.kind == DefKind::Method && d.name == callee {
                        cands.push(id);
                    }
                }
            }
            cands.sort_unstable();
            cands.dedup();
            if cands.len() == 1 {
                out.push((cands[0], 0.84));
                return out;
            } else if cands.len() > 1 {
                // Go convention fallback: a field/variable named after the owner type
                // (budget -> Budget) disambiguates methods with the same name.
                let rx_last = segs.last().copied().unwrap_or("");
                let named: Vec<DefId> = cands
                    .iter()
                    .copied()
                    .filter(|id| {
                        self.def(*id)
                            .qual
                            .as_deref()
                            .map(|q| q.eq_ignore_ascii_case(rx_last))
                            .unwrap_or(false)
                    })
                    .collect();
                if named.len() == 1 {
                    out.push((named[0], 0.86));
                    return out;
                }
            }
        }
        // Unique method with this name across the snapshot (typed receiver heuristic)
        let methods = self.global_methods(None, callee);
        if methods.len() == 1 {
            let m = methods[0];
            let conf = match decls.lang {
                Lang::Rust => 0.68,
                Lang::Go => 0.72,
                Lang::Python => 0.64,
                Lang::GdScript => 0.78,
                _ => 0.60,
            };
            out.push((m, conf));
        } else if methods.len() > 1 {
            // Dynamic receiver: prefer candidates defined in a file this file imports or whose
            // class/type is referenced by a typed variable/parameter here. Only resolve if unique.
            let refs = self.referenced_files(fi);
            let filtered: Vec<DefId> = methods.iter().copied().filter(|id| refs.contains(&self.def_fi(*id))).collect();
            if filtered.len() == 1 {
                out.push((filtered[0], 0.80));
            }
        }
        out
    }

    /// Files whose types/classes are referenced (via imports or typed variables/parameters) by file fi.
    fn referenced_files(&self, fi: usize) -> HashSet<usize> {
        let mut refs: HashSet<usize> = HashSet::new();
        for targets in self.import_targets.get(fi).into_iter().flatten() {
            for t in targets {
                refs.insert(*t);
            }
        }
        let mut types: Vec<String> = Vec::new();
        for ((f, _), list) in &self.typed_vars {
            if *f == fi {
                for t in list {
                    if !types.contains(t) {
                        types.push(t.clone());
                    }
                }
            }
        }
        for b in &self.file_list[fi].parsed.bases {
            if !types.contains(b) {
                types.push(b.clone());
            }
        }
        for ty in types {
            for (tf, _) in self.type_targets(fi, &ty) {
                refs.insert(tf);
            }
        }
        refs
    }

    fn resolve_target(&self, path: &str, symbol: &str) -> TargetRes {
        let fi = match self.path_idx.get(path) {
            Some(f) => *f,
            None => return TargetRes::Unresolved,
        };
        let mut exact_qual = Vec::new();
        let mut simple = Vec::new();
        for &id in &self.file_def_ids[fi] {
            let d = self.def(id);
            if d.is_test && d.name.contains(' ') {
                continue;
            }
            if let Some(q) = &d.qual {
                if symbol == format!("{}.{}", q, d.name) || symbol == format!("{}::{}", q, d.name) {
                    exact_qual.push(id);
                    continue;
                }
            }
            if d.name == symbol {
                simple.push(id);
            }
        }
        let mut picked = if !exact_qual.is_empty() { exact_qual } else { simple };
        if picked.is_empty() {
            return TargetRes::Unresolved;
        }
        let pref: Vec<DefId> = picked.iter().copied().filter(|id| {
            let k = self.def(*id).kind;
            k.is_callable() || k.is_type_like()
        }).collect();
        if !pref.is_empty() {
            picked = pref;
        }
        let non_test: Vec<DefId> = picked.iter().copied().filter(|id| !self.def(*id).is_test).collect();
        if !non_test.is_empty() {
            picked = non_test;
        }
        let mut ambiguous = picked.len() > 1;
        if picked.len() > 1 {
            let top_level: Vec<DefId> = picked.iter().copied().filter(|id| self.def(*id).qual.is_none()).collect();
            if top_level.len() == 1 {
                picked = top_level;
                ambiguous = false;
            }
        }
        picked.sort_by_key(|id| (self.def(*id).start_line, self.def(*id).header_col, *id));
        picked.dedup();
        picked.truncate(4);
        TargetRes::Defs(picked, ambiguous)
    }
}

enum TargetRes {
    Unresolved,
    Defs(Vec<DefId>, bool),
}

// ---------------- candidacy & selection ----------------

#[derive(Clone, Copy, PartialEq)]
enum RangeStyle {
    Seed,
    Test,
    Compact,
    Header,
    Parent,
}

fn range_def(lines: &LineIndex, d: &Def, style: RangeStyle) -> (u32, u32) {
    let max_lines = match style {
        RangeStyle::Seed => 48,
        RangeStyle::Test => 20,
        RangeStyle::Compact => 18,
        RangeStyle::Header => 1,
        RangeStyle::Parent => 8,
    };
    let max_bytes = match style {
        RangeStyle::Seed => 6144,
        RangeStyle::Test => 2400,
        RangeStyle::Compact => 1800,
        RangeStyle::Header => 640,
        RangeStyle::Parent => 1200,
    };
    let start = d.start_line.max(1);
    let max_end = lines.len() as u32;
    let mut end = d.end_line.min(start.saturating_add(max_lines - 1)).min(max_end).max(start);
    while end > start && lines.span_bytes(start, end) > max_bytes {
        end -= 1;
    }
    (start, end)
}

fn line_too_long(lines: &LineIndex, start: u32, end: u32) -> bool {
    let n = lines.len();
    if start == 0 || end < start {
        return true;
    }
    for ln in start..=end.min(n as u32) {
        let idx = (ln - 1) as usize;
        if lines.content_end(idx).saturating_sub(lines.start(idx)) > MAX_RANGE_LINE_BYTES {
            return true;
        }
    }
    end as usize > n
}

fn caller_window(file: &CachedFile, caller: Option<&Def>, call_line: u32) -> (u32, u32) {
    let lines = &file.lines;
    let max_line = lines.len() as u32;
    let mut start = call_line.saturating_sub(1).max(1);
    let mut end = call_line.saturating_add(1).min(max_line);
    // Do not pull a closing multiline-string delimiter line into a call-site window.
    if call_line > 1 {
        let pi = (call_line - 2) as usize;
        if pi < lines.len() {
            let prev = file.text[lines.start(pi)..lines.content_end(pi)].trim();
            if !prev.is_empty() && prev.len() <= 4 && prev.chars().all(|c| c == '"' || c == '\'') {
                start = call_line;
            }
        }
    }
    if let Some(c) = caller {
        start = start.max(c.start_line);
        end = end.min(c.end_line).max(call_line.min(max_line));
    }
    if end < start {
        end = start;
    }
    (start, end)
}

struct Candidate {
    fi: usize,
    start: u32,
    end: u32,
    role: Role,
    score: f32,
    rank_prio: u32,
    seq: u32,
    def: Option<DefId>,
    is_seed: bool,
}

struct CandidateSet {
    map: HashMap<(usize, u32, u32), Candidate>,
    seq: u32,
}

impl CandidateSet {
    fn new() -> Self {
        CandidateSet { map: HashMap::new(), seq: 0 }
    }
    fn offer(&mut self, a: &Analyzer, mut c: Candidate) {
        if c.start < 1 || c.end < c.start {
            return;
        }
        let lines = &a.file_list[c.fi].lines;
        if c.end as usize > lines.len() {
            return;
        }
        if line_too_long(lines, c.start, c.end) {
            return;
        }
        if !c.score.is_finite() {
            return;
        }
        c.score = c.score.clamp(0.0, 1.0);
        self.seq += 1;
        c.seq = self.seq;
        let key = (c.fi, c.start, c.end);
        match self.map.get(&key) {
            Some(old) => {
                let better = (c.score - old.score).abs() > 1e-6 && c.score > old.score
                    || ((c.score - old.score).abs() <= 1e-6 && (role_rank(c.role), c.is_seed, c.rank_prio, c.seq) < (role_rank(old.role), old.is_seed, old.rank_prio, old.seq));
                if better {
                    self.map.insert(key, c);
                }
            }
            None => {
                self.map.insert(key, c);
            }
        }
    }
}

pub fn rank_snapshot(files: &HashMap<String, Arc<CachedFile>>, req: &Request) -> Response {
    let a = Analyzer::build(files);
    rank_with_analyzer(&a, files, req)
}

pub fn rank_with_analyzer(
    a: &Analyzer,
    current_files: &HashMap<String, Arc<CachedFile>>,
    req: &Request,
) -> Response {
    let scorer = TaskScorer::new(&req.task);
    let mut set = CandidateSet::new();

    // ---- resolve seeds ----
    let mut seeds: Vec<(DefId, f32)> = Vec::new(); // (def id, base score)
    // Parallel to seeds: whether the seed came from an explicit user target (must be present)
    // or is only a heuristic secondary seed for a task-only query (may be covered elsewhere).
    let mut seed_required: Vec<bool> = Vec::new();
    let mut any_unresolved = false;
    let mut ambiguous = false;
    if !req.targets.is_empty() {
        let mut seen_targets: HashSet<(String, String)> = HashSet::new();
        for t in &req.targets {
            if !seen_targets.insert((t.path.clone(), t.symbol.clone())) {
                continue;
            }
            match a.resolve_target(&t.path, &t.symbol) {
                TargetRes::Unresolved => any_unresolved = true,
                TargetRes::Defs(ids, is_amb) => {
                    if is_amb {
                        ambiguous = true;
                    }
                    for id in ids {
                        let base = if is_amb { 0.90 } else { 1.0 };
                        if !seeds.iter().any(|(x, _)| *x == id) {
                            seeds.push((id, base));
                            seed_required.push(true);
                        }
                    }
                }
            }
        }
        if seeds.is_empty() {
            return Response::empty_abstained();
        }
    } else {
        if scorer.is_empty() {
            return Response::empty_abstained();
        }
        // Pass 1: raw task match + flat callable bonus picks the primary definition.
        // (raw, exact_name_hits, callable_bonus, def_id) - pure f32, no integer micro-scores.
        let mut base_scores: Vec<(f32, u32, f32, DefId)> = Vec::new();
        for id in 0..a.def_fi.len() {
            let fi = a.def_fi(id);
            let d = a.def(id);
            if d.is_test || d.name.contains(' ') {
                continue;
            }
            let (raw, exact) = scorer.raw(d, a.path(fi));
            if raw <= 0.0 {
                continue;
            }
            // A flat bonus for callables whose name matches a task concept (not per concept, so
            // long helper names like newTokenBucket cannot outrank the class they construct).
            let callable_bonus = if d.kind.is_callable() && exact > 0 { 0.5f32 } else { 0.0 };
            base_scores.push((raw, exact, callable_bonus, id));
        }
        base_scores.sort_by(|x, y| {
            (y.0 + y.2)
                .total_cmp(&(x.0 + x.2))
                .then_with(|| y.0.total_cmp(&x.0))
                .then_with(|| x.3.cmp(&y.3))
        });
        let top_raw = base_scores.first().map(|x| x.0).unwrap_or(0.0);
        // Abstain when no definition matched a task concept by name/qualifier/path with real weight.
        if base_scores.is_empty() || top_raw < 2.4 {
            return Response::empty_abstained();
        }
        let mut best_idx = 0usize;
        if req.targets.is_empty() && req.max_bytes <= 8192 && a.def(base_scores[0].3).kind.is_type_like() {
            let top_fi = a.def_fi(base_scores[0].3);
            let task_lc = req.task.to_lowercase();
            let mut promoted: Option<(usize, usize, f32)> = None;
            for (idx, (raw, exact, bonus, id)) in base_scores.iter().enumerate() {
                let d = a.def(*id);
                if a.def_fi(*id) != top_fi || !d.kind.is_callable() || *exact == 0 {
                    continue;
                }
                let lname = d.name.to_lowercase();
                let Some(pos) = task_lc.find(&lname) else { continue };
                let rank = *raw + *bonus;
                let better = match promoted {
                    None => true,
                    Some((_, bp, br)) => pos < bp || (pos == bp && rank > br),
                };
                if better {
                    promoted = Some((idx, pos, rank));
                }
            }
            if let Some((idx, _, _)) = promoted {
                if base_scores[idx].0 >= 2.4 {
                    best_idx = idx;
                }
            }
        }
        let best_id = base_scores[best_idx].3;
        let best_raw = base_scores[best_idx].0;
        let best_name = a.def(best_id).name.clone();
        let best_fi = a.def_fi(best_id);
        let top_is_type = a.def(best_id).kind.is_type_like();
        // Pass 2: rank secondary candidates, preferring definitions structurally connected to the
        // primary one (direct callers/callees, then same-file siblings) over unrelated name hits.
        let mut scored: Vec<(f32, f32, u32, DefId)> = Vec::new(); // (rank, raw, exact, id)
        for (raw, exact, bonus, id) in &base_scores {
            let d = a.def(*id);
            let mut conn = 0.0f32;
            if *id != best_id {
                if a.callers_of.get(best_id).map(|v| v.iter().any(|c| c.caller == Some(*id))).unwrap_or(false)
                    || a.calls_from.get(best_id).map(|v| v.iter().any(|c| c.callee == *id)).unwrap_or(false)
                {
                    conn = 1.5;
                } else if a.def_fi(*id) == best_fi && d.kind.is_callable() {
                    conn = 0.5;
                }
            }
            scored.push((*raw + *bonus + conn, *raw, *exact, *id));
        }
        scored.sort_by(|x, y| {
            y.0.total_cmp(&x.0)
                .then_with(|| y.1.total_cmp(&x.1))
                .then_with(|| x.3.cmp(&y.3))
        });
        seeds.push((best_id, 0.95));
        seed_required.push(true);
        let max_extra = if top_is_type { 2usize } else { 1usize };
        let mut extra = 0usize;
        for (_, raw, _, id) in scored.iter() {
            if *id == best_id {
                continue;
            }
            if extra >= max_extra {
                break;
            }
            let raw = *raw;
            let d = a.def(*id);
            if !(d.kind.is_callable() || d.kind.is_type_like()) {
                continue; // variables/constants are never extra task-only seeds
            }
            if d.kind.is_type_like() {
                if !(top_is_type && d.name == best_name && a.def_fi(*id) == best_fi) {
                    continue;
                }
            }
            let same_name_other_file = d.name == best_name && a.def_fi(*id) != best_fi;
            if same_name_other_file {
                // A same-name definition in another file only creates genuine ambiguity on a near tie.
                if raw >= best_raw * 0.92 {
                    ambiguous = true;
                }
                continue;
            }
            let min_ratio = if top_is_type {
                // Class/type is the task subject: also pull strongly matching methods of that class.
                if d.qual.as_deref() == Some(best_name.as_str()) { 0.30 } else { continue; }
            } else {
                0.72
            };
            if raw < 2.4 || raw < best_raw * min_ratio {
                continue;
            }
            let rel = (raw / best_raw).clamp(0.0, 1.0);
            seeds.push((*id, 0.58 + 0.31 * rel.min(0.99)));
            seed_required.push(false);
            extra += 1;
        }
    }
    let seed_ids: HashSet<DefId> = seeds.iter().map(|s| s.0).collect();

    // R02: tight-budget requests use compact anchor packing instead of rich context spans.
    // Generous budgets keep the R01 rich-span behaviour (and its exact-span contract tests).
    // With a named symbol and enough space, retain sibling headers for navigation.
    let navigation = !req.targets.is_empty() && req.max_bytes >= 4096 && req.max_ranges >= 6;
    if req.max_bytes <= COMPACT_BUDGET_LIMIT && !navigation {
        return rank_compact(a, current_files, req, &scorer, &seeds, &seed_required, any_unresolved || ambiguous);
    }

    // ---- generate candidates ----
    let mut direct_callers: Vec<DefId> = Vec::new();
    let mut direct_callees: Vec<DefId> = Vec::new();
    for (seed_idx, (seed, base)) in seeds.iter().enumerate() {
        let sf = a.def_fi(*seed);
        let sd = a.def(*seed);
        let slines = &a.file_list[sf].lines;
        // seed definition
        let (ss, se) = range_def(slines, sd, RangeStyle::Seed);
        set.offer(&a, Candidate {
            fi: sf, start: ss, end: se, role: Role::Definition, score: *base,
            rank_prio: seed_idx as u32, seq: 0, def: Some(*seed), is_seed: true,
        });
        // callers & tests
        let mut test_file_seen: HashMap<usize, usize> = HashMap::new();
        for cr in a.callers_of.get(*seed).map(|v| v.as_slice()).unwrap_or(&[]) {
            if let Some(cid) = cr.caller {
                if cid == *seed {
                    continue;
                }
                let cd = a.def(cid);
                let cf = a.def_fi(cid);
                if cd.is_test {
                    let (ts, te) = range_def(&a.file_list[cf].lines, cd, RangeStyle::Test);
                    let seen_n = test_file_seen.entry(cf).or_insert(0);
                    *seen_n += 1;
                    // The first test range per test file is prioritized; further tests stay available
                    // at lower priority if the budget has room.
                    let factor = if *seen_n == 1 { 0.86 } else { 0.46 };
                    set.offer(&a, Candidate {
                        fi: cf, start: ts, end: te, role: Role::Test,
                        score: base * factor * cr.confidence,
                        rank_prio: 1000 + cr.line, seq: 0, def: Some(cid), is_seed: false,
                    });
                } else {
                    let (cs, ce) = caller_window(&a.file_list[cf], Some(cd), cr.line);
                    set.offer(&a, Candidate {
                        fi: cf, start: cs, end: ce, role: Role::Caller,
                        score: base * 0.80 * cr.confidence,
                        rank_prio: 2000 + cr.line, seq: 0, def: Some(cid), is_seed: false,
                    });
                    direct_callers.push(cid);
                }
                // import lines in caller/test file that link the seed
                if cd.is_test {
                    offer_imports_for_link(&a, &mut set, cf, *seed, base * 0.50, 4300 + cr.line);
                } else {
                    offer_imports_for_link(&a, &mut set, cf, *seed, base * 0.57, 4000 + cr.line);
                }
            } else {
                // top-level call line
                set.offer(&a, Candidate {
                    fi: cr.fi, start: cr.line, end: cr.line, role: Role::Related,
                    score: base * 0.34 * cr.confidence,
                    rank_prio: 4500 + cr.line, seq: 0, def: None, is_seed: false,
                });
            }
        }
        // callees
        for ce in a.calls_from.get(*seed).map(|v| v.as_slice()).unwrap_or(&[]) {
            if ce.callee == *seed {
                continue;
            }
            let cd = a.def(ce.callee);
            if cd.is_test {
                continue;
            }
            let cf = a.def_fi(ce.callee);
            let clines = &a.file_list[cf].lines;
            let (cs, ce_line) = range_def(clines, cd, RangeStyle::Compact);
            let boost = 1.0 + 0.10 * scorer.score(cd, a.path(cf));
            set.offer(&a, Candidate {
                fi: cf, start: cs, end: ce_line, role: Role::Callee,
                score: (base * 0.64 * ce.confidence * boost).min(0.78),
                rank_prio: 3000 + ce.line, seq: 0, def: Some(ce.callee), is_seed: false,
            });
            direct_callees.push(ce.callee);
            offer_imports_for_link(&a, &mut set, sf, ce.callee, base * 0.68, 4100 + ce.line);
        }
        // other callees called by direct callers (reading the caller's flow)
        {
            let mut seen_side: HashSet<DefId> = HashSet::new();
            let mut added_side = 0usize;
            let mut callers_sorted = direct_callers.clone();
            callers_sorted.sort_unstable();
            callers_sorted.dedup();
            for cid in callers_sorted {
                if added_side >= 8 {
                    break;
                }
                let cdef = a.def(cid);
                let cfi = a.def_fi(cid);
                for ce in a.calls_from.get(cid).map(|v| v.as_slice()).unwrap_or(&[]) {
                    if ce.callee == *seed || ce.callee == cid || !seen_side.insert(ce.callee) {
                        continue;
                    }
                    let ed = a.def(ce.callee);
                    if ed.is_test || ed.name.contains(' ') {
                        continue;
                    }
                    let (ws, we) = caller_window(&a.file_list[cfi], Some(cdef), ce.line);
                    set.offer(&a, Candidate {
                        fi: cfi, start: ws, end: we, role: Role::Callee,
                        score: base * 0.48 * ce.confidence,
                        rank_prio: 3300 + ce.line, seq: 0, def: Some(ce.callee), is_seed: false,
                    });
                    let efi = a.def_fi(ce.callee);
                    let elines = &a.file_list[efi].lines;
                    let (ds, de) = range_def(elines, ed, RangeStyle::Compact);
                    set.offer(&a, Candidate {
                        fi: efi, start: ds, end: de, role: Role::Callee,
                        score: base * 0.45 * ce.confidence,
                        rank_prio: 3400 + ce.line, seq: 0, def: Some(ce.callee), is_seed: false,
                    });
                    added_side += 1;
                    if added_side >= 8 {
                        break;
                    }
                }
            }
        }
        // imports used by seed itself
        offer_imports_used_by_def(&a, &mut set, sf, sd, *base);

        // parent container (class/struct/trait/interface)
        if let Some(q) = &sd.qual {
            let mut parent: Option<DefId> = None;
            for &id in &a.file_def_ids[sf] {
                let d = a.def(id);
                if d.kind.is_type_like() && d.qual.is_none() && &d.name == q {
                    parent = Some(id);
                    break;
                }
            }
            if let Some(pid) = parent {
                let pd = a.def(pid);
                let plines = &a.file_list[a.def_fi(pid)].lines;
                let (ps, pe) = range_def(plines, pd, RangeStyle::Parent);
                set.offer(&a, Candidate {
                    fi: a.def_fi(pid), start: ps, end: pe, role: Role::Related,
                    score: base * 0.54, rank_prio: 5000, seq: 0, def: Some(pid), is_seed: false,
                });
            }
        }
        // sibling definitions in the same file (same qualifier)
        {
            let mut sibs: Vec<(u32, DefId)> = Vec::new();
            for &id in &a.file_def_ids[sf] {
                if id == *seed {
                    continue;
                }
                let d = a.def(id);
                if d.is_test || d.name.contains(' ') || !d.kind.is_callable() {
                    continue;
                }
                if d.qual != sd.qual {
                    continue;
                }
                let dist = d.header_line.abs_diff(sd.header_line);
                sibs.push((dist, id));
            }
            sibs.sort_by_key(|(dist, id)| (*dist, *id));
            for (dist, id) in sibs.into_iter().take(4) {
                let d = a.def(id);
                let dfi = a.def_fi(id);
                let dlines = &a.file_list[dfi].lines;
                let (ds, de) = range_def(dlines, d, RangeStyle::Header);
                let ts = scorer.score(d, a.path(dfi));
                let closeness = if dist <= 3 { 0.04 } else { 0.0 };
                set.offer(&a, Candidate {
                    fi: dfi, start: ds, end: de, role: Role::Related,
                    score: (base * (0.26 + 0.14 * ts + closeness)).min(0.45),
                    rank_prio: 5200 + dist, seq: 0, def: Some(id), is_seed: false,
                });
            }
        }
    }
    // tests whose body mentions the seed name and whose file imports the seed's file (or is same file)
    if !seed_ids.is_empty() {
        for (seed_idx, (seed, base)) in seeds.iter().enumerate() {
            let sd = a.def(*seed);
            let sf = a.def_fi(*seed);
            let mut added = 0usize;
            for tf in 0..a.file_list.len() {
                if added >= 3 {
                    break;
                }
                let linked = tf == sf
                    || a.import_targets[tf].iter().any(|m| m.contains(&sf))
                    || a.file_list[tf].parsed.imports.iter().any(|imp| imp.module.contains(&sd.name) || imp.module.contains(basename(a.path(sf)).trim_end_matches(extension_of_path(a.path(sf)))));
                if !linked {
                    continue;
                }
                for &id in &a.file_def_ids[tf] {
                    if id == *seed {
                        continue;
                    }
                    let d = a.def(id);
                    if !d.is_test || !d.kind.is_callable() {
                        continue;
                    }
                    // already offered via resolved calls? check by candidate set key range
                    let name_hit = d.words.iter().any(|w| w == &sd.name.to_lowercase()) || d.name.to_lowercase().contains(&sd.name.to_lowercase());
                    if !name_hit {
                        continue;
                    }
                    let tlines = &a.file_list[tf].lines;
                    let (ts, te) = range_def(tlines, d, RangeStyle::Test);
                    // Don't duplicate an already-present candidate with the same range.
                    if set.map.contains_key(&(tf, ts, te)) {
                        continue;
                    }
                    set.offer(&a, Candidate {
                        fi: tf, start: ts, end: te, role: Role::Test,
                        score: base * 0.55,
                        rank_prio: 1100 + seed_idx as u32, seq: 0, def: Some(id), is_seed: false,
                    });
                    added += 1;
                    if added >= 3 {
                        break;
                    }
                }
            }
        }
    }
    // depth 2: callers of direct callers, callees of direct callees
    {
        let mut seen_c: HashSet<DefId> = HashSet::new();
        direct_callers.sort_unstable();
        direct_callers.dedup();
        let mut added = 0usize;
        for cid in &direct_callers {
            if added >= 6 {
                break;
            }
            for cr in a.callers_of.get(*cid).map(|v| v.as_slice()).unwrap_or(&[]) {
                if let Some(c2) = cr.caller {
                    if seed_ids.contains(&c2) || direct_callers.contains(&c2) || !seen_c.insert(c2) {
                        continue;
                    }
                    let cd = a.def(c2);
                    if cd.is_test {
                        continue;
                    }
                    let cf = a.def_fi(c2);
                    let (cs, ce) = caller_window(&a.file_list[cf], Some(cd), cr.line);
                    set.offer(&a, Candidate {
                        fi: cf, start: cs, end: ce, role: Role::Related,
                        score: 0.30 * cr.confidence * seeds.first().map(|s| s.1).unwrap_or(0.8),
                        rank_prio: 6000 + cr.line, seq: 0, def: Some(c2), is_seed: false,
                    });
                    added += 1;
                    if added >= 6 {
                        break;
                    }
                }
            }
        }
        let mut seen_callee: HashSet<DefId> = HashSet::new();
        let mut added2 = 0usize;
        for cid in &direct_callees {
            if added2 >= 6 {
                break;
            }
            for ce in a.calls_from.get(*cid).map(|v| v.as_slice()).unwrap_or(&[]) {
                if seed_ids.contains(&ce.callee) || direct_callees.contains(&ce.callee) || !seen_callee.insert(ce.callee) {
                    continue;
                }
                let cd = a.def(ce.callee);
                if cd.is_test {
                    continue;
                }
                let cf = a.def_fi(ce.callee);
                let clines = &a.file_list[cf].lines;
                let (cs, ce_line) = range_def(clines, cd, RangeStyle::Header);
                set.offer(&a, Candidate {
                    fi: cf, start: cs, end: ce_line, role: Role::Related,
                    score: 0.32 * ce.confidence * seeds.first().map(|s| s.1).unwrap_or(0.8),
                    rank_prio: 6200 + ce.line, seq: 0, def: Some(ce.callee), is_seed: false,
                });
                added2 += 1;
                if added2 >= 6 {
                    break;
                }
            }
        }
    }
    // Task-matched extra definitions (when targets are explicit)
    if !req.targets.is_empty() && !scorer.is_empty() {
        let mut extra: Vec<(i32, DefId)> = Vec::new();
        for id in 0..a.def_fi.len() {
            if seed_ids.contains(&id) {
                continue;
            }
            let fi = a.def_fi(id);
            let d = a.def(id);
            if d.is_test || d.name.contains(' ') || !(d.kind.is_callable() || d.kind.is_type_like()) {
                continue;
            }
            let s = scorer.score(d, a.path(fi));
            if s >= 0.45 {
                extra.push(((s * 1_000_000.0).round() as i32, id));
            }
        }
        extra.sort_by(|x, y| y.0.cmp(&x.0).then(x.1.cmp(&y.1)));
        for (rank, (micro, id)) in extra.into_iter().take(2).enumerate() {
            let s = micro as f32 / 1_000_000.0;
            let d = a.def(id);
            let fi = a.def_fi(id);
            // Never surface a same-name definition from another file as mere related context:
            // unimported duplicates are decoys and must only enter through resolved edges.
            if seeds.iter().any(|(sid, _)| a.def(*sid).name == d.name && a.def_fi(*sid) != fi) {
                continue;
            }
            let lines = &a.file_list[fi].lines;
            let (ds, de) = range_def(lines, d, RangeStyle::Header);
            set.offer(&a, Candidate {
                fi, start: ds, end: de, role: Role::Related,
                score: (0.24 + 0.26 * s).min(0.48), rank_prio: 6500 + rank as u32, seq: 0, def: Some(id), is_seed: false,
            });
        }
    }

    // Optional Git co-change metadata: boost discovered candidates in co-changed files.
    if !req.cochange.is_empty() && !seeds.is_empty() {
        let seed_paths: Vec<String> = seeds.iter().map(|(id, _)| a.path(a.def_fi(*id)).to_string()).collect();
        for c in set.map.values_mut() {
            let p = a.path(c.fi);
            if seed_paths.iter().any(|s| s == p) {
                continue;
            }
            let mut b = 0.0f32;
            for sp in &seed_paths {
                let x = req.cochange.boost(sp, p);
                if x > b {
                    b = x;
                }
            }
            if b > 0.0 {
                c.score = (c.score + 0.45 * b * (1.0 - c.score)).clamp(0.0, 1.0);
            }
        }
    }
    // ---- selection ----
    let mut cands: Vec<Candidate> = set.map.into_values().collect();
    cands.sort_by(|x, y| {
        let xm = (x.score * 1_000_000.0).round() as i64;
        let ym = (y.score * 1_000_000.0).round() as i64;
        ym.cmp(&xm)
            .then(role_rank(x.role).cmp(&role_rank(y.role)))
            .then(x.is_seed.cmp(&y.is_seed).reverse())
            .then(x.rank_prio.cmp(&y.rank_prio))
            .then(a.paths[x.fi].cmp(&a.paths[y.fi]))
            .then(x.start.cmp(&y.start))
            .then(x.end.cmp(&y.end))
            .then(x.seq.cmp(&y.seq))
    });
    let per_file_cap = ((req.max_ranges + 1) / 2).max(1).min(4);
    let nfiles = a.file_list.len();
    let mut intervals: Vec<Vec<(u32, u32)>> = vec![Vec::new(); nfiles];
    let mut file_counts = vec![0usize; nfiles];
    let mut taken = vec![false; cands.len()];
    let mut chosen: Vec<usize> = Vec::new();
    let mut bytes_used = 0usize;
    for pass in 0..2 {
        for (ci, c) in cands.iter().enumerate() {
            if taken[ci] {
                continue;
            }
            if chosen.len() >= req.max_ranges {
                break;
            }
            if pass == 0 && file_counts[c.fi] >= per_file_cap {
                continue;
            }
            let lines = &a.file_list[c.fi].lines;
            if intervals[c.fi].iter().any(|(s, e)| c.start <= *e && *s <= c.end) {
                continue;
            }
            let cost = lines.span_bytes(c.start, c.end);
            if cost == 0 || bytes_used.saturating_add(cost) > req.max_bytes {
                continue;
            }
            taken[ci] = true;
            bytes_used += cost;
            intervals[c.fi].push((c.start, c.end));
            file_counts[c.fi] += 1;
            chosen.push(ci);
        }
    }
    // Output priority order is the global candidate order, regardless of which selection pass
    // (diversity-capped or backfill) admitted a candidate.
    chosen.sort_unstable();
    let selected_seed_count = chosen.iter().filter(|ci| cands[**ci].is_seed).count();
    if !seeds.is_empty() && selected_seed_count == 0 {
        return Response::empty_abstained();
    }
    if chosen.is_empty() {
        return Response::empty_abstained();
    }
    // Only explicit user targets are mandatory; heuristic secondary seeds may legitimately be
    // covered by (or omitted in favour of) another selected range.
    let missing_seed = seeds
        .iter()
        .zip(seed_required.iter())
        .any(|((sid, _), required)| *required && !chosen.iter().any(|ci| cands[*ci].is_seed && cands[*ci].def == Some(*sid)));
    let seed_truncated = seeds
        .iter()
        .zip(seed_required.iter())
        .any(|((sid, _), required)| *required && a.file_list[a.def_fi(*sid)].parsed.truncated);
    let ranges: Vec<OutRange> = chosen
        .iter()
        .map(|ci| {
            let c = &cands[*ci];
            let q = ((c.score.clamp(0.0, 1.0) as f64) * 10000.0).round() / 10000.0;
            OutRange {
                path: a.paths[c.fi].clone(),
                revision: current_files
                    .get(&a.paths[c.fi])
                    .map(|f| f.revision.clone())
                    .unwrap_or_else(|| a.file_list[c.fi].revision.clone()),
                start_line: c.start,
                end_line: c.end,
                role: c.role,
                score: q,
            }
        })
        .collect();
    let abstained = any_unresolved || ambiguous || missing_seed || seed_truncated;
    Response { backend: "rust", ranges, abstained }
}

include!("rank_compact.rs");

fn extension_of_path(path: &str) -> &str {
    let b = basename(path);
    match b.rfind('.') {
        Some(i) if i > 0 => &b[i..],
        _ => "",
    }
}

fn offer_imports_for_link(a: &Analyzer, set: &mut CandidateSet, fi: usize, target_def: DefId, score: f32, prio: u32) {
    let td = a.def(target_def);
    let tfi = a.def_fi(target_def);
    let decls = &a.file_list[fi].parsed;
    if decls.lang == Lang::Rust && tfi == fi {
        // imports in same Rust file may still refer to modules, keep only bindings naming target
    }
    for (ii, imp) in decls.imports.iter().enumerate() {
        let mut relevant = false;
        for b in &imp.bindings {
            if b.local == td.name || b.original == td.name {
                relevant = true;
                break;
            }
            if let Some(q) = &td.qual {
                if b.local == *q || b.original == *q {
                    relevant = true;
                    break;
                }
            }
            if let Some(targets) = a.import_targets.get(fi).and_then(|v| v.get(ii)) {
                if targets.contains(&tfi) && matches!(b.kind, ImportKind::Named | ImportKind::Default | ImportKind::Namespace) {
                    // import of the module that defines the target
                    relevant = true;
                    break;
                }
            }
        }
        if relevant {
            let lines = &a.file_list[fi].lines;
            let start = imp.start_line.max(1);
            let end = imp.end_line.min(start + 11).min(lines.len() as u32).max(start);
            set.offer(a, Candidate {
                fi, start, end, role: Role::Import, score, rank_prio: prio, seq: 0, def: None, is_seed: false,
            });
            break;
        }
    }
}

fn offer_imports_used_by_def(a: &Analyzer, set: &mut CandidateSet, fi: usize, d: &Def, base: f32) {
    let f = &a.file_list[fi];
    let decls = &f.parsed;
    if decls.imports.is_empty() {
        return;
    }
    // Determine which local identifiers the seed's calls use.
    let mut used: HashSet<String> = HashSet::new();
    let Some(di) = f.parsed.defs.iter().position(|x| std::ptr::eq(x, d)) else {
        return;
    };
    for call in &decls.calls {
        if call.caller_def != Some(di) {
            continue;
        }
        used.insert(call.callee.clone());
        if let Some(rx) = &call.receiver {
            for seg in split_chain(rx) {
                used.insert(seg.to_string());
                break;
            }
        }
    }
    if used.is_empty() {
        return;
    }
    let mut offered = 0usize;
    for (ii, imp) in decls.imports.iter().enumerate() {
        let mut names: Vec<String> = Vec::new();
        for b in &imp.bindings {
            let eff = if b.local.is_empty() {
                a.import_targets.get(fi).and_then(|v| v.get(ii)).and_then(|t| t.iter().find_map(|x| a.file_list[*x].parsed.module_name.clone())).unwrap_or_default()
            } else {
                b.local.clone()
            };
            if !eff.is_empty() && used.contains(&eff) {
                names.push(eff);
            }
        }
        if !names.is_empty() {
            let lines = &f.lines;
            let start = imp.start_line.max(1);
            let end = imp.end_line.min(start + 11).min(lines.len() as u32).max(start);
            set.offer(a, Candidate {
                fi, start, end, role: Role::Import, score: (base * 0.68).min(0.72), rank_prio: 4200 + start, seq: 0, def: None, is_seed: false,
            });
            offered += 1;
            if offered >= 2 {
                break;
            }
        }
    }
}
