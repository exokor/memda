'use strict';

// Bundle drift:
// BUNDLE DRIFT against a REAL booted CTM (tests/helpers/server-fixture.js, leased port, mkdtemp'd data
// dir) with a REAL `claude`/`codex` stub on the box's PATH. Nothing about the reconciler is mocked:
// the triggers are the production ones (the manifest PUT through lib/agent-bundle/push.js → lib/api/
// agent-bundles.js → T1), the gate is the production gate, and the relaunch is the production
// manual-park → deferred-restore pair.
//
//   A live Claude session spawned with NO bundle (the box had no hub pointer yet) is parked and
//          restored by one manifest PUT, and the RESPAWNED process's argv carries
//          `--add-dir <tree>/claude` — the proof that the relaunch re-resolved the tree.
//   A codex session is skipped (`agent-bundle-drift-skipped`).
//   20 concurrent triggers do not double-relaunch the session.
//   `_sessionPayload.agentBundle` carries the truth for Claude and is null for codex.
//
// The stub writes ONE LINE PER SESSION SPAWN (pid + argv + the session's bundle env) to a log, so "how
// many times was THIS session launched" is countable rather than inferred from a mutable receipt file.
// That log is GLOBAL to the box: another case's spawns share it, and the old stub also recorded
// CTM's own version probes (`<cli> --version`), so every read is scoped by session id
// (`readSpawns(sessionId)`), and a `--version` probe is answered and exited WITHOUT logging — a probe is
// not a launch. (`readSpawns()` unscoped is exactly how this fixture once counted the session's FIRST
// spawn as a relaunch: CTM's `codex --version` probe was record 1.)
//
// The session is created WITHOUT `--resume` on purpose. A `--resume` session drives CTM's resume
// readiness/attempt machinery, and an attempt that is still active (or has failed) turns OFF the
// pre-park scrollback snapshot (`_snapshotSessionScrollbackToFile`, server.js:8738) — park then
// refuses `snapshot_unavailable` before it ever reaches the kill ladder. A stub agent can never make a
// resume attempt "succeed" (that needs a rendered Claude frame), so the fixture uses the same plain
// `claude` session shape tests-integration/agent-bundle-push-forward.test.js uses for a spawn receipt.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WebSocket = require('ws');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { computeTreeHash } = require('../lib/agent-bundle/build');
const { deriveClaudeTranscriptPath } = require('../lib/resume-cwd');
const push = require('../lib/agent-bundle/push');
const store = require('../lib/agent-bundle/store');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

// Two bounds sit UNDER the file's hang guard, because the guard is the file's CEILING and not a
// per-request one: a wait that reaches it has already spent everything the file had left, and the
// file is then killed where it stands -- mid-test, before any teardown runs.
//   * ONE WS round trip (`openBoxSocket`'s handshake, `sendFrame`'s reply) carries its own bound, so
//     an answer the box never sends costs one bound instead of the file's whole ceiling.
//   * EVERY polling wait is bounded in WALL CLOCK as well as in attempts (`waitForWithin`), because
//     tools/wait-for.js counts ATTEMPTS: its `timeoutMs` is only a FLOOR on the wall clock once the
//     predicate awaits, and every probe here awaits a starved box.
// Both are written as fractions of the guard (an expression, never a literal) so neither can drift
// above the guard, and neither reads as a shrunk production deadline to the timing lint.
const WS_ROUND_TRIP_BOUND_MS = Math.floor(HANG_GUARD_MS / 10); // ~40 s at this file's 405 s guard
const WAIT_WALL_CLOCK_BOUND_MS = Math.floor(HANG_GUARD_MS / 2); // ~200 s at this file's 405 s guard

/**
 * `waitFor` with a WALL-CLOCK bound on top of the shared helper's attempt budget.
 *
 * The shared helper bounds ATTEMPTS (`floor(timeoutMs / intervalMs) + 1` polls), so an unsatisfied
 * wait whose predicate awaits runs for `timeoutMs` PLUS the sum of its probes -- every probe in this
 * file is a WS `list` round trip or an HTTP read against a box whose event loop shares the gate host.
 * Measured in a loaded mixed lane, the two WS-probing waits outlived the file's 450 s
 * silent-stall grace that way and the file was killed mid-test with the box
 * child, its stdio pipes and the socket still open (a quarantine entry). Here the CLOCK is
 * the verdict and the attempt budget stays the backstop; the deadline can be overrun by at most one
 * probe's own bound (`WS_ROUND_TRIP_BOUND_MS`), never by the file's budget.
 */
function waitForWithin(predicate, { label = 'condition', intervalMs = 25, boundMs = WAIT_WALL_CLOCK_BOUND_MS } = {}) {
  const startedAt = Date.now();
  return waitFor(() => {
    const waited = Date.now() - startedAt;
    if (waited >= boundMs) throw new Error(`waitForWithin: ${label} exceeded its ${boundMs}ms wall-clock bound`);
    return predicate();
  }, { label, intervalMs, timeoutMs: boundMs });
}

