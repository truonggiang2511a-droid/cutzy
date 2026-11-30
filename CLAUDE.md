# CLAUDE.md — Cutzy (micro SaaS: thả video thô < 3 phút → bấm Dựng → nhận video dựng xong)

Đọc file này trước khi sửa. Chủ dự án: Giang (tiếng Việt). Mọi chữ khách thấy: tiếng Việt. Tên biến/hàm: tiếng Anh.
Không nói "đã chạy được / build được" khi chưa chạy lệnh thật và thấy kết quả. Giang cho phép tự sửa file này khi thấy thiếu/sai so với code (kiểm trước khi ghi).

## 0. Cách làm việc với Giang
- Hiểu mục tiêu thật (khách chỉ tải video lên / dán link Drive, bấm Dựng là có video đẹp, cắt lỗi chuẩn, chữ + chuyển cảnh hợp lý), đề xuất cách tối ưu
  kèm 1–2 phương án khác ngắn nếu đáng; yêu cầu rõ thì làm luôn. Rủi ro thật (tốn tiền, mất dữ liệu, hỏng khách/quảng cáo) nói 1–2 câu kèm cách né.
- Quy trình: nhánh mới → test → ảnh duyệt → Giang nói "đưa lên" mới gộp `main` (push main = Workers Builds tự deploy).
- Giang dùng điện thoại: trả lời ngắn, liệt kê rõ việc Claude làm / việc Giang làm.
- Dự án TÁCH RIÊNG: không sửa repo `dung-video-ai`, `dung-video-ai-xuong`, `crewzy`, `vi-tri-studio`. Bộ dựng được CHÉP sang `render/engine/`.

## 1. Kiến trúc
```
Trình duyệt ──(tải từng khúc 10 MB)──▶ Worker "cutzy" (Cloudflare) ──▶ R2 cutzy-media  (src/<id>/…, out/<id>.mp4)
                                           │  D1 cutzy-db: bảng jobs = HÀNG CHỜ (nguồn sự thật), runners
                                           ▲
Máy dựng Docker trên VPS ──(hỏi lấy việc mỗi 3 s, HTTPS ra ngoài, KHÔNG mở cổng)──┘
   tải video → engine (FFmpeg + Whisper/Vision qua Worker + Claude Haiku + HyperFrames) → tải MP4 lên → xoá /app/work/job_<id>
```
Vì sao không Redis/BullMQ (Giang gửi bản yêu cầu 30/11, Claude đề xuất D1, Giang cho làm thử): Worker không nói chuyện được với BullMQ; bảng D1
vẫn có số thứ tự hàng chờ, ưu tiên (`priority`), thử lại 3 lần (`attempts`), việc treo tự quay về hàng chờ (`lease_until`, 120 s, máy báo tiến độ là gia hạn).
Thêm sức = chạy thêm container (`--scale`) hoặc thêm VPS cùng `.env` → tự chia việc (lệnh `UPDATE … WHERE id=(SELECT … LIMIT 1) RETURNING` là nguyên tử).

