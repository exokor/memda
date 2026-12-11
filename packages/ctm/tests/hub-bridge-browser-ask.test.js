'use strict';

// The two server-side halves of the owner UX — the pending BROWSER ask a refused door call records,
// and the Machines page's own read of this machine's Chrome enablement.
//
//   An executor refusal for `chrome_origin_required` / `chrome_grant_required` records ONE
//                pending browser ask per (machine, session, origin) — a second refusal reuses it, the
//                refusal carries its `pendingId`, and the row is in the SAME list the Machines banner
//                reads.
//   The ask expires on the injected clock, and granting the origin it names clears it
//                while an ask for a DIFFERENT origin stays open.
//   GET /api/hub-bridge/chrome-status answers this machine's own chromeStatus with
//                `chromeHost`, is a read like its `/trust` neighbour (user principal, no peerControl),
//                and is answered by the injected probe (so it is testable with no Chrome at all).
//
// Everything is driven directly: a temp data dir, an injected clock, a stub MCP client. No server, no
// port, no child process, no Chrome.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const access = require('../lib/hub-bridge-access');
// The door's OWN server constant (`SERVER`) is what the dispatcher's exemption names,
// and `policy.classifyTool` is what the ask row's `toolTier` is asserted against — never a literal.
const { createChromeExecutor, SERVER: DOOR_SERVER } = require('../lib/chrome-door/executor');
const policy = require('../lib/chrome-door/policy');
const hubBridgeApi = require('../lib/api/hub-bridge');
const hubBridge = require('../lib/hub-bridge');
const { registerMcpOps } = require('../lib/hub-bridge-ops');
const browserAccess = require('../lib/hub-bridge-browser-access');
const { getHttpAuthRule } = require('../lib/auth-rules');

const MACHINE = 'chrome-host-instance';
const SESSION = 'lead-session-1';
const LEAD = 'lead-session-1';
const WORKER = 'worker-session-1';

const PAGE_ID = 2;
const PAGE_ORIGIN = 'https://shop.example';
const PAGE_URL = `${PAGE_ORIGIN}/cart`;

let tmpRoot = '';
let clock = 1_000_000;
let uuidSeq = 0;
let broadcasts = [];

function deps(overrides = {}) {
  return {
    dataDir: tmpRoot,
    now: () => clock,
    randomUUID: () => `ask-${++uuidSeq}`,
    broadcast: (frame) => broadcasts.push(frame),
    ...overrides,
  };
}

// ── a stub chrome-devtools client: `list_pages` is the only tool the door reads before deciding ──

function makeMcp({ toolResult = { content: [{ type: 'text', text: 'clicked' }] } } = {}) {
  // The pages the door learns from its own `list_pages`. `new_page` moves the world
  // on, exactly as a real client would: the door then owns that page.
  const state = { pages: [{ pageId: PAGE_ID, title: 'Cart', url: PAGE_URL }], nextId: 3 };
  return {
    state,
    async listTools() {
      return [{ name: 'click', description: '', inputSchema: {} }];
    },
    async callToolRaw(_server, tool, args) {
      if (tool === 'list_pages') {
        const text = state.pages.map((page) => `${page.pageId}: ${page.title} (${page.url})`).join('\n');
        return { content: [{ type: 'text', text: `## Pages\n${text}` }] };
      }
      if (tool === 'new_page') {
        const id = state.nextId++;
        // Only the NEW page is [selected]: the door reads its id off that marker,
        // so two sessions opening pages must not each leave a stale selected row behind.
        state.pages = state.pages.map((page) => ({ ...page, selected: false }))
          .concat([{ pageId: id, title: 'New', url: String((args && args.url) || PAGE_URL), selected: true }]);
        // The package answers `new_page` with the page LISTING, the new row marked [selected] (its real
        // shape) — which is how the door learns the id it now owns.
        const text = state.pages.map((page) => `${page.pageId}: ${page.title} (${page.url})${page.selected ? ' [selected]' : ''}`).join('\n');
        return { content: [{ type: 'text', text: `## Pages\n${text}` }] };
      }
      return toolResult;
    },
  };
}

function makeExecutor({ mcp, status = null } = {}) {
  return createChromeExecutor({
    mcp: mcp || makeMcp(),
    access,
    dataDir: tmpRoot,
    isHost: () => true,
    status: status || undefined,
    now: () => clock,
  });
}

/** A live browser grant for SESSION that owns PAGE_ID — the ask below is about an UNGRANTED origin. */
async function grantForSession({ origins = ['https://other.example'], session = SESSION } = {}) {
  return access.grantGrants({
    machineId: MACHINE,
    callerSessionId: session,
    tier: 'browser',
    ttlSec: 3600,
    mode: 'act',
    origins,
  });
}

test.beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-ask-'));
  clock = 1_000_000;
  // Never reset: two asks in two tests must never share an id, exactly as a real randomUUID would not.
  broadcasts = [];
  // The store is a process singleton: drop its grants and asks before each case, exactly as
  // tests/hub-bridge-access.test.js does.
  access.configure(deps());
  access._resetForTests();
  access.configure(deps());
});

