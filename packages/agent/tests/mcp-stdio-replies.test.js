'use strict';

// The degraded tool-call reply of the stdio proxy must say WHY the daemon was unreachable. A Codex
// session's managed Memda MCP child reported `connect EPERM 127.0.0.1:3457` and the old text
// ("Memda daemon is not ready") pointed the reader at a stopped service instead of at the sandbox.
//
// No test here touches the real /proc: every probe is built with an injected platform/pid and a
// fake reader, and the reply-level cases pass that probe into the builder.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMcpStdioReplies, createSandboxProbe, TIMEOUT_MS_TOOLS } = require('../lib/mcp-stdio-replies');
const { MCP_TOOLS } = require('../mcp-contract');
const {
  classifyTimeoutCause,
  livenessFilePath,
  lifecycleFilePath,
  resolveInstanceTag,
  defaultIsPidAlive,
} = require('../lib/mcp-daemon-liveness');
const { EventLoopWatchdogClient } = require('../lib/event-loop-watchdog-client');
const { waitFor } = require('../../../tools/wait-for.js');

function transportError(message, code) {
  const err = new Error(message);
  if (code !== undefined) err.code = code;
  return err;
}

// One /proc/<pid>/{comm,stat} reader over an in-memory ancestry:
//   { 100: { comm: 'node', ppid: 99 }, 99: { comm: 'codex-linux-sandbox', ppid: 0 } }
// A pid absent from the map throws ENOENT, exactly like a vanished process.
function fakeProcReader(rows, counter) {
  return (file) => {
    if (counter) counter.reads += 1;
    const match = /^\/proc\/(\d+)\/(comm|stat)$/.exec(String(file));
    if (!match) throw new Error(`the probe must only read /proc/<pid>/{comm,stat}, not ${file}`);
    const pid = Number(match[1]);
    const row = rows[pid];
    if (!row) {
      const err = new Error(`ENOENT: no such file or directory, open '${file}'`);
      err.code = 'ENOENT';
      throw err;
    }
    if (match[2] === 'comm') return `${row.comm}\n`;
    return `${pid} (${row.comm}) ${row.state || 'S'} ${row.ppid} 1 1 0 -1 4194560\n`;
  };
}

// The probe the reply builder runs, over a linux ancestry that never exists on this host. The walk
// starts at the top of the fixture chain: the pid that no other row names as its ppid.
function startPidOf(rows) {
  const pids = Object.keys(rows).map(Number);
  const parents = new Set(pids.map((pid) => rows[pid].ppid));
  return pids.find((pid) => !parents.has(pid)) ?? pids[0];
}

function probeOver(rows, options = {}) {
  return createSandboxProbe({
    platform: 'linux',
    pid: options.pid || startPidOf(rows),
    read: fakeProcReader(rows, options.counter),
  });
}

function repliesWith(sandboxProbe) {
  return createMcpStdioReplies({
    env: {},
    handleProtocolMessage: () => ({ handled: false }),
    handleControlMessage: () => ({ handled: false }),
    toolNameForMessage: (message) => (message?.method === 'tools/call' ? String(message?.params?.name || '') : ''),
    memdaPort: () => 3457,
    ctmPort: () => 3456,
    breakerSnapshot: () => ({
      state: 'closed', cooldown_ms: 0, retry_after_ms: 0, probe_in_flight: false,
      failures: 0, fast_failures: 0, recoveries: 0, last_failure_code: '',
    }),
    callerBearerStatus: () => ({}),
    diagnostics: { snapshot: () => ({}) },
    unavailableMessage: (err) => `Memda daemon MCP is unavailable and embedded DB fallback is disabled: ${err.message}`,
    sandboxProbe,
  });
}

function toolCall(name, id = 7) {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } };
}

// A reply builder whose breaker snapshot carries the given `last_failure_code` (the code
// that OPENED the breaker). The base asserts of `repliesWith` are unchanged; only the snapshot's
// last_failure_code differs, so the refusal's cause is the single variable under test.
function recoveringReplies(lastFailureCode) {
  return createMcpStdioReplies({
    env: {},
    handleProtocolMessage: () => ({ handled: false }),
    handleControlMessage: () => ({ handled: false }),
    toolNameForMessage: (message) => (message?.method === 'tools/call' ? String(message?.params?.name || '') : ''),
    memdaPort: () => 3457,
    ctmPort: () => 3456,
    breakerSnapshot: () => ({
      state: 'open', cooldown_ms: 1000, retry_after_ms: 1000, probe_in_flight: false,
      failures: 1, fast_failures: 0, recoveries: 0, last_failure_code: lastFailureCode,
    }),
    callerBearerStatus: () => ({}),
    diagnostics: { snapshot: () => ({}) },
    unavailableMessage: (err) => `Memda daemon MCP is unavailable and embedded DB fallback is disabled: ${err.message}`,
  });
}

function recoveringError(extra = {}) {
  const err = new Error('Memda daemon is restarting; the call was not sent');
  err.code = 'MEMDA_MCP_DAEMON_RECOVERING';
  return Object.assign(err, extra);
}

function textOf(response) {
  return response.result.content.map((part) => part.text).join('\n');
}

