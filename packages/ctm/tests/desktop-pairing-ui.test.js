// @test-inputs: ../public/pair-browser.html ../public/js/pair-browser.js ../public/css/pair-browser.css ../public/m/desktop-pairing-card.js ../public/m/index.html ../public/owner-login.html ../public/index.html ../public/js/stream-view.js
'use strict';

// The desktop code page and the
// phone approval card — plus the browser-approval door, which
// REMOVED every desktop entry point (menu item, login link, pairing banner) that pointed at it.
//
// jsdom-free on purpose (the tests/grant-card.01.test.js pattern): the two client modules are DUAL
// browser/node modules with DOM-free controllers, and every DOM node this file passes in is a duck-typed
// stub ({textContent, hidden, addEventListener, ...}), so nothing here needs a real document.
//
// The acceptance checks this file pins:
//   No red text anywhere: no view's words carry a red class, a colour, an HTTP status or an
//           error code, in either module's copy or in either page's markup.
//   No horizontal overflow at 390x844: the phone card and the code page both wrap
//           (`overflow-wrap: anywhere`) and neither sets a min-width.

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const HERE = __dirname;
const ROOT = path.resolve(HERE, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
/** Let a chain of awaits settle (the mount's controller has several per call). */
const flush = () => new Promise((resolve) => setImmediate(resolve));

const PAIR_HTML = read('public', 'pair-browser.html');
const PAIR_CSS = read('public', 'css', 'pair-browser.css');
const OWNER_LOGIN_HTML = read('public', 'owner-login.html');
const DESKTOP_HTML = read('public', 'index.html');
const STREAM_VIEW_JS = read('public', 'js', 'stream-view.js');
const MOBILE_INDEX_HTML = read('public', 'm', 'index.html');

const pairBrowser = require('../public/js/pair-browser.js');
const phoneCard = require('../public/m/desktop-pairing-card.js');

/** Every hex colour in a blob, as [r, g, b]. */
function hexColours(text) {
  const out = [];
  for (const m of text.matchAll(/#([0-9a-f]{3}|[0-9a-f]{6})\b/gi)) {
    const v = m[1].length === 3 ? m[1].split('').map((c) => c + c).join('') : m[1];
    out.push([parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)]);
  }
  return out;
}

/** A reddish tone: dominant red, and far enough from the other two channels to read as "red". */
function isRed([r, g, b]) {
  return r >= 140 && r - Math.max(g, b) >= 60;
}

/** Markup/styles with comments removed: prose about "no red" is not a colour. */
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '');

// ── The desktop code page ────────────────────────────────────────────────────────────────────────

test('no page copy, class or declaration in the code page renders red text', () => {
  for (const [name, text] of [['pair-browser.html', PAIR_HTML], ['pair-browser.css', PAIR_CSS]]) {
    assert.ok(!/\berror\b|danger|critical|invalid|\bred\b/i.test(stripComments(text)),
      `${name}: no error/red/danger wording`);
  }
  const reds = hexColours(stripComments(`${PAIR_HTML} ${PAIR_CSS}`)).filter(isRed);
  assert.deepEqual(reds, [], 'no declaration in the page is a red tone');
  assert.ok(!/\bcolor\s*:\s*(red|rgb\(\s*2[0-9]{2}\s*,)/i.test(stripComments(PAIR_CSS)),
    'no named/rgb red text colour');
  // The whole page is one card with one action; it must never grow a second, louder surface.
  assert.ok(!/<div[^>]*class="[^"]*banner/i.test(PAIR_HTML), 'the code page is not a banner');
});

