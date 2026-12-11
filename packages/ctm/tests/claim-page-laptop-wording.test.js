'use strict';

// On a desktop entry (?return_to=%2F) the claim page never calls the visitor
// a phone, and on NO entry does it call the coordinator "the Mac".
//
// The REAL public/m/claim.html inline script is run in a VM against the REAL module bytes (the
// pattern tests/mobile-pair-this-phone.test.js already uses), and every string the page writes into
// a user-visible node is recorded — so the assertion covers strings built by functions, not just
// literals found by a source grep.
// @test-inputs: ../public/m/claim.html ../public/m/claim-recovery.js ../public/m/reconnect-policy.js ../public/js/auth-recovery-policy.js ../public/js/auth-recovery-trace.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const ORIGIN = 'https://box-b.relay.example.test';
const CLAIM_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'claim.html'), 'utf8');
const CLAIM_RECOVERY_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'claim-recovery.js'), 'utf8');

// The page's own dependencies, read out of the shipped HTML (a missing/mis-ordered asset is a
// failure, not something a hand-written list could hide).
function claimAssets() {
  const assets = [];
  const pattern = /<script\s+src="([^"]+)"/g;
  let match = pattern.exec(CLAIM_SOURCE);
  while (match) {
    assets.push(match[1].split('?')[0].replace(/^\//, ''));
    match = pattern.exec(CLAIM_SOURCE);
  }
  return assets;
}

function claimScriptSource() {
  const match = /<script>([\s\S]*?)<\/script>/.exec(CLAIM_SOURCE);
  assert.ok(match, 'public/m/claim.html still ships its inline claim wiring');
  return match[1];
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body };
}

const STATUS_NODES = new Set(['claim-status', 'claim-summary', 'claim-action']);

function runPage(options = {}) {
  const opts = options || {};
  const renders = [];
  const calls = [];
  const nodes = new Map();
  const store = new Map();
  const traceStore = new Map();
  const search = opts.search || '';
  const fetchImpl = typeof opts.fetch === 'function' ? opts.fetch : (async () => jsonResponse({}));
  const node = (id) => {
    if (!nodes.has(id)) {
      const created = { id, className: '', hidden: false, disabled: true, dataset: {}, addEventListener() {}, removeEventListener() {} };
      let text = '';
      Object.defineProperty(created, 'textContent', {
        get: () => text,
        set: (value) => {
          text = value == null ? '' : String(value);
          if (text) renders.push({ id, text });
        },
      });
      nodes.set(id, created);
    }
    return nodes.get(id);
  };
  const context = {
    console, Promise, Object, Array, String, Number, Boolean, JSON, Date, Math, RegExp, Error, TypeError, Map, Set, URL, URLSearchParams, atob, btoa,
    performance: { now: () => 0 },
    isSecureContext: opts.secure !== false,
    PublicKeyCredential: function PublicKeyCredential() {},
    addEventListener() {}, removeEventListener() {},
    location: {
      origin: ORIGIN,
      search,
      href: ORIGIN + '/m/claim.html' + search,
      assign() {}, replace() {}, reload() {},
    },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, defaultView: null, getElementById: node },
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
      removeItem: (key) => { store.delete(key); },
    },
    sessionStorage: {
      getItem: (key) => (traceStore.has(key) ? traceStore.get(key) : null),
      setItem: (key, value) => { traceStore.set(key, String(value)); },
      removeItem: (key) => { traceStore.delete(key); },
    },
    navigator: { credentials: {} },
    setTimeout: (fn, ms) => { calls.push({ url: 'TIMER', ms }); return 0; },
    clearTimeout: () => {},
    fetch: async (url, init = {}) => {
      calls.push({ url: String(url), method: String(init.method || 'GET') });
      return fetchImpl(String(url), init);
    },
  };
  context.window = context;
  context.document.defaultView = context;
  vm.createContext(context);
  for (const asset of claimAssets()) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', asset), 'utf8'), context, { filename: asset });
  }
  vm.runInContext(claimScriptSource(), context, { filename: 'm/claim.html' });
  return { renders, node, calls };
}

// Drain the page's promise chains (its fetch stubs resolve asynchronously). The page's own
// setTimeout is stubbed above and never fires, so no timer is awaited here.
async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function statusCopy(renders) {
  return renders.filter((render) => STATUS_NODES.has(render.id)).map((render) => render.text);
}

// ── every state the claim controller can paint, in both entries ────────────────────────────────────

const DESKTOP = '?return_to=%2F';
const PHONE = '';

