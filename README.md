# Shledy

A terminal coding agent for Windows x64. Choose a provider, inspect the files behind a proposed change, and review the diff from your project directory.

## Windows PowerShell

**Shledy 0.1 Alpha** installs a private runtime and a per-user launcher. No system Node installation or administrator account is required.

```powershell
irm https://shledy.com/install.ps1 | iex
```

Review the [installer](https://shledy.com/install.ps1) and [archive digest](https://github.com/shledys/shledy/releases/tag/v0.1.0-alpha.1) before executing any downloaded script. To test a local build see [building from source](docs/BUILD.md).

If you have an older preview, close it and check `where.exe shledy` after installation. The public 0.1 series uses a new version sequence. Your previous installation is retained.

Open a trusted project and run `shledy`. Choose `/connect`, then `/model`. Ask “Explain the entry point without making changes.” Try a small edit on a clean branch. Check `/diff` and your own Git diff. Use `/exit` to leave.

- [Documentation](https://shledy.com/docs.html) covers providers, permissions, project memory, planning, teams, usage and recovery.
- [Security](SECURITY.md) describes host commands and provider data.
- [Build and test](docs/BUILD.md) includes offline checks.
- [Third-party notices](THIRD_PARTY_NOTICES.md) and [MIT license](LICENSE).

This alpha supports Windows x64 only. Remote models can receive project context and consume your provider allowance. There is no bundled inference subscription.