test('the code page wraps rather than overflowing the 390px column', () => {
  assert.ok(/overflow-wrap:\s*anywhere/.test(PAIR_CSS), 'long text wraps');
  assert.ok(!/min-width:\s*\d{3,}px/.test(PAIR_CSS), 'no fixed min-width wider than the phone column');
  assert.ok(/font(-size)?:\s*[^;]*clamp\(/.test(PAIR_CSS), 'the 6-digit code scales with the viewport');
  assert.ok(/width:\s*min\(/.test(PAIR_CSS), 'the card is capped by the viewport, not the reverse');
  assert.match(PAIR_HTML, /<meta name="viewport" content="width=device-width, initial-scale=1">/,
    'the page is width=device-width, so 390x844 is the real layout width');
});

test('a hidden action stays hidden: the page overrides [hidden] back to display:none', () => {
  // Found on the real page (OCR): `display: inline-flex` on the two actions beat the UA stylesheet's
  // `[hidden] { display: none }`, so "Continue to CTM" and "Get a new code" showed in every state.
  assert.match(PAIR_CSS, /\.primary-link\[hidden\],\s*\.secondary-button\[hidden\]\s*\{\s*display:\s*none;\s*\}/,
    'both actions re-hide when the module marks them hidden');
});

test('the code page is static markup with the five nodes the module mounts against', () => {
  for (const id of ['pair-status', 'pair-code', 'pair-hint', 'pair-continue', 'pair-new-code']) {
    assert.match(PAIR_HTML, new RegExp(`id="${id}"`), `pair-browser.html has #${id}`);
  }
  // It is loaded exactly like owner-login.html: one stylesheet, one deferred script, both epoch-keyed.
  assert.match(PAIR_HTML, /<link rel="stylesheet" href="\/css\/pair-browser\.css\?v=__CTM_ASSET_EPOCH__">/);
  assert.match(PAIR_HTML, /<script src="\/js\/pair-browser\.js\?v=__CTM_ASSET_EPOCH__" defer><\/script>/);
  // The one plain line under the code, verbatim (the brief's wording).
  assert.equal(pairBrowser.PAIR_BROWSER_HINT, 'Open CTM on your phone and tap Approve for this code.');
});

test('the code page starts a pairing and polls the complete door with the opened id', () => {
  assert.equal(pairBrowser.pairStartUrl(), '/api/auth/desktop-pairing/start');
  assert.equal(pairBrowser.pairCompleteUrl('abc 123'), '/api/auth/desktop-pairing/abc%20123/complete');
  assert.equal(pairBrowser.pairCompleteUrl(null), '/api/auth/desktop-pairing//complete');
  assert.equal(pairBrowser.PAIR_BROWSER_POLL_MS, 2000);
});

test('a 6-digit code is shown large, with one plain hint line and nothing else', async () => {
  const views = [];
  const controller = pairBrowser.createPairBrowserController({
    fetchImpl: async (url) => {
      if (url.endsWith('/start')) return ok({ ok: true, request: { id: 'p1', code: '482913' } });
      return ok({ ok: true, state: 'pending' });
    },
    setTimer: () => 1,
    clearTimer: () => {},
    onState: (s) => views.push(s),
  });
  await controller.begin();
  assert.deepEqual(views.map((v) => v.view), ['working', 'code']);
  assert.equal(views[1].code, '482913');
  const nodes = { status: stub(), code: stub(), hint: stub(), continueLink: stub(), newCode: stub() };
  const copy = pairBrowser.renderPairBrowser(nodes, views[1]);
  assert.equal(nodes.code.textContent, '482913');
  assert.equal(nodes.code.hidden, false);
  assert.equal(nodes.hint.textContent, pairBrowser.PAIR_BROWSER_HINT);
  assert.equal(nodes.status.textContent, '');
  assert.equal(nodes.status.hidden, true, 'an empty status line collapses instead of showing a hollow box');
  assert.equal(copy.paired, false);
  assert.equal(nodes.continueLink.hidden, true, 'the continue link only appears once paired');
  assert.equal(nodes.newCode.hidden, true, 'no retry button while the code is live');
});

test('an approved poll lands on "This browser is paired." and stops polling', async () => {
  const views = [];
  const timers = [];
  let polls = 0;
  const controller = pairBrowser.createPairBrowserController({
    fetchImpl: async (url) => {
      if (url.endsWith('/start')) return ok({ ok: true, request: { id: 'p2', code: '111222' } });
      polls += 1;
      return ok({ ok: true, state: polls < 2 ? 'pending' : 'approved' });
    },
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
    onState: (s) => views.push(s),
  });
  await controller.begin();
  await controller.tick();
  await controller.tick();
  assert.equal(views[views.length - 1].view, 'paired');
  const nodes = { status: stub(), code: stub(), hint: stub(), continueLink: stub(), newCode: stub() };
  pairBrowser.renderPairBrowser(nodes, views[views.length - 1]);
  assert.equal(nodes.status.textContent, 'This browser is paired.');
  assert.equal(nodes.code.hidden, true, 'the code is gone once the browser is paired');
  assert.equal(nodes.continueLink.hidden, false, 'a way back into CTM is offered');
  assert.match(PAIR_HTML, /<a id="pair-continue" class="primary-link" href="\/" hidden>Continue to CTM<\/a>/);
  assert.equal(nodes.newCode.hidden, true);
  assert.equal(timers.filter((fn) => typeof fn === 'function').length > 0, true);
  await controller.tick();
  assert.equal(polls, 2, 'a paired controller never polls again');
});

test('denial and expiry are plain words plus one "Get a new code" button — no code, no red', async () => {
  for (const [state, words] of [['denied', 'This code was not approved. You can get a new one.'],
    ['expired', 'This code expired. You can get a new one.']]) {
    const views = [];
    const controller = pairBrowser.createPairBrowserController({
      fetchImpl: async (url) => (url.endsWith('/start')
        ? ok({ ok: true, request: { id: 'p3', code: '333444' } })
        : ok({ ok: true, state })),
      setTimer: () => 1,
      clearTimer: () => {},
      onState: (s) => views.push(s),
    });
    await controller.begin();
    await controller.tick();
    const last = views[views.length - 1];
    assert.equal(last.view, state, `${state}: terminal view`);
    const nodes = { status: stub(), code: stub(), hint: stub(), continueLink: stub(), newCode: stub() };
    pairBrowser.renderPairBrowser(nodes, last);
    assert.equal(nodes.status.textContent, words, `${state}: plain words only`);
    assert.ok(!/\d{3}\s|\b(4\d\d|5\d\d)\b|error|code:/i.test(nodes.status.textContent),
      `${state}: never an HTTP status or an error code`);
    assert.equal(nodes.newCode.hidden, false, `${state}: one retry action`);
    assert.equal(nodes.newCode.textContent, 'Get a new code');
  }
});

test('a transport fault keeps polling quietly and shows nothing new', async () => {
  const views = [];
  const debugged = [];
  let polls = 0;
  const controller = pairBrowser.createPairBrowserController({
    fetchImpl: async (url) => {
      if (url.endsWith('/start')) return ok({ ok: true, request: { id: 'p4', code: '555666' } });
      polls += 1;
      throw new Error('offline');
    },
    setTimer: () => 1,
    clearTimer: () => {},
    onState: (s) => views.push(s),
    debug: (...args) => debugged.push(args),
  });
  await controller.begin();
  await controller.tick();
  await controller.tick();
  assert.equal(polls, 2, 'it keeps asking');
  assert.deepEqual(views.map((v) => v.view), ['working', 'code'], 'no state change from a fault');
  assert.ok(debugged.length >= 2, 'the fault is console.debug-only, never owner-visible');
  assert.ok(!views.some((v) => /offline|error/i.test(String(v.code || ''))), 'nothing red in the text');
});

test('a rejected start (5xx, non-JSON, or a bodiless refusal) is retried, never surfaced', async () => {
  for (const responder of [
    async () => ({ ok: false, status: 502, json: async () => ({ error: 'coordinator_unavailable' }) }),
    async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } }),
    async () => ({ ok: true, status: 200, json: async () => ({}) }),
  ]) {
    const views = [];
    const controller = pairBrowser.createPairBrowserController({
      fetchImpl: responder,
      setTimer: () => 1,
      clearTimer: () => {},
      onState: (s) => views.push(s),
    });
    await controller.begin();
    assert.deepEqual(views.map((v) => v.view), ['working'], 'a refused start stays on "getting a code"');
    assert.equal(controller.hasCode(), false);
  }
});

