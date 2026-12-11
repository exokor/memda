'use strict';
const S = require('../state');
const prouteRow = require('../parts/01-route-row');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const FAKE_DSH_BIN = '/opt/claude-tools/lib/node_modules/@deepseek-ai/dsh/bin/dsh';
const PINNED_NODE = '/pinned/node/v25.2.1/bin/node';
const MCP_FAKE_TOKEN = 'memda-token-fake-never-logged-42';



// The runtime's start/stop lifecycle, the PATH-refusal create failure, and the
// no-file-mutation and resume-not-replay contracts. Every case runs against an IN-PROCESS fake child
// whose ACP replies are the golden exchange's own initialize/session-new results — the real dsh
// binary is never spawned, and the runtime's graces use injected timers.
// The three suites live in one file on purpose: the test-file-count ratchet counts files, not cases.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.describe = __split_t.describe; }

{ const __split_t = require('node:events'); S.EventEmitter = __split_t.EventEmitter; }
{ const __split_t = require('node:stream'); S.Writable = __split_t.Writable; }




// A resolved dsh whose realpath is inside the @deepseek-ai/dsh package (the spawn identity rule).

{ const __split_t = require('../../../lib/acp/dsh-session-runtime'); S.createDshSessionRuntime = __split_t.createDshSessionRuntime; S.DSH_STOP_GRACE_MS = __split_t.DSH_STOP_GRACE_MS; S.DSH_KILL_GRACE_MS = __split_t.DSH_KILL_GRACE_MS; S.DSH_ROUTE_ENV_KEYS = __split_t.DSH_ROUTE_ENV_KEYS; }
S.dshSession = require('../../../lib/session-create/dsh-session');
S.structuredSession = require('../../../lib/session-create/structured-session');
{ const __split_t = require('../../../lib/structured-session-boot-sweep'); S.createStructuredSessionBootSweep = __split_t.createStructuredSessionBootSweep; }
S.dshRoutePatch = require('../../../lib/acp/dsh-route-patch');

S.FIXTURE_PATH = path.join(S.__dirname, 'fixtures/acp/dsh-0.2.1-rc.2-turn.jsonl');


// the routed fake route feed. `ports`/`token` are fixed so a create's env and patch are exact.
S.ROUTE_TOKEN = `ctml_${'0'.repeat(32)}`;

S.ROUTE_FACTS = 'a'.repeat(64);


