# Shledy 0.20 Windows alpha

Start shledy from a trusted workspace using Node 24. The interactive terminal opens automatically on a TTY of 42 columns or more. SHLEDY_NO_ANIMATION=1 skips startup motion. SHLEDY_PLAIN=1 restores the classic shell. NO_COLOR or --no-color does the same. Noninteractive commands and JSON output bypass animation.

Type / and filter with the keyboard. Arrows select, Tab completes, Enter opens or submits, Escape clears. PgUp and PgDn scroll the current terminal history. The full-screen view restores the terminal on exit. /help lists commands. Examples follow.

    /connect opencode-go
    /connect chatgpt
    /auth work
    /effort medium
    /budget 6 45000
    /permission auto
    /permission turbo
    /folder add "D:\Other project"
    /folder
    /folder 0
    /folder remove 1
    /permission auto
    /sessions
    /resume SESSION_ID -- follow-up
    /usage
    /why
    /quality
    /diff
    /apply
    /undo

Selections apply to this terminal. /auth NAME selects an existing ChatGPT profile. Run shledy auth login chatgpt --auth-profile NAME from your shell to sign in. Go uses a separate private pipe via shledy auth login opencode-go --stdin. Never paste credentials into the menu. Only the existing subscription transports support those logins. No automatic API fallback.

The token guard checks known usage between requests. A single response can exceed the target. /why reports the initial local ranking and prior memory, not the exact transmitted text. /quality reports recorded static checks and verification separately. Unknown fields are not evidence of success. The interactive shell starts in Auto. Noninteractive run and the classic shell retain their original apply semantics.

## Catalog

    shledy providers --json
    shledy models groq
    shledy models groq openai/gpt-oss-120b
    shledy run --provider groq --model openai/gpt-oss-120b -- "Explain this project"

The third command prints the destination, protocol and environment variable name. Verify the destination before supplying a provider-specific key. Catalog routes use a key name bound to the provider and base URL. Existing explicit API providers retain their established key names. The catalog is metadata, not proof of availability, subscription access, model support or pricing. External routes use provider defaults for reasoning. No automatic protocol retries, SDK installation or remote catalog refresh.

Use /connect ollama MODEL, lmstudio, llama-cpp or vllm with trusted local servers. For /connect custom MODEL explicitly set SHLEDY_CUSTOM_BASE_URL including the API version and SHLEDY_CUSTOM_PROTOCOL (chat-completions, messages, responses or generate-content). HTTPS requires SHLEDY_CUSTOM_KEY. Loopback HTTP uses no credentials. Never load these variables from untrusted workspace files.

Catalog derived from anomalyco/opencode 8fcafc40919745699ae4f3d7655a7686e1f2a44e packages/core/src/models-dev/snapshot.txt. See licenses/OpenCode-MIT.txt. To refresh offline run node scripts/catalog-020.mjs FILE SHA256 after checking the source. Review provider and host changes before packaging. Special cloud signing, proprietary OAuth, deployment templates and unrecognized endpoints are excluded. Tool support, schema dialects and reasoning replay can vary by model. No live compatibility certification.

Use npm run quick:020 for local acceptance and npm run pack:alpha for the runtime. The archive requires npm dependencies. For side-by-side installation use scripts/install.ps1 or shledy update --archive FILE --sha256 HASH --prefix NEW_DIRECTORY.

## Local code intelligence (Rust R04)

Shledy uses the local Rust Intelligence R04 engine (`shledy-intelligence-r04.exe`) by default to build bounded, dependency-aware context plans from explicit host snapshots, with transparent fallback to R03 (`shledy_intelligence_r03.node`). Set `SHLEDY_INTELLIGENCE=r03` to force R03.

## Resilient network retries

Interactive turns (without `--max-tokens`) automatically retry temporary upstream disconnects and 5xx availability errors up to 9 total attempts with exponential backoff and a live countdown (`Model unavailable, retrying in Ns (attempt X/9)`), without replaying completed tool calls or altering prompt-cache routing keys. Quota, rate-limit (`429`), auth, and `4xx` errors stop immediately with zero retries (`Limit reached. Stopped without retrying. Check /usage`).

## Interactive permissions on Windows

Use Shift+Tab at the input line or /permission auto and /permission turbo. Model, reasoning and cache settings stay the same. Only use Turbo with trusted projects. Public HTTPS requests can disclose information through their destination and URL. /permission network off disables this tool without disabling the model provider.

|Action|Auto|Turbo|
|---|---|---|
|Read, create or edit allowed project files|Automatic|Automatic|
|Access an explicitly linked directory|Ask|Automatic|
|Run check, test or build inside Windows LPAC|Automatic|Automatic|
|Run a Node script on the disposable snapshot|Ask|Automatic|
|Public HTTPS GET without credentials or redirects|Ask|Automatic|
|Publish deletions or moves|Ask once per removed path|Automatic|
|Live host shell, unrestricted paths and networking|Unavailable|Automatic|

Start with shledy --permission turbo --add-dir "D:\\api" --add-dir "D:\\shared". Use /folder link ABSOLUTE_PATH to add without switching, /folder add ABSOLUTE_PATH to add and select in Turbo, /folder to list and /folder remove N to unlink. Up to 16 nonoverlapping siblings. Switching back to Auto clears linked directories. Reconnect them to undo. Linked diffs and group undo are available in this terminal until exit. Publication checks each revision and attempts rollback on error. This is not an atomic transaction across devices or crashes. Inspect /diff before closing. Diagnostics run on one root at a time. In unrestricted Turbo, host_shell runs directly with your OS account privileges. It can access files outside the project, read secrets, send data, install packages, push changes and delete files without asking. Direct effects are immediate and cannot be reverted via /undo. Project tools still use filtered snapshots. Offline, read-only, --allow-run and explicit network or terminal restrictions disable host_shell. User-configured external MCP servers and provider connections are separate trust boundaries.

At an approval prompt enter 1 for once, 2 until exit or mode change, 3 to remember this exact scope locally, or Enter to deny. A folder approval covers one folder and task mode. A terminal grant includes the snapshot revision. /permission reset forgets all saved approvals and returns to Auto. /permission status shows overrides. Set /permission files read, /permission terminal off or /permission network ask. Terminal and network support ask, off or default. Use default to remove an override. Startup restrictions still apply.

## Live activity

The Go stream reports phases and byte counts only to the terminal. During generation ≈ denotes a rough estimate using four UTF-8 bytes per token. After responses arrive, throughput uses reported output tokens divided by elapsed provider request time including first-token latency. Reasoning is part of output. Missing counters appear as a dash. /usage shows current subscription limits for the selected provider. /usage opencode-go requests live five-hour, weekly and monthly meters with the saved Go credential and displays reset times in local time. /usage chatgpt links to the account usage page. /tokens [session] shows recorded request and token totals. The public launcher rejects demo and offline flags. Internal fixtures remain available to tests.
