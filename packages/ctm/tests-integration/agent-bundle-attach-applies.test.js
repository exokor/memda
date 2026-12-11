'use strict';

// The ATTACH path applies the box's hub bundle, exactly as the create path does.
//
// `apiAttachSession` (server.js) spawns `claude --resume <thread>` directly, outside
// `createProviderSession` — so before this change an attached session resolved no bundle, carried no
// `--add-dir` and had no `agentBundleTreeHash` stamp (the census gap). The fix is not a
// new mechanism: the same `resolveSpawnBundleForSession` + `applyAgentBundleToSpawn` pair
// (lib/agent-bundle/spawn.js) the create path uses, applied at the attach spawn site.
//
//   With ONE hub pointer and a materialized tree in the box's data dir, `POST
//          /api/sessions/attach` spawns the stub with `--add-dir <tree>/claude` in argv, the
//          session's row reports `agentBundle.applied` = the tree hex, and `agent-bundle-applied`
//          is recorded. With NO tree the argv carries no bundle token at all (`--resume <thread>`
//          plus the lead report directory — see below) and the row reports `applied: null`.
//
// That second argv changed too: a Claude
// LEAD attach now also carries `--add-dir <dataDir>/worker-reports`, the folder it reads its workers'
// reports from, created and pre-trusted before the spawn (the fixture seeds the one-time outside-read answer
// in the same config). This file asserts the WHOLE argv, so it pins that pair — and that it is the
// only `--add-dir` the no-tree case adds. A worker attach (no report directory, no trust row) needs a
// `worker_sessions` row plus its `agent_sessions` owner row on the box, which no route can mint for a
// chosen provider thread; that half is covered at the unit level in
// tests/session-attach-lead-reports.test.js
//
// The box is a REAL booted CTM (tests/helpers/server-fixture.js, leased port, mkdtemp'd data dir)
// with a REAL `claude` stub on its PATH. Nothing is mocked: the request goes through the real HTTP
// gate, the real loopback auth context, the real route and the real store on disk.
//
// Fixture rules (they are load-bearing):
//   * the stub is written BEFORE `startServer`: CTM scans PATH for the agent CLIs once at boot into
//     `<dataDir>/agent-cli-cache.json`, and `resolveAgentCliCommand('claude')` resolves through that
//     cache — a stub written after boot resolves to the real installed CLI instead.
//   * the stub lives under `os.tmpdir()`, the trusted fixture root of lib/hermetic-agent-launch-guard.js,
//     so `CTM_TEST_AGENT_LAUNCH_DISABLED=1` (set by the runner, and required for a bare `node --test`)
//     still admits it while refusing a real CLI.
//   * `waitFor` (tools/wait-for.js) budgets ATTEMPTS, not wall time: every predicate here is a cheap
//     sync file read, and the WS row is sampled only every Nth attempt.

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

const HUB_ID = 'hub-attach-wp4';
const PEER_TOKEN = 'wp4-attach-peer-token';
const PEER_HEADERS = Object.freeze({ Authorization: `Bearer ${PEER_TOKEN}`, 'X-CTM-Sync-Peer': HUB_ID });

let tmpRoot = '';
let boxDir = '';
let boxHome = '';
let blobDir = '';
let binDir = '';
let spawnLog = '';
let box = null;
let ws = null;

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

