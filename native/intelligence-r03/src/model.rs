//! Shared data model and bounds for the R01 linked-code intelligence engine.

use serde::Serialize;

// ---- Input/output bounds (documented in README) ----
pub const MAX_SOURCES: usize = 2048;
pub const MAX_TOTAL_SOURCE_BYTES: usize = 8 * 1024 * 1024;
/// Files larger than this stay part of the snapshot identity but are not parsed/indexed.
pub const MAX_INDEXED_FILE_BYTES: usize = 1024 * 1024;
pub const MAX_TASK_BYTES: usize = 64 * 1024;
pub const MAX_REVISION_BYTES: usize = 512;
pub const MAX_PATH_BYTES: usize = 1024;
pub const MAX_TARGETS: usize = 256;
pub const MAX_SYMBOL_BYTES: usize = 256;
pub const MAX_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_OUTPUT_RANGES: usize = 64;
pub const MAX_REQUEST_BYTES: usize = 32 * 1024 * 1024;
/// Any returned line longer than this makes the candidate unusable (line cannot be cut).
pub const MAX_RANGE_LINE_BYTES: usize = 4096;
pub const MAX_DEFS_PER_FILE: usize = 2048;
pub const MAX_IMPORTS_PER_FILE: usize = 512;
/// Cap on total import bindings kept per file (bounds call-resolution work on adversarial inputs).
pub const MAX_TOTAL_IMPORT_BINDINGS_PER_FILE: usize = 2048;
pub const MAX_CALLS_PER_FILE: usize = 16384;

