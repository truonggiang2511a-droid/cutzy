// Dựng thử 12 kiểu phụ đề HyperFrames trên khổ dọc với lời tiếng Việt → ảnh chụp từng kiểu (node test/hf-captions.mjs [kiểu…])
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const ROOT = path.resolve(import.meta.dirname, '..');
process.env.XUONG_CACHE = '/tmp/cz-cache';
const { writeComposition } = await import(ROOT + '/render/engine/lib/pipeline.mjs');
const { CAPTION_KEYS } = await import(ROOT + '/render/engine/lib/hfkit.mjs');
const HF = ROOT + '/render/node_modules/.bin/hyperframes';
const txt = 'Căn nhà mặt tiền đường Nguyễn Hữu Trí giá chỉ 3,8 tỷ sổ hồng riêng';
const hl = new Set(['mặt', 'tiền', '3,8', 'tỷ', 'sổ', 'hồng']);
const ws = txt.split(' ').map((w, i) => ({ w, s: 0.3 + i * 0.32, ...(hl.has(w) ? { hl: 1 } : {}) }));
const keys = process.argv.slice(2).length ? process.argv.slice(2) : CAPTION_KEYS;
const out = '/tmp/cz-caps'; fs.mkdirSync(out, { recursive: true });
for (const key of keys) {
  const dir = path.join('/tmp/cz-cap-' + key); fs.mkdirSync(dir, { recursive: true });
  const T = { format: '9:16', style: 'bds', genre: 'bds', duration: 6, captionStyle: key, clips: [
    { id: 's0', type: 'subs', track: 4, start: 0.3, dur: 2.6, tpl: 'karaoke', props: { words: ws.slice(0, 8) } },
    { id: 's1', type: 'subs', track: 4, start: 2.9, dur: 2.8, tpl: 'karaoke', props: { words: ws.slice(8) } }] };
  fs.writeFileSync(path.join(dir, 'timeline.json'), JSON.stringify(T));
  // nền giả video: ảnh màu
  writeComposition({ dir });
  let html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8').replace('<body>', '<body style="background:linear-gradient(160deg,#3b5b7a,#c9a27a)">');
  fs.writeFileSync(path.join(dir, 'index.html'), html);
  try {
    execFileSync(HF, ['snapshot', dir, '--at', '1.6,4.2', '--no-end', '-o', path.join(out, key)], { stdio: 'pipe', timeout: 120000 });
    console.log('OK', key);
  } catch (e) { console.log('LỖI', key, String(e.stderr || e.message).slice(-300)); }
}
