use super::*;
pub(crate) fn requirements(task: &str) -> Vec<V> {
    let clauses = task
        .split(['\n', ';', '。'])
        .map(|s| s.trim_matches(|c: char| c.is_whitespace() || matches!(c, '-' | '*')))
        .filter(|s| !s.is_empty());
    let mut out = Vec::new();
    for s in clauses.take(48) {
        let l = s.to_lowercase();
        let has = |words: &[&str]| words.iter().any(|w| l.contains(w));
        let kind = if has(&[
            "must not",
            "do not",
            "preserve",
            "запрещ",
            "сохрани",
            "не меня",
            "не змін",
        ]) {
            "invariant"
        } else if has(&[
            "error",
            "invalid",
            "empty",
            "ошиб",
            "пуст",
            "помил",
            "abort",
            "timeout",
        ]) {
            "boundary"
        } else {
            "behavior"
        };
        out.push(json!({"kind":kind,"text":s.chars().take(400).collect::<String>(),"status":"unverified"}));
    }
    out
}
impl Project {
    pub(crate) fn impact(&self, v: &V) -> Result<V> {
        let task = string(v, "task")?;
        if task.len() > 65536 {
            return Err("task too long");
        }
        let targets = list(v, "targets")?;
        if targets.is_empty() || targets.len() > 64 {
            return Err("invalid targets");
        }
        let graph = self.graph.as_ref().unwrap();
        let mut distance = HashMap::new();
        for t in targets {
            let p = string(t, "path")?;
            let name = string(t, "symbol")?;
            let mut hits = graph
                .definitions()
                .filter(|(_, path, d)| p == *path && d.name == name);
            let (i, _, _) = hits.next().ok_or("unknown definition")?;
            if hits.next().is_some() {
                return Err("ambiguous symbol");
            }
            distance.insert(i, 0u8);
        }
        for n in 0..3 {
            for (a, b, _, _) in graph.resolved_calls() {
                if distance.get(&b) == Some(&n) {
                    distance.entry(a).or_insert(n + 1);
                }
            }
        }
        let mut reqs = requirements(task);
        let mut impacted = vec![];
        let mut tests = vec![];
        for (i, p, d) in graph.definitions() {
            if let Some(depth) = distance.get(&i) {
                let r = json!({"path":p,"symbol":d.name,"line":d.header_line,"depth":depth});
                if d.is_test {
                    tests.push(r.clone())
                }
                impacted.push(r);
                for q in &mut reqs {
                    if q["text"]
                        .as_str()
                        .unwrap()
                        .split(|c: char| !c.is_alphanumeric() && c != '_')
                        .any(|word| word == d.name)
                    {
                        q["related"] = json!(true);
                    }
                }
                if impacted.len() >= 512 {
                    break;
                }
            }
        }
        Ok(
            json!({"affected":impacted,"truncated":distance.len()>impacted.len(),"tests":tests,"requirements":reqs}),
        )
    }
}
