# CAI MAY DUNG CUTZY LEN VPS / MAY WINDOWS (khong can Docker, khong can git).
# Mo PowerShell, dan 1 dong:
#   irm https://raw.githubusercontent.com/truonggiang2511a-droid/cutzy/main/deploy/cai-windows.ps1 | iex
# Chay lai = cap nhat ban moi (giu nguyen render\.env). File chi dung chu khong dau de chay duoc qua "irm | iex".
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Root = if ($env:CUTZY_DIR) { $env:CUTZY_DIR } else { 'C:\cutzy' }
$Branch = if ($env:CUTZY_BRANCH) { $env:CUTZY_BRANCH } else { 'main' }
$Tools = Join-Path $Root 'tools'
New-Item -ItemType Directory -Force -Path $Tools | Out-Null
function Say($t) { Write-Host "`n== $t ==" -ForegroundColor Cyan }
function AddPath($d) { if ($env:Path -notlike "*$d*") { $env:Path = "$d;$env:Path" }; $u = [Environment]::GetEnvironmentVariable('Path','User'); if ($u -notlike "*$d*") { [Environment]::SetEnvironmentVariable('Path', "$d;$u", 'User') } }
function Has($c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }

Say '1/4 Node.js 22'
$nodeOk = $false
if (Has node) { $v = (node -v) -replace 'v',''; if ([int]($v.Split('.')[0]) -ge 22) { $nodeOk = $true } }
if (-not $nodeOk) {
  $sums = (Invoke-WebRequest 'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt' -UseBasicParsing).Content
  $zip = ([regex]::Match($sums, 'node-v22[\d.]+-win-x64\.zip')).Value
  Write-Host "Tai $zip"
  Invoke-WebRequest "https://nodejs.org/dist/latest-v22.x/$zip" -OutFile "$Tools\node.zip" -UseBasicParsing
  Remove-Item "$Tools\node" -Recurse -Force -ErrorAction SilentlyContinue
  Expand-Archive "$Tools\node.zip" $Tools -Force
  Rename-Item (Join-Path $Tools ($zip -replace '\.zip$','')) 'node'
  Remove-Item "$Tools\node.zip"
}
if (Test-Path "$Tools\node\node.exe") { AddPath "$Tools\node" }
node -v

Say '2/4 FFmpeg'
if (-not (Has ffmpeg)) {
  Invoke-WebRequest 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' -OutFile "$Tools\ffmpeg.zip" -UseBasicParsing
  Remove-Item "$Tools\ffmpeg" -Recurse -Force -ErrorAction SilentlyContinue
  Expand-Archive "$Tools\ffmpeg.zip" "$Tools\ff-tmp" -Force
  Move-Item (Get-ChildItem "$Tools\ff-tmp" -Directory | Select-Object -First 1).FullName "$Tools\ffmpeg"
  Remove-Item "$Tools\ff-tmp","$Tools\ffmpeg.zip" -Recurse -Force
}
if (Test-Path "$Tools\ffmpeg\bin\ffmpeg.exe") { AddPath "$Tools\ffmpeg\bin" }
ffmpeg -hide_banner -version | Select-Object -First 1

Say "3/4 Ma nguon Cutzy (nhanh $Branch)"
$App = Join-Path $Root 'app'
Invoke-WebRequest "https://codeload.github.com/truonggiang2511a-droid/cutzy/zip/refs/heads/$Branch" -OutFile "$Root\code.zip" -UseBasicParsing
Remove-Item "$Root\code-tmp" -Recurse -Force -ErrorAction SilentlyContinue
Expand-Archive "$Root\code.zip" "$Root\code-tmp" -Force
$src = (Get-ChildItem "$Root\code-tmp" -Directory | Select-Object -First 1).FullName
New-Item -ItemType Directory -Force -Path $App | Out-Null
# chep de len, giu render\.env, node_modules, work
robocopy $src $App /E /XD node_modules work /XF .env /NFL /NDL /NJH /NJS /NP | Out-Null
Remove-Item "$Root\code-tmp","$Root\code.zip" -Recurse -Force

Say '4/4 Mo may dung'
$ps = Join-Path $App 'render\chay-laptop.ps1'
$args2 = @('-NoProfile','-ExecutionPolicy','Bypass','-File',$ps,'-Ten',$env:COMPUTERNAME.ToLower())
if ($env:CUTZY_SHARED -ne '0') { $args2 += '-DungChung' }
Start-Process powershell -ArgumentList $args2 -WorkingDirectory (Join-Path $App 'render')
Write-Host "Da mo cua so may dung rieng. Lam theo huong dan trong cua so do." -ForegroundColor Green
