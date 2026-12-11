'use strict';

// A crashed CTM restart chain tombstoned the model-proxy lead tokens of four live Claude sessions and
// NOTHING logged which code did it. This suite proves the observation half is now in place and that
// nothing else changed: the exact line formats, the real supervisor choke point writing one
// line naming its caller, and the child's row read + once-only tombstone line.
//
// Every case asserts the negative half too: no line ever carries more than a token's last 4 characters.

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const { revokeCallSite, leadRevokeLine, tombstoneLine } = require('../lib/model-proxy/lead-revoke-log');
const supervisor = require('../lib/oauth-proxy-supervisor');
const tokens = require('../lib/model-proxy/tokens');
const proxy = require('../oauth-proxy');
const path = require('path');

// Fake stacks are built under the REAL project root (tests/ is one level down) so they relativize the
// same way in the repo and in the exported package; no layout name is hard-coded here.
const ROOT = path.resolve(__dirname, '..');

const ADMIN_SECRET = 'test-admin-secret-not-a-real-key';
// A FAKE lead token in the real shape (ctml_ + 32 hex), last 4 characters '1138'. Built from a repeated
// fragment so no key-shaped literal sits in the source (the privacy scan's generic-api-key rule).
const TOKEN = 'ctml_' + 'ac7f1d9b4e621138'.repeat(2);
// The 40-character token case: the FORMATTER is what must never print one, whatever its length.
const FORTY_CHAR_TOKEN = 'f'.repeat(36) + '9f42';
const SESSION = '5e55133b-5e55-4621-83a2-a9be4a88edfd';

/** Run `fn` with stderr captured, restoring the real stream even when it throws. */
async function withStderrCapture(fn) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    return { chunks, value: await fn() };
  } finally {
    process.stderr.write = original;
  }
}

function lines(chunks) {
  return chunks.join('').split('\n').filter((line) => line !== '');
}