test.afterEach(() => {
  access.configure(deps());
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ── the store ────────────────────────────────────────────────────────────────────────────────────

test('a browser ask is one row per (machine, session, origin) and is in the shared pending list', () => {
  const first = access.requestBrowserPending({
    machineId: MACHINE, callerSessionId: SESSION, origin: PAGE_ORIGIN, tool: 'click', leadSessionId: LEAD,
  });
  const again = access.requestBrowserPending({
    machineId: MACHINE, callerSessionId: SESSION, origin: PAGE_ORIGIN, tool: 'navigate_page',
  });
  assert.ok(first && first.id, 'the ask was recorded');
  assert.equal(again.id, first.id, 'the same (session, origin) reuses the open ask');
  assert.equal(broadcasts.length, 1, 'only the FIRST ask broadcasts a frame');

  const other = access.requestBrowserPending({ machineId: MACHINE, callerSessionId: SESSION, origin: 'https://other.example', tool: 'click' });
  assert.notEqual(other.id, first.id, 'a different origin is a different decision');

  const rows = access.listPending({ machineId: MACHINE });
  assert.equal(rows.length, 2);
  const row = rows.find((entry) => entry.origin === PAGE_ORIGIN);
  assert.equal(row.kind, 'browser');
  assert.equal(row.tier, 'browser');
  assert.equal(row.callerSessionId, SESSION);
  assert.equal(row.leadSessionId, LEAD);
  assert.ok(row.expiresAt > clock, 'the ask carries a TTL');
});

test('a browser ask expires on the injected clock and is then re-created with a new id', () => {
  const first = access.requestBrowserPending({ machineId: MACHINE, callerSessionId: SESSION, origin: PAGE_ORIGIN, tool: 'click' });
  clock += (access.BROWSER_PENDING_TTL_SEC + 1) * 1000;
  assert.deepEqual(access.listPending({ machineId: MACHINE }), [], 'an expired ask is not listed');
  const second = access.requestBrowserPending({ machineId: MACHINE, callerSessionId: SESSION, origin: PAGE_ORIGIN, tool: 'click' });
  assert.notEqual(second.id, first.id, 'the fresh ask is a new row');
});

test('deny clears the ask and releases its de-dupe slot', () => {
  const first = access.requestBrowserPending({ machineId: MACHINE, callerSessionId: SESSION, origin: PAGE_ORIGIN, tool: 'click' });
  assert.equal(access.denyPending(first.id), true);
  assert.deepEqual(access.listPending({ machineId: MACHINE }), []);
  const second = access.requestBrowserPending({ machineId: MACHINE, callerSessionId: SESSION, origin: PAGE_ORIGIN, tool: 'click' });
  assert.notEqual(second.id, first.id);
});

test('a browser grant clears the asks for the origins it granted and leaves the others open', async () => {
  access.requestBrowserPending({ machineId: MACHINE, callerSessionId: SESSION, origin: 'https://a.example', tool: 'click' });
  access.requestBrowserPending({ machineId: MACHINE, callerSessionId: SESSION, origin: 'https://b.example', tool: 'click' });
  await access.grantGrants({
    machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', ttlSec: 600, mode: 'act', origins: ['https://a.example'],
  });
  const rows = access.listPending({ machineId: MACHINE });
  assert.equal(rows.length, 1, 'only the granted origin is answered');
  assert.equal(rows[0].origin, 'https://b.example');
});

// ── the executor records the ask ────────────────────────────────────────────────────────────────

test('chrome_origin_required records a browser ask and rides the refusal', async () => {
  // The grant covers the origin the page was OPENED on; the refusal below is the page having drifted.
  await grantForSession({ origins: [PAGE_ORIGIN] });
  const mcp = makeMcp();
  const executor = makeExecutor({ mcp });
  // Open a page the session owns, on a url the grant covers — then the page DRIFTS (a redirect).
  const opened = await executor.call({ machineId: MACHINE, callerSessionId: SESSION, tool: 'new_page', args: { url: `${PAGE_ORIGIN}/cart` } });
  assert.equal(opened.ok, true, `new_page on a granted origin: ${JSON.stringify(opened)}`);
  mcp.state.pages[1].url = 'https://drifted.example/checkout';
  const outcome = await executor.call({ machineId: MACHINE, callerSessionId: SESSION, tool: 'click', args: { pageId: mcp.state.pages[1].pageId } });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'chrome_origin_required');
  assert.equal(outcome.error.origin, 'https://drifted.example');
  assert.ok(outcome.error.pendingId, 'the refusal names the pending ask');

  const rows = access.listPending({ machineId: MACHINE });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, outcome.error.pendingId);
  assert.equal(rows[0].origin, 'https://drifted.example');
  assert.equal(rows[0].op, 'click');
});

test('a worker refusal names the worker as the asker and its lead on the row', async () => {
  await access.grantGrants({
    machineId: MACHINE, callerSessionId: WORKER, tier: 'browser', ttlSec: 600, mode: 'act',
    origins: ['https://allowed.example'], leadSessionId: LEAD,
  });
  const mcp = makeMcp();
  const executor = makeExecutor({ mcp });
  const opened = await executor.call({ machineId: MACHINE, callerSessionId: WORKER, tool: 'new_page', args: { url: 'https://allowed.example/start' } });
  assert.equal(opened.ok, true, `the worker opens a granted page: ${JSON.stringify(opened)}`);
  const pageId = mcp.state.pages[mcp.state.pages.length - 1].pageId;
  const outcome = await executor.call({ machineId: MACHINE, callerSessionId: WORKER, tool: 'navigate_page', args: { pageId, type: 'url', url: PAGE_URL } });
  assert.equal(outcome.error.code, 'chrome_origin_required');
  const row = access.listPending({ machineId: MACHINE })[0];
  assert.equal(row.callerSessionId, WORKER);
  assert.equal(row.leadSessionId, LEAD, 'the card can say whose tab owns it');
});

test('chrome_grant_required records the ask from the URL the call was about', async () => {
  const executor = makeExecutor();
  const outcome = await executor.call({
    machineId: MACHINE, callerSessionId: SESSION, tool: 'new_page', args: { url: 'https://registrar.example/whois' },
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'chrome_grant_required');
  const rows = access.listPending({ machineId: MACHINE });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].origin, 'https://registrar.example');
  assert.equal(outcome.error.pendingId, rows[0].id);
});

test('after the owner answers the ask, the SAME call passes', async () => {
  await grantForSession();
  const executor = makeExecutor();
  const call = { machineId: MACHINE, callerSessionId: SESSION, tool: 'new_page', args: { url: 'https://cms.example/import' } };
  const refused = await executor.call(call);
  assert.equal(refused.error.code, 'chrome_origin_required');
  // The owner approves exactly the origin the refusal named (what the grant card posts).
  await access.grantGrants({
    machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', ttlSec: 1800, mode: 'act',
    origins: [refused.error.origin],
  });
  const retried = await executor.call(call);
  assert.equal(retried.ok, true, `the retried call passes: ${JSON.stringify(retried)}`);
  assert.deepEqual(access.listPending({ machineId: MACHINE }), [], 'the answered ask is cleared');
});

test('a refusal the owner cannot answer records no ask', async () => {
  await grantForSession();
  const executor = makeExecutor();
  // A name outside the frozen tool table is a different refusal class entirely — not an origin ask,
  // and not something a grant card can answer.
  const outcome = await executor.call({ machineId: MACHINE, callerSessionId: SESSION, tool: 'screencast_start', args: {} });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'chrome_tool_refused');
  assert.deepEqual(access.listPending({ machineId: MACHINE }), []);
});

// ── fix-up: a worker's ask is answered AT ITS LEAD and the worker is re-derived ────────
//
// A delegated worker's browser access is ALWAYS derived from its lead's, and that derivation happened
// once at worker start. So an approval that only grants the LEAD used to leave the asking worker
// refused — the fix-up re-derives the asking worker's grant from the lead's NEW one, server-side.
// The narrower behaviour is deliberate: a different worker of the same lead that never asked stays
// refused for that origin until its own ask is answered (or its lead re-delegates it).

