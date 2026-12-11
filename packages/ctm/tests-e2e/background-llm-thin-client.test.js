'use strict';

// background-llm.js is a thin client over Memda's routing authority.
//
// CTM builds no second provider system any more (source-scan + a
// behavioral HTTP-shape assertion against a loopback fixture standing in for
// Memda — never the real Memda on 3456/3457).
// The last-ditch branch only fires on a TRANSPORT failure (never on a
// providerChainExhausted 502, never when the user's break-glass disables it),
// carries keep_alive, and its streak surfaces via getBackgroundLlmRouteStats()
// / perf-summary. The "ollama" fixture here is ALSO a loopback http server —
// never real port 11434.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const {
  callBackgroundLlm,
  getBackgroundLlmRouteStats,
  _resetBackgroundLlmRouteStats,
  _resetFallbackRouteStatusCache,
} = require('../lib/background-llm');

// ---------------------------------------------------------------------------
// source-scan (red on base: the earlier file has all of these).
// ---------------------------------------------------------------------------

// Strip full-line `//` comments before scanning — the file's own header
// comment documents (by name) exactly what got deleted, which would
// otherwise false-positive against these same anchors.
function _nonCommentSource(source) {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

test('source-scan: background-llm.js contains no second provider system', () => {
  const source = _nonCommentSource(
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'background-llm.js'), 'utf8')
  );
  assert.doesNotMatch(source, /SELECT[^;]*model_providers/i, 'no model_providers SELECT');
  assert.doesNotMatch(source, /require\(['"].*packages\/agent\/llm\/client['"]\)/, 'no packages/agent/llm/client require');
  assert.doesNotMatch(source, /claude-cli/, 'no claude-cli auth-method branch');
  assert.doesNotMatch(source, /oauth_proxy/, 'no oauth_proxy auth-method branch');
  assert.doesNotMatch(source, /getStoredProviderRow/, 'no getStoredProviderRow resolver');
  assert.doesNotMatch(source, /resolveBackgroundLlmSelection/, 'no resolveBackgroundLlmSelection resolver');
});

test('source-scan: the one resolveBackgroundLlmSelection mention left is a DELETED-comment, not code', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'background-llm.js'), 'utf8');
  const hits = source.split('\n').filter((line) => line.includes('resolveBackgroundLlmSelection'));
  for (const line of hits) assert.match(line.trim(), /^\/\//, `expected a comment line, got: ${line}`);
});

// ---------------------------------------------------------------------------
// Fixture helpers — loopback only.
// ---------------------------------------------------------------------------

function listen(server) {
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

// Fixture standing in for Memda's /api/memda/background/completion.
async function startMemdaFixture(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = null;
    try { body = await readJsonBody(req); } catch { body = null; }
    requests.push({ method: req.method, url: req.url, body });
    await handler(req, res, body);
  });
  const port = await listen(server);
  return { server, port, requests, close: () => new Promise((r) => server.close(r)) };
}

