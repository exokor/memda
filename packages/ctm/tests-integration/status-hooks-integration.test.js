'use strict';
// End-to-end: status-hooks module wires LEDGER transitions (onLedgerTransition) to the bus and hook-executor.
// Verifies env vars, command selection, and that a project .ctm-hooks.json
// override wins over the global setting.

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const os = require('os');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { waitFor } = require('../../../tools/wait-for');
const trustedRepos = require('../lib/trusted-repos');

// A project `.ctm-hooks.json` is a shell command taken from the repository, so it
// applies only while ENFORCEMENT is on — `repo_trust_enforce` literal `true` AND a usable
// `trusted_repo_roots` list — read through the production `dbModule.getSetting`. So `trusts(dir)` is
// exactly what the owner's admin writes return, `enforced({})` is the enforced-but-nothing-trusted
// control, and a reader with NO flag at all is the pre-change behaviour (contract rule 2: no
// enforcement ⇒ no trust question, every directory trusted).
const TRUST_KEY = trustedRepos.SETTING_KEY;
const ENFORCE_KEY = trustedRepos.ENFORCE_KEY;
function trustReader(trustedDirs, { enforce = true } = {}) {
  const list = (trustedDirs || []).map((dir) => fs.realpathSync(dir));
  return (key, fallback) => {
    if (key === ENFORCE_KEY) return enforce;
    if (key === TRUST_KEY) return list;
    return fallback;
  };
}

// Fresh require each test — status-hooks holds module-level state.
function freshStatusHooks() {
  delete require.cache[require.resolve('../lib/status-hooks')];
  delete require.cache[require.resolve('../lib/session-state-bus')];
  delete require.cache[require.resolve('../lib/status-hooks-config')];
  return require('../lib/status-hooks');
}

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hooks-int-'));
}

// Records every hook-executor invocation so a "nothing fires" test asserts on the
// synchronous dispatch instead of sleeping and checking for a missing file.
function spyOnRunHook() {
  const hookExecutor = require('../lib/hook-executor');
  const originalRunHook = hookExecutor.runHook;
  const invocations = [];
  hookExecutor.runHook = (input) => {
    invocations.push(input);
    return originalRunHook(input);
  };
  return { invocations, restore() { hookExecutor.runHook = originalRunHook; } };
}

const tmpDirs = [];
afterEach(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  tmpDirs.length = 0;
});