const HUB_ID = 'hub-drift';
const PEER_TOKEN = 'drift-peer-token';
const PEER_HEADERS = Object.freeze({ Authorization: `Bearer ${PEER_TOKEN}`, 'X-CTM-Sync-Peer': HUB_ID });

let tmpRoot = '';
let boxDir = '';
let boxHome = '';
let blobDir = '';
let binDir = '';
let spawnLog = '';
let box = null;
let fakeClaude = '';
let fakeCodex = '';

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** A real, on-disk bundle: one blob file per entry plus the canonical manifest `computeTreeHash` speaks. */
function makeBundle(files, dir, tag) {
  const entries = [];
  const blobsByHash = new Map();
  for (const file of files) {
    const buffer = Buffer.from(file.content, 'utf8');
    const digest = sha256(buffer);
    entries.push({ path: file.path, mode: 0o444, sha256: digest, size: buffer.length });
    if (!blobsByHash.has(digest)) {
      const target = path.join(dir, `${tag}-${digest}`);
      fs.writeFileSync(target, buffer);
      blobsByHash.set(digest, target);
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    treeHash: computeTreeHash(entries),
    entries,
    blobsByHash,
    heldBack: [],
    bytes: entries.reduce((total, entry) => total + entry.size, 0),
  };
}

/** Drive the real hub-side push (lib/agent-bundle/push.js) at the live box. */
function pushBundle(bundle) {
  return push.pushBundleToBox(
    { instanceId: box.machineInstanceId, url: box.url, displayName: 'drift box' },
    {
      peerHeaders: PEER_HEADERS,
      targetPlatform: 'linux',
      excludePlugins: [],
      env: { HOME: boxHome },
      homeDir: boxHome,
      build: async () => bundle,
    },
  );
}

/**
 * Hand the box one bundle's blobs over its own batch route
 * (`POST /api/agent-bundles/blobs`, { blobs: [{hash, data(base64)}] } — the wire lib/agent-bundle/push.js
 * itself uses, lib/api/agent-bundles.js handleBlobBatch). A manifest PUT names entries whose bytes the
 * box must already hold, and the box answers 409 `agent_bundle_blobs_missing` otherwise — so this case
 * uploads its OWN blobs instead of borrowing a tree another case happened to push.
 */
async function uploadBlobs(bundle) {
  const blobs = Array.from(bundle.blobsByHash, ([hash, file]) => ({
    hash,
    data: fs.readFileSync(file).toString('base64'),
  }));
  assert.ok(blobs.length > 0, 'the bundle has blobs to upload');
  const response = await fetch(`${box.url}/api/agent-bundles/blobs`, {
    method: 'POST',
    headers: { ...PEER_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ blobs }),
  });
  const body = await response.json().catch(() => null);
  assert.ok(response.ok, `the blob batch is a 2xx (${response.status}) ${JSON.stringify(body)}`);
  assert.equal(Number(body && body.stored) + Number(body && body.present), blobs.length,
    `the box accounted for every blob: ${JSON.stringify(body)}`);
  return body;
}

/** What the stubs answer to `--version`: the SHAPE CTM's own probe parses (`parseVersionText`,
 *  lib/agent-version-service.js:47). Fixture values in the real CLIs' output style — not a claim about
 *  any real release. */
const FAKE_AGENT_VERSIONS = Object.freeze({ claude: '2.1.16 (Claude Code)', codex: 'codex-cli 0.100.0' });

/** A `claude`/`codex` the box can really spawn: it appends its pid, its argv, the session CTM injected
 *  and the bundle plugin dirs its env carries to the spawn log, then holds the PTY open. Placed under
 *  os.tmpdir() — the trusted fixture root of lib/hermetic-agent-launch-guard.js — so NO real agent CLI
 *  is ever launched (repo hard rule). */
