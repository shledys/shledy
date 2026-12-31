// Compact, budget-aware graph packing for R03.
// Included from rank.rs so it can reuse Analyzer, call graph and seed resolution.

include!("rank_refs.rs");

const COMPACT_BUDGET_LIMIT: usize = 8192;
const CW_SEED_DEF: f32 = 1.00;
const CW_INTERNAL_CALL: f32 = 0.40;
const CW_CALLEE_DEF: f32 = 0.85;
const CW_CALLER: f32 = 0.80;
const CW_CALLER_EXTRA_CALL: f32 = 0.24;
const CW_TEST: f32 = 0.92;
const CW_TEST_LINKED: f32 = 0.80;
const CW_IMPORT_SEED: f32 = 0.45;
const CW_IMPORT_LINK: f32 = 0.28;
const CW_SIBLING: f32 = 0.28;
const CW_SIBLING_WEAK: f32 = 0.22;
const CW_PARENT: f32 = 0.10;
const CW_DEPTH2_CALLER: f32 = 0.48;
const CW_DEPTH2_CALLEE: f32 = 0.38;
const CW_DEPTH2_CALLSITE: f32 = 0.38;
const CW_SIDE_CALLEE: f32 = 0.20;
const CW_CALLER_HEADER: f32 = 0.21;
const CW_SIDE_OWNED: f32 = 0.28;
const CW_TOP_CALL: f32 = 0.22;
const CW_TASK_EXTRA: f32 = 0.23;
const CW_BARREL_IMPORT: f32 = 0.42;
const CW_IMPORTED_REF: f32 = 0.50;
fn c_high_k_tune(atoms: &mut [CAtom]) {
    for at in atoms.iter_mut() {
        match at.role {
            Role::Import => {
                if at.rank < 4200 {
                    at.weight *= 0.34 / 0.28;
                }
            }
            Role::Callee => {
                if at.rank >= 2600 && at.rank < 2700 {
                    at.weight *= 0.28 / 0.24;
                }
            }
            Role::Related => {
                if at.rank >= 2700 && at.rank < 3000 {
                    at.weight *= 0.28 / 0.21;
                } else if at.rank >= 6500 {
                    at.weight *= 0.28 / 0.23;
                }
            }
            _ => {}
        }
    }
}

fn c_apply_cochange(a: &Analyzer, req: &Request, seeds: &[(DefId, f32)], atoms: &mut Vec<CAtom>) {
    if req.cochange.is_empty() || seeds.is_empty() {
        return;
    }
    let mut seed_paths: Vec<&str> = Vec::new();
    for (id, _) in seeds {
        let p = a.path(a.def_fi(*id));
        if !seed_paths.contains(&p) {
            seed_paths.push(p);
        }
    }
    let mut boosts: Vec<(usize, f32)> = Vec::new();
    for (fi, p) in a.paths.iter().enumerate() {
        if seed_paths.contains(&p.as_str()) {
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
            boosts.push((fi, b));
        }
    }
    if boosts.is_empty() {
        return;
    }
    for at in atoms.iter_mut() {
        if let Some((_, b)) = boosts.iter().find(|(fi, _)| *fi == at.fi) {
            at.weight = at.weight * (1.0 + 1.1 * *b) + 60.0 * *b * *b;
            if at.rank >= 900_000 && at.rank < 1_000_000 {
                // Co-change points at this test file: prefer its invocation line over the declaration.
                at.weight += 70.0 * *b;
            }
            at.score = (at.score + 0.45 * *b * (1.0 - at.score)).clamp(0.0, 1.0);
        }
    }
    let mut names: Vec<String> = Vec::new();
    for (id, _) in seeds {
        let n = a.def(*id).name.to_lowercase();
        if n.len() > 2 && !names.contains(&n) {
            names.push(n);
        }
        if let Some(edges) = a.calls_from.get(*id) {
            for e in edges {
                let cn = a.def(e.callee).name.to_lowercase();
                if cn.len() > 2 && !names.contains(&cn) {
                    names.push(cn);
                }
            }
        }
        let sfi = a.def_fi(*id);
        for imp in &a.file_list[sfi].parsed.imports {
            for b in &imp.bindings {
                for cand in [b.local.as_str(), b.original.as_str()] {
                    let n = cand.to_lowercase();
                    if n.len() > 2 && n != "__module__" && !names.contains(&n) {
                        names.push(n);
                    }
                }
            }
        }
    }
    boosts.sort_by(|x, y| y.1.total_cmp(&x.1).then(a.paths[x.0].cmp(&a.paths[y.0])));
    let mut injected = 0usize;
    for (fi, b) in boosts {
        if injected >= 8 {
            break;
        }
        if atoms.iter().any(|x| x.fi == fi) {
            continue;
        }
        let mut best: Option<(DefId, f32)> = None;
        for &id in &a.file_def_ids[fi] {
            let d = a.def(id);
            if d.name.is_empty() || d.name.contains(' ') {
                continue;
            }
            let lname = d.name.to_lowercase();
            let mut sc = 0.10f32;
            if names.iter().any(|n| lname == *n) {
                sc = 1.0;
            } else if names.iter().any(|n| lname.contains(n.as_str()) || n.contains(&lname)) {
                sc = 0.65;
            } else if d.words.iter().any(|w| names.contains(w)) {
                sc = 0.50;
            }
            if d.is_test && sc >= 0.5 {
                sc += 0.05;
            }
            if sc > 0.5 && best.map(|(_, bs)| sc > bs).unwrap_or(true) {
                best = Some((id, sc));
            }
        }
        if let Some((id, _)) = best {
            let d = a.def(id);
            let ln = d.start_line.max(1);
            let w = (0.35 + 0.85 * b) * c_line_bytes(a, fi, ln) + 60.0 * b * b;
            c_push_atom(a, atoms, CAtom {
                fi, start: ln, end: ln,
                role: if d.is_test { Role::Test } else { Role::Related },
                weight: w,
                score: (0.38 + 0.5 * b).min(0.80),
                rank: 7000 + ln,
                is_seed: false,
                mergeable: true,
            });
            injected += 1;
        }
    }
}

const CW_HULL_CAP_BYTES: usize = 2200;

/// Byte penalty per returned byte. Tight range limits (<=3) need aggressive packing even across
/// small gaps; larger limits prefer compact atomic ranges so extra context bytes stay small.
fn c_lambda(max_ranges: usize) -> f64 {
    if max_ranges <= 3 { 0.015 } else if max_ranges == 4 { 0.08 } else { 0.26 }
}

#[derive(Clone)]
struct CAtom {
    fi: usize,
    start: u32,
    end: u32,
    role: Role,
    weight: f32,
    score: f32,
    rank: u32,
    is_seed: bool,
    mergeable: bool,
}

