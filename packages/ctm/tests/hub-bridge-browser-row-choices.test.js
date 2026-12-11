'use strict';

// @test-inputs: ../public/js/machine-pool-hub-bridge.js ../public/js/machine-pool-shared.js ../public/js/machines-view-model.js ../public/js/app/machines-page.js ../public/js/core/owner-asks-inbox.js ../public/index.html ../public/js/index/

// An ORIGIN-LESS browser row
// is the GENERIC gate's ask, so it takes the same four answers as a read/exec row, plus one dim line
// naming what those answers do not cover. (The older rule — one key, `session-hour` — is superseded;
// its toast-wording half is kept below, since the write can still be refused.)
//
//   - a `{tier:'browser', machineId, callerSessionId, op:'mcp.list'}` pending row — no `origin`, so
//     `hubBridgeIsBrowserAsk` says NO, and it renders through the four-button path — offers the four
//     `data-grant` keys in the read/exec order, "1 hour · This session" primary, Deny still there.
//   - that row renders `HUB_BRIDGE_BROWSER_SITES_NOTE` exactly once; a read/exec row and a door row
//     render it never.
//   - a door row (`kind:'browser'` + origin) still renders its own per-origin card, unchanged.
//   - grant_invalid / access_grant_invalid / hub_bridge_error / hub_grant_denied each map — through
//     `hubBridgeErrorText`, declared beside the writer in machine-pool-hub-bridge.js — to a distinct
//     sentence, never "Couldn't grant access — try again", and the Machines page's own grant/deny
//     write SHOWS it, with the raw code still on the toast's `data-code`.
//   - the owner-ask inbox's Allow for a `ref.tier === 'browser'` access ask is already
//     session-scoped with the decide route's TTL default: no `always`, no machine scope sent.
//
// Unit tier: two vm realms built from the SHIPPED classic scripts in public/index.html's own order, and
// the Machines-page harness (DOM stub + fetch recorder). No port, no process, no browser, no clock.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const S = require('./helpers/machines-page-harness');
const inbox = require('../public/js/core/owner-asks-inbox.js');
const M = require('../public/js/machines-view-model.js');
// The same module under Node — the card's own helpers are pure, and this realm HAS `URL`, which
// is what the origin rule parses with (a vm realm without it can only ever answer "not an origin").
const HB = require('../public/js/machine-pool-hub-bridge.js');

const ROOT = path.join(__dirname, '..');
const HUB_BRIDGE_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-pool-hub-bridge.js'), 'utf8');
const SHARED_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-pool-shared.js'), 'utf8');

const MACHINE = 'box-1';
const SESSION = 'beef5678aa';
// The raw-code rule, the same pattern the view model refuses to emit: a visible string never carries a raw code.
const T1_RAW_CODE = /\b[a-z]+(_[a-z0-9]+)+\b/;
// The one sentence the toast test forbids for these four codes (it is `grant_failed`'s).
const GRANT_FALLBACK = "Couldn't grant access — try again";

