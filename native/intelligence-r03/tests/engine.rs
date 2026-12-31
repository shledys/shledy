use serde_json::{json, Value};
use shledy_intelligence_r03::Engine;

fn collect(engine: &mut Engine, req: &Value) -> Value {
    let out = engine.collect_json(&req.to_string()).expect("request should be accepted");
    serde_json::from_str(&out).expect("response is JSON")
}

fn try_collect(engine: &mut Engine, req: &Value) -> Result<Value, String> {
    match engine.collect_json(&req.to_string()) {
        Ok(out) => Ok(serde_json::from_str(&out).unwrap()),
        Err(e) => Err(e.to_string()),
    }
}

fn source(path: &str, revision: &str, text: &str) -> Value {
    json!({"path": path, "revision": revision, "text": text})
}

fn line_spans(text: &str) -> Vec<usize> {
    // Start byte offset of every line (LF separated; trailing LF does not add an empty line).
    let mut spans = vec![0usize];
    for (i, b) in text.bytes().enumerate() {
        if b == b'\n' && i + 1 < text.len() {
            spans.push(i + 1);
        }
    }
    if text.is_empty() {
        spans.clear();
    }
    spans
}

/// Byte length of inclusive 1-based line span [start, end] using actual line endings.
fn span_bytes(text: &str, start: u32, end: u32) -> usize {
    let spans = line_spans(text);
    let s = spans[start as usize - 1];
    let e = if (end as usize) < spans.len() { spans[end as usize] } else { text.len() };
    e - s
}

fn line_count(text: &str) -> u32 {
    line_spans(text).len() as u32
}

fn assert_contract(req: &Value, resp: &Value, backend: &str) {
    assert_eq!(resp["backend"], backend, "backend");
    let ranges = resp["ranges"].as_array().expect("ranges array");
    let abstained = resp["abstained"].as_bool().expect("abstained bool");
    let _ = abstained;
    let max_ranges = req["maxRanges"].as_u64().unwrap() as usize;
    let max_bytes = req["maxBytes"].as_u64().unwrap() as usize;
    assert!(ranges.len() <= max_ranges, "maxRanges respected");
    let srcs: Vec<&Value> = req["sources"].as_array().unwrap().iter().collect();
    let mut total_bytes = 0usize;
    let mut per_path: std::collections::HashMap<String, Vec<(u32, u32)>> = std::collections::HashMap::new();
    let roles = ["definition", "caller", "callee", "import", "test", "related"];
    for r in ranges {
        let path = r["path"].as_str().expect("path string");
        let rev = r["revision"].as_str().expect("revision string");
        let src = srcs.iter().find(|s| s["path"].as_str() == Some(path)).unwrap_or_else(|| panic!("unknown path {path}"));
        assert_eq!(rev, src["revision"].as_str().unwrap(), "revision must be current snapshot revision");
        let text = src["text"].as_str().unwrap();
        let start = r["startLine"].as_u64().unwrap() as u32;
        let end = r["endLine"].as_u64().unwrap() as u32;
        assert!(start >= 1 && end >= start && end <= line_count(text), "coordinates in bounds: {path}:{start}-{end} lines={}", line_count(text));
        let role = r["role"].as_str().unwrap();
        assert!(roles.contains(&role), "valid role {role}");
        let score = r["score"].as_f64().unwrap();
        assert!(score.is_finite() && (0.0..=1.0).contains(&score), "score finite in [0,1]");
        total_bytes += span_bytes(text, start, end);
        let entry = per_path.entry(path.to_string()).or_default();
        for (s, e) in entry.iter() {
            assert!(end < *s || start > *e, "overlapping ranges in {path}: [{start},{end}] vs [{s},{e}]");
        }
        entry.push((start, end));
    }
    assert!(total_bytes <= max_bytes, "byte budget respected: {total_bytes} > {max_bytes}");
    // Order must be deterministic/priority: scores non-increasing (implementations may tie).
    let scores: Vec<f64> = ranges.iter().map(|r| r["score"].as_f64().unwrap()).collect();
    for w in scores.windows(2) {
        assert!(w[0] >= w[1], "priority order scores must be non-increasing: {scores:?}");
    }
    if ranges.is_empty() {
        // Empty answers are only returned together with abstention.
        assert!(abstained, "empty response requires abstained=true");
    }
}

