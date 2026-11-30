// MÁY DỰNG CUTZY (chạy trong Docker trên VPS). Không mở cổng nào: tự hỏi Worker lấy việc → tải video → dựng bằng bộ dựng
// của dung-video-ai-xuong (engine/) → tải thành phẩm lên → xoá file tạm. Chạy thêm container / thêm VPS = tự chia tải.
// Biến môi trường: APP_URL, RENDER_SECRET, ANTHROPIC_API_KEY (không có → bộ dựng theo luật, không AI), SLOTS (mặc định 2),
// RUNNER_ID, WORK_DIR (render/work), XUONG_CACHE.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline as pipe } from 'node:stream/promises';
import { spawn } from 'node:child_process';

// đọc render/.env (laptop Windows / chạy không Docker); biến đã có sẵn thì giữ
try {
  for (const l of fs.readFileSync(path.join(import.meta.dirname, '.env'), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && m[2] && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}
const APP = (process.env.APP_URL || '').replace(/\/$/, '');
const SECRET = process.env.RENDER_SECRET || '';
const SLOTS = Math.max(1, +process.env.SLOTS || 2);
const ID = process.env.RUNNER_ID || os.hostname();
const WORK = process.env.WORK_DIR || path.join(import.meta.dirname, 'work'); // nằm dưới thư mục có node_modules → npx hyperframes chạy bản đã cài
const VER = 'cutzy-1';
if (!APP || !SECRET) { console.error('Thiếu APP_URL hoặc RENDER_SECRET (xem render/.env.mau)'); process.exit(1); }

// bộ dựng đọc biến lúc nạp → đặt trước khi import
process.env.XUONG_SECRET = SECRET; // chữ ký gọi /api/transcribe, /api/vision của Worker
process.env.XUONG_AI ||= process.env.ANTHROPIC_API_KEY ? 'api' : 'local';
process.env.XUONG_CPU ||= String(SLOTS);
process.env.XUONG_RENDER ||= String(SLOTS);
process.env.XUONG_CACHE ||= path.join(WORK, 'cache');
const E = await import('./engine/lib/pipeline.mjs');
const { tagBrolls, tagMain } = await import('./engine/lib/vision.mjs');
const { findFaces, warmFaces } = await import('./engine/lib/faces.mjs');
const { qcTimeline } = await import('./engine/lib/qc.mjs');
const { IND, STYLES } = await import('./engine/lib/styles.mjs');

const H = { authorization: `Bearer ${SECRET}`, 'x-runner': ID };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let busy = 0, stopping = false;

async function call(p, body, method = 'POST') {
  const r = await fetch(APP + p, { method, headers: { ...H, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || `HTTP ${r.status}`); e.status = r.status; throw e; }
  return j;
}
const probeDur = (f) => new Promise((ok) => {
  const p = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]);
  let o = ''; p.stdout.on('data', (d) => (o += d)); p.on('close', () => ok(+o.trim() || 0)); p.on('error', () => ok(0));
});

async function download(job, dst) {
  if (job.source) {
    const r = await fetch(APP + job.source, { headers: H });
    if (!r.ok) throw new Error('Không tải được video gốc (' + r.status + ')');
    await pipe(Readable.fromWeb(r.body), fs.createWriteStream(dst));
    return;
  }
  // Google Drive (link chia sẻ "bất kỳ ai có đường liên kết")
  const id = (job.drive || '').match(/\/d\/([\w-]{20,})/)?.[1];
  if (!id) throw Object.assign(new Error('Link Google Drive không đúng'), { final: true });
  const r = await fetch(`https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`, { redirect: 'follow' });
  const type = r.headers.get('content-type') || '';
  if (!r.ok || /text\/html/.test(type)) throw Object.assign(new Error('Không tải được video từ Drive — kiểm tra đã chia sẻ “Bất kỳ ai có đường liên kết” chưa'), { final: true });
  const max = 600 * 1024 * 1024;
  let n = 0;
  const guard = new TransformStream({ transform(c, ctl) { n += c.byteLength; if (n > max) ctl.error(Object.assign(new Error('Video trên Drive quá 600 MB'), { final: true })); else ctl.enqueue(c); } });
  await pipe(Readable.fromWeb(r.body.pipeThrough(guard)), fs.createWriteStream(dst));
}

async function uploadOut(job, file) {
  const { part } = await call(`/api/runner/${job.id}/out-start`);
  const size = fs.statSync(file).size, n = Math.ceil(size / part), parts = [];
  const fd = fs.openSync(file, 'r');
  try {
    for (let i = 0; i < n; i++) {
      const len = Math.min(part, size - i * part), buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, i * part);
      for (let t = 0; ; t++) {
        try {
          const r = await fetch(`${APP}/api/runner/${job.id}/out-part/${i + 1}`, { method: 'PUT', headers: H, body: buf, signal: AbortSignal.timeout(120000) });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error || r.status);
          parts.push({ n: i + 1, etag: j.etag });
          break;
        } catch (e) { if (t >= 2) throw e; await sleep(2000 * (t + 1)); }
      }
    }
  } finally { fs.closeSync(fd); }
  return parts;
}

