'use strict';

// rows marked "Two-instance" — the END-TO-END proof on two REAL linked CTM processes (the pairing
// tests/helpers/remote-pair.js drives for tests-integration/cross-machine-session-context.test.js).
//
// Topology: ONE hub + ONE box. A doc review is owned by the box, and the hub answers every
// remote request by forwarding it to the box, which answers with its OWN handler.
//
// Which instance answered. Both processes share one filesystem, so a naive "same path,
// different bytes" collision cannot be built. Instead the two hosts are given DIFFERENT `$HOME`
// (the fixture spreads `env` over the child's env), and the document's git repo lives under the
// BOX's home only:
//   * the box authorizes the project (`isValidProjectPath`: under ITS `$HOME` + a git repo), so the
//     forwarded request is answered 200 with real bytes;
//   * the hub does NOT (the repo is outside the hub's `$HOME`), so the SAME request with no
//     `machine`/`session` — the hub's own local path — is refused 403. That is the evidence:
//     the hub would never have served this document itself.
// The box's ownership is additionally asserted on instance-local STATE: `code_reviews` /
// `review_comments` rows exist in the BOX data dir and there are ZERO for that artifact in the HUB
// data dir.
//
// the p95 of 20 forwarded `GET /api/reviews/document` calls on loopback is
// printed as one `p95` line. Timing is recorded, never asserted (test-timing-lint).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const WebSocket = require('ws');

const Database = require('better-sqlite3');

const { deriveRemoteCommandNamespace } = require('../lib/remote-command-context');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const {
  HUB_TAG, BOX_TAG, configureRemotePair, hostEnv, api, readInstanceId, readSessionRow, createOnBox, liveCreateFrame,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// A shorter bound for polling an instance's own DB file: a write the request already answered for is
// visible almost immediately, and a failure should surface as a failed assertion, not a long spin.
const DB_WAIT_MS = 15_000;

// The box-owned session (the hub holds the MIRROR row for this id after the forwarded create).
const BOX_SID = 'dddddddd-1111-2222-3333-444444444444';
// an id that is NEITHER local NOR a mirror on the hub. The hub's ownership lookup
// (lib/remote-machine-catalog.js getMirrorSessionMachine) misses it, so the hub's OWN handler runs —
// which is exactly the control that proves the 200s the mirror id gets came from somewhere else.
const STRANGER_SID = 'eeeeeeee-1111-2222-3333-444444444444';
// the hub coalesces a box's registry change per machine with a 1 s trailing debounce,
// so the end-to-end case below polls well inside this bound ("within 10 s").
const REGISTRY_PUSH_WAIT_MS = 10_000;
// step 1: how long to look for the phone's own send-back inside the forwarded prompt list
// before recording it as absent. A session with no provider transcript never grows a prompt row.
const PROMPT_RECORD_WAIT_MS = 5_000;
const DOC_REL = 'docs/spec.md';
const HTML_REL = 'docs/report.html';
// Resource URLs are rewritten relative to the DOCUMENT's directory (lib/file-preview.js
// `scopedUrl(value, prefix, relPath)`), so both assets live beside the HTML under docs/.
const CSS_REL = 'docs/styles/main.css';
const PNG_REL = 'docs/images/chart.png';
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03, 0xfe, 0xd4]);
// No `url(...)`/`@import` → the box's rewriteCss is a byte-for-byte no-op, so the served CSS can be
// compared to the file on disk by sha256.
const CSS_BYTES = Buffer.from('.hero{color:#0f0}\n@media (min-width:10px){.x{display:none}}\n');
const HTML_MARKER = 'CROSS-BOX-PREVIEW-MARKER';