describe('the degraded tool-call reply names the errno and the sandbox', () => {
  test('EPERM reads as a sandbox denial, with errno and sandboxed=true', () => {
    const { _degradedResponse } = repliesWith(probeOver({
      100: { comm: 'node', ppid: 99 },
      99: { comm: 'codex-linux-sandbox', ppid: 1 },
      1: { comm: 'systemd', ppid: 0 },
    }));
    const response = _degradedResponse(
      toolCall('memda_worker_wait'),
      transportError('connect EPERM 127.0.0.1:3457', 'EPERM'),
    );

    assert.equal(response.id, 7);
    assert.equal(response.result.isError, true);
    const text = textOf(response);
    assert.ok(text.includes('Memda daemon is unreachable from this sandbox;'), text);
    assert.ok(text.includes('cannot run memda_worker_wait'), text);
    assert.ok(text.includes('errno=EPERM'), text);
    assert.ok(text.includes('sandboxed=true'), text);
    assert.ok(!text.includes('is not ready'), `the EPERM text must not claim "not ready": ${text}`);
    // The rest of the sentence is untouched, so an existing matcher on the error text still holds.
    assert.ok(text.includes('connect EPERM 127.0.0.1:3457'), text);
    assert.equal(response.result.structuredContent.code, 'memda_daemon_unavailable');
  });

  test('ECONNREFUSED keeps "not ready; cannot run <tool>" and adds errno=ECONNREFUSED', () => {
    const { _degradedResponse } = repliesWith(probeOver({
      100: { comm: 'node', ppid: 1 },
      1: { comm: 'systemd', ppid: 0 },
    }));
    const response = _degradedResponse(
      toolCall('memda_session_asks'),
      transportError('connect ECONNREFUSED 127.0.0.1:3457', 'ECONNREFUSED'),
    );

    const text = textOf(response);
    assert.ok(text.includes('Memda daemon is not ready; cannot run memda_session_asks'), text);
    assert.ok(text.includes('errno=ECONNREFUSED'), text);
    assert.ok(text.includes('sandboxed=false'), text);
    assert.ok(!text.includes('unreachable from this sandbox'), text);
  });

  test('a transport error with no code reports errno=unknown', () => {
    const { _degradedResponse } = repliesWith(probeOver({
      100: { comm: 'node', ppid: 1 },
      1: { comm: 'systemd', ppid: 0 },
    }));
    const text = textOf(_degradedResponse(toolCall('search_memories'), transportError('socket hang up')));
    assert.ok(text.includes('Memda daemon is not ready; cannot run search_memories'), text);
    assert.ok(text.includes('errno=unknown'), text);
    assert.ok(text.includes('sandboxed=false'), text);
  });

  test('an unreadable /proc reports sandboxed=unknown, never a guess', () => {
    const { _degradedResponse } = repliesWith(probeOver({
      100: { comm: 'node', ppid: 4242 }, // 4242 is deliberately absent: the walk hits ENOENT
    }));
    const text = textOf(_degradedResponse(toolCall('ask_memda'), transportError('read EPERM', 'EPERM')));
    assert.ok(text.includes('sandboxed=unknown'), text);
    assert.ok(text.includes('errno=EPERM'), text);
  });

  test('a non-linux platform reports sandboxed=unknown and reads nothing', () => {
    let reads = 0;
    const probe = createSandboxProbe({ platform: 'darwin', pid: 100, read: () => { reads += 1; throw new Error('must not read /proc'); } });
    const { _degradedResponse } = repliesWith(probe);
    const text = textOf(_degradedResponse(toolCall('memda_worker_wait'), transportError('connect EPERM 127.0.0.1:3457', 'EPERM')));
    assert.ok(text.includes('sandboxed=unknown'), text);
    assert.equal(reads, 0, 'darwin must not walk /proc (and must not spawn ps)');
  });

  test('a name-less tools/call still renders the phrase and the diagnosis', () => {
    const { _degradedResponse } = repliesWith(probeOver({
      100: { comm: 'node', ppid: 1 },
      1: { comm: 'systemd', ppid: 0 },
    }));
    const text = textOf(_degradedResponse(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} },
      transportError('connect EPERM 127.0.0.1:3457', 'EPERM'),
    ));
    assert.ok(text.includes('cannot run requested tool'), text);
    assert.ok(text.includes('errno=EPERM'), text);
  });

  test('each item of a batch carries its own diagnosis; id-less items are dropped', () => {
    const { _degradedResponse } = repliesWith(probeOver({
      100: { comm: 'node', ppid: 1 },
      1: { comm: 'systemd', ppid: 0 },
    }));
    const responses = _degradedResponse(
      [
        { jsonrpc: '2.0', method: 'tools/call', params: { name: 'no_id' } },
        toolCall('memda_worker_wait', 11),
      ],
      transportError('connect ECONNREFUSED 127.0.0.1:3457', 'ECONNREFUSED'),
    );
    assert.equal(responses.length, 1);
    assert.equal(responses[0].id, 11);
    assert.ok(textOf(responses[0]).includes('errno=ECONNREFUSED'), textOf(responses[0]));
  });

  test('the sandbox walk runs at most once per process (the failure path is the only caller)', () => {
    const counter = { reads: 0 };
    const probe = probeOver({
      100: { comm: 'node', ppid: 99 },
      99: { comm: 'bash', ppid: 0 },
    }, { counter });
    const { _degradedResponse } = repliesWith(probe);

    _degradedResponse(toolCall('ask_memda'), transportError('connect EPERM 127.0.0.1:3457', 'EPERM'));
    const afterFirst = counter.reads;
    assert.equal(afterFirst, 4, 'comm+stat for pid 100 and for pid 99');

    const second = textOf(_degradedResponse(toolCall('ask_memda'), transportError('connect EPERM 127.0.0.1:3457', 'EPERM')));
    assert.ok(second.includes('sandboxed=false'), second);
    assert.equal(counter.reads, afterFirst, 'the second reply must reuse the cached answer');
  });
});

