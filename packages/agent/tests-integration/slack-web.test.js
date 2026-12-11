'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const slackWeb = require('../lib/slack-web');

let tempDir = null;

// A fake fetch that routes by Slack method and returns canned JSON.
function makeFakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const u = new URL(url);
    const method = u.pathname.replace('/api/', '');
    const body = init.body ? JSON.parse(init.body) : Object.fromEntries(u.searchParams.entries());
    calls.push({ method, body });
    const route = routes[method];
    const payload = typeof route === 'function' ? route(body) : route;
    return { json: async () => payload || { ok: false, error: 'not_stubbed' } };
  };
  impl.calls = calls;
  return impl;
}

const OPTS = (fetchImpl) => ({ token: 'xoxp-test', fetchImpl });

describe('slack-web resolveDmChannelForUser', () => {
  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slackweb-test-'));
    brain.initDb(path.join(tempDir, 'brain.db'));
  });
  after(() => {
    try { brain.closeDb(); } catch {}
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  });

  it('returns a cached alias without any API call', async () => {
    brain.setSlackDmAlias('U0EXAMPLE01', 'D0EXAMPLE01');
    const fetchImpl = makeFakeFetch({});
    const got = await slackWeb.resolveDmChannelForUser('U0EXAMPLE01', OPTS(fetchImpl));
    assert.equal(got, 'D0EXAMPLE01');
    assert.equal(fetchImpl.calls.length, 0);
  });

  it('resolves a miss by refreshing the IM list and persists the alias', async () => {
    const fetchImpl = makeFakeFetch({
      'conversations.list': { ok: true, channels: [{ id: 'D999', user: 'UNEW1' }] },
    });
    const got = await slackWeb.resolveDmChannelForUser('UNEW1', OPTS(fetchImpl));
    assert.equal(got, 'D999');
    assert.equal(brain.getSlackDmChannelForUser('UNEW1'), 'D999'); // persisted
    assert.equal(fetchImpl.calls[0].method, 'conversations.list');
  });

  it('falls back to conversations.open when the IM list lacks the user', async () => {
    const fetchImpl = makeFakeFetch({
      'conversations.list': { ok: true, channels: [] },
      'conversations.open': { ok: true, channel: { id: 'DOPENED' } },
    });
    const got = await slackWeb.resolveDmChannelForUser('UOPEN', OPTS(fetchImpl));
    assert.equal(got, 'DOPENED');
    assert.ok(fetchImpl.calls.some((c) => c.method === 'conversations.open'));
  });

  it('returns null (degrades) when open is missing scope', async () => {
    const fetchImpl = makeFakeFetch({
      'conversations.list': { ok: true, channels: [] },
      'conversations.open': { ok: false, error: 'missing_scope' },
    });
    const got = await slackWeb.resolveDmChannelForUser('UNOPE', OPTS(fetchImpl));
    assert.equal(got, null);
  });
});

describe('slack-web deep-link fetch', () => {
  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slackweb-fetch-'));
    brain.initDb(path.join(tempDir, 'brain.db'));
  });
  after(() => {
    try { brain.closeDb(); } catch {}
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  });

  it('fetches a single message by ref via conversations.history', async () => {
    const fetchImpl = makeFakeFetch({
      'conversations.history': { ok: true, messages: [{ ts: '1782003051.755479', text: 'hello', user: 'U1' }] },
    });
    const msg = await slackWeb.fetchMessageByRef({ channelId: 'C0EXAMPLE01', ts: '1782003051.755479' }, OPTS(fetchImpl));
    assert.equal(msg.text, 'hello');
    assert.equal(msg.channelId, 'C0EXAMPLE01');
    assert.equal(fetchImpl.calls[0].method, 'conversations.history');
  });

  it('fetches a threaded message via conversations.replies', async () => {
    const fetchImpl = makeFakeFetch({
      'conversations.replies': { ok: true, messages: [{ ts: '1782003099.000001', text: 'reply', user: 'U2' }] },
    });
    const msg = await slackWeb.fetchMessageByRef(
      { channelId: 'C0EXAMPLE01', ts: '1782003099.000001', threadTs: '1782003051.755479' },
      OPTS(fetchImpl),
    );
    assert.equal(msg.text, 'reply');
    assert.equal(fetchImpl.calls[0].method, 'conversations.replies');
  });

  it('resolves the user-provided exampleco permalink to a message', async () => {
    const fetchImpl = makeFakeFetch({
      'conversations.history': { ok: true, messages: [{ ts: '1782003051.755479', text: 'the linked message', user: 'U3' }] },
    });
    const msg = await slackWeb.fetchMessageByPermalink(
      'https://exampleco.slack.com/archives/C0EXAMPLE01/p1782003051755479',
      OPTS(fetchImpl),
    );
    assert.equal(msg.text, 'the linked message');
    assert.equal(msg.ref.channelId, 'C0EXAMPLE01');
    assert.equal(msg.ref.ts, '1782003051.755479');
  });

  it('returns null for a non-Slack link', async () => {
    const msg = await slackWeb.fetchMessageByPermalink('https://example.com/x', OPTS(makeFakeFetch({})));
    assert.equal(msg, null);
  });
});

