'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');
const { waitFor } = require('../../../tools/wait-for');

const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');

// No deadline of its own: the promise settles on the
// response line it waits for, or on the child's own exit -- both observable
// terminal events. A child that neither answers nor exits is bounded by the
// file's hang guard instead of a short wall-clock verdict.
function waitForResponse(child, id) {
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const onStderr = (chunk) => { stderr += chunk; };
  child.stderr.on('data', onStderr);
  return new Promise((resolve, reject) => {
    // One shared teardown owns every listener this call added -- stdout, stderr and the
    // child's own exit -- so BOTH settlement paths leave nothing behind. A caller that
    // re-issues the same id (a retry loop) must not accumulate any of them; the stderr
    // listener used to survive resolve and piled up one per request.
    const cleanup = () => {
      child.off('exit', onExit);
      child.stdout.off('data', onData);
      child.stderr.off('data', onStderr);
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`child exited before response ${id} (${code ?? signal}); stderr=${stderr}`));
    };
    const onData = (chunk) => {
      stdout += chunk;
      for (const line of stdout.split('\n').filter(Boolean)) {
        const message = JSON.parse(line);
        if (message.id !== id) continue;
        cleanup();
        resolve({ message });
      }
    };
    child.once('exit', onExit);
    child.stdout.on('data', onData);
  });
}

// The cooldown must be long enough that the second stdio round-trip lands INSIDE it
// on any host: with a 100 ms cooldown, a slow round-trip (a heavily loaded host)
// leaves `transport` undefined because the breaker was already half-open and
// forwarded call 2 to the wedged daemon, turning the fast-fail probe into a timeout.
// The half-open probe waits the whole cooldown explicitly, so it never races.
const BREAKER_COOLDOWN_MS = 3000;

