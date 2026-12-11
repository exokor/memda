'use strict';

// The per-session MCP-profile
// lever. resolveMcpProfile()'s 'session-setting' branch shipped with the census fields,
// but review found the branch had NO PRODUCER — the WS create message never carried
// `mcp_profile`, and startup_tasks had no column to persist it, so the lever was dead in
// production even though its unit tests passed. The rule: a shipped lever must have a
// producer reachable from a real entry point, proven by a test that drives that entry point —
// never a unit test that constructs the launch-plan spec inline (that is exactly the shape of
// bug that survived once already: see lib/lifecycle-wake-experiment.js's CLAUDE_EMPTY_MCP_CONFIG
// history).
//
// This file drives the REAL entry points: the WS `create` message, and — after the
// server has exited — a direct read of the startup_tasks row it wrote, the same shape
// server.js's _taskForSession() SELECT * reads on a deferred restore.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { acquireDevInstanceLock } = require('../tests/dev-instance-lock');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor: sharedWaitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

const RUN_ID = crypto.randomUUID().slice(0, 8);
const TEST_ROOT = path.join(fs.realpathSync(os.tmpdir()), `ctm-mcp-profile-e2e-${RUN_ID}`);
const DATA_DIR = path.join(TEST_ROOT, 'data');
const BIN_DIR = path.join(TEST_ROOT, 'bin');
const CLAUDE_DIR = path.join(TEST_ROOT, 'claude');
const ARGV_LOG = path.join(TEST_ROOT, 'argv.log');

let server;
let releaseLock;
let BASE_URL;
let WS_URL;
// startServer() only surfaces the child's captured stdout/stderr on a readiness-timeout
// failure; once it resolves, tail the still-running proc's own streams ourselves so the
// poll()/waitMessage() error diagnostics below retain server-log visibility (boot-time
// output before this attaches is not captured -- accepted, minor loss, diagnostics only).
let serverLog = '';

// A wait's only deadline is this file's hang guard (tools/wait-for.js); the failure
// still carries the last probe value and the server's own tail, so a red run says whether
// the frame/value never arrived or the server died first.
function withServerLog(error, last) {
  error.message = `${error.message}; last=${JSON.stringify(last)}\nserver=${serverLog.slice(-3000)}`;
  return error;
}

// Poll a value-producing probe until its predicate holds, and resolve with that value.
async function poll(fn, predicate, label) {
  let last;
  try {
    return await sharedWaitFor(async () => {
      last = await fn();
      return predicate(last) ? last : false;
    }, { label });
  } catch (error) {
    throw withServerLog(error, last);
  }
}

