#!/usr/bin/env bash
# CÀI MÁY DỰNG CUTZY LÊN VPS (Ubuntu 22.04/24.04, đăng nhập root). Dán 1 lệnh:
#   curl -fsSL https://raw.githubusercontent.com/truonggiang2511a-droid/cutzy/main/deploy/cai-vps.sh | bash
# Chạy lại lần 2 = cập nhật bản mới (git pull + dựng lại container). Không mở cổng nào, không cần tên miền.
set -euo pipefail
DIR=/opt/cutzy
REPO=${REPO:-https://github.com/truonggiang2511a-droid/cutzy.git}
say() { printf '\n\033[1;32m== %s\033[0m\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "Cần chạy bằng root"; exit 1; }
if pgrep -fi 'terminal64|metatrader|wine' >/dev/null 2>&1; then
  echo "⚠ VPS này đang chạy MT5 — máy dựng ăn hết CPU khi xuất video, dễ làm lệch lệnh. Nên dùng VPS riêng."
  echo "  Vẫn muốn cài: chạy lại với CHO_PHEP_DUNG_CHUNG=1 (máy dựng sẽ bị giới hạn 50% CPU)."
  [ -n "${CHO_PHEP_DUNG_CHUNG:-}" ] || exit 1
fi

say "1/4 Docker"
if ! command -v docker >/dev/null; then curl -fsSL https://get.docker.com | sh; fi
systemctl enable --now docker >/dev/null

say "2/4 Lấy mã nguồn"
if [ -d "$DIR/.git" ]; then git -C "$DIR" pull --ff-only; else git clone --depth 1 "$REPO" "$DIR"; fi
cd "$DIR"

say "3/4 Cấu hình"
if [ ! -f render/.env ]; then
  cp render/.env.mau render/.env
  read -rp "Địa chỉ app (Enter = https://cutzy.truonggiang2511a.workers.dev): " APP </dev/tty || true
  read -rp "RENDER_SECRET (giống Secret trên Cloudflare; Enter = tự tạo mới): " SEC </dev/tty || true
  read -rp "Khoá Claude ANTHROPIC_API_KEY (Enter = bỏ qua, dựng theo luật không AI): " KEY </dev/tty || true
  SEC=${SEC:-$(openssl rand -hex 32)}
  sed -i "s#^APP_URL=.*#APP_URL=${APP:-https://cutzy.truonggiang2511a.workers.dev}#; s#^RENDER_SECRET=.*#RENDER_SECRET=$SEC#; s#^ANTHROPIC_API_KEY=.*#ANTHROPIC_API_KEY=$KEY#; s#^RUNNER_ID=.*#RUNNER_ID=$(hostname)#" render/.env
  chmod 600 render/.env
  echo "RENDER_SECRET = $SEC   ← dán chuỗi này vào Cloudflare: Worker cutzy → Settings → Variables and Secrets → RENDER_SECRET (Secret)"
fi
# số việc cùng lúc theo số nhân: 2 nhân / 1 việc, tối đa 3
N=$(nproc); S=$(( N / 4 )); [ $S -lt 1 ] && S=1; [ $S -gt 3 ] && S=3
sed -i "s#^SLOTS=.*#SLOTS=$S#" render/.env
MEM=$(awk '/MemTotal/ {printf "%d", $2/1024/1024*0.8}' /proc/meminfo)
CPU=$(( N > 1 ? N - 1 : 1 ))
[ -n "${CHO_PHEP_DUNG_CHUNG:-}" ] && CPU=$(( N / 2 > 0 ? N / 2 : 1 )) && sed -i "s#^SLOTS=.*#SLOTS=1#" render/.env
printf 'MEM_LIMIT=%sg\nCPUS=%s\n' "${MEM:-4}" "$CPU" > .env

say "4/4 Dựng và chạy máy dựng (lần đầu ~5 phút)"
docker compose up -d --build
sleep 5
docker compose logs --tail 5 render-worker
echo
echo "Xong. Xem nhật ký: cd $DIR && docker compose logs -f   ·   Cập nhật: chạy lại lệnh cài   ·   Dừng: docker compose down"