/** The two classic scripts both pages load, in index.html's own order (hub bridge, then the pool). */
function loadRenderRealm() {
  const ctx = vm.createContext({ console });
  vm.runInContext(HUB_BRIDGE_SRC, ctx, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(SHARED_SRC, ctx, { filename: 'machine-pool-shared.js' });
  return ctx;
}

/** The `data-grant` keys one rendered row carries, in render order. */
function grantKeys(html) {
  return (String(html).match(/data-grant="([^"]+)"/g) || []).map((token) => token.slice('data-grant="'.length, -1));
}

/** The poll row exactly: a browser-TIER ask with no origin (the `mcp.list` poll), NOT a browser ask. */
function browserTierRow(extra) {
  return Object.assign({
    id: 'ask-1', machineId: MACHINE, machineName: 'Box box-1', callerSessionId: SESSION,
    tier: 'browser', op: 'mcp.list', at: S.NOW - 5000,
  }, extra || {});
}

// ── an origin-less browser row takes the same four answers as read/exec ──────────────────

const FOUR_KEYS = ['session-hour', 'machine-hour', 'session-always', 'machine-always'];

test('a tier:browser row with no origin renders all four answers, "1 hour · This session" primary', () => {
  const ctx = loadRenderRealm();
  const row = browserTierRow();
  // The premise: this row is NOT a browser ask (no origin), so it takes the four-button path at all.
  assert.equal(ctx.hubBridgeIsBrowserAsk(row), false, 'no origin — this is the poll row, not a browser card');
  const html = ctx.machinePendingRowHtml(row, {});
  assert.deepEqual(grantKeys(html), FOUR_KEYS, 'the four answers, narrow before broad');
  assert.match(html, /data-hub-bridge="allow" data-grant="session-hour"[^>]*class="hbb-btn hbb-primary"|class="hbb-btn hbb-primary"[^>]*data-grant="session-hour"/,
    'exactly the 1 hour · This session button is primary');
  assert.equal((html.match(/hbb-btn hbb-primary/g) || []).length, 1, 'exactly one primary');
  assert.match(html, /data-hub-bridge="deny"/, 'Deny stays — a deny is a state');
  // The titles name exactly what each answer grants, including the two the server now accepts.
  assert.match(html, /title="Allow this session to use the browser on this computer for 1 hour"/);
  assert.match(html, /title="Allow every session on Box box-1 to use the browser on this computer until revoked"/);
  // The row keeps its own label line and stays a plain row (the per-origin card is for origin asks).
  assert.match(html, /browser · mcp\.list/);
  assert.doesNotMatch(html, /data-browser-ask/);
});

test('the session pane\'s own banner renders the same four answers for a browser row', () => {
  const ctx = loadRenderRealm();
  const html = ctx.hubBridgeBannerHtml(browserTierRow({ id: 'ask-9', op: 'mcp.call', summary: 'call click' }), {});
  assert.deepEqual(grantKeys(html), FOUR_KEYS, 'the banner shares hubBridgeGrantChoicesHtml');
  assert.match(html, /data-hub-bridge="deny"/);
});

test('the sites note renders exactly once on a browser row, and never on a read/exec or door row', () => {
  const ctx = loadRenderRealm();
  const note = ctx.MachinePoolHubBridge.HUB_BRIDGE_BROWSER_SITES_NOTE;
  assert.equal(note, 'Sites in your Chrome still ask one at a time', 'the exported sentence is the spec string');
  const occurrences = (html) => (String(html).match(new RegExp(note.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;

  const browserRow = ctx.machinePendingRowHtml(browserTierRow(), {});
  assert.equal(occurrences(browserRow), 1, 'the browser row says it once');
  assert.match(browserRow, /class="hbb-note" data-grant-sites-note>Sites in your Chrome still ask one at a time<\/span>/,
    'it is the dim note element');
  // The banner carries it too (one builder, two surfaces) — and its OWN foot note is a different line.
  assert.equal(occurrences(ctx.hubBridgeBannerHtml(browserTierRow({ id: 'ask-b' }), {})), 1);

  for (const tier of ['read', 'exec', '']) {
    assert.equal(occurrences(ctx.machinePendingRowHtml(browserTierRow({ id: 'ask-' + tier, tier: tier }), {})), 0,
      tier + ' rows never carry the browser note');
  }
  // A door row renders its own card, and the note is not part of it.
  const door = ctx.machinePendingRowHtml(browserTierRow({
    id: 'ask-origin', kind: 'browser', origin: 'https://shop.example', op: 'chrome.call',
  }), {});
  assert.equal(occurrences(door), 0, 'a door row renders no sites note');
});

test('a browser row WITH an origin still renders the per-origin card, unchanged', () => {
  const ctx = loadRenderRealm();
  const html = ctx.machinePendingRowHtml(browserTierRow({
    id: 'ask-origin', kind: 'browser', origin: 'https://shop.example', op: 'chrome.call',
  }), {});
  assert.match(html, /data-browser-ask="1"/, 'the origin-scoped card is untouched');
  assert.match(html, /data-hub-bridge="browser-allow"/);
  assert.deepEqual(grantKeys(html), [], 'and it never carries a scope×duration button');
});

test('read and exec rows still render all four scope×duration answers', () => {
  const ctx = loadRenderRealm();
  for (const tier of ['read', 'exec']) {
    const html = ctx.machinePendingRowHtml(browserTierRow({ id: 'ask-' + tier, tier: tier, op: 'mcp.call' }), {});
    assert.deepEqual(grantKeys(html), FOUR_KEYS, tier + ' keeps all four answers');
    assert.match(html, /data-grant="machine-always"/, tier + ' still offers the durable machine answer');
    assert.match(html, /data-hub-bridge="deny"/);
    // The banner renders the same four (one helper, two surfaces).
    const banner = ctx.hubBridgeBannerHtml(browserTierRow({ id: 'ask-b-' + tier, tier: tier, op: 'mcp.call' }), {});
    assert.deepEqual(grantKeys(banner), FOUR_KEYS, tier + ' banner keeps all four answers');
  }
  // An unknown/absent tier is unchanged too: the narrowest grant is decided at answer time, not here.
  assert.deepEqual(grantKeys(ctx.machinePendingRowHtml(browserTierRow({ id: 'ask-none', tier: '' }), {})), FOUR_KEYS);
  assert.equal(occurrencesOf(ctx, ''), 0, 'and an unknown tier renders no sites note');
});

/** The spelled-out note's occurrences in a row of `tier` — shared by the sites-note and door-row tests. */
function occurrencesOf(ctx, tier) {
  const note = ctx.MachinePoolHubBridge.HUB_BRIDGE_BROWSER_SITES_NOTE;
  const html = ctx.machinePendingRowHtml(browserTierRow({ id: 'ask-note-' + tier, tier: tier }), {});
  return (String(html).split(note).length - 1);
}

test('hubBridgeGrantGroupsFor: one rule for every row, and it is pure', () => {
  const ctx = loadRenderRealm();
  const api = ctx.MachinePoolHubBridge;
  // `shape` normalizes a realm-local array into a host string, so the vm realm's own Array prototype
  // never decides the assertion (cross-realm deepStrictEqual is reference-equal on the prototype).
  const shape = (groups) => groups.map((group) => group.key + ':' + group.choices.join('+')).join('|');
  const all = 'hour:session-hour+machine-hour|always:session-always+machine-always';
  // The browser filter is gone — a browser row gets the module's own constant back, like any row.
  assert.equal(api.hubBridgeGrantGroupsFor({ tier: 'browser' }), api.HUB_BRIDGE_GRANT_GROUPS);
  assert.equal(shape(api.hubBridgeGrantGroupsFor({ tier: 'browser' })), all);
  assert.equal(api.hubBridgeGrantGroupsFor({ tier: 'read' }), api.HUB_BRIDGE_GRANT_GROUPS);
  assert.equal(api.hubBridgeGrantGroupsFor({}), api.HUB_BRIDGE_GRANT_GROUPS);
  assert.equal(api.hubBridgeGrantGroupsFor(null), api.HUB_BRIDGE_GRANT_GROUPS);
  assert.equal(shape(api.HUB_BRIDGE_GRANT_GROUPS), all, 'the constant itself is untouched');
  // s-5: the one-key browser list is gone; the sites note replaces it.
  assert.equal('HUB_BRIDGE_BROWSER_GRANT_KEYS' in api, false, 'the browser filter constant is removed');
  assert.equal(typeof api.HUB_BRIDGE_BROWSER_SITES_NOTE, 'string');
});

// ── the toast names the reason ─────────────────────────────────────────

test('the four refusal codes each map to their own plain sentence, never the grant fallback', () => {
  const ctx = loadRenderRealm();
  const api = ctx.MachinePoolHubBridge;
  const codes = ['grant_invalid', 'access_grant_invalid', 'hub_bridge_error', 'hub_grant_denied'];
  const texts = codes.map((code) => ctx.hubBridgeErrorText(code));
  assert.equal(new Set(texts).size, codes.length, 'four distinct sentences: ' + JSON.stringify(texts));
  for (let i = 0; i < codes.length; i += 1) {
    const text = texts[i];
    assert.ok(text && text.length > 0, codes[i] + ' has no text');
    assert.notEqual(text, GRANT_FALLBACK, codes[i] + ' must not fall back to the grant sentence');
    assert.doesNotMatch(text, /Technical details/, codes[i] + ' must not fall back to the generic default');
    assert.ok(!T1_RAW_CODE.test(text), codes[i] + ' leaks a raw code: ' + text);
    // The sentence is published with the map too (the module's own readers).
    assert.equal(api.HUB_BRIDGE_ERROR_TEXT[codes[i]], text, codes[i] + ' is on the published map');
  }
  // The compound "<code>: <detail>" shape (lib/api/hub-bridge.js) resolves on its code.
  assert.equal(ctx.hubBridgeErrorText('grant_invalid: a browser grant cannot be machine-scoped'), ctx.hubBridgeErrorText('grant_invalid'));
  assert.equal(ctx.hubBridgeErrorText('hub_bridge_error: EACCES opening the trust file'), ctx.hubBridgeErrorText('hub_bridge_error'));
  // An unknown / absent code is '' — the caller's own fallback decides, and no raw code is emitted here.
  for (const unknown of ['', null, undefined, 'HTTP 500', 'grant_failed', 'machines_unavailable']) {
    assert.equal(ctx.hubBridgeErrorText(unknown), '', 'unknown code ' + JSON.stringify(unknown) + ' belongs to the caller');
  }
  // The sentences live WITH THE WRITER: js/machines-view-model.js is untouched by this change, so three of the
  // four are not in its error map at all, and the fourth (`hub_grant_denied`, the one code it does carry)
  // is worded for a peer-machine refusal rather than the remembered deny — the writer's text wins.
  for (const code of ['grant_invalid', 'access_grant_invalid', 'hub_bridge_error']) {
    assert.match(M.machinesErrorText(code), /Technical details/, code + ' is not in MACHINES_VM_ERROR_TEXT');
  }
  assert.notEqual(M.machinesErrorText('hub_grant_denied'), ctx.hubBridgeErrorText('hub_grant_denied'),
    'the view model\'s own sentence is not the writer\'s');
});

test('the Machines page shows the writer\'s sentence for a refused grant write, raw code on data-code', async () => {
  const ctx = loadRenderRealm();
  // The raw code rides the toast node's `data-code`, never the visible text. The harness's panel
  // answers `querySelector` with null, so its toast node is lent to the page for the length of this test.
  const withToastNode = (client) => {
    const node = client.dom.document.createElement('div');
    client.dom.panel.querySelector = (selector) => (selector === '.machines-page-toast' ? node : null);
    return node;
  };
  for (const code of ['grant_invalid', 'access_grant_invalid', 'hub_bridge_error', 'hub_grant_denied']) {
    const client = S.loadMachinesPage({
      machines: [S.member(MACHINE)],
      grants: { grants: [], pending: [browserTierRow({ tier: 'browser' })] },
    });
    await client.context.showMachinesPanel();
    const node = withToastNode(client);
    // The page's own authenticated request, replaced for this call with the server's refusal.
    client.context.fetch = () => Promise.resolve({
      ok: false, status: 400, json: () => Promise.resolve({ ok: false, error: code }),
    });
    assert.equal(await client.context.machinesPageAccessAllow(MACHINE, 'ask-1', 'session-hour'), false);
    const shown = client.toasts[client.toasts.length - 1];
    assert.equal(shown, ctx.hubBridgeErrorText(code), 'the toast repeats the writer\'s reason for ' + code);
    assert.notEqual(shown, GRANT_FALLBACK, 'never the generic fallback');
    assert.ok(!T1_RAW_CODE.test(shown), 'the visible sentence carries no raw code');
    assert.equal(node.textContent, shown, 'and the visible text IS that sentence');
    assert.equal(node.attributes['data-code'], code, 'the raw code rides data-code');
  }
  // The thrown-fetch path words the same way (the error's own message is the code).
  const thrown = S.loadMachinesPage({
    machines: [S.member(MACHINE)], grants: { grants: [], pending: [browserTierRow({ tier: 'browser' })] },
  });
  await thrown.context.showMachinesPanel();
  const thrownNode = withToastNode(thrown);
  thrown.context.fetch = () => Promise.reject(new Error('hub_bridge_error'));
  assert.equal(await thrown.context.machinesPageAccessAllow(MACHINE, 'ask-1', 'session-hour'), false);
  assert.equal(thrown.toasts[thrown.toasts.length - 1], ctx.hubBridgeErrorText('hub_bridge_error'));
  assert.equal(thrownNode.attributes['data-code'], 'hub_bridge_error');
  // The deny write shares the wording (the remembered deny is what comes back on the next attempt).
  const denied = S.loadMachinesPage({
    machines: [S.member(MACHINE)], grants: { grants: [], pending: [browserTierRow({ tier: 'browser' })] },
  });
  await denied.context.showMachinesPanel();
  const deniedNode = withToastNode(denied);
  denied.context.fetch = () => Promise.resolve({
    ok: false, status: 403, json: () => Promise.resolve({ ok: false, error: 'hub_grant_denied' }),
  });
  assert.equal(await denied.context.machinesPageAccessDeny('ask-1'), false);
  assert.equal(denied.toasts[denied.toasts.length - 1], ctx.hubBridgeErrorText('hub_grant_denied'), 'deny says it too');
  assert.equal(deniedNode.attributes['data-code'], 'hub_grant_denied');
});

// ── The inbox's own Allow is already session-scoped, with the decide route's TTL ───────

function fakeEl(tag) {
  const el = {
    tagName: tag, className: '', hidden: false, innerHTML: '', attrs: {}, handlers: [], children: [],
    setAttribute(name, value) { el.attrs[name] = value; },
    getAttribute(name) { return name in el.attrs ? el.attrs[name] : null; },
    appendChild(child) { el.children.push(child); return child; },
    addEventListener(type, fn) { el.handlers.push({ type, fn }); },
    closest() { return null; },
    fire(type, event) { for (const handler of el.handlers) if (handler.type === type) handler.fn(event); },
  };
  return el;
}

test('the inbox Allow for a browser access ask is already session-scoped (no always, no "*")', async () => {
  // The ask lib/owner-asks.js `accessAsks` frames for a browser pending row, and the button the inbox
  // renders for it — the mounted path, not a hand-built request.
  const ask = {
    id: 'access:ask-1', kind: 'access', machine: MACHINE, machineName: 'Box box-1', sessionId: '',
    sessionLabel: '', title: 'browser: mcp.list', detail: 'mcp.list', createdAt: S.NOW - 5000,
    expiresAt: null, actions: ['allow', 'deny', 'open'],
    ref: { pendingId: 'ask-1', tier: 'browser', callerMachine: MACHINE, callerSessionId: SESSION },
  };
  const merged = {
    at: S.NOW,
    machines: [{ machine: MACHINE, machineName: 'Box box-1', stale: false, derived: false, bootId: 'b1', seq: 1 }],
    asks: [ask],
  };
  const posted = [];
  const fetchImpl = async (url, options) => {
    posted.push({ url: String(url), body: JSON.parse(String((options && options.body) || '{}')) });
    return { ok: true, status: 200, json: async () => ({ ok: true, state: 'resolved' }) };
  };
  const panel = fakeEl('div');
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, getMerged: () => merged, notify: () => {},
    isViewing: () => false, fetchImpl: fetchImpl,
  });
  mount.sync();
  assert.match(panel.innerHTML, /data-owner-ask-decision="allow"/, 'the access item offers Allow here');

  // Click it exactly as the panel does: one `data-owner-ask-decision` button carries machine + id.
  const button = { disabled: false, getAttribute: (name) => ({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': MACHINE, 'data-owner-ask-id': 'access:ask-1',
  })[name] || null };
  const event = {
    target: { closest: (selector) => (selector === '[data-owner-ask-decision]' ? button : null) },
    preventDefault() {},
  };
  panel.fire('click', event);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(posted.length, 1, 'one POST for the answer');
  assert.equal(posted[0].url, inbox.OWNER_ASK_DECIDE_URL);
  assert.deepEqual(posted[0].body, { machine: MACHINE, id: 'access:ask-1', decision: 'allow' },
    'the inbox sends the decision only — the server takes the session from the ask, with its own 1 h TTL');
  assert.ok(!('always' in posted[0].body), 'no durable answer is ever sent');
  assert.ok(!JSON.stringify(posted[0].body).includes('*'), 'and no machine-scope sentinel');
});

// ── the card's own controls ─────────────────────────────────────
// The card's own controls: a 2-way duration segment whose selection IS the posted value, a warning that
// ships hidden behind its checkbox, and a manual card whose session control is a <select> — never a
// typed id — with the server's origin rule mirrored on the card.

test('the duration is the 2-way segment, and the SELECTED segment is the value it reports', () => {
  assert.deepEqual(
    HB.HUB_BRIDGE_BROWSER_TTL_CHOICES.map((choice) => [choice.value, choice.label]),
    [[3600, '1 hour'], [28800, '8 hours']],
    'exactly two durations, 1 hour first, no 30-minute and no 2-hour choice',
  );
  const buttons = HB.hubBridgeBrowserTtlSegHtml({}).match(/<button[^>]*>/g) || [];
  assert.equal(buttons.length, 2, 'one button per duration');
  const checked = buttons.filter((tag) => /aria-checked="true"/.test(tag));
  assert.equal(checked.length, 1, 'exactly one is selected');
  assert.match(checked[0], /data-browser-ttl="3600"/, '"1 hour" is the default');
  for (const tag of buttons) assert.match(tag, /value="\d+"/, 'each button carries its own value');
});

test('the developer warning ships HIDDEN, beside the checkbox the binder toggles', () => {
  const html = HB.machineBrowserPendingRowHtml({
    id: 'ask-1', kind: 'browser', machineId: MACHINE, callerSessionId: SESSION,
    origin: 'https://shop.example', op: 'click', toolTier: 'act',
  }, {});
  assert.match(html, /<input type="checkbox" data-browser-developer>/, 'the developer checkbox is in More options');
  assert.match(html, /data-browser-developer-warning hidden/, 'and its warning renders hidden');
  assert.match(html, /Developer mode/, 'with its label');
  // The developer fields live behind the ONE disclosure, and the warning is inside it.
  assert.match(html.slice(html.indexOf('<details')), /data-browser-developer-warning hidden/, 'the warning is inside More options');
  assert.match(html, /<summary>More options<\/summary>/, '…which is the card’s only disclosure');
});

test('the headline is the sentence and the identity line names the box, the lead and the id', () => {
  // The row a box ask carries — a title, the lead that dispatched it, the machine.
  const html = HB.machineBrowserPendingRowHtml({
    id: 'ask-ident', kind: 'browser', machineId: MACHINE, callerSessionId: SESSION,
    machineName: 'example-box', sessionTitle: 'Fix login test', leadTitle: 'Chrome door',
    leadSessionId: 'lead-session-6b', origin: 'https://cms.example', op: 'click', toolTier: 'act',
  }, {});
  assert.match(html, /<b>Fix login test<\/b> wants to <b>click and type on cms\.example<\/b>/, 'title · verb · host');
  assert.match(html, /example-box · worker of <b>Chrome door<\/b> · <code>beef5678<\/code>/, 'machine · lead · short id');
  // No agent on the row ⇒ no agent segment (never an empty "· ·").
  assert.doesNotMatch(html, /hbb-browser-who"> · /, 'an absent agent leaves no empty segment');
  // The untitled fallback: `session <short id>`, and "worker of" is dropped rather than printed empty.
  const bare = HB.machineBrowserPendingRowHtml({
    id: 'ask-bare', kind: 'browser', machineId: MACHINE, callerSessionId: SESSION,
    origin: 'https://cms.example', op: 'click', toolTier: 'act',
  }, {});
  assert.match(bare, /<b>session beef5678<\/b> wants to <b>click and type on cms\.example<\/b>/, 'the title falls back to the short id');
  assert.doesNotMatch(bare, /worker of/, 'the identity line drops "worker of" with no lead');
});

test('the manual card\'s session control is a <select>, and no text input is ever a session id', () => {
  // The brief's grep, as an assertion: the pattern exists NOWHERE in the shipping module.
  assert.doesNotMatch(HUB_BRIDGE_SRC, /<input[^>]*data-browser-session/,
    'no `input` (of any type) ever carries data-browser-session');
  assert.doesNotMatch(HUB_BRIDGE_SRC, /data-browser-session[^>]*type="text"/,
    'and the session field is never re-typed as a text input');
  const html = HB.machineBrowserNewCardHtml(MACHINE, {});
  assert.match(html, /<select data-browser-session aria-label="Session">/, 'the session control is a <select>');
  assert.match(html, /<option value=""[^>]*>Loading sessions…<\/option>/, 'it starts on the loading state');
  assert.match(html, /<input type="text" class="hbb-origin-input" data-browser-origin/, 'the origin field is still typeable');
  // The entry point is a text-style link with its own host, not a full-width action bar.
  const add = HB.machineBrowserAddHtml(MACHINE, {});
  assert.match(add, /class="hbb-browser-link"[^>]*data-hub-bridge="browser-add"|data-hub-bridge="browser-add"[^>]*class="hbb-browser-link"/,
    'the entry point is a link');
  assert.match(add, /data-machine-id="box-1"/, 'and it names its machine');
  assert.match(add, /<div class="hbb-browser-host" data-browser-host hidden>/, 'with the host its click fills');
});

test('the card mirrors the server\'s origin rule — an exact http(s) origin, no path/query/hash', () => {
  for (const good of ['https://cms.example', 'http://cms.example', 'https://cms.example:8443', 'http://localhost:3000']) {
    assert.equal(HB.hubBridgeBrowserOriginError(good), '', good + ' is an origin');
  }
  for (const bad of ['', '   ', 'cms.example', 'ftp://cms.example', 'file:///etc/passwd', 'https://cms.example/import',
    'https://cms.example/?a=1', 'https://cms.example/#frag', 'https://']) {
    assert.notEqual(HB.hubBridgeBrowserOriginError(bad), '', JSON.stringify(bad) + ' is not an origin');
  }
  // The card's own list check: an empty list is its own sentence, a bad one is named.
  assert.match(HB.hubBridgeBrowserOriginsError([]), /Enter the site/);
  assert.match(HB.hubBridgeBrowserOriginsError(['https://cms.example/import']), /no path or query/);
  assert.equal(HB.hubBridgeBrowserOriginsError(['https://cms.example', 'https://other.example']), '');
});