#[derive(Clone)]
struct CCand {
    fi: usize,
    start: u32,
    end: u32,
    role: Role,
    weight: f32,
    score: f32,
    rank: u32,
    is_seed: bool,
    cost: usize,
}

#[derive(Clone)]
struct LocalOpt {
    count: usize,
    bytes: usize,
    weight: f64,
    util: f64,
    chosen: Vec<usize>,
}

#[derive(Clone)]
struct GOpt {
    bytes: usize,
    weight: f64,
    util: f64,
    chosen: Vec<usize>,
}

fn c_line_bytes(a: &Analyzer, fi: usize, line: u32) -> f32 {
    a.file_list[fi].lines.span_bytes(line, line) as f32
}

fn c_span_bytes(a: &Analyzer, fi: usize, start: u32, end: u32) -> usize {
    a.file_list[fi].lines.span_bytes(start, end)
}

fn c_push_atom(a: &Analyzer, atoms: &mut Vec<CAtom>, atom: CAtom) {
    if atom.start < 1 || atom.end < atom.start || atom.end as usize > a.file_list[atom.fi].lines.len() {
        return;
    }
    let lines = &a.file_list[atom.fi].lines;
    if line_too_long(lines, atom.start, atom.end) {
        return;
    }
    if !atom.weight.is_finite() || !atom.score.is_finite() || atom.weight <= 0.0 {
        return;
    }
    let mut atom = atom;
    atom.score = atom.score.clamp(0.0, 1.0);
    atoms.push(atom);
}

fn c_import_lines_used_by_def(a: &Analyzer, fi: usize, seed: DefId) -> Vec<u32> {
    let f = &a.file_list[fi];
    let decls = &f.parsed;
    if decls.imports.is_empty() {
        return Vec::new();
    }
    let di = a.def_di[seed];
    let mut used: HashSet<String> = HashSet::new();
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
        return Vec::new();
    }
    let mut out = Vec::new();
    for (ii, imp) in decls.imports.iter().enumerate() {
        let mut hit = false;
        for b in &imp.bindings {
            let eff = if b.local.is_empty() {
                a.import_targets
                    .get(fi)
                    .and_then(|v| v.get(ii))
                    .and_then(|t| t.iter().find_map(|x| a.file_list[*x].parsed.module_name.clone()))
                    .unwrap_or_default()
            } else {
                b.local.clone()
            };
            if !eff.is_empty() && used.contains(&eff) {
                hit = true;
                break;
            }
        }
        if !hit && matches!(decls.lang, crate::lexer::Lang::CSharp | crate::lexer::Lang::Java | crate::lexer::Lang::Cpp) {
            if let Some(targets) = a.import_targets.get(fi).and_then(|v| v.get(ii)) {
                'outer: for t in targets {
                    for &id in &a.file_def_ids[*t] {
                        let d = a.def(id);
                        if (d.kind.is_callable() || d.kind.is_type_like()) && used.contains(&d.name) {
                            hit = true;
                            break 'outer;
                        }
                    }
                }
            }
        }
        if hit {
            out.push(imp.start_line.max(1));
            if out.len() >= 2 {
                break;
            }
        }
    }
    out
}

fn c_import_lines_for_link(a: &Analyzer, fi: usize, target_def: DefId) -> Vec<u32> {
    let td = a.def(target_def);
    let tfi = a.def_fi(target_def);
    let decls = &a.file_list[fi].parsed;
    let mut out = Vec::new();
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
                let new_lang_glob = b.kind == ImportKind::Glob
                    && matches!(decls.lang, crate::lexer::Lang::CSharp | crate::lexer::Lang::Java | crate::lexer::Lang::Cpp);
                if targets.contains(&tfi)
                    && (matches!(b.kind, ImportKind::Named | ImportKind::Default | ImportKind::Namespace) || new_lang_glob)
                {
                    relevant = true;
                    break;
                }
            }
        }
        if relevant {
            out.push(imp.start_line.max(1));
            if out.len() >= 2 {
                break;
            }
        }
    }
    out
}

fn c_add_import_atoms(
    a: &Analyzer,
    atoms: &mut Vec<CAtom>,
    fi: usize,
    lines: &[u32],
    weight_p: f32,
    score: f32,
    rank_base: u32,
) {
    for &ln in lines {
        let w = weight_p * c_line_bytes(a, fi, ln);
        c_push_atom(a, atoms, CAtom {
            fi, start: ln, end: ln, role: Role::Import, weight: w, score,
            rank: rank_base + ln, is_seed: false, mergeable: true,
        });
    }
}

fn c_call_has_receiver(a: &Analyzer, fi: usize, line: u32, name: &str, target_fi: usize) -> bool {
    let ctor_like = matches!(name, "new" | "default" | "with_capacity" | "create" | "open");
    if ctor_like {
        return false;
    }
    let Some(c) = a.file_list[fi].parsed.calls.iter().find(|c| {
        c.line == line && (c.callee == name || c.callee.ends_with(&format!(".{}", name)))
    }) else {
        return false;
    };
    if c.is_new {
        return false;
    }
    let Some(rx) = c.receiver.as_deref() else {
        return false;
    };
    // Static/type-qualified calls (e.g. Config::from_defaults) are not sibling-method calls
    // through the target object.
    let last = split_chain(rx).last().copied().unwrap_or("");
    if !last.is_empty()
        && a.file_def_ids[target_fi]
            .iter()
            .any(|&id| a.def(id).kind.is_type_like() && a.def(id).name == last)
    {
        return false;
    }
    true
}