function scenarioFetch(scenario) {
  return async (url, init = {}) => {
    const method = String(init.method || 'GET');
    if (url === '/api/phone/health') return jsonResponse({ ok: true, title: 'Connection ready' });
    if (scenario === 'unpaired') {
      if (url === '/api/auth/me') return jsonResponse({ error: 'unauthorized', auth_error: 'missing_token' }, 401);
    }
    if (scenario === 'authenticated' && url === '/api/auth/me') {
      return jsonResponse({ ok: true, auth: { authenticated: true, source: 'device-token', deviceId: 'd1' } });
    }
    if (scenario === 'denied' && url === '/api/auth/me') return jsonResponse({ error: 'insufficient_scope' }, 403);
    if (scenario === 'owner' && url === '/api/auth/me') return jsonResponse({ error: 'signed_out' }, 401);
    if (scenario === 'transient' && url === '/api/auth/me') return jsonResponse({ error: 'auth_unavailable' }, 503);
    if (scenario === 'origin' && url === '/api/auth/me') {
      return jsonResponse({ error: 'rpId mismatch', message: 'rpId mismatch' }, 401);
    }
    if (scenario === 'rotation' && url === '/api/auth/me') {
      return jsonResponse({ error: 'phone_origin_rotation_required', message: 'phone_origin_rotation_required' }, 401);
    }
    if (url === '/api/auth/pairing-requests' && method === 'POST') {
      return jsonResponse({ ok: true, request: { id: 'r1', code: '482913', origin: ORIGIN, expires_at: Date.now() + 600000 }, secret: 's1' });
    }
    if (/\/poll$/.test(url)) {
      if (scenario === 'rejected') return jsonResponse({ ok: true, status: 'rejected', request: { id: 'r1', code: '482913', origin: ORIGIN } });
      if (scenario === 'expired') return jsonResponse({ ok: true, status: 'expired', request: { id: 'r1', code: '482913', origin: ORIGIN } });
      if (scenario === 'gone') return jsonResponse({ error: 'pairing_request_not_found' }, 404);
      if (scenario === 'approved-no-link') return jsonResponse({ ok: true, status: 'approved', request: { id: 'r1', code: '482913', origin: ORIGIN }, claim: {} });
      return jsonResponse({ ok: true, status: 'pending', request: { id: 'r1', code: '482913', origin: ORIGIN, expires_at: Date.now() + 600000 } });
    }
    if (url === '/api/auth/claim/begin-passkey') {
      if (scenario === 'explicit-origin') throw new Error('rpId mismatch');
      if (scenario === 'explicit-rotation') throw new Error('phone_origin_rotation_required');
      // The real server shape: a 409 whose prose `message` contains "origin", with the paired URL
      // only when the box still serves it.
      if (scenario === 'explicit-rotation-served' || scenario === 'explicit-rotation-unserved') {
        return jsonResponse({
          ok: false,
          error: 'phone_origin_rotation_required',
          message: 'This phone already has an active CTM passkey for another origin.',
          ...(scenario === 'explicit-rotation-served' ? { stable_origin: 'https://alias.example.com' } : {}),
        }, 409);
      }
      return jsonResponse({ ok: true, options: { challenge: 'dGVzdA', user: { id: 'dXNlcg' }, excludeCredentials: [] }, claim: { id: 'c1', label: 'Owner laptop', scopes: ['read', 'respond'] } });
    }
    throw new Error('unexpected request: ' + url);
  };
}

const SCENARIOS = [
  { name: 'unpaired entry', search: '', scenario: 'unpaired' },
  { name: 'auto create + pending poll', search: '?auto=1', scenario: 'unpaired' },
  { name: 'denied identity', search: '', scenario: 'denied' },
  { name: 'owner-routed identity', search: '', scenario: 'owner' },
  { name: 'transient identity', search: '', scenario: 'transient' },
  { name: 'origin/rpid failure', search: '', scenario: 'origin' },
  { name: 'origin rotation failure', search: '', scenario: 'rotation' },
  { name: 'rejected poll', search: '?auto=1', scenario: 'rejected' },
  { name: 'expired poll', search: '?auto=1', scenario: 'expired' },
  { name: 'gone poll', search: '?auto=1', scenario: 'gone' },
  { name: 'approved without a link', search: '?auto=1', scenario: 'approved-no-link' },
  { name: 'authenticated entry', search: '', scenario: 'authenticated' },
  { name: 'explicit claim link', search: '?claim=c1&secret=s2', scenario: 'ok' },
  { name: 'explicit claim origin failure', search: '?claim=c1&secret=s2', scenario: 'explicit-origin' },
  { name: 'explicit claim rotation failure', search: '?claim=c1&secret=s2', scenario: 'explicit-rotation' },
  { name: 'explicit claim rotation, paired URL served', search: '?claim=c1&secret=s2', scenario: 'explicit-rotation-served' },
  { name: 'explicit claim rotation, paired URL gone', search: '?claim=c1&secret=s2', scenario: 'explicit-rotation-unserved' },
];

