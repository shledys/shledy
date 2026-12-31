//! Optional Git co-change metadata graph (R03).
//!
//! The caller may pass a bounded list of path pairs that historically changed
//! together in Git. The engine never reads Git or the filesystem itself.
//!
//! # Input contract
//!
//! `CoChangeGraph::from_json` accepts:
//! - `None` or JSON `null` → an empty graph.
//! - A JSON array of at most `MAX_COCHANGE_EDGES` (4096) objects. Every entry
//!   (including duplicates and ignored self edges) counts toward this limit.
//!   Each object must contain exactly `a` (string), `b` (string) and optionally
//!   `weight` (finite number, default `1.0`); unknown or missing keys are
//!   rejected.
//!
//! Paths are normalized relative POSIX-style paths: non-empty, at most
//! `MAX_COCHANGE_PATH_BYTES` (1024) UTF-8 bytes, no leading/trailing
//! whitespace, not absolute, no backslash, no colon, no control characters,
//! and no empty, `.`, or `..` path segments. Other UTF-8 characters
//! (including internal spaces and non-ASCII letters) are allowed.
//!
//! Weights must be finite, strictly positive and at most
//! `MAX_COCHANGE_WEIGHT` (1,000,000). Positive subnormal weights that would
//! round to zero in `f32` are clamped to the smallest positive normal `f32`.
//!
//! # Graph semantics
//!
//! Edges are undirected (symmetric adjacency). Self edges (`a == b`) are
//! validated and then ignored. Duplicate edges — in either direction — keep
//! the **maximum** weight of all occurrences; the result is independent of
//! input order. `edges_count` counts unique undirected edges (self edges and
//! duplicate occurrences are not counted).
//!
//! # Boost formula
//!
//! For an existing non-self edge with weight `w`, both endpoints receive
//!
//! ```text
//! boost = 0.6 * (w / (w + 1.0))
//! ```
//!
//! computed in `f32` and clamped to `(0, 0.75]`. For valid weights
//! `0 < w <= 1,000,000`, the unclamped value lies in `(0, 0.6)`, approaches
//! `0.6` asymptotically and is strictly increasing in `w`. Missing or self
//! pairs return `0.0`.
use std::collections::HashMap;

/// Maximum number of edge objects accepted in the input array.
pub const MAX_COCHANGE_EDGES: usize = 4096;
/// Maximum UTF-8 byte length of a co-change path.
pub const MAX_COCHANGE_PATH_BYTES: usize = 1024;
/// Maximum accepted edge weight (inclusive).
pub const MAX_COCHANGE_WEIGHT: f64 = 1_000_000.0;
/// Scale factor of the boost curve.
const BOOST_SCALE: f32 = 0.6;
/// Hard upper bound of the boost range.
const BOOST_MAX: f32 = 0.75;

/// Symmetric co-change graph with deterministic, sorted neighbor queries.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CoChangeGraph {
    /// path -> neighbor path -> max weight. Always symmetric and contains no
    /// self edges or zero/negative weights.
    adj: HashMap<String, HashMap<String, f32>>,
    /// Number of unique undirected edges.
    edge_count: usize,
}

impl CoChangeGraph {
    /// Parse and validate the optional `cochange` request value.
    pub fn from_json(value: Option<&serde_json::Value>) -> Result<Self, String> {
        let mut graph = CoChangeGraph::default();
        let value = match value {
            None | Some(serde_json::Value::Null) => return Ok(graph),
            Some(v) => v,
        };
        let items = value.as_array().ok_or_else(|| {
            "cochange: expected null or an array of {a, b, weight?} objects".to_string()
        })?;
        if items.len() > MAX_COCHANGE_EDGES {
            return Err(format!(
                "cochange: too many edges ({} > limit {})",
                items.len(),
                MAX_COCHANGE_EDGES
            ));
        }

        for (idx, item) in items.iter().enumerate() {
            let obj = item.as_object().ok_or_else(|| {
                format!("cochange: edge[{idx}] must be an object with a, b and optional weight")
            })?;
            for key in obj.keys() {
                if key != "a" && key != "b" && key != "weight" {
                    return Err(format!(
                        "cochange: edge[{idx}] has unknown key {key:?} (expected only a, b, weight)"
                    ));
                }
            }
            let a_raw = obj
                .get("a")
                .ok_or_else(|| format!("cochange: edge[{idx}] is missing required key \"a\""))?;
            let b_raw = obj
                .get("b")
                .ok_or_else(|| format!("cochange: edge[{idx}] is missing required key \"b\""))?;
            let a = a_raw.as_str().ok_or_else(|| {
                format!("cochange: edge[{idx}].a must be a string path")
            })?;
            let b = b_raw.as_str().ok_or_else(|| {
                format!("cochange: edge[{idx}].b must be a string path")
            })?;
            validate_path(a, idx, "a")?;
            validate_path(b, idx, "b")?;

            let mut weight = 1.0_f64;
            if let Some(w_raw) = obj.get("weight") {
                let number = w_raw.as_f64().ok_or_else(|| {
                    format!("cochange: edge[{idx}].weight must be a finite number")
                })?;
                if !number.is_finite() {
                    return Err(format!(
                        "cochange: edge[{idx}].weight must be finite (got {number})"
                    ));
                }
                if number <= 0.0 {
                    return Err(format!(
                        "cochange: edge[{idx}].weight must be positive (got {number})"
                    ));
                }
                if number > MAX_COCHANGE_WEIGHT {
                    return Err(format!(
                        "cochange: edge[{idx}].weight {number} exceeds maximum {MAX_COCHANGE_WEIGHT}"
                    ));
                }
                weight = number;
            }

            // Validate everything first, then drop self edges.
            if a == b {
                continue;
            }
            // Keep positive weights representable in f32; sub-f32 positives are
            // clamped to the smallest positive normal value so boost stays > 0.
            let w = (weight as f32).max(f32::MIN_POSITIVE);
            graph.insert_undirected(a, b, w);
        }
        Ok(graph)
    }

