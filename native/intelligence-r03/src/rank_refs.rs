// R03 reference, type, re-export, related-test and long-function evidence helpers.

fn c_is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80
}

fn c_line_has_word_masked(masked: &[u8], lines: &LineIndex, line: u32, word: &str) -> bool {
    if line < 1 || line as usize > lines.len() || word.is_empty() {
        return false;
    }
    let s = lines.start((line - 1) as usize);
    let e = lines.content_end((line - 1) as usize);
    if e > masked.len() || s > e {
        return false;
    }
    let b = &masked[s..e];
    let w = word.as_bytes();
    if w.len() > b.len() {
        return false;
    }
    let mut i = 0usize;
    while i + w.len() <= b.len() {
        if &b[i..i + w.len()] == w {
            let before_ok = i == 0 || !c_is_ident_byte(b[i - 1]);
            let after = i + w.len();
            let after_ok = after == b.len() || !c_is_ident_byte(b[after]);
            if before_ok && after_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn c_masked_of(a: &Analyzer, fi: usize) -> Vec<u8> {
    let mut m = crate::lexer::mask(a.lang(fi), &a.file_list[fi].text).masked;
    if m.starts_with(&[0xEF, 0xBB, 0xBF]) {
        m[0] = b' ';
        m[1] = b' ';
        m[2] = b' ';
    }
    m
}

/// Attach a single directly preceding comment line to a call-site anchor.
/// This preserves short doc/context comments (including non-ASCII text) that
/// immediately describe a call without pulling in unrelated surrounding code.
fn c_add_leading_comment(
    a: &Analyzer,
    atoms: &mut Vec<CAtom>,
    fi: usize,
    call_line: u32,
    base: f32,
    weight_factor: f32,
) {
    if call_line <= 1 {
        return;
    }
    let pl = call_line - 1;
    let lines = &a.file_list[fi].lines;
    if pl as usize > lines.len() {
        return;
    }
    let li = (pl - 1) as usize;
    let raw = &a.file_list[fi].text[lines.start(li)..lines.content_end(li)];
    let t = raw.trim_start();
    let lang = a.lang(fi);
    let is_comment = match lang {
        Lang::Python | Lang::GdScript => t.starts_with('#'),
        _ => t.starts_with("//") || t.starts_with("/*") || t.starts_with("*/"),
    };
    if !is_comment {
        return;
    }
    let w = weight_factor * c_line_bytes(a, fi, pl);
    c_push_atom(a, atoms, CAtom {
        fi, start: pl, end: pl, role: Role::Related, weight: w,
        score: (base * 0.52).clamp(0.0, 0.60), rank: 2850 + pl,
        is_seed: false, mergeable: false,
    });
}

fn c_add_ref_atom(
    a: &Analyzer,
    atoms: &mut Vec<CAtom>,
    fi: usize,
    line: u32,
    role: Role,
    wprob: f32,
    score: f32,
    rank: u32,
    mergeable: bool,
) {
    let w = wprob * c_line_bytes(a, fi, line);
    c_push_atom(a, atoms, CAtom {
        fi, start: line, end: line, role, weight: w, score, rank,
        is_seed: false, mergeable,
    });
}

/// Import consumers, type/constant references, re-exports and implicit scopes for a non-callable seed.
fn c_apply_symbol_refs(
    a: &Analyzer,
    seed: DefId,
    sf: usize,
    sd: &Def,
    base: f32,
    atoms: &mut Vec<CAtom>,
) {
    let name = sd.name.as_str();
    if name.len() < 2 || sd.kind.is_callable() {
        return;
    }
    let non_callable = true;
    let nfiles = a.file_list.len();
    for fi in 0..nfiles {
        let file = &a.file_list[fi];
        let lines = &file.lines;
        let nlines = lines.len() as u32;
        let mut masked_opt: Option<Vec<u8>> = None;
        let mut scan_locals: Vec<String> = Vec::new();
        let mut import_lines: Vec<u32> = Vec::new();
        let mut ns_locals: Vec<String> = Vec::new();
        if !file.parsed.imports.is_empty() {
            for (ii, imp) in file.parsed.imports.iter().enumerate() {
                let targets = match a.import_targets.get(fi).and_then(|v| v.get(ii)) {
                    Some(t) if !t.is_empty() => t,
                    _ => continue,
                };
                for b in &imp.bindings {
                    // Go's unaliased imports carry no local name: derive the package alias from
                    // the module path (e.g. "shop/model" -> "model").
                    let derived_local = if !b.local.is_empty() {
                        b.local.clone()
                    } else if b.original.is_empty() || b.original == "__module__" || b.original == "*" {
                        imp.module.rsplit('/').next().unwrap_or("").to_string()
                    } else {
                        b.original.clone()
                    };
                    let orig = if b.original.is_empty() || b.original == "__module__" || b.original == "*" {
                        derived_local.as_str()
                    } else {
                        b.original.as_str()
                    };
                    let local = if derived_local.is_empty() || derived_local == "*" { orig } else { derived_local.as_str() };
                    if orig.is_empty() && local.is_empty() {
                        continue;
                    }
                    let mut relevant = false;
                    if targets.contains(&sf) {
                        match b.kind {
                            ImportKind::Glob | ImportKind::Dot => {
                                if b.original == "*" || b.original == "static" || orig == name || b.kind == ImportKind::Dot {
                                    scan_locals.push(name.to_string());
                                    relevant = true;
                                }
                            }
                            ImportKind::Namespace => {
                                if !local.is_empty() && local != "*" {
                                    ns_locals.push(local.to_string());
                                    relevant = true;
                                }
                            }
                            _ => {
                                if orig == name || local == name || b.original == name {
                                    scan_locals.push(local.to_string());
                                    relevant = true;
                                }
                            }
                        }
                    } else if matches!(b.kind, ImportKind::Named | ImportKind::Default) && b.original != "*" {
                        let syms = a.find_symbol(targets, orig, 0, &mut HashSet::new());
                        if syms.iter().any(|&id| id == seed) {
                            scan_locals.push(local.to_string());
                            relevant = true;
                        }
                    }
                    if relevant {
                        let ln = imp.start_line.max(1);
                        if !import_lines.contains(&ln) {
                            import_lines.push(ln);
                        }
                    }
                }
            }
            scan_locals.sort();
            scan_locals.dedup();
            if !scan_locals.is_empty() || !ns_locals.is_empty() {
                if masked_opt.is_none() {
                    masked_opt = Some(c_masked_of(a, fi));
                }
                let masked = masked_opt.as_ref().unwrap();
                for ln in 1..=nlines {
                    if import_lines.iter().any(|&il| il == ln) {
                        continue;
                    }
                    if file.parsed.defs.iter().any(|d| d.start_line == ln && (d.name == name || scan_locals.iter().any(|s| *s == d.name))) {
                        continue;
                    }
                    let mut hit = scan_locals.iter().any(|s| c_line_has_word_masked(masked, lines, ln, s));
                    if !hit && !ns_locals.is_empty() && c_line_has_word_masked(masked, lines, ln, name) {
                        hit = ns_locals.iter().any(|s| c_line_has_word_masked(masked, lines, ln, s));
                    }
                    if hit && !(fi == sf && ln >= sd.start_line && ln <= sd.end_line) {
                        c_add_ref_atom(a, atoms, fi, ln, Role::Related, 0.62, (base * 0.66).min(0.80), 5900 + ln, true);
                    }
                }
            }
        }
        // Implicit visibility: same file, Go same directory/package, GDScript global class_name.
        let lang = a.lang(fi);
        let implicit = if fi == sf {
            true
        } else if non_callable && lang == Lang::Go && a.lang(sf) == Lang::Go {
            a.file_list[sf].parsed.module_name.is_some()
                && a.file_list[sf].parsed.module_name == file.parsed.module_name
                && dirname(a.path(fi)) == dirname(a.path(sf))
        } else if non_callable && lang == Lang::GdScript && a.lang(sf) == Lang::GdScript {
            true
        } else {
            false
        };
        if implicit {
            if masked_opt.is_none() {
                masked_opt = Some(c_masked_of(a, fi));
            }
            let masked = masked_opt.as_ref().unwrap();
            for ln in 1..=nlines {
                if import_lines.iter().any(|&il| il == ln) {
                    continue;
                }
                if fi == sf && ln >= sd.start_line && ln <= sd.end_line {
                    continue;
                }
                if file.parsed.defs.iter().any(|d| d.start_line == ln && d.name == name) {
                    continue;
                }
                if c_line_has_word_masked(masked, lines, ln, name) {
                    let already = atoms.iter().any(|x| x.fi == fi && x.start == ln && x.end == ln);
                    if !already {
                        c_add_ref_atom(a, atoms, fi, ln, Role::Related, 0.56, (base * 0.60).min(0.74), 5850 + ln, true);
                    }
                }
            }
        }
    }
}

/// Barrel/re-export lines on paths from callers/test files to a callable seed.
fn c_apply_callable_barrels(
    a: &Analyzer,
    sf: usize,
    base: f32,
    direct_callers: &[DefId],
    test_files: &HashMap<usize, usize>,
    atoms: &mut Vec<CAtom>,
) {
    let mut consumer_files: Vec<usize> = direct_callers.iter().map(|id| a.def_fi(*id)).collect();
    for &tf in test_files.keys() {
        if !consumer_files.contains(&tf) {
            consumer_files.push(tf);
        }
    }
    consumer_files.sort_unstable();
    consumer_files.dedup();
    let mut added = 0usize;
    for cf in consumer_files {
        if cf == sf || added >= 6 {
            continue;
        }
        let imps = &a.file_list[cf].parsed.imports;
        let cf_targets = match a.import_targets.get(cf) {
            Some(v) => v,
            None => continue,
        };
        for (ii, _imp) in imps.iter().enumerate() {
            let targets = match cf_targets.get(ii) {
                Some(t) => t,
                None => continue,
            };
            for &t in targets {
                if t == sf || t == cf {
                    continue;
                }
                let Some(t_targets) = a.import_targets.get(t) else { continue };
                for (jj, imp2) in a.file_list[t].parsed.imports.iter().enumerate() {
                    let reaches = t_targets.get(jj).map(|v| v.contains(&sf)).unwrap_or(false);
                    if reaches {
                        let ln = imp2.start_line.max(1);
                        let already = atoms.iter().any(|x| x.fi == t && x.start == ln && x.end == ln);
                        if !already {
                            c_add_ref_atom(a, atoms, t, ln, Role::Import, 0.48, (base * 0.60).min(0.72), 4350 + ln, true);
                            added += 1;
                        }
                    }
                }
            }
        }
    }
}

/// Tight-budget long function support: header, guard/branch blocks, tail and call lines.
fn c_apply_long_function(
    a: &Analyzer,
    sf: usize,
    seed: DefId,
    sd: &Def,
    base: f32,
    max_bytes: usize,
    full_cost: usize,
    atoms: &mut Vec<CAtom>,
) {
    if full_cost <= max_bytes || sd.end_line <= sd.start_line {
        return;
    }
    let slines = &a.file_list[sf].lines;
    let text = &a.file_list[sf].text;
    let line_text = |ln: u32| -> &str {
        if ln < 1 || ln as usize > slines.len() {
            return "";
        }
        let i = (ln - 1) as usize;
        &text[slines.start(i)..slines.content_end(i)]
    };
    let header = sd.start_line.max(1);
    let hw = CW_SEED_DEF * c_line_bytes(a, sf, header);
    c_push_atom(a, atoms, CAtom {
        fi: sf, start: header, end: header, role: Role::Definition, weight: hw, score: base,
        rank: 700, is_seed: true, mergeable: false,
    });
    let start = sd.start_line.max(1) + 1;
    let end = sd.end_line.min(slines.len() as u32);
    let mut guards = 0usize;
    for ln in start..=end {
        let t = line_text(ln).trim_start();
        if t.is_empty() {
            continue;
        }
        let is_guard = t.starts_with("if ")
            || t.starts_with("if(")
            || t.starts_with("elif ")
            || t.starts_with("else if")
            || t.starts_with("match ")
            || t.starts_with("switch ");
        if is_guard && guards < 8 {
            let mut gend = end.min(ln + 2);
            while gend > ln {
                let gt = line_text(gend).trim();
                if gt == "}" || gt == "};" || gt == "});" || gt == "end" {
                    gend -= 1;
                } else {
                    break;
                }
            }
            let bytes = slines.span_bytes(ln, gend);
            if bytes > 0 && bytes <= 420 {
                c_push_atom(a, atoms, CAtom {
                    fi: sf, start: ln, end: gend, role: Role::Related,
                    weight: 0.72 * bytes as f32, score: (base * 0.70).min(0.82),
                    rank: 6100 + ln, is_seed: false, mergeable: false,
                });
                guards += 1;
            }
        }
    }
    let _ = seed;
}