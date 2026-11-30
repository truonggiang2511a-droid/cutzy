// KHO MẪU HYPERFRAMES (registry chính thức, `npx hyperframes add …`, v0.9.10) → dùng trong video dọc tiếng Việt.
// Mẫu gốc là bản trình diễn 1920×1080, chữ tiếng Anh cứng, font Google (nhiều font thiếu dấu Việt), GSAP từ CDN.
// Ở đây "chuyển" mẫu cho từng video: thay lời (WORDS/TRANSCRIPT) bằng lời thật theo GIỜ TIMELINE, từ khoá = cụm AI tô màu,
// khổ W×H, font Việt trong kit (Anton / Montserrat 900 / Be Vietnam Pro 900), GSAP trong kit, rồi nhúng như composition con.
// Giấy phép: HyperFrames + registry Apache 2.0 (kit/GHI-CONG-HYPERFRAMES.txt).
import fs from 'node:fs';
import path from 'node:path';

const REG = path.join(import.meta.dirname, '..', 'registry');

// 11 kiểu phụ đề lấy từ kho (đã bỏ: blend-difference, editorial-emphasis, parallax-layers, camera-follow — cấu trúc riêng,
// texture — cần ảnh vân). `font` = font Việt thay cho font gốc; `y` = tâm chữ theo chiều cao khung dọc (né mặt người nói).
export const CAPTIONS = {
  'kinetic-slam':   { file: 'caption-kinetic-slam',   name: 'Dập chữ to (Kinetic Slam)',  font: 'Anton', y: 0.66 },
  'pill-karaoke':   { file: 'caption-pill-karaoke',   name: 'Viên thuốc karaoke',          font: 'Mont',  y: 0.70 },
  'highlight':      { file: 'caption-highlight',      name: 'Tô nền chữ đang nói',         font: 'Mont',  y: 0.70 },
  'emoji-pop':      { file: 'caption-emoji-pop',      name: 'Bật chữ + emoji',             font: 'BVP',   y: 0.68 , off: true},
  'neon-glow':      { file: 'caption-neon-glow',      name: 'Neon phát sáng',              font: 'BVP',   y: 0.68 , off: true},
  'neon-accent':    { file: 'caption-neon-accent',    name: 'Neon nhấn từ khoá',           font: 'Mont',  y: 0.70 },
  'clip-wipe':      { file: 'caption-clip-wipe',      name: 'Quét lộ chữ',                 font: 'Mont',  y: 0.68 , off: true},
  'gradient-fill':  { file: 'caption-gradient-fill',  name: 'Chữ đổ màu chuyển sắc',       font: 'Mont',  y: 0.70 , off: true},
  'weight-shift':   { file: 'caption-weight-shift',   name: 'Đổi độ đậm theo giọng',       font: 'Mont',  y: 0.70 },
  'particle-burst': { file: 'caption-particle-burst', name: 'Nổ hạt từ khoá',              font: 'BVP',   y: 0.68 },
  'glitch-rgb':     { file: 'caption-glitch-rgb',     name: 'Nhiễu RGB',                   font: 'BVP',   y: 0.70 },
  'matrix-decode':  { file: 'caption-matrix-decode',  name: 'Giải mã chữ',                 font: 'BVP',   y: 0.70 , off: true},
};

// emoji theo từ (chỉ dùng cho kiểu emoji-pop) — từ không dấu, viết thường
const VI_EMOJI = { nha: '🏠', can: '🏠', dat: '🗺️', tien: '💰', gia: '💰', ty: '💰', trieu: '💵', xe: '🚗', duong: '🛣️', dep: '✨', moi: '🆕',
  rong: '📐', met: '📏', phong: '🛏️', bep: '🍳', an: '🍜', ngon: '😋', mon: '🍲', giam: '🔥', sale: '🔥', khuyen: '🎁', tang: '🎁', qua: '🎁',
  hot: '🔥', nhanh: '⚡', mua: '🛒', ban: '🏷️', dien: '📱', thoai: '📱', hoc: '📚', meo: '💡', bi: '💡', quyet: '💡', yeu: '❤️', thich: '❤️',
  vui: '😄', cuoi: '😄', so: '📄', hong: '📄', vi: '📍', tri: '📍', cho: '🛒', truong: '🏫', benh: '🏥', vien: '🏥', cong: '🌳', vien2: '🌳',
  xanh: '🌿', cay: '🌳', nuoc: '💧', dep2: '💎', sang: '💎', cao: '💎', cap: '💎', ngay: '📅', gio: '⏰', phut: '⏱️', tot: '👍', ok: '👌' };
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/[^a-z0-9]/g, '');

const FONTFACE = `@font-face{font-family:Anton;src:url(kit/fonts/anton400.woff2)}
@font-face{font-family:BVP;src:url(kit/fonts/bevietnampro900.woff2);font-weight:100 900}
@font-face{font-family:Mont;src:url(kit/fonts/montserrat900.woff2);font-weight:100 900}`;

