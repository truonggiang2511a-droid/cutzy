const { chromium } = require('/opt/npm-tools/node_modules/playwright');
(async () => {
  const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  const p = await (await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })).newPage();
  await p.goto('http://127.0.0.1:8787/'); await p.evaluate(() => localStorage.setItem('cz.uid', 'testuid_runningxxxxxx'));
  await p.goto('http://127.0.0.1:8787/#' + process.env.RUN); await p.reload(); await p.waitForTimeout(2500);
  await p.screenshot({ path: 's3-running-390.png' });
  await b.close();
})();
