# Publishing the Windows alpha

From the repository root on the maintainer's Windows PC, commit the reviewed changes on `main`, then run one command in PowerShell.

```powershell
.\release.cmd
```

This is a **live release**. It increments the last number of `0.1.0-alpha.N`, updates the changelog and documentation, commits the version bump, pushes main, publishes a GitHub prerelease and activates shledy.com. Interactive installations on alpha.7 and later check the signed channel in the background and use a verified update at the next launch. Earlier versions need the manual installer once.

| Command | Effect |
| --- | --- |
| `.\release.cmd --notes "Improve inline code rendering."` | Publish with a custom one-line English summary. |
| `.\release.cmd --dry-run` | Build the next version in a temporary directory with an ephemeral signing key. No Git writes, deployment, real signing or model calls. Package managers may download dependencies. |
| `.\release.cmd --resume` | Retry a failed publication after the release commit. Uses the same commit and saved artifacts. |

## Prerequisites

Use the pinned Windows build tools from [BUILD.md](BUILD.md), Python 3.11+, Git, OpenSSH and GitHub CLI (PATH or `dist/gh-cli/bin/gh.exe`). The Git remote must be `https://github.com/shledys/shledy.git`. Authenticate Git and gh as a maintainer. Configure the deployment host alias locally with `git config --local shledy.deployHost SSH_ALIAS`. The alias must reach the configured Caddy origin with noninteractive SSH and sudo. The publisher reads the existing Windows user-bound DPAPI key in `%LOCALAPPDATA%\ShledyRelease\alpha-signing.dpapi`. Keep that key private. Never regenerate it as part of a release. Existing clients trust its public key.

## Failure handling

Keep `dist/publish/<version>` until both delivery channels are verified. If the build fails before the version commit, fix the cause and start again. After that commit, use `--resume` on the same HEAD. Never overwrite published assets. Check the tag, hashes and channel if a public check fails. A GitHub release can be visible before site activation. The origin checks the prior channel hash under a lock, backs up the web files, verifies archives, switches the installer and pages, and replaces the signed channel last. An origin check failure restores the previous web files. A failure of a later external check does not retract the published release.

The production command only signs and distributes committed, reviewed sources. Recheck dependency licenses, installer trust and any release script changes before running it.