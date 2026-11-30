const { chromium } = require('/opt/npm-tools/node_modules/playwright');
(async () => {
  const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  const W = +(process.env.W || 390), Hh = +(process.env.H || 844);
  const c = await b.newContext({ viewport: { width: W, height: Hh }, deviceScaleFactor: 2 });
  const p = await c.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message)); p.on('console', m => m.type() === 'error' && errs.push(m.text()));
  await p.goto('http://127.0.0.1:8787/'); await p.waitForTimeout(1200);
  await p.screenshot({ path: `s1-home-${W}.png`, fullPage: true });
  await p.evaluate(() => localStorage.setItem('cz.uid', 'testuid_abcdefghijkl')); await p.reload(); await p.waitForTimeout(1200);
  await p.setInputFiles('#file', 'nho.mp4'); await p.waitForTimeout(1500);
  await p.screenshot({ path: `s2-picked-${W}.png`, fullPage: true });
  await p.goto('http://127.0.0.1:8787/#' + process.env.RUN); await p.waitForTimeout(2500);
  await p.screenshot({ path: `s3-running-${W}.png`, fullPage: true });
  await p.goto('http://127.0.0.1:8787/#' + process.env.DONE); await p.reload(); await p.waitForTimeout(3000);
  await p.screenshot({ path: `s4-done-${W}.png`, fullPage: true });
  console.log('lỗi trang:', errs.length ? errs : 'không');
  await b.close();
})();
