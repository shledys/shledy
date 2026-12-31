# Shledy

Local, project-aware coding agent CLI for Windows x64 (`Node.js 24`).

Website: [shledy.com](https://shledy.com) · Repository: [github.com/shledys/shledy](https://github.com/shledys/shledy) · License: [MIT](LICENSE)

## Highlights

- **Local Rust Intelligence (R04 + R03)**: Builds bounded, dependency-aware context plans from explicit host snapshots with transparent fallback to R03 (`SHLEDY_INTELLIGENCE=r03`).
- **Monochrome Interactive Terminal**: Full-screen B&W TUI with `/` command palette, live token/cache telemetry, and `/diff`, `/apply`, `/undo`, `/why`, `/quality`, `/sessions`, `/resume`.
- **Two Clear Permission Modes**: `Auto` (project snapshot + Windows LPAC sandbox + ask for network) and `Turbo` (explicit multi-folder access and host shell on trusted workspaces). Toggle anytime with `Shift+Tab` or `/permission auto|turbo`.
- **Broad Provider Support**: ChatGPT subscription (SIWC), OpenCode Go subscription, API-key providers (`openai-api`, `anthropic`, `gemini`, `openrouter`, and the bundled models catalog), local servers (`ollama`, `lmstudio`, `llama-cpp`, `vllm`), and custom endpoints.
- **Resilient Interactive Retries**: Automatically retries temporary disconnects and 5xx availability errors up to 9 attempts with exponential backoff and a live countdown (`Model unavailable, retrying in Ns (attempt X/9)`) without replaying completed tool calls or breaking prompt cache routing. Stops immediately with zero retries on quota, rate-limit (`429`), auth, or `4xx` errors.

## Requirements

- Windows 10/11 x64
- Node.js `24.x` (`>=24.0.0 <25`)

## Quick Install (Windows)

One-line PowerShell install (downloads the release archive and verifies `SHA256SUMS.txt` before installing side-by-side):

```powershell
irm https://shledy.com/install.ps1 | iex
```

Or directly from GitHub Releases:

```powershell
irm https://github.com/shledys/shledy/releases/download/v0.20.0-alpha.1/install.ps1 | iex
```

Manual install from a downloaded release tarball:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install.ps1 -Archive .\shledy-0.20.0-alpha.1.tgz -Sha256 <SHA256> -AddToPath
shledy --version
```

## Authentication & Providers

```powershell
# Subscription sign-in
shledy auth login chatgpt
shledy auth login opencode-go --stdin

# Check credential status (local metadata only)
shledy auth status

# Inspect available providers and models
shledy providers
shledy models openai-api
```

Inside the interactive shell (`shledy`), switch providers and models with `/connect`:

```text
/connect opencode-go
/connect chatgpt
/connect openai-api gpt-4.1
/connect ollama qwen2.5-coder:14b
```

## Everyday Workflow

```powershell
# Start interactive monochrome terminal in the current project
shledy

# Or run a single non-interactive task
shledy run --provider opencode-go --effort max -- "Fix the parser edge case"
shledy diff
shledy apply --yes
shledy undo
```

Key slash commands:

- `/connect`, `/model`, `/effort`, `/auth` — provider, model, reasoning effort, and profile selection
- `/permission auto|turbo` (`Shift+Tab`), `/folder` — permission mode and linked directories
- `/budget`, `/usage`, `/tokens` — request/token caps, subscription limits, and session cache telemetry
- `/diff`, `/apply`, `/undo`, `/why`, `/quality` — inspect, confirm, revert, and audit changes
- `/sessions`, `/resume` — list and resume prior sessions

## Development & Verification

```powershell
# Build TypeScript sources
npm run build

# Run offline tests (0 live model calls)
npm run test:mono

# Build public release archive + clean GitHub mirror + site bundle
node scripts/pack-release.mjs
```

## Documentation & Policies

- [Interactive Terminal, Catalog & Permissions](docs/mono-020.md)
- [Alpha 0.20 Command Reference](docs/alpha-010.md)
- [Changelog](CHANGELOG.md)
- [Security Policy](SECURITY.md)
- [Third-Party Notices](THIRD_PARTY_NOTICES.md)
