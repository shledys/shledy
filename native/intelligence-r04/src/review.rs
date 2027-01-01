//! Stateless triage over bounded patch blocks. Never certifies correctness.
use super::{json, Result, V};

fn risk(old: &str, new: &str, kind: &str) -> Option<&'static str> {
    if kind != "edit" {
        return Some("lifecycle");
    }
    let both = format!("{}\n{}", old, new).to_lowercase();
    let has = |tokens: &[&str]| tokens.iter().any(|s| both.contains(s));
    if has(&[
        "export ",
        "module.exports",
        "pub fn ",
        "public ",
        "func _ready(",
    ]) {
        return Some("api");
    }
    if has(&[
        "permission",
        "credential",
        "authorize",
        "exec(",
        "spawn(",
        "unsafe ",
        "token",
        "auth",
        "secret",
        "password",
    ]) {
        return Some("boundary");
    }
    if has(&[
        "collision",
        "mask",
        "intersect_ray",
        " | ",
        " & ",
        "<<",
        ">>",
    ]) {
        return Some("mask");
    }
    if has(&[
        "commit",
        "rollback",
        "refund",
        "cash",
        "balance",
        "inventory",
        "debit",
        "grant",
        "transaction",
        "give_",
        "remove_",
        ".set(",
        "write(",
        "delete ",
        "unlink(",
    ]) {
        return Some("mutation");
    }
    if has(&[
        "return", "throw", "except", "catch", "panic!", "await ", "async ", "lock(", "=>", " if ",
        "if(", "else", "while ", "for ", "match ", "case ", "break", "continue", "assert", "skip(",
        "todo(",
    ]) || both.lines().any(|l| l.trim_start().starts_with("if "))
    {
        return Some("flow");
    }
    if !old.is_empty() && new.is_empty() && !old.trim().is_empty() {
        return Some("removal");
    }
    if old.split_whitespace().eq(new.split_whitespace()) && old != new {
        return Some("whitespace");
    }
    if has(&["=", "(", "[", ":", "+", "-", "*", "/", "<", ">"]) {
        return Some("expression");
    }
    None
}

pub fn review(v: &V) -> Result<V> {
    let chunks = v["chunks"].as_array().ok_or("missing chunks")?;
    if chunks.len() > 128 {
        return Err("too many chunks");
    }
    let mut issues = Vec::new();
    let mut bytes = 0;
    for (i, h) in chunks.iter().enumerate() {
        let old = h["removed"].as_str().ok_or("missing removed")?;
        let new = h["added"].as_str().ok_or("missing added")?;
        bytes += old.len() + new.len();
        if bytes > 32768 {
            return Err("review too large");
        }
        let kind = h["kind"].as_str().ok_or("missing kind")?;
        if let Some(code) = risk(old, new, kind) {
            issues.push(json!({"chunk": i, "code": code}));
        }
    }
    Ok(json!({"count":chunks.len(),"risks":issues}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distinguishes_changes() {
        assert_eq!(
            risk("query(pos, 1 | 2)", "query(pos, 1)", "edit"),
            Some("mask")
        );
        assert_eq!(risk("cash -= cost", "", "edit"), Some("mutation"));
        assert_eq!(risk("", "if valid:", "edit"), Some("flow"));
        assert_eq!(risk("", "authorize()", "edit"), Some("boundary"));
        assert_eq!(risk("a", "b", "delete"), Some("lifecycle"));
        assert_eq!(risk("Hello", "Welcome", "edit"), None);
    }
    #[test]
    fn rejects_invalid_or_huge_input() {
        assert!(review(&json!({"chunks":[null]})).is_err());
        assert!(review(
            &json!({"chunks":[{"added":"x".repeat(32769),"removed":"","kind":"edit"}]})
        )
        .is_err());
        assert!(review(&json!({"chunks":vec![json!(null);129]})).is_err());
    }
}
