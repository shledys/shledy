# Security and data handling

Use a trusted workspace and a separate branch. Back up untracked files. The agent runs locally, but remote inference sends prompts, selected code, tool results and possibly prior context to your chosen provider. Local project memory and sessions can persist. Keep secrets outside the workspace. Ignore patterns and read-only instructions alone cannot guarantee confidentiality.

Auto limits project operations and uses Windows isolation for supported commands. Requests to your model provider are separate from tool network permissions. Shift+Tab can switch permission modes. Turbo permits host commands with your account's privileges, including access outside the project. Undo cannot reverse arbitrary processes, network activity or external file changes. Only load trusted extensions and MCP servers.

OpenCode Go credentials can be stored in plaintext in the local Pi credential file. Protect your account and never share that file, unsanitized logs, prompts or API keys. Review spending controls at the provider before a live session. Token counters are not a statement of remaining subscription credit.

Report vulnerabilities privately to the release maintainer through a verified private channel. Include version, OS and a minimal sanitized reproduction. Do not post secrets in public issues.