fn c_span_has_word(a: &Analyzer, fi: usize, start: u32, end: u32, word: &str) -> bool {
    if word.len() < 3 {
        return false;
    }
    let lines = &a.file_list[fi].lines;
    let text = &a.file_list[fi].text;
    let s = start.max(1) as usize;
    let e = (end as usize).min(lines.len());
    if s > e {
        return false;
    }
    let slice = &text[lines.start(s - 1)..lines.content_end(e - 1)];
    let bytes = slice.as_bytes();
    let wb = word.as_bytes();
    let mut i = 0usize;
    while i + wb.len() <= bytes.len() {
        if &bytes[i..i + wb.len()] == wb {
            let before_ok = i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_' || bytes[i - 1] == b'$');
            let after = i + wb.len();
            let after_ok = after == bytes.len() || !(bytes[after].is_ascii_alphanumeric() || bytes[after] == b'_' || bytes[after] == b'$');
            if before_ok && after_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn c_collect_atoms(
    a: &Analyzer,
    scorer: &TaskScorer,
    seeds: &[(DefId, f32)],
    req: &Request,
) -> Vec<CAtom> {
    let mut atoms: Vec<CAtom> = Vec::new();
    let seed_ids: HashSet<DefId> = seeds.iter().map(|s| s.0).collect();
    let all_non_callable = seeds.iter().all(|(id, _)| !a.def(*id).kind.is_callable());
    let task_lc = req.task.to_lowercase();
    let wants_tests = task_lc
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .any(|w| {
            w.starts_with("test")
                || w.starts_with("тест")
                || w.starts_with("assert")
                || w.starts_with("cover")
                || w.starts_with("покры")
                || w.starts_with("coupled")
        });
    let mut caller_file_seen: HashMap<usize, usize> = HashMap::new();
    for (seed_idx, (seed, base)) in seeds.iter().enumerate() {
        let seed_atom_start = atoms.len();
        let sf = a.def_fi(*seed);
        let sd = a.def(*seed);
        let slines = &a.file_list[sf].lines;

        // Direct callees first (used for caller-block hulls).
        let mut direct_callees: Vec<DefId> = Vec::new();
        let mut direct_callers: Vec<DefId> = Vec::new();
        let mut earliest_call: HashMap<DefId, u32> = HashMap::new();
        let mut first_callee_line = u32::MAX;
        if let Some(edges) = a.calls_from.get(*seed) {
            for ce in edges {
                if ce.callee == *seed {
                    continue;
                }
                let cd = a.def(ce.callee);
                if cd.is_test || cd.name.contains(' ') {
                    continue;
                }
                if !direct_callees.contains(&ce.callee) {
                    direct_callees.push(ce.callee);
                }
                if a.def_fi(ce.callee) != sf && ce.line < first_callee_line {
                    first_callee_line = ce.line;
                }
                let slot = earliest_call.entry(ce.callee).or_insert(ce.line);
                if ce.line < *slot {
                    *slot = ce.line;
                }
            }
        }

        // Seed definition block (full function/class span up to R01 caps).
        let (ss, se) = range_def(slines, sd, RangeStyle::Seed);
        let mut w = CW_SEED_DEF * c_line_bytes(a, sf, sd.start_line);
        {
            let mut seen_lines: HashSet<u32> = HashSet::new();
            for call in &a.file_list[sf].parsed.calls {
                if call.line >= ss && call.line <= se && seen_lines.insert(call.line) {
                    w += CW_INTERNAL_CALL * c_line_bytes(a, sf, call.line);
                }
            }
        }
        c_push_atom(a, &mut atoms, CAtom {
            fi: sf, start: ss, end: se, role: Role::Definition, weight: w, score: *base,
            rank: seed_idx as u32 * 100, is_seed: true, mergeable: true,
        });
        let seed_full_cost = c_span_bytes(a, sf, ss, se);
        if seed_full_cost > req.max_bytes {
            c_apply_long_function(a, sf, *seed, sd, *base, req.max_bytes, seed_full_cost, &mut atoms);
            let wscale = (*base / 0.95).clamp(0.3, 1.2);
            for at in &mut atoms[seed_atom_start..] {
                at.weight *= wscale;
            }
            continue;
        }
        if all_non_callable && !sd.kind.is_callable() {
            c_apply_symbol_refs(a, *seed, sf, sd, *base, &mut atoms);
        }
        // Imports used by the seed itself (seed file).
        let seed_imports = c_import_lines_used_by_def(a, sf, *seed);
        c_add_import_atoms(a, &mut atoms, sf, &seed_imports, CW_IMPORT_SEED,
            (*base * 0.68).min(0.72), 4200);

        // Direct callees: definition header lines.
        if let Some(edges) = a.calls_from.get(*seed) {
            for (ei, ce) in edges.iter().enumerate() {
                if ce.callee == *seed {
                    continue;
                }
                let cd = a.def(ce.callee);
                if cd.is_test || cd.name.contains(' ') {
                    continue;
                }
                let cf = a.def_fi(ce.callee);
                        let dl = cd.start_line.max(1);
                let boost = 1.0 + 0.10 * scorer.score(cd, a.path(cf));
                let score = (*base * 0.64 * ce.confidence * boost).min(0.78);
                let first_call = ce.line == first_callee_line;
                let call_factor = if first_call { 1.0 } else { 0.82 };
                let w = CW_CALLEE_DEF * call_factor * boost.min(1.12) * c_line_bytes(a, cf, dl);
                c_push_atom(a, &mut atoms, CAtom {
                    fi: cf, start: dl, end: dl, role: Role::Callee, weight: w, score,
                    rank: 3000 + ce.line + ei as u32, is_seed: false, mergeable: true,
                });
                // Caller file import linking this callee (e.g. retrying client imports compute_delay).
                for cr in a.callers_of.get(*seed).map(|v| v.as_slice()).unwrap_or(&[]) {
                    if let Some(cid) = cr.caller {
                        let caller_def = a.def(cid);
                        if caller_def.is_test {
                            continue;
                        }
                        let cfi = a.def_fi(cid);
                        let imp_lines = c_import_lines_for_link(a, cfi, ce.callee);
                        c_add_import_atoms(a, &mut atoms, cfi, &imp_lines, CW_IMPORT_LINK,
                            (*base * 0.57).min(0.70), 4000 + cr.line);
                    }
                }
            }
        }

        // Imported callables referenced by name in the seed body without a call expression
        // (Rust iterator adapters, JS/Python callbacks, etc.).
        if !a.file_list[sf].parsed.imports.is_empty() {
            let mut ref_syms: Vec<DefId> = Vec::new();
            for (ii, imp) in a.file_list[sf].parsed.imports.iter().enumerate() {
                let Some(targets) = a.import_targets.get(sf).and_then(|v| v.get(ii)) else { continue };
                if targets.is_empty() {
                    continue;
                }
                for b in &imp.bindings {
                    let local = if b.local.is_empty() { b.original.as_str() } else { b.local.as_str() };
                    if local == "*" || local.len() < 3 {
                        continue;
                    }
                    if !c_span_has_word(a, sf, sd.start_line, sd.end_line, local) {
                        continue;
                    }
                    let orig = if b.original.is_empty() || b.original == "__module__" || b.original == "*" {
                        local
                    } else {
                        b.original.as_str()
                    };
                    for sym in a.find_symbol(targets, orig, 0, &mut HashSet::new()) {
                        let d = a.def(sym);
                        if !d.is_test && d.kind.is_callable() && sym != *seed {
                            ref_syms.push(sym);
                        }
                    }
                }
            }
            ref_syms.sort_unstable();
            ref_syms.dedup();
            for sym in ref_syms.into_iter().take(6) {
                let d = a.def(sym);
                let dfi = a.def_fi(sym);
                let ln = d.start_line.max(1);
                let w = CW_IMPORTED_REF * c_line_bytes(a, dfi, ln);
                c_push_atom(a, &mut atoms, CAtom {
                    fi: dfi, start: ln, end: ln, role: Role::Callee, weight: w,
                    score: (*base * 0.46).min(0.58), rank: 3700 + ln,
                    is_seed: false, mergeable: true,
                });
            }
        }
        // Depth-2 callees: definitions called by direct callees (multi-hop chains).
        {
            let mut seen_nested: HashSet<DefId> = HashSet::new();
            for &cid in &direct_callees {
                for ce in a.calls_from.get(cid).map(|v| v.as_slice()).unwrap_or(&[]) {
                    if ce.callee == *seed
                        || ce.callee == cid
                        || direct_callees.contains(&ce.callee)
                        || seed_ids.contains(&ce.callee)
                        || !seen_nested.insert(ce.callee)
                    {
                        continue;
                    }
                    let nd = a.def(ce.callee);
                    if nd.is_test || nd.name.contains(' ') {
                        continue;
                    }
                    let cfi2 = a.def_fi(cid);
                    let cl2 = ce.line.max(1);
                    if cl2 as usize <= a.file_list[cfi2].lines.len() {
                        let lw = CW_DEPTH2_CALLSITE * c_line_bytes(a, cfi2, cl2);
                        c_push_atom(a, &mut atoms, CAtom {
                            fi: cfi2, start: cl2, end: cl2, role: Role::Callee, weight: lw,
                            score: (*base * 0.40 * ce.confidence).clamp(0.0, 0.55),
                            rank: 3550 + ce.line, is_seed: false, mergeable: true,
                        });
                    }
                    let nfi = a.def_fi(ce.callee);
                    let nl = nd.start_line.max(1);
                    let nw = CW_DEPTH2_CALLEE * c_line_bytes(a, nfi, nl);
                    c_push_atom(a, &mut atoms, CAtom {
                        fi: nfi, start: nl, end: nl, role: Role::Related, weight: nw,
                        score: (*base * 0.34 * ce.confidence).clamp(0.0, 0.50),
                        rank: 3600 + ce.line, is_seed: false, mergeable: true,
                    });
                    if seen_nested.len() >= 8 {
                        break;
                    }
                }
            }
        }
        // Callers, tests, caller import links, side calls.
        let mut test_file_seen: HashMap<usize, usize> = HashMap::new();
        let mut seen_callers: HashSet<DefId> = HashSet::new();
        let mut any_resolved_test = false;
        for cr in a.callers_of.get(*seed).map(|v| v.as_slice()).unwrap_or(&[]) {
            if let Some(cid) = cr.caller {
                if cid == *seed {
                    continue;
                }
                let cd = a.def(cid);
                let cf = a.def_fi(cid);
                if cd.is_test {
                    let seen_n = test_file_seen.entry(cf).or_insert(0);
                    *seen_n += 1;
                    let factor = if *seen_n == 1 { CW_TEST } else { 0.10 };
                    let tl = cd.start_line.max(1);
                    let w = factor * c_line_bytes(a, cf, tl);
                    let score = *base * if *seen_n == 1 { 0.86 } else { 0.40 } * cr.confidence;
                    any_resolved_test = true;
                    c_push_atom(a, &mut atoms, CAtom {
                        fi: cf, start: tl,
                        // When the next line is the requested invocation, keep it with the header.
                        end: if wants_tests && cr.line == tl + 1 && cr.line as usize <= a.file_list[cf].lines.len()
                            && c_line_bytes(a, cf, cr.line) < 200.0 { cr.line } else { tl },
                        role: Role::Test, weight: w, score,
                        rank: 1000 + cr.line, is_seed: false, mergeable: *seen_n == 1,
                    });
                    // Invocation/assertion line inside the test body (compact separate anchor).
                    let cl = cr.line.max(1);
                    if wants_tests && cl != tl && cl as usize <= a.file_list[cf].lines.len() {
                        let cfac = if *seen_n == 1 { 1.0 } else if *seen_n == 2 { 0.72 } else { 0.45 };
                        let cw = 0.27 * cfac * cr.confidence * c_line_bytes(a, cf, cl);
                        let cs = (*base * if *seen_n == 1 { 0.58 } else { 0.46 } * cr.confidence).clamp(0.0, 1.0);
                        c_push_atom(a, &mut atoms, CAtom {
                            fi: cf, start: cl, end: cl, role: Role::Test, weight: cw, score: cs,
                            rank: 900_000 + cl, is_seed: false, mergeable: true,
                        });
                        c_add_leading_comment(a, &mut atoms, cf, cl, *base, 0.48);
                    }
                    continue;
                }
                if !seen_callers.insert(cid) {
                    continue;
                }
                direct_callers.push(cid);
                // Primary caller call-site line (exact, compact).
                let caller_n = caller_file_seen.entry(cf).or_insert(0);
                *caller_n += 1;
                let alt_factor = if *caller_n == 1 { 1.0 } else { 0.45 };
                let primary_w = CW_CALLER * alt_factor * cr.confidence.sqrt() * c_line_bytes(a, cf, cr.line);
                let score = (*base * 0.80 * cr.confidence).clamp(0.0, 1.0);
                c_push_atom(a, &mut atoms, CAtom {
                    fi: cf, start: cr.line, end: cr.line, role: Role::Caller, weight: primary_w,
                    score, rank: 2000 + cr.line, is_seed: false, mergeable: *caller_n == 1,
                });
                c_add_leading_comment(a, &mut atoms, cf, cr.line, *base, 0.50);
                // Caller definition header line: hidden/real tasks often need both the function
                // header and the call site; kept as a separate small anchor so consumers that
                // only need the call line do not pay for it.
                let chl = cd.start_line.max(1);
                if chl != cr.line {
                    let hw = CW_CALLER_HEADER * c_line_bytes(a, cf, chl);
                    c_push_atom(a, &mut atoms, CAtom {
                        fi: cf, start: chl, end: chl, role: Role::Related, weight: hw,
                        score: (*base * 0.68 * cr.confidence).clamp(0.0, 0.75),
                        rank: 2700 + chl, is_seed: false, mergeable: false,
                    });
                }
                // Extra calls inside the same caller definition to same-owned sibling methods
                // (e.g. a caller that uses two methods of the target class). They are separate
                // anchors; per-file hulls merge them with the primary call site under tight K.
                if cr.line >= cd.start_line && cr.line <= cd.end_line {
                    let mut extra_lines: Vec<u32> = Vec::new();
                    for ce in a.calls_from.get(cid).map(|v| v.as_slice()).unwrap_or(&[]) {
                        if ce.line == cr.line || ce.line < cd.start_line || ce.line > cd.end_line {
                            continue;
                        }
                        let ed = a.def(ce.callee);
                        let efi = a.def_fi(ce.callee);
                        let has_receiver = c_call_has_receiver(a, cf, ce.line, &ed.name, efi);
                        let same_owned_method = efi == sf && has_receiver;
                        if (same_owned_method || direct_callees.contains(&ce.callee))
                            && !extra_lines.contains(&ce.line)
                        {
                            extra_lines.push(ce.line);
                        }
                    }
                    extra_lines.sort_unstable();
                    for el in extra_lines {
                        let ew = CW_CALLER_EXTRA_CALL * c_line_bytes(a, cf, el);
                        c_push_atom(a, &mut atoms, CAtom {
                            fi: cf, start: el, end: el, role: Role::Callee, weight: ew,
                            score: (*base * 0.62 * cr.confidence).clamp(0.0, 1.0),
                            rank: 2600 + el, is_seed: false, mergeable: true,
                        });
                    }
                }                // Caller file import lines linking the seed.
                let imp_lines = c_import_lines_for_link(a, cf, *seed);
                c_add_import_atoms(a, &mut atoms, cf, &imp_lines, CW_IMPORT_LINK,
                    (*base * 0.57).min(0.70), 4000 + cr.line);
                // Side callees called by this caller (depth-2 neighborhood, definition headers).
                for ce in a.calls_from.get(cid).map(|v| v.as_slice()).unwrap_or(&[]) {
                    if ce.callee == *seed || ce.callee == cid || direct_callees.contains(&ce.callee) {
                        continue;
                    }
                    let ed = a.def(ce.callee);
                    if ed.is_test || ed.name.contains(' ') {
                        continue;
                    }
                    let efi = a.def_fi(ce.callee);
                    let dl = ed.start_line.max(1);
                    let has_receiver = c_call_has_receiver(a, cf, ce.line, &ed.name, efi);
                    let same_owned = efi == sf && has_receiver;
                    let side_w = if same_owned { CW_SIDE_OWNED } else { CW_SIDE_CALLEE };
                    let w = side_w * c_line_bytes(a, efi, dl);
                    c_push_atom(a, &mut atoms, CAtom {
                        fi: efi, start: dl, end: dl, role: Role::Related, weight: w,
                        score: (*base * 0.45 * ce.confidence).min(0.55),
                        rank: 3400 + ce.line, is_seed: false, mergeable: true,
                    });
                }
            } else {
                // Top-level call line.
                let ln = cr.line;
                let w = CW_TOP_CALL * cr.confidence * c_line_bytes(a, cr.fi, ln);
                c_push_atom(a, &mut atoms, CAtom {
                    fi: cr.fi, start: ln, end: ln, role: Role::Related, weight: w,
                    score: (*base * 0.34 * cr.confidence).min(0.45),
                    rank: 4500 + ln, is_seed: false, mergeable: true,
                });
                c_add_leading_comment(a, &mut atoms, cr.fi, ln, *base, 0.50);
            }
        }

        // Barrel re-export lines lying between a local import and a reachable direct target.
        {
            let mut target_files: HashSet<usize> = direct_callees.iter().map(|id| a.def_fi(*id)).collect();
            target_files.insert(sf);
            let mut module_files: Vec<usize> = vec![sf];
            for cid in &direct_callers {
                let f = a.def_fi(*cid);
                if !module_files.contains(&f) {
                    module_files.push(f);
                }
            }
            for &mfi in &module_files {
                let Some(imps) = a.import_targets.get(mfi) else { continue };
                for (ii, _imp) in a.file_list[mfi].parsed.imports.iter().enumerate() {
                    let Some(targets) = imps.get(ii) else { continue };
                    for &t in targets {
                        if t == mfi {
                            continue;
                        }
                        let Some(timps) = a.import_targets.get(t) else { continue };
                        for (jj, imp2) in a.file_list[t].parsed.imports.iter().enumerate() {
                            let Some(t2) = timps.get(jj) else { continue };
                            if t2.iter().any(|x| target_files.contains(x) && *x != t) {
                                let ln = imp2.start_line.max(1);
                                let w = CW_BARREL_IMPORT * c_line_bytes(a, t, ln);
                                c_push_atom(a, &mut atoms, CAtom {
                                    fi: t, start: ln, end: ln, role: Role::Import, weight: w,
                                    score: (*base * 0.50).min(0.60), rank: 4300 + ln,
                                    is_seed: false, mergeable: true,
                                });
                            }
                        }
                    }
                }
            }
        }
        c_apply_callable_barrels(a, sf, *base, &direct_callers, &test_file_seen, &mut atoms);

        // Depth-2 callers (e.g. callers of a sibling helper that calls the seed).
        {
            let mut seen_c: HashSet<DefId> = HashSet::new();
            let mut added = 0usize;
            for &cid in &direct_callers {
                if added >= 6 {
                    break;
                }
                for cr in a.callers_of.get(cid).map(|v| v.as_slice()).unwrap_or(&[]) {
                    if let Some(c2) = cr.caller {
                        if seed_ids.contains(&c2) || direct_callers.contains(&c2) || !seen_c.insert(c2) {
                            continue;
                        }
                        let cd = a.def(c2);
                        if cd.is_test {
                            continue;
                        }
                        let cf = a.def_fi(c2);
                        let ln = cr.line;
                        let w = CW_DEPTH2_CALLER * cr.confidence * c_line_bytes(a, cf, ln);
                        c_push_atom(a, &mut atoms, CAtom {
                            fi: cf, start: ln, end: ln, role: Role::Related, weight: w,
                            score: (0.30 * cr.confidence * base).min(0.45),
                            rank: 6000 + ln, is_seed: false, mergeable: true,
                        });
                        added += 1;
                        if added >= 6 {
                            break;
                        }
                    }
                }
            }
        }

        // Linked tests mentioning the seed name when calls did not resolve at all.
        if !any_resolved_test {
            let lname = sd.name.to_lowercase();
            let mut added = 0usize;
            for pass in 0..2 {
                if added >= 2 {
                    break;
                }
                for tf in 0..a.file_list.len() {
                    if added >= 2 {
                        break;
                    }
                    let linked = tf == sf
                        || a.import_targets[tf].iter().any(|m| m.contains(&sf))
                        || a.file_list[tf].parsed.imports.iter().any(|imp| {
                            imp.module.contains(&sd.name)
                                || imp.module.contains(basename(a.path(sf)).trim_end_matches(extension_of_path(a.path(sf))))
                        });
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
                        let dname = d.name.to_lowercase();
                        let name_hit = if pass == 0 {
                            dname.contains(&lname)
                        } else {
                            d.words.iter().any(|w| w == &lname) || dname.contains(&lname)
                        };
                        if !name_hit {
                            continue;
                        }
                        let tl = d.start_line.max(1);
                        let w = CW_TEST_LINKED * c_line_bytes(a, tf, tl);
                        c_push_atom(a, &mut atoms, CAtom {
                            fi: tf, start: tl, end: tl, role: Role::Test, weight: w,
                            score: (*base * 0.55).min(0.60),
                            rank: 1100 + seed_idx as u32, is_seed: false, mergeable: true,
                        });
                        added += 1;
                        break;
                    }
                }
            }
        }

        // Parent container header (low weight, not merged into file hulls).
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
                let pl = pd.start_line.max(1);
                let w = CW_PARENT * c_line_bytes(a, sf, pl);
                c_push_atom(a, &mut atoms, CAtom {
                    fi: sf, start: pl, end: pl, role: Role::Related, weight: w,
                    score: (*base * 0.54).min(0.60),
                    rank: 5000, is_seed: false, mergeable: false,
                });
            }
        }

        // Nearby sibling definitions in the same file (same qualifier).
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
                let dl = d.start_line.max(1);
                let ts = scorer.score(d, a.path(dfi));
                let closeness = if dist <= 3 { 0.04 } else { 0.0 };
                let calls_seed = a.calls_from.get(id).map(|v| v.iter().any(|c| c.callee == *seed)).unwrap_or(false);
                let is_caller = direct_callers.contains(&id);
                let (p, mergeable) = if calls_seed || is_caller {
                    (CW_SIBLING, true)
                } else {
                    (CW_SIBLING_WEAK, false)
                };
                let w = p * c_line_bytes(a, dfi, dl);
                c_push_atom(a, &mut atoms, CAtom {
                    fi: dfi, start: dl, end: dl, role: Role::Related, weight: w,
                    score: (*base * (0.26 + 0.14 * ts + closeness)).min(0.45),
                    rank: 5200 + dist, is_seed: false, mergeable,
                });
            }
        }
        let wscale = (*base / 0.95).clamp(0.3, 1.2);
        for at in &mut atoms[seed_atom_start..] {
            at.weight *= wscale;
        }
    }

    // Task-matched extra definitions for task-only queries (kept as small atomic candidates).
    if !seeds.is_empty() && !scorer.is_empty() {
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
            if seeds.iter().any(|(sid, base)| {
                a.def(*sid).name == d.name && a.def_fi(*sid) != fi && *base >= 0.99
            }) {
                continue;
            }
            let dl = d.start_line.max(1);
            let w = CW_TASK_EXTRA * c_line_bytes(a, fi, dl);
            c_push_atom(a, &mut atoms, CAtom {
                fi, start: dl, end: dl, role: Role::Related, weight: w,
                score: (0.24 + 0.26 * s).min(0.48), rank: 6500 + rank as u32,
                is_seed: false, mergeable: false,
            });
        }
    }

    // Deterministic dedup by (fi, start, end): keep the strongest role/weight.
    atoms.sort_by(|x, y| {
        a.paths[x.fi].cmp(&a.paths[y.fi])
            .then(x.start.cmp(&y.start))
            .then(x.end.cmp(&y.end))
            .then(role_rank(x.role).cmp(&role_rank(y.role)))
            .then(y.weight.total_cmp(&x.weight))
            .then(y.score.total_cmp(&x.score))
            .then(x.rank.cmp(&y.rank))
    });
    let mut out: Vec<CAtom> = Vec::with_capacity(atoms.len());
    for at in atoms {
        if let Some(prev) = out.last_mut() {
            if prev.fi == at.fi && prev.start == at.start && prev.end == at.end {
                if at.weight > prev.weight {
                    prev.weight = at.weight;
                }
                if at.score > prev.score {
                    prev.score = at.score;
                }
                if role_rank(at.role) < role_rank(prev.role) {
                    prev.role = at.role;
                }
                if at.is_seed {
                    prev.is_seed = true;
                    prev.rank = at.rank;
                }
                if at.mergeable {
                    prev.mergeable = true;
                }
                continue;
            }
        }
        out.push(at);
    }
    out
}