describe('status-hooks integration (bus → hook-executor)', () => {
  test('maps every ledger verdict status onto a hook state (resuming/exited fire nothing)', () => {
    const sh = freshStatusHooks();
    assert.deepStrictEqual({ ...sh.BUS_STATE_BY_VERDICT }, {
      running: 'busy', stalled: 'busy', needs_you: 'waiting_input', idle: 'idle', unknown: 'idle',
    });
    const seen = [];
    sh._bus.on('statechange', (e) => seen.push(e.newState));
    sh.registerSession('sess-map', { providerId: 'claude-code' });
    for (const status of ['resuming', 'exited', 'bogus']) sh.onLedgerTransition('sess-map', status);
    assert.deepStrictEqual(seen, []);
    sh.onLedgerTransition('sess-map', 'running');
    sh.onLedgerTransition('sess-map', 'stalled'); // still busy: one event only
    sh.onLedgerTransition('sess-map', 'needs_you');
    sh.onLedgerTransition('sess-map', 'unknown');
    assert.deepStrictEqual(seen, ['busy', 'waiting_input', 'idle']);
    sh.unregisterSession('sess-map');
  });

  test('a transition for a session that is not registered is ignored (no bus state leak after unregister)', () => {
    const sh = freshStatusHooks();
    sh.onLedgerTransition('never-registered', 'running');
    assert.strictEqual(sh._bus._size(), 0);
  });

  test('fires onBusy hook with CTM_* + CCMANAGER_* env vars when session goes busy', async () => {
    const sh = freshStatusHooks();
    const dir = mkTmpDir(); tmpDirs.push(dir);
    const outFile = path.join(dir, 'out.log');

    // Project config: onBusy emits key=value lines for each env var we care about.
    // echo unambiguously prints "KEY=<value>" even when <value> is empty, so the
    // test can parse a stable map (printenv silently skips empty vars).
    fs.writeFileSync(path.join(dir, '.ctm-hooks.json'), JSON.stringify({
      onBusy: `{
        echo "NEW=$CTM_NEW_STATE";
        echo "OLD=$CTM_OLD_STATE";
        echo "SID=$CTM_SESSION_ID";
        echo "ALIAS_NEW=$CCMANAGER_NEW_STATE";
        echo "ALIAS_SID=$CCMANAGER_SESSION_ID";
        echo "PROV=$CTM_PROVIDER";
        echo "CWD=$CTM_WORKTREE_PATH";
        echo "BR=$CTM_WORKTREE_BRANCH";
      } > '${outFile}'`,
    }));

    // Mock db with no global config → project is sole source. The directory is TRUSTED:
    // without that entry the project layer is refused and no hook fires at all.
    sh.configure({ dbModule: { getSetting: trustReader([dir]) } });

    sh.registerSession('sess-A', { providerId: 'claude-code', cwd: dir, branch: 'main', tabTitle: 'tabA' });
    sh.onLedgerTransition('sess-A', 'running');
    // Wait for the hook to spawn, write, and exit — child_process is async.
    // NOTE: `{ ...; } > outFile` creates the file the instant the shell opens the
    // redirect, BEFORE the echoes run — so existence is not completeness. Gate on
    // the LAST line (BR=) so we never parse a partially-flushed file (the race that
    // left CCMANAGER_NEW_STATE undefined under load).
    const raw = await waitFor(() => {
      const text = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
      return /^BR=/m.test(text) ? text : null;
    }, { intervalMs: 50, label: 'hook wrote its complete output' });

    const kv = Object.fromEntries(
      raw.trim().split('\n').map(l => {
        const i = l.indexOf('=');
        return [l.slice(0, i), l.slice(i + 1)];
      })
    );
    assert.strictEqual(kv.NEW, 'busy');
    assert.strictEqual(kv.OLD, 'idle');
    assert.strictEqual(kv.SID, 'sess-A');
    assert.strictEqual(kv.ALIAS_NEW, 'busy', 'CCMANAGER_NEW_STATE alias');
    assert.strictEqual(kv.ALIAS_SID, 'sess-A', 'CCMANAGER_SESSION_ID alias');
    assert.strictEqual(kv.PROV, 'claude-code');
    assert.strictEqual(kv.CWD, dir);
    assert.strictEqual(kv.BR, 'main');

    // untrusted control: the SAME directory, the SAME `.ctm-hooks.json`, the SAME transition
    // only the trust list differs. The project hook must not fire.
    const spy = spyOnRunHook();
    try {
      const untrusted = freshStatusHooks();
      // Enforced, with nothing listed: a project hook is refused. (A reader with NO flag is the
      // flag-off case, covered by the control below.)
      untrusted.configure({ dbModule: { getSetting: trustReader([], { enforce: true }) } });
      untrusted.registerSession('sess-A-untrusted', { providerId: 'claude-code', cwd: dir, branch: 'main' });
      untrusted.onLedgerTransition('sess-A-untrusted', 'running');
      assert.strictEqual(spy.invocations.length, 0, 'an untrusted repo runs no project hook');
      untrusted.unregisterSession('sess-A-untrusted');
    } finally {
      spy.restore();
    }
  });

  test('fires onIdle hook once on the ledger idle transition, through the real executor', async () => {
    const dir = mkTmpDir(); tmpDirs.push(dir);
    const idleFile = path.join(dir, 'idle.log');
    const command = `echo idled > '${idleFile}'`;
    const hookExecutor = require('../lib/hook-executor');
    const originalRunHook = hookExecutor.runHook;
    const invocations = [];
    const completions = [];
    let sh = null;

    try {
      hookExecutor.runHook = (input) => {
        invocations.push(input);
        const done = originalRunHook(input);
        completions.push(done);
        return done;
      };
      fs.writeFileSync(path.join(dir, '.ctm-hooks.json'), JSON.stringify({
        onIdle: command,
      }));
      sh = freshStatusHooks();
      const transitions = [];
      sh._bus.on('statechange', (event) => transitions.push(event));
      // the directory is trusted, so the project `.ctm-hooks.json` layer applies.
      sh.configure({ dbModule: { getSetting: trustReader([dir]) } });

      sh.registerSession('sess-B', { providerId: 'shell', cwd: dir, branch: 'idle-branch', tabTitle: 'idle tab' });
      sh.onLedgerTransition('sess-B', 'running'); // idle -> busy (no onBusy command configured)
      assert.strictEqual(invocations.length, 0, 'no onBusy command, so nothing runs');

      sh.onLedgerTransition('sess-B', 'idle');
      sh.onLedgerTransition('sess-B', 'idle'); // a repeat is not a second fire
      assert.strictEqual(transitions.filter((event) => event.newState === 'idle').length, 1);
      assert.strictEqual(invocations.length, 1, 'the idle transition invokes hook-executor exactly once');

      const result = await completions[0];
      assert.strictEqual(result.ok, true, result.error || 'idle hook execution should succeed');
      assert.strictEqual(result.timedOut, false, 'real hook execution must retain the production default timeout');
      assert.strictEqual(invocations[0].command, command);
      // No project/global timeoutMs: the merged production default applies
      // (lib/status-hooks-config.js:70).
      assert.strictEqual(invocations[0].timeoutMs, 10_000);
      assert.strictEqual(invocations[0].cwd, dir);
      assert.deepStrictEqual(invocations[0].env, {
        CTM_OLD_STATE: 'busy',
        CTM_NEW_STATE: 'idle',
        CTM_SESSION_ID: 'sess-B',
        CTM_PROVIDER: 'shell',
        CTM_WORKTREE_PATH: dir,
        CTM_WORKTREE_BRANCH: 'idle-branch',
        CTM_TAB_TITLE: 'idle tab',
        CCMANAGER_OLD_STATE: 'busy',
        CCMANAGER_NEW_STATE: 'idle',
        CCMANAGER_SESSION_ID: 'sess-B',
        CCMANAGER_WORKTREE_PATH: dir,
        CCMANAGER_WORKTREE_BRANCH: 'idle-branch',
      });
      assert.strictEqual(fs.readFileSync(idleFile, 'utf8'), 'idled\n');

      // untrusted control: revoke the directory (enforcement stays ON). The NEXT dispatch (same
      // file, same transition) is refused — revocation applies to the next hook run, never to one
      // already running.
      sh.configure({ dbModule: { getSetting: trustReader([], { enforce: true }) } });
      sh.registerSession('sess-B-untrusted', { providerId: 'shell', cwd: dir, branch: 'idle-branch' });
      sh.onLedgerTransition('sess-B-untrusted', 'running');
      sh.onLedgerTransition('sess-B-untrusted', 'idle');
      assert.strictEqual(invocations.length, 1, 'the revoked directory runs no project hook');
    } finally {
      if (sh) { sh.unregisterSession('sess-B'); sh.unregisterSession('sess-B-untrusted'); }
      hookExecutor.runHook = originalRunHook;
      await Promise.all(completions);
    }
  });

  test('project .ctm-hooks.json overrides global setting', async () => {
    const sh = freshStatusHooks();
    const dir = mkTmpDir(); tmpDirs.push(dir);
    const projectFile = path.join(dir, 'project.log');
    const globalFile = path.join(dir, 'global.log');

    fs.writeFileSync(path.join(dir, '.ctm-hooks.json'), JSON.stringify({
      onBusy: `echo PROJECT > '${projectFile}'`,
    }));

    const settings = {
      ctm_status_hooks: { onBusy: `echo GLOBAL > '${globalFile}'` },
      // the project layer is a shell command from the repository, so it wins only while
      // ENFORCEMENT is on and the directory holding it is trusted. Both are mutable, so the control
      // below can revoke the directory.
      [ENFORCE_KEY]: true,
      [TRUST_KEY]: [fs.realpathSync(dir)],
    };
    sh.configure({ dbModule: { getSetting: (k, d) => (k in settings ? settings[k] : d) } });

    sh.registerSession('sess-C', { providerId: 'shell', cwd: dir });
    sh.onLedgerTransition('sess-C', 'running');
    // Poll for the spawned hook's output rather than a fixed wait (flaky under load).
    await waitFor(() => fs.existsSync(projectFile), { intervalMs: 50, label: 'project hook output' });

    assert.ok(fs.existsSync(projectFile), 'project hook fired');
    assert.ok(!fs.existsSync(globalFile), 'global hook should NOT fire (project overrides)');

    // untrusted control: revoke the directory and the project layer stops applying — the
    // repo's file can no longer override the user's own global `ctm_status_hooks` setting, which
    // is exactly the escalation exists to stop.
    settings[TRUST_KEY] = [];
    fs.rmSync(projectFile, { force: true });
    sh.registerSession('sess-C-untrusted', { providerId: 'shell', cwd: dir });
    sh.onLedgerTransition('sess-C-untrusted', 'running');
    await waitFor(() => fs.existsSync(globalFile), { intervalMs: 50, label: 'global hook output after revocation' });

    assert.ok(fs.existsSync(globalFile), 'the global setting still fires for an untrusted repo');
    assert.ok(!fs.existsSync(projectFile), 'the revoked project hook no longer overrides it');
    sh.unregisterSession('sess-C-untrusted');
  });

  test('global config fires when no project file exists', async () => {
    const sh = freshStatusHooks();
    const dir = mkTmpDir(); tmpDirs.push(dir);
    const globalFile = path.join(dir, 'global.log');

    const settings = {
      ctm_status_hooks: { onWaitingInput: `echo WAITING > '${globalFile}'` },
    };
    sh.configure({ dbModule: { getSetting: (k, d) => (k in settings ? settings[k] : d) } });

    sh.registerSession('sess-D', { providerId: 'claude-code', cwd: dir });
    sh.onLedgerTransition('sess-D', 'needs_you');
    // Poll for the spawned hook's output rather than a fixed wait (flaky under load).
    await waitFor(() => fs.existsSync(globalFile), { intervalMs: 50, label: 'global hook output' });

    assert.ok(fs.existsSync(globalFile), 'global waiting_input hook fired');
  });

  test('state bus still tracks busy and idle when no project or global hook command exists', () => {
    const sh = freshStatusHooks();
    const dir = mkTmpDir(); tmpDirs.push(dir);

    sh.configure({ dbModule: { getSetting: () => null } });
    sh.registerSession('sess-no-config-hooks', { providerId: 'shell', cwd: dir });
    const seen = [];
    sh._bus.on('statechange', (e) => seen.push(`${e.oldState}->${e.newState}`));

    sh.onLedgerTransition('sess-no-config-hooks', 'running');
    sh.onLedgerTransition('sess-no-config-hooks', 'idle');
    assert.deepStrictEqual(seen, ['idle->busy', 'busy->idle']);
  });

  test('disabled config skips all hooks', () => {
    const spy = spyOnRunHook();
    const sh = freshStatusHooks();
    const dir = mkTmpDir(); tmpDirs.push(dir);
    const shouldNotExist = path.join(dir, 'nope.log');

    fs.writeFileSync(path.join(dir, '.ctm-hooks.json'), JSON.stringify({
      enabled: false,
      onBusy: `echo NO > '${shouldNotExist}'`,
    }));

    sh.configure({ dbModule: { getSetting: () => null } });
    try {
      sh.registerSession('sess-E', { cwd: dir });
      sh.onLedgerTransition('sess-E', 'running');
      assert.strictEqual(spy.invocations.length, 0, 'the executor is never invoked');
    } finally {
      spy.restore();
      sh.unregisterSession('sess-E');
    }
    assert.strictEqual(fs.existsSync(shouldNotExist), false);
  });

  test('unregisterSession prevents future transitions', () => {
    const spy = spyOnRunHook();
    const sh = freshStatusHooks();
    const dir = mkTmpDir(); tmpDirs.push(dir);
    const marker = path.join(dir, 'after-unreg.log');

    fs.writeFileSync(path.join(dir, '.ctm-hooks.json'), JSON.stringify({
      onIdle: `echo IDLE > '${marker}'`,
    }));

    sh.configure({ dbModule: { getSetting: () => null } });
    try {
      sh.registerSession('sess-F', { cwd: dir });
      sh.onLedgerTransition('sess-F', 'running');
      sh.unregisterSession('sess-F');
      sh.onLedgerTransition('sess-F', 'idle'); // e.g. the exit-time verdict after unregister
      assert.strictEqual(spy.invocations.length, 0, 'no transition fires after unregister');
    } finally {
      spy.restore();
    }
    assert.strictEqual(fs.existsSync(marker), false);
  });
});

