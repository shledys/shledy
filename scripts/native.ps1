$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot
$rt=(& rustc --print sysroot)
if($LASTEXITCODE -or !$rt){throw 'Install Rust for x86_64-pc-windows-gnu'}
$env:CARGO_TARGET_DIR=Join-Path $root 'dist\native'
$env:CARGO_ENCODED_RUSTFLAGS=@("--sysroot=$rt",'-C','linker=rust-lld','-C','linker-flavor=ld.lld',"--remap-path-prefix=$env:USERPROFILE=/builder","--remap-path-prefix=$root=/shledy") -join [char]31
foreach($crate in @('r03','r04')){
 $dir=Join-Path $root "native\intelligence-$crate"
 & cargo build --manifest-path "$dir\Cargo.toml" --release --locked
 if($LASTEXITCODE){throw "Native build failed for $crate"}
 New-Item -ItemType Directory -Force "$dir\target\release" | Out-Null
}
Copy-Item "$env:CARGO_TARGET_DIR\release\shledy_intelligence_r03.dll" "$root\native\intelligence-r03\target\release\shledy_intelligence_r03.node" -Force
Copy-Item "$env:CARGO_TARGET_DIR\release\shledy-intelligence-r04.exe" "$root\native\intelligence-r04\target\release" -Force
& "$PSScriptRoot\broker.ps1"