fn c_spans_overlap(s1: u32, e1: u32, s2: u32, e2: u32) -> bool {
    !(e1 < s2 || e2 < s1)
}

fn c_build_candidates(a: &Analyzer, atoms: &[CAtom], merge_penalty: f32, merge_factor: f32) -> Vec<CCand> {
    let nfiles = a.file_list.len();
    let mut cands: Vec<CCand> = Vec::new();
    // Atomic candidates.
    for at in atoms {
        let cost = c_span_bytes(a, at.fi, at.start, at.end);
        if cost == 0 {
            continue;
        }
        cands.push(CCand {
            fi: at.fi, start: at.start, end: at.end, role: at.role, weight: at.weight,
            score: at.score, rank: at.rank, is_seed: at.is_seed, cost,
        });
    }
    // Per-file merged hull candidates (replace several ranges with one hull under tight K).
    let mut by_file: Vec<Vec<&CAtom>> = vec![Vec::new(); nfiles];
    for at in atoms {
        if at.mergeable {
            by_file[at.fi].push(at);
        }
    }
    for fi in 0..nfiles {
        let list = &mut by_file[fi];
        if list.len() < 2 {
            continue;
        }
        list.sort_by(|x, y| x.start.cmp(&y.start).then(x.end.cmp(&y.end)).then(x.rank.cmp(&y.rank)));
        // Partition atoms into segments separated by large gaps.
        let mut seg_start = 0usize;
        for i in 1..=list.len() {
            let split = i == list.len() || {
                let prev = list[i - 1];
                let cur = list[i];
                let gap_lines = cur.start.saturating_sub(prev.end);
                let gap_bytes = if prev.end < cur.start {
                    c_span_bytes(a, fi, prev.end + 1, cur.start - 1)
                } else {
                    0
                };
                let prev_test_site = prev.rank >= 900_000 && prev.rank < 1_000_000;
                let cur_test_site = cur.rank >= 900_000 && cur.rank < 1_000_000;
                gap_lines > 80 || gap_bytes > 1200
                    || ((prev_test_site || cur_test_site) && gap_lines > 1)
            };
            if split {
                let seg = &list[seg_start..i];
                seg_start = i;
                if seg.len() < 2 || !seg.iter().any(|at| at.mergeable) {
                    continue;
                }
                let has_non_test = seg.iter().any(|at| at.role != Role::Test);
                let adjacent_test_pair = seg.len() == 2
                    && seg[0].role == Role::Test
                    && seg[1].role == Role::Test
                    && seg[1].rank >= 900_000 && seg[1].rank < 1_000_000
                    && seg[1].start.saturating_sub(seg[0].end) <= 1;
                if !has_non_test && !adjacent_test_pair {
                    continue;
                }
                let mut active: Vec<&CAtom> = seg.iter().copied().collect();
                let mut start = active.iter().map(|at| at.start).min().unwrap_or(1);
                let mut end = active.iter().map(|at| at.end).max().unwrap_or(1);
                // Safe-merge guard: a hull that extends past the seed definition must not swallow
                // standalone comment lines outside it (decoy/hint comments would become part of
                // the returned span). Leading/trailing context is trimmed instead of giving up
                // the merge entirely, so seed+caller / seed+related merges remain available.
                for _ in 0..6 {
                    if active.len() < 2 || end < start || end - start > 260 {
                        active.clear();
                        break;
                    }
                    let seed_spans: Vec<(u32, u32)> = active
                        .iter()
                        .filter(|at| at.is_seed)
                        .map(|at| (at.start, at.end))
                        .collect();
                    if seed_spans.is_empty() {
                        break;
                    }
                    let lang = a.file_list[fi].parsed.lang;
                    let mut barrier: Option<u32> = None;
                    for ln in start..=end {
                        if seed_spans.iter().any(|(s, e)| ln >= *s && ln <= *e) {
                            continue;
                        }
                        let idx = (ln - 1) as usize;
                        let lines = &a.file_list[fi].lines;
                        let t = a.file_list[fi].text[lines.start(idx)..lines.content_end(idx)].trim_start();
                        let is_comment = t.starts_with("//")
                            || t.starts_with("/*")
                            || t.starts_with("*/")
                            || (t.starts_with('#') && !matches!(lang, Lang::Cpp | Lang::CSharp));
                        if is_comment {
                            barrier = Some(ln);
                            break;
                        }
                    }
                    let Some(bl) = barrier else { break };
                    let seed_start = seed_spans.iter().map(|(s, _)| *s).min().unwrap_or(start);
                    if bl < seed_start {
                        active.retain(|at| at.is_seed || at.start > bl);
                    } else {
                        active.retain(|at| at.start <= bl);
                    }
                    if active.len() < 2 {
                        active.clear();
                        break;
                    }
                    start = active.iter().map(|at| at.start).min().unwrap_or(1);
                    end = active.iter().map(|at| at.end).max().unwrap_or(1);
                }
                if active.len() < 2 {
                    continue;
                }
                let cost = c_span_bytes(a, fi, start, end);
                if cost == 0 || cost > CW_HULL_CAP_BYTES {
                    continue;
                }
                // Only merge atoms we are willing to pull into a cluster.
                let mut weight = 0.0f32;
                let mut score = 0.0f32;
                let mut role = Role::Related;
                let mut is_seed = false;
                let mut rank = u32::MAX;
                for at in active.iter().copied() {
                    weight += at.weight;
                    if at.score > score {
                        score = at.score;
                    }
                    if role_rank(at.role) < role_rank(role) {
                        role = at.role;
                    }
                    if at.is_seed {
                        is_seed = true;
                    }
                    if at.rank < rank {
                        rank = at.rank;
                    }
                }
                // Tiny merge preference penalty: when separate atomic ranges fit in the range
                // budget for the same anchors/bytes, keep the role-preserving atomic form.
                weight -= merge_penalty + merge_factor * cost as f32;
                if weight <= 0.0 {
                    continue;
                }
                cands.push(CCand {
                    fi, start, end, role, weight, score, rank, is_seed, cost,
                });
            }
        }
    }
    // Dedup identical spans, keep the variant with highest utility potential.
    cands.sort_by(|x, y| {
        a.paths[x.fi].cmp(&a.paths[y.fi])
            .then(x.start.cmp(&y.start))
            .then(x.end.cmp(&y.end))
            .then(y.score.total_cmp(&x.score))
            .then(y.weight.total_cmp(&x.weight))
            .then(role_rank(x.role).cmp(&role_rank(y.role)))
            .then(x.rank.cmp(&y.rank))
    });
    let mut out: Vec<CCand> = Vec::with_capacity(cands.len());
    for c in cands {
        if let Some(prev) = out.last() {
            if prev.fi == c.fi && prev.start == c.start && prev.end == c.end {
                continue;
            }
        }
        out.push(c);
    }
    out
}