test('approving a worker\'s ask at its lead re-derives THAT worker\'s grant, so its retry passes', async () => {
  const other = 'worker-session-2';
  const drifted = 'https://drifted.example';
  // The lead holds Chrome on the origin the page was OPENED on; both workers derive from it.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: LEAD, tier: 'browser', ttlSec: 3600, mode: 'act', origins: [PAGE_ORIGIN] });
  for (const worker of [WORKER, other]) {
    const derived = await access.grantDerived({ machineId: MACHINE, leadSessionId: LEAD, workerSessionId: worker, origins: [PAGE_ORIGIN], mode: 'act', ttlSec: 600 });
    assert.equal(derived.ok, true, `${worker} derives from the lead: ${JSON.stringify(derived)}`);
  }

  const mcp = makeMcp();
  const executor = makeExecutor({ mcp });
  const openDrifted = async (session) => {
    const opened = await executor.call({ machineId: MACHINE, callerSessionId: session, tool: 'new_page', args: { url: `${PAGE_ORIGIN}/cart` } });
    assert.equal(opened.ok, true, `${session} opens a granted page: ${JSON.stringify(opened)}`);
    const page = mcp.state.pages[mcp.state.pages.length - 1];
    page.url = `${drifted}/checkout`; // the redirect: the page is now cross-origin
    return page.pageId;
  };
  const workerPage = await openDrifted(WORKER);
  const otherPage = await openDrifted(other);

  const refused = await executor.call({ machineId: MACHINE, callerSessionId: WORKER, tool: 'click', args: { pageId: workerPage } });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'chrome_origin_required');
  assert.equal(refused.error.origin, drifted);
  const ask = access.listPending({ machineId: MACHINE }).find((row) => row.callerSessionId === WORKER);
  assert.ok(ask, 'the worker\'s ask is open');
  assert.equal(ask.leadSessionId, LEAD, 'the ask names the lead that owns the tab');

  // The owner approves AT THE LEAD, with the origin the refusal named (what the grant card posts).
  await access.grantGrants({ machineId: MACHINE, callerSessionId: LEAD, tier: 'browser', ttlSec: 1800, mode: 'act', origins: [PAGE_ORIGIN, drifted] });

  const leadGrant = access.browserGrantFor(MACHINE, LEAD);
  assert.ok(leadGrant && leadGrant.origins.includes(drifted), 'the lead holds the approved origin');
  const workerGrant = access.browserGrantFor(MACHINE, WORKER);
  assert.ok(workerGrant, 'the asking worker was re-derived, not left behind');
  assert.ok(workerGrant.origins.includes(drifted), `the worker's re-derived origins: ${JSON.stringify(workerGrant.origins)}`);
  assert.equal(workerGrant.leadSessionId, LEAD, 'the derivation still names the lead');
  assert.equal(workerGrant.mode, 'act');
  assert.equal(workerGrant.developer, false, 'the derivation cannot widen past the lead');

  const retried = await executor.call({ machineId: MACHINE, callerSessionId: WORKER, tool: 'click', args: { pageId: workerPage } });
  assert.equal(retried.ok, true, `the worker's retry passes: ${JSON.stringify(retried)}`);
  assert.deepEqual(
    access.listPending({ machineId: MACHINE }).filter((row) => row.callerSessionId === WORKER),
    [],
    'the answered ask is cleared',
  );

  // Documented narrower behaviour: a worker that never asked is NOT swept up by its lead's approval.
  const otherRefused = await executor.call({ machineId: MACHINE, callerSessionId: other, tool: 'click', args: { pageId: otherPage } });
  assert.equal(otherRefused.ok, false, 'a worker that never asked stays refused');
  assert.equal(otherRefused.error.code, 'chrome_origin_required');
  assert.equal(otherRefused.error.origin, drifted);
  const otherGrant = access.browserGrantFor(MACHINE, other);
  assert.ok(otherGrant && !otherGrant.origins.includes(drifted), 'its own derivation is unchanged');
});

test('a lead approving its OWN ask derives nothing and still clears its row', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: LEAD, tier: 'browser', ttlSec: 3600, mode: 'act', origins: [PAGE_ORIGIN] });
  const mcp = makeMcp();
  const executor = makeExecutor({ mcp });
  const opened = await executor.call({ machineId: MACHINE, callerSessionId: LEAD, tool: 'new_page', args: { url: `${PAGE_ORIGIN}/cart` } });
  assert.equal(opened.ok, true);
  const page = mcp.state.pages[mcp.state.pages.length - 1];
  page.url = 'https://drifted.example/checkout';
  const refused = await executor.call({ machineId: MACHINE, callerSessionId: LEAD, tool: 'click', args: { pageId: page.pageId } });
  assert.equal(refused.error.code, 'chrome_origin_required');
  await access.grantGrants({ machineId: MACHINE, callerSessionId: LEAD, tier: 'browser', ttlSec: 600, mode: 'act', origins: [PAGE_ORIGIN, 'https://drifted.example'] });
  assert.deepEqual(access.listPending({ machineId: MACHINE }), [], 'the lead\'s own ask is cleared');
  assert.equal(access.browserGrantFor(MACHINE, WORKER), null, 'no worker was invented by the approval');
});

// ── An approval MERGES into the grant, it never replaces it ───────────────────
//
// The card posts only the origins it SHOWS. Approving a worker's ask at the lead therefore used to
// store exactly that list on the lead's row, dropping the origins the lead was already using — the
// lead's next call on its own tab was refused. The store now unions the session's live origins with
// the ones the grant names, in the grant path, so every caller (the card, "Add browser access", the
// worker re-derivation) gets the merged grant.

test('approving a worker\'s ask merges into the lead\'s grant — the lead keeps its own origin', async () => {
  const leadOrigin = 'https://example.com';
  const workerOrigin = 'https://wikipedia.org';
  // The lead holds example.com; the worker derives from it, so it can open pages there.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: LEAD, tier: 'browser', ttlSec: 3600, mode: 'act', origins: [leadOrigin] });
  const derived = await access.grantDerived({
    machineId: MACHINE, leadSessionId: LEAD, workerSessionId: WORKER, origins: [leadOrigin], mode: 'act', ttlSec: 600,
  });
  assert.equal(derived.ok, true, `the worker derives from the lead: ${JSON.stringify(derived)}`);

  const mcp = makeMcp();
  const executor = makeExecutor({ mcp });
  // The lead opens a page on ITS own origin — the call that must still pass after the approval.
  const leadOpened = await executor.call({ machineId: MACHINE, callerSessionId: LEAD, tool: 'new_page', args: { url: `${leadOrigin}/` } });
  assert.equal(leadOpened.ok, true, `the lead opens its own origin: ${JSON.stringify(leadOpened)}`);
  const leadPage = mcp.state.pages[mcp.state.pages.length - 1].pageId;

  // The worker asks for wikipedia: a real refusal, which records the ask the card renders.
  const asked = await executor.call({ machineId: MACHINE, callerSessionId: WORKER, tool: 'new_page', args: { url: `${workerOrigin}/wiki` } });
  assert.equal(asked.ok, false, 'wikipedia is outside the worker\'s derived grant');
  assert.equal(asked.error.code, 'chrome_origin_required');
  assert.equal(asked.error.origin, workerOrigin);
  const ask = access.listPending({ machineId: MACHINE }).find((row) => row.callerSessionId === WORKER);
  assert.ok(ask, 'the worker\'s ask is open');
  assert.equal(ask.origin, workerOrigin);
  assert.equal(ask.leadSessionId, LEAD, 'the ask names the lead whose tab answers it');

  // The owner approves AT THE LEAD with exactly what the card posts: the ask's origin, and nothing else.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: LEAD, tier: 'browser', ttlSec: 1800, mode: 'act', origins: [workerOrigin] });

  const leadGrant = access.browserGrantFor(MACHINE, LEAD);
  assert.deepEqual(leadGrant.origins, [leadOrigin, workerOrigin], `the lead's grant is the union, not the card's list: ${JSON.stringify(leadGrant.origins)}`);
  const workerGrant = access.browserGrantFor(MACHINE, WORKER);
  assert.deepEqual(workerGrant.origins, [leadOrigin, workerOrigin], `the worker was re-derived: ${JSON.stringify(workerGrant.origins)}`);
  assert.equal(workerGrant.leadSessionId, LEAD, 'the derived link is intact');

  // …and BOTH sessions' calls now pass: the lead on its own example.com page, the worker on wikipedia.
  const leadRetried = await executor.call({ machineId: MACHINE, callerSessionId: LEAD, tool: 'click', args: { pageId: leadPage } });
  assert.equal(leadRetried.ok, true, `the lead's example.com call still passes: ${JSON.stringify(leadRetried)}`);
  const workerRetried = await executor.call({ machineId: MACHINE, callerSessionId: WORKER, tool: 'new_page', args: { url: `${workerOrigin}/wiki` } });
  assert.equal(workerRetried.ok, true, `the worker's wikipedia retry passes: ${JSON.stringify(workerRetried)}`);
  assert.deepEqual(access.listPending({ machineId: MACHINE }), [], 'the answered ask is cleared');
});