function git(cwd, ...args) {
  return execFileSync('git', args, { env: sanitizedGitEnv(), cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'Test');
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Read rows from whichever domain file holds `code_reviews` in a running instance's data dir — the
 * same "probe the domain files" shape tests/helpers/remote-pair.js's readSessionRow uses.
 * code_reviews/review_comments are a `telemetry` domain table (lib/db-domain-tables.js:244-245); a
 * non-split boot keeps them in the base task-manager.db. Both are probed, read-only.
 */
function reviewRows(dataDir, sql, params = []) {
  for (const name of ['telemetry.db', 'task-manager.db', 'core.db']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    let handle = null;
    try {
      handle = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
    } catch {
      // expected: this domain file is locked or mid-checkpoint — try the next one
      continue;
    }
    try {
      if (!handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='code_reviews'").get()) continue;
      // A failure past this point is a bad query/schema, i.e. a test bug: it propagates rather than
      // being reported as "this instance has zero rows".
      return handle.prepare(sql).all(...params);
    } finally {
      try { handle.close(); } catch { /* expected: already closed */ }
    }
  }
  return [];
}

/**
 * Read rows from whichever domain file holds `ctm_remote_command_receipts` in a running instance's
 * data dir — the durable remote-command ledger route through. The table is `core`
 * (lib/db-domain-tables.js:147); a non-split boot keeps it in the base task-manager.db. Both are
 * probed, read-only, exactly like reviewRows above.
 */
function receiptRows(dataDir, sql, params = []) {
  for (const name of ['core.db', 'task-manager.db']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    let handle = null;
    try {
      handle = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
    } catch {
      // expected: this domain file is locked or mid-checkpoint — try the next one
      continue;
    }
    try {
      if (!handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ctm_remote_command_receipts'").get()) continue;
      return handle.prepare(sql).all(...params);
    } finally {
      try { handle.close(); } catch { /* expected: already closed */ }
    }
  }
  return [];
}

/**
 * Read rows from whichever domain file holds `startup_tasks` in a running instance's data dir —
 * the table `apiSessionAttentionDismiss` persists a dismissal into
 * (db/parts/20-update-startup.js updateStartupTaskAttentionDismissal writes the `core` domain). Both
 * candidate files are probed, read-only, exactly like receiptRows above; an instance with no row for
 * the id returns [].
 */
function startupTaskRows(dataDir, sessionId) {
  for (const name of ['core.db', 'task-manager.db']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    let handle = null;
    try {
      handle = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
    } catch {
      // expected: this domain file is locked or mid-checkpoint — try the next one
      continue;
    }
    try {
      if (!handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='startup_tasks'").get()) continue;
      return handle.prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').all(sessionId);
    } finally {
      try { handle.close(); } catch { /* expected: already closed */ }
    }
  }
  return [];
}

/**
 * a hub browser socket that DECLARES its surface, and a barrier proving the declaration
 * landed. `ws.clientBuild` is only set once `client-info` has been applied
 * (server/parts/38-handle-client.js:118), and the hub's registry fan-out keys on
 * `client.clientBuild?.surface === 'mobile'` (server/init/12.js) — so a test that asserts which lane
 * a frame took must not race its own handshake. The `{type:'list'}` reply is the barrier: it is only
 * produced after client-info is applied. Same three steps as tests-e2e/ws-auth-ticket.test.js's
 * `surfaceSocket`, minus the ticket/owner-wire plumbing a loopback integration hub does not need.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} surface  'mobile' is the phone lane; anything else is a desktop lane
 */
async function openHubSurfaceSocket(t, surface) {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/`, { perMessageDeflate: false });
  ws.frames = [];
  ws.on('message', (raw) => {
    try { ws.frames.push(JSON.parse(raw.toString())); } catch { /* expected: a non-JSON frame */ }
  });
  t.after(() => { try { ws.terminate(); } catch { /* expected: already closed */ } });
  await waitFor(() => ws.readyState === WebSocket.OPEN, { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: `${surface} socket open` });
  const hello = await waitFor(() => ws.frames.find((m) => m && m.type === 'hello') || false,
    { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: `${surface} socket hello` });
  ws.send(JSON.stringify({
    type: 'client-info',
    terminalProtocol: Number(hello.terminalProtocol || (hello.appVersion && hello.appVersion.terminalProtocol) || 0),
    assetEpoch: String((hello.appVersion && hello.appVersion.assetEpoch) || ''),
    surface,
  }));
  ws.send(JSON.stringify({ type: 'list' }));
  await waitFor(() => ws.frames.some((m) => m && m.type === 'sessions'),
    { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: `${surface} session-list barrier` });
  return ws;
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

/** git hash-object of a byte string — the blob id lib/review-blob.js's blobSha1 computes. */
function gitHashBlob(bytes) {
  return execFileSync('git', ['hash-object', '--stdin'], {
    cwd: repo, env: sanitizedGitEnv(), input: bytes, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'],
  }).trim();
}

let tmpRoot = '';
let hub = null;
let box = null;
let hubDir = '';
let boxDir = '';
// the BOX's own `$HOME` — a review root must live under it (lib/review-sources-api.js
// validateReviewRoot: under HOME is accepted, a tmp root is refused).
let boxHome = '';
let repo = '';
let boxInstanceId = '';
// the namespace the BOX files a command under when the HUB forwards it — principal
// ['peer', <the id the hub CLAIMS in `X-CTM-Sync-Peer`>] on the box's own instance
// (lib/remote-command-context.js deriveRemoteCommandNamespace). Computed once, in `before()`, from
// the hub's configured tag and the box's live instance id — see the comment there for why the
// claimed id, not the hub's minted manifest id, is the principal.
let hubPeerNamespaceHash = '';
let reviewId = 0;
let reviewCommentId = 0;

before(async () => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cross-box-review-')));
  hubDir = path.join(tmpRoot, 'hub-data');
  boxDir = path.join(tmpRoot, 'box-data');
  const hubHome = path.join(tmpRoot, 'hub-home');
  boxHome = path.join(tmpRoot, 'box-home');
  for (const dir of [hubDir, boxDir, hubHome, boxHome]) fs.mkdirSync(dir, { recursive: true });

  // The document's repo lives under the BOX's home only (see the header): the box authorizes it via
  // isValidProjectPath, the hub cannot.
  repo = path.join(boxHome, 'proj');
  initRepo(repo);
  fs.mkdirSync(path.join(repo, 'docs', 'images'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'docs', 'styles'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# proj\n');
  fs.writeFileSync(path.join(repo, DOC_REL), '# Spec\n\nBox-owned document body.\n\n## Section\n\nmore\n');
  fs.writeFileSync(path.join(repo, HTML_REL),
    `<!doctype html><html><head><meta charset="utf-8"><title>Report</title>`
    + `<link rel="stylesheet" href="styles/main.css"></head><body>`
    + `<h1>${HTML_MARKER}</h1><img src="images/chart.png" alt="chart"></body></html>\n`);
  fs.writeFileSync(path.join(repo, PNG_REL), PNG_BYTES);
  fs.writeFileSync(path.join(repo, CSS_REL), CSS_BYTES);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'fixture');

  box = await startServer({ dataDir: boxDir, env: { ...hostEnv(BOX_TAG), HOME: boxHome }, readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: { ...hostEnv(HUB_TAG), HOME: hubHome }, readyTimeoutMs: HANG_GUARD_MS });
  boxInstanceId = await readInstanceId(box);
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: `ws://127.0.0.1:${hub.port}`, boxInstanceId });
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Box' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  // the peer principal the HUB signs a forward with is the id it CLAIMS in `X-CTM-Sync-Peer` —
  // the tag it was configured with (`CTM_INSTANCE_TAG`, hostEnv above), NOT the minted id its own
  // manifest advertises. lib/remote-machine-create/parts/02-peer-credential.js
  // `buildPeerControlHeaders` claims `env.CTM_INSTANCE_ID || env.CTM_INSTANCE_TAG || env.HOSTNAME` and
  // carries the minted id separately in `X-CTM-Forwarded-By`; tests/peer-identity.test.js ("the
  // signature keyid is the claimed X-CTM-Sync-Peer id even when the local and env ids differ") pins
  // that precedence, and tests/helpers/remote-pair.js ("the hub signs with its own tag") documents it
  // for this pair. The box looks the claim up in its OWN CTM_SYNC_PEER_TOKENS map, so the claim — not
  // the manifest id — is what it keys the receipt by.
  //
  // The two ids are the same on a normal boot and diverge after a clone-detected re-mint
  // (packages/shared/host-identity.js `mintInstanceId` appends a `-<6hex>` suffix when the configured tag is
  // also the prior id). That drift is legal and must not decide this test: read the hub's manifest id
  // only to pin the relationship it is allowed to have with the claimed tag.
  const hubInstanceId = await readInstanceId(hub);
  assert.ok(hubInstanceId === HUB_TAG || hubInstanceId.startsWith(`${HUB_TAG}-`),
    `the hub's manifest id is its configured tag, optionally plus a re-mint suffix: ${hubInstanceId}`);
  const namespace = deriveRemoteCommandNamespace({
    authenticated: true,
    source: 'sync-peer-token',
    isLoopback: false,
    peerInstanceId: HUB_TAG,
    tokenHashPrefix: '',
    scopes: new Set(['sync', 'peer-control']),
  }, boxInstanceId);
  assert.ok(namespace && namespace.namespaceHash, 'the hub peer namespace is derivable from the two live ids');
  assert.equal(namespace.principalKind, 'peer');
  assert.equal(namespace.instanceId, boxInstanceId, 'the namespace is scoped to the RECEIVING instance');
  hubPeerNamespaceHash = namespace.namespaceHash;
});

after(async () => {
  // Tolerates an already-stopped box (the test stops it): server-fixture stop() is idempotent.
  for (const srv of [hub, box]) {
    try { if (srv) await srv.stop(); } catch { /* expected: already stopped */ }
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// The mirror registration the hub needs for step 4 (sessionId → owner) comes from a create the
// hub forwarded; the box really creates the session with cwd=repo, which is also what authorizes the
// project on the box through the session-identity half of isAuthorizedReviewProject.
test('setup: the hub creates a session ON the box (cwd = the doc repo) and holds its mirror id', async (t) => {
  const created = await createOnBox(t, liveCreateFrame({ id: BOX_SID, cwd: repo }), 'the box created the review session');
  assert.equal(created.frame.type, 'created', JSON.stringify(created.frame));
  await waitFor(() => {
    const row = readSessionRow(boxDir, BOX_SID);
    return Boolean(row && row.cwd === repo) ? row : false;
  }, { timeoutMs: DB_WAIT_MS, intervalMs: 100, label: 'the box persisted the session cwd' });
});

// -------------------------------------------------------------------------------------------
// Case 1 (step 4) — a mirror sessionId alone routes to the box; the hub's own local
// path for the SAME request is refused, so the 200 could not have come from the hub.
// -------------------------------------------------------------------------------------------
test('sessionId (mirror) alone → the box answers with its own bytes; the hub-local path is refused', async () => {
  const forwarded = await api(hub, 'GET',
    `/api/reviews/document?path=${encodeURIComponent(DOC_REL)}&cwd=${encodeURIComponent(repo)}&sessionId=${BOX_SID}`);
  assert.equal(forwarded.status, 200, forwarded.text.slice(0, 600));
  assert.ok(forwarded.body && forwarded.body.document, JSON.stringify(forwarded.body).slice(0, 400));
  assert.equal(forwarded.body.document.path, path.join(repo, DOC_REL));
  assert.match(forwarded.body.document.content, /Box-owned document body/);

  // the hub's OWN local path for the same document — no machine, no session — is a refusal,
  // not a stale local read. (The repo is outside the hub's HOME.)
  const local = await api(hub, 'GET',
    `/api/reviews/document?path=${encodeURIComponent(DOC_REL)}&cwd=${encodeURIComponent(repo)}`);
  assert.equal(local.status, 403, `the hub must not serve a box-owned document locally: ${local.text.slice(0, 300)}`);
  assert.equal(local.body.status, 'denied');

  // The owner itself answers the same request locally (sanity: the box is the source of truth).
  const onBox = await api(box, 'GET',
    `/api/reviews/document?path=${encodeURIComponent(DOC_REL)}&cwd=${encodeURIComponent(repo)}&sessionId=${BOX_SID}`);
  assert.equal(onBox.status, 200, onBox.text.slice(0, 400));
  assert.equal(onBox.body.document.path, path.join(repo, DOC_REL));
});

// -------------------------------------------------------------------------------------------
// Case 2 (step 3) — an explicit machine id, no session.
// -------------------------------------------------------------------------------------------
test('machine=<box instanceId> with no session → the box answers 200', async () => {
  const r = await api(hub, 'GET',
    `/api/reviews/document?path=${encodeURIComponent(DOC_REL)}&cwd=${encodeURIComponent(repo)}&machine=${boxInstanceId}`);
  assert.equal(r.status, 200, r.text.slice(0, 600));
  assert.equal(r.body.document.path, path.join(repo, DOC_REL));
  assert.match(r.body.document.content, /Box-owned document body/);
});

// -------------------------------------------------------------------------------------------
// Case 3 — the review CRUD family answers on the box; rows land in the BOX DB, never the hub's.
// -------------------------------------------------------------------------------------------
test('review + comment CRUD + compose on the box; rows exist in the BOX DB and zero in the HUB DB', async () => {
  const created = await api(hub, 'POST', `/api/reviews/document-review?machine=${boxInstanceId}`, {
    path: DOC_REL, cwd: repo, sessionId: BOX_SID,
  });
  assert.ok([200, 201].includes(created.status), created.text.slice(0, 500));
  reviewId = Number(created.body.id);
  assert.ok(Number.isInteger(reviewId) && reviewId > 0, JSON.stringify(created.body).slice(0, 300));
  assert.equal(created.body.document.path, path.join(repo, DOC_REL));

  const comment = await api(hub, 'POST', `/api/reviews/${reviewId}/comments?machine=${boxInstanceId}`, {
    file_path: DOC_REL, line_start: 1, body: 'Please clarify this section.',
  });
  assert.equal(comment.status, 201, comment.text.slice(0, 400));
  reviewCommentId = Number(comment.body.id);
  assert.ok(reviewCommentId > 0);

  const resolved = await api(hub, 'PUT', `/api/review-comments/${reviewCommentId}?machine=${boxInstanceId}`, { status: 'resolved' });
  assert.equal(resolved.status, 200, resolved.text.slice(0, 400));
  assert.equal(resolved.body.ok, true);

  const compose = await api(hub, 'GET', `/api/reviews/${reviewId}/compose?machine=${boxInstanceId}`);
  assert.equal(compose.status, 200, compose.text.slice(0, 400));
  assert.equal(typeof compose.body.prompt, 'string');

  // Instance-local state: the rows are in the BOX data dir...
  const artifact = path.join(repo, DOC_REL);
  await waitFor(() => reviewRows(boxDir, 'SELECT 1 FROM code_reviews WHERE artifact_path = ?', [artifact]).length > 0,
    { timeoutMs: DB_WAIT_MS, intervalMs: 50, label: 'the box committed the review row' });
  const boxReviews = reviewRows(boxDir, 'SELECT * FROM code_reviews WHERE artifact_path = ?', [artifact]);
  assert.equal(boxReviews.length, 1,
    `the box owns the review row (all box rows: ${JSON.stringify(reviewRows(boxDir, 'SELECT id, review_type, artifact_path FROM code_reviews'))})`);
  assert.equal(boxReviews[0].review_type, 'doc');
  const boxComments = reviewRows(boxDir, 'SELECT * FROM review_comments WHERE review_id = ?', [reviewId]);
  assert.equal(boxComments.length, 1, `the box owns the comment row: ${JSON.stringify(boxComments)}`);
  assert.equal(boxComments[0].status, 'resolved', 'the resolve ran on the box');
  // ...and NOT in the hub's (no hub rows for a box target).
  assert.deepEqual(reviewRows(hubDir, 'SELECT * FROM code_reviews WHERE artifact_path = ?', [artifact]), [],
    'the hub must hold zero review rows for a box-owned artifact');
  assert.deepEqual(reviewRows(hubDir, 'SELECT * FROM review_comments WHERE review_id = ?', [reviewId]), [],
    'the hub must hold zero comment rows for a box-owned review');

  const deleted = await api(hub, 'DELETE', `/api/review-comments/${reviewCommentId}?machine=${boxInstanceId}`);
  assert.equal(deleted.status, 200, deleted.text.slice(0, 400));
  await waitFor(() => reviewRows(boxDir, 'SELECT * FROM review_comments WHERE review_id = ?', [reviewId]).length === 0,
    { timeoutMs: DB_WAIT_MS, intervalMs: 50, label: 'the box deleted the comment' });
});

// -------------------------------------------------------------------------------------------
// Case 4 — the conditional write is the box's, verbatim.
// -------------------------------------------------------------------------------------------
test('PUT /api/reviews/file — a stale ifMatchBlob is the box\'s 409 {error:changed}; the fresh blob lands on disk', async () => {
  const fileAbs = path.join(repo, DOC_REL);
  const original = fs.readFileSync(fileAbs, 'utf8');

  const stale = await api(hub, 'PUT', `/api/reviews/file?machine=${boxInstanceId}`, {
    project: repo, path: DOC_REL, content: `${original}\nstale attempt\n`, ifMatchBlob: 'deadbeef'.repeat(5), sessionId: BOX_SID,
  });
  assert.equal(stale.status, 409, stale.text.slice(0, 400));
  assert.equal(stale.body.error, 'changed', 'the box\'s 409 body crosses verbatim');
  assert.equal(fs.readFileSync(fileAbs, 'utf8'), original, 'a refused write changes nothing on disk');

  // The blob of the CURRENT content, computed the way lib/review-blob.js does (git hash-object).
  const currentBlob = gitHashBlob(fs.readFileSync(fileAbs));

  const next = `${original}\nbox write ok\n`;
  const written = await api(hub, 'PUT', `/api/reviews/file?machine=${boxInstanceId}`, {
    project: repo, path: DOC_REL, content: next, ifMatchBlob: currentBlob, sessionId: BOX_SID,
  });
  assert.equal(written.status, 200, written.text.slice(0, 400));
  assert.equal(fs.readFileSync(fileAbs, 'utf8'), next, 'the fresh-blob write landed on the box disk');
  // Restore for later tests.
  fs.writeFileSync(fileAbs, original);
});

// -------------------------------------------------------------------------------------------
// Case 5 — the box mints the scope, the hub renders the shell and owns the CSP; resources
// stream back through the hub byte-for-byte.
// -------------------------------------------------------------------------------------------
test('remote preview — the HUB shell CSP names the hub origin; the iframe resources round-trip through the hub', async () => {
  const shell = await rawGet(`${hub.url}/api/reviews/file-preview?project=${encodeURIComponent(repo)}`
    + `&path=${encodeURIComponent(HTML_REL)}&sessionId=${BOX_SID}&machine=${boxInstanceId}`);
  assert.equal(shell.status, 200, shell.body.toString('utf8').slice(0, 600));
  assert.match(String(shell.headers['content-type'] || ''), /^text\/html/);

  const shellText = shell.body.toString('utf8');
  const match = /src="(\/api\/reviews\/file-preview-resource\/([a-f0-9]{32})\/[^"]+)"/.exec(shellText);
  assert.ok(match, `the shell must embed the iframe src: ${shellText.slice(0, 400)}`);
  const scopeId = match[2];
  const iframeSrc = match[1].replace(/&amp;/g, '&');

  // The shell response headers must name the HUB's own origin, not the box's.
  const hubNamespace = `http://127.0.0.1:${hub.port}/api/reviews/file-preview-resource/${scopeId}/`;
  const shellCsp = String(shell.headers['content-security-policy'] || '');
  assert.ok(shellCsp.includes(`frame-src ${hubNamespace}`), `the hub namespace is the policy in force: ${shellCsp}`);
  assert.ok(!shellCsp.includes(`127.0.0.1:${box.port}`), 'the box origin must never appear in the hub CSP');
  assert.equal(shell.headers['cache-control'], 'no-store');
  assert.equal(shell.headers['x-content-type-options'], 'nosniff');
  assert.equal(shell.headers['referrer-policy'], 'no-referrer');

  // The iframe src, fetched through the HUB, is the rewritten box HTML: the scoped URLs point at the
  // HUB's namespace prefix (proof the hub, not the box, is the origin the browser sees).
  const html = await rawGet(`${hub.url}${iframeSrc}`);
  assert.equal(html.status, 200, `iframe src: ${iframeSrc}`);
  const htmlText = html.body.toString('utf8');
  assert.ok(htmlText.includes(HTML_MARKER), 'the box document content crossed');
  // The document is docs/report.html, so a relative "styles/main.css" resolves against the document's
  // own directory (lib/file-preview.js scopedUrl): the scoped URL is the repo-relative resource path.
  assert.ok(htmlText.includes(`/api/reviews/file-preview-resource/${scopeId}/${CSS_REL}`),
    `resource URLs are rewritten to the hub scope prefix: ${htmlText.slice(0, 600)}`);
  assert.ok(htmlText.includes(`/api/reviews/file-preview-resource/${scopeId}/${PNG_REL}`),
    `the image URL is scoped too: ${htmlText.slice(0, 600)}`);
  assert.match(String(html.headers['content-security-policy'] || ''), /default-src 'none'/);
  assert.equal(html.headers['cache-control'], 'no-store');
  assert.equal(html.headers['x-content-type-options'], 'nosniff');
  assert.equal(html.headers['referrer-policy'], 'no-referrer');

  // A PNG and a CSS the document references, fetched through the HUB: bytes equal the files on disk.
  const png = await rawGet(`${hub.url}/api/reviews/file-preview-resource/${scopeId}/${PNG_REL}`);
  assert.equal(png.status, 200, `png: ${png.body.toString('utf8').slice(0, 200)}`);
  assert.equal(sha256(png.body), sha256(fs.readFileSync(path.join(repo, PNG_REL))), 'the PNG crosses byte-identically');
  assert.equal(png.headers['content-type'], 'image/png');
  assert.equal(png.headers['content-security-policy'],
    `default-src 'none'; style-src 'unsafe-inline' ${hubNamespace}; img-src data: ${hubNamespace}; font-src ${hubNamespace}; `
    + "script-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; media-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-same-origin");

  const css = await rawGet(`${hub.url}/api/reviews/file-preview-resource/${scopeId}/${CSS_REL}`);
  assert.equal(css.status, 200);
  assert.equal(sha256(css.body), sha256(fs.readFileSync(path.join(repo, CSS_REL))), 'the CSS crosses byte-identically');
  assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');
});

// -------------------------------------------------------------------------------------------
// Case 7 — reveal is local-only, sources is refused for a machine.
// -------------------------------------------------------------------------------------------
test('POST reveal?machine → 409 review_remote_unsupported; POST sources?machine → 400 review_route_not_forwardable', async () => {
  const reveal = await api(hub, 'POST', `/api/reviews/reveal?machine=${boxInstanceId}`, { project: repo, path: DOC_REL });
  assert.equal(reveal.status, 409, reveal.text.slice(0, 400));
  assert.equal(reveal.body.code, 'review_remote_unsupported');
  assert.equal(reveal.body.machine, boxInstanceId);

  const sources = await api(hub, 'POST', `/api/reviews/sources?machine=${boxInstanceId}`, { addRoot: repo });
  assert.equal(sources.status, 400, sources.text.slice(0, 400));
  assert.equal(sources.body.code, 'review_route_not_forwardable');
  assert.equal(sources.body.machine, boxInstanceId);
});

// -------------------------------------------------------------------------------------------
// Case 8 — the phone's send-back path for a mirror id.
//
// Before the hub ran the phone's command against its OWN sessions Map and answered a false
// `session_not_found` for a box-owned id (this test used to self-skip on exactly that answer).
// Now the hub's ONE owner-routing choke point
// (lib/phone-owner-route.js) forwards the already-authorized envelope to the box's own
// POST /api/remote/messages, so the phone's answer IS the box's, tagged `forwarded: true`.
// -------------------------------------------------------------------------------------------
test('phone send-back — the hub forwards session.send_message for the mirror id; the BOX records it', async () => {
  const PHONE_ID = 'wp4-phone-send-back-1';
  const posted = await api(hub, 'POST', '/api/remote/messages', {
    message: {
      id: PHONE_ID,
      type: 'session.send_message',
      version: 1,
      created_at: new Date().toISOString(),
      session_id: BOX_SID,
      text: 'phone send-back',
      body: { session_id: BOX_SID, text: 'phone send-back' },
    },
  });
  assert.equal(posted.status, 200, `the hub relays the box's own status: ${posted.text.slice(0, 500)}`);
  // The hub's answer is the box's answer, tagged so the phone (and this probe) can tell.
  assert.equal(posted.body.forwarded, true, `the hub's answer is the box's, tagged forwarded: ${posted.text.slice(0, 400)}`);
  assert.equal(posted.body.machine_name, 'Box', 'the answer names the machine that ran it');
  assert.equal(posted.body.ok, true, JSON.stringify(posted.body).slice(0, 400));
  assert.equal(posted.body.type, 'session.send_message');
  assert.notEqual(posted.body.error, 'session_not_found', 'a box-owned id is never answered "no longer exists"');

  // the box ran it under the HUB's peer principal, keyed by the PHONE's own message id —
  // the anchor mints nothing.
  const rows = await waitFor(() => {
    const found = receiptRows(boxDir,
      'SELECT receipt_id, namespace_hash, command_id, instance_id, action, session_id, state '
      + 'FROM ctm_remote_command_receipts WHERE command_id = ?', [PHONE_ID]);
    return found.length ? found : false;
  }, { timeoutMs: DB_WAIT_MS, intervalMs: 50, label: 'the box recorded the forwarded command' });
  assert.equal(rows.length, 1, `exactly one receipt for the phone's id: ${JSON.stringify(rows)}`);
  assert.equal(rows[0].action, 'session.send_message');
  assert.equal(rows[0].session_id, BOX_SID);
  assert.equal(rows[0].state, 'completed', 'the box completed — and receipted — the command the phone sent');
  assert.equal(rows[0].instance_id, boxInstanceId, 'the receipt is the BOX\'s own instance');
  // The namespace is the HUB's peer namespace on the box: principal ['peer', <the hub's claimed
  // `X-CTM-Sync-Peer` id>] — its configured tag, computed once in `before()`.
  assert.equal(rows[0].namespace_hash, hubPeerNamespaceHash, 'the box keyed it by the hub peer principal');

  // the anchor writes NO receipt for a routed command (the box's is authoritative).
  assert.deepEqual(receiptRows(hubDir,
    'SELECT command_id FROM ctm_remote_command_receipts WHERE command_id = ?', [PHONE_ID]), [],
    'the hub must hold no receipt for a forwarded command');

  // and the status poll follows the command to the same owner.
  const polled = await api(hub, 'GET', `/api/remote/submissions?session_id=${BOX_SID}&limit=5`);
  assert.equal(polled.status, 200, polled.text.slice(0, 400));
  assert.equal(polled.body.forwarded, true, 'the submissions read is answered by the box too');
  assert.equal(polled.body.machine_name, 'Box');
  const seen = (polled.body.submissions || []).map((row) => row.message_id);
  assert.ok(seen.length >= 1, `the box reports the submission for this session: ${polled.text.slice(0, 400)}`);
});

// -------------------------------------------------------------------------------------------
// Case 9 — the forwarded doc-open p95 on loopback. Recorded, never asserted.
// -------------------------------------------------------------------------------------------
test('p95 of 20 forwarded GET /api/reviews/document calls (loopback)', async () => {
  const latencies = [];
  for (let i = 0; i < 20; i += 1) {
    const startedAt = Date.now();
    const r = await api(hub, 'GET',
      `/api/reviews/document?path=${encodeURIComponent(DOC_REL)}&cwd=${encodeURIComponent(repo)}&sessionId=${BOX_SID}`);
    latencies.push(Date.now() - startedAt);
    assert.equal(r.status, 200, r.text.slice(0, 300));
  }
  // eslint-disable-next-line no-console
  console.log(`forwarded GET /api/reviews/document p95=${percentile(latencies, 95)}ms `
    + `p50=${percentile(latencies, 50)}ms max=${Math.max(...latencies)}ms n=${latencies.length}`);
});

// -------------------------------------------------------------------------------------------
// Case 10 — the phone's prompt-history read for a BOX-owned session.
//
// The route is the `?id=` sibling of the Conv read (lib/api/sessions/parts/02-functions.js:191):
// `serveMirrorOrLocal` asks lib/remote-machine-catalog.js for the owner, and a MISS runs the hub's
// OWN `apiSessionPrompts` in the same tick. So the observable question is not "did the hub answer"
// (both paths answer 200) but "whose projection is this" — see the two assertions below.
// -------------------------------------------------------------------------------------------
test('GET /api/session/prompts?id=<mirror> is the BOX\'s answer, not the hub-local one', async () => {
  const MARKER = 'wp6-phone-prompt-history-marker';
  // The phone's own send-back, through the hub (pattern): the BOX records it, the hub does not.
  const posted = await api(hub, 'POST', '/api/remote/messages', {
    message: {
      id: 'wp6-phone-prompt-1',
      type: 'session.send_message',
      version: 1,
      created_at: new Date().toISOString(),
      session_id: BOX_SID,
      text: MARKER,
      body: { session_id: BOX_SID, text: MARKER },
    },
  });
  assert.equal(posted.status, 200, posted.text.slice(0, 500));
  assert.equal(posted.body.forwarded, true, `the send-back is the box's: ${posted.text.slice(0, 400)}`);

  // The forwarded read itself, the same read on the box (the source of truth this case compares
  // against), and the hub-local control: an id that is neither local nor a mirror misses the
  // ownership lookup, so the hub's OWN apiSessionPrompts answers it.
  const forwarded = await api(hub, 'GET', `/api/session/prompts?id=${BOX_SID}`);
  const onBox = await api(box, 'GET', `/api/session/prompts?id=${BOX_SID}`);
  const localMiss = await api(hub, 'GET', `/api/session/prompts?id=${STRANGER_SID}`);

  // (1) WHOSE BYTES. The hub's answer for the mirror id is the BOX's own answer for the same id,
  //     field for field — the hub holds no session row for it, so this projection can only have been
  //     produced by the machine that does.
  assert.equal(forwarded.status, 200, forwarded.text.slice(0, 500));
  assert.equal(onBox.status, 200, onBox.text.slice(0, 400));
  assert.deepEqual(forwarded.body, onBox.body, 'the hub returns the box\'s own projection, verbatim');

  // (2) THE BOX'S EMPTY-BUT-VALID SHAPE (server/parts/21-api-session-2.js apiSessionPrompts: the
  //     prompt index is built from the session's message index + live stream tail, and a /bin/cat
  //     fixture session has neither — so `deferred`/`count:0` IS this route's real 200 for it).
  assert.equal(forwarded.body.sessionId, BOX_SID);
  assert.equal(forwarded.body.count, 0);
  assert.deepEqual(forwarded.body.prompts, []);
  assert.equal(forwarded.body.source, 'deferred');
  assert.equal(forwarded.body.stale, true);
  assert.equal(forwarded.body.cacheAvailable, false);
  assert.equal(forwarded.body.cacheFresh, false);
  assert.equal(forwarded.body.userPromptCount, 0);
  assert.equal(forwarded.body.promptFingerprint, '');
  assert.deepEqual(forwarded.body.sourceIds, [BOX_SID]);

  // (3) THE HUB-LOCAL CONTROL. Same route, an id the catalog claims nothing about: the hub's own
  //     handler runs and answers the SAME empty projection (the ids differ only because the caller
  //     supplied them). This is the fixture's honest limit — the two
  //     paths are not distinguishable by body for a session with no recorded prompts.
  assert.equal(localMiss.status, 200, localMiss.text.slice(0, 400));
  assert.equal(localMiss.body.sessionId, STRANGER_SID, 'the hub-local handler echoes the id it was given');
  assert.equal(localMiss.body.count, 0);
  assert.deepEqual(localMiss.body.prompts, []);
  assert.equal(localMiss.body.source, forwarded.body.source);
  // The only values that move between the two answers are the caller-supplied id — echoed as
  // `sessionId` and carried once in `sourceIds` — so masking those leaves the two bodies identical.
  const masked = (body, id) => JSON.parse(JSON.stringify(body).split(id).join('<id>'));
  assert.deepEqual(masked(localMiss.body, STRANGER_SID), masked(forwarded.body, BOX_SID),
    'a hub-local miss and the forwarded read differ in nothing but the id the caller supplied');

  // (4) Recorded, not
  //     asserted. A phone `session.send_message` is delivered to the PTY, and a /bin/cat session
  //     never produces a provider transcript, so the prompt index stays empty (measured: the marker
  //     never appears). Kept as a poll so a future fixture that DOES record one is visibly caught.
  const recorded = await waitFor(async () => {
    const again = await api(hub, 'GET', `/api/session/prompts?id=${BOX_SID}`);
    return again.status === 200 && again.text.includes(MARKER) ? true : false;
  }, { timeoutMs: PROMPT_RECORD_WAIT_MS, intervalMs: 500, label: 'the forwarded prompt list carries the phone prompt' })
    .catch(() => false);
  // eslint-disable-next-line no-console
  console.log(`the phone's own send-back appears in the forwarded prompt list: ${recorded}`);
});

// -------------------------------------------------------------------------------------------
// Case 11 — the phone's session VERBS for a mirror id.
//
// the lifecycle family (park|revive|pin|wake|attention-dismiss) is dialled to the box by
// lib/remote-machine-catalog.js forwardLifecycleRequest, whose `_relayBoxAnswer` returns the box's
// status + body VERBATIM.
//
// The queue half:
// the queue DRAFT is the serving CTM's own viewer state — no queue route is forwarded to a box — so
// the hub serves the `queue_draft_<id>` row it holds for a box-owned session. Only a DISPATCH verb
// (`start|resume|next`) on a queue this hub actually holds is refused (lib/queue-remote-guard.js),
// because that is the one pair that would mark an item sent with nothing delivered; with no hub queue
// for the id the route answers its own 404, exactly as it did before.
// -------------------------------------------------------------------------------------------
test('attention-dismiss is the BOX\'s answer; the hub serves the draft, 404s a queue-less dispatch', async () => {
  // -- the box's own status + body cross verbatim, for a session only the box has.
  const dismissed = await api(hub, 'POST', `/api/sessions/${BOX_SID}/attention-dismiss`, { dismissed: true });
  assert.equal(dismissed.status, 200, dismissed.text.slice(0, 500));
  assert.equal(dismissed.body.ok, true, JSON.stringify(dismissed.body).slice(0, 400));
  assert.equal(dismissed.body.sessionId, BOX_SID, 'the answer echoes the session id the BOX resolved');
  assert.equal(dismissed.body.dismissed, true);

  // The hub's OWN handler for the very same route: an id that is neither local nor a mirror reaches
  // it (the forwarder returns false and the local handler runs, lib/api/sessions/parts/02-functions.js).
  // Its answer is the 404 the 200 above could never have come from.
  const localMiss = await api(hub, 'POST', `/api/sessions/${STRANGER_SID}/attention-dismiss`, { dismissed: true });
  assert.equal(localMiss.status, 404, `the hub-local path answers its own 404: ${localMiss.text.slice(0, 300)}`);
  assert.equal(localMiss.body.error, 'session_not_found');

  // No hub-local write happened for the box's session: the hub's own startup_tasks row (if the hub
  // holds one at all for a mirror id) still carries no dismissal.
  const hubTasks = startupTaskRows(hubDir, BOX_SID);
  assert.ok(hubTasks.length === 0 || Number(hubTasks[0].attention_dismissed_at || 0) === 0,
    `the hub-local attention writer never ran: ${JSON.stringify(hubTasks).slice(0, 300)}`);

  // -- the hub's OWN viewer state for the box-owned id — written by the hub, served by the
  // hub, with no dial to the box and no refusal (the desktop Queue Builder's own path).
  const seededItem = { id: 'wp1-draft-item', type: 'prompt', promptId: 42, text: 'hub-side draft', status: 'pending' };
  const wrote = await api(hub, 'PUT', `/api/queue-draft/${BOX_SID}`, { items: [seededItem], mode: 'manual' });
  assert.equal(wrote.status, 200, `the hub writes its own draft row: ${wrote.status} ${wrote.text.slice(0, 400)}`);
  assert.equal(wrote.body.ok, true, JSON.stringify(wrote.body).slice(0, 300));

  const drafts = await api(hub, 'GET', `/api/queue-draft/${BOX_SID}`);
  assert.equal(drafts.status, 200, `the hub serves the row it holds for a box-owned session: ${drafts.text.slice(0, 400)}`);
  assert.deepEqual(drafts.body.items, [seededItem], 'the item the hub stored is the item the hub returns');

  // `POST /api/queues/:id/<action>` is keyed BY the session id (api-prompts.js handleQueueAction
  // resolves its queue through queueEngine, which is per-session state), so the id on the path IS the
  // mirror id. This hub holds NO queue for it, so a dispatch verb answers the route's own 404 — the
  // answer the client already recovers from; nothing was refused and nothing was sent.
  const next = await api(hub, 'POST', `/api/queues/${BOX_SID}/next`, {});
  assert.equal(next.status, 404, next.text.slice(0, 400));
  assert.equal(next.body.error, 'No queue for this session');

  // The same route on the BOX answers normally too (the id is local there), and the two hosts hold
  // INDEPENDENT draft rows: the route is never forwarded, so the item above stayed on the hub.
  const onBox = await api(box, 'GET', `/api/queue-draft/${BOX_SID}`);
  assert.equal(onBox.status, 200, `a local draft read on the owner is not refused: ${onBox.text.slice(0, 300)}`);
  assert.deepEqual(onBox.body.items, [], 'the box holds its own (empty) draft row — this route is never forwarded');
});

// -------------------------------------------------------------------------------------------
// Case 12 (end to end) — a BOX registry change reaches the hub's clients on the
// lane each surface speaks: desktops get `review-projects-updated` naming the machine
// (public/js/reviews.js refreshes only that machine), phones get the `data-changed` type they
// already handle (decision table). The hub coalesces per machine
// (lib/review-registry-push.js), so the two frames arrive together.
// -------------------------------------------------------------------------------------------
test('a BOX registry change pushes review-projects-updated to the hub desktop and data-changed to the phone', async (t) => {
  const desktop = await openHubSurfaceSocket(t, 'owner-desktop-integration');
  const mobile = await openHubSurfaceSocket(t, 'mobile');

  // A brand-new git repo UNDER THE BOX'S HOME — lib/review-sources-api.js validateReviewRoot accepts
  // it (a root under HOME) and the LOGIN SHELL of the box is the only filesystem that has it.
  const root = path.join(boxHome, 'wp6-registry-root');
  initRepo(root);
  fs.writeFileSync(path.join(root, 'README.md'), '# wp6 registry root\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'wp6 registry root');

  const startedAt = Date.now() - 1000;
  const desktopBaseline = desktop.frames.length;
  const mobileBaseline = mobile.frames.length;

  // The mutation is asked of the BOX ITSELF: /api/reviews/sources is local-only through the hub
  // (400 review_route_not_forwardable), so a box-local call with the box's own loopback auth is
  // the only shape that can move the box's registry. It answers `{sources:{roots:[…, <root>]}}`.
  //
  // `addRoot` alone now drives the push. validateReviewRoot and admission share ONE
  // classification (review-repo-admission.js `tmpOrScratchReason`), where a tmp root that CONTAINS
  // $HOME is inert — so this root (under the box's `$HOME`, which lives under the tmp root) IS
  // admitted, `discover()` reports the new path, and the registry broadcasts it. The forced
  // POST /api/reviews/refresh workaround is gone; the box's own registry event is what this case
  // proves.
  const added = await api(box, 'POST', '/api/reviews/sources', { addRoot: root });
  assert.equal(added.status, 200, added.text.slice(0, 400));
  assert.ok(JSON.stringify(added.body.sources || []).includes(root), `the box registered the new root: ${added.text.slice(0, 400)}`);

  // the desktop lane, naming the machine, generated AFTER the mutation (so a sweep that
  // happened to fire before it can never be mistaken for the push this case is about).
  const desktopFrame = await waitFor(() => desktop.frames.slice(desktopBaseline)
    .find((m) => m && m.type === 'review-projects-updated' && Number(m.generatedAt) >= startedAt) || false,
  { timeoutMs: REGISTRY_PUSH_WAIT_MS, intervalMs: 50, label: 'the hub desktop socket receives review-projects-updated' });
  assert.equal(desktopFrame.machine, boxInstanceId, 'the frame names the machine whose registry changed');

  // the phone lane — the type it already handles, and never the desktop type.
  const mobileFrame = await waitFor(() => mobile.frames.slice(mobileBaseline)
    .find((m) => m && m.type === 'data-changed' && m.resource === 'review-projects') || false,
  { timeoutMs: REGISTRY_PUSH_WAIT_MS, intervalMs: 50, label: 'the hub phone socket receives data-changed review-projects' });
  assert.equal(mobileFrame.id, boxInstanceId, 'the phone frame names the machine as the changed resource id');
  assert.equal(mobile.frames.slice(mobileBaseline).filter((m) => m && m.type === 'review-projects-updated').length, 0,
    'the desktop type never reaches a phone surface (decision table)');
});

// -------------------------------------------------------------------------------------------
// Case 6 — LAST: it stops the box, and the contract needs a live box first.
// -------------------------------------------------------------------------------------------
test('box down → 503 {code:machine_unreachable} + Retry-After: 2; the hub never serves the document locally', async () => {
  // Warm: the box answers while it is up.
  const warm = await api(hub, 'GET',
    `/api/reviews/document?path=${encodeURIComponent(DOC_REL)}&cwd=${encodeURIComponent(repo)}&machine=${boxInstanceId}`);
  assert.equal(warm.status, 200, 'the box answers while it is up');

  await box.stop();

  const down = await api(hub, 'GET',
    `/api/reviews/document?path=${encodeURIComponent(DOC_REL)}&cwd=${encodeURIComponent(repo)}&machine=${boxInstanceId}`);
  assert.equal(down.status, 503, down.text.slice(0, 500));
  assert.equal(down.body.ok, false);
  assert.equal(down.body.code, 'machine_unreachable');
  assert.equal(down.body.machine, boxInstanceId);

  const raw = await rawGet(`${hub.url}/api/reviews/document?path=${encodeURIComponent(DOC_REL)}`
    + `&cwd=${encodeURIComponent(repo)}&machine=${boxInstanceId}`);
  assert.equal(raw.status, 503);
  assert.equal(raw.headers['retry-after'], '2');
  assert.match(String(raw.headers['content-type'] || ''), /^application\/json/);

  // the hub still refuses its OWN local path for the same document — an unreachable box is never
  // papered over with hub-local bytes.
  const local = await api(hub, 'GET', `/api/reviews/document?path=${encodeURIComponent(DOC_REL)}&cwd=${encodeURIComponent(repo)}`);
  assert.equal(local.status, 403);
});

// A tiny raw GET so response HEADERS are observable (remote-pair's api() returns only body/text).
function rawGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}
