# Build, test and package the Shledy R03 intelligence engine without global PATH changes.
# Usage (from anywhere): powershell -NoProfile -ExecutionPolicy Bypass -File native/intelligence-r03/build.ps1 [-SkipTests] [-DebugTests]
param([switch]$SkipTests, [switch]$DebugTests)
$ErrorActionPreference = "Stop"
$toolRoot = if ($env:SHLEDY_RUST_TOOL_ROOT) { $env:SHLEDY_RUST_TOOL_ROOT } else { Join-Path $env:LOCALAPPDATA "shledy-dev" }
$rt = Join-Path $toolRoot "rustup\toolchains\stable-x86_64-pc-windows-gnu"
$cargo = Join-Path $rt "bin\cargo.exe"
if (!(Test-Path -LiteralPath $cargo)) { throw "Rust toolchain not found at $rt" }
$vars = @('CARGO_HOME','RUSTUP_HOME','RUSTUP_TOOLCHAIN','RUSTFLAGS','PATH','CARGO_TARGET_DIR')
$previous = @{}
foreach ($name in $vars) { $previous[$name] = [Environment]::GetEnvironmentVariable($name,'Process') }
Push-Location -LiteralPath $PSScriptRoot
try {
  $env:CARGO_HOME = Join-Path $toolRoot "cargo"
  $env:RUSTUP_HOME = Join-Path $toolRoot "rustup"
  $env:RUSTUP_TOOLCHAIN = "stable-x86_64-pc-windows-gnu"
  $env:PATH = "$(Join-Path $rt 'bin');$env:PATH"
  # Keep the target directory local to this crate. rust-lld + explicit sysroot avoids
  # the Unicode-path limitation of GNU ld in the Cyrillic worktree path.
  $env:CARGO_TARGET_DIR = Join-Path $PSScriptRoot "target"
  $env:RUSTFLAGS = "--sysroot=$rt -C linker=rust-lld -C linker-flavor=ld.lld"
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  if (!$SkipTests) {
    if ($DebugTests) { & $cargo test --offline --locked } else { & $cargo test --offline --locked --release }
    if ($LASTEXITCODE -ne 0) { throw "cargo test failed ($LASTEXITCODE)" }
  }
  & $cargo build --release --offline --locked
  if ($LASTEXITCODE -ne 0) { throw "cargo build --release failed ($LASTEXITCODE)" }
  $sw.Stop()
  $dll = Join-Path $PSScriptRoot "target\release\shledy_intelligence_r03.dll"
  $nodeAddon = Join-Path $PSScriptRoot "target\release\shledy_intelligence_r03.node"
  if (!(Test-Path -LiteralPath $dll)) { throw "Release DLL not found: $dll" }
  Copy-Item -LiteralPath $dll -Destination $nodeAddon -Force
  $size = (Get-Item -LiteralPath $dll).Length
  Write-Output "Built and packaged $nodeAddon ($size bytes) in $([math]::Round($sw.Elapsed.TotalSeconds,2)) s"
} finally {
  Pop-Location
  foreach ($name in $vars) { [Environment]::SetEnvironmentVariable($name,$previous[$name],'Process') }
}