// The hook BRIDGE end,
// run as a real child process against a real (leased-port) HTTP fixture. It proves the two halves of
// the CTM contract the server side depends on: the runtime bearer rides the request, and the bounded
// `memory_query` exists on UserPromptSubmit only — never inside the raw audit payload.
describe('claude-hook bridge (memory bearer + bounded memory_query)', () => {
  test('UserPromptSubmit carries the runtime bearer and a bounded memory_query; a tool route carries neither', async () => {
    // Bind port 0 and read the real number back: pick-then-bind raced other processes (listen
    // EADDRINUSE). The child below needs only the number, and it is never released in between.
    let port = 0;
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        seen.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(body) });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    try {
      const runHook = (route, payload, env) => new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'claude-hook.js'), String(port), route], {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.stderr.on('data', (chunk) => { err += chunk; });
        child.on('close', (code) => resolve({ code, out, err }));
        child.stdin.end(JSON.stringify(payload));
      });
      // Every token alias is cleared first: the bridge must send exactly the token this test sets.
      const baseEnv = { ...process.env, CTM_SESSION_ID: 'sess-1' };
      for (const key of ['CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN']) delete baseEnv[key];
      const env = { ...baseEnv, CTM_TOKEN: 'tok-bridge' };

      const prompt = 'P'.repeat(9000);
      const submit = await runHook('start', {
        session_id: 'prov-1', hook_event_name: 'UserPromptSubmit', cwd: '/tmp/project', prompt,
      }, env);
      assert.strictEqual(submit.code, 0, submit.err);
      assert.strictEqual(seen.length, 1);
      assert.strictEqual(seen[0].url, '/hook/claude/start');
      assert.strictEqual(seen[0].authorization, 'Bearer tok-bridge');
      assert.strictEqual(seen[0].body.ctm_id, 'sess-1');
      assert.strictEqual(seen[0].body.memory_query.length, 8000, 'the recall query is bounded at 8000 chars');
      assert.strictEqual(seen[0].body.memory_query, prompt.slice(0, 8000));
      assert.strictEqual(seen[0].body.prompt_head.length, 1024, 'the existing audit field is unchanged');
      const rawPayload = JSON.parse(seen[0].body.payload);
      assert.strictEqual(rawPayload.prompt, undefined, 'the raw payload never carried the prompt');
      assert.strictEqual(rawPayload.memory_query, undefined, 'nor the recall query — it rides its own bounded field');
      assert.strictEqual(rawPayload.session_id, 'prov-1');

      const tool = await runHook('PostToolUse', { session_id: 'prov-1', hook_event_name: 'PostToolUse', prompt: 'ignored' }, env);
      assert.strictEqual(tool.code, 0, tool.err);
      assert.strictEqual(seen[1].authorization, 'Bearer tok-bridge');
      assert.strictEqual(seen[1].body.memory_query, undefined, 'no recall query on a tool route');

      const bare = await runHook('start', { session_id: 'prov-1', hook_event_name: 'UserPromptSubmit', prompt: 'hello' }, baseEnv);
      assert.strictEqual(bare.code, 0, bare.err);
      assert.strictEqual(seen[2].authorization, undefined, 'an unset token sends no authorization header');
      assert.strictEqual(seen[2].body.memory_query, 'hello');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