#[test]
fn contract_example_and_basic_budget() {
    let mut e = Engine::new();
    let req = json!({
        "task": "Fix subtotal rounding",
        "sources": [source("src/price.ts", "rev1", "export function subtotal() { return 1 }\n")],
        "targets": [{"path": "src/price.ts", "symbol": "subtotal"}],
        "maxBytes": 4096,
        "maxRanges": 6
    });
    let resp = collect(&mut e, &req);
    assert_contract(&req, &resp, "rust");
    assert_eq!(resp["ranges"].as_array().unwrap().len(), 1);
    let r = &resp["ranges"][0];
    assert_eq!(r["path"], "src/price.ts");
    assert_eq!(r["revision"], "rev1");
    assert_eq!(r["startLine"], 1);
    assert_eq!(r["endLine"], 1);
    assert_eq!(r["role"], "definition");
    assert_eq!(r["abstained"], Value::Null); // no such field on range
    assert_eq!(resp["abstained"], false);
    assert!(resp.get("source").is_none() && resp.get("hint").is_none());
}

#[test]
fn rejects_invalid_requests() {
    let mut e = Engine::new();
    let good = json!({
        "task": "t",
        "sources": [source("a.ts", "r", "function a() { return 1 }")],
        "targets": [],
        "maxBytes": 100,
        "maxRanges": 2
    });
    assert!(try_collect(&mut e, &good).is_ok());
    let bad_cases: Vec<(&str, Value)> = vec![
        ("not object", json!([])),
        ("task missing", json!({"sources": [], "targets": [], "maxBytes": 10, "maxRanges": 1})),
        ("task non-string", json!({"task": 5, "sources": [], "targets": [], "maxBytes": 10, "maxRanges": 1})),
        ("absolute path", json!({"task":"t","sources":[source("/etc/passwd","r","x")],"targets":[],"maxBytes":10,"maxRanges":1})),
        ("windows absolute", json!({"task":"t","sources":[source("C:/x.ts","r","x")],"targets":[],"maxBytes":10,"maxRanges":1})),
        ("traversal", json!({"task":"t","sources":[source("../x.ts","r","x")],"targets":[],"maxBytes":10,"maxRanges":1})),
        ("inner traversal", json!({"task":"t","sources":[source("src/../x.ts","r","x")],"targets":[],"maxBytes":10,"maxRanges":1})),
        ("backslash", json!({"task":"t","sources":[source("src\\x.ts","r","x")],"targets":[],"maxBytes":10,"maxRanges":1})),
        ("double slash", json!({"task":"t","sources":[source("src//x.ts","r","x")],"targets":[],"maxBytes":10,"maxRanges":1})),
        ("dot segment", json!({"task":"t","sources":[source("./x.ts","r","x")],"targets":[],"maxBytes":10,"maxRanges":1})),
        ("duplicate identical", json!({"task":"t","sources":[source("a.ts","r1","x"),source("a.ts","r1","x")],"targets":[],"maxBytes":10,"maxRanges":1})),
        ("duplicate conflicting", json!({"task":"t","sources":[source("a.ts","r1","x"),source("a.ts","r2","y")],"targets":[],"maxBytes":10,"maxRanges":1})),
        ("maxBytes zero", json!({"task":"t","sources":[],"targets":[],"maxBytes":0,"maxRanges":1})),
        ("maxBytes negative", json!({"task":"t","sources":[],"targets":[],"maxBytes":-5,"maxRanges":1})),
        ("maxBytes fractional", json!({"task":"t","sources":[],"targets":[],"maxBytes":1.5,"maxRanges":1})),
        ("maxBytes huge", json!({"task":"t","sources":[],"targets":[],"maxBytes":99999999999u64,"maxRanges":1})),
        ("maxRanges zero", json!({"task":"t","sources":[],"targets":[],"maxBytes":10,"maxRanges":0})),
        ("maxRanges huge", json!({"task":"t","sources":[],"targets":[],"maxBytes":10,"maxRanges":1000})),
        ("target traversal", json!({"task":"t","sources":[],"targets":[{"path":"../a.ts","symbol":"x"}],"maxBytes":10,"maxRanges":1})),
        ("target bad symbol", json!({"task":"t","sources":[],"targets":[{"path":"a.ts","symbol":"a b"}],"maxBytes":10,"maxRanges":1})),
        ("sources non-array", json!({"task":"t","sources":{},"targets":[],"maxBytes":10,"maxRanges":1})),
        ("text non-string", json!({"task":"t","sources":[{"path":"a.ts","revision":"r","text":7}],"targets":[],"maxBytes":10,"maxRanges":1})),
        ("control char path", json!({"task":"t","sources":[source("a\u{0000}.ts","r","x")],"targets":[],"maxBytes":10,"maxRanges":1})),
    ];
    for (name, case) in bad_cases {
        let err = try_collect(&mut e, &case).expect_err(name);
        assert!(err.contains("INVALID_REQUEST"), "{name}: {err}");
    }
    // Very large JSON request is rejected before parsing.
    let huge = "x".repeat(shledy_intelligence_r03::model::MAX_REQUEST_BYTES + 5);
    let err = e.collect_json(&huge).unwrap_err().to_string();
    assert!(err.contains("REQUEST_TOO_LARGE"), "{err}");
}

