// giả lập trình duyệt: tạo việc → tải từng khúc → hoàn tất → in trạng thái
import fs from 'node:fs';
const APP = process.env.APP || 'http://127.0.0.1:8787', uid = process.env.UID_ || 'testuid_abcdefghijkl', f = process.argv[2];
const h = { 'x-uid': uid, 'content-type': 'application/json' };
const size = fs.statSync(f).size;
const r = await (await fetch(APP + '/api/jobs', { method: 'POST', headers: h, body: JSON.stringify({ name: f.split('/').pop(), size, type: 'video/mp4', duration: 40, industry: process.env.IND || 'ban-hang', format: '9:16' }) })).json();
console.log('tạo', r);
if (!r.id) process.exit(1);
const b = fs.readFileSync(f), parts = [];
for (let i = 0; i < r.parts; i++) {
  const x = await (await fetch(`${APP}/api/jobs/${r.id}/part/${i + 1}`, { method: 'PUT', headers: { 'x-uid': uid }, body: b.subarray(i * r.part, (i + 1) * r.part) })).json();
  parts.push({ n: i + 1, etag: x.etag });
}
console.log('khúc', parts.length, await (await fetch(`${APP}/api/jobs/${r.id}/done`, { method: 'POST', headers: h, body: JSON.stringify({ parts }) })).json());
console.log(await (await fetch(`${APP}/api/jobs/${r.id}`, { headers: h })).json());
fs.writeFileSync('last-id.txt', r.id);
