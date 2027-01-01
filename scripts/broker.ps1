$ErrorActionPreference='Stop'
$src=Join-Path $PSScriptRoot '..\native\windows'
$fx=Join-Path ([Environment]::GetFolderPath('Windows')) 'Microsoft.NET\Framework64\v4.0.30319'
$out=Join-Path $src 'build\arena'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$exe=Join-Path $out 'arena.exe'
$flags=@('/nologo','/noconfig','/nostdlib+','/platform:x64','/target:exe','/optimize+','/warnaserror+','/define:ARENA_SDK',('/out:'+$exe))
foreach($dll in 'mscorlib.dll','System.dll','System.Core.dll','System.Web.Extensions.dll'){$flags+='/reference:'+(Join-Path $fx $dll)}
foreach($file in 'Win32.cs','Files.cs','Lease.cs','Broker.cs'){$flags+=Join-Path $src $file}
& (Join-Path $fx 'csc.exe') @flags
if($LASTEXITCODE){throw 'Arena helper compilation failed'}
$sha=[System.Security.Cryptography.SHA256]::Create()
try {
 $digest=[BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($exe))).Replace('-','').ToLowerInvariant()
} finally { $sha.Dispose() }
"export default `"$digest`";" | Set-Content "$PSScriptRoot\..\dist\broker-pin.mjs" -Encoding ascii