#[test]
fn paths_with_spaces_and_cyrillic_and_crlf_budget() {
    let mut e = Engine::new();
    let text = "// файл с пробелами\r\nexport function ценаТовара() {\r\n  return \" цена \";\r\n}\r\n";
    let req = json!({
        "task": "Исправить ценаТовара",
        "sources": [source("папка с пробелом/цена товара.ts", "rev-я", text)],
        "targets": [{"path": "папка с пробелом/цена товара.ts", "symbol": "ценаТовара"}],
        "maxBytes": 2048,
        "maxRanges": 4
    });
    let resp = collect(&mut e, &req);
    assert_contract(&req, &resp, "rust");
    let ranges = resp["ranges"].as_array().unwrap();
    assert_eq!(ranges[0]["path"], "папка с пробелом/цена товара.ts");
    assert_eq!(ranges[0]["startLine"], 2);
    assert_eq!(ranges[0]["endLine"], 4);
    // Exact bytes for lines 2..=4 include CRLF endings of lines 2 and 3 and final CRLF of line 4.
    let expected = span_bytes(text, 2, 4);
    let r = &resp["ranges"][0];
    let cost = span_bytes(text, r["startLine"].as_u64().unwrap() as u32, r["endLine"].as_u64().unwrap() as u32);
    assert_eq!(cost, expected);
    // Tiny budget cannot fit the definition line: empty + abstained.
    let tiny = json!({
        "task": "цена",
        "sources": [source("папка с пробелом/цена товара.ts", "rev-я", text)],
        "targets": [{"path": "папка с пробелом/цена товара.ts", "symbol": "ценаТовара"}],
        "maxBytes": 10,
        "maxRanges": 4
    });
    let resp = collect(&mut e, &tiny);
    assert_contract(&tiny, &resp, "rust");
    assert_eq!(resp["ranges"].as_array().unwrap().len(), 0);
    assert_eq!(resp["abstained"], true);
}

#[test]
fn decoys_in_comments_and_strings_are_not_definitions_across_languages() {
    let cases = [
        ("src/a.ts", "// export function ghost() { return 1 }\nconst s = \"function ghost() { return 2 }\";\nexport function real() { return 3; }\n", "ghost", "real"),
        ("src/a.py", "# def ghost():\n#     return 1\nname = \"def ghost():\"\ndef real():\n    return 3\n", "ghost", "real"),
        ("src/a.rs", "// pub fn ghost() {}\nconst S: &str = \"pub fn ghost() {}\";\npub fn real() -> i32 { 3 }\n", "ghost", "real"),
        ("src/a.go", "package p\n// func ghost() {}\nconst s = \"func ghost() {}\"\nfunc real() int { return 3 }\n", "ghost", "real"),
        ("src/a.gd", "# func ghost():\n# \treturn 1\nconst S := \"func ghost():\"\nfunc real() -> int:\n\treturn 3\n", "ghost", "real"),
    ];
    let mut e = Engine::new();
    for (path, text, ghost, real) in cases {
        let ghost_req = json!({
            "task": format!("Fix {ghost}"),
            "sources": [source(path, "r", text)],
            "targets": [{"path": path, "symbol": ghost}],
            "maxBytes": 4096, "maxRanges": 4
        });
        let resp = collect(&mut e, &ghost_req);
        assert_contract(&ghost_req, &resp, "rust");
        assert_eq!(resp["ranges"].as_array().unwrap().len(), 0, "{path}: decoy symbol must not resolve");
        assert_eq!(resp["abstained"], true, "{path}");
        let real_req = json!({
            "task": format!("Fix {real}"),
            "sources": [source(path, "r", text)],
            "targets": [{"path": path, "symbol": real}],
            "maxBytes": 4096, "maxRanges": 4
        });
        let resp = collect(&mut e, &real_req);
        assert_contract(&real_req, &resp, "rust");
        assert_eq!(resp["ranges"][0]["role"], "definition", "{path}: real symbol resolves");
        assert_eq!(resp["abstained"], false, "{path}");
    }
}

