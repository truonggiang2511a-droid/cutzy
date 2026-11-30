// Dựng video: chuẩn bị file → chép lời → dọn bản quay thô (lặng, nói lại, lời ekip) → AI lập kế hoạch → timeline JSON → HyperFrames
import fs from 'node:fs';
import path from 'node:path';
import { run } from './run.mjs';
import { build, capInfo, GENRES, ICON_KEYS, SIZES, DEFAULT_GRADE } from './gen.mjs';
import { askAI, aiMode } from './ai.mjs';
import { slot } from './queue.mjs';
import { proHeaders } from './pro.mjs';
import { fileKey, getFile, putFile, getJson, putJson } from './cache.mjs';
import { STYLES, INDUSTRIES, IND, RULES, STYLE_BRIEF, resolveStyle } from './styles.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const KIT = path.join(ROOT, 'kit');
// kho emoji gửi kèm dạng 1 file gói (kit/emoji-pack.json) → tự bung ra kit/emoji/ lần đầu chạy
try {
  const pack = path.join(KIT, 'emoji-pack.json'), dir = path.join(KIT, 'emoji');
  if (fs.existsSync(pack) && !fs.existsSync(path.join(dir, 'nhan.json'))) {
    fs.mkdirSync(dir, { recursive: true });
    for (const [f, txt] of Object.entries(JSON.parse(fs.readFileSync(pack, 'utf8')))) fs.writeFileSync(path.join(dir, f), txt);
  }
} catch {}
// emoji 3D (Fluent, MIT) + nghĩa tiếng Việt để AI chọn đúng
export const EMOJI = (() => { try { return JSON.parse(fs.readFileSync(path.join(KIT, 'emoji', 'nhan.json'), 'utf8')); } catch { return {}; } })();
// ước thời lượng còn lại sau khi bỏ lặng + câu máy tự bỏ (để dặn AI số chữ điểm nhấn cần có)
function keptGuess(job) {
  const ss = job.sentences || [];
  return ss.filter(x => !(job.autoDrops || []).some(d => x.i >= d.from && x.i <= d.to)).reduce((t, x) => t + (x.end - x.start), 0) || 30;
}
export const APP_URL = process.env.APP_URL || 'https://dung-video-ai.truonggiang2511a.workers.dev';

const r2 = n => Math.round(n * 100) / 100;
const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const wr = (f, o) => fs.writeFileSync(f, JSON.stringify(o, null, 2));
const plain = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();

// ---------- 1. chuẩn bị file ----------
export async function probe(file) {
  const { out } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,color_transfer,avg_frame_rate,r_frame_rate', '-of', 'json', file]);
  const j = JSON.parse(out);
  const v = j.streams.find(s => s.codec_type === 'video');
  const hdr = /arib-std-b67|smpte2084/.test(v?.color_transfer || ''); // iPhone quay HDR (HLG) / PQ
  const fr = x => { const [a, b] = String(x || '').split('/').map(Number); return a > 0 && b > 0 ? a / b : 0; };
  const fps = Math.round((fr(v?.avg_frame_rate) || fr(v?.r_frame_rate)) * 100) / 100;
  return { dur: +j.format.duration || 0, w: v?.width || 0, h: v?.height || 0, codec: v?.codec_name || '', hdr, fps, audio: j.streams.some(s => s.codec_type === 'audio') };
}