test('the tab-visibility pair stops polling while hidden and asks again on resume', async () => {
  let polls = 0;
  const timers = [];
  const controller = pairBrowser.createPairBrowserController({
    fetchImpl: async (url) => {
      if (url.endsWith('/start')) return ok({ ok: true, request: { id: 'p5', code: '777888' } });
      polls += 1;
      return ok({ ok: true, state: 'pending' });
    },
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
    onState: () => {},
  });
  await controller.begin();
  controller.pause();
  const before = polls;
  await controller.tick();
  assert.equal(polls, before, 'a paused controller does not poll');
  controller.resume();
  // resume() asks again the moment the tab is visible — it does not wait out the 2s timer — so let the
  // poll it starts settle before counting. (Caught by this test's first real run: the module polls on
  // resume AND on the next tick, which is the documented contract; only the count here was wrong.)
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(polls, before + 1, 'resuming restarts the poll immediately');
  await controller.tick();
  assert.equal(polls, before + 2, 'a later tick is the ordinary next poll');
});

test('pairBrowserLabel names the browser and OS in plain words, never the raw UA string', () => {
  const chrome = pairBrowser.pairBrowserLabel({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', platform: 'MacIntel' });
  assert.equal(chrome, 'Chrome on macOS');
  assert.ok(!/Mozilla|AppleWebKit/.test(chrome), 'the UA is decoded, not echoed');
  assert.equal(pairBrowser.pairBrowserLabel({ userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131', platform: 'Win32' }), 'Chrome on Windows');
  assert.equal(pairBrowser.pairBrowserLabel({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/133.0', platform: 'Linux x86_64' }), 'Firefox on Linux');
  assert.equal(pairBrowser.pairBrowserLabel({ userAgent: 'Mozilla/5.0 (Macintosh) Edg/131.0' , platform: 'MacIntel' }), 'Edge on macOS');
  assert.equal(pairBrowser.pairBrowserLabel({ userAgent: 'unknown', platform: 'weird' }), 'Browser on this computer');
});

test('the code page sends its plain browser summary as the pairing machine_label', async () => {
  let sent = null;
  const controller = pairBrowser.createPairBrowserController({
    fetchImpl: async (url, init) => { sent = { url, body: JSON.parse(init.body) }; return ok({ ok: true, request: { id: 'p6', code: '999000' } }); },
    label: () => 'Chrome on macOS',
    setTimer: () => 1,
    clearTimer: () => {},
    onState: () => {},
  });
  await controller.begin();
  assert.equal(sent.url, '/api/auth/desktop-pairing/start');
  assert.deepEqual(sent.body, { machine_label: 'Chrome on macOS' });
});

test('the page script self-mounts on #pair-status and nowhere else', () => {
  // Regression (found by serving the real page): the module only defined the mount; nothing called it,
  // so the page sat on "Getting a code…" forever. The boot is guarded on the page's own node.
  const source = read('public', 'js', 'pair-browser.js');
  assert.match(source, /document\.getElementById\('pair-status'\)/, 'the boot is guarded on the page node');
  assert.match(source, /mountPairBrowserPage\(\);/);
  // And the mount itself must not run under node (no document) — this file required it above.
  assert.equal(typeof pairBrowser.mountPairBrowserPage, 'function');
});

test('mountPairBrowserPage wires the new-code button, visibility, and one start call', async () => {
  const listeners = {};
  const nodes = { 'pair-status': stub(), 'pair-code': stub(), 'pair-hint': stub(), 'pair-continue': stub(), 'pair-new-code': stub() };
  let starts = 0;
  const win = {
    fetch: async (url) => { if (url.endsWith('/start')) starts += 1; return ok({ ok: true, request: { id: 'p7', code: '123-456' } }); },
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh) Chrome/131', platform: 'MacIntel' },
    console: { debug: () => {} },
    document: {
      getElementById: (id) => nodes[id] || null,
      addEventListener: (type, fn) => { listeners[type] = fn; },
      hidden: false,
    },
  };
  const controller = pairBrowser.mountPairBrowserPage(win);
  assert.ok(controller, 'a document is present, so the page mounts');
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(starts, 1, 'mounting opens exactly one pairing');
  assert.equal(nodes['pair-code'].textContent, '123-456');
  assert.ok(typeof listeners.visibilitychange === 'function', 'a hidden tab pauses and a visible one resumes');
  assert.equal(pairBrowser.mountPairBrowserPage(null && win), null, 'no window -> no mount');
  assert.equal(pairBrowser.mountPairBrowserPage({}), null, 'no document -> no mount');
  // The mount starts the module's own re-arming poll timer (a real setTimeout here, since this call site
  // injects no setTimer). Nothing else in this file tears it down, so the test owns it: stop() clears the
  // pending timer and blocks any later schedule(). Without this the node:test child never exits.
  controller.stop();
});

// ── the phone approval card ──────────────────────────────────────────────────────────────────────

test('the phone card is neutral and never paints red or an error code', () => {
  assert.equal(phoneCard.DESKTOP_PAIRING_CARD_TITLE, 'A browser wants to act as you');
  assert.equal(phoneCard.DESKTOP_PAIRING_PENDING_URL, '/api/auth/desktop-pairing/pending');
  assert.equal(phoneCard.DESKTOP_PAIRING_POLL_MS, 10000);
  const html = phoneCard.desktopPairingCardHtml({ id: 'r1', code: '123456', machine_label: 'Chrome on macOS' });
  assert.match(html, /A browser wants to act as you/);
  assert.match(html, /Chrome on macOS/);
  assert.match(html, /123456/);
  assert.match(html, />Approve</);
  assert.match(html, />Deny</);
  assert.ok(!/\berror\b|red|danger|critical/i.test(html), 'no red wording');
  assert.ok(!/passkey|webauthn|fingerprint|face id/i.test(html), 'no passkey anywhere');
});

test('a machine label is another machine’s text: it is escaped, not injected', () => {
  const html = phoneCard.desktopPairingCardHtml({ id: 'r2', code: '1"><script>x</script>', machine_label: '<img src=x onerror=alert(1)>' });
  assert.ok(!/<img src=x onerror/.test(html), 'the label is escaped');
  assert.ok(!/<script>/.test(html), 'the code is escaped');
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('Approve and Deny POST the decision to the right door and then re-read', async () => {
  const calls = [];
  let pending = [{ id: 'r3', code: '222333', machine_label: 'Safari on iOS' }];
  const painted = [];
  const controller = phoneCard.createDesktopPairingCardController({
    request: async (url, options) => {
      calls.push({ url, method: options && options.method });
      if (url === phoneCard.DESKTOP_PAIRING_PENDING_URL) return { ok: true, requests: pending };
      pending = [];
      return { ok: true, request: { id: 'r3' } };
    },
    onRequests: (requests) => painted.push(requests.length),
  });
  await controller.refresh();
  assert.deepEqual(painted, [1]);
  const ok = await controller.decide('r3', 'approve');
  assert.equal(ok, true);
  assert.deepEqual(calls, [
    { url: '/api/auth/desktop-pairing/pending', method: 'GET' },
    { url: '/api/auth/desktop-pairing/r3/approve', method: 'POST' },
    { url: '/api/auth/desktop-pairing/pending', method: 'GET' },
  ], 'the decision is followed by a fresh read');
  assert.equal(phoneCard.desktopPairingDecideUrl('r3', 'deny'), '/api/auth/desktop-pairing/r3/deny');
  assert.equal(phoneCard.desktopPairingDecideUrl('r3', 'anything'), '/api/auth/desktop-pairing/r3/approve');
});

test('a failed pending read paints nothing — no error card, ever', async () => {
  const painted = [];
  const controller = phoneCard.createDesktopPairingCardController({
    request: async () => { throw new Error('offline'); },
    onRequests: (requests) => painted.push(requests),
  });
  assert.equal(await controller.refresh(), null);
  assert.deepEqual(painted, [], 'nothing was painted');
  const bad = phoneCard.createDesktopPairingCardController({
    request: async () => ({ ok: false, error: 'owner_session_required' }),
    onRequests: (requests) => painted.push(requests),
  });
  assert.equal(await bad.refresh(), null);
  assert.deepEqual(painted, [], 'a refusal is not painted either');
});

test('one tap decides: a delegated click on either button carries the pairing id', () => {
  const seen = [];
  const controller = phoneCard.createDesktopPairingCardController({
    request: async (url) => (url === phoneCard.DESKTOP_PAIRING_PENDING_URL ? { ok: true, requests: [] } : { ok: true }),
    onRequests: () => {},
  });
  const approve = { getAttribute: (n) => ({ 'data-pairing-decision': 'approve', 'data-pairing-id': 'r9' })[n] };
  const deny = { getAttribute: (n) => ({ 'data-pairing-decision': 'deny', 'data-pairing-id': 'r9' })[n] };
  assert.deepEqual(controller.decideFromEvent({ target: approve }), { id: 'r9', decision: 'approve' });
  assert.deepEqual(controller.decideFromEvent({ target: deny }), { id: 'r9', decision: 'deny' });
  assert.equal(controller.decideFromEvent({ target: { getAttribute: () => null } }), null);
  assert.equal(controller.decideFromEvent({}), null);
  void seen;
});

// ── the entry points: menu item, login page, desktop banner — never a bar ──────────────────

test('the session toolbar ⋯ menu NO LONGER carries a pairing item, in stream-view.js', () => {
  // Removed only the pairing `addItem(...)` call from _buildExportMenu()'s own line (the file is
  // line-frozen at 6847); the toolbar builder and the rest of the menu are unchanged.
  assert.match(STREAM_VIEW_JS, /function _buildExportMenu\(sessionId\)/,
    'the toolbar menu builder exists');
  assert.ok(!STREAM_VIEW_JS.includes('🔗 Pair this browser'),
    'the pairing menu item is gone from stream-view.js');
  assert.ok(!STREAM_VIEW_JS.includes('window.location.assign(\'/pair-browser.html\')'),
    'nothing in the toolbar opens the pairing page');
  assert.ok(!/window\.createViewToggle = function/.test(DESKTOP_HTML),
    'index.html no longer wraps createViewToggle');
});

test('neither owner-login.html nor the desktop pairing banner points at the pairing page', () => {
  assert.ok(!OWNER_LOGIN_HTML.includes('owner-pair-link'), 'the login page no longer carries a pairing link');
  assert.ok(!OWNER_LOGIN_HTML.includes('/pair-browser.html'), 'the login page no longer names the pairing page');
  assert.ok(!/\/m\/claim\.html/.test(OWNER_LOGIN_HTML), 'the old claim link is gone from the login page');
  assert.ok(!DESKTOP_HTML.includes('\'/pair-browser.html\''), 'the desktop banner no longer opens the pairing page');
  assert.ok(!DESKTOP_HTML.includes('Pair this browser'), 'no pairing banner text remains in index.html');
});

test('the pairing entry is not a bar/banner/badge on the code page itself', () => {
  assert.ok(!/<div[^>]*class="[^"]*(bar|badge|count)/i.test(PAIR_HTML), 'no bar/badge/count markup');
});

test('the phone shell mounts the card module and hosts it; app.js stays a one-line mount', () => {
  assert.match(MOBILE_INDEX_HTML, /<div id="desktop-pairing-host"/);
  assert.match(MOBILE_INDEX_HTML, /<script src="\/m\/desktop-pairing-card\.js\?v=/);
  assert.match(read('public', 'm', 'app.js'), /window\.CTMDesktopPairingCard\?\.installDesktopPairingCard\?\./);
});

// ── the code page offers NO Touch ID pairing prompt ───────────────────────────────────────────────
//
// The earlier automatic-pairing flow added a "Pair with Touch ID" button here;
// The browser-approval change removed every desktop pairing prompt. The page
// keeps its legacy code-entry flow (get a code, approve it on the phone), and the SERVER side — the
// presence key and its `POST /:id/presence-approve` door — is untouched; only the page's own button,
// hint and presence-approve call are gone. These tests pin the absence.

test('the code page exports no Touch ID offer and never calls presence-approve', async () => {
  assert.equal(pairBrowser.PAIR_BROWSER_TOUCH_ID_LABEL, undefined, 'the button label is gone');
  assert.equal(pairBrowser.PAIR_BROWSER_TOUCH_HINT, undefined, 'the phone-first hint is gone');
  assert.equal(pairBrowser.pairPresenceApproveUrl, undefined, 'the presence-approve URL builder is gone');
  assert.equal(pairBrowser.pairBrowserPresenceOf, undefined, 'the presence normaliser is gone');

  const calls = [];
  const views = [];
  const controller = pairBrowser.createPairBrowserController({
    fetchImpl: async (url, init) => {
      calls.push({ url, body: init && init.body });
      if (url.endsWith('/start')) return ok({ ok: true, request: { id: 'p8', code: '246810' }, presence: { available: true, enrolled: true } });
      return ok({ ok: true, state: 'pending' });
    },
    setTimer: () => 1,
    clearTimer: () => {},
    onState: (s) => views.push(s),
  });
  await controller.begin();

  assert.deepEqual(calls.map((c) => c.url), ['/api/auth/desktop-pairing/start'], 'load makes the start call and nothing else');
  assert.equal(calls.some((c) => c.url.includes('presence-approve')), false, 'no presence-approve fetch exists anywhere');
  assert.equal(controller.approveWithPresence, undefined, 'the controller has no presence path');
  assert.equal(controller.presence, undefined, 'and no presence accessor');
  assert.equal(views[1].presence, undefined, 'the emitted state carries no presence block');
  // An enrolled Mac renders today's code view — no button, no phone-first line.
  const nodes = pairNodes();
  pairBrowser.renderPairBrowser(nodes, views[1]);
  assert.equal(nodes.code.textContent, '246810', 'the code stays the one path');
  assert.equal(nodes.hint.textContent, pairBrowser.PAIR_BROWSER_HINT);
  assert.equal(nodes.continueLink.hidden, true);
});

test('a Mac whose key is (or is not) enrolled renders exactly the same code view', async () => {
  for (const start of [
    { ok: true, request: { id: 'p12', code: '778899' } },
    { ok: true, request: { id: 'p12', code: '778899' }, presence: { available: true, enrolled: true } },
    { ok: true, request: { id: 'p12', code: '778899' }, presence: { available: true, enrolled: false } },
    { ok: true, request: { id: 'p12', code: '778899' }, presence: { available: false, enrolled: false } },
  ]) {
    const views = [];
    const calls = [];
    const controller = pairBrowser.createPairBrowserController({
      fetchImpl: async (url) => { calls.push(url); return url.endsWith('/start') ? ok(start) : ok({ ok: true, state: 'pending' }); },
      setTimer: () => 1,
      clearTimer: () => {},
      onState: (s) => views.push(s),
    });
    await controller.begin();
    const nodes = pairNodes();
    pairBrowser.renderPairBrowser(nodes, views[1]);
    assert.equal(nodes.hint.textContent, pairBrowser.PAIR_BROWSER_HINT);
    assert.equal(nodes.code.textContent, '778899');
    assert.equal(nodes.status.textContent, '', 'the status line is unchanged');
    assert.equal(nodes.status.hidden, true);
    assert.equal(nodes.continueLink.hidden, true);
    assert.equal(nodes.newCode.hidden, true);
    assert.equal(calls.some((u) => u.includes('presence-approve')), false, 'never a key call');
  }
});

test('the page markup carries no Touch ID button or hint', () => {
  assert.doesNotMatch(PAIR_HTML, /Pair with Touch ID/, 'no "Pair with Touch ID" button in the page');
  assert.doesNotMatch(PAIR_HTML, /id="pair-touch"/, 'and no #pair-touch node');
  assert.doesNotMatch(PAIR_HTML, /id="pair-touch-hint"/, 'and no #pair-touch-hint node');
  // Nothing new to overflow at 390px — the legacy styles are unchanged.
  assert.match(PAIR_CSS, /\.pair-hint\s*\{[^}]*\}/, 'the hint style exists');
  assert.ok(!/min-width:\s*\d{3,}px/.test(PAIR_CSS), 'still no fixed min-width');
});

test('mountPairBrowserPage wires no presence call — the code page is the only path', async () => {
  const ids = ['pair-status', 'pair-code', 'pair-hint', 'pair-continue', 'pair-new-code'];
  const nodes = {};
  for (const id of ids) nodes[id] = clickableStub();
  const calls = [];
  const win = {
    fetch: async (url) => {
      calls.push(url);
      if (url.endsWith('/start')) return ok({ ok: true, request: { id: 'p13', code: '246802' }, presence: { available: true, enrolled: true } });
      return ok({ ok: true, state: 'pending' });
    },
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh) Chrome/131', platform: 'MacIntel' },
    console: { debug: () => {} },
    document: {
      getElementById: (id) => nodes[id] || null,
      addEventListener: () => {},
      hidden: false,
    },
  };
  const controller = pairBrowser.mountPairBrowserPage(win);
  try {
    assert.ok(controller, 'the page mounts');
    await flush(); await flush(); await flush();
    assert.deepEqual(calls, ['/api/auth/desktop-pairing/start'], 'mounting is one start call');
    assert.equal(nodes['pair-new-code'].hidden, true, 'still polling the code');
    assert.equal(calls.some((u) => u.includes('presence-approve')), false, 'no key call exists on this page');
  } finally {
    controller.stop();
  }
});

// ── The push deep link reaches the phone's pairing card ─────────────────────

test('focusDesktopPairingCard reveals the mounted card, and is safe when nothing is mounted', async () => {
  assert.equal(phoneCard.focusDesktopPairingCard(), false, 'nothing mounted in this process → nothing to reveal');

  const container = revealContainer();
  const controller = phoneCard.installDesktopPairingCard({
    document: styleDom(),
    window: { addEventListener() {} },
    container: container,
    request: async () => ({ ok: true, requests: [] }),
  });
  try {
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.equal(container.hidden, true, 'no pending request → the card stays hidden');

    container.hidden = false; // the mount's own read painted a pending request
    assert.equal(phoneCard.focusDesktopPairingCard(), true, 'a visible card is revealed');
    assert.equal(container.scrolled, true);
    assert.equal(container.focused, true);
  } finally {
    controller.stop();
  }
});

test('the deep link takes one read first, so a push that beats the 10 s poll still finds the card', async () => {
  let pending = [];
  const container = revealContainer();
  const controller = phoneCard.installDesktopPairingCard({
    document: styleDom(),
    window: { addEventListener() {} },
    container: container,
    request: async () => ({ ok: true, requests: pending }),
  });
  try {
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.equal(container.hidden, true);
    pending = [{ id: 'r7', code: '345678', machine_label: 'Chrome on macOS' }];
    const verdict = phoneCard.focusDesktopPairingCard();
    assert.equal(typeof verdict.then, 'function', 'a hidden card is revealed after one read');
    assert.equal(await verdict, true);
    assert.equal(container.hidden, false);
    assert.equal(container.scrolled, true);
    assert.match(container.innerHTML, /345678/, 'the pending code is what was painted');
  } finally {
    controller.stop();
  }
});

test('a failed read reveals nothing — the push simply had no card to scroll to', async () => {
  const container = revealContainer();
  const controller = phoneCard.installDesktopPairingCard({
    document: styleDom(),
    window: { addEventListener() {} },
    container: container,
    request: async () => { throw new Error('offline'); },
  });
  try {
    await flush(); await flush(); await flush();
    const verdict = phoneCard.focusDesktopPairingCard();
    assert.equal(typeof verdict.then, 'function', 'a hidden card returns a promise of the verdict');
    assert.equal(await verdict, false);
    assert.equal(container.scrolled, false);
    assert.equal(container.hidden, true);
  } finally {
    controller.stop();
  }
});

test('the phone deep-link branch opens Status and focuses the card, in app.js', () => {
  const app = read('public', 'm', 'app.js');
  assert.match(app, /if \(hash === '#desktop-pairing'\) \{ openPrimaryTab\('status', \{ replaceHash: false \}\); globalThis\.CTMDesktopPairingCard\?\.focusDesktopPairingCard\?\.\(\); \}/,
    'the hash opens the Status tab and asks the card module to reveal itself');
  assert.match(MOBILE_INDEX_HTML, /<script src="\/m\/desktop-pairing-card\.js\?v=/);
});

function clickableStub() {
  const attrs = {};
  const handlers = [];
  return {
    textContent: '',
    hidden: false,
    _attrs: attrs,
    _handlers: handlers,
    setAttribute: (n, v) => { attrs[n] = String(v); },
    getAttribute: (n) => (n in attrs ? attrs[n] : null),
    addEventListener: (type, fn) => handlers.push({ type, fn }),
    click() { for (const h of [...handlers]) if (h.type === 'click') h.fn(); },
  };
}

/** The code page's nodes (no Touch ID nodes — the prompt was removed). */
function pairNodes() {
  return { status: stub(), code: stub(), hint: stub(), continueLink: stub(), newCode: stub() };
}

/** A card container that records the reveal, so "was it brought on screen?" is readable. */
function revealContainer() {
  return {
    hidden: true, innerHTML: '', scrolled: false, focused: false,
    addEventListener() {},
    scrollIntoView() { this.scrolled = true; },
    focus() { this.focused = true; },
  };
}

/** A document that only has to satisfy installDesktopPairingCard's style injection. */
function styleDom() {
  return {
    hidden: false,
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '' }),
    head: { appendChild() {} },
    documentElement: { appendChild() {} },
    addEventListener() {},
  };
}

function stub() {
  const attrs = {};
  return {
    textContent: '',
    hidden: false,
    _attrs: attrs,
    setAttribute: (n, v) => { attrs[n] = String(v); },
    getAttribute: (n) => (n in attrs ? attrs[n] : null),
    addEventListener: () => {},
  };
}

function ok(body) {
  return { ok: true, status: 200, json: async () => body };
}
