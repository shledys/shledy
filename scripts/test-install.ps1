param([switch]$ForceZip)
$ErrorActionPreference='Stop'
$root=Join-Path $env:TEMP ("alpha-"+[guid]::NewGuid().ToString('N'))
$log=Join-Path $root 'url'
[void][IO.Directory]::CreateDirectory($root)
$proc=Start-Process -FilePath (Get-Command node.exe).Source -WorkingDirectory (Split-Path $PSScriptRoot) -ArgumentList 'scripts/serve.mjs','--test' -WindowStyle Hidden -RedirectStandardOutput $log -PassThru
$before=[Environment]::GetEnvironmentVariable('Path','User')
$old=$env:LOCALAPPDATA
$prev=$env:Path
try{
 for($i=0;$i -lt 80;$i++){if((Test-Path $log) -and (Get-Content $log)){break};Start-Sleep -Milliseconds 100}
 $url=(Get-Content $log -First 1).Trim()
 if($url -notmatch '^http://127\.0\.0\.1:\d+$'){throw 'Invalid local URL'}
 $s=Invoke-RestMethod "$url/install.ps1" -UseBasicParsing
 $s=$s.Replace('https://shledy.com',$url) -replace '(?m)^.*SetEnvironmentVariable.*$',''
 if($s.Contains('SetEnvironmentVariable')){throw 'Refusing PATH write'}
 if($ForceZip){$s=$s.Replace("'liblzma'","'never-match-libxz'")}
 $env:LOCALAPPDATA=$root
 $env:PATH="$env:WINDIR\system32;$env:WINDIR"
 $bad=$s -replace "[a-f0-9]{64}",('0'*64)
 try{Invoke-Expression $bad;throw 'Corrupt digest accepted'}catch{if($_.Exception.Message -notlike '*SHA-256 mismatch*'){throw}}
 $watch=[Diagnostics.Stopwatch]::StartNew()
 Invoke-Expression $s
 Write-Output "Clean install: $($watch.ElapsedMilliseconds) ms"
 $watch.Restart()
 Invoke-Expression $s
 Write-Output "Repeat: $($watch.ElapsedMilliseconds) ms"
 $cmd=Join-Path $root 'Programs\ShledyAlpha\bin\shledy.cmd'
 & $cmd --version
 if($LASTEXITCODE){throw 'launcher'}
 $d=& $cmd doctor --json|ConvertFrom-Json
 if(!$d.ok){throw 'doctor'}
 $dir=(Get-ChildItem "$root\Programs\ShledyAlpha" -Directory -Filter '0.1*')[0].FullName
 & "$dir\node.exe" "$PSScriptRoot\workflow-smoke.mjs" $dir
 if($LASTEXITCODE){throw 'workflow'}
 if([Environment]::GetEnvironmentVariable('Path','User') -ne $before){throw 'PATH changed'}
 Write-Output 'PASS invalid digest, install, repeat, doctor, isolated runtime'
}finally{
 $env:LOCALAPPDATA=$old
 $env:Path=$prev
 if(!$proc.HasExited){$proc.Kill();$proc.WaitForExit()}
 if((Split-Path $root -Parent) -eq $env:TEMP -and (Split-Path $root -Leaf) -match '^alpha-[a-f0-9]{32}$'){Remove-Item -LiteralPath $root -Force -Recurse}
}