    /// True when the graph has no edges (self edges are ignored).
    pub fn is_empty(&self) -> bool {
        self.edge_count == 0
    }

    /// Number of unique undirected edges (duplicates and self edges excluded).
    pub fn edges_count(&self) -> usize {
        self.edge_count
    }

    /// Co-change boost for `from_path` → `candidate_path`.
    ///
    /// Returns `0.0` for identical paths, missing paths or pairs without an
    /// edge; otherwise returns `0.6 * (w / (w + 1.0))` for the maximum edge
    /// weight `w`, clamped to `(0, 0.75]`.
    pub fn boost(&self, from_path: &str, candidate_path: &str) -> f32 {
        if from_path == candidate_path {
            return 0.0;
        }
        match self.adj.get(from_path).and_then(|m| m.get(candidate_path)) {
            Some(&w) => boost_from_weight(w),
            None => 0.0,
        }
    }

    /// All neighbors of `path` with their boost, sorted by boost descending
    /// and then by path ascending (Rust `String` byte order). Unknown paths
    /// return an empty vector.
    pub fn neighbors(&self, path: &str) -> Vec<(String, f32)> {
        let Some(map) = self.adj.get(path) else {
            return Vec::new();
        };
        let mut out: Vec<(String, f32)> = map
            .iter()
            .map(|(neighbor, &w)| (neighbor.clone(), boost_from_weight(w)))
            .collect();
        out.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        out
    }

    fn insert_undirected(&mut self, a: &str, b: &str, weight: f32) {
        let added = upsert(&mut self.adj, a, b, weight);
        let _ = upsert(&mut self.adj, b, a, weight);
        if added {
            self.edge_count += 1;
        }
    }
}

/// Insert/update one directed adjacency entry, returning true when the pair
/// did not exist before. Existing weights keep the maximum value.
fn upsert(
    adj: &mut HashMap<String, HashMap<String, f32>>,
    from: &str,
    to: &str,
    weight: f32,
) -> bool {
    let map = adj.entry(from.to_owned()).or_default();
    match map.get_mut(to) {
        Some(existing) => {
            if weight > *existing {
                *existing = weight;
            }
            false
        }
        None => {
            map.insert(to.to_owned(), weight);
            true
        }
    }
}

fn boost_from_weight(weight: f32) -> f32 {
    let raw = BOOST_SCALE * (weight / (weight + 1.0));
    // Defensive clamp: valid weights make raw lie in (0, 0.6), but the API
    // contract promises (0, 0.75] for every positive edge.
    raw.min(BOOST_MAX).max(f32::MIN_POSITIVE)
}

fn validate_path(path: &str, idx: usize, field: &str) -> Result<(), String> {
    let ctx = || format!("cochange: edge[{idx}].{field}");
    if path.is_empty() {
        return Err(format!("{} path must not be empty", ctx()));
    }
    if path.len() > MAX_COCHANGE_PATH_BYTES {
        return Err(format!(
            "{} path is too long ({} bytes > limit {})",
            ctx(),
            path.len(),
            MAX_COCHANGE_PATH_BYTES
        ));
    }
    if path.trim() != path {
        return Err(format!(
            "{} path must not have leading/trailing whitespace",
            ctx()
        ));
    }
    if path.contains('\\') {
        return Err(format!(
            "{} path must use forward slashes (backslash is not allowed)",
            ctx()
        ));
    }
    if path.contains(':') {
        return Err(format!("{} path must not contain a colon", ctx()));
    }
    if path.starts_with('/') {
        return Err(format!("{} path must be a relative path, not absolute", ctx()));
    }
    if path.chars().any(|c| c.is_control()) {
        return Err(format!("{} path must not contain control characters", ctx()));
    }
    for segment in path.split('/') {
        if segment.is_empty() {
            return Err(format!("{} path must not contain empty segments", ctx()));
        }
        if segment == "." || segment == ".." {
            return Err(format!("{} path must not contain '.' or '..' segments", ctx()));
        }
    }
    Ok(())
}
