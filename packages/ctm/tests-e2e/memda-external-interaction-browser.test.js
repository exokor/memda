'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer');
const { createRuntimeGoalApi } = require('../lib/runtime-goal-api');

const MODULE = fs.readFileSync(path.join(__dirname, '../public/js/memda-external-interaction.js'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '../public/css/memda-session.css'), 'utf8');

// These are real browser certification scenarios. The hermetic Node suite
// exercises the underlying rendering and interaction contracts elsewhere and
// must not acquire a GUI host capability implicitly.
const realBrowserTest = process.env.CTM_TEST_REAL_BROWSER === '1' ? test : test.skip;

function fixtureHtml() {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width">
  <link rel="stylesheet" href="/memda-session.css"><style>.surface{margin:8px;max-width:100%}</style></head><body>
  <main><div id="conversation" class="surface"></div><div id="workbar" class="surface"></div></main>
  <script src="/memda-external-interaction.js"></script><script>
  const sessionId='s1', token='secret';
  const client=MemdaExternalInteraction.createClient({sessionId,token});
  function apply(raw){
    const value=MemdaExternalInteraction.normalize(raw); if(!value)return;
    for(const [id,compact] of [['conversation',false],['workbar',true]]){
      const host=document.getElementById(id); host.replaceChildren(MemdaExternalInteraction.render(value,{compact,onAction:async(action,button,current,root)=>{
        root.setAttribute('aria-busy','true'); button.disabled=true;
        const result=await client.action(current,action); if(result.interaction)apply(result.interaction);
      }}));
    }
    window.currentInteraction=value;
  }
  client.subscribe(apply);
  fetch('/api/memda/coding/interactions/i1',{headers:{Authorization:'Bearer '+token,'X-CTM-Session-Id':sessionId}})
    .then(r=>r.json()).then(data=>apply(data.interaction));
  </script></body></html>`;
}

function runtimeState() {
  return { interaction: { contractVersion: 1, interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 1,
    kind: 'external_auth', source: 'docs', origin: 'https://docs.example.test', message: 'Sign in to continue.',
    status: 'waiting_user_auth', allowedActions: ['take_control', 'hand_back', 'retry', 'paste', 'upload', 'cancel'],
    browser: { mode: 'managed', controlOwner: 'none', contextId: 'ctx-private' },
    lifecycle: { actionState: 'waiting_user_auth', pendingReason: 'authentication_required' }, updatedAtMs: 10,
    providerTurnId: 'turn-private', completion: { retryOperationRef: 'op-private' } } };
}

async function startFixture(shared, port = 0) {
  const goal = { goalId: 'g1', ctmSessionId: 's1', status: 'active', phase: 'waiting_input', version: 4 };
  const store = {
    getGoal: async () => goal,
    getExternalInteraction: async () => shared.interaction,
    getExternalInteractionActionReplay: async () => null,
    recordExternalInteractionAction: async (_id, input) => {
      shared.interaction = { ...shared.interaction, version: shared.interaction.version + 1,
        browser: { ...shared.interaction.browser, ...input.browser },
        lifecycle: { actionState: input.state, pendingReason: input.pendingReason }, updatedAtMs: Date.now() };
      return shared.interaction;
    },
    resolveExternalInteraction: async () => {
      shared.interaction = { ...shared.interaction, version: shared.interaction.version + 1, status: 'resolved',
        lifecycle: { actionState: 'agent_operating', pendingReason: '' },
        browser: { ...shared.interaction.browser, controlOwner: 'agent' }, updatedAtMs: Date.now() };
      return shared.interaction;
    },
  };
  const api = createRuntimeGoalApi({ store, token: 'secret', resolveInteractionAction: async ({ action }) => {
    if (action === 'take_control') return { terminal: false, state: 'user_operating_sensitive',
      browser: { ...shared.interaction.browser, controlOwner: 'user' }, pendingReason: 'user_authentication_required' };
    return { terminal: true, action: 'hand_back', source: 'browser_predicate',
      text: 'Authentication completed.', metadata: {} };
  } });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (await api.handle(req, res, url)) return;
    if (url.pathname === '/memda-external-interaction.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); res.end(MODULE); return;
    }
    if (url.pathname === '/memda-session.css') {
      res.writeHead(200, { 'content-type': 'text/css' }); res.end(CSS); return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(fixtureHtml());
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { server, port: server.address().port, close: () => new Promise(resolve => {
    // Simulate backend termination even while a browser holds an incomplete HTTP request.
    server.close(resolve);
    server.closeAllConnections();
  }) };
}

async function startApprovalFixture(shared) {
  let goal = { goalId: 'g1', ctmSessionId: 's1', status: 'active', phase: 'waiting_approval', version: 4 };
  const store = {
    getGoal: async () => goal,
    getExternalInteraction: async () => shared.interaction,
    getExternalInteractionActionReplay: async (_id, input) => shared.interaction.lifecycle?.lastAction?.idempotencyKey === input.idempotencyKey
      ? shared.interaction : null,
    recordExternalInteractionAction: async (_id, input) => {
      shared.interaction = { ...shared.interaction, version: shared.interaction.version + 1,
        lifecycle: { actionState: input.state, lastAction: { action: input.action, idempotencyKey: input.idempotencyKey } } };
      return shared.interaction;
    },
    resolveExternalInteraction: async () => {
      shared.interaction = { ...shared.interaction, version: shared.interaction.version + 1,
        status: 'resolved', deliveryStatus: 'available', lifecycle: { actionState: 'agent_operating' } };
      return shared.interaction;
    },
    cancelExternalInteraction: async () => {
      goal = { ...goal, status: 'blocked', phase: 'idle' };
      shared.interaction = { ...shared.interaction, version: shared.interaction.version + 1,
        status: 'cancelled', lifecycle: { actionState: 'cancelled' } };
      return shared.interaction;
    },
  };
  const api = createRuntimeGoalApi({ store, token: 'secret',
    resolveInteractionAction: async ({ action }) => action === 'approve'
      ? { terminal: true, action: 'approve', source: 'user_consent', text: 'approved' }
      : { terminal: true, cancel: true },
    enqueueContinuation: async () => { shared.providerResumes += 1; return shared.providerResumes === 1; },
    onInteractionTerminal: async () => { shared.providerCancels += 1; },
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (await api.handle(req, res, url)) return;
    if (url.pathname === '/memda-external-interaction.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); res.end(MODULE); return;
    }
    if (url.pathname === '/memda-session.css') {
      res.writeHead(200, { 'content-type': 'text/css' }); res.end(CSS); return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(fixtureHtml());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port, close: () => new Promise(resolve => {
    // Simulate backend termination even while a browser holds an incomplete HTTP request.
    server.close(resolve);
    server.closeAllConnections();
  }) };
}

realBrowserTest('actual approval card clicks resume or cancel the provider without a backend restart', { timeout: 60_000 }, async (t) => {
  const browser = await puppeteer.launch({ headless: 'shell', args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'] });
  t.after(() => browser.close().catch(() => {}));
  for (const action of ['approve', 'deny']) {
    const shared = { providerResumes: 0, providerCancels: 0, interaction: {
      contractVersion: 1, interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 1,
      kind: 'approval', source: 'browser', origin: 'https://docs.example.test', message: 'Approve exact click.',
      status: 'waiting_approval', allowedActions: ['approve', 'deny', 'cancel'],
      browser: { mode: 'managed', controlOwner: 'agent', contextId: 'private-context' },
      lifecycle: { actionState: 'waiting_approval' }, updatedAtMs: 10,
      completion: { retryOperationRef: 'private-operation' },
    } };
    const fixture = await startApprovalFixture(shared);
    const page = await browser.newPage();
    try {
      await page.goto(`http://127.0.0.1:${fixture.port}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(`#conversation [data-action="${action}"]`);
      await page.waitForSelector(`#workbar [data-action="${action}"]`);
      await page.click(`${action === 'approve' ? '#workbar' : '#conversation'} [data-action="${action}"]`);
      await page.waitForFunction((expected) => document.body.textContent.includes(expected), {},
        action === 'approve' ? 'Continuing securely' : 'Browser action cancelled');
      assert.equal(shared.providerResumes, action === 'approve' ? 1 : 0);
      assert.equal(shared.providerCancels, action === 'deny' ? 1 : 0);
      assert.doesNotMatch(await page.content(), /private-context|private-operation/);
    } finally {
      await page.close(); await fixture.close();
    }
  }
});

