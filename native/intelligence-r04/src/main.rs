use serde_json::json;
use shledy_intelligence_r04::Project;
use std::io::{self, BufRead, Read, Write};
fn main() -> io::Result<()> {
    let mut project = Project::default();
    let mut input = io::stdin().lock();
    let mut out = io::stdout().lock();
    loop {
        let mut buf = Vec::new();
        if input.by_ref().take(33554433).read_until(b'\n', &mut buf)? == 0 {
            break;
        }
        if buf.len() > 33554432 {
            break;
        }
        let result = serde_json::from_slice(&buf)
            .map_err(|_| "invalid JSON")
            .and_then(|v| project.dispatch(&v));
        let response = match result {
            Ok(value) => json!({"ok":value}),
            Err(e) => json!({"error":e}),
        };
        writeln!(out, "{}", response)?;
        out.flush()?;
    }
    Ok(())
}