fn c_local_options(
    a: &Analyzer,
    cand_idxs: &[usize],
    cands: &[CCand],
    max_ranges: usize,
    max_bytes: usize,
    lambda: f64,
    required_seed_lines: &[(usize, u32)],
) -> Vec<LocalOpt> {
    // Sort file candidates by utility descending, keep deterministic, cap pathological counts.
    let mut idxs: Vec<usize> = cand_idxs.to_vec();
    idxs.sort_by(|&x, &y| {
        let cx = &cands[x];
        let cy = &cands[y];
        let ux = cx.weight as f64 - lambda * cx.cost as f64;
        let uy = cy.weight as f64 - lambda * cy.cost as f64;
        uy.total_cmp(&ux)
            .then(role_rank(cx.role).cmp(&role_rank(cy.role)))
            .then(cx.start.cmp(&cy.start))
            .then(x.cmp(&y))
    });
    if idxs.len() > 16 {
        // Preserve seeds first, then highest utility.
        let mut seeds: Vec<usize> = idxs.iter().copied().filter(|&i| cands[i].is_seed).collect();
        let mut rest: Vec<usize> = idxs.iter().copied().filter(|&i| !cands[i].is_seed).collect();
        rest.truncate(16usize.saturating_sub(seeds.len()));
        seeds.extend(rest);
        idxs = seeds;
    }
    let mut opts: Vec<LocalOpt> = Vec::new();
    let mut chosen: Vec<usize> = Vec::new();
    fn dfs(
        k: usize,
        idxs: &[usize],
        cands: &[CCand],
        a: &Analyzer,
        max_ranges: usize,
        max_bytes: usize,
        lambda: f64,
        chosen: &mut Vec<usize>,
        bytes: usize,
        weight: f64,
        opts: &mut Vec<LocalOpt>,
    ) {
        if k == idxs.len() {
            let u = weight - lambda * bytes as f64;
            opts.push(LocalOpt {
                count: chosen.len(),
                bytes,
                weight,
                util: u,
                chosen: chosen.clone(),
            });
            return;
        }
        // Exclude.
        dfs(k + 1, idxs, cands, a, max_ranges, max_bytes, lambda, chosen, bytes, weight, opts);
        // Include if within caps and non-overlapping.
        let ci = idxs[k];
        let c = &cands[ci];
        if chosen.len() >= max_ranges || bytes.saturating_add(c.cost) > max_bytes {
            return;
        }
        for &sel in chosen.iter() {
            let s = &cands[sel];
            if s.fi == c.fi && c_spans_overlap(s.start, s.end, c.start, c.end) {
                return;
            }
        }
        chosen.push(ci);
        dfs(k + 1, idxs, cands, a, max_ranges, max_bytes, lambda, chosen, bytes + c.cost,
            weight + c.weight as f64, opts);
        chosen.pop();
    }
    dfs(0, &idxs, cands, a, max_ranges, max_bytes, lambda, &mut chosen, 0, 0.0, &mut opts);
    if !required_seed_lines.is_empty() {
        opts.retain(|op| {
            required_seed_lines.iter().all(|&(sfi, sl)| {
                op.chosen.iter().any(|&ci| {
                    let c = &cands[ci];
                    c.is_seed && c.fi == sfi && c.start <= sl && sl <= c.end
                })
            })
        });
    }
    // Pareto prune per count: lower bytes and higher utility dominate.
    opts.sort_by(|x, y| {
        x.count.cmp(&y.count)
            .then(x.bytes.cmp(&y.bytes))
            .then(y.util.total_cmp(&x.util))
            .then(x.chosen.cmp(&y.chosen))
    });
    let mut pruned: Vec<LocalOpt> = Vec::new();
    let mut cur_count = usize::MAX;
    let mut best_util = f64::NEG_INFINITY;
    for op in opts {
        if op.count != cur_count {
            cur_count = op.count;
            best_util = f64::NEG_INFINITY;
        }
        if op.util > best_util + 1e-9 {
            best_util = op.util;
            pruned.push(op);
        }
    }
    pruned
}