// words: [{w, s, e, hl}] theo giờ timeline (giây). Trả {html} = file composition con đã chuyển.
export function captionComposition(key, { W, H, words, groups, duration, color }) {
  const C = CAPTIONS[key];
  if (!C) throw new Error('Không có kiểu phụ đề ' + key);
  let s = fs.readFileSync(path.join(REG, 'captions', C.file + '.html'), 'utf8');
  const list = words.map(w => ({ text: String(w.w), start: Math.round(w.s * 1000) / 1000, end: Math.round(Math.max(w.e, w.s + 0.08) * 1000) / 1000 }));
  const arr = JSON.stringify(list);
  // 1) lời: WORDS hoặc TRANSCRIPT
  s = s.replace(/var (WORDS|TRANSCRIPT) = \[[\s\S]*?\n\s*\];/, (_, n) => `var ${n} = ${arr};`);
  // nhóm chữ hiện cùng lúc (mẫu có RAW_GROUPS cứng theo lời mẫu) → nhóm theo dòng phụ đề của mình
  if (groups?.length) s = s.replace(/var RAW_GROUPS = \[[\s\S]*?\n\s*\];/, `var RAW_GROUPS = ${JSON.stringify(groups)};`);
  // 2) từ khoá (chữ AI tô màu): mẫu dùng số thứ tự hoặc chữ thường
  const idx = words.map((w, i) => (w.hl ? i : -1)).filter(i => i >= 0);
  s = s.replace(/var KEYWORDS = new Set\(\[[\s\S]*?\]\);/, m => /\["/.test(m) || /\[\s*"/.test(m)
    ? `var KEYWORDS = new Set(${JSON.stringify([...new Set(words.filter(w => w.hl).map(w => String(w.w).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')))])});`
    : `var KEYWORDS = new Set(${JSON.stringify(idx)});`);
  if (key === 'emoji-pop') {
    const map = {};
    for (const w of words) { const k = String(w.w).toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''), e = VI_EMOJI[fold(w.w)]; if (e && w.hl) map[k] = e; }
    s = s.replace(/var WORD_EMOJI = \{[\s\S]*?\};/, `var WORD_EMOJI = ${JSON.stringify(map)};`);
  }
  // 3) khổ dọc: 1920×1080 → W×H, bề rộng chữ tối đa theo W
  const maxW = Math.round(W * 0.86);
  s = s.replace(/width=1920, height=1080/g, `width=${W}, height=${H}`)
    .replace(/\b1920px\b/g, `${W}px`).replace(/\b1080px\b/g, `${H}px`)
    .replace(/data-width="1920"/g, `data-width="${W}"`).replace(/data-height="1080"/g, `data-height="${H}"`)
    .replace(/\b(1600|1680|1720|1760|1800)(px)?\b/g, (m, n, px) => `${maxW}${px || ''}`);
  // tâm chữ: mẫu đặt giữa khung (top:50%) → hạ xuống vùng dưới (né mặt)
  s = s.replace(/top:\s*50%/g, `top: ${Math.round(C.y * 100)}%`);
  // thời lượng composition con = cả video
  s = s.replace(/(data-composition-id="[^"]+"[\s\S]*?data-duration=")[\d.]+"/, `$1${Math.round(duration * 1000) / 1000}"`);
  // 4) font Việt + GSAP trong kit (không phụ thuộc mạng lúc dựng)
  s = s.replace(/<link[^>]*fonts\.(googleapis|gstatic)\.com[^>]*>/g, '').replace(/@import url\("https:\/\/fonts\.googleapis[^"]*"\);?/g, '')
    .replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/gsap@[\d.]+\/dist\/gsap\.min\.js/g, 'kit/gsap.min.js')
    .replace(/^(\s*font-family\s*:\s*)[^;]*(Anton|Poppins|Gabarito|Montserrat|Outfit|Space Grotesk|Inter)[^;]*;/gm, `$1${C.font}, BVP, sans-serif;`)
    .replace(/(["'])(Anton|Poppins|Gabarito|Montserrat|Outfit|Space Grotesk|Inter)\1/g, `$1${C.font}$1`)
    .replace(/<style>/, `<style>\n${FONTFACE}\n`);
  // bề rộng tối đa trong hàm co chữ của mẫu (…, 1620) → theo khổ dọc
  s = s.replace(/(fitFontSize\([^)]*,\s*)(1[3-9]\d\d)\)/g, `$1${maxW})`);
  // 5) màu nhấn theo phong cách video (vàng #FFD700 / xanh neon mặc định của mẫu)
  if (color) s = s.replace(/#FFD700/gi, color);
  return s;
}

// danh sách cho AI / giao diện
// off: true = dựng thử 1/12 trên khổ dọc chưa đẹp (chữ không hiện / chồng emoji / quá mờ) → chưa dùng
export const CAPTION_KEYS = Object.keys(CAPTIONS).filter(k => !CAPTIONS[k].off);
