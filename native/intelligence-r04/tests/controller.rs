use serde_json::{json, Value};
use shledy_intelligence_r04::Project;
fn load(p: &mut Project, src: &str) -> Value {
    p.dispatch(&json!({"op":"sync","project":"p","writable":["src.py"],"sources":[{"path":"src.py","text":src,"revision":"r1"}]})).unwrap()
}
fn plan(p: &mut Project, limit: u32) -> Value {
    p.dispatch(&json!({"op":"plan","epoch":1,"project":"p","task":"fix price","targets":[{"path":"src.py","symbol":"price"}],"maxBytes":limit,"maxRanges":8})).unwrap()
}
const PY: &str = "def price(x):\n    return x * 2\n";
fn change(p: &mut Project, turn: u32, kind: &str, text: &str) -> Result<Value, &'static str> {
    p.dispatch(&json!({"op":"edit","epoch":1,"project":"p","turn":turn,"operations":[{"path":"src.py","symbol":"price","kind":kind,"text":text,"revision":"r1"}]}))
}
#[test]
fn budget_and_proof() {
    let mut p = Project::default();
    load(&mut p, PY);
    for n in 1..90 {
        let r = plan(&mut p, n);
        assert!(r["bytes"].as_u64().unwrap() <= n as u64);
        assert_eq!(r["bytes"], r["context"].as_str().unwrap().len());
    }
    assert!(change(&mut p, 89, "replace_body", "return x * 4").is_ok());
    plan(&mut p, 1);
    assert!(change(&mut p, 89, "replace_body", "return 1").is_err());
    assert!(change(&mut p, 90, "replace_body", "return 1").is_err());
}
#[test]
fn verify_function_boundaries() {
    let mut p = Project::default();
    load(&mut p, PY);
    plan(&mut p, 150);
    for text in [
        "def other(x):\n    return x",
        "def price(x):\n    return (x",
        "def price(x):\n    return x\ndef rogue():\n    return 0",
    ] {
        assert!(change(&mut p, 1, "replace_function", text).is_err());
    }
    let ok = change(
        &mut p,
        1,
        "replace_function",
        "def price(x):\n    return x + 2",
    )
    .unwrap();
    assert_eq!(ok["patches"][0]["edits"][0]["startByte"], 0);
}
#[test]
fn insert_member_and_ambiguous_names() {
    let mut p = Project::default();
    let mut src = json!({"op":"sync","project":"p","writable":["a.js"],"sources":[{"path":"a.js","revision":"r","text":"class Wallet {\n  get() { return 0; }\n}\n"}]});
    let mut q = json!({"op":"plan","epoch":1,"project":"p","task":"Wallet","targets":[{"path":"a.js","symbol":"Wallet"}],"maxBytes":800,"maxRanges":8});
    let mut e = json!({"op":"edit","project":"p","epoch":1,"turn":1,"operations":[{"path":"a.js","revision":"r","kind":"insert_member","symbol":"Wallet","text":"reset() { return 1; }"}]});
    p.dispatch(&src).unwrap();
    p.dispatch(&q).unwrap();
    assert!(p.dispatch(&e).is_ok());
    src["sources"][0]["revision"] = json!("r2");
    src["sources"][0]["text"] = json!("class Wallet {\n}\nclass Wallet {\n}\n");
    p.dispatch(&src).unwrap();
    q["epoch"] = json!(2);
    p.dispatch(&q).unwrap();
    e["epoch"] = json!(2);
    e["turn"] = json!(2);
    e["operations"][0]["revision"] = json!("r2");
    assert!(p.dispatch(&e).is_err());
}
#[test]
fn revocation_and_reset() {
    let mut p = Project::default();
    load(&mut p, PY);
    let bad = json!({"op":"sync","project":"p","sources":[{"path":"../test","revision":"r","text":"test"}],"writable":[]});
    assert!(p.dispatch(&bad).is_err());
    let graph = json!({"op":"graph","kind":"definitions","project":"p","epoch":1});
    assert!(p.dispatch(&graph).is_err());
    p.dispatch(&json!({"op":"reset"})).unwrap();
    assert_eq!(load(&mut p, PY)["epoch"], 2);
    assert!(p.dispatch(&graph).is_err());
}
#[test]
fn hidden_content_cannot_be_reused_across_projects() {
    let mut p = Project::default();
    load(&mut p, PY);
    assert!(p.dispatch(&json!({"op":"sync","project":"other","sources":[{"path":"src.py","revision":"r1"}],"writable":[]})).is_err());
}