#[test]
fn multi_language_links_caller_callee_import_and_test() {
    // TypeScript: import disambiguates a same-name function in another module.
    let mut e = Engine::new();
    let ts_req = json!({
        "task": "Fix price subtotal rounding",
        "sources": [
            source("src/price.ts", "r1", "export function round(x: number): number { return Math.round(x); }\nexport function subtotal(v: number): number {\n  return round(v * 100) / 100;\n}\n"),
            source("src/legacy.ts", "r1", "export function round(x: number): number { return x | 0; }\n"),
            source("src/cart.ts", "r1", "import { subtotal } from \"./price\";\nexport function total(x: number) {\n  return subtotal(x);\n}\n"),
            source("src/price.test.ts", "r1", "import { subtotal } from \"./price\";\ntest(\"rounds subtotal\", () => {\n  expect(subtotal(1.005)).toBe(1.01);\n});\n")
        ],
        "targets": [{"path": "src/price.ts", "symbol": "subtotal"}],
        "maxBytes": 6000, "maxRanges": 6
    });
    let resp = collect(&mut e, &ts_req);
    assert_contract(&ts_req, &resp, "rust");
    let roles: Vec<(&str, &str)> = resp["ranges"].as_array().unwrap().iter().map(|r| (r["path"].as_str().unwrap(), r["role"].as_str().unwrap())).collect();
    assert!(roles.contains(&("src/price.ts", "definition")));
    assert!(roles.contains(&("src/cart.ts", "caller")), "{roles:?}");
    assert!(roles.contains(&("src/price.ts", "callee")), "{roles:?}");
    assert!(roles.iter().any(|(p, r)| r == &"import" && (p == &"src/cart.ts" || p == &"src/price.ts")), "{roles:?}");
    assert!(roles.contains(&("src/price.test.ts", "test")), "{roles:?}");
    assert!(!resp["ranges"].as_array().unwrap().iter().any(|r| r["path"] == "src/legacy.ts"), "same-name function in unimported module must not be linked");

    // Python: from-import + direct call + test function.
    let py_req = json!({
        "task": "Fix retry delay",
        "sources": [
            source("app/backoff.py", "p1", "def compute_delay(attempt):\n    return min(60, 2 ** attempt)\n"),
            source("app/legacy.py", "p1", "def compute_delay(attempt):\n    return 1\n"),
            source("app/client.py", "p1", "from app.backoff import compute_delay\n\nclass Client:\n    def send(self):\n        return compute_delay(2)\n"),
            source("tests/test_client.py", "p1", "from app.client import Client\nfrom app.backoff import compute_delay\n\ndef test_delay():\n    assert compute_delay(1) == 2\n")
        ],
        "targets": [{"path": "app/backoff.py", "symbol": "compute_delay"}],
        "maxBytes": 6000, "maxRanges": 6
    });
    let resp = collect(&mut e, &py_req);
    assert_contract(&py_req, &resp, "rust");
    let roles: Vec<(&str, &str)> = resp["ranges"].as_array().unwrap().iter().map(|r| (r["path"].as_str().unwrap(), r["role"].as_str().unwrap())).collect();
    assert!(roles.contains(&("app/backoff.py", "definition")));
    assert!(roles.contains(&("app/client.py", "caller")), "{roles:?}");
    assert!(roles.contains(&("tests/test_client.py", "test")), "{roles:?}");
    assert!(!roles.iter().any(|(p, _)| *p == "app/legacy.py"), "unimported same-name Python function must not be linked");

    // Rust: use crate::module::fn + integration test.
    let rs_req = json!({
        "task": "Fix interest rounding",
        "sources": [
            source("src/lib.rs", "s1", "pub mod rounding;\npub mod ledger;\n"),
            source("src/rounding.rs", "s1", "pub fn round_cents(x: f64) -> i64 {\n    (x * 100.0).round() as i64\n}\n"),
            source("src/legacy.rs", "s1", "pub fn round_cents(x: f64) -> i64 {\n    (x * 100.0) as i64\n}\n"),
            source("src/ledger.rs", "s1", "use crate::rounding::round_cents;\n\npub fn post(amount: f64) -> i64 {\n    round_cents(amount)\n}\n"),
            source("tests/ledger_test.rs", "s1", "use demo::rounding::round_cents;\n\n#[test]\nfn rounds_cents() {\n    assert_eq!(round_cents(1.234), 123);\n}\n")
        ],
        "targets": [{"path": "src/rounding.rs", "symbol": "round_cents"}],
        "maxBytes": 6000, "maxRanges": 6
    });
    let resp = collect(&mut e, &rs_req);
    assert_contract(&rs_req, &resp, "rust");
    let roles: Vec<(&str, &str)> = resp["ranges"].as_array().unwrap().iter().map(|r| (r["path"].as_str().unwrap(), r["role"].as_str().unwrap())).collect();
    assert!(roles.contains(&("src/rounding.rs", "definition")));
    assert!(roles.contains(&("src/ledger.rs", "caller")), "{roles:?}");
    assert!(roles.contains(&("tests/ledger_test.rs", "test")), "{roles:?}");
    assert!(!roles.iter().any(|(p, _)| *p == "src/legacy.rs"), "unimported same-name Rust function must not be linked");

    // Go: same-package call + method receiver + test file.
    let go_req = json!({
        "task": "Fix bucket refill",
        "sources": [
            source("internal/rate/bucket.go", "g1", "package rate\n\ntype Bucket struct {\n\ttokens int\n}\n\nfunc (b *Bucket) Refill() {\n\tb.tokens = b.capacity()\n}\n\nfunc (b *Bucket) capacity() int {\n\treturn 10\n}\n"),
            source("internal/rate/legacy.go", "g1", "package rate\n\nfunc (o *Other) capacity() int {\n\treturn 1\n}\n"),
            source("internal/rate/bucket_test.go", "g1", "package rate\n\nimport \"testing\"\n\nfunc TestRefill(t *testing.T) {\n\tb := &Bucket{}\n\tb.Refill()\n\tif b.tokens != 10 {\n\t\tt.Fatal(\"bad\")\n\t}\n}\n")
        ],
        "targets": [{"path": "internal/rate/bucket.go", "symbol": "Bucket.Refill"}],
        "maxBytes": 6000, "maxRanges": 6
    });
    let resp = collect(&mut e, &go_req);
    assert_contract(&go_req, &resp, "rust");
    let roles: Vec<(&str, &str)> = resp["ranges"].as_array().unwrap().iter().map(|r| (r["path"].as_str().unwrap(), r["role"].as_str().unwrap())).collect();
    assert!(roles.contains(&("internal/rate/bucket.go", "definition")));
    assert!(roles.contains(&("internal/rate/bucket.go", "callee")), "{roles:?}");
    assert!(roles.contains(&("internal/rate/bucket_test.go", "test")), "{roles:?}");

    // GDScript: typed variable receiver + preload import + test function.
    let gd_req = json!({
        "task": "Fix route wrap",
        "sources": [
            source("scripts/route.gd", "d1", "class_name Route\nextends RefCounted\n\nfunc next_index(i: int) -> int:\n\treturn (i + 1) % 4\n"),
            source("scripts/legacy.gd", "d1", "extends Node\n\nfunc next_index(i: int) -> int:\n\treturn i - 1\n"),
            source("scripts/patrol.gd", "d1", "class_name Patrol\nextends Node\n\nvar route: Route\n\nfunc step(i: int) -> int:\n\treturn route.next_index(i)\n"),
            source("tests/test_route.gd", "d1", "extends GutTest\n\nconst RouteScript := preload(\"res://scripts/route.gd\")\n\nfunc test_next_index_wraps() -> void:\n\tvar r := RouteScript.new()\n\tassert_eq(r.next_index(3), 0)\n")
        ],
        "targets": [{"path": "scripts/route.gd", "symbol": "next_index"}],
        "maxBytes": 6000, "maxRanges": 6
    });
    let resp = collect(&mut e, &gd_req);
    assert_contract(&gd_req, &resp, "rust");
    let roles: Vec<(&str, &str)> = resp["ranges"].as_array().unwrap().iter().map(|r| (r["path"].as_str().unwrap(), r["role"].as_str().unwrap())).collect();
    assert!(roles.contains(&("scripts/route.gd", "definition")));
    assert!(roles.contains(&("scripts/patrol.gd", "caller")), "{roles:?}");
    assert!(roles.contains(&("tests/test_route.gd", "test")), "{roles:?}");
    assert!(!roles.iter().any(|(p, _)| *p == "scripts/legacy.gd"), "unimported same-name GDScript function must not be linked");
}