// 1 việc: tải → dựng (giống pipeline() của máy dựng cũ) → xuất → nộp → dọn
async function work(job) {
  const t0 = Date.now();
  const dir = path.join(WORK, 'job_' + job.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'raw'), { recursive: true });
  let step = 'Máy dựng nhận video', pct = 2, lost = false;
  const report = (s, p) => { if (s) step = s; if (p) pct = Math.max(pct, Math.min(99, Math.round(p))); return call(`/api/runner/${job.id}/progress`, { step, pct }).catch((e) => { if (e.status === 409) lost = true; }); };
  const beat = setInterval(() => report(), 30000);
  try {
    await report('Đang lấy video', 3);
    const name = (job.name || 'video.mp4').replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^\.+/, '') || 'video.mp4';
    const src = path.join(dir, 'raw', /\.\w{2,4}$/.test(name) ? name : name + '.mp4');
    await download(job, src);
    const dur = await probeDur(src);
    if (!dur) throw Object.assign(new Error('File không phải video hoặc bị hỏng'), { final: true });
    if (dur > (job.maxSec || 180) + 2) throw Object.assign(new Error(`Video dài ${Math.round(dur)} giây — bản này dựng tối đa ${job.maxSec || 180} giây`), { final: true });

    const ind = IND[job.industry] ? job.industry : '', sty = STYLES[job.style] ? job.style : '';
    const j = { id: job.id, dir, main: path.basename(src), genre: IND[ind]?.genre || 'chung', industry: ind, style: sty, format: job.format || '9:16', steps: [], created: Date.now(), live: { seq: 0 } };
    const live = (o) => { Object.assign(j.live, o); j.live.seq++; };
    // lời bộ dựng → tiến độ cho khách (chữ dễ hiểu, % ước lượng theo giai đoạn)
    const log = (s) => {
      j.steps.push({ t: Date.now(), say: s });
      console.log(`[${job.id}] ${s}`);
      const P = [[/Chuẩn bị video chính/, 'Đã chuẩn bị video', 18], [/chép|Nghe/, 'Đang nghe và chép lời', 32], [/cảnh phụ|AI xem/, 'AI đang xem hình', 40], [/AI đọc hiểu|kịch bản/, 'AI đang viết kịch bản dựng', 48]];
      for (const [re, say, p] of P) if (re.test(s)) return report(say, p);
    };
    await report('Đang chuẩn bị video', 8);
    await E.prepare(j, log, live);
    const mainTag = tagMain(j, log).catch((e) => log('AI xem video chính lỗi: ' + e.message));
    const faceP = findFaces(j, log).catch((e) => log('Tìm mặt lỗi: ' + e.message));
    await report('Đang nghe và chép lời', 22);
    await E.transcribe(j, log, live);
    await report('Đang tìm chỗ nói lỗi, khoảng lặng', 36);
    await E.analyze(j, log, live);
    if (j.brollsReady) await j.brollsReady;
    await tagBrolls(j, log, live).catch((e) => log('AI nhìn cảnh phụ lỗi: ' + e.message));
    await mainTag; await faceP;
    await report('AI đang viết kịch bản dựng: chữ, chuyển cảnh, phụ đề', 46);
    const plan = await E.plan(j, log, live);
    const { T, removed } = E.finalize(j, plan);
    const qc = await qcTimeline(j, T, plan).catch(() => null);
    fs.writeFileSync(path.join(dir, 'timeline.json'), JSON.stringify(T, null, 2));
    E.writeComposition(j);
    await report(`Đã cắt ${Math.round(removed)} giây thừa — đang xuất video`, 62);
    if (lost) throw new Error('Mất việc (quá hạn) — bỏ');
    await E.render(j, (p) => { const q = 62 + p * 0.33; if (q - pct >= 3) report(`Đang xuất video ${p}%`, q); }, () => {});
    await report('Đang gửi video về', 96);
    const out = path.join(dir, 'out.mp4');
    const parts = await uploadOut(job, out);
    await call(`/api/runner/${job.id}/out-done`, { parts, duration: T.duration, qc: qc?.score, cut: removed });
    console.log(`[${job.id}] Xong ${Math.round((Date.now() - t0) / 1000)} s · AI ${j.ai || '-'} ~${(j.aiCost || 0).toFixed(4)} USD`);
  } catch (e) {
    console.error(`[${job.id}] Lỗi:`, e.message);
    await call(`/api/runner/${job.id}/fail`, { error: e.final ? e.message : 'Dựng lỗi: ' + String(e.message).slice(0, 200), final: !!e.final }).catch(() => {});
  } finally {
    clearInterval(beat);
    fs.rmSync(dir, { recursive: true, force: true }); // luôn xoá file tạm, kể cả khi lỗi
  }
}

