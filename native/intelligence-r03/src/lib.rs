//! Shledy R03 — local linked-code intelligence engine.
//!
//! Pure library over request-provided snapshots: no filesystem reads, no network,
//! no subprocesses and no executable paths taken from analyzed projects.

pub mod cochange;
pub mod contract;
pub mod engine;
pub mod edit;
pub mod lang_cpp;
pub mod lang_cs;
pub mod lang_gd;
pub mod lang_java;
pub mod lang_go;
pub mod lang_js;
pub mod lang_python;
pub mod lang_rust;
pub mod lexer;
pub mod model;
pub mod napi;
pub mod parse;
pub mod rank;

pub const VERSION: &str = "0.8.0-alpha.1";
pub const ABI_VERSION: u32 = 1;
pub const BACKEND: &str = "rust";

pub use engine::{validate_request_value, Engine, EngineError};
pub use model::{OutRange, Request, Response, Role, SourceInput, TargetInput};
