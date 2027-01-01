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

The generated release directory holds a ZIP, SHA256SUMS.txt and install.ps1. The installer embeds the ZIP digest. Publish neither file from a development checkout. The production host must serve install.ps1 as plain text and the archive under /releases/. For an offline rehearsal, run scripts/test-install.ps1 after building. It substitutes a loopback URL in a temporary copy and avoids permanent PATH changes.

Run `npm.cmd audit` and `npm.cmd run inventory` to check dependencies. Inventory downloads public package archives and checks their integrity without running lifecycle scripts. Review new third-party code, native notices and the source diff before releasing.