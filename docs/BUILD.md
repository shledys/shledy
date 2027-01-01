# Building Shledy on Windows x64

Use a clean checkout, Windows PowerShell, a matching Node 24.24.0 x64 and npm, Python 3.11+, .NET Framework 4.x x64 compiler, and Rust stable with the x86_64-pc-windows-gnu host. Use the GNU toolchain explicitly in this shell. Keep build inputs in trusted directories.

```powershell
$env:RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-gnu'
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run build
npm.cmd test
node scripts/shledy.mjs doctor --json
python scripts/bundle.py
```

Build tools are only required for contributors. Cargo uses locked dependencies. The Windows compiler creates a new broker and the build pins its hash in dist/broker-pin.mjs. Rebuild after changing native sources. The release packer requires the pinned official Windows Node binary. Keep the accompanying runtime notices synchronized with the toolchain.

The tests run a local loopback provider. No external credentials are needed. To work offline populate the npm and Cargo caches first and set npm_config_offline and CARGO_NET_OFFLINE to true. The site preview runs with `node scripts/serve.mjs` on loopback.

The release directory contains a ZIP and a smaller tar.xz made from the same files. Both SHA-256 digests are in SHA256SUMS.txt and install.ps1. Windows tar builds with liblzma use tar.xz. Other builds use ZIP. Both formats share an installation directory keyed by the ZIP digest.

Publish only reviewed release builds. Serve install.ps1 as plain text and both archives under /releases/. Run scripts/test-install.ps1 after building and repeat with -ForceZip to exercise the compatibility path. These tests use loopback and leave the user PATH unchanged.

Run `npm.cmd audit` and `npm.cmd run inventory` to check dependencies. Inventory downloads public package archives and checks their integrity without running lifecycle scripts. Review new third-party code, native notices and the source diff before releasing.