// create-path cases write a real transcript under a temp data dir (never in-tree).
S._harnessDirs = [];
S.test.after(() => {
  for (const dir of S._harnessDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// step A: the value that must appear ONLY inside the ACP `session/new` request.
// It is set into process.env (never at module top level) by the two cases that need it, and
// restored in their `finally`.


S.GOLDEN = prouteRow.goldenResults();

S.lineCount = (child, method) => child.written.filter((msg) => msg.method === method).length;

// --- suite 1: the runtime lifecycle ----------------------------------------

S.describe('dsh session runtime — start/stop', () => {
  S.test('start spawns the resolved binary once with --profile acp and returns the ACP session id', async (t) => {
    const h = prouteRow.harness(t);
    const result = await h.runtime.start({ ctmSessionId: 's1', cwd: '/tmp/dsh-ws', env: { PATH: '/usr/bin' } });
    assert.equal(result.ok, true);
    assert.equal(result.acpSessionId, S.GOLDEN.newSession.sessionId);
    assert.equal(result.agentInfo.name, 'deepseek-harness-acp');
    assert.equal(h.spawnCalls.length, 1);
    assert.equal(h.spawnCalls[0].command, FAKE_DSH_BIN);
    assert.deepEqual(h.spawnCalls[0].args, ['--profile', 'acp']);
    assert.equal(h.spawnCalls[0].spawnOpts.env.DSH_PERMISSION_MODE, 'workspace-write');
    assert.equal(h.spawnCalls[0].spawnOpts.env.PATH, '/usr/bin');
    assert.equal(h.runtime.isRunning('s1'), true);
    assert.deepEqual(h.runtime.get('s1').configOptions, S.GOLDEN.newSession.configOptions);
    assert.equal(h.runtime.get('s1').pid, 4242);
    await h.stop('s1');
    assert.equal(h.runtime.isRunning('s1'), false);
  });

  S.test('a caller-supplied DSH_PERMISSION_MODE is not overwritten', async (t) => {
    const h = prouteRow.harness(t);
    await h.runtime.start({ ctmSessionId: 's2', cwd: '/tmp', env: { DSH_PERMISSION_MODE: 'read-only' } });
    assert.equal(h.spawnCalls[0].spawnOpts.env.DSH_PERMISSION_MODE, 'read-only');
    await h.stop('s2');
  });

  S.test('a .js realpath is spawned through CTM pinned Node, with the --patch argv', async (t) => {
    const real = '/x/node_modules/@deepseek-ai/dsh/lib/bin.js';
    const h = prouteRow.harness(t, { resolveCliCommand: () => real, realpath: () => real });
    const result = await h.runtime.start({ ctmSessionId: 's3', cwd: '/tmp', env: {}, patchPath: '/tmp/route.yml' });
    assert.equal(result.ok, true);
    assert.equal(h.spawnCalls[0].command, PINNED_NODE);
    assert.equal(h.spawnCalls[0].args[0], real);
    assert.deepEqual(h.spawnCalls[0].args.slice(1), ['--profile', 'acp', '--patch', '/tmp/route.yml']);
    await h.stop('s3');
  });

  S.test('start on a running session is refused with dsh_already_running', async (t) => {
    const h = prouteRow.harness(t);
    await h.runtime.start({ ctmSessionId: 's4', cwd: '/tmp', env: {} });
    const again = await h.runtime.start({ ctmSessionId: 's4', cwd: '/tmp', env: {} });
    assert.equal(again.ok, false);
    assert.equal(again.code, 'dsh_already_running');
    assert.equal(h.spawnCalls.length, 1);
    await h.stop('s4');
  });

  S.test('dsh off PATH refuses with dsh_not_found and never spawns', async (t) => {
    const h = prouteRow.harness(t, { resolveCliCommand: () => 'dsh' });
    const result = await h.runtime.start({ ctmSessionId: 's5', cwd: '/tmp', env: {} });
    assert.deepEqual(result, {
      ok: false,
      code: 'dsh_not_found',
      message: 'DeepSeek Harness (dsh) was not found on PATH',
    });
    assert.equal(h.spawnCalls.length, 0);
    assert.equal(h.runtime.isRunning('s5'), false);
  });

  S.test('a dsh whose realpath is outside @deepseek-ai/dsh (homebrew\'s Dancer\'s shell) is never spawned', async (t) => {
    const h = prouteRow.harness(t, { resolveCliCommand: () => '/opt/homebrew/bin/dsh', realpath: () => '/opt/homebrew/Cellar/dsh/0.25.10/bin/dsh' });
    const result = await h.runtime.start({ ctmSessionId: 's5b', cwd: '/tmp', env: {} });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'dsh_not_found');
    assert.equal(h.spawnCalls.length, 0);
    // A symlink whose own path names the package proves nothing: the realpath decides.
    const h2 = prouteRow.harness(t, { resolveCliCommand: () => '/x/node_modules/@deepseek-ai/dsh/bin/dsh', realpath: () => '/usr/local/bin/other' });
    assert.equal((await h2.runtime.start({ ctmSessionId: 's5c', cwd: '/tmp', env: {} })).ok, false);
    assert.equal(h2.spawnCalls.length, 0);
  });

  S.test('resumeAcpSessionId sends session/resume (never session/new) and keeps the given id', async (t) => {
    const h = prouteRow.harness(t);
    const result = await h.runtime.start({
      ctmSessionId: 's6', cwd: '/tmp/resumed', env: {}, resumeAcpSessionId: 'sess-9',
    });
    assert.equal(result.ok, true);
    assert.equal(result.acpSessionId, 'sess-9');
    assert.equal(S.lineCount(h.child, 'session/resume'), 1);
    assert.equal(S.lineCount(h.child, 'session/new'), 0);
    const resume = h.child.written.find((msg) => msg.method === 'session/resume');
    assert.deepEqual(resume.params, { sessionId: 'sess-9', cwd: '/tmp/resumed', mcpServers: [] });
    await h.stop('s6');
  });

  S.test('mcpServers ride BOTH session/new and session/resume, verbatim', async (t) => {
    const entries = [
      {
        name: 'memda',
        command: PINNED_NODE,
        args: ['/opt/memda/bin/memda-mcp-stdio.js'],
        env: [{ name: 'CTM_SESSION_ID', value: 's10' }, { name: 'MEMDA_API_TOKEN', value: 'tok-s10' }],
      },
      { type: 'http', name: 'codebase-memory-mcp', url: 'http://127.0.0.1:3458/mcp/codebase-memory-mcp', headers: [] },
    ];
    const fresh = prouteRow.harness(t);
    await fresh.runtime.start({ ctmSessionId: 'm1', cwd: '/tmp/mcp', env: {}, mcpServers: entries });
    assert.deepEqual(fresh.child.written.find((msg) => msg.method === 'session/new').params, {
      cwd: '/tmp/mcp', mcpServers: entries,
    });
    // The child's PROCESS env is not a carrier: only the JSON-RPC request on stdin is.
    assert.equal(fresh.spawnCalls[0].spawnOpts.env.MEMDA_API_TOKEN, undefined);
    assert.equal(fresh.spawnCalls[0].args.join(' ').includes('tok-s10'), false);
    await fresh.stop('m1');

    const resumed = prouteRow.harness(t);
    await resumed.runtime.start({
      ctmSessionId: 'm2', cwd: '/tmp/mcp', env: {}, resumeAcpSessionId: 'sess-1', mcpServers: entries,
    });
    assert.deepEqual(resumed.child.written.find((msg) => msg.method === 'session/resume').params, {
      sessionId: 'sess-1', cwd: '/tmp/mcp', mcpServers: entries,
    });
    await resumed.stop('m2');
  });

  S.test('a start with no MCP profile still sends `mcpServers: ` (golden replay unchanged)', async (t) => {
    const h = prouteRow.harness(t);
    await h.runtime.start({ ctmSessionId: 'm3', cwd: '/tmp/plain', env: {} });
    assert.deepEqual(h.child.written.find((msg) => msg.method === 'session/new').params, {
      cwd: '/tmp/plain', mcpServers: [],
    });
    await h.stop('m3');
  });

  S.test('a non-v1 protocolVersion is refused as dsh_acp_incompatible and the child is killed', async (t) => {
    const h = prouteRow.harness(t, {
      answer: (msg, child) => {
        if (msg.method === 'initialize') {
          setImmediate(() => child.stdout.emit('data', `${JSON.stringify({
            jsonrpc: '2.0', id: msg.id, result: { ...S.GOLDEN.initialize, protocolVersion: 2 },
          })}\n`));
          return false;
        }
        return true;
      },
    });
    const result = await h.runtime.start({ ctmSessionId: 's7', cwd: '/tmp', env: {} });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'dsh_acp_incompatible');
    assert.ok(h.child.kills.includes('SIGTERM'));
    assert.equal(h.runtime.isRunning('s7'), false);
    assert.equal(h.runtime.get('s7'), null);
  });

  S.test('a child that exits during the handshake fails the start with the stderr tail', async (t) => {
    const h = prouteRow.harness(t, {
      answer: (msg, child) => {
        if (msg.method === 'initialize') {
          setImmediate(() => {
            child.stderr.emit('data', 'fatal: insufficient balance\n');
            child.emit('close', 9, null);
            return false;
          });
          return false;
        }
        return true;
      },
    });
    const result = await h.runtime.start({ ctmSessionId: 's8', cwd: '/tmp', env: {} });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'dsh_start_failed');
    assert.match(result.message, /code 9/);
    assert.match(result.message, /insufficient balance/);
    assert.equal(h.runtime.isRunning('s8'), false);
  });
});