/** Drive the real hub-side push (lib/agent-bundle/push.js) at the live box: one `hubs/<peer>.json` pointer. */
function pushBundle(bundle) {
  return push.pushBundleToBox(
    { instanceId: box.machineInstanceId, url: box.url, displayName: 'attach box' },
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

/** A `claude` the box can really spawn: it appends its pid + argv to the spawn log, then holds the PTY
 *  open. Under `os.tmpdir()` (the guard's trusted fixture root), so no real CLI is ever launched. */
function writeFakeClaude() {
  fs.mkdirSync(binDir, { recursive: true });
  const target = path.join(binDir, 'claude');
  fs.writeFileSync(target, [
    '#!/bin/sh',
    `{ printf 'PID=%s ARGV=%s\\n' "$$" "$*"; } >> ${JSON.stringify(spawnLog)}`,
    `printf 'ctm-fixture-agent ready pid=%s\\n' "$$"`,
    "printf '\\342\\235\\257 \\r\\n? for shortcuts\\r\\n'",
    'exec cat',
    '',
  ].join('\n'));
  fs.chmodSync(target, 0o755);
  return target;
}

function readSpawns() {
  try {
    return fs.readFileSync(spawnLog, 'utf8').split('\n').filter(Boolean)
      .map((line) => ({
        pid: Number((line.match(/^PID=(\d+)/) || [])[1] || 0),
        argv: (line.match(/ARGV=(.*)$/) || [])[1] || '',
      }));
  } catch {
    return []; // expected: the first spawn has not landed yet
  }
}

/** The spawns of ONE provider thread, in order — so a later relaunch of another session cannot
 *  contaminate an assertion about this one. */
function spawnsForThread(providerThreadId) {
  return readSpawns().filter((entry) => entry.argv.includes(`--resume ${providerThreadId}`));
}

/** Every value an argv string gives to `--add-dir`, in order (the variadic run relies on). */
function addDirsOf(argv) {
  const tokens = String(argv).trim().split(/\s+/);
  const dirs = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] !== '--add-dir') continue;
    for (let j = i + 1; j < tokens.length && !tokens[j].startsWith('-'); j += 1) dirs.push(tokens[j]);
  }
  return dirs;
}

function escapeRe(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function treeDirFor(treeHash) {
  return path.join(store.storeRoot(boxDir), 'trees', String(treeHash).replace(/^sha256:/, ''));
}

/** The real Claude transcript for (cwd, thread) — the file Claude Code itself writes, and the file
 *  `apiAttachSession` requires before it will spawn (a missing JSONL is a 404, not a spawn). */
function seedClaudeTranscript(cwd, uuid) {
  const file = deriveClaudeTranscriptPath({ cwd, agentSessionId: uuid, homeDir: boxHome });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: `hello ${uuid}` }, timestamp: '2026-06-06T10:00:00Z', uuid: `u-${uuid}` }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'attach fixture reply' }] }, timestamp: '2026-06-06T10:00:01Z', parentUuid: `u-${uuid}`, uuid: `a-${uuid}` }),
  ].join('\n') + '\n');
  return file;
}

/** The hub's WS dial (no peer credential — a loopback client, which is what a browser is). */
function openBoxSocket(headers) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${box.port}`, headers ? { headers } : undefined);
    const timer = setTimeout(() => {
      try { socket.terminate(); } catch { /* expected: best-effort teardown */ }
      reject(new Error('box websocket handshake timeout'));
    }, HANG_GUARD_MS);
    const onMessage = (raw) => {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { return; } // expected: only JSON frames matter
      if (msg.type !== 'hello') return;
      socket.send(JSON.stringify({ type: 'client-info', terminalProtocol: Number(msg.terminalProtocol || 0), assetEpoch: String(msg.appVersion?.assetEpoch || ''), surface: 'test' }));
      clearTimeout(timer);
      socket.off('message', onMessage);
      resolve(socket);
    };
    socket.on('message', onMessage);
    socket.on('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

function sendFrame(socket, frame, wanted) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer to ${frame.type}`)), HANG_GUARD_MS);
    const onMessage = (raw) => {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!wanted.includes(msg.type)) return;
      clearTimeout(timer);
      socket.off('message', onMessage);
      resolve(msg);
    };
    socket.on('message', onMessage);
    socket.send(JSON.stringify(frame));
  });
}

/** The production row payload (`_sessionPayload`), read through the real WS list frame. */
async function sessionRow(id) {
  const frame = await sendFrame(ws, { type: 'list' }, ['sessions']);
  return (frame.sessions || []).find((row) => row.id === id) || null;
}

/** The attach route: it allocates the CTM tab UUID and spawns the child before it answers. */
async function attach(providerThreadId, cwd) {
  const response = await fetch(`${box.url}/api/sessions/attach`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: providerThreadId, cwd }),
  });
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  return { status: response.status, body: body || {} };
}

