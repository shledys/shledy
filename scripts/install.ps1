[CmdletBinding()]
param(
  [string]$Archive,

  [string]$Repo = 'shledys/shledy',

  [string]$Tag = 'v0.20.0-alpha.1',

  [string]$Version = '0.20.0-alpha.1',

  [string]$BaseUrl,

  [string]$Sha256,

  [string]$InstallDir,

  [string]$BinDir = (Join-Path $env:LOCALAPPDATA 'Programs\ShledyCode\bin'),

  [string]$NodeExe,

  [switch]$Offline,

  [switch]$AddToPath,

  [switch]$NoPath
)

$ErrorActionPreference = 'Stop'

function Resolve-Node24 {
  param([string]$Explicit)
  $candidates = @()
  if ($Explicit) { $candidates += $Explicit }
  if ($env:SHLEDY_NODE_24) { $candidates += $env:SHLEDY_NODE_24 }
  $bundled = Join-Path $env:LOCALAPPDATA 'Programs\ShledyCode\runtime\node.exe'
  if (Test-Path $bundled) { $candidates += $bundled }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $candidates += $cmd.Source }

  foreach ($c in ($candidates | Select-Object -Unique)) {
    if (-not (Test-Path $c)) { continue }
    $ver = (& $c -p "process.versions.node" 2>$null).Trim()
    if ($ver -match '^24\.') {
      return @{ Path = (Resolve-Path $c).Path; Version = $ver }
    }
  }
  throw 'Node.js 24.x is required. Install Node 24 or pass -NodeExe <path-to-node24.exe>.'
}