#[derive(Clone, Debug)]
pub struct SourceInput {
    pub path: String,
    pub revision: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TargetInput {
    pub path: String,
    pub symbol: String,
}

#[derive(Clone, Debug)]
pub struct Request {
    pub task: String,
    pub sources: Vec<SourceInput>,
    pub targets: Vec<TargetInput>,
    pub max_bytes: usize,
    pub max_ranges: usize,
    pub cochange: crate::cochange::CoChangeGraph,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Definition,
    Caller,
    Callee,
    Import,
    Test,
    Related,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Definition => "definition",
            Role::Caller => "caller",
            Role::Callee => "callee",
            Role::Import => "import",
            Role::Test => "test",
            Role::Related => "related",
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutRange {
    pub path: String,
    pub revision: String,
    pub start_line: u32,
    pub end_line: u32,
    pub role: Role,
    pub score: f64,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Response {
    pub backend: &'static str,
    pub ranges: Vec<OutRange>,
    pub abstained: bool,
}

impl Response {
    pub fn unavailable() -> Self {
        Response { backend: "unavailable", ranges: Vec::new(), abstained: true }
    }
    pub fn empty_abstained() -> Self {
        Response { backend: "rust", ranges: Vec::new(), abstained: true }
    }
}

/// Line map over the original text. Lines are separated by `\n` (a preceding `\r` is
/// treated as part of the line ending). A trailing newline does not create an extra line.
/// Offsets are byte offsets into the original UTF-8 text.
#[derive(Clone, Debug, Default)]
pub struct LineIndex {
    starts: Vec<usize>,
    content_ends: Vec<usize>,
    full_ends: Vec<usize>,
}

impl LineIndex {
    pub fn new(text: &str) -> Self {
        let bytes = text.as_bytes();
        let mut idx = LineIndex::default();
        let mut line_start = 0usize;
        let mut i = 0usize;
        while i < bytes.len() {
            if bytes[i] == b'\n' {
                idx.starts.push(line_start);
                let cend = if i > line_start && bytes[i - 1] == b'\r' { i - 1 } else { i };
                idx.content_ends.push(cend);
                idx.full_ends.push(i + 1);
                line_start = i + 1;
            }
            i += 1;
        }
        if line_start < bytes.len() {
            idx.starts.push(line_start);
            idx.content_ends.push(bytes.len());
            idx.full_ends.push(bytes.len());
        }
        idx
    }

    pub fn len(&self) -> usize {
        self.starts.len()
    }

    pub fn is_empty(&self) -> bool {
        self.starts.is_empty()
    }

    /// Byte offset of the first byte of line `line_idx` (0-based).
    pub fn start(&self, line_idx: usize) -> usize {
        self.starts[line_idx]
    }

    /// Byte offset just after the line content (before `\r\n` / `\n`).
    pub fn content_end(&self, line_idx: usize) -> usize {
        self.content_ends[line_idx]
    }

    /// Byte offset just after the full line including its terminator.
    pub fn full_end(&self, line_idx: usize) -> usize {
        self.full_ends[line_idx]
    }

    /// 1-based line number containing byte offset `offset` (clamped into the file).
    pub fn line_at(&self, offset: usize) -> u32 {
        if self.starts.is_empty() {
            return 1;
        }
        let pos = match self.starts.binary_search(&offset) {
            Ok(i) => i,
            Err(0) => 0,
            Err(i) => i - 1,
        };
        (pos + 1) as u32
    }

    /// Byte cost of the inclusive 1-based line span [start_line, end_line], using the
    /// original bytes (actual LF/CRLF endings included).
    pub fn span_bytes(&self, start_line: u32, end_line: u32) -> usize {
        if start_line == 0 || end_line < start_line || self.starts.is_empty() {
            return 0;
        }
        let s = (start_line as usize - 1).min(self.starts.len() - 1);
        let e = (end_line as usize - 1).min(self.starts.len() - 1);
        if e < s {
            return 0;
        }
        self.full_ends[e] - self.starts[s]
    }

    pub fn valid_span(&self, start_line: u32, end_line: u32) -> bool {
        start_line >= 1 && end_line >= start_line && (end_line as usize) <= self.len()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum DefKind {
    Function,
    Method,
    Class,
    Struct,
    Enum,
    Trait,
    Interface,
    Type,
    Module,
    Constant,
    Variable,
    Signal,
    Macro,
}

impl DefKind {
    pub fn is_callable(self) -> bool {
        matches!(self, DefKind::Function | DefKind::Method | DefKind::Macro)
    }
    pub fn is_type_like(self) -> bool {
        matches!(
            self,
            DefKind::Class
                | DefKind::Struct
                | DefKind::Enum
                | DefKind::Trait
                | DefKind::Interface
                | DefKind::Type
        )
    }
    pub fn label(self) -> &'static str {
        match self {
            DefKind::Function => "function",
            DefKind::Method => "method",
            DefKind::Class => "class",
            DefKind::Struct => "struct",
            DefKind::Enum => "enum",
            DefKind::Trait => "trait",
            DefKind::Interface => "interface",
            DefKind::Type => "type",
            DefKind::Module => "module",
            DefKind::Constant => "constant",
            DefKind::Variable => "variable",
            DefKind::Signal => "signal",
            DefKind::Macro => "macro",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Def {
    pub name: String,
    pub qual: Option<String>,
    pub kind: DefKind,
    /// 1-based inclusive span of the declaration (body included when recognized).
    pub start_line: u32,
    pub end_line: u32,
    pub header_line: u32,
    /// Byte column of the declared name on `header_line` (used to exclude headers from calls).
    pub header_col: u32,
    pub is_test: bool,
    pub exported: bool,
    pub is_default_export: bool,
    /// Lowercase identifier tokens found in the declaration body (masked code only).
    pub words: Vec<String>,
}

impl Def {
    pub fn new(
        name: impl Into<String>,
        qual: Option<String>,
        kind: DefKind,
        start_line: u32,
        end_line: u32,
        header_line: u32,
        header_col: u32,
    ) -> Self {
        Def {
            name: name.into(),
            qual,
            kind,
            start_line,
            end_line: end_line.max(start_line),
            header_line,
            header_col,
            is_test: false,
            exported: false,
            is_default_export: false,
            words: Vec::new(),
        }
    }
    pub fn qualified(&self) -> Option<String> {
        self.qual.as_ref().map(|q| format!("{}.{}", q, self.name))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImportKind {
    /// A named symbol imported into the local scope (may be renamed).
    Named,
    /// Default export import (JS/TS).
    Default,
    /// Namespace/module alias (`import * as ns`, `import pkg`, Go/Rust/GDScript module alias).
    Namespace,
    /// Side-effect import with no local binding.
    SideEffect,
    /// Dot import (Go): names from the target package are visible unqualified.
    Dot,
    /// Glob import (Rust `*`, Python `*`).
    Glob,
}

#[derive(Clone, Debug)]
pub struct ImportBinding {
    pub local: String,
    pub original: String,
    pub kind: ImportKind,
}

#[derive(Clone, Debug)]
pub struct ImportStmt {
    pub module: String,
    pub start_line: u32,
    pub end_line: u32,
    pub bindings: Vec<ImportBinding>,
}

#[derive(Clone, Debug)]
pub struct CallSite {
    pub callee: String,
    /// Receiver chain written with `.` / `::` (e.g. `self`, `pkg`, `a.b`), if any.
    pub receiver: Option<String>,
    pub line: u32,
    /// Byte column of the callee identifier on its line (used to tell header defaults from bodies).
    pub col: u32,
    pub is_new: bool,
    pub caller_def: Option<usize>,
}

#[derive(Clone, Debug)]
pub struct ParsedFile {
    pub lang: crate::lexer::Lang,
    pub defs: Vec<Def>,
    pub imports: Vec<ImportStmt>,
    pub calls: Vec<CallSite>,
    /// Go `package` name or GDScript `class_name`, when declared.
    pub module_name: Option<String>,
    /// Simple base-class / extends identifiers (Python, JS/TS, GDScript).
    pub bases: Vec<String>,
    /// (variable, type) hints for receiver type inference (e.g. `route: PatrolRoute`, `x = new Foo()`).
    pub typed_vars: Vec<(String, String)>,
    pub truncated: bool,
}

impl ParsedFile {
    pub fn new(lang: crate::lexer::Lang) -> Self {
        ParsedFile {
            lang,
            defs: Vec::new(),
            imports: Vec::new(),
            calls: Vec::new(),
            module_name: None,
            bases: Vec::new(),
            typed_vars: Vec::new(),
            truncated: false,
        }
    }
}