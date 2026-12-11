'use strict';

// The model-proxy token replay gap. A freshly spawned / adopted / handed-off proxy child holds an
// EMPTY token table until CTM's lead-token replay lands in it, so a live CLI's request arriving inside
// that gap used to be answered `401 token missing` — a FATAL answer the Anthropic/OpenAI SDKs never
// retry, next to a `listening on` line, which is exactly the production shape this file reproduces
// in-process. The contract now:
//
//   (a) while the child is WARMING, a WELL-FORMED `ctml_`/`ctmw_` token it has not been told about
//       answers 503 + `Retry-After: 1` + `{error:'proxy_tokens_warming'}` — retryable;
//   (a2) a malformed or absent token is still refused at once, warming or not;
//   (b) the supervisor's ONE replay-complete signal returns an unknown token to 401 `missing`, and a
//       token the replay delivered is authorised;
//   (c) the warming window has its own 15 s bound, so a lost signal cannot wedge a child into 503;
//   (d) a revoke that landed while NO child was running is kept (bounded: 256 ids, 10 min) and relayed
//       to the next child, so a late request from a dying CLI reads `revoked`, not `missing`;
//   (e) every `refused status=` line carries `ua=`/`auth=`/`gen=` and never a token or a token suffix.
//
// In-process only: one 127.0.0.1 ephemeral listener started here (tests-integration/model-proxy-boot-gap-reply
// is the sibling case). No child process, no real network, and no real sleep — the clock is injected.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { testFetch } = require('../../../tools/test-http');
const tokens = require('../lib/model-proxy/tokens');
const supervisor = require('../lib/oauth-proxy-supervisor');

const ALIAS = 'gap-replay-route';
const ADMIN_SECRET = 'replay-gap-admin-secret-never-a-real-key';
const WARMING_MS = tokens.LEAD_REPLAY_WARMING_MS;

// Invented tokens of the exact shapes the proxy accepts; none is a real credential.
const unknownLead = `ctml_${'a1'.repeat(16)}`;
const replayedLead = `ctml_${'b2'.repeat(16)}`;
const revokedWhileDown = `ctml_${'c3'.repeat(16)}`;
const unknownWorker = `ctmw_${'d4'.repeat(16)}`;

let server = null;
let port = 0;
let dataDir = null;

const url = (p) => `http://127.0.0.1:${port}${p}`;

// One response, read once: status + headers + the decoded body, so an assertion message can never
// consume the stream out from under the next one.
async function readResponse(res) {
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* expected: a non-JSON body is reported as text */ }
  return { status: res.status, headers: res.headers, text, json };
}

function send(token, { ua = 'memda-proxy-gap-test/1.0' } = {}) {
  return testFetch(url(`/r/${ALIAS}/v1/messages`), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': ua,
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ model: 'gap-model', max_tokens: 16, messages: [{ role: 'user', content: 'gap' }] }),
  }).then(readResponse);
}

