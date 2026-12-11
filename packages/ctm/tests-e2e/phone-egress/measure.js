'use strict';
// Drives an iPhone-13 Chromium through the counting proxy and records per-type WS frame bytes + HTTP bytes by path.
// CLI: node measure.js <proxyPort> <outDir>
// Module: runScenarios({ port, outDir, label }) -> { frames, http, T, phase, clickOk }
//
// Timings are the five scenarios (real time, NOT page.clock):
//   settle 15 s · list 90 s · detail 120 s · hidden 60 s (a 20 s grace then a 40 s tail) · storm 40 s.
const { chromium, devices } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const T = { settle: 15, list: 90, detail: 120, hidden: 60, hiddenGrace: 20, storm: 40 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runScenarios({ port, outDir, label = 'egress-spinner' }) {
  const base = `http://localhost:${port}`;
  function ctl(p) { return new Promise((res) => http.get(base + '/__ctl/' + p, (r) => { let b = ''; r.on('data', (c) => b += c); r.on('end', () => res(b)); }).on('error', () => res(''))); }
  const frames = {}; const http_ = {}; let phase = 'settle';
  function bump(map, key, n) { const k = `${phase}|${key}`; const e = map[k] || (map[k] = { n: 0, bytes: 0 }); e.n += 1; e.bytes += n; }
  const browser = await chromium.launch({ headless: true });
  let clickOk = false;
  try {
    const ctx = await browser.newContext({ ...devices['iPhone 13'], serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.on('websocket', (ws) => {
      bump(frames, 'ws-open', 0);
      ws.on('framereceived', (f) => { let type = 'binary'; if (typeof f.payload === 'string') { try { const m = JSON.parse(f.payload); type = m.type || 'json'; if (type === 'data-changed') type += ':' + (m.resource || '') + ':' + (m.method || ''); } catch { type = 'text'; } } bump(frames, 'rx:' + type, f.payload.length); });
      ws.on('framesent', (f) => { let type = 'binary'; if (typeof f.payload === 'string') { try { type = JSON.parse(f.payload).type || 'json'; } catch { type = 'text'; } } bump(frames, 'tx:' + type, f.payload.length); });
    });
    page.on('response', async (r) => { try { const u = new URL(r.url()); const b = await r.body().catch(() => Buffer.alloc(0)); bump(http_, `${r.status()} ${u.pathname.replace(/\/[0-9a-f-]{20,}/g, '/:id')}`, b.length); } catch { /* expected: a response with no readable body (opaque/aborted) — the counters simply skip it */ } });
    page.on('console', (m) => { if (m.type() === 'error') console.log('console.error', m.text().slice(0, 160)); });
    await page.goto(base + '/m/', { waitUntil: 'load' });
    await sleep(T.settle * 1000); await ctl('mark/settle');
    phase = 'list'; await sleep(T.list * 1000); await ctl('mark/list');
    phase = 'detail';
    const entry = page.getByText(label).first();
    try { await entry.click({ timeout: 10000 }); clickOk = true; } catch (e) { console.log('click failed', e.message.slice(0, 120)); await page.screenshot({ path: path.join(outDir, 'list.png') }); }
    await sleep(T.detail * 1000); await ctl('mark/detail');
    await page.screenshot({ path: path.join(outDir, 'detail.png') });
    phase = 'hidden';
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
    await sleep(T.hiddenGrace * 1000); await ctl('mark/hidden-grace');
    await sleep((T.hidden - T.hiddenGrace) * 1000); await ctl('mark/hidden');
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); document.dispatchEvent(new Event('visibilitychange')); });
    await sleep(5000);
    phase = 'storm';
    for (let i = 0; i < 5; i++) { console.log('drop-ws ->', await ctl('drop-ws')); await sleep(6000); }
    await sleep((T.storm - 30) * 1000); await ctl('mark/storm');
    const out = { frames, http: http_, T, clickOk };
    fs.writeFileSync(path.join(outDir, `measure-${port}.json`), JSON.stringify(out, null, 1));
    return out;
  } finally {
    await browser.close();
  }
}

module.exports = { runScenarios, T };

if (require.main === module) {
  const PORT = Number(process.argv[2] || 4799);
  const OUT = process.argv[3] || process.cwd();
  runScenarios({ port: PORT, outDir: OUT })
    .then((out) => { console.log('done', JSON.stringify({ frames: out.frames, http: out.http }).slice(0, 2000)); })
    .catch((e) => { console.error('measure failed', e); process.exit(1); });
}