/** Diagnostics are batched to the DB; poll the real read route until the event shows up. */
async function waitForDiagnostic(id, event, predicate = () => true) {
  let seen = [];
  await waitFor(async () => {
    const response = await fetch(`${box.url}/api/diagnostics/session-diagnostics?session=${encodeURIComponent(id)}&event=${encodeURIComponent(event)}&hours=1`);
    if (!response.ok) return false;
    const body = await response.json();
    seen = Array.isArray(body.rows) ? body.rows : [];
    return seen.some((row) => predicate(row.payload || row.details || {}));
  }, { label: `${id} ${event} diagnostic`, timeoutMs: HANG_GUARD_MS });
  return seen;
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-bundle-attach-'));
  boxDir = path.join(tmpRoot, 'box');
  boxHome = path.join(tmpRoot, 'home');
  blobDir = path.join(tmpRoot, 'blobs');
  binDir = path.join(tmpRoot, 'bin');
  spawnLog = path.join(tmpRoot, 'spawns.log');
  for (const dir of [boxDir, boxHome, blobDir, binDir]) fs.mkdirSync(dir, { recursive: true });
  // BEFORE the boot: the CLI cache is built from PATH once, and `resolveAgentCliCommand('claude')`
  // reads it (see the fixture rules in the header).
  writeFakeClaude();
  box = await startServer({
    dataDir: boxDir,
    env: {
      HOME: boxHome,
      CTM_INSTANCE_TAG: 'ctm-wp4-attach-box',
      CTM_SYNC_PEER_TOKEN: '',
      CTM_SYNC_PEER_INSTANCE_ID: '',
      CTM_SYNC_PEER_TOKENS: `${HUB_ID}=${PEER_TOKEN}`,
      PATH: `${binDir}:${process.env.PATH || ''}`,
    },
    readyTimeoutMs: HANG_GUARD_MS,
  });
  const manifest = await (await fetch(`${box.url}/api/instance/manifest`)).json();
  box.machineInstanceId = String(manifest?.instanceId || manifest?.manifest?.instanceId || '');
  assert.ok(box.machineInstanceId, 'the box mints an instance id');
  ws = await openBoxSocket();
});

