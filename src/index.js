// Cutzy — Worker chính: giao diện (public/), tải video lên R2 (multipart qua Worker, không cần khoá S3),
// hàng chờ trong D1, cổng cho máy dựng (VPS Docker) lấy việc / báo tiến độ / nộp video, chép lời + AI nhìn cho máy dựng.
// Không thư viện ngoài. Chữ khách thấy: tiếng Việt.

const PART = 10 * 1024 * 1024; // mỗi khúc tải lên 10 MB (R2: tối thiểu 5 MB trừ khúc cuối; Worker nhận ≤ 100 MB/lần)
const LEASE = 120; // giây máy dựng giữ việc; máy báo tiến độ là gia hạn, im quá lâu → việc quay về hàng chờ
const MAX_TRIES = 3;
const FORMATS = ['9:16', '16:9', '1:1', '4:5'];
const VIDEO_EXT = /\.(mp4|mov|webm|m4v)$/i;

const now = () => Math.floor(Date.now() / 1000);
const json = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...h } });
const rid = (n = 18) => { const b = crypto.getRandomValues(new Uint8Array(n)); return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, n); };
const safeName = (n) => String(n || 'video.mp4').split(/[\\/]/).pop().replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 80) || 'video.mp4';
const num = (v, d) => (v === undefined || v === '' || isNaN(+v) ? d : +v);

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (!p.startsWith('/api/')) return env.ASSETS.fetch(req);
      if (p === '/api/health') return json(await health(env));
      if (p.startsWith('/api/runner/')) return await runnerApi(req, env, url);
      if (p === '/api/transcribe' && req.method === 'POST') {
        if (!(await fromRunner(req, env, p))) return json({ error: 'Chỉ máy dựng được gọi' }, 401);
        return json(await transcribe(req, env, url));
      }
      if (p === '/api/vision' && req.method === 'POST') {
        if (!(await fromRunner(req, env, p))) return json({ error: 'Chỉ máy dựng được gọi' }, 401);
        return json(await see(await req.json(), env));
      }
      if (p.startsWith('/api/media/out/')) return await media(req, env, p.slice('/api/media/'.length));
      return await clientApi(req, env, url, ctx);
    } catch (e) {
      console.error(e);
      return json({ error: String(e.message || e).slice(0, 300) }, 500);
    }
  },
  async scheduled(ev, env, ctx) { ctx.waitUntil(sweep(env)); },
};