// --- suite 1b: the live image capability ---------------------

// what a session can take as prompt input is the LIVE child's own answer to `initialize`.
// The static `dsh` capability row stays `input.attachments: false` (lib/agent-capabilities.js); this
// is the per-session value the prompt lane's image door and the client's per-session caps both read.
S.describe('imageInput — the live capability off initialize', () => {
  // The golden initialize body with `promptCapabilities.image` forced to one value; `absent` deletes
  // the whole `promptCapabilities` object so the test proves the default, not a shape.
  function initWith(image) {
    const base = S.GOLDEN.initialize;
    if (image === 'absent') {
      const caps = { ...base.agentCapabilities };
      delete caps.promptCapabilities;
      return { ...base, agentCapabilities: caps };
    }
    return {
      ...base,
      agentCapabilities: {
        ...base.agentCapabilities,
        promptCapabilities: { ...base.agentCapabilities.promptCapabilities, image },
      },
    };
  }

  for (const [label, image, expected] of [['true', true, true], ['false', false, false], ['absent', 'absent', false]]) {
    S.test(`initialize image:${label} reads back as imageInput === ${expected}`, async (t) => {
      const h = prouteRow.harness(t, { initResult: initWith(image) });
      const result = await h.runtime.start({ ctmSessionId: `img-${label}`, cwd: '/tmp', env: {} });
      assert.equal(result.ok, true);
      assert.equal(result.imageInput, expected, 'the start result carries it');
      assert.equal(h.runtime.get(`img-${label}`).imageInput, expected, 'and get() reports the same');
      await h.stop(`img-${label}`);
      assert.equal(h.runtime.get(`img-${label}`), null, 'a gone session reads null, not a stale capability');
    });
  }

  S.test('a session that was never started has no entry at all', (t) => {
    const h = prouteRow.harness(t);
    assert.equal(h.runtime.get('img-never'), null);
  });
});

// --- suite 2: stop sequence, files, exits ----------------------------------

