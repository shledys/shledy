# Changelog

All notable changes to **Shledy** are documented in this file.

## 0.20.0-alpha.1

First public Windows x64 alpha release.

### Highlights
- **Local Rust Intelligence R04 + R03**: Integrated `shledy-intelligence-r04.exe` as the default local code intelligence engine for bounded, dependency-aware context planning, with transparent fallback to R03 (`shledy_intelligence_r03.node`) and `SHLEDY_INTELLIGENCE=r03` override.
- **Resilient Interactive Retries**: Automatic multi-attempt retry (up to 9 attempts with exponential backoff) and live terminal countdown (`Model unavailable, retrying in Ns (attempt X/9)`) on temporary disconnects and 5xx availability errors without replaying completed tool calls or changing prompt-cache routing keys. Stops immediately with 0 retries on quota, rate-limit (`429`), auth, or `4xx` errors (`Limit reached. Stopped without retrying. Check /usage`).
- **Monochrome Interactive Terminal**: Full-screen B&W TUI with `/` command palette, live streaming token/cache telemetry, `/connect` credential status and local starter models (`ollama`, `lmstudio`, `llama-cpp`, `vllm`), `/sessions` previews, actionable `/resume`, `/usage`, `/diff`, `/apply`, `/undo`, `/why`, and `/quality`.
- **Two Permission Modes (`Auto` / `Turbo`)**: Toggle with `Shift+Tab` or `/permission auto|turbo`. `Auto` keeps commands inside the Windows LPAC sandbox and asks before network access; `Turbo` enables explicit multi-folder work (`/folder link|add`) and host shell on trusted projects.
- **Standalone Windows Installer**: One-line PowerShell install (`irm https://shledy.com/install.ps1 | iex`) with fail-closed `SHA256SUMS.txt` verification, Node 24 check, side-by-side install directories, and Unicode-safe `shledy.cmd` launcher.