function Resolve-NpmCli {
  param([string]$NodePath)
  $candidates = @(@(
    $env:npm_execpath,
    (Join-Path (Split-Path $NodePath -Parent) 'node_modules\npm\bin\npm-cli.js'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node_modules\npm\bin\npm-cli.js'),
    'C:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js'
  ) | Where-Object { $_ -and (Test-Path $_) })
  if (-not $candidates) {
    throw 'npm-cli.js not found. Ensure npm is installed alongside Node.js.'
  }
  return $candidates[0]
}

function Convert-ToCmdPath {
  param([string]$PathValue)
  if ($env:LOCALAPPDATA -and $PathValue.StartsWith($env:LOCALAPPDATA, [System.StringComparison]::OrdinalIgnoreCase)) {
    return '%LOCALAPPDATA%' + $PathValue.Substring($env:LOCALAPPDATA.Length)
  }
  return $PathValue
}

$nodeInfo = Resolve-Node24 -Explicit $NodeExe
$npmCli = Resolve-NpmCli -NodePath $nodeInfo.Path

$remoteMode = [string]::IsNullOrWhiteSpace($Archive)
$tempDir = $null

try {
  if ($remoteMode) {
    if ([string]::IsNullOrWhiteSpace($BaseUrl)) {
      $BaseUrl = "https://github.com/$Repo/releases/download/$Tag"
    }
    $BaseUrl = $BaseUrl.TrimEnd('/')
    if ($BaseUrl -notmatch '^https://' -and $BaseUrl -notmatch '^http://(?:127\.0\.0\.1|\[::1\]):\d+(?:/|$)') {
      throw "Refusing insecure BaseUrl: $BaseUrl (must be https:// or loopback http://)"
    }
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    } catch {}

    $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("shledy-install-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $tempDir | Out-Null

    $archiveName = "shledy-$Version.tgz"
    $sumsPath = Join-Path $tempDir 'SHA256SUMS.txt'
    $archivePath = Join-Path $tempDir $archiveName

    Write-Host "Downloading SHA256SUMS.txt from $BaseUrl ..."
    Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $sumsPath

    $escapedName = [regex]::Escape($archiveName)
    $expected = $null
    foreach ($line in (Get-Content -Path $sumsPath)) {
      if ($line.Trim() -match "^([a-fA-F0-9]{64})\s+\*?$escapedName$") {
        $expected = $Matches[1].ToLowerInvariant()
        break
      }
    }
    if (-not $expected) {
      throw "SHA256SUMS.txt does not contain a valid SHA-256 entry for $archiveName"
    }
    if ($Sha256 -and $Sha256.Trim().ToLowerInvariant() -ne $expected) {
      throw "Provided -Sha256 does not match SHA256SUMS.txt for $archiveName"
    }
    $Sha256 = $expected

    Write-Host "Downloading $archiveName from $BaseUrl ..."
    Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/$archiveName" -OutFile $archivePath
  } else {
    $archivePath = (Resolve-Path $Archive).Path
    if (-not (Test-Path $archivePath -PathType Leaf)) {
      throw "Archive not found: $Archive"
    }
  }

  $actualHash = (Get-FileHash -Path $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($Sha256) {
    $expectedHash = $Sha256.Trim().ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
      throw "SHA-256 mismatch for $archivePath. Expected $expectedHash, got $actualHash"
    }
  }

  $archiveLeaf = [System.IO.Path]::GetFileNameWithoutExtension($archivePath)
  $defaultTag = if ($archiveLeaf -match '^shledy-(.+)$') { $Matches[1] } else { $Version }
  if (-not $InstallDir) {
    $InstallDir = Join-Path $env:LOCALAPPDATA "Programs\Shledy\$defaultTag"
  }
  $InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
  if (Test-Path $InstallDir) {
    $existing = Get-ChildItem -Path $InstallDir -Force -ErrorAction SilentlyContinue
    if ($existing) {
      throw "InstallDir already exists and is not empty: $InstallDir. Choose a fresh side-by-side directory."
    }
  }

  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

  $npmArgs = @($npmCli, 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', $InstallDir)
  if ($Offline) { $npmArgs += '--offline' }
  $npmArgs += $archivePath

  Write-Host "Installing Shledy ($actualHash) into $InstallDir using Node $($nodeInfo.Version)..."
  & $nodeInfo.Path @npmArgs
  if ($LASTEXITCODE -ne 0) {
    throw "npm install failed with exit code $LASTEXITCODE"
  }

  $entry = Join-Path $InstallDir 'node_modules\shledy\scripts\shledy.mjs'
  if (-not (Test-Path $entry)) {
    throw "Installed entry point missing: $entry"
  }

  $verOut = (& $nodeInfo.Path $entry --version).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $verOut.StartsWith('Shledy ')) {
    throw "Installed CLI failed verification: $verOut"
  }

  $launcher = Join-Path $BinDir 'shledy.cmd'
  $nodeCmd = Convert-ToCmdPath -PathValue $nodeInfo.Path
  $entryCmd = Convert-ToCmdPath -PathValue $entry
  $cmdBody = "@echo off`r`nsetlocal`r`n`"$nodeCmd`" `"$entryCmd`" %*`r`n"
  [System.IO.File]::WriteAllText($launcher, $cmdBody, (New-Object System.Text.UTF8Encoding($false)))

  $shouldAddPath = ($AddToPath -or ($remoteMode -and -not $NoPath))
  if ($shouldAddPath) {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @()
    if ($userPath) { $parts = @($userPath -split ';' | Where-Object { $_ }) }
    if (-not ($parts | Where-Object { $_.TrimEnd('\') -ieq $BinDir.TrimEnd('\') })) {
      $newPath = ($parts + $BinDir) -join ';'
      [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
      Write-Host "Added $BinDir to User PATH (open a new terminal to use 'shledy')."
    }
  }

  Write-Host "Verified: $verOut"
  Write-Host "Launcher: $launcher"
  Write-Host "Install:  $InstallDir"
} finally {
  if ($tempDir -and (Test-Path $tempDir)) {
    Remove-Item -Recurse -Force $tempDir -ErrorAction SilentlyContinue
  }
}