#[test]
fn incremental_snapshot_lifecycle_matches_cold_rebuild_and_never_leaks_stale_data() {
    let mut warm = Engine::new();
    let mut cold = Engine::new();
    let base_sources = vec![
        source("src/price.ts", "rev1", "import { round } from \"./round\";\nexport function subtotal(n: number) {\n  return round(n);\n}\n"),
        source("src/round.ts", "rev1", "export function round(x: number) {\n  return Math.round(x);\n}\n"),
        source("src/cart.ts", "rev1", "import { subtotal } from \"./price\";\nexport function cartTotal(n: number) {\n  return subtotal(n);\n}\n"),
    ];
    let req = |sources: Vec<Value>, task: &str, symbol: &str| {
        json!({"task": task, "sources": sources, "targets": [{"path": "src/price.ts", "symbol": symbol}], "maxBytes": 4096, "maxRanges": 6})
    };

    // 1. Initial build: one parse per file.
    let r1 = req(base_sources.clone(), "Fix subtotal", "subtotal");
    let a = collect(&mut warm, &r1);
    let b = collect(&mut cold, &r1);
    assert_eq!(a, b, "warm vs cold after initial build");
    assert_contract(&r1, &a, "rust");
    let st = serde_json::from_str::<Value>(&warm.stats_json()).unwrap();
    assert_eq!(st["parsed"], 3);
    assert_eq!(st["reused"], 0);

    // 2. Unchanged snapshot: all reused, identical result.
    let a2 = collect(&mut warm, &r1);
    assert_eq!(a, a2);
    let st = serde_json::from_str::<Value>(&warm.stats_json()).unwrap();
    assert_eq!(st["parsed"], 0);
    assert_eq!(st["reused"], 3);

    // 3. Content edit with the SAME revision string: must reparse and never return stale content.
    let mut edited = base_sources.clone();
    edited[0] = source("src/price.ts", "rev1", "import { round } from \"./round\";\nexport function subtotal(n: number) {\n  return Math.floor(n * 100) / 100;\n}\n\nexport function tax(n: number) {\n  return n * 0.2;\n}\n");
    let r_edit = req(edited.clone(), "Fix subtotal", "subtotal");
    let a3 = collect(&mut warm, &r_edit);
    let b3 = collect(&mut cold, &r_edit);
    assert_eq!(a3, b3, "incremental after same-revision edit equals cold");
    assert_contract(&r_edit, &a3, "rust");
    let st = serde_json::from_str::<Value>(&warm.stats_json()).unwrap();
    assert_eq!(st["parsed"], 1);
    assert_eq!(st["reused"], 2);
    assert_eq!(st["changed"], 1);
    let price_range = a3["ranges"].as_array().unwrap().iter().find(|r| r["path"] == "src/price.ts" && r["role"] == "definition").unwrap();
    assert_eq!(price_range["endLine"], 4, "subtotal stays a 3-line body: {a3}");
    // The added tax() function must be visible in the same incremental response (sibling header line 6).
    assert!(
        a3["ranges"].as_array().unwrap().iter().any(|r| r["path"] == "src/price.ts" && r["startLine"] == 6),
        "newly added function must be reflected without waiting for a revision bump: {a3}"
    );

    // 4. Revision change with identical content: parse reused, output carries the new revision.
    let mut revved = edited.clone();
    revved[0] = source("src/price.ts", "rev2", edited[0]["text"].as_str().unwrap());
    let r_rev = req(revved.clone(), "Fix subtotal", "subtotal");
    let a4 = collect(&mut warm, &r_rev);
    let b4 = collect(&mut cold, &r_rev);
    assert_eq!(a4, b4);
    assert_eq!(a4["ranges"][0]["revision"], "rev2");
    assert!(a4["ranges"].as_array().unwrap().iter().all(|r| r["path"] != "src/price.ts" || r["revision"] == "rev2"));
    assert!(a4["ranges"].as_array().unwrap().iter().any(|r| r["path"] == "src/price.ts"), "price.ts must still be present");

    // 5. Rename src/round.ts -> src/money.ts and update the import: incremental equals cold.
    let mut renamed = revved.clone();
    renamed[0] = source("src/price.ts", "rev3", "import { round } from \"./money\";\nexport function subtotal(n: number) {\n  return round(n);\n}\n\nexport function tax(n: number) {\n  return n * 0.2;\n}\n");
    renamed[1] = source("src/money.ts", "rev1", "export function round(x: number) {\n  return Math.round(x);\n}\n");
    renamed[2] = source("src/cart.ts", "rev2", "import { subtotal } from \"./price\";\nexport function cartTotal(n: number) {\n  return subtotal(n);\n}\n");
    let r_ren = req(renamed.clone(), "Fix subtotal", "subtotal");
    let a5 = collect(&mut warm, &r_ren);
    let b5 = collect(&mut cold, &r_ren);
    assert_eq!(a5, b5, "incremental after rename equals cold");
    assert_contract(&r_ren, &a5, "rust");
    assert!(!a5.to_string().contains("src/round.ts"), "renamed-away path must not leak");
    assert!(a5["ranges"].as_array().unwrap().iter().any(|r| r["path"] == "src/money.ts" && r["role"] == "callee"), "{a5}");
    let st = serde_json::from_str::<Value>(&warm.stats_json()).unwrap();
    assert_eq!(st["added"], 1);
    assert_eq!(st["changed"], 1);
    assert_eq!(st["reused"], 1);
    assert_eq!(st["removed"], 1);

    // 6. Delete a file (absence = removal) and drop permission to another.
    let mut shrunk = vec![renamed[0].clone(), renamed[1].clone()];
    shrunk[0] = source("src/price.ts", "rev3", renamed[0]["text"].as_str().unwrap());
    let r_shrunk = req(shrunk.clone(), "Fix subtotal", "subtotal");
    let a6 = collect(&mut warm, &r_shrunk);
    let b6 = collect(&mut cold, &r_shrunk);
    assert_eq!(a6, b6, "incremental after deletion equals cold");
    assert_contract(&r_shrunk, &a6, "rust");
    assert!(!a6.to_string().contains("src/cart.ts"), "deleted/unauthorized file must not appear");
    let st = serde_json::from_str::<Value>(&warm.stats_json()).unwrap();
    assert_eq!(st["removed"], 1);
    assert_eq!(st["files"], 2);

    // 7. A new instance never inherits another instance's index.
    let mut fresh = Engine::new();
    let r_deleted_target = json!({"task": "Fix subtotal", "sources": shrunk.clone(), "targets": [{"path": "src/cart.ts", "symbol": "cartTotal"}], "maxBytes": 4096, "maxRanges": 6});
    let r_missing = collect(&mut fresh, &r_deleted_target);
    assert_eq!(r_missing["ranges"].as_array().unwrap().len(), 0);
    assert_eq!(r_missing["abstained"], true);
    let st_fresh = serde_json::from_str::<Value>(&fresh.stats_json()).unwrap();
    assert_eq!(st_fresh["parsed"], 2);
    assert_eq!(st_fresh["reused"], 0);

    // 8. Shuffling source order produces the same response (determinism).
    let mut reversed = r_shrunk["sources"].as_array().unwrap().clone();
    reversed.reverse();
    let r_order = json!({"task": "Fix subtotal", "sources": reversed, "targets": [{"path": "src/price.ts", "symbol": "subtotal"}], "maxBytes": 4096, "maxRanges": 6});
    let a_order = collect(&mut warm, &r_order);
    assert_eq!(a_order, a6, "source order must not affect output");
}