test('a second approval never shortens a live grant and a repeated origin is stored once', async () => {
  const first = 'https://example.com';
  const second = 'https://wikipedia.org';
  await access.grantGrants({ machineId: MACHINE, callerSessionId: LEAD, tier: 'browser', ttlSec: 7200, mode: 'act', origins: [first] });
  const before = access.browserGrantFor(MACHINE, LEAD);
  // A later approval for ANOTHER origin, with the card's shortest duration: the union widens the
  // origins, and the expiry stays the later of the two (the documented choice — an approval never
  // shortens a grant the session already holds).
  const posted = await access.grantGrants({ machineId: MACHINE, callerSessionId: LEAD, tier: 'browser', ttlSec: 1800, mode: 'act', origins: [second, second] });
  const after = access.browserGrantFor(MACHINE, LEAD);
  assert.deepEqual(after.origins, [first, second], 'the merge is ordered (what it had, then what is new) and de-duplicated');
  assert.equal(after.expiresAt, before.expiresAt, 'the card\'s shorter duration did not truncate the live grant');
  assert.equal(posted.expiresAt, before.expiresAt, 'and the answer reports that expiry');
  assert.equal(posted.ttlSec, 7200, 'ttlSec agrees with the expiry it reports');
  // A card that names a LONGER duration still wins: the later expiry is the one kept.
  const longer = await access.grantGrants({ machineId: MACHINE, callerSessionId: LEAD, tier: 'browser', ttlSec: 28800, mode: 'act', origins: [first] });
  assert.equal(longer.expiresAt, clock + 28800 * 1000, 'a longer approval extends the grant');
  assert.equal(access.browserGrantFor(MACHINE, LEAD).expiresAt, longer.expiresAt);
});

// ── the Machines page's own chrome-status read ───────────────────────────────────────────────────

function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; return this; },
    end(payload) { this.status = this.status || 200; this.body = payload ? JSON.parse(payload) : null; return this; },
  };
}

test('GET /api/hub-bridge/chrome-status answers this machine\'s own verdict', async () => {
  hubBridgeApi.configure({
    chromeStatus: () => Promise.resolve({ userEnabled: false, port: null, listening: false, userDataDir: '/tmp/profile' }),
    isChromeHost: () => true,
  });
  const res = fakeRes();
  await hubBridgeApi.handleChromeStatus({}, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.chromeHost, true);
  assert.deepEqual(res.body.status, { userEnabled: false, port: null, listening: false, userDataDir: '/tmp/profile' });
  hubBridgeApi.configure({ chromeStatus: null, isChromeHost: null });
});

test('a probe that faults is DATA with HTTP 200, never a transport error', async () => {
  hubBridgeApi.configure({
    chromeStatus: () => { throw new Error('lsof missing'); },
    isChromeHost: () => false,
  });
  const res = fakeRes();
  await hubBridgeApi.handleChromeStatus({}, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error.code, 'chrome_status_failed');
  hubBridgeApi.configure({ chromeStatus: null, isChromeHost: null });
});