// The per-call `onRateLimit: 'throw'` opt surfaces the 429 to a
// caller that wants to govern the lane itself (slack/inbound/governor.js). The
// default path — sleep once, retry once — must stay exactly as it was.
describe('slack-web 429 handling', () => {
  it('a request with no HTTP response is tagged transport, with the token redacted', async () => {
    const fetchImpl = async () => { throw new Error('fetch failed for xoxp-' + 'FIXTURE-SECRET'); };
    await assert.rejects(
      () => slackWeb.slackWebApi('auth.test', {}, { token: 'xoxp-' + 'FIXTURE-SECRET', fetchImpl }),
      (err) => {
        assert.equal(err.transport, true);
        assert.doesNotMatch(err.message, /FIXTURE-SECRET/);
        return true;
      },
    );
  });

  // A 429 is a Response-shaped object: the helper reads `res.status` and
  // `res.headers.get('retry-after')`, and only then calls `res.json()`.
  function makeRateLimitedFetch(retryAfterSeconds, { succeedOnRetry = true } = {}) {
    const calls = [];
    const impl = async (url, init = {}) => {
      const u = new URL(url);
      calls.push({ method: u.pathname.replace('/api/', ''), headers: init.headers });
      if (calls.length > 1 && succeedOnRetry) {
        return { status: 200, headers: { get: () => null }, json: async () => ({ ok: true, messages: [] }) };
      }
      return {
        status: 429,
        headers: { get: (name) => (String(name).toLowerCase() === 'retry-after' ? String(retryAfterSeconds) : null) },
        json: async () => ({ ok: false, error: 'ratelimited' }),
      };
    };
    impl.calls = calls;
    return impl;
  }

  it('throws {slackError:ratelimited, retryAfterMs} and does NOT sleep-and-retry', async () => {
    const fetchImpl = makeRateLimitedFetch(7);
    await assert.rejects(
      () => slackWeb.slackWebApi('conversations.history', { channel: 'C0FIXTURE' }, {
        token: 'xoxp-' + 'FIXTURE-SECRET', fetchImpl, onRateLimit: 'throw',
      }),
      (err) => {
        assert.equal(err.slackError, 'ratelimited');
        assert.equal(err.retryAfterMs, 7000);
        return true;
      },
    );
    assert.equal(fetchImpl.calls.length, 1, 'the throw path must not retry the request');
  });

  it('defaults Retry-After to 1 s when the header is missing', async () => {
    const fetchImpl = async () => ({
      status: 429,
      headers: { get: () => null },
      json: async () => ({ ok: false, error: 'ratelimited' }),
    });
    await assert.rejects(
      () => slackWeb.slackWebApi('conversations.history', {}, { token: 'xoxp-' + 'FIXTURE-SECRET', fetchImpl, onRateLimit: 'throw' }),
      (err) => {
        assert.equal(err.retryAfterMs, 1000);
        return true;
      },
    );
  });

  it('reports the RAW Retry-After, not the 10 s sleep bound (the governor blocks for what Slack advertised)', async () => {
    const fetchImpl = makeRateLimitedFetch(30);
    await assert.rejects(
      () => slackWeb.slackWebApi('conversations.history', {}, { token: 'xoxp-' + 'FIXTURE-SECRET', fetchImpl, onRateLimit: 'throw' }),
      (err) => {
        assert.equal(err.retryAfterMs, 30000);
        return true;
      },
    );
    assert.equal(fetchImpl.calls.length, 1);
  });

  it('the default path still sleeps once and retries the request', async () => {
    const fetchImpl = makeRateLimitedFetch(1);
    const data = await slackWeb.slackWebApi('conversations.history', { channel: 'C0FIXTURE' }, {
      token: 'xoxp-' + 'FIXTURE-SECRET', fetchImpl,
    });
    assert.deepEqual(data, { ok: true, messages: [] });
    assert.equal(fetchImpl.calls.length, 2, 'the default path retries once after sleeping');
  });
});