describe('lead revoke observability', () => {
  afterEach(() => {
    tokens.resetTokens();
    supervisor._internals._resetForTest();
  });

  describe('the two line formats, and never more than a token\'s last 4 characters', () => {
    it('leadRevokeLine is byte-exact, with the session prefix, generation, token suffix and site', () => {
      const line = leadRevokeLine({ token: TOKEN, sessionId: SESSION, generation: 26, site: 'lib/a.js:1<lib/b.js:2' });
      assert.equal(line,
        `[lead-route] lead revoke session=${SESSION.slice(0, 8)} gen=26 tok=…${TOKEN.slice(-4)} site=lib/a.js:1<lib/b.js:2\n`);
      assert.equal(line.includes(TOKEN.slice(0, -4)), false, 'nothing beyond the last 4 characters of the token may be printed');
      assert.equal(line.includes(SESSION), false, 'only the 8-character session prefix is printed');
      assert.equal(line.endsWith('\n'), true, 'exactly one newline-terminated line');
      assert.equal(line.split('\n').length, 2, 'no embedded newline');
    });

    it('leadRevokeLine prints the last 4 characters of a 40-character token and nothing more of it', () => {
      const line = leadRevokeLine({ token: FORTY_CHAR_TOKEN, sessionId: SESSION, generation: 3, site: '-' });
      assert.equal(line, `[lead-route] lead revoke session=5e55133b gen=3 tok=…9f42 site=-\n`);
      assert.equal(line.includes(FORTY_CHAR_TOKEN.slice(0, -4)), false);
      assert.equal(line.includes(FORTY_CHAR_TOKEN.slice(0, 36)), false, 'no run of more than the suffix may appear');
    });

    it('leadRevokeLine renders a missing session, generation and site as "-"', () => {
      assert.equal(leadRevokeLine({ token: TOKEN }),
        `[lead-route] lead revoke session=- gen=- tok=…${TOKEN.slice(-4)} site=-\n`);
      assert.equal(leadRevokeLine(), '[lead-route] lead revoke session=- gen=- tok=… site=-\n');
      assert.equal(leadRevokeLine({ token: TOKEN, sessionId: '', generation: null, site: '' }),
        `[lead-route] lead revoke session=- gen=- tok=…${TOKEN.slice(-4)} site=-\n`);
    });

    it('tombstoneLine is byte-exact and prints the token suffix only', () => {
      const line = tombstoneLine({ token: TOKEN, sessionId: SESSION });
      assert.equal(line, `[model-proxy] lead tombstoned session=${SESSION.slice(0, 8)} tok=…${TOKEN.slice(-4)}\n`);
      assert.equal(line.includes(TOKEN.slice(0, -4)), false, 'nothing beyond the last 4 characters of the token may be printed');
      // A 40-character token adds nothing to the line: its length can never leak into the record.
      assert.equal(tombstoneLine({ token: FORTY_CHAR_TOKEN, sessionId: SESSION }).length, line.length);
      assert.equal(tombstoneLine({ token: FORTY_CHAR_TOKEN, sessionId: SESSION }),
        `[model-proxy] lead tombstoned session=5e55133b tok=…9f42\n`);
      assert.equal(tombstoneLine({}), '[model-proxy] lead tombstoned session=- tok=…\n');
    });

    it('revokeCallSite returns the first three non-supervisor, non-internal frames as relative file:line', () => {
      const stack = [
        'Error',
        `    at revokeCallSite (${ROOT}/lib/model-proxy/lead-revoke-log.js:78:15)`,
        `    at logLeadRevoke (${ROOT}/lib/model-proxy/lead-revoke-log.js:132:3)`,
        `    at revokeLeadToken (${ROOT}/lib/oauth-proxy-supervisor.js:1241:3)`,
        '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
        `    at nativeLeadLifetimeExit (${ROOT}/lib/session-create/native-lead-lifetime.js:734:11)`,
        `    at Object.<anonymous> (${ROOT}/lib/session-create/native-lead-lifetime.js:891:3)`,
        `    at restoreAdoptedLeads (${ROOT}/server/parts/53-restore-task.js:660:9)`,
        `    at later (${ROOT}/server/parts/54-later.js:12:1)`,
      ].join('\n');
      assert.equal(revokeCallSite(stack),
        'lib/session-create/native-lead-lifetime.js:734'
        + '<lib/session-create/native-lead-lifetime.js:891'
        + '<server/parts/53-restore-task.js:660');
    });

    it('revokeCallSite skips frames with no file, node internals and this module\'s own plumbing', () => {
      const stack = [
        'Error',
        `    at revokeCallSite (${ROOT}/lib/model-proxy/lead-revoke-log.js:78:15)`,
        '    at native (/tmp/whatever/native)',
        '    at eval (eval at <anonymous> (/tmp/x.js:1:1), <anonymous>:1:1)',
        '    at async Object.<anonymous> (node:vm:100:12)',
        `    at ${ROOT}/lib/oauth-proxy-supervisor.js:1302:7`,
        `    at <anonymous> (${ROOT}/server/parts/27-state-sync.js:44:5)`,
      ].join('\n');
      assert.equal(revokeCallSite(stack), 'server/parts/27-state-sync.js:44');
    });

    it('revokeCallSite returns "-" when no frame can name a site, and obeys its 300-character bound', () => {
      assert.equal(revokeCallSite(`Error\n    at revokeCallSite (${ROOT}/lib/model-proxy/lead-revoke-log.js:78:15)\n`), '-');
      assert.equal(revokeCallSite(''), '-');
      const site = revokeCallSite(`Error\n    at x (${ROOT}/${'deep/'.repeat(60)}file.js:11:1)`);
      assert.ok(site.length <= 300, `site must be bounded (got ${site.length} chars)`);
      assert.ok(site.startsWith('deep/deep/'), site);
    });

    it('revokeCallSite names THIS file as the caller of a real stack', () => {
      assert.match(revokeCallSite(), /^tests\/lead-revoke-log\.test\.js:\d+/);
    });
  });

  describe('the real revokeLeadToken choke point writes one line naming its caller', () => {
    it('logs exactly one [lead-route] lead revoke line and keeps its return value and effect', async () => {
      // No child is running: the revoke must land CTM-side only, so this case touches no socket.
      const { chunks, value } = await withStderrCapture(async () => {
        supervisor._internals._leadTokens.set(TOKEN, { ctmSessionId: SESSION, processGeneration: 26 });
        return await supervisor.revokeLeadToken(TOKEN);
      });
      assert.deepEqual(value, { ok: true, proxyReached: false }, 'the revoke decision and return value are unchanged');
      assert.equal(supervisor._internals._leadTokens.has(TOKEN), false, 'the registry entry is still deleted');

      const written = lines(chunks);
      assert.equal(written.length, 1, `exactly one line (got ${JSON.stringify(written)})`);
      assert.match(written[0],
        /^\[lead-route\] lead revoke session=5e55133b gen=26 tok=…1138 site=tests\/lead-revoke-log\.test\.js:\d+</);
      assert.equal(written[0].includes(TOKEN.slice(0, -4)), false, 'nothing beyond the last 4 characters of the token may be printed');
    });

    it('still writes one line (session/gen "-") when the token is not in the registry', async () => {
      const { chunks, value } = await withStderrCapture(() => supervisor.revokeLeadToken('ctml_' + 'ab'.repeat(16)));
      assert.deepEqual(value, { ok: true, proxyReached: false });
      const written = lines(chunks);
      assert.equal(written.length, 1);
      assert.match(written[0], /^\[lead-route\] lead revoke session=- gen=- tok=…abab site=tests\/lead-revoke-log\.test\.js:\d+</);
    });
  });

  describe('the child\'s row read, and one tombstone line per token', () => {
    it('leadTokenEntrySummary reports kind/revoked/sessionId, including a revoked row, and null for unknown', () => {
      registerNativeLead(TOKEN, SESSION);
      assert.deepEqual(tokens.leadTokenEntrySummary(TOKEN), { kind: 'lead', revoked: false, ctmSessionId: SESSION });
      assert.equal(tokens.revokeWorkerToken(TOKEN), true);
      assert.deepEqual(tokens.leadTokenEntrySummary(TOKEN), { kind: 'lead', revoked: true, ctmSessionId: SESSION });
      assert.equal(tokens.leadTokenEntrySummary('ctml_' + 'cd'.repeat(16)), null, 'an unknown token has no row');
    });

    it('the DELETE handler writes one tombstone line for a lead, and none on its second DELETE', async () => {
      registerNativeLead(TOKEN, SESSION);

      const { chunks, value } = await withStderrCapture(async () => {
        const first = await deleteToken(TOKEN);
        const second = await deleteToken(TOKEN);
        return { first, second };
      });
      assert.deepEqual(value, { first: 204, second: 204 }, 'the handler answers 204 exactly as before');

      const written = lines(chunks);
      assert.equal(written.length, 1, `exactly one tombstone line (got ${JSON.stringify(written)})`);
      assert.equal(written[0], `[model-proxy] lead tombstoned session=${SESSION.slice(0, 8)} tok=…${TOKEN.slice(-4)}`);
      assert.equal(written[0].includes(TOKEN.slice(0, -4)), false, 'nothing beyond the last 4 characters of the token may be printed');
      assert.deepEqual(tokens.leadTokenEntrySummary(TOKEN), { kind: 'lead', revoked: true, ctmSessionId: SESSION });
    });

    it('a worker token is revoked silently -- only a lead tombstone is observable', async () => {
      const workerToken = tokens.mintWorkerToken({ ctmSessionId: SESSION, aliases: ['alias-a'], ttlMs: 60_000 });
      assert.match(workerToken, /^ctmw_[0-9a-f]{32}$/);
      const { chunks, value } = await withStderrCapture(() => deleteToken(workerToken));
      assert.equal(value, 204);
      assert.deepEqual(lines(chunks), []);
      assert.deepEqual(tokens.leadTokenEntrySummary(workerToken), { kind: 'worker', revoked: true, ctmSessionId: SESSION });
    });
  });
});

function registerNativeLead(token, ctmSessionId) {
  tokens.registerLeadToken({ token, ctmSessionId, aliases: ['anthropic-oauth'], bindings: [], processGeneration: 5,
    purpose: 'native-claude-passthrough', harness: 'claude-code', providerThreadId: 'thread-ac0c' });
}

/**
 * The child's admin surface, in-process: `oauth-proxy.js`'s own exported dispatcher with a synthetic
 * admin request. No socket, no spawned child -- the DELETE handler and the token registry are the same
 * module instances this process holds (the seam tests-integration/model-proxy-tokens.test.js exercises
 * over a real child).
 */
async function deleteToken(token) {
  const req = Readable.from([Buffer.from(JSON.stringify({ token }))]);
  req.method = 'DELETE';
  req.url = '/_admin/tokens';
  req.headers = { 'x-ctm-proxy-admin': ADMIN_SECRET };
  let status = null;
  const res = {
    headersSent: false,
    writeHead(code) { status = code; },
    end() {},
  };
  await proxy.handleRequest(req, res, null, { adminSecret: ADMIN_SECRET });
  return status;
}
