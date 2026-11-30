// Cutzy — trang khách: chọn video / dán link Drive → tải lên R2 từng khúc → hàng chờ → theo dõi → xem + tải về.
const $ = (s) => document.querySelector(s);
const INDUSTRIES = [
  ['bat-dong-san', 'Bất động sản'], ['ban-hang', 'Bán hàng & quảng cáo'], ['thuong-mai-dien-tu', 'Thương mại điện tử'], ['am-thuc', 'Ẩm thực & nhà hàng'],
  ['lam-dep', 'Thời trang & làm đẹp'], ['giao-duc', 'Giáo dục & đào tạo'], ['suc-khoe', 'Y tế & sức khoẻ'], ['doanh-nghiep', 'Doanh nghiệp & thương hiệu'],
  ['cong-nghe', 'Công nghệ & sản phẩm số'], ['tai-chinh', 'Tài chính & đầu tư'], ['du-lich', 'Du lịch & khách sạn'], ['the-thao', 'Thể thao & thể hình'],
  ['phong-van', 'Phỏng vấn & podcast'], ['su-kien', 'Sự kiện & đám cưới'], ['giai-tri', 'Giải trí & sáng tạo nội dung'], ['ca-nhan', 'Cá nhân & thương hiệu cá nhân'],
  ['tuyen-dung', 'Tuyển dụng & nhân sự'], ['san-xuat', 'Sản xuất & công nghiệp'], ['nghe-thuat', 'Nghệ thuật & âm nhạc'], ['tai-lieu', 'Phim tài liệu'],
];

// mã thiết bị (bản thử chưa có đăng nhập)
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
let uid = store.get('cz.uid');
if (!uid) { uid = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[b & 63]).join(''); store.set('cz.uid', uid); }

