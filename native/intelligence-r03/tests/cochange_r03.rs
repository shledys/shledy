use serde_json::{json, Value};
use shledy_intelligence_r03::cochange::{CoChangeGraph, MAX_COCHANGE_EDGES, MAX_COCHANGE_PATH_BYTES};

fn edge(a: &str, b: &str) -> Value {
    json!({"a": a, "b": b})
}

fn parse(value: Value) -> Result<CoChangeGraph, String> {
    CoChangeGraph::from_json(Some(&value))
}

fn expected_boost(w: f32) -> f32 {
    0.6_f32 * (w / (w + 1.0_f32))
}

#[test]
fn empty_inputs() {
    let from_none = CoChangeGraph::from_json(None).unwrap();
    assert!(from_none.is_empty());
    assert_eq!(from_none.edges_count(), 0);
    assert_eq!(from_none.boost("a.rs", "b.rs"), 0.0);
    assert!(from_none.neighbors("a.rs").is_empty());

    let null = Value::Null;
    let from_null = CoChangeGraph::from_json(Some(&null)).unwrap();
    assert!(from_null.is_empty());
    assert_eq!(from_null.edges_count(), 0);

    let from_array = parse(json!([])).unwrap();
    assert!(from_array.is_empty());
    assert_eq!(from_array.edges_count(), 0);

    let default = CoChangeGraph::default();
    assert!(default.is_empty());
    assert_eq!(default.edges_count(), 0);
    assert_eq!(from_none, default);
    assert_eq!(from_array, default);
}

#[test]
fn valid_edge_is_symmetric_with_default_weight() {
    let g = parse(json!([{"a": "src/a.rs", "b": "src/b.rs"}])).unwrap();
    assert!(!g.is_empty());
    assert_eq!(g.edges_count(), 1);

    let expected = expected_boost(1.0);
    let ab = g.boost("src/a.rs", "src/b.rs");
    let ba = g.boost("src/b.rs", "src/a.rs");
    assert!((ab - expected).abs() < 1e-6, "ab={ab} expected={expected}");
    assert!((ab - 0.3).abs() < 1e-6);
    assert_eq!(ab, ba);

    let na = g.neighbors("src/a.rs");
    let nb = g.neighbors("src/b.rs");
    assert_eq!(na, vec![("src/b.rs".to_string(), ab)]);
    assert_eq!(nb, vec![("src/a.rs".to_string(), ab)]);

    assert_eq!(g.boost("src/a.rs", "src/a.rs"), 0.0);
    assert_eq!(g.boost("src/missing.rs", "src/a.rs"), 0.0);
    assert_eq!(g.boost("src/a.rs", "src/missing.rs"), 0.0);
    assert!(g.neighbors("src/missing.rs").is_empty());
}

#[test]
fn explicit_weights_boost_monotonic_and_bounded() {
    let weights = [1e-9_f64, 0.01, 0.5, 1.0, 2.0, 10.0, 1_000.0, 1_000_000.0];
    let mut edges = Vec::new();
    for (i, w) in weights.iter().enumerate() {
        edges.push(json!({
            "a": "hub/file.rs",
            "b": format!("nb/{i}.rs"),
            "weight": w
        }));
    }
    let g = parse(Value::Array(edges)).unwrap();
    assert_eq!(g.edges_count(), weights.len());

    let mut previous = 0.0_f32;
    for (i, w) in weights.iter().enumerate() {
        let path = format!("nb/{i}.rs");
        let b = g.boost("hub/file.rs", &path);
        assert_eq!(b, g.boost(&path, "hub/file.rs"));
        let expected = expected_boost(*w as f32);
        assert!((b - expected).abs() < 1e-6, "w={w} b={b} expected={expected}");
        assert!(b > 0.0, "boost must stay positive, got {b}");
        assert!(b <= 0.75, "boost must stay <= 0.75, got {b}");
        assert!(b <= 0.6, "the chosen formula stays below 0.6, got {b}");
        assert!(b >= previous, "boost must be monotonic in weight");
        previous = b;
    }
    assert!((g.boost("hub/file.rs", "nb/3.rs") - 0.3).abs() < 1e-6);
}

#[test]
fn tiny_positive_weight_is_accepted_and_boost_stays_positive() {
    let g = parse(json!([{"a": "a.rs", "b": "b.rs", "weight": 1e-300}])).unwrap();
    let b = g.boost("a.rs", "b.rs");
    assert!(b > 0.0);
    assert!(b <= 0.75);
}