test('the chrome-status row is a user-principal read (admin scope, no peerControl)', () => {
  const rule = getHttpAuthRule('GET', '/api/hub-bridge/chrome-status');
  assert.ok(rule, 'the route has an auth row (a route without one fails the matrix test)');
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.mutation, false);
  assert.notEqual(rule.peerControl, true, 'a box peer bearer can never read the owner\'s Chrome state');
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
//
// THE INCIDENT. A BOX session's `mcp.call {server:'chrome-devtools', tool:'new_page'}` framed
// to the hub with no grant produced a pending row `{tier:'browser', kind:undefined, origin:undefined,
// op:'mcp.call'}` — a card the owner could not answer, because `mcp.call` is tier `browser` and the
// dispatcher's gate asked for a decision BEFORE the op ran. The door's own rich ask (one row per
// (session, origin), naming the TOOL and its tier) only ever ran for a caller the gate let through.
//
// This answers it by moving the ASK, never the decision: for the chrome-door server and nothing else,
// the gate proves IDENTITY (is this caller allowed to run anything at all?) and the executor owns the
// ask. A call with no origin grant is still refused — by the door, with the origin the owner must
// approve. Every other op (and every other MCP server) keeps today's path byte for byte.
// ═════════════════════════════════════════════════════════════════════════════════════════════════

const HUB = 'hub-instance-1';
const BOX = 'box-instance-1';
const BOX_NAME = 'Box A';

// The box's own session list, exactly as the hub's catalog carries it: the id the framed cases call
// from, one unambiguous prefix target, and one deliberately ambiguous pair.
const BOX_SESSIONS = Object.freeze([
  { id: SESSION, title: 'Cart checkout' },
  { id: 'c0ffee12-1111-4bbb-8ccc-000000000001', title: 'Docs sweep' },
  { id: 'deadbeef-0001-4111-8ccc-00000000aa01', title: 'Ambiguous one' },
  { id: 'deadbeef-0002-4111-8ccc-00000000aa02', title: 'Ambiguous two' },
]);
const UNIQUE_PREFIX = 'deadbeef-0001';
const AMBIGUOUS_PREFIX = 'deadbeef'; // exactly 8 chars, matched by BOTH of the two rows above

/** The identity seam: THIS hub is HUB, the caller's machine is the catalog's BOX row. */
function identity(overrides = {}) {
  return {
    selfInstanceId: () => HUB,
    localSessions: () => [{ id: SESSION, title: 'Hub-side title' }],
    catalogFor: (machineId) => (String(machineId) === BOX
      ? { rows: BOX_SESSIONS, byId: new Map(BOX_SESSIONS.map((row) => [row.id, row])) }
      : null),
    machineRows: () => [{ instanceId: BOX, displayName: BOX_NAME, enabled: true }],
    ...overrides,
  };
}

/**
 * Install the identity seam. Called defensively (`typeof`) so that on a tree WITHOUT the
 * fix these cases fail on the BEHAVIOUR under test — a generic row instead of the door's rich ask, a
 * machine name of '' — and not on a missing import.
 */
function useIdentity(overrides) {
  if (typeof browserAccess.configureIdentity === 'function') browserAccess.configureIdentity(identity(overrides));
}

function resetIdentity() {
  if (typeof browserAccess.configureIdentity === 'function') browserAccess.configureIdentity(null);
}

function recorder() {
  const frames = [];
  return { frames, send: (frame) => frames.push(frame) };
}

function linkFor(machineInstanceId = BOX) {
  return { machineInstanceId, machineName: BOX_NAME, kind: 'control' };
}

/** The dispatcher's deps: the REAL access store decides, and SESSION is mirrored from BOX. */
function bridgeDeps(overrides = {}) {
  return {
    selfIdentity: () => ({ instanceId: HUB, displayName: 'Hub Laptop' }),
    getMirrorSessionMachine: (id) => (String(id) === SESSION ? { machineInstanceId: BOX, machineName: BOX_NAME } : null),
    now: () => clock,
    decide: (request) => access.decide(request),
    ...overrides,
  };
}

/** One framed `mcp.call` to the door, exactly as the box's shim frames it. */
function doorFrame({ server = DOOR_SERVER, tool = 'new_page', args = { url: 'https://github.com/' }, ...rest } = {}) {
  return {
    type: 'hub-bridge-request',
    v: 1,
    rid: 'rid-1',
    callerSessionId: SESSION,
    op: 'mcp.call',
    args: { server, tool, arguments: args },
    deadlineMs: 30000,
    ...rest,
  };
}

/** Register the REAL mcp ops on the dispatcher, with a stub door executor. */
function useBridge({ mcp } = {}) {
  hubBridge._resetForTests();
  hubBridge.configure(bridgeDeps());
  const executor = makeExecutor({ mcp: mcp || makeMcp() });
  registerMcpOps(hubBridge, { chromeExecutor: executor });
  return executor;
}

test('a framed box mcp.call to the door records ONE rich browser ask (never an untyped row)', async () => {
  useIdentity();
  try {
    useBridge();
    const { frames, send } = recorder();
    const sent = await hubBridge.handleRequest(linkFor(), doorFrame(), send);

    assert.equal(frames.length, 1, 'exactly one response frame');
    assert.equal(sent.ok, false, `no grant means the call is refused: ${JSON.stringify(sent)}`);

    // The ASK first (the incident): ONE row, and it is the door's own rich one.
    const rows = access.listPending({ machineId: BOX });
    assert.equal(rows.length, 1, `exactly one ask — the door's, not a second generic one: ${JSON.stringify(rows)}`);
    const [row] = rows;
    assert.equal(row.kind, 'browser', `the row IS a browser ask: ${JSON.stringify(row)}`);
    assert.equal(row.tier, 'browser');
    assert.equal(row.origin, 'https://github.com', 'the ORIGIN only — never the URL path');
    assert.equal(row.op, 'new_page', `the row names the TOOL, not \`mcp.call\`: ${JSON.stringify(row)}`);
    assert.equal(row.toolTier, policy.classifyTool('new_page'), 'the tool\'s own tier');
    assert.equal(row.machineName, BOX_NAME, 'a REAL machine name, not \'\'');
    assert.equal(row.sessionTitle, 'Cart checkout', 'the asking session\'s label');
    assert.equal(row.callerSessionId, SESSION);
    assert.equal(row.summary, 'https://github.com');
    assert.deepEqual(rows.filter((entry) => !entry.kind), [], 'NO row without a `kind`');

    // …and the refusal is the DOOR's, not the generic gate's. Its ORIGIN is the ask row above —
    // `chrome_grant_required` is the grantless refusal, so the door names no origin on the frame
    // itself (policy.js `refusal('chrome_grant_required', …)`), exactly as before this work.
    assert.equal(sent.error.code, 'chrome_grant_required', 'the DOOR\'s own refusal, not the generic gate\'s');
    assert.equal(sent.error.tier, undefined, 'the door\'s refusal, not the gate\'s tier-riding one');
  } finally {
    resetIdentity();
  }
});

test('with a browser grant for the full session id and origin, the framed call reaches the door and succeeds', async () => {
  useIdentity();
  try {
    const mcp = makeMcp();
    useBridge({ mcp });
    await access.grantGrants({
      machineId: BOX, callerSessionId: SESSION, tier: 'browser', ttlSec: 600, mode: 'act', origins: ['https://github.com'],
    });

    const { frames, send } = recorder();
    const sent = await hubBridge.handleRequest(linkFor(), doorFrame(), send);
    assert.equal(sent.ok, true, `the granted box call runs: ${JSON.stringify(sent)}`);
    assert.ok(
      mcp.state.pages.some((page) => page.url === 'https://github.com/'),
      'the door really ran the tool (the page exists)',
    );
    assert.deepEqual(access.listPending({ machineId: BOX }), [], 'an answerable call raises no ask');
  } finally {
    resetIdentity();
  }
});

test('trust `never` and a denied triple are still refused, and neither leaves an ask', async () => {
  useIdentity();
  try {
    useBridge();
    // A `never` machine: refused by NAME, before any ask exists.
    fs.writeFileSync(access.trustPath(), JSON.stringify({ v: 1, default: 'ask', machines: { [BOX]: 'never' } }));
    let { send } = recorder();
    let sent = await hubBridge.handleRequest(linkFor(), doorFrame(), send);
    assert.equal(sent.ok, false);
    assert.equal(sent.error.code, 'hub_bridge_denied', '`never` is a named refusal');
    assert.deepEqual(access.listPending({ machineId: BOX }), [], 'and it raises no ask');

    // A remembered DENY of this exact (machine, session, browser): a state, not a missing row.
    fs.rmSync(access.trustPath(), { force: true });
    sent = await hubBridge.handleRequest(linkFor(), doorFrame(), recorder().send);
    assert.equal(sent.error.code, 'chrome_grant_required');
    const ask = access.listPending({ machineId: BOX })[0];
    assert.ok(ask && ask.id, 'the first call raised the ask');
    assert.equal(access.denyPending(ask.id), true, 'the owner said no');

    sent = await hubBridge.handleRequest(linkFor(), doorFrame(), recorder().send);
    assert.equal(sent.ok, false);
    assert.equal(sent.error.code, 'hub_grant_denied', 'the deny is honoured by the gate');
    assert.deepEqual(access.listPending({ machineId: BOX }), [], 'and nothing is re-raised');
  } finally {
    resetIdentity();
  }
});

test('mcp.call to ANOTHER server (playwright) keeps the generic gate and its generic row', async () => {
  useIdentity();
  try {
    useBridge();
    const { send } = recorder();
    const sent = await hubBridge.handleRequest(
      linkFor(),
      doorFrame({ server: 'playwright', tool: 'browser_navigate', args: {} }),
      send,
    );
    assert.equal(sent.ok, false, 'every other MCP server is decided by the generic gate');
    assert.equal(sent.error.code, 'hub_grant_required');
    assert.equal(sent.error.tier, 'browser');

    const rows = access.listPending({ machineId: BOX });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, undefined, 'the generic row is unchanged — no browser kind');
    assert.equal(rows[0].origin, undefined, 'and no origin');
    assert.equal(rows[0].op, 'mcp.call', 'nor the tool name');
  } finally {
    resetIdentity();
  }
});

