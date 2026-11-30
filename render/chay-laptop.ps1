# CHAY MAY DUNG CUTZY TREN LAPTOP WINDOWS (khong can Docker). Bam dup CHAY-MAY-DUNG.cmd.
# Lan dau: cai thu vien + Chrome cua HyperFrames, tao file .env (khoa bi mat + khoa Claude). Tu lan sau: chay luon.
param([string]$Ten = "laptop-giang", [switch]$DungChung)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
function Co($c) { return [bool](Get-Command $c -ErrorAction SilentlyContinue) }
foreach ($c in @("node","npm","ffmpeg","ffprobe")) {
  if (-not (Co $c)) { Write-Host "THIẾU $c — cài Node 22 (nodejs.org) và ffmpeg (winget install Gyan.FFmpeg) rồi chạy lại" -ForegroundColor Red; exit 1 }
}
if (-not (Test-Path "node_modules\hyperframes")) {
  Write-Host "== Lần đầu: cài thư viện + Chrome dựng video (3-5 phút) ==" -ForegroundColor Cyan
  npm ci --no-audit --no-fund
  npx hyperframes telemetry disable
  npx hyperframes browser ensure
}
if (-not (Test-Path ".env")) {
  Write-Host "== Tạo cấu hình máy dựng ==" -ForegroundColor Cyan
  $bytes = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $secret = -join ($bytes | ForEach-Object { $_.ToString("x2") })
  # dùng lại khoá Claude của xưởng cũ nếu có (D:\Giang-Workspace\dung-video-ai-xuong\cau-hinh.txt)
  $key = ""
  foreach ($f in @("$PSScriptRoot\..\..\dung-video-ai-xuong\cau-hinh.txt", "D:\Giang-Workspace\dung-video-ai-xuong\cau-hinh.txt")) {
    if (-not $key -and (Test-Path $f)) { $m = Select-String -Path $f -Pattern '^\s*ANTHROPIC_API_KEY\s*=\s*(\S+)' | Select-Object -First 1; if ($m) { $key = $m.Matches[0].Groups[1].Value } }
  }
  if ($key) { Write-Host "Đã lấy khoá Claude từ xưởng cũ" -ForegroundColor Green }
  else { $key = Read-Host "Dán khoá Claude (sk-ant-...) rồi Enter — bỏ trống = dựng theo luật, không AI" }
  @("APP_URL=https://cutzy.truonggiang2511a.workers.dev", "RENDER_SECRET=$secret", "ANTHROPIC_API_KEY=$key", "SLOTS=1", "RUNNER_ID=$Ten") + $(if ($DungChung) { @("XUONG_LOWMEM=1") } else { @() }) | Set-Content -Encoding UTF8 ".env"
  Set-Clipboard -Value $secret
  Write-Host ""
  Write-Host "ĐÃ CHÉP KHOÁ BÍ MẬT VÀO BỘ NHỚ TẠM (Ctrl+V để dán):" -ForegroundColor Yellow
  Write-Host "  $secret" -ForegroundColor Yellow
  Write-Host "Dán vào Cloudflare: Workers & Pages > cutzy > Settings > Variables and Secrets > Add > Type: Secret, Name: RENDER_SECRET > Deploy" -ForegroundColor Yellow
  Read-Host "Dán xong bấm Enter để mở máy dựng"
}
if ($DungChung) {
  # máy dùng chung (VPS chạy MT5): máy dựng + ffmpeg + Chrome con đều ưu tiên thấp → MT5 luôn được CPU trước
  (Get-Process -Id $PID).PriorityClass = "BelowNormal"
  Write-Host "Chế độ dùng chung: ưu tiên thấp, 1 video một lúc" -ForegroundColor Yellow
}
Write-Host "== Máy dựng Cutzy đang chạy — ĐỪNG tắt cửa sổ này, cắm sạc, không cho máy ngủ ==" -ForegroundColor Green
node runner.mjs