#[test]
fn duplicate_edges_take_max_weight_in_both_directions() {
    let edges_a = json!([
        {"a": "a.rs", "b": "b.rs", "weight": 1.0},
        {"a": "b.rs", "b": "a.rs", "weight": 5.0},
        {"a": "a.rs", "b": "b.rs", "weight": 2.0},
        {"a": "b.rs", "b": "a.rs", "weight": 4.0}
    ]);
    let edges_b = json!([
        {"a": "b.rs", "b": "a.rs", "weight": 4.0},
        {"a": "a.rs", "b": "b.rs", "weight": 2.0},
        {"a": "b.rs", "b": "a.rs", "weight": 5.0},
        {"a": "a.rs", "b": "b.rs", "weight": 1.0}
    ]);
    let g1 = parse(edges_a).unwrap();
    let g2 = parse(edges_b).unwrap();
    assert_eq!(g1, g2);
    assert_eq!(g1.edges_count(), 1);
    let expected = expected_boost(5.0);
    assert!((g1.boost("a.rs", "b.rs") - expected).abs() < 1e-6);
    assert!((g1.boost("b.rs", "a.rs") - expected).abs() < 1e-6);
    assert!((g1.boost("a.rs", "b.rs") - 0.5).abs() < 1e-6);
    assert_eq!(g1.neighbors("a.rs"), vec![("b.rs".to_string(), g1.boost("a.rs", "b.rs"))]);
    assert_eq!(g1.neighbors("b.rs"), vec![("a.rs".to_string(), g1.boost("b.rs", "a.rs"))]);
}

#[test]
fn self_edges_are_ignored_after_validation() {
    let only_self = parse(json!([
        {"a": "src/x.rs", "b": "src/x.rs", "weight": 9.0},
        {"a": "src/x.rs", "b": "src/x.rs"}
    ]))
    .unwrap();
    assert!(only_self.is_empty());
    assert_eq!(only_self.edges_count(), 0);
    assert_eq!(only_self.boost("src/x.rs", "src/x.rs"), 0.0);
    assert!(only_self.neighbors("src/x.rs").is_empty());

    let mixed = parse(json!([
        {"a": "src/x.rs", "b": "src/x.rs", "weight": 9.0},
        {"a": "src/x.rs", "b": "src/y.rs", "weight": 1.0}
    ]))
    .unwrap();
    assert!(!mixed.is_empty());
    assert_eq!(mixed.edges_count(), 1);
    assert_eq!(mixed.boost("src/x.rs", "src/x.rs"), 0.0);
    assert_eq!(mixed.neighbors("src/x.rs").len(), 1);
    assert_eq!(mixed.neighbors("src/x.rs")[0].0, "src/y.rs");

    assert!(parse(json!([{"a": "src/x.rs", "b": "src/x.rs", "weight": 0.0}])).is_err());
    assert!(parse(json!([{"a": "../x.rs", "b": "../x.rs"}])).is_err());
}

#[test]
fn neighbors_are_sorted_by_boost_desc_then_path() {
    let g = parse(json!([
        {"a": "hub.rs", "b": "z.rs", "weight": 2.0},
        {"a": "hub.rs", "b": "b.rs", "weight": 2.0},
        {"a": "hub.rs", "b": "a.rs", "weight": 1.0},
        {"a": "hub.rs", "b": "m.rs", "weight": 10.0},
        {"a": "hub.rs", "b": "я.rs", "weight": 2.0}
    ]))
    .unwrap();
    let neighbors = g.neighbors("hub.rs");
    let paths: Vec<&str> = neighbors.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(paths, vec!["m.rs", "b.rs", "z.rs", "я.rs", "a.rs"]);
    for pair in neighbors.windows(2) {
        assert!(pair[0].1 > pair[1].1 || (pair[0].1 == pair[1].1 && pair[0].0 < pair[1].0));
    }
    for (path, boost) in &neighbors {
        assert_eq!(*boost, g.boost("hub.rs", path));
    }
}

#[test]
fn parsing_and_neighbor_order_are_deterministic() {
    let base_edges = vec![
        json!({"a": "src/a.rs", "b": "src/b.rs", "weight": 2.0}),
        json!({"a": "src/a.rs", "b": "src/c.rs", "weight": 2.0}),
        json!({"a": "src/a.rs", "b": "src/d.rs", "weight": 7.0}),
        json!({"a": "src/b.rs", "b": "src/c.rs", "weight": 1.0}),
    ];
    let reference = parse(Value::Array(base_edges.clone())).unwrap();
    let reference_a = reference.neighbors("src/a.rs");
    let reference_b = reference.neighbors("src/b.rs");
    for round in 0..8 {
        let mut edges = base_edges.clone();
        let len = edges.len();
        edges.rotate_left(round % len);
        if round % 2 == 1 {
            edges.reverse();
        }
        let g = parse(Value::Array(edges)).unwrap();
        assert_eq!(g, reference);
        assert_eq!(g.neighbors("src/a.rs"), reference_a);
        assert_eq!(g.neighbors("src/b.rs"), reference_b);
        assert_eq!(g.boost("src/a.rs", "src/b.rs"), reference.boost("src/a.rs", "src/b.rs"));
    }
}