// Đổi về H.264 SDR cạnh ngắn 1080, 30 khung/giây, khung gốc mỗi 1 giây.
// HDR (iPhone) → chuyển sắc SDR bt709 (không thì HyperFrames đi đường HDR, cần ~6 GB/phút ổ tạm, màu xem nhanh bị nhạt).
// Có card AMD/NVIDIA/Intel thì mã hoá bằng card (nhanh hơn nhiều), lỗi thì tự quay về CPU.
let caps = null;
async function ffcaps() {
  if (caps) return caps;
  const f = await run('ffmpeg', ['-hide_banner', '-filters']).then(r => r.out).catch(() => '');
  const e = await run('ffmpeg', ['-hide_banner', '-encoders']).then(r => r.out).catch(() => '');
  const want = process.env.XUONG_HWENC; // amf | nvenc | qsv | off
  const hw = want === 'off' ? null : ['h264_amf', 'h264_nvenc', 'h264_qsv'].find(x => e.includes(x) && (!want || x.endsWith(want)));
  caps = { zscale: /\bzscale\b/.test(f), hw };
  return caps;
}
const VOICE_AF = 'highpass=f=80,afftdn=nf=-25:nr=8:tn=1,acompressor=threshold=-20dB:ratio=3:attack=8:release=120:makeup=2,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,atrim=start=0.025,asetpts=PTS-STARTPTS,apad=pad_dur=0.025'; // bộ lọc trễ 25 ms → bù lại cho khớp môi (đo 4/11)
// QUAY CHẬM CẢNH PHỤ (4/11 19:41 Giang: “cảnh phụ ra quá nhanh không slow motion, giật lag”). Cảnh phụ DJI quay 50 khung/giây:
// đổi thẳng về 30 khung/giây là bỏ 2/5 khung KHÔNG ĐỀU → chuyển động gật gù. Kéo chậm đúng tỉ lệ khung/30 (50 → 0,6×, 60 → 0,5×)
// thì mỗi khung gốc thành đúng 1 khung ra — chậm mà mượt tuyệt đối. Quay 24–30 khung: chậm 0,8× + hoà khung (framerate) cho khỏi giật.
// File cảnh phụ dài ra k lần; mọi giờ trong cảnh phụ (AI nhìn, kế hoạch, mediaStart) tính theo GIỜ FILE đã chậm.
export const slowOf = fps => (process.env.XUONG_SLOW === '0' ? 1 : fps >= 47 ? Math.min(2, fps / 30) : fps >= 20 ? 1.25 : 1);
async function transcode(src, dst, keepAudio, hdr, fps = 30, slow = 1) {
  const c = await ffcaps();
  const scale = "scale='if(gt(iw,ih),-2,min(1080,iw))':'if(gt(iw,ih),min(1080,ih),-2)'";
  const tone = hdr && c.zscale ? 'zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,' : '';
  // thu nhỏ TRƯỚC rồi mới chuyển sắc HDR (chuyển sắc ở 4K chậm gấp ~2,4 lần — đo 4/11)
  // nét +10 % (unsharp nhẹ chỉ kênh sáng — làm 1 lần lúc đổi file, không tốn thời gian xuất)
  const sl = slow > 1 ? (fps >= 47 ? `setpts=PTS*${fps}/30,fps=30` : `setpts=PTS*${slow},framerate=fps=30`) : 'fps=30';
  const vf = `${scale},${tone}unsharp=5:5:0.35:5:5:0,${sl},format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709`;
  // giọng rõ: lọc ù dưới 80 Hz, giảm ồn nền (bám theo ồn), nén nhẹ, chuẩn âm lượng −14 LUFS (chuẩn TikTok/YouTube)
  // keepAudio: true = giọng chính (lọc giọng) · 'amb' = tiếng môi trường của cảnh phụ (giữ nguyên, nhẹ) · false = bỏ tiếng
  const a = keepAudio === 'amb' ? [...(slow > 1 ? ['-af', `atempo=${Math.round(1e4 / (fps >= 47 ? fps / 30 : slow)) / 1e4}`] : []), '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '48000']
    : keepAudio ? [...(process.env.XUONG_VOICE === '0' ? [] : ['-af', VOICE_AF]), '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-ar', '48000'] : ['-an'];
  const tags = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-movflags', '+faststart', '-dn', '-sn']; // DJI có luồng dữ liệu/ảnh bìa → bỏ
  const sw = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-maxrate', '9M', '-bufsize', '18M', '-g', '30'];
  // giới hạn ~6–9 Mbit/s: đủ nét cho 1080p, file nhẹ để xem nhanh qua mạng (bản cũ cqp ra 13 Mbit/s → aroll 3:45 nặng 372 MB)
  const rate = ['-b:v', '6M', '-maxrate', '9M', '-bufsize', '18M'];
  const enc = { h264_amf: ['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'vbr_peak', ...rate, '-g', '30'],
    h264_nvenc: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '23', ...rate, '-g', '30'], h264_qsv: ['-c:v', 'h264_qsv', ...rate, '-g', '30'] };
  if (c.hw) {
    try { await run('ffmpeg', ['-y', '-v', 'error', '-hwaccel', 'auto', '-i', src, '-vf', vf, ...enc[c.hw], ...tags, ...a, dst]); return c.hw; }
    catch { /* card không chịu → CPU */ }
  }
  await run('ffmpeg', ['-y', '-v', 'error', '-i', src, '-vf', vf, ...sw, ...tags, ...a, dst]);
  return 'cpu';
}

// Video chính đổi trước (để chép lời ngay), cảnh phụ đổi song song phía sau
export async function prepare(job, log, live) {
  const raw = path.join(job.dir, 'raw');
  const media = path.join(job.dir, 'media');
  fs.mkdirSync(media, { recursive: true });
  const info = [];
  for (const f of fs.readdirSync(raw)) info.push({ f, ...(await probe(path.join(raw, f))) });
  info.sort((a, b) => b.dur - a.dur);
  const main = info.find(i => i.f === job.main) || info[0];
  if (!main) throw new Error('Chưa có video nào');
  job.media = info.map((i, k) => { const slow = i === main ? 1 : Math.round(slowOf(i.fps) * 1e4) / 1e4;
    return { file: (i === main ? 'aroll' : 'b' + k) + '.mp4', src: i.f, name: i.f.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '), dur: r2(i.dur * slow), srcDur: i.dur, fps: i.fps, ...(slow > 1 ? { slow } : {}), main: i === main, audio: i.audio, hdr: i.hdr, ready: false }; });
  live({ phase: 'prepare' });
  const one = async (m, i) => {
    const amode = m.main ? !!m.audio : m.audio ? 'amb' : false;
    const sx = m.slow ? '-s1' : ''; // bản quay chậm nhớ riêng (không dùng nhầm bản tốc độ thường đã nhớ trước 4/11 19:41)
    const t0 = Date.now(), name = m.main ? (m.audio ? 'main.mp4' : 'broll.mp4') : m.audio ? `broll-amb${sx}.mp4` : `broll${sx}.mp4`;
    try { m.key = fileKey(path.join(raw, m.src)); } catch {}
    // file gốc này đã đổi lần trước → dùng lại (không chờ đổi file lần nữa)
    if (m.key && getFile(m.key, name, path.join(media, m.file))) {
      m.ready = true;
      log(`Chuẩn bị ${m.main ? 'video chính' : 'cảnh phụ'} “${m.name}” · nhớ từ lần trước (0 s)`);
      return live({});
    }
    const how = await slot('cpu', () => transcode(path.join(raw, m.src), path.join(media, m.file), amode, m.hdr, m.fps, m.slow || 1), q => live({ queue: q }));
    if (m.key) putFile(m.key, name, path.join(media, m.file));
    m.ready = true;
    log(`Chuẩn bị ${m.main ? 'video chính' : 'cảnh phụ'} “${m.name}”${m.hdr ? ' (HDR → màu thường)' : ''}${m.slow ? ` · quay chậm ${Math.round(100 / m.slow)} % (${m.fps} khung/s)` : ''} · ${r2((Date.now() - t0) / 1000)} s${how !== 'cpu' ? ' · card đồ hoạ' : ''}`);
    live({});
  };
  await one(job.media.find(m => m.main));
  job.brollsReady = Promise.all(job.media.filter(m => !m.main).map(m => one(m)));
}

// ---------- 2. chép lời (Whisper của app Dựng Video AI) ----------
const PROMPT = { bds: 'Review nhà đất: giá tỷ, triệu, mét vuông, sổ hồng, mặt tiền, hẻm xe hơi.', banhang: 'Giới thiệu sản phẩm, giá, khuyến mãi, đặt hàng.', amthuc: 'Nấu ăn, món ngon, nguyên liệu, phút.', kienthuc: 'Chia sẻ kiến thức, các bước, mẹo.', vlog: 'Vlog đời thường.', chung: '' };
export async function transcribe(job, log, live) {
  if (!PROMPT[job.genre] && IND[job.industry]) job.genre = IND[job.industry].genre; // ngành mới → gợi ý chép lời của ngành gần nhất
  const m = job.media.find(x => x.main);
  job.words = [];
  if (!m.audio) return;
  const wav = path.join(job.dir, 'voice.wav');
  // nghe + đo lặng trên âm GỐC (bản đã lọc giọng / chuẩn âm lượng làm ồn nền đều lên → khó thấy chỗ lặng)
  const raw = path.join(job.dir, 'raw', m.src || '');
  await run('ffmpeg', ['-y', '-v', 'error', '-i', m.src && fs.existsSync(raw) ? raw : path.join(job.dir, 'media', m.file), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav]);
  live({ phase: 'transcribe' });
  const ck = m.key && `words-${job.genre}`, cw = ck && getJson(m.key, ck);
  if (cw?.length) { job.words = cw; live({}); return log(`Lời nói ${cw.length} chữ · nhớ từ lần trước`); }
  const part = 55, n = Math.ceil(m.dur / part), words = [];
  let sttFail = false;
  await Promise.all(Array.from({ length: n }, async (_, k) => {
    const f = path.join(job.dir, `voice-${k}.wav`);
    await run('ffmpeg', ['-y', '-v', 'error', '-ss', String(k * part), '-t', String(part), '-i', wav, '-c:a', 'pcm_s16le', f]);
    const body = fs.readFileSync(f);
    for (let tries = 0; tries < 4; tries++) {
      try {
        const r = await fetch(`${APP_URL}/api/transcribe?prompt=${encodeURIComponent(PROMPT[job.genre] || '')}`, { method: 'POST', headers: { 'content-type': 'audio/wav', ...proHeaders('/api/transcribe') }, body });
        const j = await r.json().catch(() => ({}));
        if (r.status === 429 && tries < 3) { log(`Chép lời đang đông — đợi ${20 * (tries + 1)} giây rồi gửi lại đoạn ${k + 1}`); await new Promise(r => setTimeout(r, 20e3 * (tries + 1))); continue; }
        if (!r.ok) throw new Error(j.error || r.status);
        for (const w of j.words || []) words.push({ w: w.w, s: w.s + k * part, e: w.e + k * part });
        job.words = [...words].sort((a, b) => a.s - b.s);
        live({});
        return;
      } catch (e) { if (tries >= 2) { sttFail = true; log(`Đoạn ${k + 1} chép lời lỗi: ${e.message}`); break; } await new Promise(r => setTimeout(r, 1500)); }
    }
  }));
  words.sort((a, b) => a.s - b.s);
  // Whisper hay tách số: "3" + ".8" / "3" + ",800" → ghép lại
  for (let i = 0; i < words.length - 1; i++) if (/^\d+$/.test(words[i].w) && /^[.,]\d+/.test(words[i + 1].w)) { words[i].w += words[i + 1].w.replace('.', ','); words[i].e = words[i + 1].e; words.splice(i + 1, 1); }
  job.words = words;
  if (ck && words.length && !sttFail) putJson(m.key, ck, words); // đoạn nào lỗi thì không nhớ (lần sau chép lại)
  log(`Nghe và chép được ${words.length} chữ`);
}

// ---------- 3. dọn bản quay thô ----------
// 3a. câu (giây gốc): tới dấu . ? ! hoặc ngừng ≥ 0,6 s, tối đa 45 chữ
export function sentencesOf(words) {
  const out = [];
  let cur = null;
  words.forEach((w, i) => {
    if (!cur || w.s - words[i - 1].e >= 0.6 || cur.n >= 45) { cur = { i: out.length, start: r2(w.s), end: r2(w.e), a: i, b: i, n: 0, text: '' }; out.push(cur); }
    cur.end = r2(w.e); cur.b = i; cur.n++;
    cur.text += (cur.text ? ' ' : '') + String(w.w).trim();
    if (/[.?!…]$/.test(String(w.w).trim())) cur = null;
  });
  return out;
}
// 3b. độ lớn tiếng từng 50 ms → ngưỡng lặng TỰ ĐO theo ồn nền (ngưỡng cố định -34 dB không cắt được gì khi quay ngoài đường)
async function loudness(wav) {
  const { out } = await run('ffmpeg', ['-v', 'error', '-i', wav, '-af', 'highpass=f=150,lowpass=f=5000,asetnsamples=n=800,astats=metadata=1:reset=1,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=-', '-f', 'null', '-']);
  const fr = [];
  let t = null;
  for (const l of out.split(/\r?\n/)) {
    const a = l.match(/pts_time:([\d.]+)/), b = l.match(/RMS_level=(-?[\d.]+|-inf)/);
    if (a) t = +a[1];
    if (b && t != null) fr.push({ t, db: b[1] === '-inf' ? -120 : +b[1] });
  }
  return fr;
}
function silences(fr, minDur = 0.35) {
  if (fr.length < 20) return { sil: [], thr: null };
  const v = fr.map(f => f.db).filter(x => x > -100).sort((a, b) => a - b);
  const pct = p => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  const noise = pct(0.1), speech = pct(0.85);
  const thr = noise + Math.max(4, (speech - noise) * 0.4);
  const sil = [];
  let s0 = null;
  for (const f of fr) {
    if (f.db < thr) { if (s0 == null) s0 = f.t; }
    else if (s0 != null) { if (f.t - s0 >= minDur) sil.push([s0, f.t]); s0 = null; }
  }
  const end = fr[fr.length - 1].t + 0.05;
  if (s0 != null && end - s0 >= minDur) sil.push([s0, end]);
  return { sil, thr: r2(thr), noise: r2(noise), speech: r2(speech) };
}
// 3c. lời ra hiệu cho ekip, chào lặp, "ờ/à" đứng riêng — không cần AI
const CUE = /^(lai nha|lai nhe|lam lai|quay lai|noi lai|cat cat|cat di|cat nha|em lia|xong chi buoc|xong em buoc|duoc chua|ok roi nha|lai tu dau|quay lai nha|((day|do|roi|ok|nay|xong) )?(anh|chi|em|ban) oi$)/; // “Đấy, anh ơi.” = gọi người quay (4/11)
const FILLER = /^(ờ+|ơ+|à+|ừ+|ừm+|ờm+|ừa|hmm+|um+|uh+)$/i;
// ĐOẠN NÓI LẠI (máy tự đoán, không cần AI): người nói dừng ≥ 3 s (hoặc buột 1–2 chữ “Và…” rồi dừng) → nói lại từ đầu.
// Câu nào trong 60 s TRƯỚC chỗ dừng mà ≥ 40 % cặp chữ có lại trong 40 s SAU chỗ dừng = lần nói hỏng → bỏ từ câu hỏng đầu tiên tới chỗ dừng.
// Cần ≥ 2 câu khớp hoặc 1 câu khớp ≥ 60 %. Dữ liệu thật Nhà Xinh: bắt đúng câu 5–11 (35,8–82,5 s) như Haiku.
const NUMW = { mot: '1', hai: '2', ba: '3', bon: '4', nam: '5', sau: '6', bay: '7', tam: '8', chin: '9', muoi: '10' };
export function retakeGuess(ss) {
  const toks = t => plain(t).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).map(w => NUMW[w] || w);
  const B = ss.map(x => { const w = toks(x.text), b = new Set(); for (let k = 0; k + 1 < w.length; k++) b.add(w[k] + ' ' + w[k + 1]); return b; });
  const out = [];
  for (let r = 2; r < ss.length; r++) {
    const gap = ss[r].start - ss[r - 1].end, frag = toks(ss[r - 1].text).length <= 2 && ss[r - 1].start - ss[r - 2].end >= 2;
    const cue = ss[r - 1].n <= 7 && CUE.test(toks(ss[r - 1].text).join(' ')); // “… Lại nha.” rồi nói lại
    if (gap < 3 && !frag && !cue) continue;
    const W = new Set();
    for (let j = r; j < ss.length && ss[j].start - ss[r].start <= 40; j++) for (const x of B[j]) W.add(x);
    const hit = [];
    for (let k = r - 1; k >= 1 && ss[r].start - ss[k].start <= 60; k--) {
      if (B[k].size < (cue ? 2 : 3)) continue;
      const sc = [...B[k]].filter(x => W.has(x)).length / B[k].size;
      if (sc >= 0.4) hit.push([k, sc]);
    }
    if (!hit.length || (hit.length < 2 && hit[0][1] < (cue ? 0.5 : 0.6))) continue;
    const from = Math.min(...hit.map(h => h[0]));
    const l = out[out.length - 1];
    if (l && from <= l.to + 1) { l.from = Math.min(l.from, from); l.to = r - 1; } else out.push({ from, to: r - 1 });
  }
  // nói vấp đầu câu rồi nói lại NGAY: câu ngắn (≤ 10 chữ) mà câu kế bắt đầu y hệt ≥ 4 chữ đầu → câu ngắn là lần hỏng
  // (4/11: “Phòng ngủ dưới tầng trệt rộng rãi.” → “Phòng ngủ dưới tầng trệt phù hợp cho ông bà…”)
  for (let i = 1; i + 1 < ss.length; i++) {
    const a = toks(ss[i].text), b = toks(ss[i + 1].text);
    if (a.length > 10 || a.length < 4 || b.length <= a.length || ss[i + 1].start - ss[i].end > 4) continue;
    let k = 0; while (k < a.length && a[k] === b[k]) k++;
    if (k >= 4 && !out.some(d => i >= d.from && i <= d.to)) out.push({ from: i, to: i, restart: true });
  }
  out.sort((x, y) => x.from - y.from);
  return out.map(d => ({ from: d.from, to: d.to, why: 'noi_lai', note: d.restart ? `máy đoán: nói vấp đầu câu ${d.from} rồi nói lại ngay` : `máy đoán: dừng rồi nói lại (câu ${d.from}–${d.to})` }));
}
export const analyzeText = (ss, words) => localCuts(ss, words);
function localCuts(ss, words) {
  const out = [];
  const norm = t => plain(t).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  ss.forEach((x, i) => {
    if (x.n <= 7 && CUE.test(norm(x.text))) out.push({ from: i, to: i, why: 'ekip', note: `lời nói với người quay: “${x.text}”` });
    else if (i > 0 && x.n <= 4 && x.start - ss[i - 1].end < 1.5 && norm(x.text).replace(/ /g, '') === norm(ss[i - 1].text).replace(/ /g, '')) out.push({ from: i, to: i, why: 'lap', note: `chào lặp: “${x.text}”` });
  });
  const fill = [];
  words.forEach((w, i) => {
    const raw = String(w.w).trim().replace(/[.,!?…]/g, '');
    const gl = i ? w.s - words[i - 1].e : 9, gr = i + 1 < words.length ? words[i + 1].s - w.e : 9;
    if (FILLER.test(raw) && gl >= 0.2 && gr >= 0.2) fill.push([(i ? words[i - 1].e : 0) + 0.12, (i + 1 < words.length ? words[i + 1].s : w.e + 0.3) - 0.08]);
  });
  return { drops: out, fill };
}
export async function analyze(job, log, live) {
  job.sentences = sentencesOf(job.words || []);
  const { drops, fill } = localCuts(job.sentences, job.words || []);
  job.autoDrops = drops;
  job.fillCuts = fill;
  job.retakeGuess = retakeGuess(job.sentences);
  const wav = path.join(job.dir, 'voice.wav');
  const fr = fs.existsSync(wav) ? await loudness(wav) : [];
  const s = silences(fr);
  job.silences = s.sil;
  // tiếng nói mà Whisper KHÔNG chép ra chữ, nằm giữa 2 chữ (nói vấp, nói lặp bị Whisper bỏ — vd “đăng ký kênh… đăng ký kênh”) → cắt
  const W = job.words || [];
  job.mumbleCuts = [];
  // (Whisper hay “kéo dài” chữ cuối qua đoạn nói vấp: chữ dài > 1,2 s → chỉ tính 0,5 s đầu là chữ, phần sau xét như khoảng trống)
  if (s.thr != null) for (let i = 0; i + 1 < W.length; i++) {
    const a = W[i].e - W[i].s > 1.2 ? W[i].s + 0.5 : W[i].e, b = W[i + 1].s, gap = b - a;
    if (gap < 0.9 || gap > 8) continue;
    // khoảng ≥ 0,9 s KHÔNG có chữ nào: dù im lặng, tiếng động, tiếng ồn hay nói vấp → đều không phải nội dung → cắt, chừa 0,15 s mỗi đầu
    // (4/11 16:21: tiếng động 150,3–155,4 s, 139,6–142 s không đủ 40 % “to” nên trước đây bị giữ 1–2 s)
    job.mumbleCuts.push([a + 0.15, b - 0.15]);
  }
  job.silInfo = { thr: s.thr, noise: s.noise, speech: s.speech };
  live({ phase: 'cut' });
  log(`Đo ồn nền ${s.noise ?? '—'} dB, ngưỡng lặng ${s.thr ?? '—'} dB → ${s.sil.length} khoảng lặng${drops.length ? `, ${drops.length} câu nói với người quay / lặp` : ''}${fill.length ? `, ${fill.length} tiếng “ờ/à”` : ''}${job.mumbleCuts.length ? `, ${job.mumbleCuts.length} chỗ nói vấp không thành lời` : ''}`);
}

// ---------- 4. AI lập kế hoạch (dọn nói lại + chữ + cảnh phụ) ----------
export async function plan(job, log, live) {
  const brief = {
    genre: job.genre, genreName: GENRES[job.genre]?.name, format: job.format,
    sentences: job.sentences.map(({ i, start, end, text }) => ({ i, start, end, text })),
    auto_cut: job.autoDrops.map(d => ({ i: d.from, why: d.why })),
    retake_hint: (job.retakeGuess || []).map(d => ({ from: d.from, to: d.to })),
    main_scenes: (job.media.find(x => x.main)?.parts || []).filter(p => p.thay).map(p => ({ from: p.from, to: p.to, thay: p.thay.split(', ').slice(0, 5).join(', ') })),
    brolls: job.media.filter(x => !x.main).map(x => ({ file: x.file, dur: r2(x.dur), name: x.name, parts: (x.parts || []).map(p => ({ from: p.from, to: p.to, thay: p.thay || '', ...(p.map ? { map: true } : {}) })) })),
    icons: ICON_KEYS, emojis: EMOJI, cta_default: (IND[job.industry]?.cta) || GENRES[job.genre]?.cta,
    // NHẬN DIỆN NGÀNH + PHONG CÁCH (Master Rules III): khách chọn thì giữ, “tự động” thì AI tự phân loại
    industry_chosen: job.industry || '', style_chosen: job.style || '',
    industries: Object.fromEntries(INDUSTRIES.map(([id, name, st]) => [id, `${name} → ${st}`])), styles: STYLE_BRIEF,
    industry_rules: job.industry ? { [IND[job.industry].style]: RULES[IND[job.industry].style] } : RULES,
    ...(job.userNote ? { user_note: job.userNote } : {}), // khách dặn lúc “dựng lại theo ý …” — làm theo ưu tiên cao nhất
    kept_s: Math.round(keptGuess(job)), target: (() => { const S = STYLES[job.style] || STYLES[IND[job.industry]?.style]; return { texts: Math.max(3, Math.round(keptGuess(job) / (S?.pace.textEvery || 5))), brolls_every_s: S?.pace.brollEvery || 8, note: S ? '' : 'ngành tự động: chỉnh mật độ theo phong cách bạn chọn (styles)' }; })(),
  };
  wr(path.join(job.dir, 'brief.json'), brief);
  live({ phase: 'plan' });
  let p = null;
  if (aiMode() !== 'local' && brief.sentences.length) {
    try {
      p = await askAI(job, 'plan', brief, partial => live({ draft: partial }), log);
    } catch (e) { log(`AI lỗi → dùng bộ dựng dự phòng (${e.message})`); }
  }
  if (!p) { p = localPlan(brief); job.ai = 'bộ dựng dự phòng'; }
  // AI lỗi / JSON hỏng mất phần drop → dùng đoạn nói lại máy tự đoán (đã kiểm ở checkDrops)
  if ((!p.drop || !p.drop.length) && (p._salvaged || job.ai === 'bộ dựng dự phòng') && job.retakeGuess?.length) {
    p.drop = job.retakeGuess;
    log(`Máy tự bắt ${p.drop.length} đoạn nói lại: ${p.drop.map(d => `câu ${d.from}–${d.to}`).join(', ')}`);
  }
  if (p._salvaged) log(job.aiTruncated ? 'AI viết quá dài bị cụt → máy giữ phần đã viết và tự bù phần thiếu' : 'AI viết JSON lỗi 1 chỗ → đã sửa / nhặt lại phần dùng được');
  const nb = job.media.filter(m => !m.main).length, added = fillBrolls(job, p);
  if (nb) log(`Cảnh phụ: dùng ${new Set((p.brolls || []).map(b => b.file)).size}/${nb} cảnh${added ? ` (máy ghép thêm ${added} cảnh khớp lời nói)` : ''}`);
  wr(path.join(job.dir, 'plan.json'), p);
  return p;
}

// Bộ dựng dự phòng (không cần AI): bắt giá, con số, ý chính theo luật
const PRICE_RE = /(\d+(?:[.,]\d+)?)\s*(tỷ|tỉ|triệu|nghìn|ngàn|k)\b(?:\s*(\d{1,3}))?/i;
const NUM_RE = /(\d+(?:[.,]\d+)?)\s*(m2|m²|mét vuông|phòng|lầu|tầng|%|phút|bước|mẹo|km)/i;
export function localPlan(b) {
  const keep = b.sentences.filter(s => !b.auto_cut.some(c => c.i === s.i));
  const texts = [];
  const t0 = keep[0]?.start ?? 0, tEnd = keep[keep.length - 1]?.end ?? 0;
  const free = (s, d) => s > t0 + 2.5 && s + d < tEnd - 2 && !texts.some(t => s < t.start + t.dur + 0.3 && t.start < s + d + 0.3);
  for (const s of keep) {
    const pm = s.text.match(PRICE_RE), nm = s.text.match(NUM_RE);
    const at = m => r2(s.start + (s.end - s.start) * (s.text.indexOf(m[0]) / Math.max(1, s.text.length)));
    if (pm) {
      const unit = pm[2].toLowerCase().replace('tỉ', 'tỷ');
      const st = at(pm);
      if (free(st, 2.4)) texts.push({ tpl: 'price-red', start: st, dur: 2.4, lead: 'GIÁ', text: `${pm[1]}${pm[3] ? ',' + pm[3] : ''} ${unit.toUpperCase()}`, sub: /sổ hồng/i.test(s.text) ? 'sổ hồng riêng' : '', icon: 'money', why: 'người nói nhắc giá' });
    } else if (nm) {
      const st = at(nm), u = nm[2].toLowerCase();
      const txt = /m2|m²|mét vuông/.test(u) ? `${nm[1]} M²` : `${nm[1]} ${u.toUpperCase()}`;
      if (free(st, 2.4)) texts.push({ tpl: 'spec-gold', start: st, dur: 2.4, lead: /m2|m²|mét/.test(u) ? 'DIỆN TÍCH' : '', text: txt, sub: '', icon: /m2|m²|mét/.test(u) ? 'ruler' : 'check', why: 'người nói nhắc con số' });
    }
  }
  for (const s of keep) {
    const w = s.text.replace(/[.,!?]/g, '').split(/\s+/).filter(Boolean);
    if (w.length >= 3 && free(s.start + 0.1, 2.2) && texts.length < (tEnd - t0) / 5) {
      texts.push({ tpl: 'key-pop', start: r2(s.start + 0.1), dur: 2.2, lead: '', text: w.slice(0, 4).join(' ').toUpperCase().replace(/(\S+)$/, '*$1*'), sub: '', icon: '', why: 'ý chính đầu câu' });
    }
  }
  texts.sort((a, c) => a.start - c.start);
  const brolls = []; // bộ dự phòng: cảnh phụ do fillBrolls ghép theo lời nói (không rải đều bừa)
  const first = (keep[0]?.text || 'VIDEO MỚI').replace(/[.,!?]/g, '').split(/\s+/).slice(0, 4).join(' ').toUpperCase();
  const pr = keep.slice(1).find(s => PRICE_RE.test(s.text) && s.end - s.start >= 1.5 && s.end - s.start <= 4.5);
  // kịch bản dự phòng: gom câu liền nhau cùng loại (vị trí / giá / kết / chi tiết)
  const kind = (s, k) => k === 0 ? 'MỞ ĐẦU' : LOC_RE.test(s.text) ? 'VỊ TRÍ' : PRICE_RE.test(s.text) ? 'GIÁ BÁN' : k >= keep.length - 2 && /cảm ơn|đăng ký|liên hệ|nhắn tin|gọi|theo dõi|xin chào/i.test(s.text) ? 'KẾT' : 'CHI TIẾT';
  const script = [];
  keep.forEach((s, k) => { const pt = kind(s, k), l = script[script.length - 1]; if (l && l.part === pt) l.to = s.i; else script.push({ part: pt, from: s.i, to: s.i, goal: '', visual: '' }); });
  for (let k = script.length - 2; k > 0; k--) if (script[k].to === script[k].from && script[k].part !== 'GIÁ BÁN') { script[k - 1].to = script[k].to; script.splice(k, 1); }
  for (let k = script.length - 1; k > 0; k--) if (script[k].part === script[k - 1].part) { script[k - 1].to = script[k].to; script.splice(k, 1); }
  const understand = { summary: (keep[0]?.text || '').slice(0, 140), audience: '', goal: '', tone: '', best: pr ? pr.text.slice(0, 80) : '' };
  return { understand, script, drop: [], hook: { text: first, sub: '', why: 'câu mở đầu' }, ...(pr ? { cold_open: { start: pr.start, end: pr.end, why: 'giá nói trước cho tò mò' } } : {}), texts, brolls, cta: b.cta_default };
}

// MÁY GHÉP BÙ CẢNH PHỤ: cảnh khách gửi mà AI chưa dùng (hoặc AI viết cụt) → so TÊN FILE khách đặt + thứ AI nhìn thấy với LỜI NÓI,
// đặt cảnh đúng lúc người nói nhắc tới (giờ từng chữ). Không khớp câu nào thì KHÔNG ép. (4/11 16:21: 13 cảnh mà chỉ 3 cảnh vào video)
const STOP = new Set('va la co cua cho mot nhung cac thi se duoc rat o day nay kia cung voi khi da dang nha can cai chung ta minh anh chi em ban quy co chu ben trong ngoai len xuong ra vao tai nhu thoi roi luon nhe nha a o mp4 mov dji img vid'.split(' '));
// GIỮ DẤU khi so (bỏ dấu thì “tiện” = “tiền”, “lầu” = “lâu”); chữ chung chung đứng 1 mình không đủ để ghép
const kw = t => String(t || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(w => w && !STOP.has(plain(w)) && !/^\d+$/.test(w));
const GENERIC = new Set(['lầu', 'tầng', 'khu', 'vực', 'phòng', 'sân', 'căn', 'trệt', 'không', 'gian', 'cảnh', 'đẹp', 'rộng', 'lớn', 'mới', 'nhỏ', 'phía', 'trước', 'sau', 'thế', 'tiện', 'hơn', 'cũng', 'đầy', 'đủ', 'việc', 'tổng', 'diện', 'tích', 'hướng', 'chính', 'view', 'thể', 'đó', 'các', 'những']);
export function fillBrolls(job, p) {
  const drops = [...(job.autoDrops || []), ...(p.drop || [])];
  const ss = job.sentences.filter(x => !drops.some(d => x.i >= +d.from && x.i <= +(d.to ?? d.from)));
  if (ss.length < 3) return 0;
  const first = ss[0].i, last = ss[ss.length - 1].i;
  const used = (p.brolls || []).map(b => [+b.start - 0.4, +b.start + (+b.dur || 2.4) + 0.4]);
  for (const b of p.brolls || []) if (b.kind === 'map') used.push([+b.start, +b.end]);
  const busy = (a, e) => used.some(([x, y]) => a < y && e > x);
  let n = 0;
  for (const m of job.media.filter(x => !x.main)) {
    const have = (p.brolls || []).filter(b => b.file === m.file).length;
    if (have >= 2 || m.dur < 1) continue;
    const parts = (m.parts && m.parts.length ? m.parts : [{ from: 0.3, to: Math.max(0.6, m.dur - 0.3), thay: '' }]).filter(x => !x.map);
    // từ khoá: tên file (khách đặt, đáng tin nhất) + nhãn AI nhìn thấy
    const nameK = kw(m.name), cands = [];
    for (const pt of parts) {
      const K = [...new Set([...nameK, ...kw(String(pt.thay || '').split(',').slice(0, 2).join(' '))])];
      if (!K.length) continue;
      for (const x of ss) {
        if (x.i === first || x.i === last) continue;
        const ws = (job.words || []).filter(w => w.s >= x.start - 0.05 && w.e <= x.end + 0.05), T = ws.map(w => kw(w.w)[0] || '');
        // khớp theo cặp chữ (“phong ngu”, “san thuong”) mạnh hơn chữ lẻ
        let best = null;
        for (let k = 0; k < T.length; k++) {
          if (!T[k] || !K.includes(T[k])) continue;
          const ph = k + 1 < T.length && T[k + 1] ? T[k] + ' ' + T[k + 1] : '';
          const pair = ph && (nameK.join(' ').includes(ph) || String(pt.thay || '').toLowerCase().includes(ph));
          if (!pair && GENERIC.has(T[k])) continue; // “lầu”, “phòng”, “sân” đứng 1 mình không đủ
          const sc = (pair ? 3 : 2) + (nameK.includes(T[k]) ? 1 : 0);
          if (!best || sc > best.sc) best = { sc, t: ws[k].s };
        }
        // câu giới thiệu tổng quát đầu video (“… sân trước, sân sau, ban công, sân thượng, 4 phòng ngủ…”) chỉ kể tên → không phải lúc chèn cảnh
        if (best && x.start < ss[0].start + (ss[ss.length - 1].end - ss[0].start) * 0.12) best.sc -= 2;
        if (best && best.sc >= 3) cands.push({ ...best, pt, x });
      }
    }
    cands.sort((a, b) => b.sc - a.sc || a.t - b.t);
    for (const c of cands) {
      if ((p.brolls || []).filter(b => b.file === m.file).length >= 2) break;
      const dur = Math.min(2.6, Math.max(1.6, c.pt.to - c.pt.from - 0.2));
      if (busy(c.t - 0.3, c.t + dur)) continue;
      if ((p.brolls || []).some(b => b.file === m.file && Math.abs((+b.from || 0) - c.pt.from) < dur)) continue; // không dùng lặp đúng đoạn cảnh đã dùng
      (p.brolls = p.brolls || []).push({ file: m.file, start: r2(c.t), dur: r2(dur), from: r2(c.pt.from), tpl: BROLL_IN[(n + 1) % BROLL_IN.length], label: '', why: `máy ghép: lời “${c.x.text.slice(0, 50)}” khớp cảnh “${m.name}”`, auto: true });
      used.push([c.t - 0.4, c.t + dur + 0.4]);
      n++;
      break; // mỗi lượt 1 lần / cảnh; cảnh còn chỗ hợp thì lượt sau AI tự dùng thêm
    }
  }
  return n;
}

// ---------- 5. chốt chỗ cắt + đổi kế hoạch sang giờ timeline ----------
// Kiểm lại đoạn AI bảo bỏ (giống app): số trong đoạn bỏ phải còn ở phần giữ; nói lại ≥ 50 % chữ có lại; ekip ≤ 12 chữ/câu; tổng ≤ 45 % lời
function checkDrops(ss, cand) {
  const toks = t => plain(t).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(x => x.length > 1);
  const nums = t => String(t).match(/\d+/g) || [];
  const list = cand.map(c => ({ i: Math.max(0, Math.floor(+c.from)), j: Math.min(ss.length - 1, Math.floor(+(c.to ?? c.from))), why: ['noi_lai', 'ekip', 'lap'].includes(c.why) ? c.why : 'noi_lai', note: String(c.note || '').slice(0, 160) }))
    .filter(c => c.j >= c.i && ss[c.i]);
  const inCut = k => list.some(c => k >= c.i && k <= c.j);
  const keptText = ss.filter((_, k) => !inCut(k)).map(x => x.text).join(' ');
  const keptToks = new Set(toks(keptText)), keptNums = new Set(nums(keptText));
  const speech = ss.length ? ss[ss.length - 1].end - ss[0].start : 0;
  const ok = [];
  let total = 0;
  for (const c of list.sort((a, b) => a.i - b.i)) {
    const seg = ss.slice(c.i, c.j + 1), text = seg.map(x => x.text).join(' '), tk = toks(text);
    if (nums(text).some(n => !keptNums.has(n))) continue;
    if (c.why === 'ekip' && seg.some(x => x.n > 12)) continue;
    if (c.why === 'noi_lai' && tk.length > 5 && tk.filter(x => keptToks.has(x)).length / tk.length < 0.5) continue;
    const a = c.i ? Math.max(ss[c.i - 1].end + 0.12, ss[c.i].start - 0.15) : Math.max(0, ss[c.i].start - 0.15);
    const b = c.j + 1 < ss.length ? Math.min(ss[c.j + 1].start - 0.08, ss[c.j].end + 1.5) : ss[c.j].end + 0.4;
    if (b - a <= 0.15 || b - a > 90 || total + (b - a) > speech * 0.45) continue;
    total += b - a;
    ok.push({ a: r2(a), b: r2(b), why: c.why, note: c.note || text.slice(0, 80), text: text.slice(0, 120) });
  }
  return ok;
}

export function finalize(job, p) {
  job.styleInfo = resolveStyle(job, p); // phong cách theo ngành: nhịp, khoảng nghỉ, mở đầu, chuyển cảnh, âm thanh, màu
  const m = job.media.find(x => x.main), D0 = m.dur, ss = job.sentences;
  // chỗ bỏ = lặng + ờ/à + câu máy tự bắt + câu AI chỉ ra (đã kiểm)
  const drops = checkDrops(ss, [...job.autoDrops, ...(p.drop || [])]);
  job.drops = drops;
  // lời đang giữ: không cắt lặng xuyên qua lõi chữ (Whisper hay kéo dài chữ qua chỗ nghỉ → chỉ lấy lõi chữ ngắn)
  const inDrop = t => drops.some(d => t >= d.a && t <= d.b);
  // giữ trọn chữ (Whisper hay báo chữ sau chỗ nghỉ SỚM 0,3 s → để dư còn hơn cắt mất đầu chữ); chữ dài > 1,2 s là Whisper kéo qua chỗ nghỉ → chỉ giữ 0,4 s đầu
  const cores = (job.words || []).filter(w => !inDrop((w.s + w.e) / 2)).map(w => [w.s - 0.03, w.e - w.s < 1.2 ? w.e + 0.03 : w.s + 0.4]);
  // lặng DÀI (≥ 0,6 s): tin âm thanh đo được, cắt luôn dù máy chép lời báo chữ kéo dài phủ qua (4/11: “Vô, hai” 71,6–72,7 phủ 1,15 s im lặng → không cắt)
  // lặng ngắn + ờ/à + vấp + câu bỏ: không cắt vào lõi chữ đang giữ
  const protect = list => list.filter(([a, b]) => b - a > 0.15).flatMap(([a, b]) => {
    let parts = [[a, b]];
    for (const [x, y] of cores) parts = parts.flatMap(([u, v]) => (y <= u || x >= v ? [[u, v]] : [[u, x], [y, v]].filter(([p1, p2]) => p2 - p1 > 0.15)));
    return parts;
  });
  const silCut = silenceCuts(job);
  let cut = [...silCut, ...protect([...job.fillCuts, ...(job.mumbleCuts || []), ...drops.map(d => [d.a, d.b])])].sort((x, y) => x[0] - y[0]);
  const merged = [];
  for (const c of cut) { const l = merged[merged.length - 1]; if (l && c[0] <= l[1] + 0.05) l[1] = Math.max(l[1], c[1]); else merged.push([...c]); }
  // trước câu đầu + sau câu cuối cũng bỏ
  const firstS = ss.find(s => !inDrop(s.start + 0.01)), lastS = [...ss].reverse().find(s => !inDrop(s.end - 0.01));
  if (firstS && firstS.start > 0.5) merged.unshift([0, firstS.start - 0.15]);
  if (lastS && D0 - lastS.end > 0.8) merged.push([lastS.end + 0.4, D0]);
  merged.sort((x, y) => x[0] - y[0]);
  for (let i = merged.length - 1; i > 0; i--) if (merged[i][0] <= merged[i - 1][1] + 0.05) { merged[i - 1][1] = Math.max(merged[i - 1][1], merged[i][1]); merged.splice(i, 1); }
  const keep = [];
  let t = 0;
  for (const [a, b] of merged) { if (a > t + 0.18) keep.push([t, Math.min(a, D0)]); t = Math.max(t, b); }
  if (t < D0 - 0.1) keep.push([t, D0]);
  let segs = keep.filter(([a, b]) => b - a >= 0.25);
  if (!segs.length || segs.reduce((s, [a, b]) => s + b - a, 0) < D0 * 0.3) segs = [[0, D0]]; // chốt an toàn
  // MỞ ĐẦU GÂY TÒ MÒ (cold open): câu hấp dẫn nhất (giá, kết quả) phát trước 1,5–4,5 s rồi mới vào bài
  const cold = job.styleInfo.coldOpen ? coldOpen(job, p, segs, drops) : []; // sự kiện / tài liệu / giáo dục: giữ đúng trình tự
  let tl = 0;
  job.segs = [...cold.map(([a, b]) => ({ src: r2(a), end: r2(b), cold: true })), ...segs.map(([a, b]) => ({ src: r2(a), end: r2(b) }))]
    .map(s => { s.tl = r2(tl); tl += s.end - s.src; return s; });
  job.coldDur = r2(job.segs.filter(g => g.cold).reduce((x, g) => x + g.end - g.src, 0));
  job.duration = r2(tl);
  job.cuts = merged.map(([a, b]) => ({ a: r2(a), b: r2(b), why: drops.find(d => Math.abs(d.a - a) < 0.2)?.why || ((job.mumbleCuts || []).some(([x, y]) => Math.abs(x - a) < 0.3 || Math.abs(y - b) < 0.3) ? 'vap' : 'lang') }));
  const toTl = x => { const s = job.segs.find(g => !g.cold && x >= g.src - 0.02 && x <= g.end + 0.02); return s ? r2(s.tl + Math.max(0, x - s.src)) : null; };
  const coldWords = job.segs.filter(g => g.cold).flatMap(g => (job.words || []).filter(w => w.s >= g.src - 0.05 && w.e <= g.end + 0.1)
    .map(w => ({ w: w.w, s: r2(g.tl + Math.max(0, w.s - g.src)), e: r2(g.tl + Math.min(w.e, g.end) - g.src) })));
  job.tlWords = [...coldWords, ...(job.words || []).map(w => ({ w: w.w, s: toTl(w.s), e: toTl(w.e) })).filter(w => w.s != null && w.e != null && w.e > w.s)];
  applyFixes(job.tlWords, p.fix);
  // kế hoạch giây gốc → giờ timeline (mục rơi vào chỗ đã bỏ thì dời tới đoạn giữ kế tiếp)
  const fwd = x => { if (toTl(x) != null) return toTl(x); const s = job.segs.find(g => !g.cold && g.src > x); return s ? s.tl : null; };
  // BẢN ĐỒ: người nói vị trí / tiện ích bao lâu thì bản đồ hiện bấy lâu (đoạn liền, không phải 2–3 s như cảnh phụ thường)
  const maps = mapPlan(job, p, drops);
  // KỊCH BẢN AI (hiểu video) → giờ timeline để trang hiện; chương lấy từ kịch bản khi AI không ghi chapters
  const ssAt = i => ss[Math.max(0, Math.min(ss.length - 1, +i || 0))];
  const parts = (p.script || []).filter(x => x && x.part && isFinite(+x.from)).map(x => ({ part: String(x.part).toUpperCase().slice(0, 24), goal: String(x.goal || '').slice(0, 120), visual: String(x.visual || '').slice(0, 120), a: ssAt(x.from).start, b: ssAt(x.to ?? x.from).end }))
    .map(x => ({ ...x, tl: fwd(x.a) })).filter(x => x.tl != null && !(drops.some(d => x.a >= d.a - 0.2 && x.b <= d.b + 0.2)));
  job.story = { ...(p.understand || {}), industryName: job.styleInfo.industryName, styleName: job.styleInfo.name,
    parts: parts.map(({ part, goal, visual, tl }) => ({ part, goal, visual, tl: r2(tl) })),
    // THIẾU CẢNH QUAY (Master Rules: “thiếu footage phù hợp thì báo thiếu tư liệu, không bịa hình”): AI chỉ ra + máy tự dò
    missing: missingFootage(job, p, drops).map(m => ({ need: m.need, at: m.at != null ? fwd(+m.at) : null, why: m.why || '' })).slice(0, 8) };
  if (!(p.chapters || []).length && parts.length >= 3 && D0 - drops.reduce((x, d) => x + d.b - d.a, 0) >= 45)
    p = { ...p, chapters: parts.filter((x, k) => k > 0 && !/^(MỞ ĐẦU|KẾT|LỜI KẾT|KÊU GỌI)/.test(x.part)).map(x => ({ start: x.a, title: x.part })) };
  const others = (p.brolls || []).filter(b => b.kind !== 'map' && !maps.some(m => +b.start < m.end && +b.start + (+b.dur || 2.4) > m.start));
  const q = { ...p, texts: (p.texts || []).map(x => ({ ...x, start: fwd(+x.start) })).filter(x => x.start != null),
    brolls: [...maps.flatMap(m => { const a = fwd(m.start), b = fwd(m.end); return a != null && b != null && b - a > 1 ? [{ ...m, start: a, dur: r2(b - a) }] : []; }),
      ...others.map(x => ({ ...x, start: fwd(+x.start) })).filter(x => x.start != null)],
    chapters: (p.chapters || []).map(x => ({ ...x, start: fwd(+x.start) })).filter(x => x.start != null) };
  const T = buildTimeline(job, q);
  const removed = D0 - tl;
  return { T, removed };
}

// CHỖ LẶNG SẼ CẮT THẬT (dùng chung cho vạch đỏ trên trang + lúc cắt → thấy vạch đỏ nào là chỗ đó bị xoá thật):
// mỗi chỗ lặng chừa 0,1 s sau chữ trước + 0,15 s trước chữ sau (không mất đầu chữ); ≥ 0,45 s → cắt theo âm thanh (còn lại 0,25 s nghỉ);
// ngắn hơn → không cắt vào chữ máy chép lời báo (chỗ nghỉ ngắn tự nhiên giữ lại cho giọng không gấp)
export function silenceCuts(job) {
  // khoảng nghỉ giữ lại theo phong cách (mạng xã hội 0,2–0,25 s · phỏng vấn 0,4 s · tài liệu 0,55 s): chia 40 % sau chữ trước, 60 % trước chữ sau
  const keep = Math.max(0.2, +(job.styleInfo?.pauseKeep) || 0.25), pa = keep * 0.4, pb = keep * 0.6;
  const cores = (job.words || []).map(w => [w.s - 0.03, w.e - w.s < 1.2 ? w.e + 0.03 : w.s + 0.4]);
  return (job.silences || []).flatMap(([a, b]) => {
    const c = [a + pa, b - pb];
    if (c[1] - c[0] <= 0.15) return [];
    if (b - a >= Math.max(0.45, keep + 0.2)) return [c];
    let parts = [c];
    for (const [x, y] of cores) parts = parts.flatMap(([u, v]) => (y <= u || x >= v ? [[u, v]] : [[u, x], [y, v]].filter(([p1, p2]) => p2 - p1 > 0.15)));
    return parts;
  }).map(([a, b]) => [r2(a), r2(b)]);
}

// không gian người nói NHẮC TỚI mà không cảnh nào quay (tên file + AI nhìn cảnh phụ + AI nhìn video chính) → báo khách quay thêm
const SPACES = [['mặt tiền', /mặt tiền/], ['phòng khách', /phòng khách|sofa/], ['bếp', /bếp/], ['phòng ngủ', /phòng ngủ/], ['nhà vệ sinh', /toilet|vệ sinh|wc|lavabo|toa lét/],
  ['sân thượng', /sân thượng/], ['ban công', /ban công/], ['sân trước', /sân trước/], ['sân sau', /sân sau/], ['cầu thang', /cầu thang/], ['phòng thờ', /phòng thờ/],
  ['gara', /gara|ga ra|chỗ để xe/], ['hồ bơi', /hồ bơi/], ['sân vườn', /sân vườn|vườn/], ['giếng trời', /giếng trời/], ['bản đồ vị trí', /bản đồ|vệ tinh/]];
function missingFootage(job, p, drops) {
  const out = (p.missing || []).filter(m => m && m.need).map(m => ({ need: String(m.need).slice(0, 40), at: m.at, why: m.why }));
  if ((job.styleInfo?.id || 'bds') !== 'bds') return out;
  const have = [...job.media.filter(m => !m.main).flatMap(m => [m.name, ...(m.parts || []).map(x => x.thay)]), ...(job.media.find(m => m.main)?.parts || []).map(x => x.thay)].join(' | ').toLowerCase();
  const kept = job.sentences.filter(x => !drops.some(d => x.start >= d.a - 0.1 && x.end <= d.b + 0.1));
  for (const [name, re] of SPACES) {
    if (re.test(have) || out.some(o => re.test(o.need.toLowerCase()))) continue;
    if (name === 'bản đồ vị trí') { const x = kept.find(y => LOC_RE.test(y.text) && /(giáp|cách|cao tốc|quốc lộ|km)/i.test(y.text)); if (x) out.push({ need: name, at: x.start, why: 'người nói tả vị trí, khoảng cách' }); continue; }
    const x = kept.find(y => re.test(y.text.toLowerCase()));
    if (x) out.push({ need: name, at: x.start, why: `người nói nhắc “${name}” nhưng chưa có cảnh quay` });
  }
  return out;
}

// đoạn mở đầu gây tò mò: bám đúng đầu / cuối chữ, không lấy đoạn đã bỏ, chỉ khi video sau cắt ≥ 20 s
function coldOpen(job, p, segs, drops) {
  const c = p.cold_open;
  if (!c || !isFinite(+c.start) || !isFinite(+c.end) || segs.reduce((x, [a, b]) => x + b - a, 0) < 20) return [];
  const W = job.words || [];
  const w0 = W.find(w => w.s >= +c.start - 0.35 && w.e > +c.start + 0.1), w1 = [...W].reverse().find(w => w.e <= +c.end + 0.35);
  if (!w0 || !w1 || w1.e <= w0.s) return [];
  const a = w0.s - 0.08, b = (w1.e - w1.s > 1.2 ? w1.s + 0.5 : w1.e) + 0.12;
  if (b - a < 1.2 || b - a > 5 || a < segs[0][0] + 3 || drops.some(d => a < d.b && b > d.a)) return [];
  const out = segs.map(([x, y]) => [Math.max(x, a), Math.min(y, b)]).filter(([x, y]) => y - x > 0.2);
  return out.reduce((x, [u, v]) => x + v - u, 0) >= 1.2 ? out : [];
}

// sửa chính tả lời chép theo AI (“Cần Dũ” → “Cần Giuộc”) — thay đúng chuỗi chữ liên tiếp, giữ giờ từng chữ
function applyFixes(words, fixes) {
  const norm = t => String(t).toLowerCase().replace(/[.,!?…:;]/g, '');
  for (const f of (fixes || []).slice(0, 40)) {
    const sai = String(f.sai || '').trim().split(/\s+/).filter(Boolean), dung = String(f.dung || '').trim().split(/\s+/).filter(Boolean);
    if (!sai.length || !dung.length || /\d/.test(f.sai) || sai.length > 6) continue;
    for (let i = 0; i + sai.length <= words.length; i++) {
      if (!sai.every((x, k) => norm(words[i + k].w) === norm(x))) continue;
      const tail = (String(words[i + sai.length - 1].w).match(/[.,!?…]+$/) || [''])[0];
      const n = Math.min(sai.length, dung.length);
      for (let k = 0; k < sai.length; k++) words[i + k].w = k < n - 1 ? dung[k] : k === n - 1 ? dung.slice(n - 1).join(' ') + (k === sai.length - 1 ? tail : '') : '';
      if (n - 1 < sai.length - 1) words[i + sai.length - 1].w += tail;
    }
  }
  for (let i = words.length - 1; i >= 0; i--) if (!words[i].w) words.splice(i, 1);
}

// câu nói về vị trí / tiện ích / khoảng cách (không cần AI) — dùng khi AI chưa chỉ ra đoạn bản đồ
const LOC_RE = /(vị trí|toạ lạc|tọa lạc|giáp ranh|giáp với|liền kề|cách (?:trung tâm|chợ|trường|\d)|\d+(?:[.,]\d+)?\s*(?:km|ki lô mét|phút)\b|cao tốc|quốc lộ|tỉnh lộ|vành đai|chợ |trường học|bệnh viện|siêu thị|khu công nghiệp|trung tâm thương mại|sân bay|bến xe|thuộc (?:xã|huyện|phường|quận|tỉnh|thành phố)|tiện ích|di chuyển)/i;
function mapPlan(job, p, drops) {
  const mapParts = job.media.filter(m => !m.main).flatMap(m => (m.parts || []).filter(x => x.map).map(x => ({ file: m.file, ...x })));
  if (!mapParts.length) return [];
  const inDrop = t => drops.some(d => t >= d.a && t <= d.b);
  let spans = (p.brolls || []).filter(b => b.kind === 'map' && isFinite(+b.start) && isFinite(+b.end)).map(b => ({ start: +b.start, end: +b.end }));
  if (!spans.length) { // tự tìm: các câu liền nhau nói về vị trí
    let cur = null;
    for (const x of job.sentences) {
      if (inDrop(x.start + 0.05)) continue;
      if (LOC_RE.test(x.text)) { if (cur && x.start - cur.end < 2.5) cur.end = x.end; else spans.push(cur = { start: x.start, end: x.end }); }
    }
  }
  // ghép đoạn bản đồ liền nhau của cùng 1 file thành 1 cuộn dài
  const runs = [];
  for (const x of mapParts.sort((a, b) => a.file.localeCompare(b.file) || a.from - b.from)) {
    const l = runs[runs.length - 1];
    if (l && l.file === x.file && x.from - l.to < 0.5) l.to = x.to; else runs.push({ file: x.file, from: x.from, to: x.to });
  }
  const out = [];
  let ri = 0, off = 0;
  for (const sp of spans.filter(s => s.end - s.start >= 2).slice(0, 4)) {
    let a = sp.start;
    while (a < sp.end - 1 && ri < runs.length) { // đoạn bản đồ hết thì nối sang đoạn bản đồ kế tiếp
      const r = runs[ri], avail = r.to - r.from - off, d = Math.min(sp.end - a, avail);
      if (d >= 1) out.push({ kind: 'map', file: r.file, start: r2(a), end: r2(a + d), from: r2(r.from + off), tpl: 'fade', why: 'bản đồ hiện suốt lúc người nói về vị trí, tiện ích' });
      a += d; off += d;
      if (off >= r.to - r.from - 0.5) { ri++; off = 0; }
    }
  }
  return out;
}

// ---------- 6. timeline JSON (bản gốc) ----------
// ÂM THANH NHẤN = bộ của skill batdongsan-editor “mẫu 1” (Giang duyệt 28/10; 4/11 19:41: “SFX ồn quá, thay giống skill”):
// key1..6 = gõ phím đầu dòng phụ đề · lk_a (bật vút ngắn) / lk_b (tách–ting) = cụm chữ · whoosh (vút êm) / air (hơi thở) / thud (trầm nhẹ)
// = chuyển cảnh — tổng hợp bằng hook_sfx.py của skill (kit/sfx/). Bỏ ding / pop tổng hợp cũ (tiếng chói, dày).
// Mức trộn với giọng −14 LUFS theo mẫu 1: chuyển cảnh 0,5 × 0,6 · gõ phím 0,8 · cụm chữ 0,9.
const SFX_VOL = { whoosh: 0.32, air: 0.3, thud: 0.3, lk_a: 0.9, lk_b: 0.85, key: 0.8 };
const SFX_DUR = { whoosh: 1.01, air: 1.21, thud: 0.3, lk_a: 0.3, lk_b: 0.82, key: 0.06 };
export const BROLL_IN = ['whip', 'zoom', 'push', 'radial', 'fade', 'blur', 'slide']; // kiểu vào cảnh phụ (theo kho chuyển cảnh HyperFrames)
const LABEL_STYLE = { bds: 'block', banhang: 'bars', amthuc: 'pill', kienthuc: 'kicker', vlog: 'mask', chung: 'pill' };
// nhãn ngắn từ thứ AI nhìn thấy (“phòng khách, sofa…” → “PHÒNG KHÁCH”)
function roomOf(m, from) {
  const pt = (m.parts || []).find(x => from >= x.from - 0.01 && from < x.to) || (m.parts || [])[0];
  const t = String(pt?.thay || '').split(',')[0].trim();
  return t && t.length <= 18 && t.split(/\s+/).length <= 3 && !pt.map ? t.toUpperCase() : '';
}
export function buildTimeline(job, p) {
  const D = job.duration, clips = [], C0 = job.coldDur || 0, SY = job.styleInfo || resolveStyle(job, p);
  const TR = SY.transitions?.length ? SY.transitions : BROLL_IN;
  const okT = s => Math.max(0, Math.min(s, D - 0.5)), okD = (s, d) => Math.max(0.5, Math.min(d, D - s));
  job.segs.forEach((s, i) => clips.push({ id: 'v' + i, type: 'video', track: 0, start: s.tl, dur: r2(s.end - s.src), src: 'media/aroll.mp4', mediaStart: s.src, zoom: s.cold ? 1.12 : i % 2 ? 1.12 : 1, ...(s.cold ? { cold: true } : {}), why: s.cold ? 'mở đầu gây tò mò: câu hấp dẫn nhất phát trước' : i ? 'nối đoạn, zoom xen kẽ che chỗ cắt' : 'video chính' }));
  const bUsed = [], labels = [];
  let bi = 0;
  // cảnh phụ vào SỚM 0,3 s trước chữ được nhắc (mắt thấy trước tai nghe → mượt như người dựng thật); bản đồ thì đúng giờ
  const BL = SY.bLen || [3, 4.2], bAt = b => okT(+b.start - (b.kind === 'map' ? 0 : 0.3));
  const bl = (p.brolls || []).slice().sort((a, b) => a.start - b.start);
  bl.forEach((b, i) => {
    const m = job.media.find(x => x.file === b.file && !x.main);
    if (!m) return;
    const st = bAt(b), from = Math.max(0, Math.min(+b.from || 0, m.dur - 0.6));
    if (st < C0 + 0.3) return; // không đè đoạn mở đầu
    // dài theo phong cách (4/11 19:41 Giang: “cảnh phụ ra quá nhanh” — trước 2,3–2,9 s; mẫu 1: 2–4 s, BĐS giờ 3,2–4,5 s),
    // nhưng dừng trước cảnh phụ kế 0,3 s để cảnh sau không bị bỏ (khách gửi bao nhiêu cảnh phải dùng hết)
    const nx = bl.slice(i + 1).map(bAt).find(x => x > st + 1.5) ?? D;
    const want = b.kind === 'map' ? Math.min(+b.dur || 4, 40) : Math.max(BL[0], Math.min(BL[1], (+b.dur || 2.4) + 1.2));
    const dur = r2(okD(st, Math.min(want, m.dur - from, b.kind === 'map' ? want : Math.max(1.8, nx - 0.3 - st))));
    if (bUsed.some(([x, y]) => st < y + 0.25 && x < st + dur)) return; // không chồng cảnh phụ
    bUsed.push([st, st + dur]);
    // kiểu vào cảnh phụ: AI chọn nếu hợp phong cách, không thì xoay vòng trong bộ chuyển cảnh của phong cách (không lạm dụng 1 kiểu)
    const tpl = b.kind === 'map' ? 'fade' : TR.includes(b.tpl) ? b.tpl : TR[bi % TR.length];
    bi++;
    const c = { id: 'b' + i, type: 'broll', track: 1, start: r2(st), dur, src: 'media/' + b.file, mediaStart: r2(from), tpl, name: b.kind === 'map' ? 'Bản đồ vị trí' : m.name, kind: b.kind, ...(m.slow ? { slow: m.slow } : {}), why: b.why || '' };
    clips.push(c);
    // nhãn phòng / không gian trên cảnh phụ (AI ghi `label`, không có thì lấy thứ AI nhìn thấy — BĐS)
    const lb = String(b.label || (job.genre === 'bds' ? roomOf(m, from) : '') || '').trim().toUpperCase().slice(0, 22);
    if (lb && c.dur >= 1.4) labels.push({ start: r2(c.start + 0.4), dur: r2(Math.min(c.dur - 0.55, 3)), props: { text: lb, style: b.label_style || SY.label || 'pill' }, why: 'nhãn không gian trên cảnh phụ' });
  });
  const hookDur = Math.min(3, D * 0.3);
  if (p.hook?.text) clips.push({ id: 'hook', type: 'text', track: 2, start: 0.1, dur: r2(hookDur), tpl: 'hook-band', props: { text: p.hook.text, sub: p.hook.sub || '' }, why: p.hook.why || 'tiêu đề mở đầu' });
  let lastEnd = Math.max(0.1 + hookDur, C0);
  const tStart = lastEnd;
  // tên người nói (thanh tên kiểu truyền hình) — chỉ khi người nói tự giới thiệu
  if (p.speaker?.name && D > 12) labels.push({ start: r2(lastEnd + 0.3), dur: 3, props: { text: String(p.speaker.name).toUpperCase().slice(0, 26), sub: String(p.speaker.role || '').slice(0, 40), style: 'bars' }, why: 'giới thiệu người nói' });
  const TM = SY.tMin || 3, tl = (p.texts || []).filter(t => ['price-red', 'spec-gold', 'key-pop', 'list', 'stat', 'quote'].includes(t.tpl)).sort((a, b) => a.start - b.start);
  tl.forEach((t, i) => {
    const long = t.tpl === 'list' ? 1.2 + 0.6 * Math.min(4, (t.items || []).length) : t.tpl === 'quote' ? 3.6 : 3.2;
    // chữ điểm nhấn đứng lâu hơn (4/11 19:41 Giang: “để lâu thêm 1 tí” — trước 2,0–2,6 s): mẫu 1 = giữ ~1 s sau lời, tối thiểu ~3 s,
    // tới sát cụm sau (không đẩy cụm sau trễ khỏi lời nói của nó)
    let st = Math.max(+t.start || 0, lastEnd + 0.3), base = Math.min(Math.max(+t.dur || 2.2, 1.6), Math.max(3.2, long));
    const want = Math.max(TM, Math.min((+t.dur || 2.2) + 1, Math.max(TM, long) + 1)), nx = +tl[i + 1]?.start || D;
    let d = Math.max(base, Math.min(want, nx - 0.3 - st));
    if (st + d > D - 2.3) { d = D - 2.3 - st; if (d < 1.4) return; }
    clips.push({ id: 't' + i, type: 'text', track: 2, start: r2(st), dur: r2(d), tpl: t.tpl, props: { lead: t.lead || '', text: t.text, sub: t.sub || '', ...(t.tpl === 'list' ? { items: (t.items || []).slice(0, 4).map(x => String(x).slice(0, 28)) } : {}), ...(t.tpl === 'quote' ? { who: String(t.who || '').slice(0, 30) } : {}) }, why: t.why || '' });
    // mỗi chữ ≤ 1 hình đi kèm, nằm TRONG khối chữ (phía trên) để không bao giờ che chữ; ưu tiên emoji 3D động
    if (t.emoji && EMOJI[t.emoji]) clips.push({ id: 'i' + i, type: 'icon', track: 3, start: r2(st + 0.15), dur: r2(d - 0.15), tpl: 'emoji', attach: 't' + i, props: { emoji: t.emoji }, why: `emoji “${EMOJI[t.emoji]}” đi kèm chữ` });
    else if (t.icon && ICON_KEYS.includes(t.icon)) clips.push({ id: 'i' + i, type: 'icon', track: 3, start: r2(st + 0.2), dur: r2(d - 0.2), tpl: 'badge', attach: 't' + i, props: { icon: t.icon }, why: 'icon đi kèm chữ' });
    lastEnd = st + d;
  });
  // thẻ chương (“01 · VỊ TRÍ”) ở đầu mỗi phần lớn + vệt sáng chuyển phần
  const fx = [];
  (p.chapters || []).filter(x => x.title && x.start > tStart + 1).sort((a, b) => a.start - b.start)
    .filter((x, k, arr) => !k || x.start - arr[k - 1].start >= 12).slice(0, 5).forEach((x, k) => {
      labels.push({ start: r2(x.start), dur: 2.2, props: { text: String(x.title).toUpperCase().slice(0, 22), kicker: String(k + 1).padStart(2, '0'), style: x.style || 'kicker' }, why: 'thẻ chương: mở phần mới' });
      if (k < 3 && SY.fx?.leak) fx.push({ tpl: 'leak', start: x.start - 0.2, dur: 1.4, why: 'vệt sáng chuyển phần' });
    });
  if (C0) fx.push({ tpl: SY.fx?.flash ? 'flash' : 'leak', start: C0 - (SY.fx?.flash ? 0.18 : 0.4), dur: SY.fx?.flash ? 0.5 : 1.0, why: 'hết đoạn mở đầu, vào bài' });
  // nhãn: 1 cái 1 lúc, không đè nút kết
  const ctaS = Math.min(Math.max(lastEnd + 0.2, D - 2.2), D - 1.2);
  let le = -1;
  labels.sort((a, b) => a.start - b.start).forEach((l, k) => {
    if (l.start < le + 0.2 || l.start + l.dur > ctaS - 0.1) return;
    if (clips.some(x => x.type === 'label' && x.props.text === l.props.text && l.start - x.start < 40)) return; // không lặp nhãn
    clips.push({ id: 'l' + k, type: 'label', track: 7, tpl: 'label', ...l });
    le = l.start + l.dur;
  });
  fx.forEach((f, k) => f.start >= 0 && f.start + f.dur < D && clips.push({ id: 'f' + k, type: 'fx', track: 8, ...f, start: r2(f.start) }));
  const ch = String(p.channel || '').trim();
  clips.push({ id: 'cta', type: 'text', track: 2, start: r2(ctaS), dur: r2(D - ctaS), tpl: p.cta_style === 'follow' && ch ? 'cta-follow' : 'cta', props: { text: p.cta || SY.cta || GENRES[job.genre]?.cta, ...(ch ? { name: ch.slice(0, 24) } : {}) }, why: 'câu kêu gọi cuối video' });
  // PHỤ ĐỀ TÔ MÀU THEO NGHĨA (4/11 Giang: “TRỒNG CÂY XANH phải tô cả CÂY XANH”): tô cả CỤM có nghĩa — cụm AI chọn (`keywords`),
  // cụm trong *…* của chữ điểm nhấn, con số + đơn vị — chứ không tô từng tiếng đang nói
  markKeywords(job.tlWords || [], [...(p.keywords || []), ...[p.hook, ...(p.texts || [])].flatMap(t => String(t?.text || '').match(/\*([^*]+)\*/g) || []).map(x => x.replace(/\*/g, '')).filter(x => x.trim().split(/\s+/).length >= 2)]); // 1 tiếng lẻ (“THOÁNG”) không đủ nghĩa → không tô
  // phụ đề: ≤ 3 chữ / dòng, ≤ 16 ký tự, xuống dòng ở dấu câu
  const lines = [];
  let cur = [];
  for (const w of job.tlWords || []) {
    const txt = [...cur, w].map(x => x.w).join(' ');
    if (cur.length && (cur.length >= 3 || txt.length > 16 || w.s - cur[cur.length - 1].e > 0.5 || w.s < cur[cur.length - 1].s || /[.?!,]$/.test(cur[cur.length - 1].w))) { lines.push(cur); cur = []; }
    cur.push(w);
  }
  if (cur.length) lines.push(cur);
  lines.forEach((l, i) => {
    const s = l[0].s, e = Math.max(l[l.length - 1].e, s + 0.4), next = lines[i + 1]?.[0].s ?? D;
    clips.push({ id: 's' + i, type: 'subs', track: 4, start: r2(s), dur: r2(Math.max(0.3, Math.min(e + 0.25, next > s ? next : e + 0.25) - s)), tpl: 'karaoke', props: { words: l.map(w => ({ w: w.w.replace(/[.,!?]+$/, ''), s: r2(w.s), ...(w.hl ? { hl: 1 } : {}) })) } });
  });
  punches(clips, job.tlWords || [], D, SY.pace?.punchGap ?? 4, SY.pace?.punchKey !== false && SY.punch !== 'none');
  // âm thanh nhấn kiểu mẫu 1 — THƯA, TỰ NHIÊN (video thử của skill: 78 tiếng / 3 phút, Giang duyệt; gõ từng chữ ~550 tiếng bị chê lạm dụng)
  let sn = 0;
  const sAt = [], lvl = { hi: 3, mid: 2, lo: 1, min: 0 }[SY.sfx] ?? 2;
  const sfx = (kind, t, file = kind, k = 1) => { t = r2(Math.max(0, t)); sAt.push(t);
    clips.push({ id: 'x' + sn++, type: 'sfx', track: 5 + (sn % 2), start: t, dur: SFX_DUR[kind] || 0.5, src: `kit/sfx/${file}.wav`, vol: r2((SFX_VOL[kind] ?? 0.6) * k), why: 'âm thanh nhấn' }); };
  let lastB = -9, lk = 0;
  for (const c of [...clips].sort((a, b) => a.start - b.start)) {
    // mỗi cụm chữ CHỈ 1 tiếng lúc từ chính chạm, đổi lk_a ↔ lk_b giữa các cụm; nút kết / nhãn / icon / giật zoom: không tiếng
    if (c.type === 'text' && !/^cta/.test(c.tpl)) { const n = lk++ % 2 ? 'lk_b' : 'lk_a'; sfx(n, c.start + (c.tpl === 'price-red' || SY.anim === 'stamp' ? 0.3 : 0.12), n, lvl ? 1 : 0.8); }
    // cảnh phụ vào: vút êm (zoom/whip/slide) hoặc hơi thở (hoà / mờ) — đỉnh tiếng rơi giữa lúc chuyển
    if (c.type === 'broll' && (lvl >= 2 || (lvl === 1 && (c.kind === 'map' || c.start - lastB > 8)))) { sfx(['fade', 'blur'].includes(c.tpl) ? 'air' : 'whoosh', c.start - 0.12); lastB = c.start; }
    if (c.type === 'fx') sfx('air', c.start - 0.1);
  }
  // phụ đề: gõ phím CHỈ ĐẦU DÒNG, cách nhau ≥ 3,5 s (bán hàng / thể thao 2,5 s, doanh nghiệp / giáo dục 5 s, cinematic / phỏng vấn: không gõ) — tổng ≈ 25 tiếng/phút như mẫu 1,
  // nhường 0,6 s quanh tiếng cụm chữ / chuyển cảnh
  if (lvl >= 1) { const gap = { 3: 2.5, 2: 3.5, 1: 5 }[lvl]; let last = -9, kk = 0;
    for (const s of clips.filter(c => c.type === 'subs').sort((a, b) => a.start - b.start)) {
      if (s.start - last < gap || s.start > D - 0.5 || sAt.some(x => Math.abs(x - s.start) < 0.6)) continue;
      sfx('key', s.start, `key${kk++ % 6 + 1}`); last = s.start;
    } }
  const g = SY.grade || DEFAULT_GRADE;
  const T = { format: job.format, genre: job.genre, style: SY.id, industry: SY.industry, duration: r2(D), fps: 30,
    grade: { sat: g.sat, bri: g.bri, con: g.con, warm: g.warm || 0, sharp: DEFAULT_GRADE.sharp }, punch: SY.punch, brollVol: SY.brollVol || 0, clips };
  faceAvoid(T, job);
  return T;
}

// LUẬT CỨNG: CHỮ / NÚT / NHÃN KHÔNG CHE MẶT NGƯỜI NÓI (4/11 20:21 Giang: “NHẮN TIN XEM NHÀ NGAY” che mặt nhân vật).
// Mặt tìm bằng YuNet (lib/faces.mjs, giây gốc) → đổi sang giờ timeline qua từng đoạn video chính (đúng cả sau khi chat cắt đoạn),
// tính zoom của đoạn, bỏ lúc cảnh phụ che kín. Video BĐS của Giang quay vừa/xa: mặt nằm 39–58 % chiều cao (đo căn Nhà Xinh) = đúng
// vùng nút kết 47 % / nhãn 49 % → khối nào trúng mặt thì dời sang chỗ trống (không đè chữ khác — vùng 11–42 % / 45–60 % / 67–76 %).
// props.top (tỉ lệ chiều cao) chỉ máy đặt (`topAuto`); khách tự đặt vị trí qua chat thì giữ nguyên.
const LOCK_TPL = ['key-pop', 'spec-gold', 'price-red', 'stat', 'list', 'quote'];
const kindOf = c => c.type === 'label' ? 'label' : c.tpl === 'cta' ? 'cta' : c.tpl === 'cta-follow' ? 'cta-follow' : c.tpl === 'hook-band' ? 'hook' : LOCK_TPL.includes(c.tpl) ? 'lock' : null;
const Y0 = { cta: 0.47, 'cta-follow': 0.45, label: 0.49, lock: 0.11, hook: 0.13, subs: 0.67 };
// chiều cao ước theo đúng cỡ chữ gen.mjs dùng (khung 1080×1920) — để biết khối chữ chiếm từ đâu tới đâu
function blockH(c, k, T, ico) {
  const n = String(c.props?.text || '').replace(/\*/g, '').length, W = 1080, H = 1920;
  if (k === 'subs') return 0.095;
  if (k === 'cta') return (68 + Math.ceil(n / 22) * 68) / H;
  if (k === 'cta-follow') return 0.095;
  if (k === 'label') return c.props?.style === 'kicker' ? 0.095 : c.props?.sub ? 0.085 : 0.07;
  if (k === 'hook') return 0.13 + (c.props?.sub ? 0.04 : 0);
  const ts = +(T.textStyle?.scale) || 1, icoH = ico ? (ico.props?.size === 'big' || c.props?.emojiSize === 'big' ? 0.28 : 0.075) : 0, lead = c.props?.lead ? 0.04 : 0;
  if (c.tpl === 'list') return icoH + lead + 0.055 * Math.max(1, (c.props?.items || []).length);
  if (c.tpl === 'quote') return 0.22;
  if (c.tpl === 'key-pop') { const KB = { corporate: 96, cinematic: 76, beauty: 84, edu: 100, interview: 100, vlog: 104 }[T.style] || 112;
    const f = Math.min(KB * ts, (W * 0.84 * 2) / Math.max(1, n) / (T.style === 'cinematic' ? 0.85 : 0.66)), lines = n * f * 0.62 > W * 0.84 ? 2 : 1;
    return icoH + lead + lines * f * 1.05 / H; }
  return icoH + lead + Math.min(200 * ts, (W * 0.9) / Math.max(1, n) / 0.5) * 1.05 / H + (c.props?.sub ? 0.045 : 0); // số / giá 1 dòng
}
export function facesOnTimeline(T, job) {
  if (!job.faces?.length) return [];
  const vids = T.clips.filter(c => c.type === 'video' && /aroll/.test(c.src || '')), brs = T.clips.filter(c => c.type === 'broll'), out = [];
  for (const v of vids) {
    const a = +v.mediaStart || 0, z = (v.zoom || 1) + 0.05, tr = y => 0.5 + (y - 0.5) * z; // đoạn video phóng quanh tâm (+ đẩy nhẹ / giật zoom)
    for (const f of job.faces) {
      if (f.t < a - 0.5 || f.t > a + v.dur + 0.5) continue;
      const t = v.start + f.t - a;
      if (brs.some(b => t > b.start + 0.3 && t < b.start + b.dur - 0.3)) continue; // cảnh phụ đang che kín
      // MẶT (trán → cằm, không tính tóc): chữ được phép chạm tóc như video TikTok thường làm, không được che mắt / miệng
      out.push({ t, top: tr(f.y - 0.12 * f.h), bot: tr(f.y + 1.08 * f.h), l: 0.5 + (f.x - 0.1 * f.w - 0.5) * z, r: 0.5 + (f.x + 1.1 * f.w - 0.5) * z });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}
function boxes(T) {
  const att = {}; for (const c of T.clips) if (c.type === 'icon' && c.attach) att[c.attach] = c;
  return T.clips.map(c => { const k = kindOf(c) || (c.type === 'subs' ? 'subs' : null); if (!k) return null;
    return { c, k, y: c.props?.top ?? Y0[k], h: blockH(c, k, T, att[c.id]) * (+c.props?.zoom || 1), x0: k === 'label' ? 0.05 : 0.06, x1: k === 'label' ? 0.8 : 0.86 }; }).filter(Boolean);
}
const near = (f, c) => f.t >= c.start - 0.1 && f.t <= c.start + c.dur + 0.1;
export function faceHits(T, job, F = facesOnTimeline(T, job)) {
  const hits = [];
  for (const b of boxes(T)) {
    if (b.k === 'subs' || b.c.props?.behind) continue;
    const f = F.find(f => near(f, b.c) && f.bot > b.y && f.top < b.y + b.h && f.r > b.x0 && f.l < b.x1);
    if (f) hits.push({ id: b.c.id, k: b.k, t: r2(f.t), face: [r2(f.top), r2(f.bot)] });
  }
  return hits;
}
export function faceAvoid(T, job) {
  for (const c of T.clips) if (c.props?.topAuto) { delete c.props.top; delete c.props.zoom; delete c.props.topAuto; }
  const F = facesOnTimeline(T, job);
  if (!F.length) return [];
  const all = boxes(T), moved = [];
  const busy = (b, y, h) => all.some(o => o !== b && o.c.start < b.c.start + b.c.dur && b.c.start < o.c.start + o.c.dur && o.y < y + h + 0.012 && y < o.y + o.h + 0.012);
  for (const b of all) {
    const c = b.c;
    if (b.k === 'subs' || c.props?.behind || (c.props?.top != null && !c.props.topAuto)) continue;
    const fs = F.filter(f => near(f, c) && f.r > b.x0 && f.l < b.x1);
    const hit = (y, h) => fs.some(f => f.bot > y - 0.008 && f.top < y + h + 0.008);
    if (!fs.length || !hit(b.y, b.h)) continue;
    const fTop = Math.min(...fs.map(f => f.top)), fBot = Math.max(...fs.map(f => f.bot));
    // chỗ thử theo thứ tự: vùng thường của khối · trên mặt · dưới mặt · (chữ to) thu nhỏ 18 % rồi thử lại — không đè chữ khác, không ra khỏi vùng an toàn 5–90 %
    const tries = [];
    for (const z of b.k === 'lock' || b.k === 'hook' ? [1, 0.82] : [1]) {
      const h = b.h * z, base = { cta: [0.26, 0.79], 'cta-follow': [0.24, 0.79], label: [0.575, 0.3], lock: [0.06], hook: [0.06] }[b.k];
      for (const y of [...base, fTop - h - 0.015, fBot + 0.015]) tries.push([y, h, z]);
    }
    const ok = tries.find(([y, h]) => y >= 0.05 && y + h <= 0.9 && !hit(y, h) && !busy(b, y, h));
    if (!ok) continue; // không còn chỗ trống không đè chữ khác → giữ (kiểm duyệt báo)
    const [y, h, z] = ok;
    c.props = { ...(c.props || {}), top: r2(y), ...(z < 1 ? { zoom: z } : {}), topAuto: true };
    b.y = y; b.h = h;
    moved.push({ id: c.id, to: r2(y), z });
  }
  return moved;
}

const UNIT = /^(tỷ|tỉ|triệu|nghìn|ngàn|k|m|m2|m²|mét|km|phòng|toilet|wc|lầu|tầng|trệt|phút|giây|%|năm|người|chỗ|xe|căn|ghế)$/i;
const nk = t => String(t || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}%²,]/gu, '').replace(/,$/, '');
function markKeywords(words, phrases) {
  const P = [...new Set(phrases.map(x => String(x).trim()).filter(Boolean))].map(x => x.split(/\s+/).map(nk).filter(Boolean)).filter(x => x.length && x.join('').length >= 3);
  const T = words.map(w => nk(w.w));
  for (let i = 0; i < T.length; i++) {
    for (const ph of P) if (ph.every((x, k) => T[i + k] === x)) for (let k = 0; k < ph.length; k++) words[i + k].hl = 1;
    if (/^\d/.test(T[i])) { words[i].hl = 1; if (UNIT.test(T[i + 1] || '')) words[i + 1].hl = 1; }
  }
}

// ĐỔI NHỊP: cứ ≤ 4 s màn hình phải có gì đó thay đổi (cắt, cảnh phụ, chữ, nhãn). Chỗ nào để mặt người nói lâu hơn
// thì “giật zoom” (punch-in) đúng đầu 1 chữ; chữ ý chính (key-pop) cũng giật zoom cho mạnh
function punches(clips, words, D, GAP = 4, KEY = true) {
  if (GAP >= 60 && !KEY) return; // cinematic: không giật zoom
  const ch = clips.filter(c => ['video', 'broll', 'text', 'label'].includes(c.type) && c.tpl !== 'cta').flatMap(c => c.type === 'broll' || c.type === 'label' ? [c.start, c.start + c.dur] : [c.start]);
  const covered = t => clips.some(c => c.type === 'broll' && t > c.start - 0.2 && t < c.start + c.dur + 0.2);
  for (const v of clips.filter(c => c.type === 'video')) {
    const a = v.start, b = v.start + v.dur, P = [];
    if (KEY) for (const t of clips.filter(c => c.tpl === 'key-pop' && c.start > a + 0.8 && c.start < b - 0.8).map(c => c.start)) if (!covered(t)) P.push(t);
    for (let guard = 0; guard < 40; guard++) {
      const pts = [...new Set([a, b, ...P, ...ch.filter(t => t > a && t < b)])].sort((x, y) => x - y);
      let gap = null;
      for (let k = 1; k < pts.length; k++) if (pts[k] - pts[k - 1] > GAP && !covered((pts[k] + pts[k - 1]) / 2)) { gap = [pts[k - 1], pts[k]]; break; }
      if (!gap) break;
      const mid = (gap[0] + gap[1]) / 2;
      const w = words.filter(x => x.s > gap[0] + 1.2 && x.s < gap[1] - 1.2).sort((x, y) => Math.abs(x.s - mid) - Math.abs(y.s - mid))[0];
      const t = w ? w.s : mid;
      if (t < a + 0.6 || t > b - 0.6) break;
      P.push(t);
    }
    if (P.length) v.punch = [...new Set(P.map(r2))].sort((x, y) => x - y);
  }
}

// Thứ tự thao tác cho con trỏ AI diễn lại (giống người dựng thật)
export function opsForCursor(T) {
  const order = ['broll', 'text', 'label', 'icon', 'fx', 'sfx'];
  const label = { broll: 'Ghép cảnh phụ', text: 'Thêm chữ', label: 'Gắn nhãn', icon: 'Gắn icon', fx: 'Thêm hiệu ứng chuyển', sfx: 'Thêm âm thanh' };
  return T.clips.filter(c => order.includes(c.type))
    .sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type) || a.start - b.start)
    .map(c => ({ op: 'add', id: c.id, say: c.props?.emoji ? `Gắn emoji động “${EMOJI[c.props.emoji] || c.props.emoji}”` : `${label[c.type]}${c.props?.text ? ' “' + c.props.text.replace(/\*/g, '') + '”' : c.name ? ' “' + c.name + '”' : ''}`, why: c.props?.emoji ? 'đi kèm chữ, nằm phía trên để không che chữ' : c.why || '' }))
    .concat([{ op: 'add', id: 's*', say: 'Thêm phụ đề karaoke', why: 'chữ đang nói sáng lên' }]);
}

// ---------- 7. ghi index.html HyperFrames ----------
export function writeComposition(job) {
  const T = rd(path.join(job.dir, 'timeline.json'));
  fs.mkdirSync(path.join(job.dir, 'kit', 'fonts'), { recursive: true });
  for (const f of ['gsap.min.js', 'whoosh.wav', 'ding.wav', 'pop.wav']) if (fs.existsSync(path.join(KIT, f))) fs.copyFileSync(path.join(KIT, f), path.join(job.dir, 'kit', f)); // 3 tiếng cũ: cho job dựng trước 4/11 19:41
  fs.mkdirSync(path.join(job.dir, 'kit', 'sfx'), { recursive: true });
  for (const f of fs.readdirSync(path.join(KIT, 'sfx'))) if (f.endsWith('.wav')) fs.copyFileSync(path.join(KIT, 'sfx', f), path.join(job.dir, 'kit', 'sfx', f));
  for (const f of fs.readdirSync(path.join(KIT, 'fonts'))) fs.copyFileSync(path.join(KIT, 'fonts', f), path.join(job.dir, 'kit', 'fonts', f));
  fs.mkdirSync(path.join(job.dir, 'kit', 'emoji'), { recursive: true });
  for (const f of fs.readdirSync(path.join(KIT, 'emoji'))) if (f.endsWith('.svg')) fs.copyFileSync(path.join(KIT, 'emoji', f), path.join(job.dir, 'kit', 'emoji', f));
  // phụ đề kiểu HyperFrames (composition con cap.html) — xem gen.mjs capInfo
  try { const cap = capInfo(T); if (cap) { fs.mkdirSync(path.join(job.dir, 'compositions'), { recursive: true }); fs.writeFileSync(path.join(job.dir, cap.file), cap.html); } } catch (e) { console.error('Phụ đề HyperFrames lỗi, dùng karaoke cũ:', e.message); T.captionStyle = 'karaoke'; }
  fs.writeFileSync(path.join(job.dir, 'index.html'), build(T));
}

// ---------- 7b. chữ SAU người nói: tách nền người nói đúng đoạn có chữ, đặt lớp người đè lên chữ ----------
export async function makeCutouts(job, T, log) {
  const want = T.clips.filter(c => c.type === 'text' && c.props?.behind);
  // bỏ lớp người cũ của chữ không còn “sau người” / đã đổi giờ
  T.clips = T.clips.filter(c => c.type !== 'cutout' || want.some(t => t.id === c.of && t.start === c.tStart && t.dur === c.tDur));
  for (const t of want) {
    if (T.clips.some(c => c.type === 'cutout' && c.of === t.id)) continue;
    const a0 = t.start, a1 = t.start + t.dur;
    const vids = T.clips.filter(c => c.type === 'video' && c.start < a1 && c.start + c.dur > a0);
    for (const v of vids) delete v.punch; // lớp người phải zoom y hệt video bên dưới → bỏ giật zoom ở đoạn này
    let k = 0;
    for (const v of vids) {
      const s0 = Math.max(a0, v.start), s1 = Math.min(a1, v.start + v.dur);
      if (s1 - s0 < 0.2) continue;
      const id = `k_${t.id}_${k++}`, src = `media/${id}-src.mp4`, out = `media/${id}.webm`;
      const t0 = Date.now();
      await slot('cpu', async () => {
        await run('ffmpeg', ['-y', '-v', 'error', '-ss', String(v.mediaStart + (s0 - v.start)), '-t', String(s1 - s0), '-i', path.join(job.dir, 'media', 'aroll.mp4'), '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', path.join(job.dir, src)]);
        await run('npx', ['hyperframes', 'remove-background', src, '-o', out, '--quality', 'balanced'], { cwd: job.dir, timeout: 15 * 60000 });
      });
      // zoom của đoạn video bên dưới (1 → +0,04 suốt đoạn) — lớp người phải zoom y hệt để khớp
      const z = v.zoom || 1, zAt = x => z + 0.04 * ((x - v.start) / v.dur);
      T.clips.push({ id, type: 'cutout', track: 2, start: r2(s0), dur: r2(s1 - s0), src: out, of: t.id, tStart: t.start, tDur: t.dur, z0: zAt(s0), z1: zAt(s1), why: 'tách người nói khỏi nền để chữ nằm sau người' });
      log && log(`Tách người nói khỏi nền ${r2(s1 - s0)} s cho chữ “${String(t.props.text).replace(/\*/g, '')}” · ${Math.round((Date.now() - t0) / 1000)} s`);
    }
  }
}

// ---------- 8. chat sửa ----------
export async function chat(job, text, target, log) {
  const T = rd(path.join(job.dir, 'timeline.json'));
  const slim = T.clips.filter(c => c.type !== 'subs' && c.type !== 'sfx').map(({ id, type, tpl, start, dur, props, name, src, mediaStart, kind }) => ({ id, type, tpl, start, dur, ...(props ? { props } : {}), ...(name ? { name } : {}), ...(type === 'broll' ? { file: String(src).replace('media/', ''), from: mediaStart, kind } : {}) }));
  // AI phải THẤY video như editor: lời thoại theo giờ timeline (sau cắt), cảnh phụ có sẵn + thứ AI nhìn thấy, thiết lập hiện tại
  const lines = [];
  let cur = null;
  for (const w of job.tlWords || []) {
    if (!cur || w.s - cur.end > 0.6 || /[.?!]$/.test(cur.text) || cur.text.length > 160) lines.push(cur = { start: w.s, end: w.e, text: w.w });
    else { cur.text += ' ' + w.w; cur.end = w.e; }
  }
  const input = { request: text, target: target || '', duration: T.duration, timeline: slim,
    transcript: lines.map(l => ({ start: r2(l.start), end: r2(l.end), text: l.text })),
    brolls: job.media.filter(m => !m.main).map(m => ({ file: m.file, name: m.name, dur: r2(m.dur), parts: (m.parts || []).map(p => ({ from: p.from, to: p.to, thay: String(p.thay || '').split(', ').slice(0, 4).join(', ') })) })),
    settings: { grade: T.grade || DEFAULT_GRADE, subs: T.subs || {}, texts: T.textStyle || {}, sfx: T.sfx || {}, style: T.style || '' },
    styles: STYLE_BRIEF,
    icons: ICON_KEYS, emojis: EMOJI };
  let ops = null, say = '';
  if (aiMode() !== 'local') {
    try { const r = await askAI(job, 'chat', input, null, log); ops = Array.isArray(r) ? r : r?.ops; say = String((r && !Array.isArray(r) && r.say) || ''); }
    catch (e) { log && log(`AI lỗi → hiểu lệnh bằng bộ dự phòng (${e.message})`); }
  }
  if (!Array.isArray(ops) || (!ops.length && !say)) { const lo = localCommand(text, target, T); if (lo.length || !Array.isArray(ops)) ops = lo; }
  // “làm lại / dựng lại theo ý …” → AI lập lại cả kế hoạch có kèm lời dặn của khách (giữ chỗ cắt)
  // “đổi phong cách sang sang trọng / cinematic …” → dựng lại timeline theo phong cách mới từ kế hoạch đã có (không gọi AI lại)
  const so = ops.find(o => o.op === 'style' && STYLES[o.style]);
  if (so) {
    job.styleOverride = so.style;
    const p = rd(path.join(job.dir, 'plan.json'));
    const { T: T2 } = finalize(job, p);
    T2.subs = T.subs; T2.textStyle = T.textStyle; T2.sfx = T.sfx;
    wr(path.join(job.dir, 'timeline.json'), T2);
    writeComposition(job);
    return { ops: [{ op: 'style', id: 'v0', say: say || `Đổi phong cách: ${STYLES[so.style].name}` }], say: say || `Đã đổi sang phong cách ${STYLES[so.style].name}.` };
  }
  const rp = ops.find(o => o.op === 'replan');
  if (rp) {
    log && log('AI dựng lại theo lời dặn: ' + (rp.note || text));
    job.userNote = String(rp.note || text).slice(0, 500);
    const p = await plan(job, log || (() => {}), () => {});
    const { T: T2 } = finalize(job, p);
    T2.grade = T.grade; T2.subs = T.subs; T2.textStyle = T.textStyle; T2.sfx = T.sfx;
    wr(path.join(job.dir, 'timeline.json'), T2);
    writeComposition(job);
    return { ops: [{ op: 'replan', id: 'v0', say: say || 'Dựng lại theo lời dặn' }], say: say || 'Đã dựng lại theo ý bạn.' };
  }
  const applied = applyOps(T, ops, job);
  faceAvoid(T, job); // chat dời / cắt / thêm chữ → xếp lại cho khỏi che mặt
  await makeCutouts(job, T, log);
  wr(path.join(job.dir, 'timeline.json'), T);
  writeComposition(job);
  return { ops: applied, say };
}

// CẮT BỎ 1 khoảng trên timeline (giây sau cắt) như editor bấm xoá + dồn: mọi clip phía sau dời lên, clip vắt qua thì tách / tỉa
export function rippleCut(T, a, b) {
  a = Math.max(0, +a); b = Math.min(T.duration, +b);
  const d = b - a;
  if (!(d > 0.1)) return 0;
  const out = [];
  for (const c of T.clips) {
    const s = c.start, e = c.start + c.dur;
    const shiftW = x => { if (x.props?.words) x.props.words = x.props.words.map(w => ({ ...w, s: r2(w.s - d) })); };
    if (e <= a + 0.01) { out.push(c); continue; }
    if (s >= b - 0.01) { c.start = r2(s - d); shiftW(c); if (c.punch) c.punch = c.punch.map(t => r2(t - d)); out.push(c); continue; }
    if (c.type === 'video' || c.type === 'broll') {
      const ms = +c.mediaStart || 0;
      if (s < a && e > b) { // vắt qua cả khoảng → tách 2 đoạn
        const c2 = { ...c, id: c.id + 'r' + Math.round(a * 10), start: r2(a), dur: r2(e - b), mediaStart: r2(ms + (b - s)), punch: (c.punch || []).filter(t => t > b).map(t => r2(t - d)) };
        c.dur = r2(a - s); c.punch = (c.punch || []).filter(t => t < a);
        out.push(c); if (c2.dur >= 0.3) out.push(c2); continue;
      }
      if (s < a) { c.dur = r2(a - s); c.punch = (c.punch || []).filter(t => t < a); if (c.dur >= 0.3) out.push(c); continue; }
      if (e > b) { c.mediaStart = r2(ms + (b - s)); c.start = r2(a); c.dur = r2(e - b); c.punch = (c.punch || []).filter(t => t > b).map(t => r2(t - d)); if (c.dur >= 0.5) out.push(c); continue; }
      continue; // nằm trọn trong khoảng cắt → bỏ
    }
    if (c.type === 'subs' || c.type === 'cutout') continue; // phụ đề / lớp người vắt qua chỗ cắt → bỏ (chữ đã mất tiếng)
    if (s < a) { c.dur = r2(a - s); if (c.dur >= (c.type === 'text' ? 1 : 0.3)) out.push(c); continue; }
    if (e > b) { c.start = r2(a); c.dur = r2(e - b); if (c.dur >= (c.type === 'text' ? 1 : 0.3)) out.push(c); continue; }
  }
  T.clips = out;
  T.duration = r2(T.duration - d);
  return d;
}

export function applyOps(T, ops, job) {
  const done = [];
  // cắt từ cuối lên đầu để giờ của các lệnh cắt sau không bị lệch
  const cuts = (ops || []).filter(o => o.op === 'cut' && isFinite(+o.from) && isFinite(+o.to)).sort((x, y) => +y.from - +x.from);
  for (const o of cuts) { const d = rippleCut(T, +o.from, +o.to); if (d) done.push({ ...o, id: 'v0', say: o.why || `Cắt bỏ ${r2(+o.from)}–${r2(+o.to)} s` }); }
  for (const o of ops || []) {
    if (o.op === 'cut') continue;
    if (o.op === 'subs' && o.props) { T.subs = { ...(T.subs || {}), ...o.props }; done.push({ ...o, id: 's0', say: o.why || 'Sửa kiểu phụ đề' }); continue; }
    if (o.op === 'texts' && o.props) { T.textStyle = { ...(T.textStyle || {}), ...o.props }; done.push({ ...o, id: 'hook', say: o.why || 'Sửa kiểu chữ' }); continue; }
    if (o.op === 'sfx') {
      T.sfx = { ...(T.sfx || {}), ...(o.props || o) }; delete T.sfx.op; delete T.sfx.why;
      done.push({ ...o, id: 'x0', say: o.why || 'Chỉnh âm thanh nhấn' }); continue;
    }
    if (o.op === 'update') {
      const c = T.clips.find(x => x.id === o.id);
      if (!c) continue;
      if (o.props) c.props = { ...(c.props || {}), ...o.props };
      if (c.type === 'broll' && (o.file || isFinite(+o.from))) { const m = job?.media?.find(x => x.file === (o.file || String(c.src).replace('media/', ''))); if (m) { c.src = 'media/' + m.file; c.name = m.name; if (isFinite(+o.from)) c.mediaStart = r2(+o.from); } }
      const s0 = c.start, d0 = c.dur;
      for (const k of ['start', 'dur']) if (isFinite(+o[k]) && o[k] !== null && o[k] !== '') c[k] = r2(Math.max(0, +o[k]));
      c.dur = r2(Math.max(0.3, Math.min(c.dur, T.duration - c.start)));
      // icon / emoji gắn với chữ đi theo chữ khi khách dời / kéo dài chữ
      if (c.start !== s0 || c.dur !== d0) for (const a of T.clips.filter(x => x.attach === c.id)) { const off = a.start - s0; a.start = r2(c.start + off); a.dur = r2(Math.max(0.3, c.dur - off)); }
      if (o.tpl && (c.type === 'broll' ? BROLL_IN : c.type === 'label' ? ['label'] : c.type === 'fx' ? ['leak', 'flash', 'burn'] : ['price-red', 'spec-gold', 'key-pop', 'list', 'stat', 'quote', 'hook-band', 'cta', 'cta-follow']).includes(o.tpl)) c.tpl = o.tpl;
      c.locked = true;
      done.push({ ...o, say: o.why || `Sửa ${c.id}` });
    } else if (o.op === 'grade' && o.grade) { // chỉnh màu cả video: {sat, bri, con} (1 = gốc) hoặc {off:true}
      const g = { ...(T.grade || DEFAULT_GRADE) }, cl = (v, a, b) => Math.max(a, Math.min(b, +v));
      if (o.grade.off) g.off = true; else delete g.off;
      for (const k of ['sat', 'bri', 'con']) if (isFinite(+o.grade[k])) g[k] = r2(cl(o.grade[k], 0.6, 1.6));
      T.grade = g;
      done.push({ ...o, id: 'v0', say: o.why || 'Chỉnh màu video' });
    } else if (o.op === 'remove') {
      const n = T.clips.length;
      T.clips = T.clips.filter(x => x.id !== o.id && x.attach !== o.id);
      if (T.clips.length < n) done.push({ ...o, say: o.why || `Xoá ${o.id}` });
    } else if (o.op === 'add' && o.clip) {
      const c = { track: 2, type: 'text', tpl: 'key-pop', props: {}, ...o.clip, id: o.clip.id || 'u' + Date.now().toString(36) + done.length };
      if (c.type === 'label') Object.assign(c, { track: 7, tpl: 'label' });
      if (c.type === 'fx') c.track = 8;
      if (c.type === 'broll') { // chèn / thay cảnh phụ: file khách đã tải, từ giây `from` của cảnh
        const m = job?.media?.find(x => x.file === (c.file || String(c.src || '').replace('media/', '')));
        if (!m) continue;
        Object.assign(c, { track: 1, src: 'media/' + m.file, mediaStart: r2(Math.max(0, Math.min(+c.from || +c.mediaStart || 0, m.dur - 0.6))), name: m.name, tpl: BROLL_IN.includes(c.tpl) ? c.tpl : 'fade' });
        c.dur = r2(Math.min(+c.dur || 2.4, m.dur - c.mediaStart));
        T.clips = T.clips.filter(x => !(x.type === 'broll' && x.start < c.start + c.dur && x.start + x.dur > c.start)); // thay cảnh đang ở đó
        delete c.file; delete c.from;
      }
      if (!isFinite(+c.start) || !isFinite(+c.dur)) continue;
      T.clips.push(c);
      done.push({ op: 'add', id: c.id, say: o.why || `Thêm ${c.props?.text || c.tpl}` });
    }
  }
  return done;
}

// hiểu vài lệnh đơn giản khi không có AI
const COLORS = { 'xanh lá': 'green', xanh: 'blue', 'đỏ': 'red', 'vàng': 'gold' };
export function localCommand(text, target, T) {
  const t = text.toLowerCase();
  // giờ “1:20” / “80 s” / “giây 12” trong lời khách
  const tm = [...t.matchAll(/(\d+):(\d{1,2})|(\d+(?:[.,]\d+)?)\s*(?:s|giây)\b|giây\s*(\d+(?:[.,]\d+)?)/g)].map(m => m[1] ? +m[1] * 60 + +m[2] : +(m[3] || m[4]).replace(',', '.'));
  if (/cắt|bỏ đoạn|xoá đoạn|xóa đoạn/.test(t) && tm.length >= 2) return [{ op: 'cut', from: Math.min(tm[0], tm[1]), to: Math.max(tm[0], tm[1]), why: `cắt bỏ ${tm[0]}–${tm[1]} s theo lời khách` }];
  if (/phụ đề|sub/.test(t)) {
    const sb = { ...(T.subs || {}) };
    if (/bỏ|tắt|ẩn|xoá|xóa/.test(t)) sb.hide = true; else delete sb.hide;
    if (/to|lớn/.test(t)) sb.scale = r2((+sb.scale || 1) * 1.15); if (/nhỏ/.test(t)) sb.scale = r2((+sb.scale || 1) * 0.87);
    if (/giữa/.test(t)) sb.pos = 'mid'; else if (/trên/.test(t)) sb.pos = 'top'; else if (/dưới|thấp/.test(t)) sb.pos = 'low';
    if (/từng chữ|từng tiếng/.test(t)) sb.mode = 'word';
    return [{ op: 'subs', props: sb, why: 'sửa phụ đề theo lời khách' }];
  }
  if (/(âm thanh|tiếng vút|tiếng ting|sfx|hiệu ứng âm)/.test(t)) {
    const v = +(T.sfx?.vol || 1);
    return [{ op: 'sfx', props: /tắt|bỏ/.test(t) ? { off: true } : { off: false, vol: r2(/nhỏ|bớt/.test(t) ? v * 0.7 : v * 1.3) }, why: 'chỉnh âm thanh nhấn' }];
  }
  const SW = [[/sang trọng|tinh tế|làm đẹp|mềm/, 'beauty'], [/cinematic|điện ảnh|du lịch|cảm xúc|chậm/, 'cinematic'], [/doanh nghiệp|chuyên nghiệp|công ty|tin cậy/, 'corporate'],
    [/bán hàng|chốt đơn|quảng cáo|sôi động|nhanh/, 'sales'], [/giáo dục|dễ hiểu|bài giảng/, 'edu'], [/phỏng vấn|podcast|tự nhiên/, 'interview'], [/vlog|vui|cá tính/, 'vlog'], [/bất động sản|nhà đất/, 'bds'], [/ẩm thực|món ăn/, 'food'], [/thể thao|mạnh/, 'sport']];
  if (/phong cách|kiểu dựng|style/.test(t)) { const f = SW.find(([re]) => re.test(t)); if (f) return [{ op: 'style', style: f[1], why: 'đổi phong cách dựng' }]; }
  if (/(làm lại|dựng lại|ghép lại)/.test(t)) return [{ op: 'replan', note: text, why: 'dựng lại theo lời dặn' }];
  if (/chữ.{0,10}(to|lớn)|tăng cỡ chữ/.test(t) && !target) return [{ op: 'texts', props: { ...(T.textStyle || {}), scale: r2((+T.textStyle?.scale || 1) * 1.12) }, why: 'chữ điểm nhấn to hơn' }];
  // chỉnh màu cả video
  if (/(màu|sáng|tối|tương phản|bão hoà|bão hòa|rực|nhạt|đậm)/.test(t) && !/chữ|giá|text|hook|nút/.test(t)) {
    const g = { ...(T.grade || DEFAULT_GRADE) }, d = /nhiều|hẳn|rất/.test(t) ? 0.1 : 0.05;
    if (/tắt|bỏ|gốc|nguyên bản/.test(t)) return [{ op: 'grade', grade: { off: true }, why: 'tắt chỉnh màu, giữ màu gốc' }];
    if (/bớt sáng|tối hơn|giảm sáng/.test(t)) g.bri -= d; else if (/sáng hơn|tăng sáng/.test(t)) g.bri += d;
    if (/nhạt|bớt màu|giảm màu|bớt đậm/.test(t)) g.sat -= d * 1.5; else if (/rực|đậm|tươi|tăng màu/.test(t)) g.sat += d * 1.5;
    if (/tương phản/.test(t)) g.con += /giảm|bớt/.test(t) ? -d : d;
    return [{ op: 'grade', grade: g, why: `chỉnh màu: bão hoà ${Math.round(g.sat * 100 - 100)} %, sáng ${Math.round(g.bri * 100 - 100)} %, tương phản ${Math.round(g.con * 100 - 100)} %` }];
  }
  const tgt = T.clips.find(c => c.id === target) || (/giá/.test(t) && T.clips.find(c => c.tpl === 'price-red')) || T.clips.find(c => c.tpl === 'hook-band');
  if (!tgt) return [];
  if (/xoá|xóa|bỏ/.test(t) && !/sau/.test(t)) return [{ op: 'remove', id: tgt.id, why: 'khách nhờ xoá' }];
  const extra = {};
  if (/sau (nhân vật|người|đầu)|ẩn sau|núp sau/.test(t)) extra.behind = true;
  if (/(chữ|hook).{0,12}(to|lớn|khủng)|to hơn|ấn tượng/.test(t)) extra.big = true;
  if (/(icon|emoji|biểu tượng).{0,20}(to|lớn|nửa)/.test(t)) { extra.emoji = tgt.props?.emoji || (/giá|tiền/.test(t) ? 'money-bag' : 'house-with-garden'); extra.emojiSize = 'big'; }
  const col = Object.keys(COLORS).find(k => t.includes(k));
  const m = text.match(/(?:thành|là)\s+["“]?([^"”]+)["”]?\s*$/i);
  const props = {};
  if (col) props.color = tgt.tpl === 'price-red' ? COLORS[col] : { green: '#6dff8a', blue: '#5cc8ff', red: '#ff5a4e', gold: '#ffd84a' }[COLORS[col]];
  if (m) props.text = m[1].trim().toUpperCase();
  Object.assign(props, extra);
  if (extra.behind || extra.big) Object.assign(props, { color: props.color });
  if (!props.color) delete props.color;
  const NAME = { color: 'màu', text: 'chữ', behind: 'đặt sau người nói', big: 'chữ to', emoji: 'icon', emojiSize: 'icon to nửa khung' };
  const longer = extra.big && tgt.dur < 3 ? { dur: 3 } : {};
  return Object.keys(props).length ? [{ op: 'update', id: tgt.id, props, ...longer, why: `${[...new Set(Object.keys(props).map(k => NAME[k]).filter(Boolean))].join(' + ')} theo lời khách` }] : [];
}

// ---------- 9. render MP4 (giới hạn số video xuất cùng lúc) ----------
export async function render(job, onPct, onQueue) {
  const out = path.join(job.dir, 'out.mp4');
  fs.rmSync(out, { force: true });
  const lowMem = process.env.XUONG_LOWMEM === '1' ? [] : ['--no-low-memory-mode'];
  // dung lượng (5/11): mặc định HyperFrames xuất CRF 16 (“looks”) → 396 MB cho 2:46 (≈ 19 Mbit/s), nặng cho khách tải về điện thoại.
  // CRF 20 + trần 10 Mbit/s: mắt thường khó thấy khác trên điện thoại, file còn khoảng 1/3–1/2. Đổi: XUONG_CRF / XUONG_MAXRATE.
  const q = ['--crf', process.env.XUONG_CRF || '20', '--max-bitrate', process.env.XUONG_MAXRATE || '10M'];
  await slot('render', () => run('npx', ['hyperframes', 'render', '--sdr', ...lowMem, ...q, '--experimental-fast-capture', '-o', 'out.mp4'], {
    cwd: job.dir, timeout: 30 * 60000,
    onLine: l => { const m = l.match(/(\d{1,3})%/); if (m) onPct(+m[1]); },
  }), onQueue);
  return out;
}

export { SIZES };