async function fetchJson(pathname, options = {}) {
  const response = await testFetch(`${BASE_URL}${pathname}`, {
    method: options.method || 'GET',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

// Every frame the server has sent this run, in arrival order. waitMessage() polls this
// list rather than arming a per-call listener + timer, so a frame that lands between a
// send and the wait that wants it is not lost, and the only deadline is this file's hang
// guard (tools/wait-for.js) instead of a shortened literal passed off as a verdict.
const receivedMessages = [];

async function waitMessage(predicate, label) {
  try {
    return await sharedWaitFor(() => receivedMessages.find(predicate), { label });
  } catch (error) {
    throw withServerLog(error, receivedMessages.length);
  }
}

// Drives the SAME WS `create` message shape a real client sends — including
// the `mcp_profile` field a future client-side toggle would set. This is the real entry
// point: handleCreatePrepared -> _sessionMcpProfileSetting(preparedMsg) -> launch-plan
// resolution -> startup_tasks persistence.
async function createSession(ws, { label, cmd, args = [], id = crypto.randomUUID(), mcp_profile }) {
  const created = waitMessage(message => message.type === 'created' && message.id === id, `created:${label}`);
  const payload = { type: 'create', id, label, cmd, args, cwd: TEST_ROOT };
  if (mcp_profile !== undefined) payload.mcp_profile = mcp_profile;
  ws.send(JSON.stringify(payload));
  return created;
}

// A fake `claude` that dumps its FULL argv (not just the extracted --resume/--session-id
// target the other e2e harness cares about) into ARGV_LOG, one JSON line per invocation, so
// the assertion can run against the real prepared argv rather than trusting the census alone.
function installFakeClaude() {
  fs.mkdirSync(BIN_DIR, { recursive: true });
  fs.mkdirSync(CLAUDE_DIR, { recursive: true });
  const script = `#!/bin/sh
session_id=""
previous=""
for arg in "$@"; do
  if [ "$previous" = "--session-id" ] || [ "$previous" = "--resume" ] || [ "$previous" = "-r" ]; then session_id="$arg"; fi
  previous="$arg"
done
project_key=$(pwd | sed 's#/#-#g')
mkdir -p "$CLAUDE_CONFIG_DIR/projects/$project_key"
if [ -n "$session_id" ]; then : > "$CLAUDE_CONFIG_DIR/projects/$project_key/$session_id.jsonl"; fi
node -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@" >> "$CTM_ARGV_LOG"
printf 'FAKE_CLAUDE_READY:%s\\n' "$session_id"
printf '❯ \\n? for shortcuts\\n'
trap 'exit 0' TERM
while IFS= read -r line; do
  printf 'ECHO:%s\\n❯ \\n? for shortcuts\\n' "$line"
done
`;
  const fakeClaude = path.join(BIN_DIR, 'claude');
  fs.writeFileSync(fakeClaude, script);
  fs.chmodSync(fakeClaude, 0o755);
  return fakeClaude;
}

function argvLogEntries() {
  if (!fs.existsSync(ARGV_LOG)) return [];
  // The boot-time CTM plugin lane (ungated) also runs this fake `claude`
  // as `claude plugin ...`; those are CLI management calls, not session launches, so they are skipped.
  return fs.readFileSync(ARGV_LOG, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(argv => argv[0] !== 'plugin');
}

describe('MCP-profile session-setting is a real, persisted lever', () => {
  let fakeClaude;
  let ws;

  before(async () => {
    releaseLock = await acquireDevInstanceLock({ file: __filename });
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fakeClaude = installFakeClaude();
    server = await startServer({
      dataDir: DATA_DIR,
      env: {
        HOME: TEST_ROOT,
        PATH: `${BIN_DIR}:${process.env.PATH || ''}`,
        CLAUDE_CONFIG_DIR: CLAUDE_DIR,
        CTM_ARGV_LOG: ARGV_LOG,
        MEMDA_DATA_DIR: DATA_DIR,
        CTM_INSTANCE_TAG: `mcp-profile-e2e-${RUN_ID}`,
        CTM_DEV_INSTANCE: '1',
        CTM_EXIT_IF_ORPHANED: '1',
        CTM_APPROVAL_HOOK: '0',
        CTM_PREWARM: '0',
        CTM_AUTO_RESUME_DEFERRED: '0',
        MEMDA_DISABLED: '1',
        MEMDA_MCP_AUTO_CONFIG: '0',
        // NODE_OPTIONS rides tests/env-guard.js into this server AND, via PATH, into every
        // PTY child it spawns -- including the fake `claude` binary below, whose `node -e ...`
        // invocation would otherwise have env-guard's "[test-env-guard] cleared ..." stdout
        // line interleaved into argv.log, corrupting the one-JSON-line-per-invocation format
        // argvLogEntries() parses. Overriding it here (rather than destructuring it out of
        // process.env before spawning) still wins: the fixture applies caller env before its
        // own fixed keys, but NODE_OPTIONS isn't one of those, so this value survives verbatim.
        NODE_OPTIONS: '',
      },
    });
    BASE_URL = server.url;
    WS_URL = server.url.replace(/^http/, 'ws');
    server.proc.stdout.on('data', chunk => { serverLog += chunk.toString(); });
    server.proc.stderr.on('data', chunk => { serverLog += chunk.toString(); });
    ws = await connectTerminalWebSocket(WS_URL, 10_000);
    ws.on('message', raw => {
      try {
        receivedMessages.push(JSON.parse(raw.toString()));
      } catch {
        // expected: a frame that is not JSON is not one of the messages under test
      }
    });
  });

  after(async () => {
    try { ws?.close(); } catch {}
    await server?.stop();
    // server.stop() already waits for the process's own 'exit'; a detached
    // session-host child (or a lingering fd from it) can still be flushing to
    // TEST_ROOT for a moment after that, so retry the removal itself as the
    // condition instead of a blind settle sleep before a single attempt.
    await sharedWaitFor(() => {
      try { fs.rmSync(TEST_ROOT, { recursive: true, force: true }); return true; } catch { return false; }
    }, { intervalMs: 50, label: 'TEST_ROOT removable' }).catch(() => {});
    releaseLock?.();
  });

  it('an explicit mcp_profile on the real create message rewrites argv and the census reports session-setting', async () => {
    const id = crypto.randomUUID();
    const created = await createSession(ws, { id, label: 'mcp-none', cmd: fakeClaude, mcp_profile: 'none' });
    assert.equal(created.id, id);

    // (a) the prepared launch argv for this claude agent carries the MCP-free rewrite.
    const entries = await poll(argvLogEntries, list => list.length >= 1, 'the launch argv was logged');
    const lastArgv = entries[entries.length - 1];
    assert.ok(lastArgv.includes('--strict-mcp-config'), `argv must carry --strict-mcp-config: ${JSON.stringify(lastArgv)}`);
    // ONE `--mcp-config=<json>` token: the bare flag is variadic and swallows a following positional
    // prompt (lib/lifecycle-wake-experiment.js#claudeMcpConfigArgs).
    assert.equal(lastArgv.includes('--mcp-config'), false, `argv must not carry the bare --mcp-config token: ${JSON.stringify(lastArgv)}`);
    const cfgToken = lastArgv.find((a) => String(a).startsWith('--mcp-config='));
    assert.ok(cfgToken, `argv must carry --mcp-config=<json>: ${JSON.stringify(lastArgv)}`);
    assert.equal(cfgToken, '--mcp-config={"mcpServers":{}}');

    // (b) session-resources/census reports the resolved profile, its source, and that it applied.
    const resources = (await fetchJson('/api/diagnostics/session-resources')).body;
    const row = resources.sessions.find(item => item.id === id);
    assert.ok(row, 'created session must appear in session-resources');
    assert.equal(row.mcpProfile, 'none');
    assert.equal(row.mcpProfileSource, 'session-setting');
    assert.equal(row.mcpProfileApplied, true);

    ws.send(JSON.stringify({ type: 'kill', id }));
    await waitMessage(message => message.type === 'exit' && message.id === id, `exit:${id}`);
  });

  it('a garbage mcp_profile is rejected outright, not silently normalized to the default', async () => {
    // Changed from the original
    // behaviour, where normalizeMcpProfile() collapsed an unrecognized value to '' ("no
    // opinion") BEFORE it ever reached persistence or resolveMcpProfile, so a typo silently
    // resolved as if the field had never been set at all. This makes that loud instead: a
    // present-but-unrecognized mcp_profile now rejects the create with `mcp_profile_invalid`
    // (server.js handleCreatePrepared) before any launch planning work runs, and no session is
    // created for this id.
    fs.rmSync(ARGV_LOG, { force: true });
    const id = crypto.randomUUID();
    const errored = waitMessage(message => message.type === 'error' && message.code === 'mcp_profile_invalid', 'mcp_profile_invalid');
    ws.send(JSON.stringify({ type: 'create', id, label: 'mcp-garbage', cmd: fakeClaude, args: [], cwd: TEST_ROOT, mcp_profile: 'garbage' }));
    await errored;

    // No argv was ever logged for this id (no launch happened at all) and the session never
    // shows up in the census -- the create was rejected, not merely reconfigured.
    assert.equal(argvLogEntries().length, 0, 'a rejected create must never reach the launch planner');
    const resources = (await fetchJson('/api/diagnostics/session-resources')).body;
    assert.equal(resources.sessions.find(item => item.id === id), undefined, 'a rejected create must never appear in the census');
  });

  it('the setting survives — startup_tasks persists it exactly as the deferred-restore read sees it', async () => {
    const id = crypto.randomUUID();
    await createSession(ws, { id, label: 'mcp-persist', cmd: fakeClaude, mcp_profile: 'none' });

    // Census confirms the live in-memory resolution; the DB write (persistPostCreateMetadata,
    // server.js) is fire-and-forget through the db-owner worker queue, so poll the actual row
    // — with the server still up, readonly, alongside it — until it lands, rather than
    // guessing at a fixed delay.
    await poll(async () => {
      const resources = (await fetchJson('/api/diagnostics/session-resources')).body;
      return resources.sessions.find(item => item.id === id)?.mcpProfileSource === 'session-setting';
    }, ok => ok === true, 'the census reports mcpProfileSource session-setting');
    // startup_tasks is a CORE-domain table (db.js getDomainDb('core')): once the domain-split
    // migration flips core to its own sibling file, this row lives in core.db, not
    // task-manager.db (lib/domain-db-paths.js). The test server can flip mid-run, so check
    // both candidate files rather than assuming the pre-flip layout.
    const BetterSqlite3 = require('better-sqlite3');
    const candidateDbPaths = [
      path.join(DATA_DIR, 'task-manager.db'),
      path.join(DATA_DIR, 'core.db'),
    ];
    await poll(() => {
      for (const dbPath of candidateDbPaths) {
        let ro;
        try {
          ro = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
          const value = ro.prepare('SELECT mcp_profile FROM startup_tasks WHERE ctm_session_id = ?').get(id)?.mcp_profile;
          if (value) return value;
        } catch {
          // file doesn't exist yet (pre-flip) or table not present in this sibling — try the next
        } finally {
          try { ro?.close(); } catch {}
        }
      }
      return '';
    }, value => value === 'none', 'the startup_tasks row carries mcp_profile none');

    // Deliberately do NOT send `kill` for this session — a user-initiated close retires
    // (deletes) its startup_tasks row (server.js _retireStartupTaskForUserClose), which is
    // the wrong scenario here: this is testing what SURVIVES an unclean CTM
    // restart/crash, where the row is exactly what a deferred restore reads. Kill the whole
    // server process instead, the same way a crash or `restart-ctm.sh` would -- a hard SIGKILL
    // of the process group, not server.stop()'s graceful SIGTERM-then-wait shutdown (that
    // path would run the server's normal close handlers, not simulate a crash). after()'s
    // eventual server.stop() sees proc.signalCode === 'SIGKILL' and is a no-op.
    try { process.kill(-server.proc.pid, 'SIGKILL'); } catch { try { server.proc.kill('SIGKILL'); } catch { /* already gone */ } }
    // Wait for the actual condition (the process is gone) instead of a blind
    // settle window before the first db read attempt.
    await sharedWaitFor(
      () => server.proc.exitCode !== null || server.proc.signalCode !== null,
      { intervalMs: 25, label: 'server proc exit after SIGKILL' },
    ).catch(() => {});

    // Read the row the EXACT way server.js's _taskForSession() does on a deferred restore:
    // `SELECT * FROM startup_tasks WHERE ctm_session_id = ?` against the core domain db.
    const dbModule = require('../db');
    const dbPath = path.join(DATA_DIR, 'task-manager.db');
    assert.ok(dbPath.startsWith(TEST_ROOT), `db path must be isolated under the test root, got ${dbPath}`);
    dbModule.initDb(dbPath);
    let task;
    try {
      task = dbModule.getDomainDb('core').prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').get(id);
      assert.ok(task, 'startup_tasks row must exist for the created session');
      assert.equal(task.mcp_profile, 'none', 'the mcp_profile column must carry the session-setting across a restart');

      // The same one-line normalization server.js's _sessionMcpProfileSetting(source) applies
      // (`normalizeMcpProfile(source?.mcp_profile ?? source?.mcpProfile)`) — reused here via the
      // exported normalizeMcpProfile rather than re-implemented, so this test fails if that
      // function's contract ever changes.
      const { normalizeMcpProfile, resolveMcpProfile } = require('../lib/lifecycle-wake-experiment');
      const restoreMcpProfileSetting = normalizeMcpProfile(task.mcp_profile ?? task.mcpProfile);
      assert.equal(restoreMcpProfileSetting, 'none');

      // Feeding that setting through the same resolveMcpProfile the restore-side
      // _launchPlanWarmInputs/prepare() call uses carries mcpProfile: 'none' onward — not a
      // freshly constructed spec, but the resolver fed the REAL persisted setting.
      const resolved = resolveMcpProfile({ mcpProfile: restoreMcpProfileSetting });
      assert.deepEqual(resolved, { profile: 'none', source: 'session-setting' });
    } finally {
      dbModule.closeDb({ checkpointMode: 'NONE' });
    }
  });
});