// ── The widened generic-grant rule ─────────────────────────────────────────────────────────────────
//
// The split's own safety property, MEASURED: a GENERIC (origin-less) browser grant must never be a
// silent allow for an origin it never named, and — since the rule was widened — must never touch the door at
// all, for ANY scope or duration. All three forms therefore behave IDENTICALLY at the door:
//
//   (a) machine-scoped ('*'): no door row, so the door answers its ordinary per-origin refusal
//       `chrome_grant_required` and records exactly one per-origin ask.
//   (b) session-scoped TTL: the SAME — no door row, same refusal, same single ask.
//   (b-durable) session-scoped `always`: the SAME, after deleting the door's legacy trust-row read
//       (`lib/hub-bridge-browser-access.js` `grantFor`) that used to synthesize an observe-only row.
//   (c) a session's real DOOR grant (origins + mode 'act') is untouched by a later generic 1 h grant.
//
// The door's own per-origin card is the only browser ask; the widened rule is what keeps it that way.

test('(a): a "*" generic grant leaves the door asking per origin (chrome_grant_required + ask)', async () => {
  useIdentity();
  try {
    await access.grantGrants({ machineId: BOX, callerSessionId: access.ALL_SESSIONS, tier: 'browser', ttlSec: 3600 });
    // The GENERIC gate is satisfied...
    assert.deepEqual(
      access.decide({ machineId: BOX, callerSessionId: SESSION, tier: 'browser' }),
      { allow: true, via: 'grant' },
      'the generic gate allows via the machine-scoped grant',
    );
    // ...but the door holds no row at all for this session, so it refuses and asks per origin.
    assert.equal(access.browserGrantFor(BOX, SESSION), null, 'no door row for a "*" mint');
    const executor = makeExecutor();
    const outcome = await executor.call({ machineId: BOX, callerSessionId: SESSION, tool: 'new_page', args: { url: 'https://github.com/' } });
    assert.equal(outcome.ok, false, `the door still refuses: ${JSON.stringify(outcome)}`);
    assert.equal(outcome.error.code, 'chrome_grant_required', "the door's own grantless refusal");
    const rows = access.listPending({ machineId: BOX });
    assert.equal(rows.length, 1, `exactly one ask — the door's: ${JSON.stringify(rows)}`);
    assert.equal(rows[0].kind, 'browser');
    assert.equal(rows[0].origin, 'https://github.com');
    assert.equal(outcome.error.pendingId, rows[0].id, 'the refusal names the ask');

    // The framed path the box's shim takes answers the same way.
    useBridge();
    const sent = await hubBridge.handleRequest(linkFor(), doorFrame(), recorder().send);
    assert.equal(sent.ok, false, 'a framed door call is not silently allowed by the generic grant either');
    assert.equal(sent.error.code, 'chrome_grant_required');
  } finally {
    resetIdentity();
  }
});

test('(b): a session-scoped generic TTL grant touches no door row — the per-origin card is unchanged', async () => {
  useIdentity();
  try {
    await access.grantGrants({ machineId: BOX, callerSessionId: SESSION, tier: 'browser', ttlSec: 3600 });
    assert.deepEqual(access.decide({ machineId: BOX, callerSessionId: SESSION, tier: 'browser' }), { allow: true, via: 'grant' });
    assert.equal(access.browserGrantFor(BOX, SESSION), null, 'a generic session mint writes NO door row');
    const outcome = await makeExecutor().call({
      machineId: BOX, callerSessionId: SESSION, tool: 'new_page', args: { url: 'https://github.com/' },
    });
    assert.equal(outcome.ok, false, `the door refuses an unnamed origin: ${JSON.stringify(outcome)}`);
    assert.equal(outcome.error.code, 'chrome_grant_required', "the door's own per-origin refusal — the card is raised");
    const rows = access.listPending({ machineId: BOX });
    assert.equal(rows.length, 1, `exactly one ask — the door's own: ${JSON.stringify(rows)}`);
    assert.equal(rows[0].kind, 'browser');
    assert.equal(rows[0].origin, 'https://github.com');
    assert.equal(outcome.error.pendingId, rows[0].id, 'the refusal names the ask it raised');
  } finally {
    resetIdentity();
  }
});

// The door reads no durable trust row
// either, so `always` behaves exactly like the TTL form above — no door row, the ordinary per-origin
// ask. This is the case that used to shadow the card permanently.
test('(b-durable): a durable generic grant shadows nothing — the door asks per origin', async () => {
  useIdentity();
  try {
    await access.grantGrants({ machineId: BOX, callerSessionId: SESSION, tier: 'browser', always: true });
    assert.deepEqual(access.decide({ machineId: BOX, callerSessionId: SESSION, tier: 'browser' }), { allow: true, via: 'grant' });
    assert.equal(access.browserGrantFor(BOX, SESSION), null, 'a durable generic mint writes no door row');
    const outcome = await makeExecutor().call({
      machineId: BOX, callerSessionId: SESSION, tool: 'new_page', args: { url: 'https://github.com/' },
    });
    assert.equal(outcome.ok, false, `the door refuses an unnamed origin: ${JSON.stringify(outcome)}`);
    assert.equal(outcome.error.code, 'chrome_grant_required', 'the ordinary per-origin refusal');
    const rows = access.listPending({ machineId: BOX });
    assert.equal(rows.length, 1, `exactly one ask — the door's own: ${JSON.stringify(rows)}`);
    assert.equal(rows[0].origin, 'https://github.com');
    assert.equal(outcome.error.pendingId, rows[0].id, 'the refusal names the ask it raised');
  } finally {
    resetIdentity();
  }
});

test('(c): a generic 1 h grant leaves a session\'s existing DOOR grant (origins, mode, expiry) untouched', async () => {
  useIdentity();
  try {
    // The session already holds a real door grant: github.com, act-tier, from an owner approval.
    await access.grantGrants({
      machineId: BOX, callerSessionId: SESSION, tier: 'browser', ttlSec: 900,
      origins: ['https://github.com'], mode: 'act', developer: false,
    });
    const before = access.browserGrantFor(BOX, SESSION);
    assert.ok(before, 'the door grant is live');
    assert.deepEqual(before.origins, ['https://github.com']);
    assert.equal(before.mode, 'act');
    const beforeExpiry = before.expiresAt;

    // A GENERIC 1 h grant to the same session — the wider generic answer — must not touch the door row.
    await access.grantGrants({ machineId: BOX, callerSessionId: SESSION, tier: 'browser', ttlSec: 3600 });
    const after = access.browserGrantFor(BOX, SESSION);
    assert.ok(after, 'the door grant is still there');
    assert.deepEqual(after.origins, before.origins, 'its origins are unchanged');
    assert.equal(after.mode, before.mode, 'its mode is still `act` — not downgraded to observe');
    assert.equal(after.developer, before.developer);
    assert.equal(after.expiresAt, beforeExpiry, 'and its expiry is its own — the generic ttl did not overwrite it');
    // The generic gate itself is on the pair key, so it still allows after the 15-minute door grant lapses.
    assert.deepEqual(access.decide({ machineId: BOX, callerSessionId: SESSION, tier: 'browser' }), { allow: true, via: 'grant' });
  } finally {
    resetIdentity();
  }
});