S.describe('dsh session runtime — stop and exit', () => {
  S.test('stop sends session/close, ends stdin, then SIGTERMs and SIGKILLs on the injected graces', async (t) => {
    const h = prouteRow.harness(t);
    await h.runtime.start({ ctmSessionId: 'k1', cwd: '/tmp', env: {} });
    const stopping = h.runtime.stop('k1', { reason: 'user-close' });
    await prouteRow.settle();
    assert.equal(S.lineCount(h.child, 'session/close'), 1);
    assert.equal(h.child.stdinEnded, true);
    assert.deepEqual(h.child.kills, []);
    assert.equal(h.runtime.isRunning('k1'), true);
    h.timers.fire(S.DSH_STOP_GRACE_MS);
    assert.deepEqual(h.child.kills, ['SIGTERM']);
    h.timers.fire(S.DSH_STOP_GRACE_MS + S.DSH_KILL_GRACE_MS);
    assert.deepEqual(h.child.kills, ['SIGTERM', 'SIGKILL']);
    h.child.emit('close', null, 'SIGKILL');
    assert.deepEqual(await stopping, { ok: true });
    assert.equal(h.runtime.isRunning('k1'), false);
  });

  S.test('a second concurrent stop awaits the first (one session/close, one result)', async (t) => {
    const h = prouteRow.harness(t);
    await h.runtime.start({ ctmSessionId: 'k2', cwd: '/tmp', env: {} });
    const first = h.runtime.stop('k2', { reason: 'a' });
    const second = h.runtime.stop('k2', { reason: 'b' });
    await prouteRow.settle();
    h.child.emit('close', 0, null);
    assert.deepEqual(await first, { ok: true });
    assert.deepEqual(await second, { ok: true });
    assert.equal(S.lineCount(h.child, 'session/close'), 1);
  });

  S.test('stop on an unknown session is a no-op', async (t) => {
    const h = prouteRow.harness(t);
    assert.deepEqual(await h.runtime.stop('nope'), { ok: true, alreadyStopped: true });
    assert.equal(S.lineCount(h.child, 'session/close'), 0);
  });

  S.test('a stop mutates neither the working directory nor a transcript file', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-session-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const transcript = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(transcript, '{"type":"user"}\n');
    const before = {
      entries: fs.readdirSync(dir).sort(),
      bytes: fs.readFileSync(transcript),
    };
    const h = prouteRow.harness(t);
    await h.runtime.start({ ctmSessionId: 'k3', cwd: dir, env: {} });
    const stopping = h.runtime.stop('k3', { reason: 'delete-session' });
    await prouteRow.settle();
    h.child.emit('close', 0, null);
    await stopping;
    assert.deepEqual(fs.readdirSync(dir).sort(), before.entries);
    assert.deepEqual(fs.readFileSync(transcript), before.bytes);
  });

  S.test('an unexpected child exit reports onExit once; a stop-driven exit is intentional', async (t) => {
    const crash = prouteRow.harness(t);
    await crash.runtime.start({ ctmSessionId: 'e1', cwd: '/tmp', env: {} });
    crash.child.stderr.emit('data', 'late stderr\n');
    crash.child.emit('close', 137, null);
    await prouteRow.settle();
    assert.equal(crash.exits.length, 1);
    assert.equal(crash.exits[0].id, 'e1');
    assert.equal(crash.exits[0].info.code, 137);
    assert.equal(crash.exits[0].info.signal, null);
    assert.equal(crash.exits[0].info.intentional, false);
    assert.match(crash.exits[0].info.stderrTail, /late stderr/);
    assert.equal(crash.runtime.isRunning('e1'), false);

    const stopped = prouteRow.harness(t);
    await stopped.runtime.start({ ctmSessionId: 'e2', cwd: '/tmp', env: {} });
    const stopping = stopped.runtime.stop('e2', { reason: 'session-killed' });
    await prouteRow.settle();
    stopped.child.emit('close', null, 'SIGTERM');
    await stopping;
    await prouteRow.settle();
    assert.equal(stopped.exits.length, 1);
    assert.equal(stopped.exits[0].info.intentional, true);
  });
});

// --- suite 2b: the dsh worker report source -----------------

// A delegated dsh worker's report IS the last assistant text of its brief turn. The ACP wire has
// no "final message" field -- the text arrives as `agent_message_chunk` session updates -- so the
// runtime accumulates them per `messageId` and exposes the result as `get().finalText`, which
// delegate-worker.js reads through the session's `_dshFinalText` accessor. `prompt()` is the one
// door the create path uses to deliver the brief as the worker's FIRST prompt.
S.describe('dsh runtime finalText + prompt', () => {
  const chunk = (text, messageId) => ({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: S.GOLDEN.newSession.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } },
    },
  });
  const notify = (child, msg) => child.stdout.emit('data', `${JSON.stringify(msg)}\n`);

  S.test('finalText accumulates agent_message_chunk per messageId and keeps the LAST message', async (t) => {
    const h = prouteRow.harness(t);
    await h.runtime.start({ ctmSessionId: 'ft1', cwd: '/tmp', env: {} });
    assert.equal(h.runtime.get('ft1').finalText, '', 'no turn has produced text yet');
    notify(h.child, chunk('hel', 'm1'));
    notify(h.child, chunk('lo', 'm1'));
    assert.equal(h.runtime.get('ft1').finalText, 'hello', 'chunks of ONE message concatenate');
    // A new messageId starts a NEW assistant message: the report is the last one, not the whole run.
    notify(h.child, chunk('final answer', 'm2'));
    assert.equal(h.runtime.get('ft1').finalText, 'final answer');
    // Thinking chunks are not an answer and never enter the report text.
    notify(h.child, {
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: S.GOLDEN.newSession.sessionId, update: { sessionUpdate: 'agent_thought_chunk', messageId: 'm2', content: { type: 'text', text: 'hmm' } } },
    });
    assert.equal(h.runtime.get('ft1').finalText, 'final answer');
    await h.stop('ft1');
  });

  S.test('prompt() refuses with dsh_not_running when no child is bound to the session', async (t) => {
    const h = prouteRow.harness(t);
    const refused = await h.runtime.prompt('never-started', { text: 'the brief' });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'dsh_not_running');
  });

  S.test('prompt() sends session/prompt for the bound ACP session and starts the report text over', async (t) => {
    const h = prouteRow.harness(t);
    const started = await h.runtime.start({ ctmSessionId: 'p1', cwd: '/tmp', env: {} });
    notify(h.child, chunk('first turn answer', 'a1'));
    assert.equal(h.runtime.get('p1').finalText, 'first turn answer');

    const delivery = await h.runtime.prompt('p1', { text: 'the brief' });
    assert.equal(delivery.ok, true);
    assert.equal(h.runtime.get('p1').finalText, '', 'a new turn starts the report text over, never the previous answer');
    const sent = h.child.written.find((msg) => msg.method === 'session/prompt');
    assert.deepEqual(sent.params, { sessionId: started.acpSessionId, prompt: [{ type: 'text', text: 'the brief' }] });

    notify(h.child, chunk('second turn answer', 'a2'));
    assert.equal(h.runtime.get('p1').finalText, 'second turn answer');
    delivery.prompt.catch(() => {}); // the fake child answers no session/prompt request
    await h.stop('p1');
  });

  S.test('finalText is bounded so a runaway child cannot grow the entry without limit', async (t) => {
    const h = prouteRow.harness(t);
    await h.runtime.start({ ctmSessionId: 'ft2', cwd: '/tmp', env: {} });
    const big = 'x'.repeat(300 * 1024);
    notify(h.child, chunk(big, 'm1'));
    assert.equal(h.runtime.get('ft2').finalText.length, 256 * 1024);
    await h.stop('ft2');
  });
});