#[test]
fn ambiguity_abstention_long_lines_large_files_and_task_only() {
    let mut e = Engine::new();
    // Ambiguous unqualified symbol in two classes of the same file -> both candidates, abstained.
    let amb_text = "class A:\n    def helper(self):\n        return 1\n\nclass B:\n    def helper(self):\n        return 2\n";
    let req = json!({"task":"helper","sources":[source("m.py","r",amb_text)],"targets":[{"path":"m.py","symbol":"helper"}],"maxBytes":4096,"maxRanges":6});
    let resp = collect(&mut e, &req);
    assert_contract(&req, &resp, "rust");
    assert_eq!(resp["abstained"], true, "{resp}");
    let ranges = resp["ranges"].as_array().unwrap();
    assert!(ranges.len() >= 2, "both ambiguous definitions returned: {resp}");
    assert!(ranges.iter().all(|r| r["role"] == "definition"));

    // Qualified symbol resolves unambiguously.
    let req = json!({"task":"helper","sources":[source("m.py","r",amb_text)],"targets":[{"path":"m.py","symbol":"A.helper"}],"maxBytes":4096,"maxRanges":6});
    let resp = collect(&mut e, &req);
    assert_contract(&req, &resp, "rust");
    assert_eq!(resp["abstained"], false, "{resp}");
    assert_eq!(resp["ranges"][0]["startLine"], 2);

    // Long line: a definition on a gigantic single line is never returned (line cannot be cut).
    let long_line = format!("export function giant() {{ return \"{}\"; }}", "x".repeat(100_000));
    let req = json!({"task":"giant","sources":[source("big.js","r",&long_line)],"targets":[{"path":"big.js","symbol":"giant"}],"maxBytes":200000,"maxRanges":4});
    let resp = collect(&mut e, &req);
    assert_contract(&req, &resp, "rust");
    assert_eq!(resp["ranges"].as_array().unwrap().len(), 0);
    assert_eq!(resp["abstained"], true);

    // Oversized file (> 1 MiB) is accepted in the snapshot but not indexed -> unresolved target.
    let big = format!("export function huge() {{}}\n{}", "// filler\n".repeat(120_000));
    assert!(big.len() > 1024 * 1024);
    let req = json!({"task":"huge","sources":[source("huge.ts","r",&big)],"targets":[{"path":"huge.ts","symbol":"huge"}],"maxBytes":4096,"maxRanges":4});
    let resp = collect(&mut e, &req);
    assert_contract(&req, &resp, "rust");
    assert_eq!(resp["ranges"].as_array().unwrap().len(), 0);
    assert_eq!(resp["abstained"], true);
    let st = serde_json::from_str::<Value>(&e.stats_json()).unwrap();
    assert_eq!(st["skipped_large"], 1);

    // Empty targets + vague task -> abstain with no ranges.
    let req = json!({"task":"make it better please","sources":[source("m.py","r",amb_text)],"targets":[],"maxBytes":4096,"maxRanges":6});
    let resp = collect(&mut e, &req);
    assert_contract(&req, &resp, "rust");
    assert_eq!(resp["ranges"].as_array().unwrap().len(), 0);
    assert_eq!(resp["abstained"], true);

    // Empty targets + task naming a function -> definition found from task text.
    let req = json!({"task":"Fix helper in class A","sources":[source("m.py","r",amb_text)],"targets":[],"maxBytes":4096,"maxRanges":6});
    let resp = collect(&mut e, &req);
    assert_contract(&req, &resp, "rust");
    assert!(!resp["ranges"].as_array().unwrap().is_empty());
    assert_eq!(resp["ranges"][0]["role"], "definition");

    // Empty snapshot -> abstained.
    let req = json!({"task":"anything","sources":[],"targets":[],"maxBytes":100,"maxRanges":2});
    let resp = collect(&mut e, &req);
    assert_contract(&req, &resp, "rust");
    assert_eq!(resp["abstained"], true);

    // maxRanges=1 and small budget: exact target still returned if it fits.
    let req = json!({"task":"Fix helper","sources":[source("m.py","r",amb_text)],"targets":[{"path":"m.py","symbol":"A.helper"}],"maxBytes":60,"maxRanges":1});
    let resp = collect(&mut e, &req);
    assert_contract(&req, &resp, "rust");
    assert_eq!(resp["ranges"].as_array().unwrap().len(), 1);
    assert_eq!(resp["ranges"][0]["role"], "definition");
}

#[test]
fn instances_are_isolated() {
    let mut a = Engine::new();
    let mut b = Engine::new();
    let req_a = json!({"task":"a","sources":[source("a.ts","r","export function alpha() { return 1 }\n")],"targets":[{"path":"a.ts","symbol":"alpha"}],"maxBytes":1024,"maxRanges":2});
    let req_b = json!({"task":"b","sources":[source("b.ts","r","export function beta() { return 2 }\n")],"targets":[{"path":"b.ts","symbol":"beta"}],"maxBytes":1024,"maxRanges":2});
    let ra = collect(&mut a, &req_a);
    let rb = collect(&mut b, &req_b);
    assert_eq!(ra["ranges"][0]["path"], "a.ts");
    assert_eq!(rb["ranges"][0]["path"], "b.ts");
    let st_a = serde_json::from_str::<Value>(&a.stats_json()).unwrap();
    let st_b = serde_json::from_str::<Value>(&b.stats_json()).unwrap();
    assert_eq!(st_a["files"], 1);
    assert_eq!(st_b["files"], 1);
    assert_eq!(st_a["cumulative_parsed"], 1);
    assert_eq!(st_b["cumulative_parsed"], 1);
}