function writeFakeAgent(name) {
  fs.mkdirSync(binDir, { recursive: true });
  const target = path.join(binDir, name);
  fs.writeFileSync(target, [
    '#!/bin/sh',
    // A version probe is NOT a launch: CTM's version service runs `<cli> --version` through execFile on
    // whatever PATH resolves this stub to (lib/agent-definitions.js versionArgs), so answer it and exit
    // BEFORE the launch ledger — otherwise the probe is logged as a spawn, and `exec cat` at the end
    // would hold the probe's pipe open until CTM's own 2.5 s probe timeout.
    'if [ "$1" = "--version" ]; then',
    `  echo ${JSON.stringify(FAKE_AGENT_VERSIONS[name] || '0.0.0 (ctm-fixture-agent)')}`,
    '  exit 0',
    'fi',
    // The launch ledger, one line per spawn. SESSION is the id CTM injects into every session it spawns
    // (lib/agent-presets.js buildTelemetryEnv, reached from lib/create/resolve-launch-params.js — the
    // create leg AND the restore leg), which is what makes a line attributable on a box-global log.
    // PLUGIN_DIRS is the bundle's plugin dir in the spawn ENV (`CLAUDE_CODE_PLUGIN_DIRS`, set by
    // lib/agent-bundle/spawn.js:157) — the env half of the bundle, alongside the argv half
    // (`--add-dir <bundle tree>/claude`, insertAddDirs). CTM's OWN `--plugin-dir <ctm tree>` is a
    // different, independent tree (insertPluginDir); record both bundle channels for exact assertions.
    // ARGV stays LAST: `$*` is a space-joined argv, so any field written after it would be unreachable.
    `{ printf 'PID=%s NAME=%s SESSION=%s PLUGIN_DIRS=%s ARGV=%s\\n' "$$" ${JSON.stringify(name)} "\${CTM_SESSION_ID:-}" "\${CLAUDE_CODE_PLUGIN_DIRS:-}" "$*"; } >> ${JSON.stringify(spawnLog)}`,
    `printf 'ctm-fixture-agent ready pid=%s\\n' "$$"`,
    // An EMPTY composer row (lib/terminal-composer.js PROMPT_GLYPH_RE) over Claude's idle footer: the
    // drift gate reads the composer before relaunching (no composer row = 'unknown' = protected,
    // as a real Claude mid-dialog is), and CTM's resume-readiness detector keys on the footer
    // (workers/state-detectors/claude-code.js CLAUDE_V2_IDLE_FOOTER_RE) — without it a RESUMED stub
    // never leaves `_resumeLoading`, the pre-park snapshot stays off, and a second park refuses
    // `snapshot_unavailable` (the stale case could never relaunch).
    "printf '\\342\\235\\257 \\r\\n? for shortcuts\\r\\n'",
    'exec cat',
    '',
  ].join('\n'));
  fs.chmodSync(target, 0o755);
  return target;
}

/**
 * The spawns of EXACTLY ONE session, in log order. `sessionId` is required because the log is the
 * box's, not the case's: it also holds CTM's version probes and every other case's spawns, so an
 * unscoped count measures the box, not this session. The first entry is this session's initial launch
 * and any later entry is a relaunch of it.
 */
function readSpawns(sessionId) {
  if (!sessionId) throw new Error('readSpawns(sessionId): the spawn log is box-global, so the session id is required');
  try {
    return fs.readFileSync(spawnLog, 'utf8').split('\n').filter(Boolean)
      .map((line) => ({
        pid: Number((line.match(/^PID=(\d+)/) || [])[1] || 0),
        name: (line.match(/ NAME=(\S+) /) || [])[1] || '',
        sessionId: (line.match(/ SESSION=(.*?) PLUGIN_DIRS=/) || [])[1] || '',
        pluginDirs: (line.match(/ PLUGIN_DIRS=(.*?) ARGV=/) || [])[1] || '',
        argv: (line.match(/ARGV=(.*)$/) || [])[1] || '',
      }))
      // Version probes are not session launches; keep every spawn assertion scoped to its session.
      .filter((entry) => entry.sessionId === sessionId && entry.argv.trim() !== '--version');
  } catch {
    return []; // expected: the first spawn has not landed yet
  }
}

function treeDirFor(treeHash) {
  return path.join(store.storeRoot(boxDir), 'trees', String(treeHash).replace(/^sha256:/, ''));
}

/** The real Claude transcript for (cwd, id) — the same file Claude Code itself writes, so the box's
 *  resume preflight has something to resume and the restore leg is not blocked as
 *  `missing_claude_transcript`. */
function seedClaudeTranscript(cwd, uuid) {
  const file = deriveClaudeTranscriptPath({ cwd, agentSessionId: uuid, homeDir: boxHome });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: `hello ${uuid}` }, timestamp: '2026-06-06T10:00:00Z', uuid: `u-${uuid}` }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'drift fixture reply' }] }, timestamp: '2026-06-06T10:00:01Z', parentUuid: `u-${uuid}`, uuid: `a-${uuid}` }),
  ].join('\n') + '\n');
  return file;
}

/** A live Claude tab must be linked to its transcript, or `parkSession` refuses
 *  `session_not_resumable` (lib/session-park.js:420,427) and the relaunch leg could never run in a
 *  fixture.
 *
 *  The tab id is a UUID on purpose, and that is what makes the link DETERMINISTIC: for a claude launch
 *  whose tab id is a valid UUID, CTM appends `--session-id <tabId>` to the argv
 *  (lib/create/resolve-launch-params.js:331-355 — "This eliminates the filesystem-detection race
 *  entirely — no watcher window, no retry timers, no guessing which of N new JSONLs belongs to this
 *  tab"), and the spawn then sets `session._claudeSessionId`/`session._claudeProjectDir` and persists
 *  `claude_session_id` eagerly (lib/session-create/provider-process/parts/02-create-provider.js:588,
 *  631, 828-830, 877-881). The row therefore reports the link from T+0.
 *
 *  A NON-UUID tab id (what this fixture used to use) disables that injection and leaves the whole link
 *  to the JSONL watcher's discovery of a brand-new file, which is load-sensitive on both ends:
 *  lib/fs-watcher/init/01.js:929-938 emits `file-new` only while `_knownFiles` has no entry for the
 *  path (and records the entry at :930 before the handler runs), so a single dropped observation
 *  (lib/main-transcript-reads.js:68-91 → null, server/parts/16-recent-session.js:222) is terminal for
 *  that tab — every later pass is a `file-change`, which server/parts/16-recent-session.js:317 only
 *  repairs when an `agent_sessions` row already exists — and a project dir created after boot is only
 *  attached at the next 60 s scan tick (lib/fs-watcher/init/01.js:292). CTM's own deterministic path
 *  above is the production answer to exactly this race, so the fixture uses it.
 *
 *  The CLI's own first-turn JSONL is still written for real at the derived path: the resume preflight
 *  requires the file on disk, and nothing here is mocked. */
