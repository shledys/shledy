<a href="https://shledy.com/"><img src="docs/shledy.svg" width="100%" alt="Shledy — A coding agent for your terminal. Visit shledy.com"></a>

<p align="center">
  <a href="https://shledy.com/docs.html">Documentation</a> ·
  <a href="https://shledy.com/docs.html#commands">Commands</a> ·
  <a href="https://github.com/shledys/shledy/releases/tag/v0.1.0-alpha.5">Download Alpha 5</a> ·
  <a href="docs/BUILD.md">Build from source</a>
</p>

**Shledy** runs in your terminal and works with the model you choose. Ask it to trace a bug across files, inspect the context it picked, then review the patch before you commit.

## Quick start

Open **PowerShell on Windows x64** and run the [installer](https://shledy.com/install.ps1). It downloads a 44 MB archive (65 MB ZIP on older systems), verifies the [SHA-256 checksum](https://shledy.com/releases/SHA256SUMS.txt) and installs the bundled runtime for your user account. No administrator rights, Node.js or npm required.

```powershell
irm https://shledy.com/install.ps1 | iex
```

From a trusted project directory, start Shledy.

```powershell
shledy
```

Type `/connect` to choose a [provider](https://shledy.com/docs.html#providers), sign in and select a model. Switch models later with `/model`. For OpenAI, choose ChatGPT browser sign-in or enter a separately billed API key. Claude uses an Anthropic API key. Pasted API keys last until exit. OpenCode Go uses a subscription key saved locally in plaintext. Remote providers receive selected project context and may charge for usage.

<a href="https://shledy.com/#example"><img src="docs/session.svg" width="100%" alt="Watch Shledy fix a cart subtotal and show the one-line diff"></a>

[Replay the session with playback controls](https://shledy.com/#example) · Condensed CLI output with scripted model responses.

## Google connections

Choose **Google / Gemini** in `/connect`. Select **Gemini API key** for the Shledy engine or **Google Antigravity** for the external [Antigravity CLI](https://antigravity.google/docs/cli/acp/). Install `agy.exe` under `%LOCALAPPDATA%\agy\bin`. The CLI reuses its Google sign-in or opens your browser. Check your plan and credit settings in Antigravity.

Use `/model` and `/effort` to select options available to your account. Antigravity runs in its own default permission mode in a single trusted folder. Its own rules apply. Changes are direct and Shledy budgets and `/undo` do not apply. Ctrl+C cancels a turn. Use `/new` for a new session.

## While Shledy works

Type a follow-up and press Enter to queue it. Esc cancels the running turn and starts the next queued message after cleanup. Completed commands are not rolled back. The queue lives in this terminal only.

Use `/attach "path"` or `/attach` for the Windows clipboard, then send a message. Use `/detach` to clear attachments. Vision support depends on the provider and model. PNG, JPEG and WebP are supported up to four images and 5 MiB combined.

The footer and `/usage` show provider limits when available. `/tokens` shows usage and timing. With network access, Shledy checks the active connection in the background about once a minute. OpenCode Go reports plan windows, DeepSeek API reports balance, and OpenRouter reports the key limit when set. For ChatGPT, Shledy can start the Microsoft Store Codex app-server locally and compare the signed-in email before requesting Codex limits. The Codex windows may differ from the Shledy allowance or workspace. Other APIs may report request rate limits. Missing data is marked unavailable.

## Try a small fix

Start on a clean branch. For example, imagine a shopping cart that charges for only one item when you order two.

```text
Trace how the cart calculates its subtotal. Show me where quantity
gets lost and explain the smallest fix. Don't edit any files yet.
```

Use `/why` to see how Shledy chose the files. Once you agree on the cause, follow up in the same session.

```text
Fix the subtotal and add a regression test. Two items at $12 each
should cost $24. Leave discounts and tax calculations alone.
```

Inspect `/diff` and run your project's tests. **Auto** can edit project files directly. **Turbo** allows host commands with your account's privileges. Check [permissions](https://shledy.com/docs.html#permissions) before switching with <kbd>Shift</kbd> + <kbd>Tab</kbd>. Some actions cannot be undone.

## Inside a session

| Goal | Commands |
| --- | --- |
| Inspect the files behind an answer | [`/context`](https://shledy.com/docs.html#cmd-context) · `/why` |
| Break a change into reviewable steps | [`/outline`](https://shledy.com/docs.html#plans) · `/plan` · `/next` |
| Bring in parallel advisers | [`/team on`](https://shledy.com/docs.html#plans) · `/team show` |
| Save a project convention or resume work | [`/memory`](https://shledy.com/docs.html#memory) · `/sessions` · `/resume` |
| Check token usage and provider limits | [`/tokens`](https://shledy.com/docs.html#usage) · `/usage` · `/budget` |

<details>
<summary>Installing alongside an earlier preview?</summary>

The public 0.1 series uses a new version sequence. The installer keeps earlier installations. Open a new PowerShell window and run `where.exe shledy` to check which launcher comes first. Run `shledy --version` and `shledy doctor --json` to verify your setup. See [troubleshooting](https://shledy.com/docs.html#recovery) for removal instructions.

</details>

---

[Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [MIT license](LICENSE)