#[test]
fn valid_path_shapes() {
    let long_ok = "a".repeat(MAX_COCHANGE_PATH_BYTES);
    let paths = [
        "src/lib.rs",
        "src/моя папка/файл 1.ts",
        ".gitignore",
        "a/b..c/d",
        "dir.with.dots/file.name.ext",
        "a-b_c/D@1/2file.txt",
        long_ok.as_str(),
    ];
    for (i, path) in paths.iter().enumerate() {
        let edge_value = json!({"a": path, "b": format!("ok/{i}.rs")});
        let g = parse(Value::Array(vec![edge_value]))
            .unwrap_or_else(|e| panic!("path {path:?} should be valid: {e}"));
        assert_eq!(g.edges_count(), 1);
        assert!(g.boost(path, &format!("ok/{i}.rs")) > 0.0);
    }
}

#[test]
fn invalid_paths_are_rejected_in_both_fields() {
    let long_bad = "a".repeat(MAX_COCHANGE_PATH_BYTES + 1);
    let multibyte_bad = "я".repeat(MAX_COCHANGE_PATH_BYTES / 2 + 1);
    let bad_paths: Vec<(&str, &str)> = vec![
        ("", "empty"),
        (" ", "whitespace only"),
        (" a.rs", "leading whitespace"),
        ("a.rs ", "trailing whitespace"),
        ("\ta.rs", "leading tab"),
        ("a.rs\n", "trailing newline"),
        ("/abs/a.rs", "absolute POSIX path"),
        ("\\server\\a.rs", "UNC path"),
        ("src\\a.rs", "backslash"),
        ("C:/a.rs", "Windows drive path"),
        ("C:a.rs", "Windows drive relative path"),
        ("src/a:b.rs", "colon"),
        (":", "colon only"),
        (".", "dot path"),
        ("..", "dot-dot path"),
        ("./a.rs", "leading dot segment"),
        ("a/./b.rs", "inner dot segment"),
        ("a/../b.rs", "inner dot-dot segment"),
        ("a/b/..", "trailing dot-dot segment"),
        ("a//b.rs", "empty segment"),
        ("a/", "trailing slash"),
        ("a\u{0000}b.rs", "NUL control"),
        ("a\nb.rs", "interior newline"),
        ("a\rb.rs", "interior carriage return"),
        ("a\tb.rs", "interior tab"),
        ("a\u{001f}b.rs", "C0 control"),
        ("a\u{007f}b.rs", "DEL control"),
        ("a\u{0085}b.rs", "C1 control"),
        (long_bad.as_str(), "overlong ASCII path"),
        (multibyte_bad.as_str(), "overlong multibyte path"),
    ];
    for (bad, reason) in bad_paths {
        let as_a = parse(json!([{"a": bad, "b": "ok/b.rs"}]));
        assert!(as_a.is_err(), "path {bad:?} ({reason}) should be rejected in field a");
        let as_b = parse(json!([{"a": "ok/a.rs", "b": bad}]));
        assert!(as_b.is_err(), "path {bad:?} ({reason}) should be rejected in field b");
        let err = as_a.unwrap_err();
        assert!(err.contains("cochange"), "error should be prefixed: {err}");
        assert!(err.contains("edge[0]"), "error should identify edge: {err}");
        assert!(err.contains(".a"), "error should identify field: {err}");
    }
}

#[test]
fn invalid_top_level_shapes_are_rejected() {
    for value in [json!(42), json!("edges"), json!(true), json!({}), json!({"a": "a.rs"})] {
        let err = parse(value).unwrap_err();
        assert!(err.contains("cochange"), "unexpected error: {err}");
    }
}

#[test]
fn invalid_edge_shapes_are_rejected() {
    let bad_arrays = [
        json!([1]),
        json!(["edge"]),
        json!([[]]),
        json!([null]),
        json!([true]),
        json!([{}]),
        json!([{"a": "a.rs"}]),
        json!([{"b": "b.rs"}]),
        json!([{"a": "a.rs", "b": "b.rs", "c": 1}]),
        json!([{"a": "a.rs", "b": "b.rs", "w": 1}]),
        json!([{"A": "a.rs", "b": "b.rs"}]),
        json!([{"a": 1, "b": "b.rs"}]),
        json!([{"a": null, "b": "b.rs"}]),
        json!([{"a": true, "b": "b.rs"}]),
        json!([{"a": ["a.rs"], "b": "b.rs"}]),
        json!([{"a": {"p": "a.rs"}, "b": "b.rs"}]),
        json!([{"a": "a.rs", "b": 1}]),
        json!([{"a": "a.rs", "b": null}]),
        json!([{"a": "a.rs", "b": false}]),
        json!([{"a": "a.rs", "b": ["b.rs"]}]),
        json!([{"a": "a.rs", "b": {"p": "b.rs"}}]),
    ];
    for value in bad_arrays {
        let err = parse(value.clone()).unwrap_err();
        assert!(err.contains("cochange"), "shape {value} gave unclear error: {err}");
    }
}