async function loop(k) {
  await sleep(k * 700);
  while (!stopping) {
    let job = null;
    try { ({ job } = await call('/api/runner/claim', { slots: SLOTS, busy, ver: VER })); }
    catch (e) { console.error('Không gọi được app:', e.message); await sleep(10000); continue; }
    if (!job) { await sleep(3000); continue; }
    busy++;
    try { await work(job); } finally { busy--; }
  }
}

// dọn bộ nhớ phân tích quá 1 ngày (ổ VPS không đầy)
function sweepCache() {
  const C = process.env.XUONG_CACHE;
  try { for (const k of fs.readdirSync(C)) { const d = path.join(C, k); if (fs.statSync(d).mtimeMs < Date.now() - 86400e3) fs.rmSync(d, { recursive: true, force: true }); } } catch {}
}
fs.mkdirSync(WORK, { recursive: true });
for (const d of fs.readdirSync(WORK)) if (d.startsWith('job_')) fs.rmSync(path.join(WORK, d), { recursive: true, force: true }); // việc dở từ lần chạy trước
sweepCache(); setInterval(sweepCache, 3 * 3600e3);
// báo "còn sống" mỗi 30 s (kể cả khi đang bận dựng, không hỏi việc) → trang khách hiện "Sẵn sàng / Đang bận"
setInterval(() => call('/api/runner/claim', { slots: SLOTS, busy, ver: VER, peek: true }).catch(() => {}), 30000);
warmFaces((s) => console.log(s));
process.on('SIGTERM', () => { stopping = true; console.log('Đang dừng: làm nốt việc dở rồi thoát'); setTimeout(() => process.exit(0), busy ? 25 * 60000 : 0).unref(); });
console.log(`Máy dựng Cutzy ${ID} · ${SLOTS} việc cùng lúc · AI ${process.env.XUONG_AI} · app ${APP}`);
await Promise.all(Array.from({ length: SLOTS }, (_, k) => loop(k)));
process.exit(0);