// The three NATIVE
// provider bridges, each driven through its exported main() against a real leased-port HTTP fixture.
// They run IN-PROCESS, never as children: one process spawning several vendors' hook bridges that
// post to its own listener is a pattern a security agent may terminate, so these run
// in-process. Nothing here sleeps: main()'s own settlement is
// the barrier, and every fixture answers (or deliberately never answers) so a settlement is observed
// rather than waited for.
describe('native provider memory bridges (Codex / Gemini / Cursor)', () => {
  const { renderMemoryNotice } = require('../lib/agent-memory-broker');

  // Every token alias and the parent session's own model generation are cleared first: a bridge must
  // send exactly the identity this test sets.
  //
  // `CTM_MODEL_PROCESS_GENERATION` is cleared for the same reason: the outer caller's own identity is
  // NOT a synthetic child generation, and a bridge that inherits it adds a `process_generation` key to
  // a status body that must stay exactly its own keys (bin/gemini-hook.js includes the field whenever
  // the env carries one). `CODEX_THREAD_ID` is cleared too: a run inside a Codex session otherwise
  // leaks the host thread id into the bridge's identity. A case that wants a child generation supplies
  // it explicitly on top of this base — the fixture, never the host's ambient env, decides what the
  // child sees.
  const baseEnv = () => {
    const env = { ...process.env, CTM_SESSION_ID: 'ctm-9' };
    for (const key of ['CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN', 'CTM_MODEL_PROCESS_GENERATION', 'CODEX_THREAD_ID']) delete env[key];
    return env;
  };

  // Literal requires (dynamic-require-lint): each bridge's CLI is a thin wrapper over this main().
  const BRIDGES = {
    'agent-memory-hook.js': (argv, opts) => require('../bin/agent-memory-hook').main(argv, opts),
    'gemini-hook.js': (argv, opts) => require('../bin/gemini-hook').main({ argv, ...opts }),
    'cursor-hook.js': (argv, opts) => require('../bin/cursor-hook').main({ argv, ...opts }),
  };

  // Run a bridge in-process with `payload` on stdin; resolve once its main() has settled (the
  // barrier). stderr is captured for the turn so the no-private-diagnostics assertions still see it.
  async function runNativeBridge(script, args, { payload, env }) {
    let out = '';
    let err = '';
    const realErr = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => { err += chunk; const cb = rest.find((x) => typeof x === 'function'); if (cb) cb(); return true; };
    try {
      await BRIDGES[script](args, {
        stdin: Readable.from([Buffer.from(payload)]),
        env,
        write: (text) => { out += text; },
      });
    } finally {
      process.stderr.write = realErr;
    }
    // The CLI wrappers exit 0 on every path; an in-process throw would have rejected above.
    return { code: 0, out, err };
  }

  /** A CTM-shaped fixture: `/api/agent-memory/context` answers `memory`, everything else `{}`. */
  async function startFixture({ memory = null, answerMemory = true, answerStatus = true } = {}) {
    // Bind port 0 (never pick-then-bind: the number sat idle between the probe and this listen).
    let port = 0;
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        seen.push({ url: req.url, authorization: req.headers.authorization, body: body ? JSON.parse(body) : null });
        const isMemory = req.url === '/api/agent-memory/context';
        if (isMemory && !answerMemory) return; // hold the request open: the bridge must settle on its own budget
        if (!isMemory && !answerStatus) return;
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(isMemory ? JSON.stringify(memory) : '{}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    return { port, seen, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
  }

  test('codex agent-memory-hook prints the rendered notice as UserPromptSubmit additionalContext and sends the exact request', async () => {
    const context = 'remember the deploy freeze';
    const fx = await startFixture({ memory: { ok: true, status: 'ok', context, included_ids: ['m1'], receipt_id: 'r1' } });
    try {
      const prompt = `SECRET-PROMPT-${'P'.repeat(9000)}`;
      const res = await runNativeBridge('agent-memory-hook.js', [String(fx.port), 'UserPromptSubmit'], {
        payload: JSON.stringify({ session_id: 'prov-stale', hook_event_name: 'UserPromptSubmit', prompt }),
        env: { ...baseEnv(), CTM_TOKEN: 'tok-memory', CODEX_THREAD_ID: 'thread-live', CTM_MODEL_PROCESS_GENERATION: '7' },
      });
      assert.strictEqual(res.code, 0, res.err);
      assert.deepStrictEqual(JSON.parse(res.out), {
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: renderMemoryNotice(context) },
      });
      // The vendor contract carries an enrichment ONLY: no permission/continue field, and the prompt
      // the user typed is never rewritten or echoed into the hook's own output.
      assert.strictEqual(res.out.includes('SECRET-PROMPT'), false);
      assert.strictEqual(fx.seen.length, 1);
      const req = fx.seen[0];
      assert.strictEqual(req.url, '/api/agent-memory/context');
      assert.strictEqual(req.authorization, 'Bearer tok-memory');
      assert.deepStrictEqual(Object.keys(req.body).sort(), ['client', 'ctm_session_id', 'origin', 'process_generation', 'prompt', 'provider_session_id']);
      assert.strictEqual(req.body.origin, 'native-hook');
      assert.strictEqual(req.body.client, 'codex');
      assert.strictEqual(req.body.ctm_session_id, 'ctm-9');
      assert.strictEqual(req.body.provider_session_id, 'thread-live', 'CODEX_THREAD_ID wins over a stale payload session_id');
      assert.strictEqual(req.body.process_generation, 7);
      assert.strictEqual(req.body.prompt.length, 8000, 'the query is bounded at 8000 chars');
      assert.strictEqual(req.body.prompt, prompt.slice(0, 8000));
      // No private diagnostics: the prompt and the bearer never reach stderr.
      assert.strictEqual(res.err.includes('SECRET-PROMPT'), false);
      assert.strictEqual(res.err.includes('tok-memory'), false);
    } finally { await fx.close(); }
  });

  // The bridge enforces the budget the
  // BROKER used for the turn — carried on the response as `notice_budget` — instead of the code
  // budget for every turn. Before this, an owner-prose briefing the broker legitimately rendered up to
  // 4000 characters was dropped whole by the bridge's 1800-character cap, so Codex silently got no
  // memory while Claude (whose path renders the broker's own answer) got the full one.
  test('codex agent-memory-hook delivers an owner-prose notice over 1800 chars when the response says so', async () => {
    const budget = 4000;
    const wrapper = renderMemoryNotice('').length;
    const context = 'owner prose briefing '.repeat(150).slice(0, 3000 - wrapper); // rendered notice = 3000 chars
    const fx = await startFixture({ memory: { ok: true, status: 'ok', context, included_ids: ['m1'], receipt_id: 'r1', notice_budget: budget } });
    try {
      const res = await runNativeBridge('agent-memory-hook.js', [String(fx.port), 'UserPromptSubmit'], {
        payload: JSON.stringify({ session_id: 'p1', hook_event_name: 'UserPromptSubmit', prompt: 'draft the launch note' }),
        env: { ...baseEnv(), CTM_TOKEN: 'tok-memory', CODEX_THREAD_ID: 'thread-live' },
      });
      assert.strictEqual(res.code, 0, res.err);
      const rendered = renderMemoryNotice(context);
      assert.strictEqual(rendered.length, 3000, 'fixture sanity: the rendered notice is 3000 chars');
      assert.ok(rendered.length > 1800, 'fixture sanity: this notice is over the code budget');
      assert.deepStrictEqual(JSON.parse(res.out), {
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: rendered },
      });
    } finally { await fx.close(); }
  });

  test('codex agent-memory-hook still refuses a notice over the budget the response names', async () => {
    // The SAME 3000-char notice, answered under the code budget: the turn is not an owner-prose one, so
    // the broker's own budget is 1800 and the bridge must print nothing rather than the oversize text.
    const wrapper = renderMemoryNotice('').length;
    const context = 'code briefing '.repeat(300).slice(0, 3000 - wrapper);
    const fx = await startFixture({ memory: { ok: true, status: 'ok', context, included_ids: ['m1'], receipt_id: 'r1', notice_budget: 1800 } });
    try {
      const res = await runNativeBridge('agent-memory-hook.js', [String(fx.port), 'UserPromptSubmit'], {
        payload: JSON.stringify({ session_id: 'p1', hook_event_name: 'UserPromptSubmit', prompt: 'check the deploy' }),
        env: { ...baseEnv(), CTM_TOKEN: 'tok-memory', CODEX_THREAD_ID: 'thread-live' },
      });
      assert.strictEqual(res.code, 0, res.err);
      assert.strictEqual(res.out, '{}\n');
      assert.strictEqual(fx.seen.length, 1, 'the request really was made');
    } finally { await fx.close(); }

    // An absent budget is the conservative default (1800), never "unbounded": a response that names no
    // budget cannot talk the bridge into printing an oversize notice.
    const unbudgeted = await startFixture({ memory: { ok: true, status: 'ok', context, included_ids: ['m1'], receipt_id: 'r1' } });
    try {
      const res = await runNativeBridge('agent-memory-hook.js', [String(unbudgeted.port), 'UserPromptSubmit'], {
        payload: JSON.stringify({ session_id: 'p1', hook_event_name: 'UserPromptSubmit', prompt: 'check the deploy' }),
        env: { ...baseEnv(), CTM_TOKEN: 'tok-memory', CODEX_THREAD_ID: 'thread-live' },
      });
      assert.strictEqual(res.code, 0, res.err);
      assert.strictEqual(res.out, '{}\n');
    } finally { await unbudgeted.close(); }
  });

  test('codex agent-memory-hook prints {} and exits 0 for a refusal, a silent server and oversize stdin', async () => {
    // (a) A refusal is a missing briefing, not a failure.
    const refused = await startFixture({ memory: { ok: false, status: 'refused', reason: 'provider_unknown' } });
    try {
      const res = await runNativeBridge('agent-memory-hook.js', [String(refused.port), 'UserPromptSubmit'], {
        payload: JSON.stringify({ session_id: 'p1', hook_event_name: 'UserPromptSubmit', prompt: 'hi' }),
        env: { ...baseEnv(), CTM_TOKEN: 'tok-memory', CODEX_THREAD_ID: 'thread-live' },
      });
      assert.strictEqual(res.code, 0, res.err);
      assert.strictEqual(res.out, '{}\n');
    } finally { await refused.close(); }

    // (b) A server that never answers settles on the helper's own 7000 ms budget (the
    // agent-memory-hook-client DEFAULT_TIMEOUT_MS) (an unref'd timer, so
    // the process is held by the socket, not by a sleep) and still prints {} with exit 0. No wall-clock
    // assertion: the runner's hang guard, not this test, is what names a hang.
    const silent = await startFixture({ answerMemory: false });
    try {
      const res = await runNativeBridge('agent-memory-hook.js', [String(silent.port), 'UserPromptSubmit'], {
        payload: JSON.stringify({ session_id: 'p1', hook_event_name: 'UserPromptSubmit', prompt: 'hi' }),
        env: { ...baseEnv(), CTM_TOKEN: 'tok-memory', CODEX_THREAD_ID: 'thread-live' },
      });
      assert.strictEqual(res.code, 0, res.err);
      assert.strictEqual(res.out, '{}\n');
      assert.strictEqual(silent.seen.length, 1, 'the request really was made');
    } finally { await silent.close(); }

    // (c) Oversize stdin is dropped, not buffered: no request at all.
    const oversize = await startFixture({ memory: { ok: true, status: 'ok', context: 'x', included_ids: [], receipt_id: 'r' } });
    try {
      const res = await runNativeBridge('agent-memory-hook.js', [String(oversize.port), 'UserPromptSubmit'], {
        payload: JSON.stringify({ session_id: 'p1', hook_event_name: 'UserPromptSubmit', prompt: 'x'.repeat(70000) }),
        env: { ...baseEnv(), CTM_TOKEN: 'tok-memory', CODEX_THREAD_ID: 'thread-live' },
      });
      assert.strictEqual(res.code, 0, res.err);
      assert.strictEqual(res.out, '{}\n');
      assert.strictEqual(oversize.seen.length, 0, 'a runaway payload never becomes a request');
    } finally { await oversize.close(); }
  });

  test('a child/subagent turn never carries a request (agent_id / parent_session_id / child_session_id)', async () => {
    const fx = await startFixture({ memory: { ok: true, status: 'ok', context: 'leader context', included_ids: [], receipt_id: 'r' } });
    try {
      for (const childField of ['agent_id', 'parent_session_id', 'child_session_id']) {
        const res = await runNativeBridge('agent-memory-hook.js', [String(fx.port), 'UserPromptSubmit'], {
          payload: JSON.stringify({ session_id: 'p1', hook_event_name: 'UserPromptSubmit', prompt: 'hi', [childField]: 'parent-1' }),
          env: { ...baseEnv(), CTM_TOKEN: 'tok-memory', CODEX_THREAD_ID: 'thread-live' },
        });
        assert.strictEqual(res.code, 0, res.err);
        assert.strictEqual(res.out, '{}\n', childField);
      }
      assert.strictEqual(fx.seen.length, 0, 'a child turn is never promoted to its parent scope');
    } finally { await fx.close(); }
  });

  test('gemini BeforeAgent start adds the notice as hookSpecificOutput.additionalContext and leaves the status POST byte-identical', async () => {
    const context = 'gemini briefing';
    const fx = await startFixture({ memory: { ok: true, status: 'ok', context, included_ids: [], receipt_id: 'r2' } });
    // A real CTM parent DOES carry its own model process generation, so this case supplies one on
    // process.env before baseEnv() reads it: the four-key status body below is then proof that the
    // fixture cleared it, not that this host happened to have none. The caller's own value is
    // restored in `finally`, alongside the fixture.
    const parentGeneration = process.env.CTM_MODEL_PROCESS_GENERATION;
    process.env.CTM_MODEL_PROCESS_GENERATION = '11';
    try {
      const payload = { session_id: 'gem-prov', hook_event_name: 'BeforeAgent', transcript_path: '/tmp/t.jsonl', prompt: 'SECRET gemini prompt' };
      const res = await runNativeBridge('gemini-hook.js', [String(fx.port), 'start'], { payload: JSON.stringify(payload), env: { ...baseEnv(), CTM_TOKEN: 'tok-memory' } });
      assert.strictEqual(res.code, 0, res.err);
      assert.strictEqual(res.out, `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'BeforeAgent', additionalContext: renderMemoryNotice(context) } })}\n`);
      const status = fx.seen.find((s) => s.url === '/hook/gemini/start');
      const memory = fx.seen.find((s) => s.url === '/api/agent-memory/context');
      assert.ok(status, 'the status bridge still ran');
      assert.ok(memory, 'the memory bridge ran on the same turn');
      // The status body is EXACTLY what it always was — the recall query did not join it, and the raw
      // audit payload still holds the provider's own bytes verbatim.
      // `process_generation` is only present when the env carries one (it stringifies away otherwise);
      // baseEnv() cleared the parent's own `11`, so the body is exactly these four keys.
      assert.deepStrictEqual(Object.keys(status.body).sort(), ['ctm_id', 'payload', 'session_id', 'transcript_path']);
      assert.strictEqual(status.body.process_generation, undefined, "the parent's own generation is not a child generation");
      assert.strictEqual(status.body.payload, JSON.stringify(payload));
      assert.strictEqual(status.body.prompt, undefined, 'no new query field on the status payload');
      assert.strictEqual(memory.body.client, 'gemini');
      assert.strictEqual(memory.body.prompt, 'SECRET gemini prompt');
      assert.strictEqual(memory.authorization, 'Bearer tok-memory', 'the runtime bearer comes from MEMDA_CTM_TOKEN/CTM_TOKEN');

      // Every other hook keeps its previous (silent) output and makes no memory request.
      const before = fx.seen.length;
      const stop = await runNativeBridge('gemini-hook.js', [String(fx.port), 'stop'], { payload: JSON.stringify({ session_id: 'gem-prov', hook_event_name: 'AfterAgent' }), env: { ...baseEnv(), CTM_TOKEN: 'tok-memory' } });
      assert.strictEqual(stop.code, 0, stop.err);
      assert.strictEqual(stop.out, '', 'a non-memory hook prints nothing (unchanged semantics)');
      assert.deepStrictEqual(fx.seen.slice(before).map((s) => s.url), ['/hook/gemini/stop']);
    } finally {
      if (parentGeneration === undefined) delete process.env.CTM_MODEL_PROCESS_GENERATION;
      else process.env.CTM_MODEL_PROCESS_GENERATION = parentGeneration;
      await fx.close();
    }
  });

  test('cursor beforeSubmitPrompt start prints additional_context only; every other route prints {} and asks for nothing', async () => {
    const context = 'cursor briefing';
    const fx = await startFixture({ memory: { ok: true, status: 'ok', context, included_ids: [], receipt_id: 'r3' } });
    try {
      const payload = { conversation_id: 'conv-9', prompt: 'SECRET cursor prompt', workspace_roots: ['/repo'] };
      const res = await runNativeBridge('cursor-hook.js', [String(fx.port), 'start'], { payload: JSON.stringify(payload), env: { ...baseEnv(), CTM_TOKEN: 'tok-memory' } });
      assert.strictEqual(res.code, 0, res.err);
      assert.strictEqual(res.out, `${JSON.stringify({ additional_context: renderMemoryNotice(context) })}\n`);
      const status = fx.seen.find((s) => s.url === '/hook/cursor/start');
      assert.ok(status, 'the status POST still ran');
      assert.deepStrictEqual(status.body, { ctm_id: 'ctm-9', conversation_id: 'conv-9', workspace_roots: ['/repo'] });
      const memory = fx.seen.find((s) => s.url === '/api/agent-memory/context');
      assert.strictEqual(memory.body.client, 'cursor');
      assert.strictEqual(memory.body.provider_session_id, 'conv-9');
      assert.strictEqual(memory.body.prompt, 'SECRET cursor prompt');
      assert.strictEqual(memory.authorization, 'Bearer tok-memory', 'the runtime bearer comes from MEMDA_CTM_TOKEN/CTM_TOKEN');

      const before = fx.seen.length;
      const stop = await runNativeBridge('cursor-hook.js', [String(fx.port), 'stop'], { payload: JSON.stringify({ conversation_id: 'conv-9' }), env: baseEnv() });
      assert.strictEqual(stop.code, 0, stop.err);
      assert.strictEqual(stop.out, '{}\n');
      assert.deepStrictEqual(fx.seen.slice(before).map((s) => s.url), ['/hook/cursor/stop'], 'no memory request off the prompt route');
    } finally { await fx.close(); }
  });

  test('codex bridge sends a MULTILINE prompt verbatim as the query (tabs and Unicode intact)', async () => {
    const context = 'multiline briefing';
    const fx = await startFixture({ memory: { ok: true, status: 'ok', context, included_ids: [], receipt_id: 'r4' } });
    try {
      const prompt = 'line one\nline two\ttabbed ✓ unicode — em dash';
      const res = await runNativeBridge('agent-memory-hook.js', [String(fx.port), 'UserPromptSubmit'], {
        payload: JSON.stringify({ session_id: 'prov-1', hook_event_name: 'UserPromptSubmit', prompt }),
        env: { ...baseEnv(), CTM_TOKEN: 'tok-memory', CODEX_THREAD_ID: 'thread-multi' },
      });
      assert.strictEqual(res.code, 0, res.err);
      assert.deepStrictEqual(JSON.parse(res.out), {
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: renderMemoryNotice(context) },
      });
      assert.strictEqual(fx.seen.length, 1);
      assert.strictEqual(fx.seen[0].body.prompt, prompt, 'the user\'s own multiline bytes reach the server unchanged');
    } finally { await fx.close(); }
  });

  // ── the shared client's request lifecycle, driven by a fake transport ────────────────────────
  // Every race below is produced by the test (events, mock clock), never by a sleep: no real-time
  // threshold can make these flaky, and each one is a way a hook process could hang or crash.

  /** Drain the turn's microtasks/macrotask hops. `setImmediate` is NOT a mocked timer, so this is a
   *  scheduler flush, not a sleep — no assertion below depends on elapsed wall-clock time. */
  const flushTurns = async (hops = 4) => {
    for (let i = 0; i < hops; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  /** A minimal `http.request` stand-in; the response is emitted by the test. `endThrows` models a
   *  socket that is already closed when the body is handed to it, and `createThrows` a request object
   *  that cannot even be created — both are synchronous throws. */
  function fakeTransport({ endThrows = false, createThrows = false } = {}) {
    const calls = [];
    const impl = (options) => {
      // expected: the caller handles a request that could not be created
      if (createThrows) throw new Error('EBADF');
      const req = new EventEmitter();
      req.options = options;
      req.destroyed = false;
      req.destroy = () => { req.destroyed = true; };
      req.end = (payload) => {
        req.payload = payload;
        // expected: the caller must handle a synchronous end failure itself
        if (endThrows) throw new Error('EPIPE');
      };
      calls.push(req);
      return req;
    };
    const respond = (req, statusCode) => {
      const res = new EventEmitter();
      res.statusCode = statusCode;
      res.destroyed = false;
      res.destroy = () => { res.destroyed = true; };
      res.resume = () => { res.resumed = true; };
      req.emit('response', res);
      return res;
    };
    return { impl, calls, respond };
  }

  test('postContext: only HTTP 2xx, valid UTF-8 and a bounded body count as a briefing', async () => {
    const { postContext, MAX_RESPONSE_BYTES } = require('../lib/agent-memory-hook-client');
    const opts = (t) => ({ port: 4000, body: { a: 1 }, token: 'tok', request: t.impl });

    // (a) HTTP 403 whose body CLAIMS success: the status line decides, never the JSON inside it.
    let t = fakeTransport();
    let p = postContext(opts(t));
    let res = t.respond(t.calls[0], 403);
    res.emit('data', Buffer.from(JSON.stringify({ status: 'ok', context: 'leaked' })));
    res.emit('end');
    assert.strictEqual(await p, '');
    assert.strictEqual(t.calls[0].destroyed, true, 'a refused response is released');
    assert.strictEqual(JSON.parse(t.calls[0].payload).a, 1);

    // (b) A 2xx body is returned verbatim.
    t = fakeTransport();
    p = postContext(opts(t));
    res = t.respond(t.calls[0], 200);
    res.emit('data', Buffer.from('{"status":"ok"}'));
    res.emit('end');
    assert.strictEqual(await p, '{"status":"ok"}');

    // (c) Malformed UTF-8 is refused, never decoded into replacement characters.
    t = fakeTransport();
    p = postContext(opts(t));
    res = t.respond(t.calls[0], 200);
    res.emit('data', Buffer.from([0x7b, 0xff, 0xfe]));
    assert.strictEqual(await p, '');
    assert.strictEqual(res.destroyed, true);

    // (d) An over-cap body is dropped mid-flight and the socket released.
    t = fakeTransport();
    p = postContext(opts(t));
    res = t.respond(t.calls[0], 200);
    res.emit('data', Buffer.alloc(MAX_RESPONSE_BYTES + 1, 0x61));
    assert.strictEqual(await p, '');
    assert.strictEqual(t.calls[0].destroyed, true);

    // (e) A response that aborts, closes or errors before `end` is a truncated briefing.
    for (const evt of ['aborted', 'close', 'error']) {
      t = fakeTransport();
      p = postContext(opts(t));
      res = t.respond(t.calls[0], 200);
      res.emit('data', Buffer.from('{"st'));
      res.emit(evt, new Error('boom'));
      assert.strictEqual(await p, '', evt);
    }
  });

  test('postContext: the deadline settles once, and a late asynchronous reset cannot crash the process', async (t) => {
    // Fake clock: the timeout is exercised exactly, with no real-time threshold.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { postContext } = require('../lib/agent-memory-hook-client');
    const tr = fakeTransport();
    const p = postContext({ port: 4000, body: {}, token: 'tok', timeoutMs: 2000, request: tr.impl });
    const req = tr.calls[0];
    const res = tr.respond(req, 200);
    res.emit('data', Buffer.from('{"partial"'));
    t.mock.timers.tick(2000);
    assert.strictEqual(await p, '');
    assert.strictEqual(req.destroyed, true, 'the deadline releases the request');
    // `req.destroy()` reports ECONNRESET on a LATER tick. With every listener detached this emission
    // would be an unhandled 'error' and would take the hook process down.
    assert.doesNotThrow(() => req.emit('error', new Error('ECONNRESET')));
    // A response arriving after the deadline must not resurrect the call: it is dropped, and the
    // promise keeps its single (empty) settlement.
    const late = new EventEmitter();
    late.statusCode = 200;
    late.destroy = () => { late.destroyed = true; };
    assert.doesNotThrow(() => req.emit('response', late));
    assert.strictEqual(await p, '');
  });

  test('postContext: a request error and a synchronous end failure cancel the tracked call, and a LATE response is disposed, never collected', async () => {
    const { postContext } = require('../lib/agent-memory-hook-client');
    /** A response object that reports whether it was destroyed. */
    const lateResponse = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.destroyed = false;
      res.destroy = () => { res.destroyed = true; };
      return res;
    };

    // (a) The request reports an error before any response.
    let t = fakeTransport();
    let p = postContext({ port: 4000, body: {}, token: 'tok', request: t.impl });
    const req = t.calls[0];
    req.emit('error', new Error('ECONNREFUSED'));
    assert.strictEqual(await p, '', 'a failed request is a missing briefing');
    assert.strictEqual(req.destroyed, true, 'the tracked request is cancelled on the error path');
    // A response that still arrives after the cancellation is disposed — with its own error sink — and
    // its body is never read: the call has already settled with the empty string.
    const late = lateResponse();
    assert.doesNotThrow(() => req.emit('response', late));
    assert.strictEqual(late.destroyed, true, 'the late response is destroyed, not collected');
    assert.doesNotThrow(() => late.emit('error', new Error('ECONNRESET')), 'the disposal carries its own no-op error sink');
    assert.doesNotThrow(() => late.emit('data', Buffer.from('{"status":"ok"}')));
    assert.strictEqual(await p, '', 'a late body can never resurrect the settled call');
    // The no-op sink on the request outlives the call too: a late reset must not crash the hook process.
    assert.doesNotThrow(() => req.emit('error', new Error('ECONNRESET')));

    // (b) `req.end` throws synchronously (the socket is already gone).
    t = fakeTransport({ endThrows: true });
    p = postContext({ port: 4000, body: {}, token: 'tok', request: t.impl });
    assert.strictEqual(await p, '');
    assert.strictEqual(t.calls[0].destroyed, true, 'a synchronous end failure cancels the request as well');
    const lateEnd = lateResponse();
    assert.doesNotThrow(() => t.calls[0].emit('response', lateEnd));
    assert.strictEqual(lateEnd.destroyed, true);
    assert.doesNotThrow(() => lateEnd.emit('error', new Error('ECONNRESET')));
  });

  // ──
  // LOCAL carrier evidence: exactly one bounded `{ stage, outcome }` event per call, naming WHERE the
  // local transport stopped. Nothing private can ride it — and it is an observation, never a verdict.
  test('postContext: every local carrier failure reports exactly ONE bounded { stage, outcome } event', async (t) => {
    // Fake clock: the deadline is exercised exactly, with no real-time threshold.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { postContext, MAX_RESPONSE_BYTES } = require('../lib/agent-memory-hook-client');
    /** Run one scenario and assert its single carrier event is EXACTLY `{ stage, outcome }`. */
    const expectEvent = async (stage, outcome, drive, { transport = {}, post = {} } = {}) => {
      const events = [];
      const tr = fakeTransport(transport);
      const p = postContext({
        port: 4000, body: { a: 1 }, token: 'tok', timeoutMs: 2000, request: tr.impl,
        reportCarrier: (event) => events.push(event), ...post,
      });
      await drive(tr, p);
      assert.deepStrictEqual(events, [{ stage, outcome }], `${stage}: exactly one event, and nothing else on it`);
    };
    // (a) No request can even be created: invalid port, no bearer, an unserializable body, a throwing
    //     `http.request`. Never a default port, never a silent success.
    await expectEvent('request_unavailable', 'failed', async () => {}, { post: { port: '3456junk' } });
    await expectEvent('request_unavailable', 'failed', async () => {}, { post: { token: '' } });
    await expectEvent('request_unavailable', 'failed', async () => {}, { post: { body: { toJSON() { throw new Error('nope'); } } } });
    await expectEvent('request_unavailable', 'failed', async () => {}, { transport: { createThrows: true } });
    // (b) The request itself fails / times out / cannot be handed to its socket.
    await expectEvent('request_error', 'failed', async (tr, p) => { tr.calls[0].emit('error', new Error('ECONNREFUSED')); await p; });
    await expectEvent('request_timeout', 'failed', async (tr, p) => { tr.calls[0].emit('timeout'); await p; });
    await expectEvent('request_error', 'failed', async () => {}, { transport: { endThrows: true } });
    // (c) The deadline settles the call.
    await expectEvent('deadline', 'failed', async (tr, p) => { t.mock.timers.tick(2000); await p; });
    // (d) The status line, the byte cap, the decoder (mid-stream AND a truncated multibyte tail), an
    //     abort, a reset and a close — each is its own stage, and no status NUMBER is ever carried.
    await expectEvent('response_status', 'failed', async (tr, p) => { tr.respond(tr.calls[0], 503).emit('end'); await p; });
    await expectEvent('response_oversize', 'failed', async (tr, p) => { tr.respond(tr.calls[0], 200).emit('data', Buffer.alloc(MAX_RESPONSE_BYTES + 1, 0x61)); await p; });
    await expectEvent('response_encoding', 'failed', async (tr, p) => { tr.respond(tr.calls[0], 200).emit('data', Buffer.from([0x7b, 0xff, 0xfe])); await p; });
    await expectEvent('response_encoding', 'failed', async (tr, p) => { const res = tr.respond(tr.calls[0], 200); res.emit('data', Buffer.from([0x7b, 0xe2])); res.emit('end'); await p; });
    await expectEvent('response_aborted', 'failed', async (tr, p) => { tr.respond(tr.calls[0], 200).emit('aborted'); await p; });
    await expectEvent('response_error', 'failed', async (tr, p) => { tr.respond(tr.calls[0], 200).emit('error', new Error('ECONNRESET')); await p; });
    await expectEvent('response_closed', 'failed', async (tr, p) => { tr.respond(tr.calls[0], 200).emit('close'); await p; });
    // (e) The ONE success stage: the HTTP body was collected — a claim about the body, never about the
    //     notice having been rendered or consumed.
    await expectEvent('response_complete', 'delivered', async (tr, p) => {
      const res = tr.respond(tr.calls[0], 200);
      res.emit('data', Buffer.from('{"status":"ok"}'));
      res.emit('end');
      assert.strictEqual(await p, '{"status":"ok"}');
    });
  });

  test('postContext: a throwing carrier reporter cannot fail the prompt, and a late error adds no event', async () => {
    const { postContext } = require('../lib/agent-memory-hook-client');
    let reports = 0;
    const explode = () => { reports += 1; throw new Error('reporter down'); };
    // (a) A success path: the reporter throws, the collected body still resolves, and it is called ONCE.
    const ok = fakeTransport();
    const okPending = postContext({ port: 4000, body: {}, token: 'tok', request: ok.impl, reportCarrier: explode });
    const okRes = ok.respond(ok.calls[0], 200);
    okRes.emit('data', Buffer.from('{"status":"ok"}'));
    okRes.emit('end');
    assert.doesNotThrow(() => okRes.emit('error', new Error('late')));
    assert.strictEqual(await okPending, '{"status":"ok"}', 'a throwing reporter never changes the resolved string');
    assert.strictEqual(reports, 1, 'and it is still called exactly once');
    // (b) A failure path is just as safe, and a late error emits no second event.
    const bad = fakeTransport();
    const badPending = postContext({ port: 4000, body: {}, token: 'tok', request: bad.impl, reportCarrier: explode });
    bad.calls[0].emit('error', new Error('ECONNREFUSED'));
    assert.strictEqual(await badPending, '');
    assert.doesNotThrow(() => bad.calls[0].emit('error', new Error('ECONNRESET')));
    assert.strictEqual(reports, 2, 'the late error adds no second event');
  });

  test('collectMemoryNotice: response_parse / notice_render are reported ONLY when they really fail', async () => {
    const { collectMemoryNotice } = require('../lib/agent-memory-hook-client');
    const env = { ...baseEnv(), CTM_TOKEN: 'tok-memory', CTM_SESSION_ID: 'ctm-9' };
    const stdinText = JSON.stringify({ session_id: 'p1', prompt: 'hi' });
    /** One collectMemoryNotice turn whose response body is `body`; returns the stdout text. */
    const collect = async (body, expectedEvents) => {
      const events = [];
      const tr = fakeTransport();
      const pending = collectMemoryNotice({ port: 4000, client: 'codex', stdinText, env, request: tr.impl, reportCarrier: (e) => events.push(e) });
      const res = tr.respond(tr.calls[0], 200);
      res.emit('data', Buffer.from(body));
      res.emit('end');
      const notice = await pending;
      assert.deepStrictEqual(events, expectedEvents, JSON.stringify(body));
      return notice;
    };
    const collected = { stage: 'response_complete', outcome: 'delivered' };
    // A real briefing renders: the transport stage is the ONLY event — no parse/render failure is claimed.
    assert.strictEqual(await collect(JSON.stringify({ status: 'ok', context: 'remembered' }), [collected]), renderMemoryNotice('remembered'));
    // A valid EMPTY or REFUSED answer renders nothing BY DESIGN — nothing failed, so nothing is reported.
    assert.strictEqual(await collect('{"status":"empty"}', [collected]), '');
    assert.strictEqual(await collect('{"status":"refused","reason":"caller_unresolved"}', [collected]), '');
    // A collected 2xx body that is not a JSON object IS this layer's own parse failure.
    assert.strictEqual(await collect('<html>nope</html>', [collected, { stage: 'response_parse', outcome: 'failed' }]), '');
    // (corrections): an EMPTY collected 2xx body is that SAME failure — the transport
    // reported `response_complete`, so the result is no longer an indistinguishable twin of a failure.
    assert.strictEqual(await collect('', [collected, { stage: 'response_parse', outcome: 'failed' }]), '');
    // …and an `ok` result whose notice is over its own budget is a real render failure.
    assert.strictEqual(await collect(JSON.stringify({ status: 'ok', context: 'x'.repeat(2000) }), [collected, { stage: 'notice_render', outcome: 'failed' }]), '');
  });

  test('collectMemoryNotice: a transport failure keeps its own single stage and never a fake parse failure', async (t) => {
    // Fake clock: the deadline is exercised exactly, with no real-time threshold.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { collectMemoryNotice } = require('../lib/agent-memory-hook-client');
    const env = { ...baseEnv(), CTM_TOKEN: 'tok-memory', CTM_SESSION_ID: 'ctm-9' };
    const stdinText = JSON.stringify({ session_id: 'p1', prompt: 'hi' });
    /** One turn, driven to its terminal condition by `drive`; returns the text and the exact events. */
    const run = async (drive) => {
      const events = [];
      const tr = fakeTransport();
      const pending = collectMemoryNotice({
        port: 4000, client: 'codex', stdinText, env, timeoutMs: 2000, request: tr.impl,
        reportCarrier: (event) => events.push(event),
      });
      const text = await drive(tr, pending);
      return { text, events };
    };
    // The deadline, a request error and a non-2xx status each report ONE event — their own — and the
    // empty string they resolve is never reinterpreted as `response_parse`: nothing was collected.
    assert.deepStrictEqual(await run((tr, pending) => { t.mock.timers.tick(2000); return pending; }),
      { text: '', events: [{ stage: 'deadline', outcome: 'failed' }] });
    assert.deepStrictEqual(await run((tr, pending) => { tr.calls[0].emit('error', new Error('ECONNREFUSED')); return pending; }),
      { text: '', events: [{ stage: 'request_error', outcome: 'failed' }] });
    assert.deepStrictEqual(await run((tr, pending) => { tr.respond(tr.calls[0], 503).emit('end'); return pending; }),
      { text: '', events: [{ stage: 'response_status', outcome: 'failed' }] });
  });

  test('the helper makes NO request without a validated port or a runtime bearer, and honours an injected env', async () => {
    const {
      collectMemoryNotice, resolvePort, localIdentity, buildContextRequest, parseGeneration,
    } = require('../lib/agent-memory-hook-client');
    const tr = fakeTransport();
    const stdinText = JSON.stringify({ session_id: 'prov-1', prompt: 'hi' });
    // No bearer in the injected env…
    assert.strictEqual(await collectMemoryNotice({ port: 4000, client: 'codex', stdinText, env: { CTM_SESSION_ID: 'c' }, request: tr.impl }), '');
    // …and a port `parseInt` would have accepted: neither may become a request.
    assert.strictEqual(await collectMemoryNotice({ port: '3456junk', client: 'codex', stdinText, env: { CTM_SESSION_ID: 'c', MEMDA_CTM_TOKEN: 'tok' }, request: tr.impl }), '');
    assert.strictEqual(tr.calls.length, 0, 'no port/bearer means no request at all');

    for (const bad of ['3456junk', '1e0', '0', '65536', true, 4000.5]) assert.strictEqual(resolvePort(bad), null, String(bad));
    assert.strictEqual(resolvePort('4000'), 4000);
    assert.strictEqual(resolvePort(4000), 4000);

    // Identity comes from the INJECTED env, not the process global.
    assert.deepStrictEqual(localIdentity({ CTM_SESSION_ID: 'different-synthetic', CTM_MODEL_PROCESS_GENERATION: '2' }), {
      ctm_session_id: 'different-synthetic', process_generation: 2,
    });
    // A generation is a strict decimal safe integer: '1e0' is NOT generation 1, and the request carries
    // the explicit null the server refuses.
    const built = buildContextRequest({ hook: { session_id: 'p1', prompt: 'hi' }, client: 'codex', env: { CTM_SESSION_ID: 'c', CTM_MODEL_PROCESS_GENERATION: '1e0' } });
    assert.strictEqual(built.body.process_generation, null);
    // The bridge parser enforces the SAME contract the server does: a nonnegative safe integer NUMBER
    // or a strict decimal string — nothing else, and nothing coerced into a generation it is not.
    for (const bad of ['1e0', ' 7', '7 ', '+7', '0x7', '1.5', '-1', '', '9007199254740992', true, false, {}, [], null, undefined, NaN, 1.5, -1]) {
      assert.strictEqual(parseGeneration(bad), null, `parseGeneration(${JSON.stringify(bad)})`);
    }
    for (const [value, want] of [['0', 0], [0, 0], ['7', 7], [7, 7]]) {
      assert.strictEqual(parseGeneration(value), want, String(value));
    }
    // …and the shared contract reaches the request body: whitespace is not trimmed into a generation.
    assert.strictEqual(localIdentity({ CTM_SESSION_ID: 'c', CTM_MODEL_PROCESS_GENERATION: ' 7' }).process_generation, null);
    assert.strictEqual(localIdentity({ CTM_SESSION_ID: 'c', CTM_MODEL_PROCESS_GENERATION: '7' }).process_generation, 7);

    // A non-string prompt is refused, never stringified into words the user never typed.
    for (const prompt of [{ nested: true }, 42, null, ['a'], '   ']) {
      const r = buildContextRequest({ hook: { session_id: 'p1', prompt }, client: 'codex', env: { CTM_SESSION_ID: 'c' } });
      assert.strictEqual(r.ok, false, JSON.stringify(prompt));
    }

    // Multiline/tab/Unicode bytes survive; the query alone is truncated, and never mid-surrogate.
    const multi = buildContextRequest({ hook: { session_id: 'p1', prompt: 'one\ntwo\ttab ✓' }, client: 'gemini', env: { CTM_SESSION_ID: 'c' } });
    assert.strictEqual(multi.body.prompt, 'one\ntwo\ttab ✓');
    const long = buildContextRequest({ hook: { session_id: 'p1', prompt: 'x'.repeat(9000) }, client: 'cursor', env: { CTM_SESSION_ID: 'c' } });
    assert.strictEqual(long.body.prompt.length, 8000);
    const surrogate = buildContextRequest({ hook: { session_id: 'p1', prompt: `${'x'.repeat(7999)}😀` }, client: 'codex', env: { CTM_SESSION_ID: 'c' } });
    assert.strictEqual(surrogate.body.prompt, 'x'.repeat(7999), 'a surrogate pair is never split');
  });

  test('readBoundedStdin settles on EOF, a close without end, an error and the byte cap — it can never hang', async () => {
    const { readBoundedStdin } = require('../lib/agent-memory-hook-client');
    const { Readable } = require('node:stream');
    // (a) normal EOF
    const a = Readable.from(['{"a":1}']);
    assert.deepStrictEqual(await readBoundedStdin(a), { text: '{"a":1}', truncated: false });
    // (b) close without end is an EOF, not a hang
    const b = new Readable({ read() {} });
    const pb = readBoundedStdin(b);
    b.emit('close');
    assert.deepStrictEqual(await pb, { text: '', truncated: false });
    // (c) a stream error is a dropped payload
    const c = new Readable({ read() {} });
    const pc = readBoundedStdin(c);
    c.emit('error', new Error('EPIPE'));
    assert.deepStrictEqual(await pc, { text: '', truncated: true });
    // (d) the byte cap drops the payload and destroys the stream
    const d = new Readable({ read() {} });
    const pd = readBoundedStdin(d, { max: 4 });
    d.emit('data', 'way too long');
    assert.deepStrictEqual(await pd, { text: '', truncated: true });
  });

  test('cursor-hook finishes once: a repeated status callback cannot end the process before the memory response', async () => {
    const { main } = require('../bin/cursor-hook');
    const { Readable } = require('node:stream');
    const lines = [];
    const statusCalls = [];
    let resolveMemory = null;
    // Cursor's status POST can report the SAME completion twice (res.end AND res.error, or the timeout
    // AND a request error) — the classic double notification this accounting must collapse.
    const postStatus = (port, route, body, done) => { statusCalls.push(route); done(); done(); };
    const readMemory = () => new Promise((resolve) => { resolveMemory = resolve; });
    const p = main({
      argv: ['4000', 'start'],
      stdin: Readable.from([JSON.stringify({ conversation_id: 'c1', prompt: 'hi' })]),
      env: { CTM_SESSION_ID: 'ctm-1' },
      write: (text) => lines.push(text),
      postStatus,
      readMemory,
    });
    // waitFor's default deadline is this file's tier hang guard (tools/wait-for.js): a wait deadline is
    // a hang guard, never a shorter per-test verdict (AGENTS.md §Test hygiene).
    await waitFor(() => !!resolveMemory);
    assert.deepStrictEqual(lines, [], 'the process has NOT finished while the memory read is in flight');
    resolveMemory('NOTICE');
    await p;
    assert.deepStrictEqual(statusCalls, ['start']);
    assert.deepStrictEqual(lines, ['{"additional_context":"NOTICE"}\n'], 'exactly one stdout line');
  });
});