test('on a desktop entry (?return_to=/) no status or summary string says "phone" or "the Mac"', async () => {
  for (const entry of SCENARIOS) {
    // Every scenario, entered AS the desktop: the scenario's own query first, ?return_to=/ added.
    const search = entry.search ? entry.search + '&return_to=%2F' : DESKTOP;
    const page = runPage({ search, fetch: scenarioFetch(entry.scenario) });
    await settle();
    const copy = statusCopy(page.renders);
    assert.ok(copy.length > 0, 'desktop entry ' + entry.name + ' paints at least one status/summary string');
    for (const text of copy) {
      assert.doesNotMatch(text, /\bphone\b/i, 'desktop entry "' + entry.name + '" rendered: ' + text);
      assert.doesNotMatch(text, /\bMac\b/, 'desktop entry "' + entry.name + '" rendered: ' + text);
    }
  }
});

test('on a phone entry no status or summary string says "the Mac"', async () => {
  for (const entry of SCENARIOS) {
    const page = runPage({ search: entry.search, fetch: scenarioFetch(entry.scenario) });
    await settle();
    for (const text of statusCopy(page.renders)) {
      assert.doesNotMatch(text, /\bMac\b/, 'phone entry "' + entry.name + '" rendered: ' + text);
    }
  }
});

test('the desktop entry label is the browser, the phone entry keeps the phone noun', async () => {
  const desktop = runPage({ search: DESKTOP, fetch: scenarioFetch('unpaired') });
  await settle();
  assert.match(desktop.node('claim-status').textContent, /This browser is not paired with this CTM URL\./);

  const phone = runPage({ search: PHONE, fetch: scenarioFetch('unpaired') });
  await settle();
  assert.match(phone.node('claim-status').textContent, /This phone is not paired with this CTM URL\./);
});

test('no user-visible copy in either file says "the Mac" (comments excluded)', () => {
  // A light source scan on top of the runtime capture above: strip comments, then look for the one
  // phrase the gap names. Runtime capture already covers every string the page can paint.
  const stripComments = (source) => source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
  for (const [file, source] of [['public/m/claim.html', CLAIM_SOURCE], ['public/m/claim-recovery.js', CLAIM_RECOVERY_SOURCE]]) {
    const code = stripComments(source);
    assert.doesNotMatch(code, /the Mac/, file + ' still ships the phrase "the Mac" outside comments');
    // On a laptop "this computer" IS the device being paired; the approval happens elsewhere
    // (CTM Settings on the coordinator or any hub), so the copy must never send the visitor to
    // "this computer" to approve or look for a code.
    assert.doesNotMatch(code, /(on|from) this computer/, file + ' points the visitor at "this computer" for the approval');
  }
});

// An approved phone at the box's own relay name was refused at
// begin-passkey because it is already paired at the box's phone alias. The server's prose contains
// "origin", so the generic "create a new QR" copy won and the page ended in a Retry that never works.
test('a rotation refusal that names a served paired URL offers to open it, not a dead-end Retry', async () => {
  const page = runPage({ search: '?claim=c1&secret=s2', fetch: scenarioFetch('explicit-rotation-served') });
  await settle();
  const copy = statusCopy(page.renders).join('\n');
  assert.match(page.node('claim-status').textContent, /already paired with CTM at alias\.example\.com\./);
  assert.equal(page.node('claim-action').dataset.action, 'open-phone-url');
  assert.equal(page.node('claim-action').textContent, 'Open Paired URL');
  assert.doesNotMatch(copy, /create a new QR/);
});

test('a rotation refusal without a served URL paints the rotation copy, never the generic origin copy', async () => {
  const page = runPage({ search: '?claim=c1&secret=s2', fetch: scenarioFetch('explicit-rotation-unserved') });
  await settle();
  const copy = statusCopy(page.renders).join('\n');
  assert.match(copy, /already has a CTM passkey for another URL/);
  assert.doesNotMatch(copy, /create a new QR/);
  assert.equal(page.node('claim-action').dataset.action, 'retry');
});