realBrowserTest('real browser converges takeover across tabs and restores after reload/backend restart', { timeout: 60_000 }, async (t) => {
  const shared = runtimeState();
  const stage = async (name, run) => {
    console.error('[takeover] start ' + name);
    try {
      const value = await run();
      console.error('[takeover] done ' + name);
      return value;
    } catch (error) {
      console.error('[takeover] failed ' + name + ' ' + (error && error.name));
      throw error;
    }
  };
  const watchPage = (page, label) => {
    page.on('pageerror', (error) => {
      console.error('[takeover] pageerror ' + label + ' ' + (error && error.name));
    });
    page.on('requestfailed', (request) => {
      let pathname = '';
      try {
        pathname = new URL(request.url()).pathname;
      } catch {
        /* expected: canceled browser requests can have a non-URL identity; omit the path */
        pathname = '';
      }
      console.error('[takeover] requestfailed ' + label + ' ' + request.method() + ' ' + pathname);
    });
  };

  let fixture;
  const browser = await stage('browser-launch', async () => {
    fixture = await startFixture(shared);
    return puppeteer.launch({ headless: 'shell', args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'] });
  });

  t.after(async () => {
    await stage('teardown-browser-close', async () => {
      await browser.close().catch(() => {});
    });
    await stage('teardown-fixture-close', async () => {
      await fixture.close().catch(() => {});
    });
  });

  const url = `http://127.0.0.1:${fixture.port}/`;

  const { first, second } = await stage('pages-open', async () => {
    const firstPage = await browser.newPage();
    const secondPage = await browser.newPage();
    watchPage(firstPage, 'first');
    watchPage(secondPage, 'second');
    return { first: firstPage, second: secondPage };
  });

  await stage('navigation', async () => {
    await Promise.all([first.goto(url), second.goto(url)]);
  });

  await stage('initial-render', async () => {
    await Promise.all([first.waitForSelector('[data-action="take_control"]'), second.waitForSelector('[data-action="take_control"]')]);
  });

  await stage('takeover-click', async () => {
    await first.click('#conversation [data-action="take_control"]');
  });

  await stage('broadcast-render', async () => {
    await second.waitForFunction(() => document.body.textContent.includes('Memda cannot see the page'));
    assert.equal(await second.$eval('#conversation', (node) => node.textContent.includes('Private control')), true);
    assert.doesNotMatch(await second.content(), /ctx-private|turn-private|op-private/);
    if (process.env.CTM_TEST_SCREENSHOT) {
      await second.screenshot({ path: process.env.CTM_TEST_SCREENSHOT, fullPage: true });
    }
  });

  await stage('first-reload', async () => {
    await second.reload({ waitUntil: 'domcontentloaded' });
    await second.waitForFunction(() => document.body.textContent.includes('Memda cannot see the page'));
  });

  let originalPort;
  await stage('fixture-close', async () => {
    originalPort = fixture.port;
    await fixture.close();
  });

  await stage('fixture-restart', async () => {
    fixture = await startFixture(shared, originalPort);
  });

  await stage('second-reload', async () => {
    await second.reload({ waitUntil: 'domcontentloaded' });
    await second.waitForSelector('[data-action="hand_back"]');
  });

  await stage('hand-back', async () => {
    await second.click('#conversation [data-action="hand_back"]');
  });

  await stage('final-render', async () => {
    await second.waitForFunction(() => document.body.textContent.includes('Continuing securely'));
    assert.equal(await second.$eval('#workbar .memda-external-interaction-title', (node) => node.textContent.includes('Continuing')), true);
  });
});

realBrowserTest('mobile interaction surfaces stay bounded, named, contrasted, and announce only the canonical card', { timeout: 60_000 }, async (t) => {
  const shared = runtimeState();
  const fixture = await startFixture(shared);
  const browser = await puppeteer.launch({ headless: 'shell', args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'] });
  t.after(async () => { await browser.close().catch(() => {}); await fixture.close().catch(() => {}); });
  const page = await browser.newPage();
  for (const width of [320, 390, 680]) {
    await page.setViewport({ width, height: 800, deviceScaleFactor: 1 });
    await page.goto(`http://127.0.0.1:${fixture.port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#workbar .memda-external-interaction-more');
    const bounds = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
      cards: [...document.querySelectorAll('.memda-external-interaction')].map((node) => {
        const rect = node.getBoundingClientRect(); return { left: rect.left, right: rect.right };
      }),
    }));
    assert.equal(bounds.scroll, bounds.viewport, `horizontal overflow at ${width}px`);
    assert.ok(bounds.cards.every((rect) => rect.left >= 0 && rect.right <= bounds.viewport + 0.5));
  }
  await page.evaluate(() => document.documentElement.dataset.theme = 'light');
  const audit = await page.evaluate(() => {
    function rgb(value) { const m = value.match(/\d+(?:\.\d+)?/g).map(Number); return m.slice(0, 3); }
    function luminance(color) { return rgb(color).map((v) => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; })
      .reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0); }
    function contrast(node) { const style = getComputedStyle(node); const a = luminance(style.color); const b = luminance(style.backgroundColor);
      return (Math.max(a, b) + .05) / (Math.min(a, b) + .05); }
    const live = [...document.querySelectorAll('[aria-live]')];
    return {
      liveCount: live.length,
      privacyCount: document.body.textContent.split(MemdaExternalInteraction.PRIVACY_COPY).length - 1,
      detail: document.querySelector('#conversation .memda-external-interaction-detail')?.textContent,
      facts: document.querySelector('#conversation .memda-external-interaction-facts')?.textContent,
      labelled: [...document.querySelectorAll('.memda-external-interaction')].every((node) => node.getAttribute('aria-labelledby') && node.getAttribute('aria-describedby')),
      uniqueIds: new Set([...document.querySelectorAll('[id]')].map((node) => node.id)).size === document.querySelectorAll('[id]').length,
      badgeContrast: contrast(document.querySelector('.memda-external-interaction-badge')),
      dangerContrast: contrast(document.querySelector('.memda-external-interaction-action.danger')),
      compactTopActions: document.querySelectorAll('#workbar > .memda-external-interaction > .memda-external-interaction-actions > .memda-external-interaction-action').length,
    };
  });
  assert.equal(audit.liveCount, 1);
  assert.equal(audit.privacyCount, 0);
  assert.equal(audit.detail, 'Sign in to continue.');
  assert.equal(audit.facts, 'Approved site · docs.example.test  ·  CTM secure browser');
  assert.equal(audit.labelled, true);
  assert.equal(audit.uniqueIds, true);
  assert.ok(audit.badgeContrast >= 4.5, String(audit.badgeContrast));
  assert.ok(audit.dangerContrast >= 4.5, String(audit.dangerContrast));
  assert.equal(audit.compactTopActions, 1);
  await page.click('#conversation [data-action="take_control"]');
  await page.waitForFunction(() => document.body.textContent.includes(MemdaExternalInteraction.PRIVACY_COPY));
  assert.equal(await page.evaluate(() => document.body.textContent.split(MemdaExternalInteraction.PRIVACY_COPY).length - 1), 1);
  await page.keyboard.press('Tab');
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), 'none');
  if (process.env.CTM_TEST_SCREENSHOT) await page.screenshot({ path: process.env.CTM_TEST_SCREENSHOT, fullPage: true });
});

realBrowserTest('paste and cancel disclosures restore deterministic full and compact controls', { timeout: 60_000 }, async (t) => {
  const shared = runtimeState(); const fixture = await startFixture(shared);
  const browser = await puppeteer.launch({ headless: 'shell', args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'] });
  t.after(async () => { await browser.close().catch(() => {}); await fixture.close().catch(() => {}); });
  const page = await browser.newPage(); await page.goto(`http://127.0.0.1:${fixture.port}/`);
  await page.waitForSelector('#conversation [data-action="paste"]');
  await page.evaluate(() => {
    const root = document.querySelector('#conversation .memda-external-interaction');
    MemdaExternalInteraction.openPasteEditor(root, { restoreControl: root.querySelector('[data-action="paste"]') });
  });
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'TEXTAREA');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.action), 'paste');

  await page.evaluate(() => {
    const root = document.querySelector('#conversation .memda-external-interaction');
    const summary = document.querySelector('#workbar summary');
    MemdaExternalInteraction.openPasteEditor(root, { restoreControl: summary });
  });
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'TEXTAREA');
  await page.click('.memda-external-interaction-fallback button[type="button"]');
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'SUMMARY');

  await page.evaluate(() => {
    const root = document.querySelector('#conversation .memda-external-interaction');
    window.pasteSubmits = 0;
    window.finishPaste = null;
    MemdaExternalInteraction.openPasteEditor(root, { restoreControl: root.querySelector('[data-action="paste"]'),
      onSubmit: () => { window.pasteSubmits += 1; return new Promise((resolve) => { window.finishPaste = resolve; }); } });
  });
  await page.type('.memda-external-interaction-fallback textarea', 'protected text');
  await page.$eval('.memda-external-interaction-fallback', (form) => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.equal(await page.evaluate(() => window.pasteSubmits), 1);
  assert.equal(await page.$eval('.memda-external-interaction-fallback button[type="submit"]', (button) => button.disabled), true);
  await page.evaluate(() => window.finishPaste(false));
  await page.waitForFunction(() => document.activeElement?.tagName === 'TEXTAREA');
  await page.keyboard.press('Escape');

  await page.evaluate(() => {
    const root = document.querySelector('#conversation .memda-external-interaction');
    MemdaExternalInteraction.openTextFilePicker(root, { restoreControl: document.querySelector('#workbar summary') });
    root.querySelector('input[type="file"]').dispatchEvent(new Event('cancel'));
  });
  assert.equal(await page.$('#conversation input[type="file"]'), null);
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'SUMMARY');

  await page.evaluate(() => {
    const root = document.querySelector('#conversation .memda-external-interaction');
    MemdaExternalInteraction.openCancelConfirmation(root, { restoreControl: root.querySelector('[data-action="cancel"]'), onConfirm: async () => false });
  });
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Yes, cancel run');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Keep waiting');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.action), 'cancel');

  await page.evaluate(() => {
    const root = document.querySelector('#conversation .memda-external-interaction');
    MemdaExternalInteraction.openCancelConfirmation(root, { restoreControl: document.querySelector('#workbar summary'), onConfirm: async () => false });
  });
  await page.click('.memda-external-interaction-confirm button');
  await page.waitForFunction(() => document.querySelector('.memda-external-interaction-confirm')?.getAttribute('aria-busy') === 'false');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Yes, cancel run');
  assert.equal(await page.$eval('.memda-external-interaction-confirm', (node) => node.getAttribute('aria-modal')), null);
  await page.click('.memda-external-interaction-confirm button:last-child');
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'SUMMARY');
});

test('interaction fixture restart closes an incomplete browser connection', async t => {
  const shared = runtimeState();
  let fixture = await startFixture(shared);
  let client;
  t.after(async () => {
    if (client) client.destroy();
    await fixture.close();
  });
  const originalPort = fixture.port;
  const accepted = once(fixture.server, 'connection');
  client = net.createConnection({ host: '127.0.0.1', port: fixture.port });
  await once(client, 'connect');
  const [serverSocket] = await accepted;
  const requestBytes = once(serverSocket, 'data');
  client.write('GET / HTTP/1.1\r\n');
  await requestBytes;
  const clientClosed = once(client, 'close');
  await fixture.close();
  await clientClosed;
  if (t.signal.aborted) return;
  fixture = await startFixture(shared, originalPort);
  assert.equal(fixture.port, originalPort);
});