// both CLIs call `process.exit` immediately after `main` resolves, so a stdout write whose
// completion callback has not run yet would be cut off. The write completion is an EXPLICIT seam here
// (never inferred from a function's arity): `write` is the simple synchronous writer the tests used
// before, `writeCompletion` owns the flush and reports when the line has really left the process.
// Nothing below sleeps — the mock clock drives the guard and the injected callback drives completion.
describe('native bridge CLIs exit only after their line is flushed', () => {
  const { Readable } = require('node:stream');
  const flushTurns = async (hops = 4) => {
    for (let i = 0; i < hops; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const neverEndingStdin = () => new Readable({ read() {} });

  test('agent-memory-hook: main resolves only after the injected write completion, and a cleared guard cannot write a second line', async (t) => {
    const { main, HANG_STOP_MS } = require('../bin/agent-memory-hook');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const writes = [];
    let complete = null;
    let settlements = 0;
    // No runtime bearer in the env: `collect` settles as "no briefing" without any request, so the WORK
    // wins the race, clears the guard, and the tick below proves the cleared guard writes nothing.
    const p = main(['4000', 'UserPromptSubmit'], {
      stdin: Readable.from([JSON.stringify({ session_id: 'p1', prompt: 'hi' })]),
      env: {},
      writeCompletion: (text, done) => { writes.push(text); complete = done; },
      hangStopMs: HANG_STOP_MS,
    });
    p.then(() => { settlements += 1; });
    await flushTurns();
    assert.deepStrictEqual(writes, ['{}\n'], 'the ONE line was handed to the writer');
    assert.strictEqual(settlements, 0, 'main is NOT settled until the write completion runs');
    t.mock.timers.tick(HANG_STOP_MS);
    await flushTurns();
    assert.deepStrictEqual(writes, ['{}\n'], 'the cleared guard cannot produce a second line');
    assert.strictEqual(settlements, 0);
    complete();
    complete(); // a repeated completion must still settle the process exactly once
    await p;
    await flushTurns();
    assert.strictEqual(settlements, 1, 'one line, one settlement');
  });

  test('agent-memory-hook: a never-ending stdin is settled by the hang guard, and main still waits for the write completion', async (t) => {
    const { main, HANG_STOP_MS } = require('../bin/agent-memory-hook');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const writes = [];
    let complete = null;
    let settled = false;
    const p = main(['4000', 'UserPromptSubmit'], {
      stdin: neverEndingStdin(),
      env: {},
      writeCompletion: (text, done) => { writes.push(text); complete = done; },
      hangStopMs: HANG_STOP_MS,
    });
    p.then(() => { settled = true; });
    await flushTurns();
    assert.deepStrictEqual(writes, [], 'an unterminated stdin has produced no line yet');
    assert.strictEqual(settled, false);
    t.mock.timers.tick(HANG_STOP_MS);
    await flushTurns();
    assert.deepStrictEqual(writes, ['{}\n'], 'the hang guard produces the one line');
    assert.strictEqual(settled, false, 'the exit is still ordered behind the write completion');
    complete();
    await p;
    assert.strictEqual(settled, true);
  });

  test('cursor-hook: main resolves only after the injected write completion (the CLI cannot exit ahead of its line)', async (t) => {
    const { main } = require('../bin/cursor-hook');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const writes = [];
    const statusCalls = [];
    let complete = null;
    let settlements = 0;
    const p = main({
      argv: ['4000', 'start'],
      stdin: Readable.from([JSON.stringify({ conversation_id: 'c1', prompt: 'hi' })]),
      env: {},
      // The status POST reports the SAME outcome twice; the accounting must collapse it.
      postStatus: (port, route, body, done) => { statusCalls.push(route); done(); done(); },
      readMemory: () => Promise.resolve('NOTICE'),
      writeCompletion: (text, done) => { writes.push(text); complete = done; },
    });
    p.then(() => { settlements += 1; });
    await flushTurns();
    assert.deepStrictEqual(statusCalls, ['start']);
    assert.deepStrictEqual(writes, ['{"additional_context":"NOTICE"}\n'], 'exactly one stdout line');
    assert.strictEqual(settlements, 0, 'main is NOT settled until the write completion runs');
    complete();
    complete();
    await p;
    await flushTurns();
    assert.strictEqual(settlements, 1, 'one line, one settlement');
  });

  test('cursor-hook: the guard settles main for a never-ending stdin — nothing keeps awaiting the stdin read after the answer is out', async (t) => {
    const { main, HARDSTOP_MS } = require('../bin/cursor-hook');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const writes = [];
    const statusCalls = [];
    let complete = null;
    let settled = false;
    const p = main({
      argv: ['4000', 'start'],
      stdin: neverEndingStdin(),
      env: {},
      postStatus: (port, route, body, done) => { statusCalls.push(route); done(); },
      readMemory: () => new Promise(() => {}),
      writeCompletion: (text, done) => { writes.push(text); complete = done; },
      hangStopMs: HARDSTOP_MS,
    });
    p.then(() => { settled = true; });
    await flushTurns();
    assert.deepStrictEqual(writes, [], 'nothing is written while stdin has not ended');
    t.mock.timers.tick(HARDSTOP_MS);
    await flushTurns();
    assert.deepStrictEqual(writes, ['{}\n'], 'the guard produces the empty answer');
    assert.deepStrictEqual(statusCalls, [], 'main did not keep waiting on the stdin read before the resolved answer');
    assert.strictEqual(settled, false, 'the exit is still ordered behind the write completion');
    complete();
    await p;
    assert.strictEqual(settled, true);
  });
});

// ──
// The automatic-memory QUERY CONTEXT contracts, registered ONCE into this existing integration entry
// (no new `.test.js`, no size-ceiling change). The helper drives the REAL broker over a trusted
// resolver and a capturing recall seam, and reads the shared pure query policy; it owns no runner
// wiring of its own.
require('./helpers/agent-memory-query-contracts').registerAgentMemoryQueryContracts({ test, assert });