describe('the /proc ancestry probe', () => {
  test('finds a sandbox wrapper anywhere in the chain', () => {
    const wrappers = [
      { 100: { comm: 'codex-linux-sandbox', ppid: 0 } },
      { 100: { comm: 'node', ppid: 99 }, 99: { comm: 'bwrap', ppid: 1 }, 1: { comm: 'systemd', ppid: 0 } },
      { 100: { comm: 'node', ppid: 99 }, 99: { comm: 'bash', ppid: 98 }, 98: { comm: 'sandbox-exec', ppid: 0 } },
    ];
    for (const rows of wrappers) {
      assert.equal(probeOver(rows).probe(), true, JSON.stringify(rows));
    }
  });

  test('reports false for a plain chain and never reads /proc/0', () => {
    const probe = probeOver({
      100: { comm: 'node', ppid: 99 },
      99: { comm: 'bash', ppid: 1 },
      1: { comm: 'systemd', ppid: 0 },
    });
    assert.equal(probe.probe(), false);
  });

  test('a stat whose comm holds spaces and parentheses is still parsed', () => {
    const probe = probeOver({
      100: { comm: 'weird (name) here', ppid: 99 },
      99: { comm: 'bwrap', ppid: 0 },
    });
    assert.equal(probe.probe(), true);
  });

  test('gives up after 16 levels instead of walking forever', () => {
    const chain = (wrapperPid) => {
      const rows = {};
      for (let level = 0; level < 20; level += 1) {
        const pid = 100 + level;
        rows[pid] = { comm: pid === wrapperPid ? 'bwrap' : 'node', ppid: pid + 1 };
      }
      return rows;
    };
    assert.equal(probeOver(chain(115)).probe(), true, 'level 15 is inside the 16-level bound');
    assert.equal(probeOver(chain(116)).probe(), false, 'level 16 is beyond the bound');
  });

  test('a vanished pid mid-walk yields unknown', () => {
    assert.equal(probeOver({ 100: { comm: 'node', ppid: 55 } }).probe(), 'unknown');
  });

  test('caches its answer', () => {
    const counter = { reads: 0 };
    const probe = probeOver({ 100: { comm: 'node', ppid: 0 } }, { counter });
    assert.equal(probe.probe(), false);
    assert.equal(counter.reads, 2);
    assert.equal(probe.probe(), false);
    assert.equal(counter.reads, 2);
  });
});

