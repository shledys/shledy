//! R04 works only over explicit host snapshots. No filesystem paths are opened here.
mod context;
mod edits;
mod impact;
mod review;
use r03::{
    engine::{CachedFile, CachedInner},
    model::LineIndex,
    parse::parse_file,
    rank::Analyzer,
};
use serde_json::{json, Value as V};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};

type Result<T> = std::result::Result<T, &'static str>;
type Map = HashMap<String, Arc<CachedFile>>;
type Span = (String, u32, u32);
fn string<'a>(v: &'a V, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|x| !x.is_empty())
        .ok_or("missing string")
}
fn list<'a>(v: &'a V, k: &str) -> Result<&'a Vec<V>> {
    v[k].as_array().ok_or("missing array")
}
fn safe(p: &str) -> bool {
    r03::engine::validate_snapshot_path(p).is_ok()
        && !p.split('/').any(|s| {
            let k = s.to_ascii_lowercase();
            let stem = k.split('.').next().unwrap_or_default();
            matches!(stem, "con" | "prn" | "aux" | "nul" | "conin$" | "conout$")
                || (stem.starts_with("com") || stem.starts_with("lpt"))
                    && stem.len() == 4
                    && stem.as_bytes()[3].is_ascii_digit()
                || k.ends_with(['.', ' '])
                || matches!(
                    k.as_str(),
                    ".git"
                        | "node_modules"
                        | ".ssh"
                        | ".aws"
                        | ".npmrc"
                        | ".netrc"
                        | "credentials"
                        | "credentials.json"
                        | "auth.json"
                )
                || k.starts_with(".env")
                || k.ends_with(".pem")
                || k.ends_with(".key")
                || s.contains(['*', '?', '<', '>', '|', '"'])
        })
}
#[derive(Default)]
pub struct Project {
    files: Map,
    graph: Option<Analyzer>,
    writable: HashSet<String>,
    project: String,
    epoch: u64,
    turn: u64,
    visible: Vec<Span>,
    memory: BTreeMap<String, u16>,
    ready: bool,
}
impl Project {
    pub fn dispatch(&mut self, v: &V) -> Result<V> {
        let op = string(v, "op")?;
        if op == "review027" {
            return review::review(v);
        }
        if op == "reset" {
            let epoch = self.epoch;
            *self = Self::default();
            self.epoch = epoch;
            return Ok(json!(true));
        }
        if op == "sync" {
            self.ready = false;
            self.visible.clear();
            return self.sync(v);
        }
        if !self.ready || v["epoch"].as_u64() != Some(self.epoch) || v["project"] != self.project {
            return Err("stale snapshot");
        }
        match op {
            "plan" => {
                self.visible.clear();
                self.turn += 1;
                self.plan(v)
            }
            "edit" => self.preview(v),
            "impact" => self.impact(v),
            "graph" => self.graph_view(v),
            "remember" => {
                // Only a host-confirmed outcome can update ranking hints.
                if v["verified"] != true {
                    return Err("unverified outcome");
                }
                let paths = list(v, "paths")?;
                if paths.is_empty()
                    || paths
                        .iter()
                        .any(|p| p.as_str().is_none_or(|s| !self.writable.contains(s)))
                {
                    return Err("invalid outcome");
                }
                for p in paths {
                    let n = self.memory.entry(p.as_str().unwrap().into()).or_default();
                    *n = n.saturating_add(1);
                }
                Ok(json!(true))
            }
            "export" => Ok(
                json!({"project":self.project,"entries":self.memory.iter().map(|(p,n)|json!([p,self.files[p].revision,n])).collect::<Vec<_>>()}),
            ),
            _ => Err("unknown operation"),
        }
    }
    fn sync(&mut self, v: &V) -> Result<V> {
        let project = string(v, "project")?;
        if project.len() > 256 || project.chars().any(char::is_control) {
            return Err("invalid project");
        }
        let same = project == self.project;
        let mut next = Map::new();
        let mut seen = HashSet::new();
        let mut bytes = 0;
        let mut reused = 0;
        let sources = list(v, "sources")?;
        if sources.len() > 2048 {
            return Err("too many files");
        }
        for src in sources {
            let p = string(src, "path")?;
            let revision = string(src, "revision")?;
            if !safe(p)
                || !seen.insert(p.to_lowercase())
                || revision.len() > 512
                || revision.chars().any(char::is_control)
            {
                return Err("invalid snapshot");
            }
            let old = self.files.get(p).filter(|f| same && f.revision == revision);
            let file = if let Some(text) = src.get("text") {
                let text = text.as_str().ok_or("invalid source")?;
                if text.len() > 1048576 || text.contains('\0') {
                    return Err("invalid text");
                }
                if let Some(f) = old {
                    if text != f.text {
                        return Err("revision collision");
                    }
                    reused += 1;
                    f.clone()
                } else {
                    Arc::new(CachedFile {
                        revision: revision.into(),
                        inner: Arc::new(CachedInner {
                            lines: LineIndex::new(text),
                            parsed: parse_file(p, text),
                            text: text.into(),
                        }),
                    })
                }
            } else {
                reused += 1;
                old.ok_or("unknown revision")?.clone()
            };
            bytes += file.text.len();
            if bytes > 8388608 {
                return Err("project too large");
            }
            next.insert(p.into(), file);
        }
        let mut writable = HashSet::new();
        for p in list(v, "writable")? {
            let s = p.as_str().ok_or("invalid write permission")?;
            if !next.contains_key(s) {
                return Err("write outside snapshot");
            }
            writable.insert(s.to_owned());
        }
        if !same {
            self.memory.clear()
        }
        self.memory.retain(|p, _| {
            next.get(p)
                .zip(self.files.get(p))
                .is_some_and(|(a, b)| Arc::ptr_eq(a, b))
        });
        if let Some(m) = v.get("memory") {
            if m["project"] == project {
                for row in list(m, "entries")?.iter().take(2048) {
                    if let (Some(p), Some(n)) = (row[0].as_str(), row[2].as_u64()) {
                        if next.get(p).is_some_and(|f| row[1] == f.revision) {
                            self.memory.entry(p.into()).or_insert(n.min(65535) as u16);
                        }
                    }
                }
            }
        }
        if self.graph.is_none() || !same || reused != next.len() || self.files.len() != next.len() {
            self.graph = Some(Analyzer::build(&next))
        }
        self.files = next;
        self.project = project.into();
        self.writable = writable;
        self.epoch += 1;
        self.ready = true;
        Ok(
            json!({"epoch":self.epoch,"reused":reused,"parsed":sources.len()-reused,"bytes":bytes,"remembered":self.memory.len()}),
        )
    }
    fn graph_view(&self, v: &V) -> Result<V> {
        let g = self.graph.as_ref().unwrap();
        let offset = v["offset"].as_u64().unwrap_or(0) as usize;
        let rows = match string(v, "kind")? {
            "definitions" => g
                .definitions()
                .skip(offset)
                .take(512)
                .map(|(id, p, d)| json!([id, p, d.name, d.kind.label(), d.start_line, d.end_line]))
                .collect::<Vec<_>>(),
            "calls" => g
                .resolved_calls()
                .skip(offset)
                .take(512)
                .map(|(a, b, line, confidence)| json!([a, b, line, confidence]))
                .collect(),
            "imports" => g
                .resolved_imports()
                .skip(offset)
                .take(512)
                .map(|(a, b)| json!([a, b]))
                .collect(),
            _ => return Err("unknown graph kind"),
        };
        Ok(json!(rows))
    }
}