test('cancels a wedged daemon request, fast-fails during cooldown, and recovers half-open', async () => {
  const sockets = new Set();
  let requests = 0;
  let healthy = false;
  const daemon = http.createServer((req, res) => {
    requests += 1;
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (!healthy) return;
      const message = JSON.parse(raw || '{}');
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [{ type: 'text', text: '{"source":"daemon"}' }],
          structuredContent: { source: 'daemon' },
        },
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  daemon.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    daemon.once('error', reject);
    daemon.listen(0, '127.0.0.1', resolve);
  });

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-breaker-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-breaker-data-'));
  const child = spawn(process.execPath, [script], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      HOME: home,
      MEMDA_DATA_DIR: data,
      MEMDA_PORT: String(daemon.address().port),
      MEMDA_MCP_PROXY_TIMEOUT_MS: '100',
      MEMDA_MCP_BREAKER_COOLDOWN_MS: String(BREAKER_COOLDOWN_MS),
      MEMDA_MCP_EMBEDDED_DB: '0',
      MEMDA_NOTIFICATIONS: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const call = (id) => {
    const response = waitForResponse(child, id);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'memda_memory_status', arguments: {} },
    })}\n`);
    return response;
  };

  try {
    const first = await call(1);
    assert.equal(first.message.result.isError, true);
    assert.equal(first.message.result.structuredContent.code, 'memda_mcp_tool_timeout');
    // No wall-clock budget here: `first` includes the child's own boot, which is
    // sub-second on a quiet host and several seconds on a heavily loaded one.
    // The proxy timeout is proven by its error code above and by the destroyed
    // socket below.
    // The daemon's own socket close is the causal barrier: wait on the
    // state, never on a delay.
    await waitFor(() => sockets.size === 0, { label: 'timed-out daemon socket destroyed' });
    assert.equal(sockets.size, 0, 'timed-out daemon socket must be destroyed');

    const second = await call(2);
    assert.equal(second.message.result.structuredContent.ok, false);
    assert.equal(second.message.result.structuredContent.transport.breaker.state, 'open');
    // The fast-fail is proven structurally: the breaker is open, the response is not
    // a proxy timeout, and the daemon saw no second request -- not by a wall-clock
    // stdio round-trip budget.
    assert.notEqual(second.message.result.structuredContent.code, 'memda_mcp_tool_timeout', 'open breaker must not wait out the proxy timeout');
    assert.equal(requests, 1, 'open breaker must not contact the daemon');

    healthy = true;
    await new Promise((resolve) => setTimeout(resolve, BREAKER_COOLDOWN_MS + 100));
    const third = await call(3);
    assert.equal(third.message.result.structuredContent.source, 'daemon');
    // Recovery is two requests -- the breaker's own tools/list probe, then the caller's
    // tools/call (the caller's message is never the probe). Request 1 was the wedged call above;
    // the fast-failed request 2 never reached the daemon.
    assert.equal(requests, 3, 'half-open recovery issues one readiness probe plus one caller-owned request');
  } finally {
    child.stdin.end();
    await once(child, 'exit');
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => daemon.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('breaker rollout kill switch preserves one caller-owned request per tool call', async () => {
  let requests = 0;
  const daemon = http.createServer((req) => {
    requests += 1;
    req.socket.destroy();
  });
  await new Promise((resolve, reject) => {
    daemon.once('error', reject);
    daemon.listen(0, '127.0.0.1', resolve);
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-breaker-off-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-breaker-off-data-'));
  const child = spawn(process.execPath, [script], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      HOME: home,
      MEMDA_DATA_DIR: data,
      MEMDA_PORT: String(daemon.address().port),
      MEMDA_MCP_PROXY_TIMEOUT_MS: '200',
      MEMDA_MCP_DAEMON_BREAKER: '0',
      MEMDA_MCP_EMBEDDED_DB: '0',
      MEMDA_NOTIFICATIONS: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const call = (id) => {
    const response = waitForResponse(child, id);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'memda_memory_status', arguments: {} },
    })}\n`);
    return response;
  };

  try {
    const first = await call(11);
    const second = await call(12);
    assert.equal(first.message.result.structuredContent.transport.breaker.state, 'disabled');
    assert.equal(second.message.result.structuredContent.transport.breaker.state, 'disabled');
    assert.equal(requests, 2);
  } finally {
    child.stdin.end();
    await once(child, 'exit');
    await new Promise((resolve) => daemon.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('oversized daemon responses become bounded JSON-RPC errors without dropping stdio', async () => {
  const oversized = 'x'.repeat(4 * 1024 * 1024 + 1024);
  const daemon = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const message = JSON.parse(raw || '{}');
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: oversized }] },
      });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise((resolve, reject) => {
    daemon.once('error', reject);
    daemon.listen(0, '127.0.0.1', resolve);
  });

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-oversize-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-oversize-data-'));
  const child = spawn(process.execPath, [script], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      HOME: home,
      MEMDA_DATA_DIR: data,
      MEMDA_PORT: String(daemon.address().port),
      MEMDA_MCP_EMBEDDED_DB: '0',
      MEMDA_NOTIFICATIONS: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    const pending = waitForResponse(child, 31);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: { name: 'memda_memory_status', arguments: {} },
    })}\n`);
    const result = await pending;
    assert.equal(result.message.error.data.code, 'MEMDA_MCP_RESPONSE_TOO_LARGE');
    assert.ok(result.message.error.data.resultBytes > result.message.error.data.maxResultBytes);
    assert.equal(child.exitCode, null, 'stdio process must remain available after the oversized call');
  } finally {
    child.stdin.end();
    await once(child, 'exit');
    await new Promise(resolve => daemon.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// The two documented answers of the stdio proxy while the leased daemon port is unbound.
// The DEGRADED fast-fail (`_degradedStatusPayload`, mcp-stdio-replies.js) is what arrives when the
// breaker refuses before sending anything -- notably while its cooldown is still running -- and the
// TYPED RECOVERING refusal (`_daemonRecoveringResponseOne`) is what arrives when the cooldown has
// elapsed and the breaker's OWN half-open readiness probe ran and failed. `initialize` already
// opened the breaker (its lead-guidance read goes through the breaker to the unbound port), so which
// of the two a call gets is decided only by how long the client took to send it: a case that asserts
// one shape alone is racing the cooldown, not testing the contract.
//
// Classify by each phase's OWN strict payload and return null for everything else -- a success while
// the daemon is down, a transport timeout standing in for a refusal, or any unknown shape is a
// contract violation, never something a caller may retry past.
function daemonUnavailablePhase(message, port) {
  const result = message?.result;
  const payload = result?.structuredContent;
  if (!payload || typeof payload !== 'object') return null;

  if (payload.code === 'memda_daemon_unavailable') {
    if (payload.ok !== false || payload.mode !== 'stdio-degraded' || payload.daemon_ready !== false) return null;
    if (payload.transport?.daemon_port !== port) return null; // names the daemon it could not reach
    if (result.isError === true) return null; // the degraded status reply is a result, not an error
    return 'degraded';
  }

  const refusal = payload.error;
  if (refusal?.code === 'MEMDA_MCP_DAEMON_RECOVERING') {
    if (result.isError !== true) return null;
    if (!(refusal.retry_after_ms > 0)) return null;
    if (refusal.resumed !== 0) return null; // memda_memory_status is a one-attempt tool
    if (refusal.breaker?.state !== 'open') return null;
    return 'recovering';
  }

  return null;
}

test('an initialized stdio client recovers explicitly after the daemon restarts', async () => {
  // The child must be told a port before it spawns, and the `daemon` below
  // rebinds that SAME number later to exercise restart recovery -- lease it
  // instead of bind-then-close.
  const port = await pickPortNumber();

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-breaker-restart-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-breaker-restart-data-'));
  const child = spawn(process.execPath, [script], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      HOME: home,
      MEMDA_DATA_DIR: data,
      MEMDA_PORT: String(port),
      MEMDA_MCP_PROXY_TIMEOUT_MS: '100',
      MEMDA_MCP_BREAKER_COOLDOWN_MS: '50',
      MEMDA_MCP_EMBEDDED_DB: '0',
      MEMDA_NOTIFICATIONS: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let daemon = null;
  const request = (message) => {
    const pending = waitForResponse(child, message.id);
    child.stdin.write(`${JSON.stringify(message)}\n`);
    return pending;
  };

  try {
    const initialized = await request({
      jsonrpc: '2.0', id: 21, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'restart-test', version: '1' } },
    });
    assert.equal(initialized.message.result.serverInfo.name, 'memda');

    const unavailable = await request({
      jsonrpc: '2.0', id: 22, method: 'tools/call',
      params: { name: 'memda_memory_status', arguments: {} },
    });
    // Both documented refusals are correct here; see daemonUnavailablePhase above.
    assert.ok(
      daemonUnavailablePhase(unavailable.message, port),
      `an unreachable daemon must answer with the degraded fast-fail or the recovering refusal, got ${JSON.stringify(unavailable.message)}`,
    );

    daemon = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const message = JSON.parse(raw || '{}');
        const body = JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            content: [{ type: 'text', text: '{"recovered":true}' }],
            structuredContent: { recovered: true },
          },
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
      });
    });
    await new Promise((resolve, reject) => {
      daemon.once('error', reject);
      daemon.listen(port, '127.0.0.1', resolve);
    });
    // The breaker's own cooldown is a production timer inside the child, so it
    // can neither be shrunk nor faked from here: re-issue the request until the
    // child's half-open probe reaches the rebound daemon (wait on the asserted
    // state -- instead of sleeping past the cooldown). A fast-fail
    // reply while the breaker is still open is simply retried.
    let attempt = 0;
    const recovered = await waitFor(async () => {
      attempt += 1;
      const reply = await request({
        jsonrpc: '2.0', id: 30 + attempt, method: 'tools/call',
        params: { name: 'memda_memory_status', arguments: {} },
      });
      if (reply.message.result?.structuredContent?.recovered === true) return reply;
      // Every pre-recovery attempt must still be one of the two documented refusals: a transport
      // timeout, an unknown error or a bare success is a contract violation, not a reply to retry.
      assert.ok(
        daemonUnavailablePhase(reply.message, port),
        `a pre-recovery attempt must be a documented refusal, got ${JSON.stringify(reply.message)}`,
      );
      return null;
    }, { label: 'stdio client recovers after the daemon restarts' });
    assert.equal(recovered.message.result.structuredContent.recovered, true);
    assert.notEqual(recovered.message.result.isError, true, 'the recovered answer is the daemon result, not an error');
  } finally {
    child.stdin.end();
    await once(child, 'exit');
    if (daemon) await new Promise((resolve) => daemon.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// The breaker's readiness probe is its own tools/list request, so a
// long-poll admitted right after a restart is NOT the probe and keeps its full deadline.
// The fake daemon answers tools/list at once and the landing wait only after 3 s -- far past
// the 1 s probe window that used to truncate it. Before the fix this call came back as
// `memda_mcp_tool_timeout`/`timeout_ms: 1000` and the daemon never saw a tools/call.
test('a probe admission sends one tools/list first, then the caller keeps its full deadline', async () => {
  const port = await pickPortNumber();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-probe-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-probe-data-'));

  // No MEMDA_MCP_PROXY_TIMEOUT_MS: the landing wait must be held to its own 545 s deadline,
  // so a probe-capped request is the only way this call can fail before the 3 s answer.
  const child = spawn(process.execPath, [script], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      HOME: home,
      MEMDA_DATA_DIR: data,
      MEMDA_PORT: String(port),
      MEMDA_MCP_BREAKER_COOLDOWN_MS: '300',
      MEMDA_MCP_EMBEDDED_DB: '0',
      MEMDA_NOTIFICATIONS: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let daemon = null;
  const sockets = new Set();
  const methods = [];
  const request = (message) => {
    const pending = waitForResponse(child, message.id);
    child.stdin.write(`${JSON.stringify(message)}\n`);
    return pending;
  };

  try {
    // 1. Nothing is listening -> the first call is a reachability failure that opens the breaker.
    // A NON-resumable tool opens it: a landing wait is re-issued until its
    // budget runs out, so it is the one-attempt tools that still answer at once here.
    const down = await request({
      jsonrpc: '2.0', id: 41, method: 'tools/call',
      params: { name: 'memda_memory_status', arguments: {} },
    });
    assert.equal(down.message.result.structuredContent.code, 'memda_daemon_unavailable');

    // 2. The daemon comes back on the same port; the caller's call is admitted as the probe.
    daemon = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const message = JSON.parse(raw || '{}');
        methods.push(message.method);
        const reply = (result) => {
          const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
        };
        if (message.method === 'tools/list') {
          reply({ tools: [] });
          return;
        }
        setTimeout(() => {
          // A caller that already gave up (a probe-capped proxy destroys the socket at 1 s)
          // leaves nothing to answer: skip the write instead of throwing on a dead response.
          if (res.writableEnded || res.destroyed) return;
          reply({
            content: [{ type: 'text', text: '{"landed":true}' }],
            structuredContent: { landed: true, source: 'fake-daemon' },
          });
        }, 3000);
      });
    });
    daemon.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
      daemon.once('error', reject);
      daemon.listen(port, '127.0.0.1', resolve);
    });

    // The breaker's cooldown is a production timer inside the child (300 ms here), so it can
    // neither be shrunk nor faked from here: re-issue the call until the child's probe reaches
    // the rebound daemon and the caller is served (wait on the asserted state --
    // instead of sleeping past the cooldown). An attempt made while the breaker is still open
    // fast-fails WITHOUT contacting the daemon (requests stay at the one wedged call above), so
    // exactly one readiness probe and one caller-owned tools/call ever reach it.
    let attempt = 0;
    const reply = await waitFor(async () => {
      attempt += 1;
      const candidate = await request({
        jsonrpc: '2.0', id: 100 + attempt, method: 'tools/call',
        params: { name: 'memda_landing_wait', arguments: { job_id: 'ri-1' } },
      });
      return candidate.message.result?.structuredContent?.landed === true ? candidate : null;
    }, { label: 'the caller is served once the probe recovers the breaker' });

    // The daemon's answer only exists after 3 s, so receiving it at all is proof the caller was
    // NOT held to the 1 s probe window (a probe-capped call came back as memda_mcp_tool_timeout
    // and never saw this result at all).
    assert.notEqual(reply.message.result.isError, true, 'the caller must not get a transport-deadline error');
    assert.equal(reply.message.result.structuredContent.source, 'fake-daemon');
    assert.deepEqual(methods, ['tools/list', 'tools/call'], 'exactly one readiness probe, then the caller\'s own call');
    assert.equal(child.exitCode, null, 'stdio process stays available');
  } finally {
    child.stdin.end();
    await once(child, 'exit');
    for (const socket of sockets) socket.destroy();
    if (daemon) await new Promise((resolve) => daemon.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// The probe fails while the daemon is still wedged, so the caller gets the
// typed "recovering" refusal -- and the fake daemon never sees its tools/call at all.
test('a failed probe refuses the caller with MEMDA_MCP_DAEMON_RECOVERING and never sends its tools/call', async () => {
  const port = await pickPortNumber();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-probe-down-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-probe-down-data-'));
  const child = spawn(process.execPath, [script], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      HOME: home,
      MEMDA_DATA_DIR: data,
      MEMDA_PORT: String(port),
      MEMDA_MCP_BREAKER_COOLDOWN_MS: '300',
      MEMDA_MCP_EMBEDDED_DB: '0',
      MEMDA_NOTIFICATIONS: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let daemon = null;
  const sockets = new Set();
  const methods = [];
  // waitForResponse owns one stderr 'data' listener per call,
  // and this test re-issues its request in a retry loop. Take the count before the request and
  // require it back at that same baseline once the response has settled: a listener that outlives
  // its call trips here on the FIRST request instead of accumulating into a
  // MaxListenersExceededWarning many requests later. This is a direct causal barrier on cleanup,
  // never a sleep or a listener-limit bump.
  const stderrDataListeners = () => child.stderr.listenerCount('data');
  const stderrBaseline = stderrDataListeners();
  const request = async (message) => {
    assert.equal(stderrDataListeners(), stderrBaseline, 'no stderr listener may be left over before a request');
    const pending = waitForResponse(child, message.id);
    child.stdin.write(`${JSON.stringify(message)}\n`);
    const reply = await pending;
    assert.equal(
      stderrDataListeners(), stderrBaseline,
      `waitForResponse must drop its stderr listener once it settles (baseline ${stderrBaseline}, now ${stderrDataListeners()})`,
    );
    return reply;
  };

  try {
    // A non-resumable tool -- a landing wait is re-issued while budget
    // remains, so the one-attempt class is what reaches this refusal directly.
    const down = await request({
      jsonrpc: '2.0', id: 51, method: 'tools/call',
      params: { name: 'memda_memory_status', arguments: {} },
    });
    assert.equal(down.message.result.structuredContent.code, 'memda_daemon_unavailable');

    // The daemon is bound but wedged: it reads the request and never answers, so the probe can
    // only fail (its own 1 s timeout) while the socket still records what arrived.
    daemon = http.createServer((req) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => { methods.push(JSON.parse(raw || '{}').method); });
    });
    daemon.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
      daemon.once('error', reject);
      daemon.listen(port, '127.0.0.1', resolve);
    });

    // Re-issue until the child's cooldown has elapsed (an attempt made earlier fast-fails
    // without contacting the daemon) and the probe has failed against the wedged socket. The
    // only request the daemon can ever see is that probe.
    let attempt = 0;
    const refused = await waitFor(async () => {
      attempt += 1;
      const candidate = await request({
        jsonrpc: '2.0', id: 200 + attempt, method: 'tools/call',
        params: { name: 'memda_memory_status', arguments: {} },
      });
      return candidate.message.result?.structuredContent?.error?.code === 'MEMDA_MCP_DAEMON_RECOVERING' ? candidate : null;
    }, { label: 'the failed probe turns into a MEMDA_MCP_DAEMON_RECOVERING refusal' });

    assert.equal(refused.message.result.isError, true);
    assert.equal(refused.message.result.structuredContent.error.code, 'MEMDA_MCP_DAEMON_RECOVERING');
    assert.ok(refused.message.result.structuredContent.error.retry_after_ms > 0, 'retry_after_ms must be positive');
    assert.deepEqual(methods, ['tools/list'], 'the caller\'s tools/call is never sent after a failed probe');
  } finally {
    child.stdin.end();
    await once(child, 'exit');
    for (const socket of sockets) socket.destroy();
    if (daemon) await new Promise((resolve) => daemon.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// A CTM restart kills the Memda daemon (CTM's child) in the middle
// of a lead's wait, but never the stdio proxy (Claude Code's child). Both wait tools recompute
// their whole answer from CTM on every call, so the proxy re-issues the SAME request (same id,
// same args) with the caller's remaining budget instead of handing the lead a "socket hang up".
const WAIT_BUDGET_MS = 20000;
const DROP_AFTER_MS = 2000;
const DAEMON_DOWN_MS = 3000;

test('a landing wait is re-issued across a daemon restart with the remaining budget', async () => {
  const port = await pickPortNumber();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-resume-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-resume-data-'));
  const child = spawn(process.execPath, [script], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      HOME: home,
      MEMDA_DATA_DIR: data,
      MEMDA_PORT: String(port),
      MEMDA_MCP_BREAKER_COOLDOWN_MS: '700',
      MEMDA_MCP_EMBEDDED_DB: '0',
      MEMDA_NOTIFICATIONS: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const sockets = new Set();
  const seen = [];
  let phase = 'drop';
  const startDaemon = () => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const message = JSON.parse(raw || '{}');
        if (message.method === 'tools/list') { // the breaker's own readiness probe
          seen.push({ method: 'tools/list' });
          const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [] } });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
          return;
        }
        seen.push({ method: 'tools/call', name: message.params?.name, id: message.id, arguments: message.params?.arguments });
        if (phase === 'drop') { // the daemon dies mid-call (a CTM restart killing its child)
          setTimeout(() => req.socket.destroy(), DROP_AFTER_MS);
          return;
        }
        const body = JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            content: [{ type: 'text', text: '{"woke_on":"terminal"}' }],
            structuredContent: { job: { id: 'ri-9', state: 'landed' }, woke_on: 'terminal' },
          },
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
      });
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(server));
    });
  };

  let daemon = null;
  try {
    daemon = await startDaemon();
    const startedAt = Date.now();
    const pending = waitForResponse(child, 61);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0', id: 61, method: 'tools/call',
      params: { name: 'memda_landing_wait', arguments: { jobId: 'ri-9', timeout_ms: WAIT_BUDGET_MS } },
    })}\n`);

    // The daemon's own socket drop is the causal barrier: wait for the first call to arrive, stop
    // accepting new ones (the socket already in flight still dies at DROP_AFTER_MS), and come back
    // on the SAME port after ~3 s.
    await waitFor(() => seen.length > 0, { label: 'the first landing wait reached the daemon' });
    await new Promise((resolve) => setTimeout(resolve, DROP_AFTER_MS - 200));
    daemon.close();
    await new Promise((resolve) => setTimeout(resolve, DAEMON_DOWN_MS));
    phase = 'answer';
    daemon = await startDaemon();

    const reply = await pending;
    const elapsed = Date.now() - startedAt;
    assert.notEqual(reply.message.result.isError, true, 'the lead gets the landed answer, not an error');
    assert.equal(reply.message.result.structuredContent.woke_on, 'terminal');
    assert.ok(elapsed < WAIT_BUDGET_MS + 5000, `total ${elapsed}ms stays inside the budget plus the 5 s proxy margin`);

    // The re-issue is the SAME call -- same JSON-RPC id, same arguments -- with the budget
    // reduced to what is left of the caller's own. The exact remaining-budget arithmetic (19 000
    // after 1 000 ms elapsed) and the stop at the 1 s floor are pinned under a virtual clock in
    // tests/mcp-daemon-breaker.test.js, so no wall-clock tolerance is asserted here.
    const calls = seen.filter((entry) => entry.method === 'tools/call');
    assert.ok(calls.length >= 2, 'the wait is re-issued after the socket drop');
    const reissued = calls[calls.length - 1];
    assert.equal(calls[0].arguments.timeout_ms, WAIT_BUDGET_MS, 'the first attempt keeps the caller\'s own budget');
    assert.equal(reissued.name, 'memda_landing_wait', 'the same tool is re-issued');
    assert.equal(reissued.id, calls[0].id, 'the re-issue keeps the caller\'s JSON-RPC id');
    assert.deepEqual(reissued.arguments, { ...calls[0].arguments, timeout_ms: reissued.arguments.timeout_ms }, 'nothing but the budget is touched');
    assert.ok(reissued.arguments.timeout_ms >= 1000, 'a re-issue never carries a sub-second budget');
    assert.ok(reissued.arguments.timeout_ms < WAIT_BUDGET_MS, 'the re-issue carries the REMAINING budget, never the original');
    assert.equal(child.exitCode, null, 'the stdio process stays available');
  } finally {
    child.stdin.end();
    await once(child, 'exit');
    for (const socket of sockets) socket.destroy();
    if (daemon) await new Promise((resolve) => daemon.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// The daemon never comes back. The lead gets a typed refusal -- carrying
// the re-issue count -- instead of a fabricated woke_on:'timeout'. The daemon accepts every
// connection and then hangs up without answering (a restarted process whose worker is not up
// yet), so its own request log is the attempt counter; the exact budget stop is pinned under a
// virtual clock in tests/mcp-daemon-breaker.test.js (attempts === 5, now >= 4000).
test('a daemon that stays down past the budget gives the typed refusal with resumed >= 1', async () => {
  const seen = [];
  const daemon = http.createServer((req) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      seen.push({ method: JSON.parse(raw || '{}').method });
      req.socket.destroy(); // never answers: the daemon is down for the whole budget
    });
  });
  await new Promise((resolve, reject) => {
    daemon.once('error', reject);
    daemon.listen(0, '127.0.0.1', resolve);
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-resume-down-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-resume-down-data-'));
  const child = spawn(process.execPath, [script], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      HOME: home,
      MEMDA_DATA_DIR: data,
      MEMDA_PORT: String(daemon.address().port),
      MEMDA_MCP_BREAKER_COOLDOWN_MS: '700',
      MEMDA_MCP_EMBEDDED_DB: '0',
      MEMDA_NOTIFICATIONS: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    const pending = waitForResponse(child, 71);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0', id: 71, method: 'tools/call',
      params: { name: 'memda_landing_wait', arguments: { jobId: 'ri-3', timeout_ms: 4000 } },
    })}\n`);
    const reply = await pending;

    assert.equal(reply.message.result.isError, true);
    assert.equal(reply.message.result.structuredContent.error.code, 'MEMDA_MCP_DAEMON_RECOVERING');
    assert.ok(reply.message.result.structuredContent.error.resumed >= 1, 'the proxy re-issued at least once');
    assert.ok(seen.length >= 2, `the proxy kept knocking instead of giving up after one attempt (${seen.length} requests)`);
    assert.equal(child.exitCode, null, 'the stdio process stays available');
  } finally {
    child.stdin.end();
    await once(child, 'exit');
    await new Promise((resolve) => daemon.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// Only the two read-only wait tools are re-issued. hub_exec, ask_memda and a
// launch tool each reach the daemon exactly once after a reachability failure. The breaker is off
// so the count is about the re-issue decision alone, not about breaker admission.
test('hub_exec, ask_memda and memda_delegate_implementation are sent exactly once after a reachability failure', async () => {
  const seen = [];
  const daemon = http.createServer((req) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const message = JSON.parse(raw || '{}');
      if (message.method === 'tools/call') seen.push(message.params?.name);
      req.socket.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    daemon.once('error', reject);
    daemon.listen(0, '127.0.0.1', resolve);
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-resume-once-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-resume-once-data-'));
  const child = spawn(process.execPath, [script], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      HOME: home,
      MEMDA_DATA_DIR: data,
      MEMDA_PORT: String(daemon.address().port),
      MEMDA_API_TOKEN: 'test-bearer-token', // The launch tool's caller door needs the runtime bearer
      MEMDA_MCP_PROXY_TIMEOUT_MS: '300',
      MEMDA_MCP_DAEMON_BREAKER: '0',
      MEMDA_MCP_EMBEDDED_DB: '0',
      MEMDA_NOTIFICATIONS: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    const tools = ['hub_exec', 'ask_memda', 'memda_delegate_implementation'];
    for (let index = 0; index < tools.length; index += 1) {
      const id = 81 + index;
      const pending = waitForResponse(child, id);
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0', id, method: 'tools/call',
        params: {
          name: tools[index],
          arguments: tools[index] === 'memda_delegate_implementation' ? { brief_path: '/repo/b.md', cwd: '/repo' } : {},
        },
      })}\n`);
      const reply = await pending;
      assert.equal(reply.message.result.isError, true, `${tools[index]} reports the transport failure`);
    }
    assert.deepEqual(seen, tools, 'each non-resumable tool is sent exactly once');
  } finally {
    child.stdin.end();
    await once(child, 'exit');
    await new Promise((resolve) => daemon.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});
