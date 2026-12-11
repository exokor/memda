'use strict';
// @test-inputs: ../public/m/claim.html ../public/m/claim-recovery.js ../public/owner-login.html ../public/js/owner-login.js

// The coordinator phone-access gap —
// owner-login.html has no Microsoft sign-in configured on a pool machine, and
// a later change removed the pairing link that used
// to stand in for it; a desktop entry that paired at /m/claim.html?return_to=%2F must still land back
// on '/' exactly. Split out of tests/mobile-pair-this-phone.test.js (at its 1500-line cap); the
// pairing controller above it is a different topic.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const CLAIM_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'claim.html'), 'utf8');
const { withDesktopReturn } = require('../public/m/claim-recovery');

const ORIGIN = 'https://ctm.example.test';

// One macrotask turn is a causal barrier for a settled fetch chain; nothing here schedules a real
// timer, so no wall clock is read and no host load can change the verdict.
async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

function claimScriptSource() {
  const match = /<script>([\s\S]*?)<\/script>/.exec(CLAIM_SOURCE);
  assert.ok(match, 'public/m/claim.html still ships its inline claim wiring');
  return match[1];
}

// ── The coordinator phone-access gap ──
// No pool machine has Microsoft owner sign-in configured, so owner-login.html
// is a dead end unless it offers pairing, and a desktop entry that paired at
// /m/claim.html?return_to=%2F must land back on '/' — exactly '/', never an attacker-chosen value.
const OWNER_LOGIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'owner-login.html'), 'utf8');
const OWNER_LOGIN_JS = fs.readFileSync(path.join(ROOT, 'public', 'js', 'owner-login.js'), 'utf8');

function loadOwnerLoginPage(options) {
  const opts = options || {};
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { id, textContent: '', hidden: false, disabled: false, addEventListener() {} });
    return nodes.get(id);
  };
  const context = {
    console, URLSearchParams, URL,
    fetch: async () => {
      if (opts.throwing) throw new Error('network down');
      return { ok: opts.ok !== false, status: opts.status || 200, json: async () => opts.body || {} };
    },
    document: { getElementById: node },
    window: { location: { search: opts.search || '', origin: ORIGIN, pathname: '/', assign() {} } },
  };
  vm.createContext(context);
  vm.runInContext(OWNER_LOGIN_JS, context, { filename: 'js/owner-login.js' });
  return { node, has: (id) => nodes.has(id) };
}

test('owner-login.html ships NO pairing link — the desktop pairing entry is gone', () => {
  assert.ok(!OWNER_LOGIN_HTML.includes('owner-pair-link'), 'no pairing-link element');
  assert.ok(!OWNER_LOGIN_HTML.includes('/pair-browser.html'), 'the page names no pairing page');
  assert.ok(!OWNER_LOGIN_HTML.includes('Pair this browser'), 'no pairing text remains');
});

test('owner-login.js offers no pairing link in any branch; the unconfigured branch names no pairing', async () => {
  const cases = [
    { name: 'configured and available', body: { configured: true, loginAvailable: true } },
    { name: 'configured but unbound', body: { configured: true, loginAvailable: false } },
    { name: 'unconfigured', body: { enabled: false, loginAvailable: false, state: 'unconfigured' } },
    { name: '5xx unavailable', body: {}, ok: false, status: 503 },
    { name: 'non-5xx unavailable', body: {}, ok: false, status: 404 },
    { name: 'transport failure', throwing: true },
  ];
  for (const c of cases) {
    const page = loadOwnerLoginPage(c);
    await settle();
    await settle();
    assert.equal(page.has('owner-pair-link'), false, c.name + ': no pairing link is ever created');
  }
  const unconfigured = loadOwnerLoginPage({ body: { enabled: false, loginAvailable: false, state: 'unconfigured' } });
  await settle();
  await settle();
  assert.equal(unconfigured.node('owner-login-status').textContent,
    'Microsoft owner sign-in is not set up on this computer.');
});

function claimDashboardUrl(search) {
  const source = claimScriptSource();
  const start = source.indexOf('function dashboardUrl()');
  const end = source.indexOf('\n    }', start);
  assert.ok(start >= 0 && end > start, 'public/m/claim.html still declares dashboardUrl');
  const context = vm.createContext({ URLSearchParams, location: { search, href: ORIGIN + '/m/claim' + search } });
  vm.runInContext(source.slice(start, end + '\n    }'.length), context, { filename: 'claim-dashboard-url' });
  return vm.runInContext('dashboardUrl()', context);
}

test('the claim page returns to / only for return_to=/ and honours no other value', () => {
  assert.equal(claimDashboardUrl('?return_to=/'), '/');
  assert.equal(claimDashboardUrl('?return_to=%2F'), '/');
  assert.equal(claimDashboardUrl('?claim=c1&secret=s2&return_to=%2F'), '/');
  for (const search of ['', '?return_to=https%3A%2F%2Fevil.example', '?return_to=%2F%2Fevil',
    '?return_to=%2Fm%2Fx', '?return_to=evil.example', '?return_to=%2F%23evil']) {
    assert.equal(claimDashboardUrl(search), '/m/#status', JSON.stringify(search) + ' is never honoured');
  }
});

// The approval moves a desktop browser
// from /m/claim.html?return_to=%2F to the one-time claim link, and claim.html's dashboardUrl() reads
// return_to from THAT page. Without carrying it, the desktop finished on /m/ instead of /.
test('the approval claim link carries exactly return_to=/ for a desktop entry, and nothing else', () => {
  const claim = 'https://box.example.test/m/claim?claim=c1&secret=s2';
  const carried = new URL(withDesktopReturn(claim, '?return_to=%2F'));
  assert.equal(carried.searchParams.get('return_to'), '/');
  assert.equal(carried.searchParams.get('claim'), 'c1');
  assert.equal(carried.searchParams.get('secret'), 's2');
  assert.equal(carried.origin + carried.pathname, 'https://box.example.test/m/claim');
  for (const search of ['', '?return_to=https://evil.example', '?return_to=//evil', '?return_to=/m/x', '?x=1']) {
    assert.equal(withDesktopReturn(claim, search), claim, `search ${JSON.stringify(search)} carries nothing`);
  }
  assert.equal(withDesktopReturn('', '?return_to=%2F'), '', 'a refused (empty) destination stays refused');
  const recoverySource = fs.readFileSync(path.join(ROOT, 'public', 'm', 'claim-recovery.js'), 'utf8');
  assert.match(recoverySource, /const destination = withDesktopReturn\(sameOriginUrl\(payload\.claim && payload\.claim\.claimUrl\), location\.search\);/);
});
