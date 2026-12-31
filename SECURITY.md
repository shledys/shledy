# Security Policy

## Reporting a Vulnerability

If you discover a security issue in Shledy, please report it privately via GitHub Security Advisories at:

- https://github.com/shledys/shledy/security/advisories/new

Please include a minimal reproduction, affected version (`shledy --version`), and impact assessment. Do not post live credentials, tokens, or private repository data in public issues.

## Security Model & Trust Boundaries

- **Explicit Workspace Scope**: Only open Shledy in trusted project directories. Project snapshots exclude common secret and VCS paths (`.git`, `.env*`, `*.pem`, `*.key`, `node_modules`), but ignore rules have limits — keep secrets outside project trees.
- **Auto vs. Turbo**:
  - `Auto` (default) edits only allowed project snapshots, runs verification commands inside a restricted Windows LPAC sandbox, and prompts before public HTTPS GET requests or deletions.
  - `Turbo` grants unrestricted host PowerShell execution (`host_shell`) with your OS account privileges and explicit multi-folder access (`/folder`). Direct host shell side effects cannot be reverted with `/undo`.
- **Credentials**: Subscription and API credentials stay in the local parent process and are never embedded in model prompts or repository files. Never pass API keys on command lines; use environment variables or `shledy auth login opencode-go --stdin`.
- **Release Verification**: Always verify release tarballs against `SHA256SUMS.txt`. The official `install.ps1` script enforces SHA-256 verification fail-closed before installing.