// The breaker refusal names its real cause. A wedge that opened the breaker via a transport timeout
// must NOT claim the daemon is restarting; the timeout is the cause and it should say so.
describe('the breaker refusal names its cause', () => {
  test("a timeout-opened breaker reads 'not responding', not 'restarting'", () => {
    const { _daemonRecoveringResponse } = recoveringReplies('MEMDA_MCP_PROXY_TIMEOUT');
    const response = _daemonRecoveringResponse(toolCall('memda_writing_check'), recoveringError({ retryAfterMs: 1000 }));

    assert.equal(response.id, 7);
    assert.equal(response.result.isError, true);
    const text = textOf(response);
    assert.equal(text, 'Memda is not responding (its last request timed out); memda_writing_check was not run (retry after 1000 ms)');
    assert.ok(!text.includes('is restarting'), `a timeout must not claim "restarting": ${text}`);
    const error = response.result.structuredContent.error;
    assert.equal(error.cause, 'not_responding');
    assert.equal(error.code, 'MEMDA_MCP_DAEMON_RECOVERING');
    assert.equal(error.retry_after_ms, 1000);
    assert.equal(error.resumed, 0);
    assert.equal(error.breaker.last_failure_code, 'MEMDA_MCP_PROXY_TIMEOUT');
  });

  test('ETIMEDOUT maps to not_responding too', () => {
    const { _daemonRecoveringResponseOne } = recoveringReplies('ETIMEDOUT');
    const response = _daemonRecoveringResponseOne(toolCall('search_memories'), recoveringError({ retryAfterMs: 500 }));
    assert.equal(textOf(response), 'Memda is not responding (its last request timed out); search_memories was not run (retry after 500 ms)');
    assert.equal(response.result.structuredContent.error.cause, 'not_responding');
  });

  test('ECONNREFUSED reads as unreachable', () => {
    const { _daemonRecoveringResponseOne } = recoveringReplies('ECONNREFUSED');
    const response = _daemonRecoveringResponseOne(toolCall('memda_writing_check'), recoveringError({ retryAfterMs: 1000 }));
    assert.equal(textOf(response), 'Memda is not running or is restarting; memda_writing_check was not run (retry after 1000 ms)');
    assert.equal(response.result.structuredContent.error.cause, 'unreachable');
  });

  test('every socket-error code maps to unreachable', () => {
    for (const code of ['ECONNRESET', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH']) {
      const { _daemonRecoveringResponseOne } = recoveringReplies(code);
      const response = _daemonRecoveringResponseOne(toolCall('ask_memda'), recoveringError());
      assert.equal(response.result.structuredContent.error.cause, 'unreachable', code);
      assert.ok(textOf(response).startsWith('Memda is not running or is restarting;'), textOf(response));
    }
  });

  test("an empty code keeps today's exact text with cause 'unknown'", () => {
    const { _daemonRecoveringResponseOne } = recoveringReplies('');
    const response = _daemonRecoveringResponseOne(toolCall('memda_writing_check'), recoveringError({ retryAfterMs: 1000 }));
    assert.equal(textOf(response), 'Memda daemon is restarting; memda_writing_check was not run (retry after 1000 ms)');
    assert.equal(response.result.structuredContent.error.cause, 'unknown');
  });

  test("any other code keeps today's text with cause 'unknown'", () => {
    for (const code of ['MEMDA_MCP_REACHABILITY_FAILURE', 'SOMETHING_ELSE', undefined]) {
      const { _daemonRecoveringResponseOne } = recoveringReplies(code);
      const response = _daemonRecoveringResponseOne(toolCall('ask_memda'), recoveringError());
      assert.equal(response.result.structuredContent.error.cause, 'unknown', String(code));
      assert.ok(textOf(response).startsWith('Memda daemon is restarting;'), textOf(response));
    }
  });

  test('the cause is read from the breaker, never from the error’s own code', () => {
    // The error carries a stale/unrelated code; the breaker's last_failure_code is what opened it.
    const { _daemonRecoveringResponseOne } = recoveringReplies('MEMDA_MCP_PROXY_TIMEOUT');
    const err = recoveringError({ code: 'ECONNREFUSED', retryAfterMs: 1000 });
    err.code = 'ECONNREFUSED'; // still MEMDA_MCP_DAEMON_RECOVERING-gated by _daemonRecoveringResponse, not this One
    const response = _daemonRecoveringResponseOne(toolCall('memda_writing_check'), err);
    assert.equal(response.result.structuredContent.error.cause, 'not_responding');
  });

  test('retry_after_ms, resumed and breaker pass through unchanged', () => {
    const { _daemonRecoveringResponseOne } = recoveringReplies('ECONNREFUSED');
    const response = _daemonRecoveringResponseOne(toolCall('ask_memda'), recoveringError({ retryAfterMs: 250, resumed: 3 }));
    const error = response.result.structuredContent.error;
    assert.equal(error.code, 'MEMDA_MCP_DAEMON_RECOVERING');
    assert.equal(error.retry_after_ms, 250);
    assert.equal(error.resumed, 3);
    assert.equal(error.breaker.state, 'open');
    assert.deepEqual(Object.keys(error).sort(), ['breaker', 'cause', 'code', 'resumed', 'retry_after_ms']);
  });

  test('a batch filters id-less items and a non-recovering error is not routed here', () => {
    const { _daemonRecoveringResponse } = recoveringReplies('MEMDA_MCP_PROXY_TIMEOUT');
    const responses = _daemonRecoveringResponse(
      [
        { jsonrpc: '2.0', method: 'tools/call', params: { name: 'no_id' } },
        toolCall('memda_writing_check', 11),
      ],
      recoveringError({ retryAfterMs: 1000 }),
    );
    assert.equal(responses.length, 1);
    assert.equal(responses[0].id, 11);
    assert.equal(responses[0].result.structuredContent.error.cause, 'not_responding');
    assert.equal(_daemonRecoveringResponse(toolCall('x'), new Error('other')), null);
  });
});

// A transport timeout names its cause and says what to do. These cases drive the REAL
// classifier through the reply builder with a temp liveness/lifecycle file (pid = this process, so
// the default isPidAlive probe sees a live process and no /proc injection is needed).
function timeoutReplies(extra = {}) {
  return createMcpStdioReplies({
    env: {},
    handleProtocolMessage: () => ({ handled: false }),
    handleControlMessage: () => ({ handled: false }),
    toolNameForMessage: (message) => (message?.method === 'tools/call' ? String(message?.params?.name || '') : ''),
    memdaPort: () => 3457,
    ctmPort: () => 3456,
    breakerSnapshot: () => ({
      state: 'closed', cooldown_ms: 0, retry_after_ms: 0, probe_in_flight: false,
      failures: 0, fast_failures: 0, recoveries: 0, last_failure_code: '',
    }),
    callerBearerStatus: () => ({}),
    diagnostics: { snapshot: () => ({}) },
    unavailableMessage: (err) => `Memda daemon MCP is unavailable and embedded DB fallback is disabled: ${err.message}`,
    ...extra,
  });
}

function timeoutError(extra = {}) {
  const err = new Error('Memda daemon MCP request timed out after 30000ms (tools/call:memda_writing_check)');
  err.code = 'MEMDA_MCP_PROXY_TIMEOUT';
  err.timeoutMs = 30000;
  return Object.assign(err, extra);
}

function livenessDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-timeout-reply-'));
}
function writeLiveness(dir, { ageMs = 1000, latenessMs = 200, linuxState = null, pid = process.pid } = {}) {
  const file = path.join(dir, 'memda-liveness-test.json');
  fs.writeFileSync(file, JSON.stringify({
    schema: 1,
    pid,
    instance: 'test',
    written_at: new Date(Date.now() - ageMs).toISOString(),
    main_last_heartbeat_at: new Date(Date.now() - ageMs - latenessMs).toISOString(),
    main_lateness_ms: latenessMs,
    wedge_open: linuxState != null,
    linux_state: linuxState,
  }));
  return file;
}
function writeLifecycle(dir, records) {
  const file = path.join(dir, 'memda-lifecycle-test.jsonl');
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

describe('the timeout reply names its cause in the text and the payload', () => {
  test('main_thread_stalled reads "did not run <tool>: its main thread has been stalled for 31 s (kernel I/O wait)"', () => {
    const dir = livenessDir();
    try {
      const livenessPath = writeLiveness(dir, { ageMs: 1000, latenessMs: 31000, linuxState: 'D' });
      const { _toolTimeoutResponseOne } = timeoutReplies({ livenessPath });
      const response = _toolTimeoutResponseOne(toolCall('memda_writing_check'), timeoutError());
      assert.equal(
        textOf(response),
        'Memda did not run memda_writing_check: its main thread has been stalled for 31 s (kernel I/O wait). Retry in 30 s. (transport deadline 30000 ms)',
      );
      const payload = response.result.structuredContent;
      assert.equal(payload.cause, 'main_thread_stalled');
      assert.equal(payload.stall_ms, 31000);
      assert.equal(payload.linux_state, 'D');
      assert.equal(payload.code, 'memda_mcp_tool_timeout');
      assert.equal(payload.tool, 'memda_writing_check');
      assert.equal(payload.timeout_ms, 30000);
      assert.equal(payload.error, textOf(response));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a stalled main thread in a non-D state omits "(kernel I/O wait)"', () => {
    const dir = livenessDir();
    try {
      const livenessPath = writeLiveness(dir, { ageMs: 1000, latenessMs: 9000, linuxState: 'R' });
      const { _toolTimeoutResponseOne } = timeoutReplies({ livenessPath });
      const response = _toolTimeoutResponseOne(toolCall('ask_memda'), timeoutError());
      assert.equal(
        textOf(response),
        'Memda did not run ask_memda: its main thread has been stalled for 9 s. Retry in 30 s. (transport deadline 30000 ms)',
      );
      assert.equal(response.result.structuredContent.linux_state, 'R');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('daemon_down reads "the daemon is not running"', () => {
    const dir = livenessDir();
    try {
      const livenessPath = writeLiveness(dir, { ageMs: 60000, latenessMs: 200 });
      const { _toolTimeoutResponseOne } = timeoutReplies({ livenessPath });
      const response = _toolTimeoutResponseOne(toolCall('search_memories'), timeoutError());
      assert.equal(
        textOf(response),
        'Memda did not run search_memories: the daemon is not running. Retry in 30 s. (transport deadline 30000 ms)',
      );
      assert.equal(response.result.structuredContent.cause, 'daemon_down');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('daemon_restarting reads "the daemon is restarting"', () => {
    const dir = livenessDir();
    try {
      const livenessPath = writeLiveness(dir, { ageMs: 60000 });
      const lifecyclePath = writeLifecycle(dir, [{ event: 'kill', trigger: 'recovery' }, { event: 'spawn', pid: 5 }]);
      const { _toolTimeoutResponseOne } = timeoutReplies({ livenessPath, lifecyclePath });
      const response = _toolTimeoutResponseOne(toolCall('memda_user_profile'), timeoutError());
      assert.equal(
        textOf(response),
        'Memda did not run memda_user_profile: the daemon is restarting. Retry in 30 s. (transport deadline 30000 ms)',
      );
      assert.equal(response.result.structuredContent.cause, 'daemon_restarting');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('tool_slow reads "did not finish within <T> ms while Memda was responsive"', () => {
    const dir = livenessDir();
    try {
      const livenessPath = writeLiveness(dir, { ageMs: 200, latenessMs: 200 });
      const { _toolTimeoutResponseOne } = timeoutReplies({ livenessPath });
      const response = _toolTimeoutResponseOne(toolCall('search_memories'), timeoutError());
      assert.equal(
        textOf(response),
        'search_memories did not finish within 30000 ms while Memda was responsive; it may still be running.',
      );
      assert.equal(response.result.structuredContent.cause, 'tool_slow');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unknown keeps today's exact text", () => {
    const dir = livenessDir();
    try {
      const { _toolTimeoutResponseOne } = timeoutReplies({ livenessPath: path.join(dir, 'missing.json') });
      const response = _toolTimeoutResponseOne(toolCall('memda_writing_check'), timeoutError());
      assert.equal(
        textOf(response),
        'Memda MCP tool memda_writing_check exceeded its transport deadline: '
        + 'Memda daemon MCP request timed out after 30000ms (tools/call:memda_writing_check)',
      );
      assert.equal(response.result.structuredContent.cause, 'unknown');
      assert.equal(response.result.structuredContent.stall_ms, null);
      assert.equal(response.result.structuredContent.linux_state, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the untagged default reply (no liveness deps at all) still classifies without throwing', () => {
    // repliesWith() supplies no deps: the module's own defaults must resolve a path and
    // classify (here: the real host's liveness file is almost certainly absent -> unknown).
    const response = repliesWith()._toolTimeoutResponseOne(toolCall('memda_writing_check'), timeoutError());
    assert.equal(typeof textOf(response), 'string');
    assert.ok(['main_thread_stalled', 'daemon_down', 'daemon_restarting', 'tool_slow', 'unknown']
      .includes(response.result.structuredContent.cause), response.result.structuredContent.cause);
  });
});

describe('guidance gating and the flag off', () => {
  const GUIDANCE = 'Retry with a narrower query, pass timeout_ms for an expensive Memda call, or use memda_lookup_context/search_memories before ask_memda.';

  test('TIMEOUT_MS_TOOLS equals the tools whose contract schema declares timeout_ms', () => {
    const derived = MCP_TOOLS
      .filter((t) => t && t.inputSchema && t.inputSchema.properties
        && Object.prototype.hasOwnProperty.call(t.inputSchema.properties, 'timeout_ms'))
      .map((t) => t.name)
      .sort();
    assert.deepEqual([...TIMEOUT_MS_TOOLS].slice().sort(), derived);
  });

  test('guidance appears for a tool whose schema has timeout_ms (search_memories)', () => {
    const dir = livenessDir();
    try {
      const livenessPath = writeLiveness(dir, { latenessMs: 200 });
      const { _toolTimeoutResponseOne } = timeoutReplies({ livenessPath });
      const response = _toolTimeoutResponseOne(toolCall('search_memories'), timeoutError());
      assert.equal(response.result.structuredContent.guidance, GUIDANCE);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('guidance is absent for a tool whose schema has no timeout_ms (memda_writing_check)', () => {
    const dir = livenessDir();
    try {
      const livenessPath = writeLiveness(dir, { latenessMs: 200 });
      const { _toolTimeoutResponseOne } = timeoutReplies({ livenessPath });
      const response = _toolTimeoutResponseOne(toolCall('memda_writing_check'), timeoutError());
      assert.equal(Object.prototype.hasOwnProperty.call(response.result.structuredContent, 'guidance'), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the gate is per-tool, not global (hub_session_read also lacks it)', () => {
    const dir = livenessDir();
    try {
      const livenessPath = writeLiveness(dir, { latenessMs: 200 });
      const { _toolTimeoutResponseOne } = timeoutReplies({ livenessPath });
      const response = _toolTimeoutResponseOne(toolCall('hub_session_read'), timeoutError());
      assert.equal(Object.prototype.hasOwnProperty.call(response.result.structuredContent, 'guidance'), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('with the liveness writer flag off the reply falls back to the unknown text', () => {
    const dir = livenessDir();
    try {
      // A FRESH, stalled liveness file is present, but the flag says the writer is off, so the
      // file cannot be trusted -> unknown (today's text), never a confident stall claim.
      const livenessPath = writeLiveness(dir, { ageMs: 1000, latenessMs: 31000, linuxState: 'D' });
      const { _toolTimeoutResponseOne } = timeoutReplies({ livenessPath, livenessFileEnabled: false });
      const response = _toolTimeoutResponseOne(toolCall('memda_writing_check'), timeoutError());
      assert.ok(textOf(response).startsWith('Memda MCP tool memda_writing_check exceeded its transport deadline:'), textOf(response));
      assert.equal(response.result.structuredContent.cause, 'unknown');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the production default (no injected flag) reads MEMDA_LIVENESS_FILE', () => {
    const dir = livenessDir();
    const saved = process.env.MEMDA_LIVENESS_FILE;
    try {
      // A FRESH, stalled file is present both times; only the flag differs, so this pins the
      // production default (the env-flags read) rather than an injected value.
      const livenessPath = writeLiveness(dir, { ageMs: 1000, latenessMs: 31000, linuxState: 'D' });
      process.env.MEMDA_LIVENESS_FILE = '0';
      const off = timeoutReplies({ livenessPath })._toolTimeoutResponseOne(toolCall('memda_writing_check'), timeoutError());
      assert.equal(off.result.structuredContent.cause, 'unknown');
      process.env.MEMDA_LIVENESS_FILE = '1';
      const on = timeoutReplies({ livenessPath })._toolTimeoutResponseOne(toolCall('memda_writing_check'), timeoutError());
      assert.equal(on.result.structuredContent.cause, 'main_thread_stalled');
    } finally {
      if (saved === undefined) delete process.env.MEMDA_LIVENESS_FILE;
      else process.env.MEMDA_LIVENESS_FILE = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// FOLDED HERE: the repo's tests/ file-count ceiling is at its 530-file cap, so the
// classifier's own unit tests live in this nearest existing test file (the reply builder is the
// classifier's only production consumer) rather than a new tests/mcp-daemon-liveness.test.js.
// These drive the REAL classifier over temp files (injected now/isPidAlive) and the REAL watchdog
// worker thread; pid is this process, so the default isPidAlive probe sees a live process.
const LIVENESS_NOW = Date.parse('2030-01-01T00:00:00.000Z');

function livenessRecord({ now = LIVENESS_NOW, writtenAgoMs = 1000, latenessMs = 200, pid = 4242, linuxState = null } = {}) {
  return {
    schema: 1,
    pid,
    instance: 'primary',
    written_at: new Date(now - writtenAgoMs).toISOString(),
    main_last_heartbeat_at: new Date(now - writtenAgoMs - latenessMs).toISOString(),
    main_lateness_ms: latenessMs,
    wedge_open: linuxState != null,
    linux_state: linuxState,
  };
}

describe('classifyTimeoutCause names the five causes', () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-liveness-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const tmpFile = (name, content) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
    return p;
  };
  const jsonl = (records) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

  test('a fresh file with lateness >= 5000 ms is main_thread_stalled (with linux_state)', () => {
    const lp = tmpFile('liveness-a.json', livenessRecord({ writtenAgoMs: 1000, latenessMs: 31000, linuxState: 'D' }));
    const result = classifyTimeoutCause({ livenessPath: lp, now: LIVENESS_NOW, isPidAlive: () => true });
    assert.deepEqual(result, {
      cause: 'main_thread_stalled', stall_ms: 31000, pid: 4242, linux_state: 'D', retry_after_ms: 30000,
    });
  });

  test('a file older than staleMs is daemon_down', () => {
    const lp = tmpFile('liveness-b.json', livenessRecord({ writtenAgoMs: 60000, latenessMs: 200 }));
    const result = classifyTimeoutCause({ livenessPath: lp, now: LIVENESS_NOW, isPidAlive: () => true });
    assert.equal(result.cause, 'daemon_down');
  });

  test('a fresh file whose pid is not alive is daemon_down', () => {
    const lp = tmpFile('liveness-c.json', livenessRecord({ writtenAgoMs: 500, latenessMs: 100 }));
    const result = classifyTimeoutCause({ livenessPath: lp, now: LIVENESS_NOW, isPidAlive: () => false });
    assert.equal(result.cause, 'daemon_down');
  });

  test('a stale file whose journal ends with a spawn record and no later ready is daemon_restarting', () => {
    const lp = tmpFile('liveness-d.json', livenessRecord({ writtenAgoMs: 60000 }));
    const jp = tmpFile('lifecycle-d.jsonl', jsonl([
      { event: 'exit', exit_code: 0 }, { event: 'kill', trigger: 'recovery' }, { event: 'spawn', pid: 9001 },
    ]));
    const result = classifyTimeoutCause({ livenessPath: lp, lifecyclePath: jp, now: LIVENESS_NOW, isPidAlive: () => false });
    assert.equal(result.cause, 'daemon_restarting');
  });

  test('a stale file whose journal ends in kill is daemon_restarting', () => {
    const lp = tmpFile('liveness-e.json', livenessRecord({ writtenAgoMs: 60000 }));
    const jp = tmpFile('lifecycle-e.jsonl', jsonl([{ event: 'ready', pid: 1 }, { event: 'kill', trigger: 'api_restart' }]));
    const result = classifyTimeoutCause({ livenessPath: lp, lifecyclePath: jp, now: LIVENESS_NOW, isPidAlive: () => false });
    assert.equal(result.cause, 'daemon_restarting');
  });

  test('a stale file whose journal ends in ready is daemon_down, not restarting', () => {
    const lp = tmpFile('liveness-f.json', livenessRecord({ writtenAgoMs: 60000 }));
    const jp = tmpFile('lifecycle-f.jsonl', jsonl([{ event: 'kill' }, { event: 'spawn' }, { event: 'ready', pid: 77 }]));
    const result = classifyTimeoutCause({ livenessPath: lp, lifecyclePath: jp, now: LIVENESS_NOW, isPidAlive: () => false });
    assert.equal(result.cause, 'daemon_down');
  });

  test('a fresh file with lateness < 5000 ms is tool_slow', () => {
    const lp = tmpFile('liveness-g.json', livenessRecord({ writtenAgoMs: 200, latenessMs: 200 }));
    const result = classifyTimeoutCause({ livenessPath: lp, now: LIVENESS_NOW, isPidAlive: () => true });
    assert.deepEqual(result, {
      cause: 'tool_slow', stall_ms: 200, pid: 4242, linux_state: null, retry_after_ms: 0,
    });
  });

  test('an unreadable liveness file (and no journal) is unknown', () => {
    const result = classifyTimeoutCause({ livenessPath: path.join(dir, 'missing.json'), now: LIVENESS_NOW });
    assert.deepEqual(result, {
      cause: 'unknown', stall_ms: null, pid: null, linux_state: null, retry_after_ms: 0,
    });
  });

  test('a corrupt liveness file is unknown', () => {
    const lp = tmpFile('liveness-h.json', '{ not json');
    const result = classifyTimeoutCause({ livenessPath: lp, now: LIVENESS_NOW, isPidAlive: () => true });
    assert.equal(result.cause, 'unknown');
  });

  // A file that parses to something other than the record shape cannot prove the daemon is
  // down, so it is `unknown` (restarting if the journal says so) -- NOT `daemon_down`. The pid is
  // forced alive to prove the answer does not come from the liveness/dead-pid branch.
  test('a liveness file that parses to an array is unknown, not daemon_down', () => {
    const lp = tmpFile('liveness-array.json', []);
    const result = classifyTimeoutCause({ livenessPath: lp, now: LIVENESS_NOW, isPidAlive: () => true });
    assert.deepEqual(result, {
      cause: 'unknown', stall_ms: null, pid: null, linux_state: null, retry_after_ms: 0,
    });
  });

  test('a liveness file that parses to an empty object is unknown, not daemon_down', () => {
    const lp = tmpFile('liveness-empty.json', {});
    const result = classifyTimeoutCause({ livenessPath: lp, now: LIVENESS_NOW, isPidAlive: () => true });
    assert.deepEqual(result, {
      cause: 'unknown', stall_ms: null, pid: null, linux_state: null, retry_after_ms: 0,
    });
  });

  test('a liveness file whose pid is not an integer is unknown, not daemon_down', () => {
    const lp = tmpFile('liveness-badpid.json', { pid: 'x', written_at: new Date(LIVENESS_NOW).toISOString() });
    const result = classifyTimeoutCause({ livenessPath: lp, now: LIVENESS_NOW, isPidAlive: () => true });
    assert.deepEqual(result, {
      cause: 'unknown', stall_ms: null, pid: null, linux_state: null, retry_after_ms: 0,
    });
  });

  test('a liveness file whose written_at is not parsable is unknown, not daemon_down', () => {
    const lp = tmpFile('liveness-baddate.json', { pid: 4242, written_at: 'not-a-date' });
    const result = classifyTimeoutCause({ livenessPath: lp, now: LIVENESS_NOW, isPidAlive: () => true });
    assert.equal(result.cause, 'unknown');
  });

  test('a malformed liveness file with a restarting journal is daemon_restarting', () => {
    const lp = tmpFile('liveness-bad-restart.json', []);
    const jp = tmpFile('lifecycle-bad.jsonl', jsonl([{ event: 'ready', pid: 1 }, { event: 'kill', trigger: 'api_restart' }]));
    const result = classifyTimeoutCause({ livenessPath: lp, lifecyclePath: jp, now: LIVENESS_NOW, isPidAlive: () => true });
    assert.equal(result.cause, 'daemon_restarting');
  });

  test('the default pid probe is total for valid and invalid pids', () => {
    assert.equal(defaultIsPidAlive(1), true);
    assert.equal(defaultIsPidAlive(0), false);
    assert.equal(defaultIsPidAlive(-1), false);
  });

  test('path helpers mirror the worker/heartbeat tag formula', () => {
    assert.equal(resolveInstanceTag({}, ''), 'primary');
    assert.equal(resolveInstanceTag({ MEMDA_INSTANCE_TAG: 'dev-7' }, ''), 'dev-7');
    assert.equal(resolveInstanceTag({ MEMDA_PORT: '3556' }, ''), '3556');
    assert.match(livenessFilePath(process.env), /memda-liveness-.*\.json$/);
    assert.match(lifecycleFilePath(process.env), /memda-lifecycle-.*\.jsonl$/);
  });
});

describe('the watchdog worker writes the liveness file while main is blocked', () => {
  test('written_at advances and main_lateness_ms grows during a blocked main thread', async () => {
    const wdir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-liveness-writer-'));
    const livenessPath = path.join(wdir, 'memda-liveness-test.json');
    const watchdog = new EventLoopWatchdogClient({ threadMode: true, heartbeatMs: 20, thresholdMs: 40, livenessPath });
    try {
      await watchdog.start();
      await waitFor(() => fs.existsSync(livenessPath), { intervalMs: 20, label: 'the liveness file is seeded' });
      const before = JSON.parse(fs.readFileSync(livenessPath, 'utf8'));
      assert.equal(before.schema, 1);
      assert.equal(before.pid, process.pid);

      // Block the MAIN thread for 3 s. The watchdog worker has its OWN event loop, so its
      // once-a-second liveness writer keeps ticking while main cannot run a single timer; heartbeats
      // stop, so the lateness it records is the stall length. The writer samples once a second, so the
      // newest record inside the block is ~2000 ms old; the floor keeps 500 ms of slack for tick
      // jitter rather than sitting on 2000 exactly (that assertion flaked at 1998 ms under load).
      const BLOCK_MS = 3000;
      const LATENESS_FLOOR_MS = 1500;
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, BLOCK_MS);

      const afterRecord = JSON.parse(fs.readFileSync(livenessPath, 'utf8'));
      assert.ok(
        Date.parse(afterRecord.written_at) > Date.parse(before.written_at),
        `written_at must advance during the block: before=${before.written_at} after=${afterRecord.written_at}`,
      );
      assert.ok(
        afterRecord.main_lateness_ms >= LATENESS_FLOOR_MS,
        `main_lateness_ms must grow past ${LATENESS_FLOOR_MS} during the block, got ${afterRecord.main_lateness_ms}`,
      );
    } finally {
      await watchdog.close();
      fs.rmSync(wdir, { recursive: true, force: true });
    }
  });
});