function admin(p, { method = 'POST', body, secret = ADMIN_SECRET } = {}) {
  return testFetch(url(p), {
    method,
    headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': secret, 'user-agent': 'memda-proxy-gap-test/1.0' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(readResponse);
}

// The authenticated admin channel the supervisor's replay uses, as a `relayUndeliveredRevocations` seam.
const adminChannel = (args) => testFetch(url(args.path), {
  method: args.method,
  headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': ADMIN_SECRET },
  ...(args.body === undefined ? {} : { body: JSON.stringify(args.body) }),
});

describe('replay gap: a warming proxy child never answers a fatal 401 to a well-formed token', () => {
  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-replay-gap-'));
    // GATE: a proxy embedded in this process was NOT given the launcher's port contract, so it is not
    // born warming — the window has to be armed deliberately below, the way a supervisor-spawned child is
    // born with it. (Checked before any `_armTokenWarmingForTest()`, which is the case (a) premise.)
    if (!process.env.OAUTH_PROXY_PORT) {
      assert.equal(tokens.leadTokensWarming(), false,
        'an embedded start has no supervisor and no replay coming, so it refuses an unknown token at once');
    }
    server = await require('../oauth-proxy').start({ port: 0, adminSecret: ADMIN_SECRET, dataDir });
    port = server.address().port;
    // A table CTM has pushed (even an empty one) turns "no table yet" into the terminal 404 below, so
    // an AUTHORISED request is provable with no upstream: it is the only token outcome that is neither 401 nor 503.
    const pushed = await admin('/_admin/routes', { body: { routes: [] } });
    assert.equal(pushed.status, 204, pushed.text);
  });

  after(async () => {
    supervisor._internals._resetForTest();
    tokens._resetRevokedTombstonesForTest();
    if (server) {
      await new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(resolve);
      });
    }
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // Every case starts from a cold generation: no warming history, no tombstones.
  beforeEach(() => {
    tokens._resetRevokedTombstonesForTest();
    tokens._armTokenWarmingForTest();
  });

  it('(a) a warming child answers an unknown well-formed token with 503 + Retry-After, never 401', async () => {
    for (const token of [unknownLead, unknownWorker]) {
      const res = await send(token);
      assert.equal(res.status, 503, res.text);
      assert.equal(res.headers.get('retry-after'), '1');
      assert.equal(res.headers.get('x-should-retry'), 'true');
      assert.deepEqual(res.json, { error: 'proxy_tokens_warming' });
    }
  });

  it('(a2) a malformed or absent token is refused at once, warming or not', async () => {
    const malformed = await send('ctml_not-a-token-at-all');
    assert.equal(malformed.status, 401, malformed.text);
    assert.equal(malformed.json.error.message, 'token missing');
    const absent = await send(null);
    assert.equal(absent.status, 401, absent.text);
    assert.equal(absent.json.error.message, 'token missing');
  });

  it('(b) after the replay-complete signal an unknown token is 401 missing again and a replayed token is authorised', async () => {
    const inGap = await send(unknownLead);
    assert.equal(inGap.status, 503, `the case starts inside the gap: ${inGap.text}`);

    const signal = await admin('/_admin/tokens/replay-complete', { body: {} });
    assert.equal(signal.status, 204, signal.text);

    const unknown = await send(unknownLead);
    assert.equal(unknown.status, 401, unknown.text);
    assert.equal(unknown.json.error.message, 'token missing');

    const replayed = await admin('/_admin/tokens', {
      body: {
        kind: 'lead',
        token: replayedLead,
        ctmSessionId: 'replay-gap-test',
        aliases: [ALIAS],
        processGeneration: 1,
        bindings: [{ alias: ALIAS, wireModelId: 'gap-model', harness: 'claude-code', metadataRevision: 'd'.repeat(64) }],
      },
    });
    assert.equal(replayed.status, 200, replayed.text);

    const authorised = await send(replayedLead);
    // Authorised: it passed the token check and reached the (empty) route table, which is a terminal 404.
    assert.equal(authorised.status, 404, authorised.text);
  });

  it('(b2) an EMPTY replay pass still ends the warming window — the pass, not its payload, is the signal', async () => {
    // The spawn-path replay is the ONLY thing that ever ends a fresh child's warming window, and CTM
    // routinely holds no lead token at all. If the empty case skipped the pass (as it once did), such
    // a child answered 503 to every unknown well-formed token for its first 15 s -- observed as
    // `tests-integration/oauth-proxy-supervisor.test.js` "pinned data directory ... NO grant", which
    // starts a child with an EMPTY registry and expects 401 'token missing'. This drives the same
    // supervisor-side call the spawn path makes: relay an empty store, and the window closes anyway.
    assert.equal(tokens.leadTokensWarming(), true, 'the case starts inside the gap');
    const relayed = await tokens.relayUndeliveredRevocations(new Map(), {
      port, replayComplete: true, adminRequest: adminChannel,
    });
    assert.equal(relayed, 0, 'nothing was relayed');
    assert.equal(tokens.leadTokensWarming(), false, 'the pass still signalled');
    const unknown = await send(unknownLead);
    assert.equal(unknown.status, 401, unknown.text);
    assert.equal(unknown.json.error.message, 'token missing');
  });

  it('(c) the warming window ends on its own after 15 s — injected clock, no real sleep', async () => {
    const start = 1_700_000_000_000;
    tokens._armTokenWarmingForTest(start);
    assert.equal(tokens.leadTokensWarming(start + WARMING_MS - 1), true, 'still warming one millisecond before the bound');
    assert.equal(tokens.leadTokensWarming(start + WARMING_MS), false, 'and out of it AT the bound');

    // The same bound on the wire: a window armed in the past is already over, so the 401 is back.
    tokens._armTokenWarmingForTest(Date.now() - WARMING_MS - 1);
    const res = await send(unknownLead);
    assert.equal(res.status, 401, res.text);
    assert.equal(res.json.error.message, 'token missing');
  });

  it('(d) a token revoked while no child ran is delivered on the next replay and reads revoked', async () => {
    // 1. The supervisor cannot reach a child that is not running, so it KEEPS the id it could not deliver.
    supervisor._internals._resetForTest();
    supervisor._internals._setOwnedIdentityForTest(null); // no child at all
    supervisor._internals._leadTokens.set(revokedWhileDown, { ctmSessionId: 'replay-gap-test', processGeneration: 1 });
    const revoke = await supervisor.revokeLeadToken(revokedWhileDown, { port });
    assert.deepEqual(revoke, { ok: true, proxyReached: false });
    assert.equal(supervisor._internals._undeliveredLeadRevokes.has(revokedWhileDown), true, 'the undelivered revoke is kept');
    assert.equal(supervisor._internals._leadTokens.has(revokedWhileDown), false, 'and is out of the registry');

    // 2. The next child is told: this is the very POST _replayLeadTokens() makes, over this child's real
    //    authenticated admin channel (the transport is injected, exactly as the replay passes it).
    const delivered = await tokens.relayUndeliveredRevocations(supervisor._internals._undeliveredLeadRevokes, {
      port, replayComplete: true, adminRequest: adminChannel,
    });
    assert.equal(delivered, 1);

    // 3. The late request from the dying CLI now reads the truth instead of hiding the cause.
    const late = await send(revokedWhileDown);
    assert.equal(late.status, 401, late.text);
    assert.equal(late.json.error.message, 'token revoked');
    supervisor._internals._setOwnedIdentityForTest(null);
  });

  it('(d2) both stores are bounded: 256 ids, oldest dropped, each kept at most 10 minutes', () => {
    const now = 1_700_000_000_000;
    const id = (i, prefix = 'ctml_') => `${prefix}${i.toString(16).padStart(32, '0')}`;

    // CTM's side: the supervisor's relay store, fed the injected clock.
    const store = new Map();
    for (let i = 0; i < 300; i += 1) assert.equal(tokens.rememberUndeliveredRevocation(store, id(i), now), true);
    const pending = tokens.pendingUndeliveredRevocations(store, now);
    assert.equal(pending.length, 256, 'at most 256 ids');
    assert.equal(pending[0], id(44), 'the 44 oldest were dropped first');
    assert.equal(store.has(id(0)), false);
    assert.deepEqual(tokens.pendingUndeliveredRevocations(store, now + tokens.REVOKE_TOMBSTONE_TTL_MS), [], 'nothing survives 10 minutes');
    assert.equal(tokens.rememberUndeliveredRevocation(store, 'ctml_short', now), false, 'a malformed id is never kept');
    assert.equal(tokens.rememberUndeliveredRevocation(store, undefined, now), false);

    // The child's side: the relayed tombstones, bounded by the same two numbers. `authorize()` reads the
    // real clock, so this half is fed the real one.
    tokens._resetRevokedTombstonesForTest();
    assert.equal(tokens.rememberRevokedTokens([...Array(300)].map((_, i) => id(i, 'ctmw_')), Date.now()), 300);
    assert.equal(tokens.authorize(id(299, 'ctmw_'), ALIAS).reason, 'revoked', 'a relayed id reads revoked');
    assert.equal(tokens.authorize(id(0, 'ctmw_'), ALIAS).reason, 'missing', 'the dropped oldest is not a tombstone anymore');
    // A tombstone older than its TTL is gone, so the id is `missing` again (injected clock, no wait).
    tokens._resetRevokedTombstonesForTest();
    tokens.rememberRevokedTokens([revokedWhileDown], Date.now() - tokens.REVOKE_TOMBSTONE_TTL_MS - 1);
    assert.equal(tokens.authorize(revokedWhileDown, ALIAS).reason, 'missing');
  });

  it('(e) every refusal line carries ua/auth/gen and never a token', async (t) => {
    const lines = [];
    const originalLog = console.log;
    console.log = (...args) => { lines.push(args.map((a) => String(a)).join(' ')); };
    t.after(() => { console.log = originalLog; });
    const longUa = `gap-agent/${'u'.repeat(70)}`;

    const warming = await send(unknownLead, { ua: longUa });
    assert.equal(warming.status, 503, warming.text);
    const line503 = lines.find((l) => l.includes('refused status=503'));
    assert.ok(line503, `no 503 refusal line in ${JSON.stringify(lines)}`);
    assert.match(line503, /^\[model-proxy\] refused status=503 reason=token warming ua=gap-agent\/u{50} auth=present gen=\d+$/);
    assert.equal(line503.includes(unknownLead), false, 'never the token');
    assert.equal(line503.includes(unknownLead.slice(-8)), false, 'never a token suffix');

    await admin('/_admin/tokens/replay-complete', { body: {} });
    lines.length = 0;
    const refused = await send(unknownLead, { ua: 'gap-plain/1.0' });
    assert.equal(refused.status, 401, refused.text);
    const line401 = lines.find((l) => l.includes('refused status=401'));
    assert.match(line401, /reason=token missing ua=gap-plain\/1\.0 auth=present gen=\d+$/);
    assert.equal(line401.includes(unknownLead), false);

    lines.length = 0;
    const anonymous = await send(null);
    assert.equal(anonymous.status, 401, anonymous.text);
    const lineNoAuth = lines.find((l) => l.includes('refused status=401'));
    assert.match(lineNoAuth, /auth=absent gen=\d+$/, 'a request with no Bearer credential says so');
    assert.equal(lineNoAuth.includes('Bearer'), false);

    // The admin surface's own refusal carries the same three fields.
    lines.length = 0;
    const badSecret = await admin('/_admin/tokens/revoked', { body: { tokens: [revokedWhileDown] }, secret: 'not-the-secret' });
    assert.equal(badSecret.status, 401, badSecret.text);
    const lineAdmin = lines.find((l) => l.includes('refused status=401'));
    assert.match(lineAdmin, /reason=admin_unauthorized ua=memda-proxy-gap-test\/1\.0 auth=absent gen=\d+$/);
  });
});