#[test]
fn invalid_weights_are_rejected() {
    let bad_weights = [
        json!("1"),
        json!(null),
        json!(true),
        json!([]),
        json!({}),
        json!(0),
        json!(-0.0),
        json!(-1),
        json!(-1e-9),
        json!(1_000_000.0001_f64),
        json!(1_000_001),
        json!(1e300),
    ];
    for weight in bad_weights {
        let value = json!([{"a": "a.rs", "b": "b.rs", "weight": weight}]);
        let err = parse(value).unwrap_err();
        assert!(err.contains("cochange"), "weight {weight} gave unclear error: {err}");
        assert!(err.contains(".weight"), "weight error should name field: {err}");
    }

    let default = parse(json!([{"a": "a.rs", "b": "b.rs"}])).unwrap();
    assert!((default.boost("a.rs", "b.rs") - expected_boost(1.0)).abs() < 1e-6);
    assert!(parse(json!([{"a": "a.rs", "b": "b.rs", "weight": null}])).is_err());
}

#[test]
fn weight_upper_bound_is_inclusive() {
    let g = parse(json!([{"a": "a.rs", "b": "b.rs", "weight": 1_000_000.0}])).unwrap();
    let b = g.boost("a.rs", "b.rs");
    assert!(b > 0.0);
    assert!(b <= 0.75);
    assert!((b - expected_boost(1_000_000.0)).abs() < 1e-6);

    let err = parse(json!([{"a": "a.rs", "b": "b.rs", "weight": 1_000_000.5}])).unwrap_err();
    assert!(err.contains("exceeds maximum"), "unexpected error: {err}");
}

#[test]
fn edge_array_limit_is_4096_entries() {
    assert_eq!(MAX_COCHANGE_EDGES, 4096);

    let mut edges = Vec::with_capacity(MAX_COCHANGE_EDGES);
    for i in 0..MAX_COCHANGE_EDGES {
        edges.push(json!({
            "a": format!("src/a{i}.rs"),
            "b": format!("src/b{i}.rs"),
            "weight": 1.0 + (i % 7) as f64
        }));
    }
    let g = parse(Value::Array(edges)).unwrap();
    assert_eq!(g.edges_count(), MAX_COCHANGE_EDGES);
    assert!(!g.is_empty());
    assert!(g.boost("src/a4095.rs", "src/b4095.rs") > 0.0);

    let mut too_many = Vec::with_capacity(MAX_COCHANGE_EDGES + 1);
    for i in 0..=MAX_COCHANGE_EDGES {
        too_many.push(edge(&format!("src/a{i}.rs"), &format!("src/b{i}.rs")));
    }
    let err = parse(Value::Array(too_many)).unwrap_err();
    assert!(err.contains("too many edges"), "unexpected error: {err}");

    let self_loops = vec![edge("same.rs", "same.rs"); MAX_COCHANGE_EDGES + 1];
    let err = parse(Value::Array(self_loops)).unwrap_err();
    assert!(err.contains("too many edges"), "unexpected error: {err}");

    let self_only = vec![edge("same.rs", "same.rs"); MAX_COCHANGE_EDGES];
    let g = parse(Value::Array(self_only)).unwrap();
    assert!(g.is_empty());
    assert_eq!(g.edges_count(), 0);
}

#[test]
fn error_is_all_or_nothing() {
    let value = json!([
        {"a": "a.rs", "b": "b.rs"},
        {"a": "bad//path.rs", "b": "c.rs"}
    ]);
    assert!(parse(value).is_err());
}

#[test]
fn boost_for_many_weights_stays_in_documented_range() {
    for w in [1e-12_f64, 1e-6, 0.001, 0.1, 1.0, 3.5, 100.0, 10_000.0, 1e6] {
        let g = parse(json!([{"a": "x.rs", "b": "y.rs", "weight": w}])).unwrap();
        let b = g.boost("x.rs", "y.rs");
        assert!(b > 0.0 && b <= 0.75, "w={w} boost={b}");
        assert!(b.is_finite());
        assert_eq!(g.boost("y.rs", "x.rs"), b);
    }
}
