# Shledy 0.20 alpha

See [Terminal and providers](docs/mono-020.md) for the interactive shell and catalog.

Local development build for Windows x64 with Node.js 24. The tarball contains the Shledy runtime. npm installs its dependencies separately. No registry release has been made.

~~~powershell
npm install --ignore-scripts --prefix .\shledy-install .\shledy-0.20.0-alpha.1.tgz
$shledy = Resolve-Path .\shledy-install\node_modules\.bin\shledy.cmd
& $shledy --version
& $shledy doctor --json
& $shledy auth status
& $shledy scope --workspace . -- "Fix the bug in src/parser.ts"
~~~

Use `shledy auth login chatgpt` to start SIWC. Use `shledy auth login opencode-go --stdin` with a private pipe to store a Go key in the existing local Pi credential file. The Go file contains the plaintext key. Never type keys into command arguments. Use `shledy auth logout PROVIDER --yes` to sign out. Go logout removes the local key only. The status command reports file presence without validating a login.

Run the following from a trusted project, with the installation outside that project. A live run sends selected project text to the chosen provider and uses its allowance. Make sure that provider's spending settings are appropriate. No paid API fallback is configured.

~~~powershell
& $shledy run --provider opencode-go --effort max -- "Fix the bug in src/parser.ts"
& $shledy diff
& $shledy apply --yes
& $shledy undo
~~~

The planner works on a private snapshot of up to 4096 text files and 32 MiB. The initial selection covers up to 40 files and 5 MiB. The project tool can search the rest of the snapshot and stage creates, replacements, renames and deletions. New directories are implicit. Inspect diff before apply. Undo requires the applied revisions. Start a new session after changing project files outside the agent.

History and project indexes are local to the state directory. Use --state DIR outside the project for durable state. Session files include source copies, answers and prompts. Relevant AGENTS.md files, bounded prior messages and tool output may reach the chosen provider. Ignore rules and secret filters have limits. Keep sensitive material outside the project.

## Optional capabilities

* Use --allow-run test,check,build to allow selected Windows LPAC actions. Add --verify test for a final test and one repair round within the same request limit. The Node test runner, syntax checks and temporary TS transpilation work on standalone sources. No dependency install, package scripts or arbitrary shell. Use shledy exec --workspace DIR -- node src/script.js for a standalone script. Treat all diagnostics as untrusted.
* Use --team --max-requests 9 for two parallel read-only advisers and a final patch review. The input to each is a bounded excerpt. Use --json to see the review.
* Pass --skill FILE or --extensions FILE explicitly outside the project. The latter accepts JSON with guidance, skills (name to absolute path), mcpServers (name to command, args and allow). Command must be an absolute executable and allow lists the exact trusted tools. Stdio MCP servers run as your user outside LPAC. Only configure trusted programs. Tools may have side effects.
* Use --provider ollama --model MODEL for loopback port 11434. Other opt-in API profiles include openai-api (OPENAI_API_KEY), anthropic (ANTHROPIC_API_KEY), gemini (GEMINI_API_KEY) and openrouter (OPENROUTER_API_KEY). Supply --model explicitly. These profiles use Chat Completions compatibility and provider defaults for reasoning. API charges may apply. A resume with explicit --provider and --model can transmit prior context to a new service.
* shledy update --archive PATH --sha256 HEX --prefix NEW_DIR installs a trusted local archive side by side using offline npm. Requires a populated dependency cache and an existing parent directory. Keep the previous install for rollback.

## Alpha 0.20 command reference

Windows x64, Node 24. Install in a fresh folder outside your projects. Use a trusted archive and compare its SHA-256 with the release checksum before installing. The initial npm install can require network access. The local update command uses the npm cache offline, verifies the new CLI version and writes a Windows launcher. Keep the old directory until you have checked the new version.

For an explicit run profile, save the following JSON in a file outside the workspace. No credentials, executable paths or shell permissions are accepted in profiles.

~~~json
{"provider":"opencode-go","model":"deepseek-v4.1-flash","effort":"max","maxRequests":6,"maxTokens":40000,"timeout":300}
~~~

~~~powershell
$profileFile = Join-Path $HOME 'shledy-go.json'
$state = Join-Path $env:LOCALAPPDATA 'ShledyState'
& $shledy profile-check $profileFile
& $shledy index --workspace . --state $state
& $shledy run --profile-file $profileFile --state $state -- "Review and fix the parser"
~~~

The first two commands are offline. The third sends context to the configured service. Place --profile-file immediately after run or resume. Explicit profiles support chatgpt, opencode-go and ollama. Use regular CLI options for other providers. Indexing is automatic on normal runs. The offline index command precomputes revision-keyed word hashes and reports reuse. Project paths are stored locally. Relative imports can influence selection only among permitted files.

--max-tokens is a per-turn stop threshold on reported input plus output, including cached input. A single response can overshoot. Missing usage stops further calls under this option. Advisers share the threshold and run sequentially when set. A manual resume starts a new budget. Check status and diff before resuming after an interruption. Unconfirmed requests may have consumed allowance. No automatic network replay. A checkpoint before the first request preserves the starting snapshot, not unsaved in-flight edits.

An explicit --extensions file can also contain advisers and plugins. Advisers require --team. Choose two different roles from implementation planner, edge case analyst, compatibility reviewer, performance reviewer and test designer. Plugins are declarative version 1 manifests, with no commands. Example config and a separate plugin file follow. Substitute actual absolute paths outside the project.

~~~json
{"advisers":["test designer","compatibility reviewer"],"plugins":["C:/Shledy/quality.json"]}
~~~
~~~json
{"version":1,"name":"quality","guidance":"Check boundary conditions","skills":{"review":"C:/Shledy/review.md"}}
~~~

Keep secrets out of guidance and skills. Only the top-level owner-selected extensions file can enable MCP processes. Allowlisted MCP tools can modify the system even in a review session. Inspect all executable paths, arguments and scripts first.