// ── A browser grant names a REAL session of that machine ────────────────────────────────────

test('POST /api/hub-bridge/grants resolves a browser grant to a real session (or refuses it)', async () => {
  useIdentity();
  hubBridgeApi.configure({ access, chromeOwnershipGeneration: () => 7, readJsonRequestBody: async (req) => req.body });
  try {
    const post = async (body) => {
      const res = fakeRes();
      await hubBridgeApi.handleCreateGrant({ body }, res);
      return res;
    };
    const body = (callerSessionId, extra = {}) => ({
      machineId: BOX, callerSessionId, tier: 'browser', ttlSec: 600, mode: 'act',
      origins: ['https://github.com'], ...extra,
    });

    // (a) the exact id: stored as posted, and nothing is echoed back as "resolved".
    const exact = await post(body(BOX_SESSIONS[1].id));
    assert.equal(exact.status, 200, `an exact session id is accepted: ${JSON.stringify(exact.body)}`);
    assert.equal(exact.body.ok, true);
    assert.equal(exact.body.resolvedSessionId, undefined, 'an exact id resolves to itself — nothing to report');
    assert.ok(access.browserGrantFor(BOX, BOX_SESSIONS[1].id), 'the grant is stored under the FULL id');

    // (b) a unique prefix of at least 8 chars: accepted, and the FULL id is reported back.
    const prefixed = await post(body(UNIQUE_PREFIX));
    assert.equal(prefixed.status, 200, `a unique prefix is accepted: ${JSON.stringify(prefixed.body)}`);
    assert.equal(prefixed.body.resolvedSessionId, BOX_SESSIONS[2].id, 'the answer names the session it resolved');
    assert.ok(access.browserGrantFor(BOX, BOX_SESSIONS[2].id), 'stored under the full id, never the prefix');
    assert.equal(access.browserGrantFor(BOX, UNIQUE_PREFIX), null, 'the prefix itself grants nothing');

    // (c) an unknown id — and a too-short prefix that is not an id either — are refused by name.
    for (const [sessionId, expected] of [
      ['cafebabe-9999-4bbb-8ccc-0000000000ff', 'grant_session_unknown'],
      ['3d82b48', 'grant_session_unknown'],
    ]) {
      const res = await post(body(sessionId));
      assert.equal(res.status, 400, `${sessionId} is refused with HTTP 400`);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error.code, expected);
    }

    // (d) a prefix that matches TWO sessions of that machine is ambiguous, never a guess.
    const ambiguous = await post(body(AMBIGUOUS_PREFIX));
    assert.equal(ambiguous.status, 400);
    assert.equal(ambiguous.body.error.code, 'grant_session_ambiguous');

    // (e) NONE of the refusals stored a grant: exactly the two accepted rows exist.
    assert.equal(access.listGrants().length, 2, `no grant is stored on a 400: ${JSON.stringify(access.listGrants())}`);
    assert.equal(access.browserGrantFor(BOX, AMBIGUOUS_PREFIX), null);
    assert.equal(access.browserGrantFor(BOX, 'cafebabe-9999-4bbb-8ccc-0000000000ff'), null);

    // Read/exec tiers are untouched: they name no session, so nothing is resolved for them.
    const read = await post({ machineId: BOX, callerSessionId: 'not-a-real-session', tier: 'read', ttlSec: 600 });
    assert.equal(read.status, 200, 'a read grant is stored exactly as posted (unchanged)');
    assert.equal(read.body.resolvedSessionId, undefined);
    assert.ok(access.listGrants().some((row) => row.callerSessionId === 'not-a-real-session' && row.tier === 'read'));
  } finally {
    hubBridgeApi.configure({ access: null, readJsonRequestBody: null, chromeOwnershipGeneration: null });
    resetIdentity();
  }
});

test('GET /api/hub-bridge/machine-sessions lists that machine\'s own sessions', async () => {
  useIdentity();
  hubBridgeApi.configure({});
  try {
    const boxRes = fakeRes();
    await hubBridgeApi.handleMachineSessions({}, boxRes, new URL(`http://localhost/api/hub-bridge/machine-sessions?machineId=${BOX}`));
    assert.equal(boxRes.status, 200);
    assert.equal(boxRes.body.ok, true);
    assert.deepEqual(
      boxRes.body.sessions,
      BOX_SESSIONS.map((row) => ({ id: row.id, title: row.title })),
      'a box answers from its catalog rows',
    );

    // THIS machine answers from its own runtime session list.
    const hubRes = fakeRes();
    await hubBridgeApi.handleMachineSessions({}, hubRes, new URL(`http://localhost/api/hub-bridge/machine-sessions?machineId=${HUB}`));
    assert.equal(hubRes.status, 200);
    assert.deepEqual(hubRes.body.sessions, [{ id: SESSION, title: 'Hub-side title' }]);

    // No machine named: a 400, never "every session of every machine".
    const bad = fakeRes();
    await hubBridgeApi.handleMachineSessions({}, bad, new URL('http://localhost/api/hub-bridge/machine-sessions'));
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'machine_required');
  } finally {
    hubBridgeApi.configure({});
    resetIdentity();
  }
});

test('the machine-sessions row is a user-principal read, like its chrome-status neighbour', () => {
  const rule = getHttpAuthRule('GET', '/api/hub-bridge/machine-sessions');
  assert.ok(rule, 'the route has an auth row (a route without one fails the matrix test)');
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.mutation, false);
  assert.equal(rule.stepUp, 'remote');
  assert.notEqual(rule.peerControl, true, 'a box peer bearer can never enumerate the owner\'s sessions');
});

// ── concern 4: the FRAME carries the ask id, not only the executor outcome ───────────────────────
//
// `lib/chrome-door/executor.js` already puts `pendingId` on its outcome (`outcome.error.pendingId`)
// and `runLocalOp` already copies it off a THROWN error — so the only gap is `_refuseFromOutcome`,
// which rebuilds the thrown error from the outcome and used to drop the field. The frame is the ONLY
// thing the box's shim sees: an ask id it never receives is an ask it cannot answer.

test('(concern 4): the framed door refusal names the ask it raised (`pendingId`)', async () => {
  useIdentity();
  try {
    useBridge();
    const { frames, send } = recorder();
    const sent = await hubBridge.handleRequest(linkFor(), doorFrame(), send);

    assert.equal(frames.length, 1);
    assert.equal(sent.ok, false, `the ungranted door call is refused: ${JSON.stringify(sent)}`);
    assert.equal(sent.error.code, 'chrome_grant_required');

    const rows = access.listPending({ machineId: BOX });
    assert.equal(rows.length, 1, `exactly one ask to name: ${JSON.stringify(rows)}`);
    assert.equal(
      sent.error.pendingId,
      rows[0].id,
      `the frame must name the ask the client is showing: ${JSON.stringify(sent.error)}`,
    );
  } finally {
    resetIdentity();
  }
});

