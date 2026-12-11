'use strict';

// Pins the regression this review found —
// http/slack-api.js's GET /api/memda/slack/status handler used to read
// `cleared.cleared` off skill-planner's clearResolvedSlackHealthAlerts()
// WITHOUT awaiting it. Once that function became async (brainWrite-routed),
// the un-awaited call always returned a pending Promise, so
// `cleared.cleared` was always `undefined` and `cleared_stale_alerts` in the
// response was always 0 — even when a resolved Slack alert genuinely needed
// clearing. This test seeds exactly that alert and asserts the response
// reports it cleared.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpDir;
let originalHome;

function resetModules() {
  for (const mod of [
    '../tools/slack-mcp',
    '../tools/slack-owner',
    '../skills/skill-planner',
    '../http/slack-api',
  ]) {
    try { delete require.cache[require.resolve(mod)]; } catch {}
  }
}

function writeSlackToken() {
  const tokenPath = path.join(tmpDir, '.claude', 'memda-slack-token.json');
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, JSON.stringify({
    access_token: 'fake-access-token',
    refresh_token: 'fake-refresh-token',
    team_name: 'Example Workspace',
    user_id: 'UOWNER123',
    // Not expired and no refresh round trip needed — isAuthenticated() only
    // calls refreshToken() when Date.now() >= expiresAt.
    obtained_at: new Date().toISOString(),
    expires_in: 43200,
  }), { mode: 0o600 });
}

function fakeRes() {
  let resolveEnded;
  const ended = new Promise((resolve) => { resolveEnded = resolve; });
  const res = {
    statusCode: null,
    headers: null,
    body: null,
    writeHead(status, headers) { res.statusCode = status; res.headers = headers; },
    end(body) { res.body = body; resolveEnded(); },
  };
  return { res, ended };
}

// Test hygiene: only module scope or before() may call initDb() —
// one initDb per file (this file has exactly one test), closed in after()
// below. writeSlackToken()/setKv() fixture writes stay in the `it()` body —
// only initDb() itself must live in before().
before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slack-api-'));
  originalHome = process.env.HOME;
  process.env.HOME = tmpDir;
  resetModules();
  require('../brain').initDb(path.join(tmpDir, 'brain.db'));
});

after(() => {
  try { require('../brain').closeDb(); } catch {}
  if (originalHome !== undefined) process.env.HOME = originalHome; else delete process.env.HOME;
  resetModules();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

describe('http/slack-api.js GET /api/memda/slack/status — cleared_stale_alerts (regression pin)', () => {
  it('reports a non-zero cleared count for a resolved Slack alert, not always 0', async () => {
    writeSlackToken();
    const brain = require('../brain');
    // A stale, resolved-by-authentication Slack alert: authenticated Slack sessions
    // clear any lingering `auth_expired` alert in the slack/slack-* family.
    brain.setKv('service_alerts', JSON.stringify([
      {
        id: 'slack:auth_expired:1',
        service: 'slack',
        type: 'auth_expired',
        message: 'Slack needs reconnection.',
        action_url: '/setup.html#slack',
        created_at: new Date().toISOString(),
      },
    ]));

    const { handleSlackApi } = require('../http/slack-api');
    const { res, ended } = fakeRes();
    const url = new URL('http://localhost/api/memda/slack/status');
    const req = { method: 'GET' };
    const errorSinkCalls = [];
    const deps = { errorSink: { report: (...args) => errorSinkCalls.push(args) } };

    const handled = handleSlackApi(req, res, url, deps);
    assert.equal(handled, true, 'handler should claim the route synchronously');
    await ended;

    assert.deepEqual(errorSinkCalls, [], `expected no errorSink reports, got ${JSON.stringify(errorSinkCalls)}`);
    const payload = JSON.parse(res.body);
    assert.equal(payload.data.authenticated, true);
    assert.equal(payload.data.cleared_stale_alerts, 1,
      'the awaited clearResolvedSlackHealthAlerts() count must reach the response — ' +
      'a regression back to an un-awaited call would silently report 0 here');

    const remaining = JSON.parse(brain.getKv('service_alerts'));
    assert.equal(remaining.length, 0, 'the resolved alert must actually be persisted as cleared');
  });
});