async function waitForTranscriptLink(sessionId, agentSessionId) {
  let seen = null;
  await waitForWithin(async () => {
    const row = await sampleRow(sessionId, hubWs);
    seen = row?.agentSessionId || null;
    return seen === agentSessionId;
  }, { label: 'the transcript watcher links the agent session' }).catch(() => { /* the assertion below owns the message */ });
  assert.equal(seen, agentSessionId, `the transcript watcher linked the agent session (saw ${JSON.stringify(seen)})`);
}

/** Every socket this file dials, so teardown can terminate them all however a case ended. */
const openSockets = new Set();

/** The hub's WS dial, replicated: hello -> client-info, with the peer credential. */
function openBoxSocket(headers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${box.port}`, headers ? { headers } : undefined);
    openSockets.add(ws);
    ws.on('close', () => openSockets.delete(ws));
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch { /* expected: best-effort teardown */ }
      reject(new Error(`box websocket handshake timeout (${WS_ROUND_TRIP_BOUND_MS}ms)`));
    }, WS_ROUND_TRIP_BOUND_MS);
    const onMessage = (raw) => {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { return; } // expected: only JSON frames matter
      if (msg.type !== 'hello') return;
      ws.send(JSON.stringify({ type: 'client-info', terminalProtocol: Number(msg.terminalProtocol || 0), assetEpoch: String(msg.appVersion?.assetEpoch || ''), surface: 'test' }));
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(ws);
    };
    ws.on('message', onMessage);
    ws.on('error', (error) => { clearTimeout(timer); ws.off('message', onMessage); reject(error); });
  });
}

/** One request/reply. The probe carries its OWN bound (`WS_ROUND_TRIP_BOUND_MS`, never the file's
 *  hang guard): an answer the box never sends costs one bound, and a timed-out probe leaves no
 *  `message` listener on the socket behind it. */
function sendFrame(ws, frame, wanted, boundMs = WS_ROUND_TRIP_BOUND_MS) {
  return new Promise((resolve, reject) => {
    const onMessage = (raw) => {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!wanted.includes(msg.type)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(msg);
    };
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`no answer to ${frame.type} within ${boundMs}ms`));
    }, boundMs);
    ws.on('message', onMessage);
    ws.send(JSON.stringify(frame));
  });
}

const createOnBox = (ws, frame) => sendFrame(ws, frame, ['created', 'error']);

/** The production row payload (`_sessionPayload`), read through the real WS list frame. */
async function listSessions(ws) {
  const frame = await sendFrame(ws, { type: 'list' }, ['sessions']);
  return new Map((frame.sessions || []).map((row) => [row.id, row]));
}

async function sessionRows(id, ws) {
  const rows = await listSessions(ws);
  return rows.get(id);
}

/** A row read for a POLLING predicate: a round trip that never answers is "not yet", because
 *  tools/wait-for.js ends the whole wait on a predicate rejection -- so one slow probe on a loaded box
 *  would become the test's verdict. The wait's own wall-clock bound is the verdict instead, and the
 *  assertion that follows the wait owns the message. */
async function sampleRow(id, ws) {
  try {
    return (await sessionRows(id, ws)) ?? null;
  } catch { /* expected: a probe that timed out (or a socket that closed) is "not yet" */ }
  return null;
}

/** Diagnostics are batched to the DB; poll the real read route until the event shows up. A read that
 *  fails (a starved box, a reset) is "not yet" -- the wait's wall-clock bound is the verdict. */
async function waitForDiagnostic(id, event, predicate = () => true) {
  let seen = [];
  await waitForWithin(async () => {
    let response = null;
    try {
      response = await fetch(`${box.url}/api/diagnostics/session-diagnostics?session=${encodeURIComponent(id)}&event=${encodeURIComponent(event)}&hours=1`);
      if (!response.ok) return false;
      const body = await response.json();
      seen = Array.isArray(body.rows) ? body.rows : [];
      return seen.some((row) => predicate(row.payload || row.details || {}));
    } catch { /* expected: a failed read is "not yet"; the wait's wall-clock bound owns the verdict */ }
    return false;
  }, { label: `${id} ${event} diagnostic` });
  return seen;
}

async function allDiagnostics(id) {
  const response = await fetch(`${box.url}/api/diagnostics/session-diagnostics?session=${encodeURIComponent(id)}&hours=1`);
  if (!response.ok) return [];
  const body = await response.json();
  return Array.isArray(body.rows) ? body.rows : [];
}

// Failure context: `agent-bundle-*` events projected to the drift scalars, bounded to the last
// 20 events with every string cut to 160 chars. Never the raw rows — one can carry argv, hooks,
// settings or the peer bearer token.
const BUNDLE_DIAGNOSTIC_SCALARS = Object.freeze(['applied', 'expected', 'treeHash', 'trigger', 'attempt', 'started']);
const BUNDLE_DIAGNOSTIC_EVENTS = 20;
const BUNDLE_DIAGNOSTIC_CHARS = 160;
function bundleDiagnosticSummary(rows) {
  const scalar = (value) => {
    if (typeof value === 'string') return value.slice(0, BUNDLE_DIAGNOSTIC_CHARS);
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
    return undefined; // an object/array scalar field is dropped, never serialized
  };
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => typeof row?.event === 'string' && row.event.startsWith('agent-bundle-'))
    .slice(-BUNDLE_DIAGNOSTIC_EVENTS)
    .map((row) => {
      const details = row.payload || row.details || {};
      const projected = { event: row.event.slice(0, BUNDLE_DIAGNOSTIC_CHARS) };
      for (const key of BUNDLE_DIAGNOSTIC_SCALARS) {
        const value = scalar(details[key]);
        if (value !== undefined) projected[key] = value;
      }
      return projected;
    });
}

async function createSession(id, cmd, ws, args = []) {
  const created = await createOnBox(ws, { type: 'create', id, label: id, cmd, args, cwd: tmpRoot, cols: 100, rows: 30 });
  assert.equal(created.type, 'created', `the box accepts the create: ${JSON.stringify(created).slice(0, 300)}`);
  return created;
}

let hubWs = null;

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-bundle-drift-'));
  boxDir = path.join(tmpRoot, 'box');
  boxHome = path.join(tmpRoot, 'home');
  blobDir = path.join(tmpRoot, 'blobs');
  binDir = path.join(tmpRoot, 'stub-agents');
  spawnLog = path.join(tmpRoot, 'spawns.log');
  for (const dir of [boxDir, boxHome, blobDir, binDir]) fs.mkdirSync(dir, { recursive: true });
  // The stubs exist BEFORE the box boots. CTM scans PATH for the agent CLIs once at boot into
  // <dataDir>/agent-cli-cache.json (lib/agent-cli-cache.js), and a park rewrites the startup task to
  // the canonical `claude --resume <id>` (bare name), which the restore resolves THROUGH that cache
  // (lib/launch-plan-worker.js resolvePublishedCliCommand, source 'published-cache'). A stub written
  // after boot is not in the cache, so the relaunch would resolve `claude` to the real installed CLI
  // (with its own `--add-dir` flags), refused by the hermetic
  // launch guard under the test runner, a live launch under a bare `node --test`).
  fakeClaude = writeFakeAgent('claude');
  fakeCodex = writeFakeAgent('codex');
  box = await startServer({
    dataDir: boxDir,
    env: {
      HOME: boxHome,
      CLAUDE_CODE_PLUGIN_DIRS: '', // keep the exact bundle-env assertion independent of the invoking shell
      CTM_INSTANCE_TAG: 'ctm-drift-box',
      CTM_SYNC_PEER_TOKEN: '',
      CTM_SYNC_PEER_INSTANCE_ID: '',
      CTM_SYNC_PEER_TOKENS: `${HUB_ID}=${PEER_TOKEN}`,
      // The stub directory is on the box's PATH so no real agent CLI is ever resolved (or launched).
      PATH: `${binDir}:${process.env.PATH || ''}`,
      // Keeps the gate's own `restore` refusal, and its grace window is 90 s by default — a test
      // that pushed a manifest two seconds after boot would only ever see
      // `relaunch-deferred {protections:['restore']}`. ('0' does NOT disable it: the flag is read as
      // `Number(v) || 90000`. The render suite uses '1' for the same reason.)
      CTM_RESTORE_STORM_GRACE_MS: '1',
    },
    readyTimeoutMs: HANG_GUARD_MS,
  });
  const manifest = await (await fetch(`${box.url}/api/instance/manifest`)).json();
  box.machineInstanceId = String(manifest?.instanceId || manifest?.manifest?.instanceId || '');
  assert.ok(box.machineInstanceId, 'the box mints an instance id');
  hubWs = await openBoxSocket(PEER_HEADERS);
});

after(async () => {
  // Teardown runs however a case ended -- a failed assertion inside a case still unwinds here (the
  // waits above are wall-clock bounded, so a case can no longer be killed mid-test), and it must
  // release the three handles that pin this process's event loop: every socket this file dialed, the
  // box's server child (with its stdio pipes), and the temp root. `terminate()` rather than `close()`:
  // teardown is not the place to wait for a graceful close handshake with a box we are killing anyway.
  for (const ws of openSockets) { try { ws.terminate(); } catch { /* expected: already gone */ } }
  openSockets.clear();
  if (hubWs) { try { hubWs.terminate(); } catch { /* expected: teardown */ } }
  if (box) await box.stop();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

test('no-bundle claude session -> manifest PUT -> relaunch onto the hub tree', async () => {
  // A UUID tab id, so CTM injects `--session-id <tabId>` and the transcript link is deterministic
  // rather than a watcher discovery — see `waitForTranscriptLink`.
  const sessionId = crypto.randomUUID();

  // The box has NO hub pointer yet, so this spawn cannot carry a tree: `applied` is honestly null.
  await createSession(sessionId, fakeClaude, hubWs);
  await waitForWithin(() => readSpawns(sessionId).length >= 1, { label: 'the first spawn landed' });
  const first = readSpawns(sessionId)[0];
  // A Claude LEAD launch ALWAYS carries
  // CTM's own `--add-dir <box dataDir>/worker-reports` (lib/agent-bundle/spawn.js#leadReportsDir,
  // flag on by default), so "carries no bundle" means no `--add-dir` under the bundle store — never
  // "no --add-dir at all". Every `--add-dir` on this bare spawn must be the lead report directory.
  const bareAddDirs = [...first.argv.matchAll(/--add-dir (\S+)/g)].map((match) => match[1]);
  assert.deepEqual(bareAddDirs, [path.join(boxDir, 'worker-reports')],
    `the bare spawn's only --add-dir is CTM's own lead report dir: ${first.argv}`);
  assert.ok(!bareAddDirs.some((dir) => dir.startsWith(`${path.join(store.storeRoot(boxDir), 'trees')}${path.sep}`)),
    `the bare spawn carries no bundle tree add-dir: ${first.argv}`);
  assert.equal(first.pluginDirs, '', 'the bare spawn carries no bundle plugin dirs either');

  // The CLI's own first-turn transcript makes the tab genuinely resumable — without a resume target
  // park refuses `session_not_resumable` and the relaunch leg could never run. The injected
  // `--session-id` fixes the path, so this is derived rather than discovered.
  const agentSessionId = sessionId;
  seedClaudeTranscript(tmpRoot, agentSessionId);
  await waitForTranscriptLink(sessionId, agentSessionId);

  const bare = await sessionRows(sessionId, hubWs);
  assert.deepEqual(bare.agentBundle, { applied: null, expected: null, drift: false, pending: null },
    'a claude row carries the (empty) bundle truth');

  // The hub pushes: the pointer moves, the tree materializes, and T1 fires the reconciler.
  const bundle = makeBundle([{ path: 'claude/.claude/skills/drifted/SKILL.md', content: 'drifted\n' }], blobDir, 'one');
  const pushed = await pushBundle(bundle);
  assert.equal(pushed.ok, true, `the push succeeds: ${JSON.stringify(pushed)}`);

  // Parked and restored, and the respawned process carries the tree.
  // The predicate is the cheap sync spawn-log read; the row is sampled every 40th attempt only
  // (a WS round trip per attempt would add its latency to every tick — `sampleRow` is "not yet" if a
  // probe times out, and `waitForWithin` is the wall-clock verdict).
  const samples = [];
  let attempt = 0;
  await waitForWithin(async () => {
    if (attempt++ % 40 === 0) samples.push((await sampleRow(sessionId, hubWs))?.agentBundle);
    return readSpawns(sessionId).length >= 2;
  }, { label: 'the relaunch spawned a new process' }).catch(() => { /* expected: the assertion below owns the message */ });
  assert.ok(readSpawns(sessionId).length >= 2,
    `the relaunch spawned a new process; samples=${JSON.stringify(samples.slice(0, 8))} diags=${JSON.stringify(await allDiagnostics(sessionId))}`);
  const spawns = readSpawns(sessionId);
  const relaunched = spawns[spawns.length - 1];
  // `spawns` is this session's own list (readSpawns(sessionId)), so `relaunched` is a real SECOND spawn
  // of this tab: entry 0 is its initial launch and entry N>0 a relaunch of it. The message carries the
  // session's own projected bundle events only — never another session's or a probe's argv, and never
  // this tab's own argv either (it would carry the approval settings).
  assert.ok(relaunched.argv.includes(`--add-dir ${path.join(treeDirFor(bundle.treeHash), 'claude')}`),
    `the relaunch re-resolved the tree: pid=${relaunched.pid} bundles=${JSON.stringify(bundleDiagnosticSummary(await allDiagnostics(sessionId)))}`);
  // The bundle's env half: `--add-dir` (argv) loads the tree's skills, CLAUDE_CODE_PLUGIN_DIRS (env)
  // loads its plugins — both re-resolved on the relaunch, and neither is CTM's own `--plugin-dir`.
  assert.equal(relaunched.pluginDirs, path.join(treeDirFor(bundle.treeHash), 'plugins'),
    `the relaunch carries the tree's plugin dirs: ${relaunched.pluginDirs}`);
  assert.notEqual(relaunched.pid, first.pid, 'it is a NEW process, not the old one');

  const drifted = await sessionRows(sessionId, hubWs);
  assert.ok(drifted, `the row exists: spawns=${JSON.stringify(spawns)} diags=${JSON.stringify(await allDiagnostics(sessionId))}`);
  assert.equal(drifted.agentBundle.applied, bundle.treeHash.replace(/^sha256:/, ''),
    `the row reports the tree the process now carries; spawns=${JSON.stringify(spawns)} diags=${JSON.stringify(await allDiagnostics(sessionId))}`);
  assert.equal(drifted.agentBundle.expected, bundle.treeHash.replace(/^sha256:/, ''));
  assert.equal(drifted.agentBundle.drift, false, 'the drift is closed');

  // The drift diagnostics. (`sanitizeDetails` drops NULL details, so a null `applied` is an absent key —
  // the honest reading of "applied: null" on the wire, lib/kernel/diag-log.js:425.)
  await waitForDiagnostic(sessionId, 'agent-bundle-drift', (payload) => payload.applied == null && payload.trigger === 'manifest-put');
  await waitForDiagnostic(sessionId, 'agent-bundle-relaunch', (payload) => payload.attempt === 1 && payload.started === true);

  // A second, DIFFERENT tree is case (b): the same session drifts again and relaunches onto it.
  const spawnsBeforeSecond = readSpawns(sessionId).length;
  const second = makeBundle([{ path: 'claude/.claude/skills/drifted/SKILL.md', content: 'drifted again\n' }], blobDir, 'two');
  push._resetPushCacheForTests();
  assert.equal((await pushBundle(second)).ok, true);
  await waitForWithin(() => readSpawns(sessionId).length > spawnsBeforeSecond, { label: 'the stale case relaunched' }).catch(() => {});
  const afterStale = readSpawns(sessionId);
  assert.ok(afterStale[afterStale.length - 1].argv.includes(`--add-dir ${path.join(treeDirFor(second.treeHash), 'claude')}`),
    `the stale relaunch points at the NEW tree: pid=${afterStale[afterStale.length - 1].pid} bundles=${JSON.stringify(bundleDiagnosticSummary(await allDiagnostics(sessionId)))}`);
  assert.equal(afterStale[afterStale.length - 1].pluginDirs, path.join(treeDirFor(second.treeHash), 'plugins'),
    `the stale relaunch carries the NEW tree's plugin dirs: ${afterStale[afterStale.length - 1].pluginDirs}`);
  await waitForWithin(async () => {
    const row = await sampleRow(sessionId, hubWs);
    return row?.agentBundle?.expected === second.treeHash.replace(/^sha256:/, '') && row.agentBundle.drift === false;
  }, { label: 'the stale drift is closed' });
});