// Fixture standing in for local ollama's /api/chat.
async function startOllamaFixture(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = null;
    try { body = await readJsonBody(req); } catch { body = null; }
    requests.push({ method: req.method, url: req.url, body });
    await handler(req, res, body);
  });
  const port = await listen(server);
  return { server, port, requests, baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

// Save/restore a set of env vars around a test body — never set at module
// top-level (CLAUDE.md), restored unconditionally even on failure.
async function withEnv(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) saved[key] = process.env[key];
  Object.assign(process.env, overrides);
  try {
    await fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

// ---------------------------------------------------------------------------
// behavioral: primary path posts to the endpoint with feature/tier mapped.
// ---------------------------------------------------------------------------

test('behavioral: callBackgroundLlm posts to /api/memda/background/completion and returns canned text', async () => {
  _resetBackgroundLlmRouteStats();
  const memda = await startMemdaFixture((req, res, body) => {
    assert.equal(req.url, '/api/memda/background/completion');
    assert.equal(req.method, 'POST');
    assert.equal(body.feature, 'approval-verify');
    assert.equal(body.taskType, 'approval-verify');
    assert.equal(body.tier, 'fast');
    assert.deepEqual(body.messages, [{ role: 'user', content: 'is this safe?' }]);
    sendJson(res, 200, {
      ok: true,
      text: 'safe',
      model: 'claude-haiku-4-5-20251001',
      provider: 'anthropic',
      usage: { input_tokens: 10, output_tokens: 2 },
      latencyMs: 42,
      fallbackFrom: null,
    });
  });
  try {
    await withEnv({ MEMDA_PORT: String(memda.port) }, async () => {
      const result = await callBackgroundLlm('is this safe?', { task: 'approval-verify', modelTier: 'fast' });
      assert.equal(result.text, 'safe');
      assert.equal(result.provider, 'anthropic');
      assert.match(result.model, /^anthropic:claude-haiku/);
    });
    assert.equal(memda.requests.length, 1);
    const stats = getBackgroundLlmRouteStats();
    assert.equal(stats.features['approval-verify'].viaMemda, 1);
    assert.equal(stats.features['approval-verify'].lastDitchStreak, 0);
  } finally {
    await memda.close();
  }
});

// ---------------------------------------------------------------------------
// The hop requires a listed Ollama route (no "no authority" exemption):
// the hop fires ONLY when a reading of /api/memda/status has listed an
// Ollama route. Since there is no reading yet at test start, that first
// reading comes from ONE bounded status fetch attempted on the SAME
// transport-failing request (a live server whose /background/completion
// handler fails but whose /status handler answers) — carries keep_alive,
// streak increments.
// ---------------------------------------------------------------------------

test('a transport failure hops to last-ditch ollama ONLY when Memda status lists an Ollama route (keep_alive, streak)', async () => {
  _resetBackgroundLlmRouteStats();
  _resetFallbackRouteStatusCache();
  const ollama = await startOllamaFixture((req, res, body) => {
    assert.equal(body.keep_alive, '2m');
    assert.ok(Array.isArray(body.messages));
    sendJson(res, 200, { message: { content: 'local answer' } });
  });
  // One live server: /background/completion fails at transport level (socket
  // destroyed — a real transport failure), /status lists an Ollama route.
  const memda = http.createServer((req, res) => {
    if (req.url === '/api/memda/status') {
      sendJson(res, 200, { data: { fallback_routes: [{ id: 'ollama-1', runtime_type: 'ollama' }] } });
      return;
    }
    req.socket.destroy();
  });
  const port = await listen(memda);
  try {
    await withEnv({ MEMDA_PORT: String(port), OLLAMA_BASE_URL: ollama.baseUrl }, async () => {
      const result = await callBackgroundLlm('summarize', { task: 'session-summary' });
      assert.equal(result.text, 'local answer');
      assert.equal(result.provider, 'ollama');
      assert.equal(result.lastDitch, true);
    });
    assert.equal(ollama.requests.length, 1);
    const stats = getBackgroundLlmRouteStats();
    assert.equal(stats.features['session-summary'].lastDitch, 1);
    assert.equal(stats.features['session-summary'].lastDitchStreak, 1);
    assert.ok(stats.features['session-summary'].streakSince);
  } finally {
    await ollama.close();
    await new Promise((r) => memda.close(r));
    _resetFallbackRouteStatusCache();
  }
});

// ---------------------------------------------------------------------------
// providerChainExhausted 502 is NOT a transport failure -> no hop.
// ---------------------------------------------------------------------------

test('providerChainExhausted 502 propagates without any last-ditch hop', async () => {
  _resetBackgroundLlmRouteStats();
  const memda = await startMemdaFixture((req, res) => {
    sendJson(res, 502, { ok: false, error: 'all providers failed', providerChainExhausted: true });
  });
  const ollama = await startOllamaFixture((req, res) => {
    sendJson(res, 200, { message: { content: 'should never be called' } });
  });
  try {
    await withEnv({ MEMDA_PORT: String(memda.port), OLLAMA_BASE_URL: ollama.baseUrl }, async () => {
      await assert.rejects(
        () => callBackgroundLlm('summarize', { task: 'session-summary' }),
        (err) => {
          assert.match(err.message, /all providers failed/);
          assert.equal(err.providerChainExhausted, true);
          return true;
        }
      );
    });
    assert.equal(ollama.requests.length, 0, 'no last-ditch hop on a chain-exhausted response');
    const stats = getBackgroundLlmRouteStats();
    assert.equal((stats.features['session-summary'] || {}).lastDitch || 0, 0);
  } finally {
    await memda.close();
    await ollama.close();
  }
});

// ---------------------------------------------------------------------------
// The break-glass disables the hop even on a genuine transport error.
// ---------------------------------------------------------------------------

test('CTM_BACKGROUND_LLM_FALLBACK_PROVIDER=none disables the last-ditch hop', async () => {
  _resetBackgroundLlmRouteStats();
  const dead = http.createServer();
  const deadPort = await listen(dead);
  await new Promise((r) => dead.close(r));
  const ollama = await startOllamaFixture((req, res) => {
    sendJson(res, 200, { message: { content: 'should never be called' } });
  });
  try {
    await withEnv(
      { MEMDA_PORT: String(deadPort), OLLAMA_BASE_URL: ollama.baseUrl, CTM_BACKGROUND_LLM_FALLBACK_PROVIDER: 'none' },
      async () => {
        await assert.rejects(() => callBackgroundLlm('summarize', { task: 'session-summary' }));
      }
    );
    assert.equal(ollama.requests.length, 0, 'break-glass disables the hop');
  } finally {
    await ollama.close();
  }
});

// ---------------------------------------------------------------------------
// A non-hop failure (502
// providerChainExhausted, or the break-glass disabling the hop on a genuine
// transport error) must still RECORD the memda error -- it must not vanish
// just because the last-ditch rule forbade the hop on that path.
// ---------------------------------------------------------------------------

test('providerChainExhausted 502 records memdaErrors/lastMemdaError even though it throws and never hops', async () => {
  _resetBackgroundLlmRouteStats();
  const memda = await startMemdaFixture((req, res) => {
    sendJson(res, 502, { ok: false, error: 'all providers failed: providerChainExhausted', providerChainExhausted: true });
  });
  try {
    await withEnv({ MEMDA_PORT: String(memda.port) }, async () => {
      await assert.rejects(
        () => callBackgroundLlm('summarize', { task: 'session-summary' }),
        (err) => {
          assert.match(err.message, /all providers failed/);
          assert.equal(err.providerChainExhausted, true);
          return true;
        }
      );
    });
    const stats = getBackgroundLlmRouteStats();
    const entry = stats.features['session-summary'];
    assert.equal(entry.memdaErrors, 1);
    assert.match(entry.lastMemdaError, /all providers failed/);
    assert.ok(entry.lastMemdaErrorAt);
  } finally {
    await memda.close();
  }
});

test('break-glass-disabled transport failure records memdaErrors/lastMemdaError even though it throws and never hops', async () => {
  _resetBackgroundLlmRouteStats();
  const dead = http.createServer();
  const deadPort = await listen(dead);
  await new Promise((r) => dead.close(r));
  const ollama = await startOllamaFixture((req, res) => {
    sendJson(res, 200, { message: { content: 'should never be called' } });
  });
  try {
    await withEnv(
      { MEMDA_PORT: String(deadPort), OLLAMA_BASE_URL: ollama.baseUrl, CTM_BACKGROUND_LLM_FALLBACK_PROVIDER: 'none' },
      async () => {
        await assert.rejects(() => callBackgroundLlm('summarize', { task: 'session-summary' }));
      }
    );
    assert.equal(ollama.requests.length, 0, 'break-glass disables the hop');
    const stats = getBackgroundLlmRouteStats();
    const entry = stats.features['session-summary'];
    assert.equal(entry.memdaErrors, 1);
    assert.ok(entry.lastMemdaError);
    assert.ok(entry.lastMemdaErrorAt);
  } finally {
    await ollama.close();
  }
});

test('a subsequent success leaves prior memdaErrors history but still resets lastDitchStreak as today', async () => {
  _resetBackgroundLlmRouteStats();
  const memdaFail = await startMemdaFixture((req, res) => {
    sendJson(res, 502, { ok: false, error: 'chain exhausted', providerChainExhausted: true });
  });
  try {
    await withEnv({ MEMDA_PORT: String(memdaFail.port) }, async () => {
      await assert.rejects(() => callBackgroundLlm('summarize', { task: 'session-summary' }));
    });
  } finally {
    await memdaFail.close();
  }
  assert.equal(getBackgroundLlmRouteStats().features['session-summary'].memdaErrors, 1);

  const memdaOk = await startMemdaFixture((req, res) => {
    sendJson(res, 200, { ok: true, text: 'ok', model: 'm', provider: 'anthropic' });
  });
  try {
    await withEnv({ MEMDA_PORT: String(memdaOk.port) }, async () => {
      await callBackgroundLlm('summarize', { task: 'session-summary' });
    });
  } finally {
    await memdaOk.close();
  }
  const stats = getBackgroundLlmRouteStats();
  assert.equal(stats.features['session-summary'].viaMemda, 1);
  assert.equal(stats.features['session-summary'].lastDitchStreak, 0);
  // History (memdaErrors/lastMemdaError) is NOT cleared by a later success --
  // only the last-ditch streak is (existing semantics, unchanged).
  assert.equal(stats.features['session-summary'].memdaErrors, 1);
  assert.ok(stats.features['session-summary'].lastMemdaError);
});

// ---------------------------------------------------------------------------
// A subsequent success via the endpoint resets the streak.
// ---------------------------------------------------------------------------

test('a success via the endpoint resets a prior last-ditch streak', async () => {
  _resetBackgroundLlmRouteStats();
  _resetFallbackRouteStatusCache();
  const ollama = await startOllamaFixture((req, res) => sendJson(res, 200, { message: { content: 'local' } }));
  // Review fix: the hop needs a reading listing Ollama — one live
  // server whose completion handler fails but whose status handler answers.
  const hopMemda = http.createServer((req, res) => {
    if (req.url === '/api/memda/status') {
      sendJson(res, 200, { data: { fallback_routes: [{ id: 'ollama-1', runtime_type: 'ollama' }] } });
      return;
    }
    req.socket.destroy();
  });
  const hopPort = await listen(hopMemda);
  try {
    await withEnv({ MEMDA_PORT: String(hopPort), OLLAMA_BASE_URL: ollama.baseUrl }, async () => {
      await callBackgroundLlm('summarize', { task: 'session-summary' });
    });
    assert.equal(getBackgroundLlmRouteStats().features['session-summary'].lastDitchStreak, 1);

    const memda = await startMemdaFixture((req, res) => {
      sendJson(res, 200, { ok: true, text: 'ok', model: 'm', provider: 'anthropic' });
    });
    try {
      await withEnv({ MEMDA_PORT: String(memda.port) }, async () => {
        await callBackgroundLlm('summarize', { task: 'session-summary' });
      });
    } finally {
      await memda.close();
    }
    const stats = getBackgroundLlmRouteStats();
    assert.equal(stats.features['session-summary'].lastDitchStreak, 0);
    assert.equal(stats.features['session-summary'].streakSince, null);
    assert.equal(stats.features['session-summary'].viaMemda, 1);
  } finally {
    await ollama.close();
    await new Promise((r) => hopMemda.close(r));
    _resetFallbackRouteStatusCache();
  }
});

// ---------------------------------------------------------------------------
// No "no authority" exemption: status without an Ollama
// route means no hop, even on the very FIRST transport failure (there is no
// reading yet, so the decision awaits one bounded status fetch — see
// _ollamaRouteListed) — the call fails with the original transport error.
// ---------------------------------------------------------------------------

test('status without an Ollama route in the stored list => no Ollama fetch, ever — call fails with the transport error', async () => {
  _resetBackgroundLlmRouteStats();
  _resetFallbackRouteStatusCache();
  const ollama = await startOllamaFixture((req, res) => sendJson(res, 200, { message: { content: 'should not be called' } }));
  // One live server: /status answers with NO ollama route, /background/completion
  // destroys the socket (a real transport failure) — both hit the SAME
  // reachable process, exactly the scenario the reading exists to decide.
  const memda = http.createServer((req, res) => {
    if (req.url === '/api/memda/status') {
      sendJson(res, 200, { data: { fallback_routes: [{ id: 'anthropic-1', runtime_type: 'anthropic' }] } });
      return;
    }
    req.socket.destroy();
  });
  const port = await listen(memda);
  try {
    await withEnv({ MEMDA_PORT: String(port), OLLAMA_BASE_URL: ollama.baseUrl }, async () => {
      await assert.rejects(() => callBackgroundLlm('summarize', { task: 'session-summary' }));
    });
    assert.equal(ollama.requests.length, 0, 'no reading ever listed Ollama — the hop never fires, not even on the first failure');
  } finally {
    await new Promise((r) => memda.close(r));
    await ollama.close();
    _resetFallbackRouteStatusCache();
  }
});

// Review fix: with NO reading at all and the status
// endpoint unreachable too (Memda fully down), the hop fails CLOSED — there is
// no "no authority => allow" branch — and the failure is surfaced on the thrown
// error rather than swallowed.
test('no reading at all and status unreachable => no Ollama hop (fail closed), reason surfaced on the error', async () => {
  _resetBackgroundLlmRouteStats();
  _resetFallbackRouteStatusCache();
  const dead = http.createServer();
  const deadPort = await listen(dead);
  await new Promise((r) => dead.close(r));
  const ollama = await startOllamaFixture((req, res) => sendJson(res, 200, { message: { content: 'should not be called' } }));
  try {
    await withEnv({ MEMDA_PORT: String(deadPort), OLLAMA_BASE_URL: ollama.baseUrl }, async () => {
      await assert.rejects(
        () => callBackgroundLlm('summarize', { task: 'session-summary' }),
        (err) => /^fallback_list_unreadable/.test(String(err.lastDitchSkipped || '')),
      );
    });
    assert.equal(ollama.requests.length, 0, 'no reading => no hop');
  } finally {
    await ollama.close();
    _resetFallbackRouteStatusCache();
  }
});

// The decision uses the LAST-KNOWN reading: once a reading lists Ollama, a later
// failure with Memda completely down (status unreachable) still hops.
test('the last-known reading gates a later failure even when status is unreachable', async () => {
  _resetBackgroundLlmRouteStats();
  _resetFallbackRouteStatusCache();
  const ollama = await startOllamaFixture((req, res) => sendJson(res, 200, { message: { content: 'local answer' } }));
  const memda = http.createServer((req, res) => {
    if (req.url === '/api/memda/status') {
      sendJson(res, 200, { data: { fallback_routes: [{ id: 'ollama-1', runtime_type: 'ollama' }] } });
      return;
    }
    req.socket.destroy();
  });
  const port = await listen(memda);
  try {
    await withEnv({ MEMDA_PORT: String(port), OLLAMA_BASE_URL: ollama.baseUrl }, async () => {
      await callBackgroundLlm('summarize', { task: 'session-summary' }); // reading lands (first bounded fetch)
    });
    await new Promise((r) => memda.close(r)); // Memda is now fully down
    await withEnv({ MEMDA_PORT: String(port), OLLAMA_BASE_URL: ollama.baseUrl }, async () => {
      const result = await callBackgroundLlm('summarize', { task: 'session-summary' });
      assert.equal(result.provider, 'ollama', 'last-known reading lists Ollama => hop allowed with no live status');
    });
    assert.equal(ollama.requests.length, 2);
  } finally {
    await ollama.close();
    _resetFallbackRouteStatusCache();
  }
});