// ── concern 5: an EXACT id the store is already asking about resolves with a COLD catalog ───────
//
// The eager-fetch gap: a box whose catalog the hub has never fetched would otherwise refuse the very
// session whose grant card the owner is looking at. `catalogFor: () => null` below is that cold hub.

/** POST one browser grant and hand back the fake response. */
async function postBrowserGrant(callerSessionId, origins = ['https://github.com']) {
  const res = fakeRes();
  await hubBridgeApi.handleCreateGrant({
    body: { machineId: BOX, callerSessionId, tier: 'browser', ttlSec: 600, mode: 'act', origins },
  }, res);
  return res;
}

test('(concern 5): with no catalog at all, an exact id on a live ask resolves — caller and lead', async () => {
  useIdentity({ catalogFor: () => null });
  hubBridgeApi.configure({ access, chromeOwnershipGeneration: () => 7, readJsonRequestBody: async (req) => req.body });
  try {
    assert.deepEqual(browserAccess.listMachineSessions(BOX), [], 'the catalog really is cold — no rows to match on');

    const asker = 'c0ffee00-1111-4222-8333-444455556666';
    const askerLead = 'c0ffee00-9999-4222-8333-777788889999';
    assert.equal(access.browserGrantFor(BOX, asker), null, 'and no grant exists for either id yet');

    // (a) the ASKING session of a live browser ask.
    access.requestBrowserPending({
      machineId: BOX, callerSessionId: asker, leadSessionId: askerLead, origin: 'https://a.example', tool: 'new_page',
    });
    const caller = await postBrowserGrant(asker, ['https://a.example']);
    assert.equal(caller.status, 200, `the asking session resolves with no catalog: ${JSON.stringify(caller.body)}`);
    assert.ok(access.browserGrantFor(BOX, asker), 'stored under the full id');

    // (b) the LEAD the same ask names — a session the hub has never listed either.
    access.requestBrowserPending({
      machineId: BOX, callerSessionId: 'c0ffee00-5555-4222-8333-666677778888', leadSessionId: askerLead,
      origin: 'https://b.example', tool: 'click',
    });
    const lead = await postBrowserGrant(askerLead, ['https://b.example']);
    assert.equal(lead.status, 200, `the ask's lead resolves too: ${JSON.stringify(lead.body)}`);
    assert.ok(access.browserGrantFor(BOX, askerLead), 'stored under the full id');

    // (c) the SOURCE is exact-only: a PREFIX of an id that exists solely because it is mid-ask stays
    // unknown — a prefix is a guess, so it resolves against the catalog/local list alone.
    const prefixed = await postBrowserGrant('c0ffee00', ['https://c.example']);
    assert.equal(prefixed.status, 400, `a prefix is never resolved off the ask source: ${JSON.stringify(prefixed.body)}`);
    assert.equal(prefixed.body.error.code, 'grant_session_unknown');
    assert.equal(access.browserGrantFor(BOX, 'c0ffee00'), null, 'and the prefix itself still grants nothing');
  } finally {
    hubBridgeApi.configure({ access: null, readJsonRequestBody: null, chromeOwnershipGeneration: null });
    resetIdentity();
  }
});

test('(concern 5): a cold catalog with no ask and no grant is still 400 grant_session_unknown', async () => {
  useIdentity({ catalogFor: () => null });
  hubBridgeApi.configure({ access, chromeOwnershipGeneration: () => 7, readJsonRequestBody: async (req) => req.body });
  try {
    assert.deepEqual(access.listPending({ machineId: BOX }), [], 'no ask is open');
    const res = await postBrowserGrant('ffffffff-0000-4111-8ccc-00000000dead');
    assert.equal(res.status, 400, 'a cold catalog is not a licence to invent sessions');
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error.code, 'grant_session_unknown');
    assert.equal(access.listGrants().length, 0, 'and nothing is stored');
  } finally {
    hubBridgeApi.configure({ access: null, readJsonRequestBody: null, chromeOwnershipGeneration: null });
    resetIdentity();
  }
});

test('(concern 5): the source is LIVE DOOR rows only — an expired ask does not resolve, and a durable GENERIC row is not the door\'s', async () => {
  useIdentity({ catalogFor: () => null });
  hubBridgeApi.configure({ access, chromeOwnershipGeneration: () => 7, readJsonRequestBody: async (req) => req.body });
  try {
    // A live ask: resolves.
    const live = 'beefbeef-1111-4222-8333-444455556666';
    access.requestBrowserPending({ machineId: BOX, callerSessionId: live, origin: 'https://a.example', tool: 'click' });
    assert.equal(access.browserGrantFor(BOX, live), null, 'no grant exists yet — only the ask does');
    const opened = await postBrowserGrant(live, ['https://a.example']);
    assert.equal(opened.status, 200, `a live ask names a real session: ${JSON.stringify(opened.body)}`);

    // The SAME shape, one TTL later: an ask nobody is looking at any more names nobody.
    const expired = 'beefbeef-9999-4222-8333-777788889999';
    access.requestBrowserPending({ machineId: BOX, callerSessionId: expired, origin: 'https://b.example', tool: 'click' });
    clock += (access.BROWSER_PENDING_TTL_SEC + 1) * 1000;
    const gone = await postBrowserGrant(expired, ['https://b.example']);
    assert.equal(gone.status, 400, `an expired ask is not a live ask: ${JSON.stringify(gone.body)}`);
    assert.equal(gone.body.error.code, 'grant_session_unknown');
    assert.equal(access.browserGrantFor(BOX, expired), null, 'and nothing was stored for it');

    // A DURABLE (`always`) `tier:'browser'` trust row is NOT a source any more. Since a
    // durable DOOR mint is forbidden, such a row is the generic gate's own grant — the door never reads it.
    // So with a cold catalog it names nobody.
    // The generic gate itself still honours it; the door-side resolver simply does not consult it.
    const durable = 'beefbeef-aaaa-4222-8333-555566667777';
    fs.writeFileSync(access.trustPath(), JSON.stringify({
      v: 1, default: 'ask', machines: {}, grants: [{ machineId: BOX, callerSessionId: durable, tier: 'browser', at: clock }],
    }));
    assert.deepEqual(
      access.decide({ machineId: BOX, callerSessionId: durable, tier: 'browser' }),
      { allow: true, via: 'grant' },
      'the generic gate does honour the durable row',
    );
    assert.equal(access.browserGrantFor(BOX, durable), null, 'and the door holds no row for it');
    const cold = await postBrowserGrant(durable, ['https://c.example']);
    assert.equal(cold.status, 400, `a durable generic row is not the door's source: ${JSON.stringify(cold.body)}`);
    assert.equal(cold.body.error.code, 'grant_session_unknown');
    assert.equal(access.browserGrantFor(BOX, durable), null, 'nothing was stored for it either');
  } finally {
    hubBridgeApi.configure({ access: null, readJsonRequestBody: null, chromeOwnershipGeneration: null });
    resetIdentity();
  }
});
