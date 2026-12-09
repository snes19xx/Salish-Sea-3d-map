// Seconds to the first frame and to the last file on a throttled network (Chrome only, via CDP),
// and the bytes per file by the first frame.
// Usage: BROWSER=chrome APP=web BASE=http://127.0.0.1:4173 AREA=coast node loadtime.mjs [mbps ...] [-- query]
//   node loadtime.mjs 10 50 0      0 = unthrottled; the default runs 10 and 50 Mbit/s
import { BROWSER, launchBrowser, pilotUrl } from './common.mjs';

const args = process.argv.slice(2), cut = args.indexOf('--');
const speeds = (cut < 0 ? args : args.slice(0, cut)).map(Number);
const query = cut < 0 ? '' : args.slice(cut + 1).join('&');
if (BROWSER !== 'chrome') throw new Error('loadtime.mjs needs BROWSER=chrome');
const mb = n => (n / 1e6).toFixed(2);

for (const mbps of speeds.length ? speeds : [10, 50]) {
  const { browser, page } = await launchBrowser();
  const cdp = await page.createCDPSession();
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  if (mbps > 0) {
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: 40, downloadThroughput: mbps * 1e6 / 8, uploadThroughput: 5e6 / 8
    });
  }
  // Ready = two frames drawn after the loader closes: the first draw compiles the shaders.
  await page.evaluateOnNewDocument(() => {
    new MutationObserver((_, obs) => {
      if (!document.querySelector('#loader.done')) return;
      obs.disconnect();
      requestAnimationFrame(() => requestAnimationFrame(() => { window.__ready = performance.now(); }));
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['class'] });
  });
  await page.goto(pilotUrl(query), { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ready, { timeout: 600000, polling: 200 });
  // Loaded = no new file for 3 s.
  let count = -1;
  for (;;) {
    await new Promise(r => setTimeout(r, 3000));
    const n = await page.evaluate(() => performance.getEntriesByType('resource').filter(e => e.responseEnd > 0).length);
    if (n === count) break;
    count = n;
  }
  const { ready, files } = await page.evaluate(() => ({
    ready: window.__ready,
    files: performance.getEntriesByType('resource').map(e => ({
      name: decodeURIComponent(e.name.split('?')[0].split('/').pop()), n: e.transferSize, end: e.responseEnd
    }))
  }));
  files.sort((a, b) => b.n - a.n);
  const before = files.filter(f => f.end <= ready), total = before.reduce((s, f) => s + f.n, 0);
  const last = Math.max(...files.map(f => f.end));
  console.log(`\n${mbps > 0 ? mbps + ' Mbit/s, 40 ms' : 'unthrottled'}: first frame ${(ready / 1000).toFixed(1)} s, ` +
    `${mb(total)} MB in ${before.length} files before it; last file ${(last / 1000).toFixed(1)} s, ` +
    `${mb(files.reduce((s, f) => s + f.n, 0))} MB in ${files.length} files`);
  for (const f of before.slice(0, 12)) console.log(`  ${mb(f.n).padStart(6)} MB  ${f.name}`);
  await browser.close();
}
