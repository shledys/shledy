use super::*;
use r03::rank::rank_with_analyzer;
pub(crate) fn slice(f: &CachedFile, a: u32, b: u32) -> &str {
    &f.text[f.lines.start(a as usize - 1)..f.lines.full_end(b as usize - 1)]
}
struct Pack {
    context: String,
    blocks: Vec<V>,
    shown: Vec<Span>,
    covered: Vec<Span>,
    limit: usize,
    cap: usize,
}
impl Pack {
    fn add(&mut self, files: &Map, p: &str, a: u32, b: u32, level: u8, symbol: &str) -> bool {
        if self.blocks.len() >= self.cap {
            return false;
        }
        let f = &files[p];
        if !f.lines.valid_span(a, b) {
            return false;
        }
        if self
            .covered
            .iter()
            .any(|(path, x, y)| path == p && *x <= b && a <= *y)
        {
            return false;
        }
        let body = if level == 0 { symbol } else { slice(f, a, b) };
        let tag = format!("L{} {} {}-{}\n", level, json!(p), a, b);
        if self.context.len() + tag.len() + body.len() + 1 > self.limit {
            return false;
        }
        self.context.push_str(&tag);
        self.context.push_str(body);
        self.context.push('\n');
        self.blocks
            .push(json!({"path":p,"revision":f.revision,"startLine":a,"endLine":b,"level":level}));
        self.covered.push((p.into(), a, b));
        if level == 2 {
            self.shown.push((p.into(), a, b))
        }
        true
    }
}
// When the writable surface exceeds the cap, reserve whole runs around
// identifier matches. Merge adjacent windows before charging their headers.
fn windows(files: &Map, scope: &[&String], task: &str, budget: usize, cap: usize) -> Vec<Span> {
    let mut terms = HashMap::new();
    for s in task.split(|c: char| !c.is_alphanumeric() && c != '_') {
        if s.len() >= 3 && s.len() <= 128 {
            let k = s.to_lowercase();
            if !matches!(
                k.as_str(),
                "the"
                    | "this"
                    | "for"
                    | "and"
                    | "from"
                    | "with"
                    | "return"
                    | "use"
                    | "let"
                    | "def"
                    | "function"
                    | "import"
                    | "class"
                    | "const"
                    | "pub"
                    | "that"
                    | "not"
                    | "var"
                    | "new"
                    | "true"
                    | "false"
            ) {
                *terms.entry(k).or_insert(0usize) += 1;
            }
        }
    }
    let mut queue = vec![];
    for &path in scope {
        let f = &files[path];
        let mut scores = vec![0; f.lines.len()];
        for (i, l) in f.text.lines().enumerate() {
            let mut score = 0;
            for s in l
                .split(|c: char| !c.is_alphanumeric() && c != '_')
                .filter(|s| (3..=128).contains(&s.len()))
            {
                if let Some(n) = terms.get(&s.to_lowercase()) {
                    score += 2 + n.min(&6)
                }
            }
            scores[i] = score.min(90);
        }
        for d in &f.parsed.defs {
            if terms.contains_key(&d.name.to_lowercase()) && d.header_line > 0 {
                if let Some(s) = scores.get_mut(d.header_line as usize - 1) {
                    *s += 50
                }
            }
        }
        for i in (0..scores.len()).step_by(10) {
            let a = i.saturating_sub(4);
            let b = (i + 15).min(scores.len());
            let weight = scores[a..b].iter().sum::<usize>() + if i == 0 { 30 } else { 0 };
            if weight > 0 {
                queue.push((std::cmp::Reverse(weight), path, a as u32 + 1, b as u32))
            }
        }
    }
    queue.sort_unstable();
    let mut grouped: BTreeMap<&String, Vec<(u32, u32)>> = BTreeMap::new();
    let mut left = budget;
    for (_, p, a, b) in queue.into_iter().take(4096) {
        let file = &files[p];
        let runs = grouped.entry(p).or_default();
        let mut lo = a;
        let mut hi = b;
        let mut refund = 0;
        let cost = |x, y| file.lines.span_bytes(x, y) + p.len() + 32;
        for &(x, y) in runs.iter() {
            if x <= b + 1 && y + 1 >= a {
                lo = lo.min(x);
                hi = hi.max(y);
                refund += cost(x, y)
            }
        }
        let size = cost(lo, hi);
        if size > left + refund {
            continue;
        }
        left = left + refund - size;
        runs.retain(|&(x, y)| x > b + 1 || y + 1 < a);
        runs.push((lo, hi));
        if left < 100 {
            break;
        }
    }
    let mut result = vec![];
    for (p, runs) in grouped {
        for (a, b) in runs {
            result.push((p.clone(), a, b))
        }
    }
    result.sort_by_key(|(p, a, b)| std::cmp::Reverse(files[p].lines.span_bytes(*a, *b)));
    result.truncate(cap);
    result
}
impl Project {
    pub(crate) fn plan(&mut self, v: &V) -> Result<V> {
        let mut input = json!({"sources":[],"targets":v["targets"],"task":v["task"],"maxBytes":v["maxBytes"],"maxRanges":v["maxRanges"]});
        if let Some(c) = v.get("cochange") {
            input["cochange"] = c.clone()
        }
        let req = r03::validate_request_value(&input).map_err(|_| "invalid query")?;
        if req
            .targets
            .iter()
            .any(|t| !self.files.contains_key(&t.path))
        {
            return Ok(
                json!({"turn":self.turn,"context":"","blocks":[],"bytes":0,"strategy":"abstain","abstained":true,"unresolved":v["targets"].as_array().unwrap().iter().map(|t|json!([t["path"],t["symbol"]])).collect::<Vec<_>>(),"requirements":crate::impact::requirements(&req.task)}),
            );
        }
        let graph = self.graph.as_ref().unwrap();
        let ranked = rank_with_analyzer(graph, &self.files, &req);
        let mut pack = Pack {
            context: String::new(),
            blocks: vec![],
            shown: vec![],
            covered: vec![],
            limit: req.max_bytes,
            cap: req.max_ranges,
        };
        let mut candidates = vec![];
        for t in req.targets.iter().filter(|_| !ranked.abstained) {
            let f = &self.files[&t.path];
            let mut defs = f
                .parsed
                .defs
                .iter()
                .filter(|d| d.name == t.symbol || d.qualified().as_ref() == Some(&t.symbol));
            if let Some(d) = defs.next() {
                if defs.next().is_none() && !f.parsed.truncated {
                    candidates.push((t.path.clone(), d.start_line, d.end_line));
                }
            }
        }
        let explicit = candidates.len();
        let full_cost: usize = self
            .files
            .iter()
            .map(|(p, f)| f.text.len() + p.len() + 20)
            .sum();
        // A call line alone is often insufficient. Complete small enclosing functions
        // when the marginal cost is cheaper than rediscovery. Retain the original
        // range as fallback if the expanded version would exceed the actual cap.
        for r in &ranked.ranges {
            let f = &self.files[&r.path];
            let enclosing = f
                .parsed
                .defs
                .iter()
                .filter(|d| {
                    d.kind.is_callable()
                        && d.header_line <= r.start_line
                        && r.end_line <= d.end_line
                })
                .min_by_key(|d| d.end_line - d.header_line);
            if let Some(d) = enclosing {
                let extra = f
                    .lines
                    .span_bytes(d.header_line, d.end_line)
                    .saturating_sub(f.lines.span_bytes(r.start_line, r.end_line));
                if extra > 0 && extra <= 384.min(req.max_bytes / 8) && !f.parsed.truncated {
                    candidates.push((r.path.clone(), d.header_line, d.end_line));
                }
            }
            candidates.push((r.path.clone(), r.start_line, r.end_line))
        }
        // A host-specified, narrow edit scope can be cheaper than discovering each
        // declaration again. Never infer an edit scope from model-supplied paths.
        let mut scope: Vec<_> = self
            .writable
            .iter()
            .filter(|p| !self.files[*p].lines.is_empty())
            .collect();
        scope.sort();
        let scope_bytes: usize = scope
            .iter()
            .map(|p| self.files[*p].text.len() + json!(p).to_string().len() + 32)
            .sum();
        let scoped = req.targets.is_empty()
            && v["scopeHint"] == "bounded"
            && !scope.is_empty()
            && scope.len() <= 8
            && scope.len() <= pack.cap
            && scope_bytes <= pack.limit;
        let windowed = !scoped
            && req.targets.is_empty()
            && v["scopeHint"] == "bounded"
            && !scope.is_empty()
            && scope.len() <= 8
            && scope_bytes > pack.limit;
        if windowed {
            for (p, a, b) in windows(
                &self.files,
                &scope,
                &req.task,
                pack.limit * 95 / 100,
                pack.cap,
            ) {
                pack.add(&self.files, &p, a, b, 2, "");
            }
        }
        if scoped {
            for p in scope {
                pack.add(&self.files, p, 1, self.files[p].lines.len() as u32, 2, "");
            }
            pack.limit = pack.limit.min(pack.context.len() + 6000);
        }
        let mut gaps = 0;
        let mut tight = 0;
        for (i, (p, a, b)) in candidates.iter().enumerate() {
            if !pack.add(&self.files, p, *a, *b, 2, "")
                && !pack
                    .shown
                    .iter()
                    .any(|(s, x, y)| s == p && x <= a && y >= b)
            {
                if i < explicit {
                    gaps += 1
                } else {
                    tight += 1
                }
            }
        }
        // Keep graph neighbours as signatures or navigation hints when a body would
        // crowd out a required dependency. No navigation hint grants edit authority.
        let mut near = HashSet::new();
        let mut roots = HashSet::new();
        for (id, p, d) in graph.definitions() {
            if pack
                .shown
                .iter()
                .any(|(q, a, b)| p == q && *a <= d.header_line && *b >= d.header_line)
            {
                roots.insert(id);
            }
        }
        for (a, b, _, _) in graph.resolved_calls() {
            if roots.contains(&a) {
                near.insert(b);
            }
            if roots.contains(&b) {
                near.insert(a);
            }
        }
        let mut related: Vec<_> = graph
            .definitions()
            .filter(|(i, _, _)| near.contains(i) && !roots.contains(i))
            .collect();
        related.sort_by_key(|(_, p, d)| {
            (
                std::cmp::Reverse(self.memory.get(*p).copied().unwrap_or(0)),
                !d.is_test,
                *p,
                d.header_line,
            )
        });
        for (_, p, d) in related {
            if !pack.add(&self.files, p, d.header_line, d.header_line, 1, "") {
                pack.add(&self.files, p, d.header_line, d.header_line, 0, &d.name);
            }
        }
        // Compare UTF-8 transfer with a penalty for likely follow-up requests.
        let missing = if ranked.abstained && explicit == 0 {
            0
        } else {
            req.targets.len() - explicit + gaps
        };
        let penalty = missing.saturating_mul(2200) + tight * 350;
        let projected = pack.context.len() + penalty;
        let mut strategy = if scoped {
            "bounded-scope"
        } else if windowed {
            "windows"
        } else {
            "linked"
        };
        if !pack.blocks.is_empty()
            && !ranked.abstained
            && self
                .files
                .keys()
                .all(|p| self.writable.contains(p) || pack.shown.iter().any(|(s, _, _)| p == s))
            && self.files.len() <= pack.cap
            && full_cost <= pack.limit
            && full_cost <= projected + 96
        {
            let mut all = Pack {
                context: String::new(),
                blocks: vec![],
                shown: vec![],
                covered: vec![],
                limit: req.max_bytes,
                cap: req.max_ranges,
            };
            let mut paths: Vec<_> = self.files.keys().collect();
            paths.sort();
            if paths
                .into_iter()
                .all(|p| all.add(&self.files, p, 1, self.files[p].lines.len() as u32, 2, ""))
            {
                pack = all;
                strategy = "whole";
            }
        }
        self.visible = pack.shown;
        if self.visible.is_empty() {
            strategy = "abstain"
        }
        let unresolved: Vec<_> =
            req.targets
                .iter()
                .filter(|t| {
                    let f = &self.files[&t.path];
                    let mut matches = f.parsed.defs.iter().filter(|d| {
                        d.name == t.symbol || d.qualified().as_ref() == Some(&t.symbol)
                    });
                    let d = matches.next();
                    matches.next().is_some()
                        || f.parsed.truncated
                        || !d.is_some_and(|d| {
                            self.visible.iter().any(|(p, a, b)| {
                                p == &t.path && *a <= d.start_line && *b >= d.end_line
                            })
                        })
                })
                .map(|t| json!([t.path, t.symbol]))
                .collect();
        Ok(
            json!({"turn":self.turn,"context":pack.context,"blocks":pack.blocks,"bytes":pack.context.len(),"strategy":strategy,"abstained":(!scoped&&ranked.abstained)||self.visible.is_empty()||!unresolved.is_empty(),
 "estimate":{"fullBytes":full_cost,"linkedWithFollowupBytes":projected,"dropped":tight},"unresolved":unresolved,
 "requirements":crate::impact::requirements(&req.task)}),
        )
    }
}