test('a codex session is skipped and carries no bundle field', async () => {
  const sessionId = 'drift-codex';
  await createSession(sessionId, fakeCodex, hubWs);
  await waitForWithin(() => readSpawns(sessionId).some((entry) => entry.name === 'codex'), { label: 'the codex stub spawned' });

  // A spawned pid is not the catalog-publication barrier. This `list` reply is the peer stream's
  // OWNER-LOCAL projection: a freshly created row is exported only once its ownership proof
  // exists, and a cold
  // projection read warms that hydration ASYNCHRONOUSLY (server/parts/48-api-instance.js), so the
  // row is withheld from the first reply. Wait on the row itself — the causally-ordered WS round trip
  // is the barrier, never a delay — and forge no ownership to make it appear.
  let row = null;
  await waitForWithin(async () => {
    row = await sampleRow(sessionId, hubWs);
    return row !== null;
  }, { label: 'the codex session row is published to the peer catalog' })
    .catch(() => { /* the assertion below owns the message */ });
  assert.ok(row, 'the codex session row is published');
  assert.equal(row.agentBundle, null, 'a non-claude row carries no bundle field');

  // T1 is the trigger: a manifest re-PUT of the live tree (a 2xx fires the reconciler). It is sent
  // directly: the hub's push of a tree the box already
  // holds stops at the have-tree probe and sends no PUT, so a re-push would never fire T1. Its bytes go
  // in FIRST, over the real batch route: a manifest whose blobs the box lacks is a 409
  // `agent_bundle_blobs_missing`, and this case must not depend on case 1 having pushed the same tree.
  const live = makeBundle([{ path: 'claude/.claude/skills/drifted/SKILL.md', content: 'drifted again\n' }], blobDir, 'two');
  await uploadBlobs(live);
  const relive = await fetch(`${box.url}/api/agent-bundles/manifests/${encodeURIComponent(live.treeHash)}`, {
    method: 'PUT', headers: { ...PEER_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ schema: 1, treeHash: live.treeHash, entries: live.entries }),
  });
  assert.ok(relive.status === 200 || relive.status === 201, `the re-PUT is a 2xx (${relive.status})`);

  await waitForDiagnostic(sessionId, 'agent-bundle-drift-skipped', (payload) => payload.reason === 'codex');

  // Never relaunched — the skipped diagnostic above IS the pass's verdict for this session, so
  // no spawn of it may carry a bundle and no relaunch diagnostic may exist.
  assert.equal(readSpawns(sessionId).filter((entry) => entry.name === 'codex' && entry.argv.includes('--add-dir')).length, 0,
    'a codex session is never relaunched onto a tree');
  const relaunch = await fetch(`${box.url}/api/diagnostics/session-diagnostics?session=${encodeURIComponent(sessionId)}&event=agent-bundle-relaunch&hours=1`);
  assert.deepEqual((await relaunch.json()).rows, [], 'no relaunch diagnostic for a codex session');
  assert.equal((await allDiagnostics(sessionId)).some((entry) => entry.event === 'agent-bundle-relaunch'), false);
});