after(async () => {
  if (ws) { try { ws.close(); } catch { /* expected: teardown */ } }
  if (box) await box.stop();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

// ORDER IS LOAD-BEARING: this case must run while the box still has NO hub pointer. A pointer, once
// pushed, resolves for every later attach (store.resolveSpawnBundle's sole-hub fallback),
// so an "attach with no tree" attach can only be observed before the push below.
test('with no hub tree an attach spawns today\'s argv, byte for byte, and carries no stamp', async () => {
  const thread = crypto.randomUUID();
  const cwd = path.join(tmpRoot, 'nobundle-cwd');
  fs.mkdirSync(cwd, { recursive: true });
  seedClaudeTranscript(cwd, thread);

  const response = await attach(thread, cwd);
  assert.equal(response.status, 200, `the attach succeeds: ${JSON.stringify(response.body)}`);
  const tabId = String(response.body.tab_id || '');
  assert.equal(response.body.session_id, thread);
  assert.ok(tabId, `the route answers its tab id: ${JSON.stringify(response.body)}`);

  await waitFor(() => spawnsForThread(thread).length >= 1, { label: 'the attach spawn landed', timeoutMs: HANG_GUARD_MS })
    .catch(() => { /* expected: the assertion below owns the message */ });
  const spawns = spawnsForThread(thread);
  assert.equal(spawns.length, 1, `exactly one spawn of this thread: ${JSON.stringify(readSpawns())}`);
  // The pre-change shape was the pinned-argv IIFE's output and no bundle token of any kind (a box with
  // no hub tree adds nothing from the hub), plus CTM's own skills plugin, which every non-worker
  // Claude launch carries, attach included.
  //
  // The lead attach adds exactly ONE more pair, and
  // only for a LEAD: `--add-dir <dataDir>/worker-reports` — the folder a CTM lead reads its workers'
  // reports from, which is not one of its working directories, so Claude Code would otherwise stop on
  // its one-time "Read outside the working directories" dialog. The variadic pair goes before the
  // first option token, so it leads the argv.
  const reportsDir = path.join(boxDir, 'worker-reports');
  assert.match(spawns[0].argv, new RegExp(`^(--add-dir ${escapeRe(reportsDir)} )?(--plugin-dir \\S+/ctm-plugin/trees/[0-9a-f]{12}/claude )?--resume ${thread}$`));
  assert.deepEqual(addDirsOf(spawns[0].argv), [reportsDir],
    'the report directory is the ONLY --add-dir a box with no hub tree adds; a worker would add none');
  assert.equal(fs.statSync(reportsDir).isDirectory(), true, 'created the directory before the spawn');
  // What the config WRITES did is asserted where they can be seen, not here: this box runs under the
  // hermetic test env (tools/lib-test-env.js: `CTM_TEST_HERMETIC='1'`, and `CLAUDE_CONFIG_DIR` is
  // unconditionally DELETED) with `HOME: boxHome`, so the launch env resolves to `boxHome/.claude.json`
  // — which is also its own `process.env.HOME` target — and
  // lib/claude-folder-trust.js#refusedAsTestProcess refuses to rewrite exactly that file. The trust
  // row and the seed are therefore asserted in tests/session-attach-lead-reports.test.js, which
  // passes `homeDir`/`env` explicitly and reads the file back at the spawn boundary; the integration
  // evidence owned here is the directory on disk and the pair on the argv.

  const row = await sessionRow(tabId);
  assert.ok(row, `the attached tab is listed: ${tabId}`);
  assert.deepEqual(row.agentBundle, { applied: null, expected: null, drift: false, pending: null },
    'no tree, so the row reports an honest null stamp');
});

test('one hub pointer + a materialized tree -> the attach spawns with --add-dir <tree>/claude', async () => {
  // The hub pushes: the pointer moves to this tree and the store materializes it.
  const bundle = makeBundle([{ path: 'claude/.claude/skills/attached/SKILL.md', content: 'attached\n' }], blobDir, 'one');
  const pushed = await pushBundle(bundle);
  assert.equal(pushed.ok, true, `the push succeeds: ${JSON.stringify(pushed)}`);
  const hex = bundle.treeHash.replace(/^sha256:/, '');
  const treeDir = treeDirFor(bundle.treeHash);
  assert.equal(fs.statSync(treeDir).isDirectory(), true, 'the tree really materialized on the box');

  const thread = crypto.randomUUID();
  const cwd = path.join(tmpRoot, 'bundle-cwd');
  fs.mkdirSync(cwd, { recursive: true });
  seedClaudeTranscript(cwd, thread);

  const response = await attach(thread, cwd);
  assert.equal(response.status, 200, `the attach succeeds: ${JSON.stringify(response.body)}`);
  const tabId = String(response.body.tab_id || '');
  assert.ok(tabId, `the route answers its tab id: ${JSON.stringify(response.body)}`);

  await waitFor(() => spawnsForThread(thread).length >= 1, { label: 'the bundled attach spawn landed', timeoutMs: HANG_GUARD_MS })
    .catch(() => { /* expected: the assertion below owns the message */ });
  const spawns = spawnsForThread(thread);
  assert.equal(spawns.length, 1, `exactly one spawn of this thread: ${JSON.stringify(readSpawns())}`);
  const argv = spawns[0].argv;
  assert.ok(argv.includes(`--add-dir ${path.join(treeDir, 'claude')}`),
    `the attach spawn carries the hub tree: ${argv}`);
  // The placement rule, as the create path has it: the variadic pair goes immediately before the
  // FIRST option token, so `--resume` (and any pin/effort the IIFE appended) keeps its order.
  assert.equal(argv.startsWith(`--add-dir ${path.join(treeDir, 'claude')} `), true, `placement: ${argv}`);
  assert.ok(argv.includes(`--resume ${thread}`), `the resume target survives the insertion: ${argv}`);

  // The spawn stamp: the row `_sessionPayload.agentBundle` reads `session.agentBundleTreeHash`.
  let applied = null;
  let attempt = 0;
  await waitFor(async () => {
    if (attempt++ % 20 !== 0) return false;
    applied = (await sessionRow(tabId))?.agentBundle?.applied ?? null;
    return applied === hex;
  }, { label: 'the row reports the applied tree', timeoutMs: HANG_GUARD_MS }).catch(() => { /* the assertion below owns the message */ });
  assert.equal(applied, hex, 'agentBundleTreeHash equals the tree hex');

  // And the create path's own diagnostic, recorded the same way (`provider-process.js:943`).
  await waitForDiagnostic(tabId, 'agent-bundle-applied', (payload) => payload.treeHash === bundle.treeHash && payload.hubPeerId === HUB_ID);
});