fn c_prune_global(opts: Vec<GOpt>) -> Vec<GOpt> {
    let mut opts = opts;
    opts.sort_by(|x, y| {
        x.bytes.cmp(&y.bytes)
            .then(y.util.total_cmp(&x.util))
            .then(y.weight.total_cmp(&x.weight))
            .then(x.chosen.cmp(&y.chosen))
    });
    let mut out = Vec::new();
    let mut best = f64::NEG_INFINITY;
    for op in opts {
        if op.util > best + 1e-9 {
            best = op.util;
            out.push(op);
        }
    }
    out
}

fn rank_compact(
    a: &Analyzer,
    current_files: &HashMap<String, Arc<CachedFile>>,
    req: &Request,
    scorer: &TaskScorer,
    seeds: &[(DefId, f32)],
    seed_required: &[bool],
    other_abstain: bool,
) -> Response {
    if seeds.is_empty() {
        return Response::empty_abstained();
    }
    let mut atoms = c_collect_atoms(a, scorer, seeds, req);
    if req.max_ranges >= 5 { c_high_k_tune(&mut atoms); }
    c_apply_cochange(a, req, seeds, &mut atoms);
    let merge_penalty = 1.0;
    let merge_factor = if req.max_ranges <= 3 { 0.0 } else if req.max_ranges == 4 { 0.02 } else { 0.15 };
    let cands = c_build_candidates(a, &atoms, merge_penalty, merge_factor);
    if cands.is_empty() {
        return Response::empty_abstained();
    }
    let max_ranges = req.max_ranges.min(MAX_OUTPUT_RANGES);
    let max_bytes = req.max_bytes;
    if max_ranges == 0 || max_bytes == 0 {
        return Response::empty_abstained();
    }
    let nfiles = a.file_list.len();
    let lambda = c_lambda(max_ranges);
    let mut by_file: Vec<Vec<usize>> = vec![Vec::new(); nfiles];
    for (ci, c) in cands.iter().enumerate() {
        by_file[c.fi].push(ci);
    }
    let mut required_seed_lines: Vec<Vec<(usize, u32)>> = vec![Vec::new(); nfiles];
    for ((sid, _), required) in seeds.iter().zip(seed_required.iter()) {
        if *required {
            let sfi = a.def_fi(*sid);
            let item = (sfi, a.def(*sid).start_line.max(1));
            if !required_seed_lines[sfi].contains(&item) {
                required_seed_lines[sfi].push(item);
            }
        }
    }
    // Global DP over files: state per range count is a Pareto list over (bytes, utility).
    let mut dp: Vec<Vec<GOpt>> = vec![Vec::new(); max_ranges + 1];
    dp[0].push(GOpt { bytes: 0, weight: 0.0, util: 0.0, chosen: Vec::new() });
    for fi in 0..nfiles {
        if by_file[fi].is_empty() {
            continue;
        }
        let local = c_local_options(a, &by_file[fi], &cands, max_ranges, max_bytes, lambda, &required_seed_lines[fi]);
        if local.is_empty() {
            return Response::empty_abstained();
        }
        let mut next: Vec<Vec<GOpt>> = vec![Vec::new(); max_ranges + 1];
        for cnt in 0..=max_ranges {
            if dp[cnt].is_empty() {
                continue;
            }
            for st in &dp[cnt] {
                for op in &local {
                    let nc = cnt + op.count;
                    if nc > max_ranges {
                        continue;
                    }
                    let nb = st.bytes.saturating_add(op.bytes);
                    if nb > max_bytes {
                        continue;
                    }
                    // Local options are sorted by count/bytes; all are Pareto-optimal per count.
                    // An empty local option exists in every file (count 0, bytes 0, util 0).
                    let mut chosen = st.chosen.clone();
                    chosen.extend(op.chosen.iter().copied());
                    next[nc].push(GOpt {
                        bytes: nb,
                        weight: st.weight + op.weight,
                        util: st.util + op.util,
                        chosen,
                    });
                }
            }
        }
        for list in next.iter_mut() {
            *list = c_prune_global(std::mem::take(list));
        }
        dp = next;
    }
    let mut best: Option<GOpt> = None;
    for list in dp.iter() {
        for op in list {
            let take = match &best {
                None => true,
                Some(b) => {
                    if (op.util - b.util).abs() > 1e-9 {
                        op.util > b.util
                    } else if op.bytes != b.bytes {
                        op.bytes < b.bytes
                    } else if (op.weight - b.weight).abs() > 1e-9 {
                        op.weight > b.weight
                    } else {
                        op.chosen < b.chosen
                    }
                }
            };
            if take {
                best = Some(op.clone());
            }
        }
    }
    let Some(best) = best else {
        return Response::empty_abstained();
    };
    if best.chosen.is_empty() {
        return Response::empty_abstained();
    }
    let mut chosen: Vec<usize> = best.chosen;
    // Output order: highest score first, deterministic.
    chosen.sort_by(|&x, &y| {
        let cx = &cands[x];
        let cy = &cands[y];
        cy.score.total_cmp(&cx.score)
            .then(role_rank(cx.role).cmp(&role_rank(cy.role)))
            .then(cx.rank.cmp(&cy.rank))
            .then(a.paths[cx.fi].cmp(&a.paths[cy.fi]))
            .then(cx.start.cmp(&cy.start))
            .then(cx.end.cmp(&cy.end))
    });
    let missing_seed = seeds.iter().zip(seed_required.iter()).any(|((sid, _), required)| {
        if !*required {
            return false;
        }
        let sfi = a.def_fi(*sid);
        let sl = a.def(*sid).start_line.max(1);
        chosen.iter().any(|&ci| {
            let c = &cands[ci];
            c.fi == sfi && c.start <= sl && sl <= c.end
        }) == false
    });
    let seed_truncated = seeds.iter().zip(seed_required.iter()).any(|((sid, _), required)| {
        *required && a.file_list[a.def_fi(*sid)].parsed.truncated
    });
    let ranges: Vec<OutRange> = chosen
        .iter()
        .map(|&ci| {
            let c = &cands[ci];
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
    let abstained = other_abstain || missing_seed || seed_truncated;
    Response { backend: "rust", ranges, abstained }
}