| Phần | File | Ghi chú |
|---|---|---|
| Worker | `src/index.js` | Không thư viện ngoài. Route bên dưới |
| Cấu hình | `wrangler.jsonc` | D1 `DB` (cutzy-db `30a69994-e03f-4440-b431-6be30df33fac`, APAC, tạo 30/11 qua kết nối Cloudflare, bảng đã tạo + ghi 0001 vào d1_migrations), R2 `MEDIA` (cutzy-media, ENAM, tạo 30/11), `AI`, cron 30 phút dọn kho, biến MAX_MB 500 · MAX_SEC 180 · FREE_PER_DAY 5 · KEEP_SRC_DAYS 3 · KEEP_OUT_DAYS 14 · `VIP_UIDS` (ưu tiên) · `KEEP_SOURCE=on` (giữ file gốc sau khi dựng). Secret: `RENDER_SECRET` |
| Bảng | `migrations/0001_jobs.sql` | jobs (uploading → queued → running → done/error), runners |
| Giao diện | `public/index.html`, `app.css`, `app.js`, `fonts/` (Geist + Be Vietnam Pro, OFL) | JS thuần. Mã thiết bị `cz.uid` trong localStorage (bản thử chưa đăng nhập). Kiểm thời lượng bằng `<video>` trước khi gửi |
| Máy dựng | `render/runner.mjs` | Vòng lặp SLOTS việc; tiến độ dễ hiểu cho khách; lỗi "final" (sai file, quá dài, Drive chưa chia sẻ) không thử lại |
| Bộ dựng | `render/engine/` | CHÉP từ `dung-video-ai-xuong` commit `6e440d9` (5/11/2026): `lib/` + `kit/`. Sửa ở đây, ghi lại khác biệt bên dưới |
| Kho mẫu HyperFrames | `render/engine/lib/hfkit.mjs`, `render/engine/registry/captions/*.html` | 1/12 Giang: "hiệu ứng text, đồ hoạ lấy từ HyperFrames hết". Phụ đề = mẫu registry chính thức (`npx hyperframes add caption-*`, v0.9.10, Apache 2.0) chép vào repo, mỗi video **chuyển mẫu**: thay `WORDS`/`TRANSCRIPT` bằng lời thật (giờ timeline), `RAW_GROUPS` = nhóm ≤ 4 chữ theo dòng phụ đề, `KEYWORDS` = chữ AI tô (`hl`), khổ 1920×1080 → W×H, `top:50%` → vùng dưới, font Google → font Việt trong kit (Anton/Mont/BVP; Poppins/Outfit/Gabarito thiếu dấu Việt), GSAP CDN → `kit/gsap.min.js`, màu #FFD700 → màu nhấn phong cách. Ghi `compositions/cap.html` (PHẢI nằm trong `compositions/`: để ở gốc thì lint báo `multiple_root_compositions`) + host `<div data-composition-src>` trong index.html (`gen.mjs capInfo`, `pipeline.writeComposition`); clip karaoke cũ bỏ khỏi HTML nhưng vẫn ở timeline (QC dùng). Kiểu theo phong cách `CAP_BY_STYLE` (bds highlight · sales/sport kinetic-slam · corporate/edu pill-karaoke · food particle-burst · beauty/cinematic weight-shift · interview/vlog neon-accent); `T.captionStyle` ghi đè, `'karaoke'` hoặc `XUONG_HF_CAPTIONS=0` = phụ đề cũ; lỗi chuyển mẫu → tự về karaoke cũ. **Đã thử 12 kiểu** (`node test/hf-captions.mjs [kiểu]` → ảnh /tmp/cz-caps): đẹp 7 kiểu; `off:true` 5 kiểu (emoji-pop chồng emoji, neon-glow mờ, clip-wipe/gradient-fill/matrix-decode không hiện lúc chụp). Đã xuất MP4 thật có phụ đề đúng dấu. **SFX: kho HyperFrames KHÔNG có thư viện tiếng rời** (chỉ bản trộn trong mẫu trình diễn) → giữ `kit/sfx`. Chữ nhấn / nhãn / chuyển cảnh vẫn là mẫu tự làm theo kho (gen.mjs `label`, `fx`, `broll`) — việc tiếp: chuyển lower-third `lt-*` (13 mẫu, id cố định, dài 4,8 s) và chữ `typography` |
| Docker | `render/Dockerfile`, `docker-compose.yml`, `render/.env.mau`, `render/.npmrc` | Node 22 + FFmpeg + Chrome của HyperFrames + font Việt + onnxruntime-node (tìm mặt). `.npmrc` = bỏ tải bản CUDA (không có thì npm ci lỗi 404) |
| Cài VPS | `deploy/cai-vps.sh` | 1 lệnh: Docker, clone /opt/cutzy, hỏi APP_URL / RENDER_SECRET / khoá Claude, SLOTS theo số nhân, `docker compose up -d --build`. Thấy MT5 thì dừng |

### Route Worker
- Khách (header `x-uid`): `POST /api/jobs` {name,size,type,duration,industry,style,format} → {id, part, parts} · hoặc {drive:link} → vào hàng chờ ngay ·
  `PUT /api/jobs/:id/part/:n` (≤ 10 MB) → {etag} · `POST /api/jobs/:id/done` {parts:[{n,etag}]} · `GET /api/jobs/:id` (position, runners, step, pct, video…) ·
  `GET /api/jobs` · `POST /api/jobs/:id/cancel`. Giới hạn: 5 video/ngày/thiết bị, tối đa 2 việc đang chờ.
- `GET /api/media/out/<id>.mp4` (Range, `?dl=1` tải về) · `GET /api/health` (số máy dựng thấy trong 90 s, hàng chờ).
- Máy dựng (`Authorization: Bearer RENDER_SECRET`, `x-runner`): `POST /api/runner/claim` · `GET …/:id/source` · `POST …/:id/progress` {step,pct} ·
  `POST …/:id/fail` {error, final} · `POST …/:id/out-start` · `PUT …/:id/out-part/:n` · `POST …/:id/out-done` {parts, duration, qc, cut}.
- `POST /api/transcribe` (Whisper large v3 turbo, `language: vi`) và `POST /api/vision` (Llama 4 Scout) — CHỈ nhận chữ ký máy dựng
  (`x-pro-ts` + `x-pro-sign` = HMAC-SHA256(RENDER_SECRET, ts+"\n"+path), lệch ≤ 5 phút; engine ký bằng `lib/pro.mjs` với XUONG_SECRET = RENDER_SECRET). Chép từ `dung-video-ai/worker.js`.