// --- suite 3: the create path ----------------------------------------------

S.describe('createStructuredSession / createDshSession', () => {
  function createHarness() {
    const calls = {
      started: [], setSession: [], setupQueue: [], tracked: [], upserts: [], created: [], broadcasts: 0, frames: [], linked: [], startupTasks: [],
      logs: [], mcpResolves: [], mcpProfiles: [],
    };
    // step A: the profile -> servers resolver is a DEP, so no unit create ever reads
    // ~/.claude.json. The fake records what the create asked for and answers with the current map.
    let mcpServersResult = {};
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-create-'));
    S._harnessDirs.push(dataDir);
    const dshRuntime = {
      started: calls.started,
      async start(args) { calls.started.push(args); return this.result; },
      get() { return { pid: 777 }; },
      result: { ok: true, acpSessionId: 'acp-1', configOptions: S.GOLDEN.newSession.configOptions, agentInfo: {} },
    };
    // every dsh create now resolves a route first (or refuses with dsh_route_unavailable), so
    // the harness carries the routed fakes the same way the server carries the real ones.
    const route = prouteRow.fakeRouteDeps({ getDataDir: () => dataDir });
    const deps = {
      dshRuntime,
      dshRouteDeps: route.deps,
      resolveMcpServers: async (spec) => { calls.mcpResolves.push(spec); return mcpServersResult; },
      // the transcript path is <dataDir>/dsh-transcripts/<acpSessionId>.jsonl and the
      // create path registers it with the session stream.
      getDataDir: () => dataDir,
      linkSession: (id, acpSessionId, jsonlPath) => calls.linked.push({ id, acpSessionId, jsonlPath }),
      buildLaunchEnv: () => ({ DSH_PERMISSION_MODE: 'workspace-write' }),
      normalizeAgentType: require('../../../lib/agent-capabilities').normalizeAgentType,
      detectAgentType: require('../../../lib/agent-capabilities').detectAgentType,
      now: () => 1700000000000,
      setSessionAttentionFields: () => {},
      setSession: (id, session) => calls.setSession.push({ id, session }),
      setupQueueForSession: (id) => calls.setupQueue.push(id),
      telemetry: { track: (name, props) => calls.tracked.push({ name, props }) },
      detachOwnerMutation: (_label, fn) => fn(),
      dbModule: {
        upsertSession: (id, row) => calls.upserts.push({ id, row }),
        // step A: the durable per-session profile write (db.js updateStartupTaskMcpProfile).
        updateStartupTaskMcpProfile: (id, profile) => calls.mcpProfiles.push({ id, profile }),
      },
      hostname: 'test-host',
      sendCreated: (ws, session, opts) => calls.created.push({ ws, session, opts }),
      broadcastSessionList: () => { calls.broadcasts += 1; },
      logError: (...args) => { calls.logs.push(args.map((value) => String(value)).join(' ')); },
      wsSend: (ws, payload) => calls.frames.push(JSON.parse(payload)),
      // The durable restore record. Positional, exactly like server.js's helper.
      addStartupTaskWithRetry: (label, args) => { calls.startupTasks.push({ label, args }); },
    };
    S.dshSession.configure(() => deps);
    S.structuredSession.configure(() => deps);
    return { deps, calls, dshRuntime, dataDir, route, setMcpServers: (value) => { mcpServersResult = value; } };
  }

  S.test('declines a non-dsh request', async () => {
    const { calls } = createHarness();
    const handled = await S.dshSession.createDshSession({
      agentType: 'claude', cwd: '/tmp', id: 'c1', launchParams: { cmd: 'claude', title: 'Claude Code: /tmp' },
      msg: { cmd: 'claude' }, ws: null,
    });
    assert.equal(handled, false);
    assert.equal(calls.started.length, 0);
    assert.equal(calls.setSession.length, 0);
  });

  S.test('declines a dsh request through the dispatcher only after the Memda strategy does', async () => {
    const { calls } = createHarness();
    const handled = await S.structuredSession.createStructuredSession({
      agentType: 'dsh', cwd: '/tmp', id: 'c2', launchParams: { cmd: 'dsh', title: 'DeepSeek Harness: /tmp' },
      msg: { cmd: 'dsh' }, ws: null,
    });
    assert.equal(handled, true);
    assert.equal(calls.started.length, 1);
    assert.equal(calls.started[0].ctmSessionId, 'c2');
    // the routed env is the launch env plus the session token; the patch rides on argv.
    assert.deepEqual(calls.started[0].env, { DSH_PERMISSION_MODE: 'workspace-write', ANTHROPIC_AUTH_TOKEN: S.ROUTE_TOKEN });
    assert.equal(typeof calls.started[0].onStopped, 'function');
  });

  S.test('the resolved profile reaches the child as ACP entries; the token rides the entry, not the process env', async () => {
    const previousToken = process.env.MEMDA_API_TOKEN;
    process.env.MEMDA_API_TOKEN = MCP_FAKE_TOKEN;
    try {
      const h = createHarness();
      h.setMcpServers({
        'memda': {
          name: 'memda', command: '/opt/pinned-node/bin/node', args: ['/opt/memda/bin/memda-mcp-stdio.js'], env: {}, type: 'stdio',
        },
        'codebase-memory-mcp': { name: 'codebase-memory-mcp', url: 'http://127.0.0.1:3458/mcp/codebase-memory-mcp', type: 'http' },
        'legacy-sse': { name: 'legacy-sse', url: 'https://example.test/sse', type: 'sse' },
      });
      await S.dshSession.createDshSession({
        agentType: 'dsh', cwd: '/tmp/ws', id: 's11',
        launchParams: { cmd: 'dsh', title: 'DeepSeek Harness: /tmp/ws' },
        msg: { cmd: 'dsh', mcp_profile: 'full' }, ws: null,
      });
      // The resolver got the RESOLVED profile plus the session identity it needs.
      assert.deepEqual(h.calls.mcpResolves, [{ profile: 'full', homeDir: '', cwd: '/tmp/ws', ctmSessionId: 's11' }]);
      const started = h.calls.started[0];
      assert.deepEqual(started.mcpServers, [
        {
          name: 'memda',
          command: '/opt/pinned-node/bin/node',
          args: ['/opt/memda/bin/memda-mcp-stdio.js'],
          env: [
            { name: 'CTM_SESSION_ID', value: 's11' },
            { name: 'MEMDA_API_TOKEN', value: MCP_FAKE_TOKEN },
          ],
        },
        { type: 'http', name: 'codebase-memory-mcp', url: 'http://127.0.0.1:3458/mcp/codebase-memory-mcp', headers: [] },
      ]);
      // The child's OWN env is exactly what it was before — the token never rides it.
      assert.deepEqual(started.env, { DSH_PERMISSION_MODE: 'workspace-write', ANTHROPIC_AUTH_TOKEN: S.ROUTE_TOKEN });
      // The unsupported declaration is reported once, by name.
      assert.equal(h.calls.logs.filter((line) => line.includes('legacy-sse')).length, 1);
      // The explicit setting is durable for the next restore.
      await prouteRow.settle();
      assert.deepEqual(h.calls.mcpProfiles, [{ id: 's11', profile: 'full' }]);
    } finally {
      if (previousToken === undefined) delete process.env.MEMDA_API_TOKEN;
      else process.env.MEMDA_API_TOKEN = previousToken;
    }
  });

  S.test('a dsh WORKER never carries the runtime bearer and never inherits the lead profile servers', async () => {
    const previousToken = process.env.MEMDA_API_TOKEN;
    process.env.MEMDA_API_TOKEN = MCP_FAKE_TOKEN;
    try {
      const memdaSpec = { name: 'memda', command: '/opt/pinned-node/bin/node', args: ['/opt/memda/bin/memda-mcp-stdio.js'], env: {}, type: 'stdio' };
      const workerCreate = async (id, acp) => {
        const h = createHarness();
        h.setMcpServers({ 'memda': memdaSpec });
        h.deps.buildLaunchEnv = () => ({ DSH_PERMISSION_MODE: 'workspace-write', ANTHROPIC_AUTH_TOKEN: 'worker-tok' });
        h.dshRuntime.prompt = async () => ({ ok: true, prompt: Promise.resolve() });
        await S.dshSession.createDshSession({
          agentType: 'dsh', cwd: '/tmp/ws', id, launchParams: { cmd: 'dsh' },
          msg: { cmd: 'dsh', agentRole: 'worker', acp }, ws: null,
        });
        return h.calls.started[0];
      };
      const named = await workerCreate('wk-1', { prompt: 'brief', mcpServers: { 'memda': memdaSpec } });
      assert.deepEqual(named.mcpServers, [{
        name: 'memda', command: '/opt/pinned-node/bin/node', args: ['/opt/memda/bin/memda-mcp-stdio.js'],
        env: [{ name: 'CTM_SESSION_ID', value: 'wk-1' }],
      }]);
      assert.equal(named.env.ANTHROPIC_AUTH_TOKEN, 'worker-tok', 'the worker keeps its own budgeted credential');
      assert.doesNotMatch(JSON.stringify(named), new RegExp(MCP_FAKE_TOKEN));
      const none = await workerCreate('wk-2', { prompt: 'brief' });
      assert.deepEqual(none.mcpServers, [], 'no MCP map = no servers (strict-MCP diet), never the lead profile');
    } finally {
      if (previousToken === undefined) delete process.env.MEMDA_API_TOKEN;
      else process.env.MEMDA_API_TOKEN = previousToken;
    }
  });

  S.test('no explicit profile resolves to the default and writes no setting; no servers forwards', async () => {
    const h = createHarness();
    await S.dshSession.createDshSession({
      agentType: 'dsh', cwd: '/tmp/ws', id: 's12', launchParams: { cmd: 'dsh' }, msg: { cmd: 'dsh' }, ws: null,
    });
    assert.deepEqual(h.calls.mcpResolves, [{ profile: 'core', homeDir: '', cwd: '/tmp/ws', ctmSessionId: 's12' }]);
    // the resolved 'core'
    // profile itself contributes no server here (this harness's HOME has no ~/.claude.json), so the ONE
    // entry the child starts with is the LEAD's own ctm-chrome door mount — built by the same helper
    // production calls, hence host-specific paths (never a literal).
    const mountMod = require('../../../lib/chrome-door/mount');
    const { chromeTokenStore } = require('../../../lib/chrome-door/tokens');
    const expectedChrome = mountMod.dshServerEntry(mountMod.buildChromeMount({ tokenPath: chromeTokenStore().pathFor('s12') }));
    assert.deepEqual(h.calls.started[0].mcpServers, [expectedChrome]);
    await prouteRow.settle();
    // '' means "no opinion" — the column's own default already says so (never written as 'core').
    assert.deepEqual(h.calls.mcpProfiles, []);
  });

  S.test('no artefact the create writes carries the token (logs, frames, rows, transcript)', async () => {
    const previousToken = process.env.MEMDA_API_TOKEN;
    process.env.MEMDA_API_TOKEN = MCP_FAKE_TOKEN;
    try {
      const h = createHarness();
      h.setMcpServers({
        'memda': {
          name: 'memda',
          command: '/opt/pinned-node/bin/node',
          args: ['/opt/memda/bin/memda-mcp-stdio.js'],
          env: { MEMDA_API_TOKEN: MCP_FAKE_TOKEN },
          type: 'stdio',
        },
      });
      const ws = { readyState: 1 };
      await S.dshSession.createDshSession({
        agentType: 'dsh', cwd: '/tmp/ws', id: 's13',
        launchParams: { cmd: 'dsh', title: 'DeepSeek Harness: /tmp/ws' }, msg: { cmd: 'dsh' }, ws,
      });
      const session = h.calls.setSession[0].session;
      // Force the transcript artefact into existence through the session's OWN writer, then read it.
      session._dshTranscript.appendTurnFailed('turn probe');
      await session._dshTranscript.whenIdle();
      const transcript = fs.readFileSync(session.jsonlPath, 'utf8');
      assert.ok(transcript.length > 0, 'the transcript artefact exists and was read');

      const artefacts = {
        logs: h.calls.logs.join('\n'),
        frames: JSON.stringify(h.calls.frames),
        upserts: JSON.stringify(h.calls.upserts),
        startupTasks: JSON.stringify(h.calls.startupTasks),
        createdFrames: prouteRow.safeJson(h.calls.created),
        sessionRow: prouteRow.safeJson(session),
        transcript,
      };
      for (const [name, text] of Object.entries(artefacts)) {
        assert.equal(String(text).includes(MCP_FAKE_TOKEN), false, `${name} leaked the token`);
      }
      // The token exists in exactly ONE place: the ACP request the runtime sends on the child's stdin.
      assert.equal(JSON.stringify(h.calls.started).includes(MCP_FAKE_TOKEN), true);
    } finally {
      if (previousToken === undefined) delete process.env.MEMDA_API_TOKEN;
      else process.env.MEMDA_API_TOKEN = previousToken;
    }
  });

  S.test('a failing runtime sends the create error frame and creates no session', async () => {
    const { deps, calls } = createHarness();
    deps.dshRuntime.result = { ok: false, code: 'dsh_not_found', message: 'DeepSeek Harness (dsh) was not found on PATH' };
    const handled = await S.dshSession.createDshSession({
      agentType: 'dsh', cwd: '/tmp', id: 'c3', launchParams: { cmd: 'dsh' }, msg: { cmd: 'dsh' },
      ws: { readyState: 1 },
    });
    assert.equal(handled, true);
    assert.equal(calls.setSession.length, 0);
    assert.equal(calls.created.length, 0);
    assert.equal(calls.broadcasts, 0);
    assert.deepEqual(calls.frames, [{
      type: 'error', id: 'c3', code: 'dsh_not_found', message: 'DeepSeek Harness (dsh) was not found on PATH',
    }]);
  });

  S.test('a successful create registers the session and sends created', async () => {
    const { calls } = createHarness();
    const ws = { readyState: 1 };
    const handled = await S.dshSession.createDshSession({
      agentType: 'dsh', cwd: '/tmp/ws', id: 'c4',
      launchParams: { cmd: 'dsh', title: 'DeepSeek Harness: /tmp/ws' }, msg: { cmd: 'dsh' }, ws,
    });
    assert.equal(handled, true);
    assert.equal(calls.setSession.length, 1);
    const session = calls.setSession[0].session;
    assert.equal(session.id, 'c4');
    assert.equal(session.type, 'dsh');
    assert.equal(session.transport, 'acp');
    assert.equal(session.agentType, 'dsh');
    assert.equal(session.agentSessionId, 'acp-1');
    assert.equal(session.model_provider, 'dsh');
    // the harness reports the model as a JSON pair (`["anthropic","deepseek-v4p1-flash"]`);
    // the session row carries the PLAIN id, never the raw pair text.
    assert.equal(S.GOLDEN.newSession.configOptions[0].currentValue, '["anthropic","deepseek-v4p1-flash"]');
    assert.equal(session.model_id, 'deepseek-v4p1-flash');
    assert.deepEqual(session.clients, [ws]);
    assert.deepEqual(calls.setupQueue, ['c4']);
    assert.deepEqual(calls.tracked, [{ name: 'ctm_session', props: { type: 'dsh' } }]);
    assert.equal(calls.upserts.length, 1);
    assert.equal(calls.upserts[0].row.provider, 'dsh');
    assert.equal(calls.upserts[0].row.agentSessionId, 'acp-1');
    assert.equal(calls.upserts[0].row.hostname, 'test-host');
    assert.equal(calls.created.length, 1);
    assert.equal(calls.created[0].session.id, 'c4');
    assert.deepEqual(calls.created[0].opts, { pid: 777 });
    assert.equal(calls.broadcasts, 1);
  });

  S.test('an unknown model config option reads as null', async () => {
    const { deps, calls } = createHarness();
    deps.dshRuntime.result = { ok: true, acpSessionId: 'acp-2', configOptions: [], agentInfo: {} };
    await S.dshSession.createDshSession({
      agentType: 'dsh', cwd: '/tmp', id: 'c5', launchParams: { cmd: 'dsh' }, msg: { cmd: 'dsh' }, ws: null,
    });
    assert.equal(calls.setSession[0].session.model_id, null);
  });

  // the create path owns the transcript — path, session field, index row, and the
  // session-stream registration — and every ACP update the runtime forwards lands in that file.
  S.test('create writes the CTM transcript, indexes its path and links the ACP session', async () => {
    const { calls, dataDir } = createHarness();
    const handled = await S.dshSession.createDshSession({
      agentType: 'dsh', cwd: '/tmp/ws', id: 'c6',
      launchParams: { cmd: 'dsh', title: 'DeepSeek Harness: /tmp/ws' }, msg: { cmd: 'dsh' }, ws: null,
    });
    assert.equal(handled, true);
    const session = calls.setSession[0].session;
    const expectedPath = path.join(dataDir, 'dsh-transcripts', 'acp-1.jsonl');
    assert.equal(session.jsonlPath, expectedPath);
    assert.equal(calls.upserts[0].row.jsonlPath, expectedPath);
    assert.equal(typeof session._dshTranscript.onUpdate, 'function');
    assert.deepEqual(calls.linked, [{ id: 'c6', acpSessionId: 'acp-1', jsonlPath: expectedPath }]);

    // The session the server keeps IS the writer's owner: forwarding an update through it appends a row.
    session._dshTranscript.onUpdate({
      sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: 'hello' },
    });
    session._dshTranscript.flush();
    await session._dshTranscript.whenIdle();
    const rows = fs.readFileSync(expectedPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].provider, 'dsh');
    assert.equal(rows[0].sessionId, 'acp-1');
    assert.equal(rows[0].cwd, '/tmp/ws');
    assert.deepEqual(rows[0].message.content, [{ type: 'text', text: 'hello' }]);
  });

  S.test('the create path leaves the transcript in place (append-only, never unlinked)', async () => {
    const { calls, dataDir } = createHarness();
    await S.dshSession.createDshSession({
      agentType: 'dsh', cwd: '/tmp/ws', id: 'c7', launchParams: { cmd: 'dsh' }, msg: { cmd: 'dsh' }, ws: null,
    });
    const file = calls.setSession[0].session.jsonlPath;
    const writer = calls.setSession[0].session._dshTranscript;
    writer.appendUserPrompt({ text: 'one', clientMessageId: 'cm-7' });
    await writer.whenIdle();
    const before = fs.readFileSync(file);
    writer.appendTurnInterrupted();
    await writer.whenIdle();
    assert.ok(fs.existsSync(file));
    const after = fs.readFileSync(file);
    assert.equal(after.subarray(0, before.length).toString(), before.toString());
    // adds exactly ONE tree beside the transcripts: `dsh/patches/<ctmSessionId>.yml` (mode 0600).
    assert.deepEqual(fs.readdirSync(dataDir), ['dsh', 'dsh-transcripts'], 'no extra tree beyond the patch dir');
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'dsh-transcripts')), ['acp-1.jsonl']);
  });
});