async function api(path, opt = {}) {
  const r = await fetch(path, { ...opt, headers: { 'x-uid': uid, ...(opt.body && typeof opt.body === 'string' ? { 'content-type': 'application/json' } : {}), ...(opt.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Lỗi ${r.status}`);
  return j;
}
const fmtMb = (b) => (b / 1048576 >= 100 ? Math.round(b / 1048576) : (b / 1048576).toFixed(1)) + ' MB';
const fmtSec = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

let LIM = { maxMb: 500, maxSec: 180 };
let picked = null, pickedDur = 0, tab = 'file', format = store.get('cz.format') || '9:16';
let watching = null, timer = null;

// ---------- trang chủ ----------
const sel = $('#industry');
for (const [id, name] of INDUSTRIES) sel.add(new Option(name, id));
sel.value = store.get('cz.industry') || '';
sel.onchange = () => store.set('cz.industry', sel.value);
for (const b of document.querySelectorAll('#formats button')) {
  b.classList.toggle('on', b.dataset.f === format);
  b.onclick = () => { format = b.dataset.f; store.set('cz.format', format); for (const x of document.querySelectorAll('#formats button')) x.classList.toggle('on', x === b); };
}
for (const t of document.querySelectorAll('.tab')) t.onclick = () => {
  tab = t.dataset.tab;
  for (const x of document.querySelectorAll('.tab')) x.classList.toggle('on', x === t);
  $('#tabFile').hidden = tab !== 'file'; $('#tabDrive').hidden = tab !== 'drive';
  ready();
};
$('#drive').oninput = ready;

const drop = $('#drop'), input = $('#file');
input.onchange = () => input.files[0] && pick(input.files[0]);
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) pick(f); });
$('#clear').onclick = (e) => { e.preventDefault(); e.stopPropagation(); clearPick(); };

function clearPick() {
  picked = null; pickedDur = 0; input.value = '';
  const v = $('#peek'); if (v.src) URL.revokeObjectURL(v.src); v.removeAttribute('src');
  drop.querySelector('.drop-empty').hidden = false; drop.querySelector('.drop-file').hidden = true;
  ready();
}
function pick(f) {
  showErr('');
  if (!/\.(mp4|mov|webm|m4v)$/i.test(f.name) && !/^video\//.test(f.type)) return showErr('Chỉ nhận video .mp4, .mov, .webm');
  if (f.size > LIM.maxMb * 1048576) return showErr(`Video ${fmtMb(f.size)} — tối đa ${LIM.maxMb} MB. Quay ở 1080p cho nhẹ nhé.`);
  picked = f; pickedDur = 0;
  drop.querySelector('.drop-empty').hidden = true; drop.querySelector('.drop-file').hidden = false;
  $('#fname').textContent = f.name; $('#finfo').textContent = fmtMb(f.size);
  const v = $('#peek');
  v.src = URL.createObjectURL(f);
  v.onloadedmetadata = () => {
    pickedDur = v.duration || 0;
    try { v.currentTime = Math.min(1, pickedDur / 2); } catch {}
    $('#finfo').textContent = `${fmtSec(pickedDur)} · ${fmtMb(f.size)}`;
    if (pickedDur > LIM.maxSec + 2) { showErr(`Video dài ${fmtSec(pickedDur)} — bản này dựng video tối đa ${fmtSec(LIM.maxSec)}. Cắt bớt rồi gửi lại.`); picked = null; }
    ready();
  };
  v.onerror = () => ready(); // máy không xem trước được (vd HEVC) vẫn cho gửi — máy dựng tự kiểm
  ready();
}
function ready() { $('#go').disabled = tab === 'file' ? !picked : !/drive\.google|^[\w-]{25,}$/.test($('#drive').value.trim()); }
function showErr(s) { const e = $('#err'); e.textContent = s; e.hidden = !s; }

$('#go').onclick = async () => {
  showErr('');
  const go = $('#go'); go.disabled = true; go.textContent = 'Đang gửi…';
  try {
    const base = { industry: sel.value, format };
    if (tab === 'drive') {
      const r = await api('/api/jobs', { method: 'POST', body: JSON.stringify({ ...base, drive: $('#drive').value.trim() }) });
      $('#drive').value = '';
      open(r.id, 'Video từ Google Drive');
    } else {
      const f = picked;
      const r = await api('/api/jobs', { method: 'POST', body: JSON.stringify({ ...base, name: f.name, size: f.size, type: f.type, duration: pickedDur }) });
      open(r.id, f.name, true);
      await upload(r, f);
      clearPick();
      poll();
    }
  } catch (e) { showErr(e.message); show('home'); }
  finally { go.textContent = 'Dựng ngay'; ready(); }
};

// tải từng khúc (3 khúc song song, mỗi khúc thử lại 3 lần)
async function upload(job, f) {
  const n = Math.ceil(f.size / job.part), done = new Array(n).fill(0), parts = [];
  let next = 0;
  const tick = () => { const p = done.reduce((a, b) => a + b, 0) / f.size; setStep('up', `${Math.round(p * 100)}%`); bar(p * 100); say(`Đang tải lên ${fmtMb(done.reduce((a, b) => a + b, 0))} / ${fmtMb(f.size)}`); };
  const one = async () => {
    while (next < n) {
      const i = next++;
      const blob = f.slice(i * job.part, Math.min(f.size, (i + 1) * job.part));
      for (let t = 0; ; t++) {
        try {
          const r = await new Promise((ok, no) => {
            const x = new XMLHttpRequest();
            x.open('PUT', `/api/jobs/${job.id}/part/${i + 1}`);
            x.setRequestHeader('x-uid', uid);
            x.upload.onprogress = (e) => { done[i] = e.loaded; tick(); };
            x.onload = () => { try { const j = JSON.parse(x.responseText); x.status < 300 ? ok(j) : no(new Error(j.error || x.status)); } catch { no(new Error('Lỗi mạng')); } };
            x.onerror = () => no(new Error('Mất mạng khi tải lên'));
            x.send(blob);
          });
          done[i] = blob.size; tick();
          parts.push({ n: i + 1, etag: r.etag });
          break;
        } catch (e) { if (t >= 2) throw e; await new Promise((r) => setTimeout(r, 1500 * (t + 1))); }
      }
    }
  };
  await Promise.all([one(), one(), one()]);
  await api(`/api/jobs/${job.id}/done`, { method: 'POST', body: JSON.stringify({ parts }) });
}

// ---------- theo dõi ----------
function show(id) { for (const s of ['home', 'work']) $('#' + s).hidden = s !== id; window.scrollTo(0, 0); }
function bar(p) { $('#barIn').style.width = Math.max(2, Math.min(100, p)) + '%'; }
function say(s) { $('#wsay').textContent = s; }
function setStep(s, note = '') {
  const order = ['up', 'queue', 'edit', 'done'], k = order.indexOf(s);
  for (const li of document.querySelectorAll('#steps li')) {
    const i = order.indexOf(li.dataset.s);
    li.className = i < k ? 'ok' : i === k ? (s === 'done' ? 'ok' : 'now') : '';
    li.querySelector('em').textContent = i === k ? note : '';
  }
}
function open(id, name, uploading) {
  watching = id; location.hash = id;
  $('#wname').textContent = name || 'Video';
  $('#result').hidden = true; $('#fail').hidden = true; $('#wleave').hidden = !!uploading;
  setStep('up'); bar(0); say(uploading ? 'Đang tải lên…' : 'Đang mở…');
  show('work');
  if (!uploading) poll();
}
async function poll() {
  clearTimeout(timer);
  if (!watching) return;
  const id = watching;
  try {
    const j = await api('/api/jobs/' + id);
    if (id !== watching) return;
    $('#wname').textContent = j.name || 'Video';
    $('#wleave').hidden = ['done', 'error'].includes(j.status);
    if (j.status === 'queued') {
      setStep('queue', j.position ? `thứ ${j.position}` : ''); bar(4);
      say(j.runners ? (j.position > 1 ? `Đang xếp hàng thứ ${j.position} — sắp tới lượt` : 'Sắp tới lượt bạn…') : 'Máy dựng đang tạm nghỉ — video sẽ dựng ngay khi máy bật lại');
    } else if (j.status === 'running') {
      setStep('edit', `${j.pct || 0}%`); bar(Math.max(5, j.pct || 0)); say(j.step || 'AI đang dựng…');
    } else if (j.status === 'done') {
      setStep('done'); bar(100); say('Xong! Xem thử rồi tải về.');
      const v = $('#out');
      if (!v.src.endsWith(j.video)) v.src = j.video;
      $('#pbox').classList.toggle('tall', j.format === '9:16' || j.format === '4:5');
      $('#dl').href = j.video + '?dl=1';
      const bits = [];
      if (j.duration) bits.push(`Dài ${fmtSec(j.duration)}`);
      if (j.cut) bits.push(`đã cắt ${Math.round(j.cut)} giây thừa / nói lỗi`);
      if (j.qc) bits.push(`điểm chất lượng ${j.qc}/100`);
      if (j.size) bits.push(fmtMb(j.size));
      $('#stats').textContent = bits.join(' · ');
      $('#result').hidden = false;
      loadMine();
      return;
    } else if (j.status === 'error') {
      setStep('edit'); say('');
      $('#ferr').textContent = j.error || 'Dựng lỗi'; $('#fail').hidden = false;
      loadMine();
      return;
    }
  } catch (e) { say(e.message); }
  timer = setTimeout(poll, document.hidden ? 6000 : 2000);
}
const home = () => { watching = null; clearTimeout(timer); history.replaceState(null, '', location.pathname); show('home'); loadMine(); };
$('#back').onclick = home; $('#again').onclick = home; $('#retry').onclick = home;
document.addEventListener('visibilitychange', () => { if (!document.hidden && watching) poll(); });

// ---------- danh sách ----------
const LABEL = { queued: 'Đang chờ', running: 'Đang dựng', done: 'Xong', error: 'Lỗi' };
async function loadMine() {
  try {
    const { jobs } = await api('/api/jobs');
    $('#mine').hidden = !jobs.length;
    const ul = $('#list'); ul.textContent = '';
    for (const j of jobs) {
      const li = document.createElement('li');
      const b = document.createElement('b'); b.textContent = j.name || 'Video';
      const t = document.createElement('span'); t.className = 'tag ' + j.status; t.textContent = j.status === 'running' ? `Đang dựng ${j.pct || 0}%` : LABEL[j.status] || j.status;
      li.append(b, t);
      li.onclick = () => open(j.id, j.name);
      ul.append(li);
    }
  } catch {}
}

// ---------- tình trạng máy dựng ----------
async function health() {
  try {
    const h = await (await fetch('/api/health')).json();
    LIM = { maxMb: h.maxMb || 500, maxSec: h.maxSec || 180 };
    $('#limMb').textContent = LIM.maxMb;
    const p = $('#srv');
    p.className = 'pill ' + (h.runners ? 'on' : 'off');
    p.querySelector('b').textContent = h.runners ? (h.queued ? `Đang bận · ${h.queued} chờ` : h.running ? `Đang dựng ${h.running} video` : 'Sẵn sàng dựng') : 'Máy dựng tạm nghỉ';
  } catch {}
}
health(); setInterval(health, 30000);
loadMine();
const fromHash = () => { if (/^#[\w-]{10,30}$/.test(location.hash) && location.hash.slice(1) !== watching) open(location.hash.slice(1)); };
window.addEventListener('hashchange', fromHash);
fromHash();