### Máy dựng — biến môi trường (`render/.env`)
APP_URL, RENDER_SECRET, ANTHROPIC_API_KEY (không có → `XUONG_AI=local`: bộ dựng theo luật, không AI), SLOTS (2 cho 8 vCPU/16 GB), RUNNER_ID.
Engine đọc thêm: XUONG_CRF (20), XUONG_MAXRATE (10M), XUONG_VOICE=0 (tắt lọc giọng), XUONG_HWENC.

## 2. Kiểm thử (máy ảo Linux 2 nhân / 8 GB, 30/11/2026 — đã chạy thật)
- `cd test && npx wrangler d1 migrations apply cutzy-db --local -c wrangler.local.jsonc && npx wrangler dev -c wrangler.local.jsonc --port 8787`
  (`test/wrangler.local.jsonc` = bản bỏ binding AI vì AI chỉ chạy được khi đã đăng nhập Cloudflare → chép lời lỗi, bộ dựng vẫn chạy). `.dev.vars`: `RENDER_SECRET=test-secret-123`.
- Video thử: `ffmpeg -f lavfi -i testsrc2=s=1080x1920:r=30:d=40 -f lavfi -i "aevalsrc=0.4*sin(2*PI*220*t)*lt(mod(t\,6.5)\,5):s=48000:d=40" … thu.mp4` (40 MB → 4 khúc).
- `node test/client.mjs test/thu.mp4` (giả lập trình duyệt) → `cd render && APP_URL=http://127.0.0.1:8787 RENDER_SECRET=test-secret-123 SLOTS=1 node runner.mjs`
  hoặc Docker `docker run --network host --shm-size 1g -e APP_URL=… -e RENDER_SECRET=… cutzy-render`.
- Kết quả: tải lên 4 khúc → hàng chờ → máy dựng nhận → MP4 1080×1920 30 fps H.264/AAC 40 s → R2 → xem được có Range → thư mục việc đã xoá.
  **Thời gian: 213 s cho video 40 s trên 2 nhân** (đổi file ~35 s, xuất HyperFrames ~150 s). Cần đo lại trên VPS 8 nhân trước khi chốt giá gói.
- Docker trong máy ảo Claude: Docker Hub hay báo 429 → dùng `public.ecr.aws/docker/library/node:22-bookworm-slim`; máy ảo cần chép CA proxy (xem ~/.ccr/README.md) — VPS thật KHÔNG cần.

## 3. Việc tiếp theo (chưa làm)
1. Thử thật trên Cloudflare (AI binding) với 5–10 video thô thật của khách → soi chỗ cắt, chữ, chuyển cảnh.
2. Xuất nhanh hơn: thử FFmpeg lo cắt/zoom/âm thanh, HyperFrames chỉ vẽ lớp chữ trong suốt rồi chồng lên; hoặc giảm `--experimental-fast-capture` sang fps thấp cho lớp chữ.
3. Xem ngay trên trình duyệt (trình phát HyperFrames của `dung-video-ai-xuong/ui`) trong lúc MP4 xuất nền.
4. Nút "Cắt sai chỗ này" + lưu lỗi vào bộ test cắt lỗi; sửa bằng chat (engine đã có `chat()` / `applyOps()`).
5. Đăng nhập Google, bảng giá + SePay, trang giới thiệu / chính sách / admin; chọn file Drive bằng Google Picker (quyền drive.file).
6. Nén trên trình duyệt trước khi tải (WebCodecs, như `makeProxy` của dung-video-ai) cho video 4K.
7. Nối sang Social AI (Crewzy) để đăng thẳng.

## 4. Nhật ký
- 1/12/2026 00:2x: phụ đề lấy từ kho HyperFrames (7 kiểu theo phong cách), Giang dặn "làm xong đưa lên app luôn" → gộp main. Máy dựng chạy trên laptop Giang (C:\cutzy, cài bằng deploy/cai-windows.ps1, chưa có khoá Claude). VPS 51.79.188.232 (MT5, Ubuntu 26.04) chỉ 1 GB RAM, ổ còn 1,4 GB → KHÔNG cài máy dựng ở đó.
- 30/11/2026 23:29: repo GitHub truonggiang2511a-droid/cutzy (Giang tạo rỗng, Claude đẩy code; kết nối GitHub của Claude không tạo được repo — 403). Tài khoản Cloudflare = tài khoản có crewzy / dung-video-ai / vi-tri-studio.
- 30/11/2026: tạo repo. Giang: "cho khách dựng video ngắn dưới 3 phút làm một app riêng giống kiểu micro SaaS, khách chỉ cần tải video lên hoặc từ thư mục
  Drive xong bấm dựng tự động dựng nhanh có liền… cắt lỗi phải chuẩn và ghép hiệu ứng text chuyển cảnh hợp lý". Tên tạm Cutzy (Claude đặt, đổi được).