test('20 concurrent triggers relaunch the session at most once', async () => {
  // A UUID tab id: the injected `--session-id` makes the link deterministic.
  const sessionId = crypto.randomUUID();
  await createSession(sessionId, fakeClaude, hubWs);
  await waitForWithin(() => readSpawns(sessionId).length >= 1, { label: 'the concurrent session spawned' });
  // Resumable: park refuses `session_not_resumable` without a linked transcript.
  const agentSessionId = sessionId;
  seedClaudeTranscript(tmpRoot, agentSessionId);
  await waitForTranscriptLink(sessionId, agentSessionId);

  const bundle = makeBundle([{ path: 'claude/.claude/skills/concurrent/SKILL.md', content: 'concurrent\n' }], blobDir, 'three');
  push._resetPushCacheForTests();
  const manifestBody = JSON.stringify({ schema: 1, treeHash: bundle.treeHash, entries: bundle.entries });
  // Upload the blobs + manifest ONCE, then fire the 20 PUTs that all move the same pointer.
  const treeArg = `--add-dir ${path.join(treeDirFor(bundle.treeHash), 'claude')}`;
  const spawnsOnTree = () => readSpawns(sessionId).filter((entry) => entry.argv.includes(treeArg)).length;
  assert.equal((await pushBundle(bundle)).ok, true);
  await waitForWithin(() => spawnsOnTree() >= 1, { label: 'the concurrent session relaunched' });
  let rowAttempt = 0;
  await waitForWithin(async () => {
    if (rowAttempt++ % 40 !== 0) return false;
    const sample = (await sampleRow(sessionId, hubWs))?.agentBundle;
    return sample?.drift === false && sample?.applied === bundle.treeHash.replace(/^sha256:/, '');
  }, { label: 'the concurrent drift closed' });
  const afterFirstTrigger = spawnsOnTree();

  const responses = await Promise.all(Array.from({ length: 20 }, () => fetch(
    `${box.url}/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`,
    { method: 'PUT', headers: { ...PEER_HEADERS, 'content-type': 'application/json' }, body: manifestBody },
  )));
  assert.deepEqual(responses.map((response) => response.ok), Array(20).fill(true),
    `all 20 manifest triggers succeeded: ${responses.map((response) => response.status).join(', ')}`);
  // Bound the window with a real event instead of a sleep: the reconciler is single-flight and in
  // order, so once a FOURTH tree's relaunch has spawned, every pass the 20 PUTs triggered is over.
  const fourth = makeBundle([{ path: 'claude/.claude/skills/concurrent/SKILL.md', content: 'concurrent again\n' }], blobDir, 'four');
  push._resetPushCacheForTests();
  assert.equal((await pushBundle(fourth)).ok, true);
  const fourthArg = `--add-dir ${path.join(treeDirFor(fourth.treeHash), 'claude')}`;
  await waitForWithin(() => readSpawns(sessionId).some((entry) => entry.argv.includes(fourthArg)), { label: 'the fourth tree relaunched' });
  const after = spawnsOnTree();
  assert.equal(after, afterFirstTrigger, `20 triggers on the already-applied tree relaunch nothing (before=${afterFirstTrigger} after=${after})`);
  const relaunches = (await allDiagnostics(sessionId)).filter((entry) => entry.event === 'agent-bundle-relaunch');
  assert.ok(relaunches.length <= 1, `at most one relaunch diagnostic (${JSON.stringify(relaunches)})`);
  await waitForWithin(async () => (await sampleRow(sessionId, hubWs))?.agentBundle?.applied === fourth.treeHash.replace(/^sha256:/, ''), { label: 'the fourth tree is applied', intervalMs: 200 });
  const row = await sessionRows(sessionId, hubWs);
  assert.equal(row.agentBundle.drift, false);
});