// ---------------- khách ----------------
async function clientApi(req, env, url) {
  const p = url.pathname;
  const uid = req.headers.get('x-uid') || '';
  if (!/^[A-Za-z0-9_-]{16,40}$/.test(uid)) return json({ error: 'Thiếu mã thiết bị — tải lại trang' }, 400);

  // danh sách video của khách
  if (p === '/api/jobs' && req.method === 'GET') {
    const { results } = await env.DB.prepare('SELECT * FROM jobs WHERE uid = ? AND status != ? ORDER BY created DESC LIMIT 30').bind(uid, 'uploading').all();
    return json({ jobs: await Promise.all(results.map((j) => pub(env, j))) });
  }

  // tạo việc: tải file (trả uploadId) hoặc link Drive (vào hàng chờ luôn)
  if (p === '/api/jobs' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const maxMb = num(env.MAX_MB, 500), maxSec = num(env.MAX_SEC, 180), perDay = num(env.FREE_PER_DAY, 5);
    const day = now() - 86400;
    const used = await env.DB.prepare('SELECT COUNT(*) n FROM jobs WHERE uid = ? AND created > ? AND status != ?').bind(uid, day, 'uploading').first('n');
    if (perDay > 0 && used >= perDay) return json({ error: `Bản thử cho dựng ${perDay} video mỗi ngày — mai quay lại nhé` }, 429);
    const active = await env.DB.prepare("SELECT COUNT(*) n FROM jobs WHERE uid = ? AND status IN ('queued','running')").bind(uid).first('n');
    if (active >= 2) return json({ error: 'Bạn đang có 2 video chờ dựng — đợi xong rồi gửi tiếp' }, 429);

    const id = rid(18), t = now();
    const industry = String(b.industry || '').slice(0, 30), style = String(b.style || '').slice(0, 30);
    const format = FORMATS.includes(b.format) ? b.format : '9:16';
    const prio = (env.VIP_UIDS || '').split(',').includes(uid) ? 10 : 0;

    if (b.drive) {
      const drive = driveId(b.drive);
      if (!drive) return json({ error: 'Link Google Drive chưa đúng — mở file trên Drive → Chia sẻ → “Bất kỳ ai có đường liên kết” → Sao chép đường liên kết' }, 400);
      await env.DB.prepare('INSERT INTO jobs (id, uid, status, priority, drive_url, src_name, industry, style, format, created, updated, queued_at, step) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .bind(id, uid, 'queued', prio, drive, 'Video từ Google Drive', industry, style, format, t, t, t, 'Đang xếp hàng').run();
      return json({ id, status: 'queued' });
    }

    const name = safeName(b.name), size = +b.size || 0, dur = +b.duration || 0;
    if (!VIDEO_EXT.test(name)) return json({ error: 'Chỉ nhận video .mp4, .mov, .webm' }, 400);
    if (!size || size > maxMb * 1024 * 1024) return json({ error: `Video tối đa ${maxMb} MB` }, 400);
    if (dur && dur > maxSec + 2) return json({ error: `Video tối đa ${Math.round(maxSec / 60)} phút — cắt bớt rồi gửi lại` }, 400);
    const key = `src/${id}/${name}`;
    const mp = await env.MEDIA.createMultipartUpload(key, { httpMetadata: { contentType: b.type || 'video/mp4' } });
    await env.DB.prepare('INSERT INTO jobs (id, uid, status, priority, src_key, src_name, src_size, upload_id, industry, style, format, created, updated, step) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(id, uid, 'uploading', prio, key, name, size, mp.uploadId, industry, style, format, t, t, 'Đang tải lên').run();
    return json({ id, part: PART, parts: Math.ceil(size / PART) });
  }

  const m = p.match(/^\/api\/jobs\/([A-Za-z0-9_-]{10,30})(?:\/(part|done|cancel))?(?:\/(\d+))?$/);
  if (!m) return json({ error: 'Không có route này' }, 404);
  const j = await env.DB.prepare('SELECT * FROM jobs WHERE id = ? AND uid = ?').bind(m[1], uid).first();
  if (!j) return json({ error: 'Không thấy video' }, 404);

  if (m[2] === 'part' && req.method === 'PUT') { // 1 khúc
    if (j.status !== 'uploading') return json({ error: 'Video đã tải xong' }, 409);
    const n = +m[3];
    if (!(n >= 1 && n <= 10000)) return json({ error: 'Sai số khúc' }, 400);
    const buf = await req.arrayBuffer();
    if (buf.byteLength > PART + 1024) return json({ error: 'Khúc quá lớn' }, 400);
    const up = env.MEDIA.resumeMultipartUpload(j.src_key, j.upload_id);
    const r = await up.uploadPart(n, buf);
    return json({ n, etag: r.etag });
  }
  if (m[2] === 'done' && req.method === 'POST') { // ghép các khúc → vào hàng chờ
    if (j.status !== 'uploading') return json({ id: j.id, status: j.status });
    const b = await req.json().catch(() => ({}));
    const parts = (Array.isArray(b.parts) ? b.parts : []).map((x) => ({ partNumber: +x.n, etag: String(x.etag) })).sort((a, c) => a.partNumber - c.partNumber);
    if (!parts.length) return json({ error: 'Chưa có khúc nào' }, 400);
    await env.MEDIA.resumeMultipartUpload(j.src_key, j.upload_id).complete(parts);
    const t = now();
    await env.DB.prepare("UPDATE jobs SET status='queued', upload_id=NULL, queued_at=?, updated=?, step='Đang xếp hàng' WHERE id=?").bind(t, t, j.id).run();
    return json({ id: j.id, status: 'queued' });
  }
  if (m[2] === 'cancel' && req.method === 'POST') {
    if (j.status === 'uploading' && j.upload_id) await env.MEDIA.resumeMultipartUpload(j.src_key, j.upload_id).abort().catch(() => {});
    if (['uploading', 'queued'].includes(j.status)) await env.DB.prepare("UPDATE jobs SET status='error', error='Bạn đã huỷ', updated=? WHERE id=?").bind(now(), j.id).run();
    return json({ ok: true });
  }
  if (!m[2] && req.method === 'GET') return json(await pub(env, j));
  return json({ error: 'Không có route này' }, 404);
}

// dữ liệu khách được xem (không lộ khoá R2 nguồn, máy dựng…)
async function pub(env, j) {
  const o = { id: j.id, status: j.status, name: j.src_name, created: j.created, step: j.step || '', pct: j.pct || 0, format: j.format, industry: j.industry, style: j.style };
  if (j.status === 'queued') {
    o.position = 1 + (await env.DB.prepare("SELECT COUNT(*) n FROM jobs WHERE status='queued' AND (priority > ? OR (priority = ? AND queued_at < ?))").bind(j.priority, j.priority, j.queued_at || 0).first('n'));
    o.runners = await env.DB.prepare('SELECT COUNT(*) n FROM runners WHERE seen > ?').bind(now() - 90).first('n');
  }
  if (j.status === 'done') Object.assign(o, { video: `/api/media/${j.out_key}`, size: j.out_size, duration: j.duration, qc: j.qc, cut: j.cut_sec });
  if (j.status === 'error') o.error = j.error || 'Dựng lỗi';
  return o;
}

// video thành phẩm (link khó đoán theo mã việc) — có Range để tua trên điện thoại
async function media(req, env, key) {
  if (!/^out\/[A-Za-z0-9_-]{10,30}\.mp4$/.test(key)) return json({ error: 'Không có file' }, 404);
  const range = req.headers.get('range');
  let r = null;
  const mm = range && range.match(/bytes=(\d*)-(\d*)/);
  const obj = await env.MEDIA.get(key, mm ? { range: mm[1] === '' ? { suffix: +mm[2] } : { offset: +mm[1], ...(mm[2] ? { length: +mm[2] - +mm[1] + 1 } : {}) } } : {});
  if (!obj) return json({ error: 'Video đã hết hạn lưu (14 ngày)' }, 404);
  const h = new Headers({ 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600', etag: obj.httpEtag });
  if (new URL(req.url).searchParams.has('dl')) h.set('content-disposition', `attachment; filename="cutzy-${key.slice(4, 12)}.mp4"`);
  if (mm && obj.range) {
    const off = obj.range.offset ?? obj.size - obj.range.suffix, len = obj.range.length ?? obj.size - off;
    h.set('content-range', `bytes ${off}-${off + len - 1}/${obj.size}`);
    h.set('content-length', String(len));
    r = new Response(obj.body, { status: 206, headers: h });
  } else {
    h.set('content-length', String(obj.size));
    r = new Response(obj.body, { headers: h });
  }
  return r;
}

async function health(env) {
  const runners = await env.DB.prepare('SELECT id, seen, slots, busy, ver FROM runners WHERE seen > ? ORDER BY seen DESC').bind(now() - 90).all();
  const q = await env.DB.prepare("SELECT status, COUNT(*) n FROM jobs WHERE status IN ('queued','running') GROUP BY status").all();
  const by = Object.fromEntries(q.results.map((x) => [x.status, x.n]));
  return { ok: true, runners: runners.results.length, slots: runners.results.reduce((a, r) => a + (r.slots || 0), 0), queued: by.queued || 0, running: by.running || 0, maxMb: num(env.MAX_MB, 500), maxSec: num(env.MAX_SEC, 180) };
}

// Google Drive: nhận link chia sẻ → mã file
function driveId(s) {
  const t = String(s || '').trim();
  const m = t.match(/\/file\/d\/([A-Za-z0-9_-]{20,})/) || t.match(/[?&]id=([A-Za-z0-9_-]{20,})/) || t.match(/^([A-Za-z0-9_-]{25,})$/);
  return m ? `https://drive.google.com/file/d/${m[1]}/view` : null;
}

// ---------------- máy dựng (VPS) ----------------
async function runnerApi(req, env, url) {
  if (!env.RENDER_SECRET || req.headers.get('authorization') !== `Bearer ${env.RENDER_SECRET}`) return json({ error: 'Sai khoá máy dựng' }, 401);
  const p = url.pathname, t = now();
  const worker = String(req.headers.get('x-runner') || 'vps').slice(0, 60);

  if (p === '/api/runner/claim' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    await env.DB.prepare('INSERT INTO runners (id, seen, slots, busy, ver) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET seen=excluded.seen, slots=excluded.slots, busy=excluded.busy, ver=excluded.ver')
      .bind(worker, t, +b.slots || 1, +b.busy || 0, String(b.ver || '').slice(0, 20)).run();
    if (b.peek) return json({ job: null });
    // việc quá 3 lần lỗi / treo → báo lỗi cho khách
    await env.DB.prepare("UPDATE jobs SET status='error', error=COALESCE(error,'Máy dựng gặp sự cố 3 lần — thử gửi lại video'), updated=? WHERE status IN ('queued','running') AND attempts >= ? AND (status='queued' OR lease_until < ?)").bind(t, MAX_TRIES, t).run();
    // lấy 1 việc: ưu tiên cao trước, rồi tới trước; việc "running" mà máy giữ đã quá hạn cũng lấy lại được
    const j = await env.DB.prepare(`UPDATE jobs SET status='running', lease_until=?, attempts=attempts+1, worker=?, updated=?, step='Máy dựng nhận video', pct=1
      WHERE id = (SELECT id FROM jobs WHERE attempts < ? AND (status='queued' OR (status='running' AND lease_until < ?)) ORDER BY priority DESC, queued_at LIMIT 1)
      RETURNING *`).bind(t + LEASE, worker, t, MAX_TRIES, t).first();
    if (!j) return json({ job: null });
    return json({ job: { id: j.id, name: j.src_name, size: j.src_size, drive: j.drive_url, industry: j.industry, style: j.style, format: j.format, attempt: j.attempts,
      source: j.src_key ? `/api/runner/${j.id}/source` : null, maxSec: num(env.MAX_SEC, 180) } });
  }

  const m = p.match(/^\/api\/runner\/([A-Za-z0-9_-]{10,30})\/(source|progress|fail|out-start|out-part|out-done)(?:\/(\d+))?$/);
  if (!m) return json({ error: 'Không có route này' }, 404);
  const j = await env.DB.prepare('SELECT * FROM jobs WHERE id = ?').bind(m[1]).first();
  if (!j) return json({ error: 'Không thấy việc' }, 404);
  const mine = j.status === 'running' && j.worker === worker;
  const act = m[2];

  if (act === 'source') {
    const obj = j.src_key && (await env.MEDIA.get(j.src_key));
    if (!obj) return json({ error: 'Không còn file gốc' }, 404);
    return new Response(obj.body, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(obj.size) } });
  }
  if (!mine) return json({ error: 'Việc này không còn thuộc máy dựng này (quá hạn hoặc đã xong)' }, 409);

  if (act === 'progress') {
    const b = await req.json().catch(() => ({}));
    await env.DB.prepare('UPDATE jobs SET step=?, pct=?, lease_until=?, updated=? WHERE id=?')
      .bind(String(b.step || j.step || '').slice(0, 200), Math.max(1, Math.min(99, +b.pct || j.pct || 1)), t + LEASE, t, j.id).run();
    return json({ ok: true });
  }
  if (act === 'fail') {
    const b = await req.json().catch(() => ({}));
    const final = b.final || j.attempts >= MAX_TRIES;
    await env.DB.prepare('UPDATE jobs SET status=?, error=?, step=?, lease_until=0, updated=?, queued_at=COALESCE(queued_at, ?) WHERE id=?')
      .bind(final ? 'error' : 'queued', String(b.error || 'Dựng lỗi').slice(0, 300), final ? 'Lỗi' : 'Đang thử lại', t, t, j.id).run();
    return json({ ok: true, final: !!final });
  }
  if (act === 'out-start') {
    const key = `out/${j.id}.mp4`;
    const mp = await env.MEDIA.createMultipartUpload(key, { httpMetadata: { contentType: 'video/mp4' } });
    await env.DB.prepare('UPDATE jobs SET out_key=?, out_upload=?, lease_until=? WHERE id=?').bind(key, mp.uploadId, t + LEASE, j.id).run();
    return json({ part: PART });
  }
  if (act === 'out-part' && req.method === 'PUT') {
    const n = +m[3];
    const buf = await req.arrayBuffer();
    if (!(n >= 1) || buf.byteLength > PART + 1024) return json({ error: 'Sai khúc' }, 400);
    const r = await env.MEDIA.resumeMultipartUpload(j.out_key, j.out_upload).uploadPart(n, buf);
    await env.DB.prepare('UPDATE jobs SET lease_until=? WHERE id=?').bind(t + LEASE, j.id).run();
    return json({ n, etag: r.etag });
  }
  if (act === 'out-done') {
    const b = await req.json().catch(() => ({}));
    const parts = (b.parts || []).map((x) => ({ partNumber: +x.n, etag: String(x.etag) })).sort((a, c) => a.partNumber - c.partNumber);
    const obj = await env.MEDIA.resumeMultipartUpload(j.out_key, j.out_upload).complete(parts);
    await env.DB.prepare("UPDATE jobs SET status='done', step='Xong', pct=100, out_upload=NULL, out_size=?, duration=?, qc=?, cut_sec=?, error=NULL, lease_until=0, updated=? WHERE id=?")
      .bind(obj.size, +b.duration || null, Number.isFinite(+b.qc) ? Math.round(+b.qc) : null, +b.cut || null, t, j.id).run();
    // file gốc không cần nữa → xoá luôn cho nhẹ kho (khách muốn dựng lại thì tải lên lại)
    if (j.src_key && env.KEEP_SOURCE !== 'on') { await env.MEDIA.delete(j.src_key).catch(() => {}); await env.DB.prepare('UPDATE jobs SET src_key=NULL WHERE id=?').bind(j.id).run(); }
    return json({ ok: true });
  }
  return json({ error: 'Không có route này' }, 404);
}

// chữ ký máy dựng: x-pro-ts + x-pro-sign = HMAC-SHA256(RENDER_SECRET, ts + "\n" + đường dẫn) (giống lib/pro.mjs của máy dựng)
async function fromRunner(req, env, path) {
  const ts = +req.headers.get('x-pro-ts') || 0, sg = req.headers.get('x-pro-sign');
  if (!env.RENDER_SECRET || !sg || Math.abs(Date.now() / 1000 - ts) > 300) return false;
  return same(sg, await hmac(env.RENDER_SECRET, ts + '\n' + path));
}
async function hmac(secret, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)));
  return btoa(String.fromCharCode(...s)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const same = (a, b) => { a = String(a); b = String(b); if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; };

// ---------------- dọn kho (cron) ----------------
async function sweep(env) {
  const t = now();
  const srcDays = num(env.KEEP_SRC_DAYS, 3), outDays = num(env.KEEP_OUT_DAYS, 14);
  // tải dở > 1 ngày → huỷ
  const stale = await env.DB.prepare("SELECT id, src_key, upload_id FROM jobs WHERE status='uploading' AND created < ? LIMIT 50").bind(t - 86400).all();
  for (const j of stale.results) {
    if (j.upload_id) await env.MEDIA.resumeMultipartUpload(j.src_key, j.upload_id).abort().catch(() => {});
    await env.DB.prepare("UPDATE jobs SET status='error', error='Tải lên chưa xong', src_key=NULL, upload_id=NULL WHERE id=?").bind(j.id).run();
  }
  // file gốc quá hạn
  const src = await env.DB.prepare("SELECT id, src_key FROM jobs WHERE src_key IS NOT NULL AND status IN ('done','error') AND created < ? LIMIT 100").bind(t - srcDays * 86400).all();
  for (const j of src.results) { await env.MEDIA.delete(j.src_key).catch(() => {}); await env.DB.prepare('UPDATE jobs SET src_key=NULL WHERE id=?').bind(j.id).run(); }
  // thành phẩm quá hạn → xoá file + dòng
  const out = await env.DB.prepare("SELECT id, out_key FROM jobs WHERE status IN ('done','error') AND created < ? LIMIT 100").bind(t - outDays * 86400).all();
  for (const j of out.results) { if (j.out_key) await env.MEDIA.delete(j.out_key).catch(() => {}); await env.DB.prepare('DELETE FROM jobs WHERE id=?').bind(j.id).run(); }
  await env.DB.prepare('DELETE FROM runners WHERE seen < ?').bind(t - 7 * 86400).run();
}

// ---------------- chép lời (Workers AI Whisper) — chép từ dung-video-ai/worker.js ----------------
const HALLU = /(subscribe|đăng ký kênh|ghiền mì gõ|like và share|bấm chuông|cảm ơn các bạn đã (theo dõi|xem)|hẹn gặp lại các bạn trong (những|các) video|vietsub|phụ đề (bởi|được))/i;
async function transcribe(req, env, url) {
  const buf = await req.arrayBuffer();
  if (buf.byteLength > 2.6 * 1024 * 1024) throw new Error('Đoạn âm thanh quá dài (tối đa ~75 giây mỗi lần)');
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const input = { audio: btoa(bin), task: 'transcribe', language: 'vi', vad_filter: true };
  const prompt = (url.searchParams.get('prompt') || '').slice(0, 200).trim();
  if (prompt) input.initial_prompt = prompt;
  let r;
  try { r = await env.AI.run('@cf/openai/whisper-large-v3-turbo', input); }
  catch { r = await env.AI.run('@cf/openai/whisper-large-v3-turbo', { audio: input.audio, language: 'vi' }); }
  const words = [];
  let dropped = 0;
  for (const seg of r.segments || []) {
    const text = String(seg.text || '').trim();
    const nsp = +seg.no_speech_prob || 0;
    if (nsp > 0.75 || (HALLU.test(text) && (nsp > 0.15 || (+seg.avg_logprob || 0) < -0.5))) { dropped++; continue; }
    if (seg.words?.length) for (const w of seg.words) words.push({ w: String(w.word).trim(), s: +w.start, e: +w.end });
    else if (text) {
      const ts = text.split(/\s+/), d = (seg.end - seg.start) / Math.max(1, ts.length);
      ts.forEach((x, i) => words.push({ w: x, s: seg.start + i * d, e: seg.start + (i + 1) * d }));
    }
  }
  if (!words.length && !(r.segments || []).length && r.words) for (const w of r.words) words.push({ w: String(w.word).trim(), s: +w.start, e: +w.end });
  return { words: words.filter((w) => w.w && isFinite(w.s) && isFinite(w.e)), text: r.text || '', dropped };
}

// ---------------- AI nhìn cảnh (Workers AI Llama 4 Scout) — chép từ dung-video-ai/worker.js ----------------
const VISION_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';
const VISION_SCHEMA = { type: 'object', properties: { nhan: { type: 'string' }, tu_khoa: { type: 'array', items: { type: 'string' } } }, required: ['nhan', 'tu_khoa'] };
async function see(body, env) {
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, 8);
  const genre = String(body.genre || '').slice(0, 160);
  const tags = {};
  await Promise.all(items.map(async (it) => {
    const img = String(it.img || '');
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(img) || img.length > 220000) return;
    const prompt = `Ảnh này ghép 3 khung hình (đầu, giữa, cuối) của MỘT cảnh quay phụ (B-roll) trong ${genre || 'video ngắn mạng xã hội Việt Nam'}.
Trả JSON: {"nhan": "tên cảnh 1–4 chữ tiếng Việt có dấu, cụ thể (vd: phòng khách, bếp, mặt tiền nhà, phòng ngủ, nhà vệ sinh, sân thượng, hẻm trước nhà, bát phở cận cảnh, đóng gói sản phẩm, màn hình điện thoại)", "tu_khoa": ["5–8 từ/cụm từ tiếng Việt có dấu mà người nói hay dùng khi nhắc tới thứ trong cảnh này, ưu tiên cụm 2 chữ cụ thể (vd: phòng khách, sofa, bếp, tủ lạnh, bồn rửa), KHÔNG dùng từ chung chung như nhà, đẹp, rộng, cái này"]}`;
    try {
      const r = await env.AI.run(VISION_MODEL, {
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: img } }] }],
        response_format: { type: 'json_schema', json_schema: VISION_SCHEMA }, max_tokens: 160, temperature: 0.2,
      });
      let o = r.response;
      if (typeof o === 'string') { const mm = o.match(/\{[\s\S]*\}/); o = mm ? JSON.parse(mm[0]) : null; }
      if (!o || typeof o !== 'object') return;
      const clean = (x) => String(x || '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 30);
      const nhan = clean(o.nhan);
      const tu = [...new Set((Array.isArray(o.tu_khoa) ? o.tu_khoa : []).map(clean).filter((x) => x.length > 1))].slice(0, 10);
      if (nhan) tags[String(it.id).slice(0, 40)] = { nhan, tu_khoa: tu };
    } catch (e) { tags[String(it.id).slice(0, 40)] = { error: String(e.message || e).slice(0, 120) }; }
  }));
  return { tags };
}
