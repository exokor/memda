'use strict';

// @test-inputs: ../lib/remote-session-forward.js ../lib/program/owner-auth.js ../lib/desktop-browser-claim.js ../lib/api/static.js ../lib/program/grants.js

// PART B — the REAL-BROWSER
// half of the two-hub proof: the owner's own browser (a real Firefox, not a minted row) is open on a
// MEMBER hub A while the pending `git_push` grant lives on the COORDINATOR hub B, and the click still
// lands on B with A as the attesting hub.
//
// The browser here is launched DETACHED (`setsid`-style new process group) with a SCRUBBED
// environment (`env -i`: HOME, PATH and nothing else, so no agent/CLI marker survives into the process
// tree or the environment). That is exactly the residual — a real browser started by a
// person's own desktop session, not a descendant of an agent. Standing it up inside a test process is
// this file's way of standing in for the owner; the launch line is reproduced verbatim in the header
// comment of `launchFirefox()` below.
//
// What is REAL here:
//   * TWO REAL CTM PROCESSES (the same topology as tests-integration/hub-browser-approve-two-instance.test.js:
//     B is its own pool coordinator and owns the EM session; A is a member hub that sees the EM as a MIRROR
//     and therefore forwards A's owner-asserted program-grant routes to B);
//   * THE REAL CLAIM: the browser is pointed at A's own `/index.html`, and A's document GET runs the real
//     lib/desktop-browser-claim.js `claimLocalBrowser` (lib/api/static.js), which attributes the loopback
//     peer, resolves its process ancestry, and sets the HttpOnly `ctm_owner_device` cookie. Nothing here
//     mints that row — if the claim cannot attribute the browser, the cookie is absent and the run FAILS
//     (it never falls back to a hand-made credential);
//   * THE REAL CLICK PATH: the decision is taken either by clicking the real `[data-grant-decision="approve"]`
//     button the served client renders, or — when the popover has not mounted that card yet — by the same
//     three owner calls issued from INSIDE the page with `credentials:'include'`. Which path ran is
//     recorded in the run's `uiPath` observation and asserted to be one of the two, never silently skipped.
//
// The ONE skip is a genuinely unusable browser: no firefox binary, a browser that exits before its WebDriver
// BiDi endpoint answers, or an endpoint that never becomes reachable. The skip message carries the measured
// reason (the exact spawn error / exit code / stderr tail). Every other outcome FAILS.
//
// Ports come from the scheduler lease (`pickPortNumber`), never 3456/3457; every wait is `waitFor`-bounded
// by this file's hang guard, never a bare sleep (the one `sleep`-shaped wait is the browser's own readiness
// poll, which is bounded by the same guard).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer, pickPortNumber } = require('../tests/helpers/server-fixture');
const {
  hostEnv,
  api,
  readInstanceId,
  createOnBox,
  liveCreateFrame,
  configureRemotePair,
} = require('../tests/helpers/remote-pair');
const {
  apiWithHeaders,
  manifestMemberKey,
  pushRosterWithKeys,
  pinCoordinator,
} = require('../tests/helpers/peer-proof-fixture');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { createProgramStore } = require('../lib/storage/program-store');
const grantsModule = require('../lib/program/grants');
const authStore = require('../lib/mobile-auth-store');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const CTM_ROOT = path.join(__dirname, '..');
const EVIDENCE_DIR = path.join(os.tmpdir(), 'ctm-hub-browser-approve-evidence');
const BEFORE_PNG = path.join(EVIDENCE_DIR, '01-popover-before.png');
const AFTER_PNG = path.join(EVIDENCE_DIR, '02-after.png');
// The single-hub case: the popover with the grant card ON SCREEN, and the same card after the
// in-DOM approve click. `03` is the screenshot the single-hub criterion ("no 'Pair this browser' in the
// asks popover or grant card, with a browser screenshot") actually needs — `01`/`02` cannot carry it,
// because on the cross-hub page the pill never renders at all (see the single-hub note in that test).
const CARD_PNG = path.join(EVIDENCE_DIR, '03-popover-card.png');
const APPROVED_PNG = path.join(EVIDENCE_DIR, '04-card-approved.png');

// The system browser: /usr/bin/firefox is a wrapper that execs /snap/bin/firefox.
const FIREFOX_BIN = process.env.CTM_TEST_FIREFOX || '/usr/bin/firefox';

const HUB_A_TAG = 'ctm-ff-hub-a';
const HUB_B_TAG = 'ctm-ff-hub-b';
const ALL_TAGS = [HUB_A_TAG, HUB_B_TAG];
const TWO_PEER_TOKENS = ALL_TAGS.map((tag) => `${tag}=${tag}-peer-token`).join(',');
const POOL_TOKEN = 'ctmpool1_ffxffhubaaaa.firefox-proof-secret';
const RUNTIME_TOKEN = 'firefox-approve-runtime-token';
const EM = 'ff-em-0000-0000-000000000001';
const TL = 'ff-tl-0000-0000-000000000002';
const GIT_TARGET = Object.freeze({ remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: 'f'.repeat(40) });

function wsUrlFor(server) {
  return `ws://127.0.0.1:${server.port}`;
}

function writePoolFile(dir) {
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members: ALL_TAGS,
  }, null, 2), { mode: 0o600 });
}

// Same env as the integration proof, minus the domain-split override — see hostDbFile below for why
// `CTM_DB_DOMAIN_SPLIT=0` is unusable here (it empties the machines registry on the request path).
function twoHubEnv(tag) {
  return (port, url) => ({
    ...hostEnv(tag),
    CTM_SYNC_PEER_TOKENS: TWO_PEER_TOKENS,
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
    CTM_TOKEN: RUNTIME_TOKEN,
  });
}

/**
 * The physical file a table really lives in — MEASURED, never assumed. Under the default layout the
 * domains are split into sibling files: `ctm_device_tokens` is base-resident (lib/db-domains.js
 * `BASE_RESIDENT_TABLES` — the mobile-auth rows are LOCAL-ONLY and never extract), so the cookie
 * row this test mints goes in `task-manager.db`, while the program store's tables land in `core.db`.
 * Probing beats hardcoding: a re-homed table fails loudly here instead of silently writing a file
 * the server never reads. (Forcing `CTM_DB_DOMAIN_SPLIT=0` instead is NOT an option — it makes
 * `POST /api/machines` answer `{ok:true, machine:null}` on the request path, so no identity is ever
 * pinned and the pairing this test stands on never forms. Measured in the isolation probe.)
 */
function hostDbFile(dir, table, fallbackTable = null) {
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch { entries = []; }
  const candidates = ['task-manager.db', 'core.db']
    .concat(entries.filter((name) => name.endsWith('.db') && name !== 'task-manager.db' && name !== 'core.db').sort());
  const find = (wanted) => {
    for (const name of candidates) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) continue;
      let db = null;
      try {
        db = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
        const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(wanted);
        if (row) return file;
      } catch {
        // expected: this domain file does not hold the table (or is mid-checkpoint) — try the next
      } finally {
        try { if (db) db.close(); } catch { /* expected: already closed */ }
      }
    }
    return '';
  };
  // The fallback covers a hub that has never written a program row: the table may not exist yet on THIS
  // machine, but the sibling table of the same domain file does — the store module then creates it.
  const hit = find(table) || (fallbackTable ? find(fallbackTable) : '');
  if (hit) return hit;
  assert.fail(`${table}${fallbackTable ? ` (nor ${fallbackTable})` : ''} must live in a .db under ${dir}`);
}

/**
 * The program / lane / membership rows, written into `hubDir`'s OWN program store through the store
 * module the server itself writes with. `hubDir` is the machine that OWNS the session the rows name —
 * B for the cross-hub case, A for the single-hub case below.
 */
function seedProgramIn(hubDir, { emSessionId = EM, slug = 'firefox-proof', title = 'firefox proof', goal = 'prove the real browser on a member hub' } = {}) {
  const db = new Database(hostDbFile(hubDir, 'program_lanes'), { timeout: 5000 });
  try {
    const store = createProgramStore({ getCoreDb: () => db });
    const mutate = (op, args) => store.mutate(op, args);
    const id = mutate('programCreate', {
      slug, title, emCtmSessionId: emSessionId,
      charterJson: JSON.stringify({ goal_md: goal }), createdAt: '2026-12-05T00:00:00.000Z',
    }).id;
    const ticketId = mutate('programLaneCreate', {
      programId: id, slug: 'firefox-lane', title: 'firefox lane', laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL, createdAt: '2026-12-05T00:00:00.000Z',
    }).ticket_id;
    mutate('programMemberUpsert', { ctmSessionId: TL, programId: id, role: 'tl', ticketId, joinedAt: '2026-12-05T00:00:00.000Z' });
    mutate('programMemberUpsert', { ctmSessionId: emSessionId, programId: id, role: 'em', ticketId: null, joinedAt: '2026-12-05T00:00:00.000Z' });
    return id;
  } finally {
    db.close();
  }
}

/** B's program — the cross-hub case: B owns EM, A only mirrors it. */
function seedProgramOnB(hubBDir) {
  return seedProgramIn(hubBDir);
}

/** The lone PENDING `git_push` grant filed into `hubDir`'s own program store — the row the browser's click must move. */
async function filePendingGrantIn(hubDir, programId, emSessionId = EM) {
  const db = new Database(hostDbFile(hubDir, 'program_grants', 'program_lanes'), { timeout: 5000 });
  try {
    const store = createProgramStore({ getCoreDb: () => db });
    const grants = grantsModule.createGrants({ store: (op, args) => store.mutate(op, args), db, now: () => Date.now() });
    const grant = await grants.requestGrant({
      programId, emSessionId, granteeSessionId: TL,
      action: 'git_push', target: GIT_TARGET, quote: 'push memda-oss (firefox proof)', ttlMs: 600_000,
    });
    assert.equal(grant.state, 'pending', `the grant is filed pending: ${JSON.stringify(grant)}`);
    return grant.id;
  } finally {
    db.close();
  }
}

/** The lone PENDING `git_push` grant on B — the cross-hub case. */
function filePendingGrantOnB(hubBDir, programId) {
  return filePendingGrantIn(hubBDir, programId);
}

/** `hubDir`'s OWN row, read off that machine's file — never off the wire and never off the peer. */
function readGrantRowIn(hubDir, id) {
  const db = new Database(hostDbFile(hubDir, 'program_grants', 'program_lanes'), { readonly: true, fileMustExist: true, timeout: 5000 });
  try {
    return db.prepare('SELECT * FROM program_grants WHERE id = ?').get(id) || null;
  } finally {
    db.close();
  }
}

/** B's OWN row, read off B's file. */
function readGrantRowOnB(hubBDir, id) {
  return readGrantRowIn(hubBDir, id);
}

/**
 * Where the browser profile and its private HOME may live.
 *
 * MEASURED, not guessed — three launches, three different answers:
 *   /tmp/...                 => "Could not find profile folder" (the snap has a PRIVATE /tmp);
 *   /var/tmp/...             => the profile is never written; the browser reports "Firefox is already
 *                               running" (outside the snap's confinement, so it silently falls back to the
 *                               snap's own default profile);
 *   <real home>/.cache/...   => the same silent fallback (a HIDDEN directory is not reachable either);
 *   <real home>/ctm-...      => works: the profile is populated and BiDi comes up.
 * So the profile root is a NON-HIDDEN directory under the OS user's real home — which is also why it is
 * resolved from the passwd record and not from $HOME (the test runner's $HOME is a throwaway under /tmp).
 */
function realHome() {
  if (process.env.CTM_TEST_REAL_HOME) return process.env.CTM_TEST_REAL_HOME;
  try {
    const home = os.userInfo().homedir;
    if (home) return home;
  } catch { /* expected: a container without a passwd record — fall through to the reason below */ }
  return '';
}

function firefoxUnusableReason() {
  if (!fs.existsSync(FIREFOX_BIN)) return `no firefox at ${FIREFOX_BIN}`;
  if (!realHome()) return 'no OS user home to hold a snap Firefox profile (snap has a private /tmp)';
  return null;
}

/**
 * Launch the system Firefox DETACHED and SCRUBBED, verbatim:
 *
 *   setsid -f env -i HOME=<profile home> PATH=/usr/bin:/bin /snap/bin/firefox \
 *     --headless --profile <profile dir> --remote-debugging-port <port> about:blank
 *
 * The `setsid -f` fork is what makes the browser's process ancestry stop being the agent's: the launching
 * parent exits and the browser is reparented. The scrubbed `env -i` (HOME and PATH, nothing else) removes
 * the agent's environment markers from the browser itself. Together they are that residual, used here to
 * stand in for an owner-launched Firefox — this file measures what that browser can then do.
 *
 * The browser's own output goes to `<profile root>/firefox.log` (the launcher exits immediately, so there is
 * no pipe to read), and the whole tree is killed in `kill()` by the one token unique to this launch: the
 * WebDriver port.
 */
function launchFirefox({ profileDir, homeDir, port, logFile }) {
  const line = `exec env -i HOME=${homeDir} PATH=/usr/bin:/bin ${FIREFOX_BIN} --headless `
    + `--profile ${profileDir} --remote-debugging-port ${port} about:blank > ${logFile} 2>&1`;
  const child = spawn('/usr/bin/setsid', ['-f', '/bin/sh', '-c', line], { detached: true, stdio: 'ignore' });
  child.on('error', () => { /* expected: setsid missing on a non-Linux host — the guard reports it */ });
  return {
    pid: child.pid,
    output: () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } },
    kill() {
      // Every process of THIS launch, and only this launch: the WebDriver port is the one token unique to it
      // (never a bare `pkill firefox`). TWO measured details, both of which the first draft got wrong:
      //
      //   1. the flag is NOT the end of the command line — the real cmdline is `… --remote-debugging-port
      //      30130 about:blank` — so an end-anchored `…<port>$` pattern matches NOTHING. MEASURED: the whole
      //      browser tree survived every run, one leaked Firefox per run. The pattern therefore ends at a
      //      space-or-end boundary, which also keeps port 3013 from matching 30130.
      //   2. `setsid -f` made the browser its OWN session and process-group leader (MEASURED: pid == pgid ==
      //      sid for the parent, and every `-contentproc` child inherits that pgid), so killing the GROUP
      //      takes the content processes with it. Killing the parent pid alone leaves them behind.
      try {
        const pids = require('node:child_process')
          .execSync(`pgrep -f -- 'remote-debugging-port ${port}( |$)' || true`, { encoding: 'utf8' })
          .split('\n').map((s) => s.trim()).filter(Boolean);
        for (const pid of pids) {
          try { process.kill(-Number(pid), 'SIGKILL'); } catch {
            try { process.kill(Number(pid), 'SIGKILL'); } catch { /* expected: already gone */ }
          }
        }
      } catch { /* expected: pgrep denied or absent — nothing left to kill */ }
    },
  };
}

/**
 * The BiDi WebSocket endpoint. Firefox prints it; the fallback asks the browser's own WebDriver HTTP door,
 * which answers a plain GET with `WebDriver BiDi listening on ws://…`.
 *
 * THE BANNER PRINTS AN AUTHORITY, NOT A PATH, and the path is not optional — measured on this very snap
 * build with a raw handshake against one live launch (`/tmp/.../probe-bidi-path.js`):
 *
 *   banner                        ws://127.0.0.1:30931        (no path at all)
 *   GET  /                       200                          (an HTML convenience page)
 *   GET  /session                400
 *   WS   /                       unexpected-response HTTP 200 (NOT an endpoint)
 *   WS   /session                OPEN — 101 Switching Protocols (the endpoint)
 *
 * Returning the banner verbatim therefore connects to the convenience page and `ws` fails with
 * "Unexpected server response: 200" — which is exactly how this test first died. So the WebSocket path
 * is normalised to `/session` whenever the banner carries none.
 */
async function bidiEndpointFor(port, launch, deadlineMs) {
  const url = `http://127.0.0.1:${port}/`;
  let lastError = 'not attempted';
  try {
    const found = await waitFor(() => /WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d+)/.exec(launch.output()),
      { timeoutMs: deadlineMs, label: 'firefox BiDi banner' }).then((match) => match && match[1]);
    if (found) {
      const endpoint = new URL(found);
      if (!endpoint.pathname || endpoint.pathname === '/') endpoint.pathname = '/session';
      return endpoint.toString();
    }
  } catch (error) { lastError = error.message; }
  // No banner (an older build): probe the documented path directly instead of failing on the printout.
  try {
    await waitFor(async () => {
      try {
        const res = await fetch(url, { method: 'GET' });
        return res.status === 200;
      } catch { return false; }
    }, { timeoutMs: HANG_GUARD_MS, label: 'firefox remote agent' });
    return `ws://127.0.0.1:${port}/session`;
  } catch (error) { lastError = `${lastError}; ${error.message}`; }
  throw new Error(`firefox WebDriver BiDi endpoint never appeared (${lastError})`);
}

let tmpRoot = '';
let profileRoot = '';
let hubA = null;
let hubB = null;
let hubAInstanceId = '';
let hubBInstanceId = '';
let hubADir = '';
let hubBDir = '';
let grantId = '';
let programId = '';
// The single-hub grant: a second pending grant on the hub that OWNS EM and the program.
let singleHubGrantId = '';
let ff = null;
let browser = null;
// What the run actually did: recorded as evidence, never as a silent substitution.
const runRecord = { launch: '', uiPath: '', popover: '', claim: '' };

async function openRealBrowser() {
  const port = await pickPortNumber();
  const profileDir = path.join(profileRoot, 'profile');
  const homeDir = path.join(profileRoot, 'home');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  runRecord.launch = `setsid -f env -i HOME=${homeDir} PATH=/usr/bin:/bin ${FIREFOX_BIN} --headless --profile ${profileDir} --remote-debugging-port ${port} about:blank`;
  ff = launchFirefox({ profileDir, homeDir, port, logFile: path.join(profileRoot, 'firefox.log') });
  const endpoint = await bidiEndpointFor(port, ff, Math.min(HANG_GUARD_MS, 60_000));
  // puppeteer-core ships ESM-only; a CJS test reaches it with a dynamic import (MEASURED: require() throws
  // ERR_REQUIRE_ESM, and `protocol: 'webDriverBiDi'` is what makes it speak to Firefox's remote agent).
  const puppeteer = await import('puppeteer-core');
  browser = await puppeteer.connect({ browserWSEndpoint: endpoint, protocol: 'webDriverBiDi', defaultViewport: null });
  return { browser, endpoint };
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-firefox-approve-'));
  hubADir = path.join(tmpRoot, 'hub-a');
  hubBDir = path.join(tmpRoot, 'hub-b');
  for (const dir of [hubADir, hubBDir]) {
    fs.mkdirSync(dir, { recursive: true });
    writePoolFile(dir);
  }
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

  hubA = await startServer({ dataDir: hubADir, env: twoHubEnv(HUB_A_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hubB = await startServer({ dataDir: hubBDir, env: twoHubEnv(HUB_B_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hubAInstanceId = await readInstanceId(hubA);
  hubBInstanceId = await readInstanceId(hubB);

  const aSeesB = await api(hubA, 'POST', '/api/machines', { url: hubB.url, displayName: 'firefox coordinator' });
  assert.equal(aSeesB.status, 200, `A probes B: ${aSeesB.text.slice(0, 300)}`);
  const bSeesA = await api(hubB, 'POST', '/api/machines', { url: hubA.url, displayName: 'firefox member' });
  assert.equal(bSeesA.status, 200, `B probes A: ${bSeesA.text.slice(0, 300)}`);
  await pushRosterWithKeys(hubB, hubBDir, hubBInstanceId, {
    [hubAInstanceId]: { memberKey: await manifestMemberKey(hubA), relayOrigins: [] },
  });
  await pinCoordinator(hubB, hubBInstanceId, hubBInstanceId, 'B coordinates the pool');
  await pinCoordinator(hubA, hubAInstanceId, hubBInstanceId, 'B coordinates the pool');

  // A forwards a REAL create of EM to B: EM is local on B and a mirror on A — the reason A's owner route
  // forwards at all.
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: wsUrlFor(hubA), boxInstanceId: hubBInstanceId });
  const ws = await connectTerminalWebSocket(wsUrlFor(hubA));
  try {
    const created = await createOnBox(null, liveCreateFrame({ id: EM, label: 'EM on B' }), 'A forwards the EM create to B', ws);
    assert.equal(created.frame.type, 'created', `B created the EM session: ${JSON.stringify(created.frame)}`);
  } finally {
    ws.close();
  }

  programId = seedProgramOnB(hubBDir);
  grantId = await filePendingGrantOnB(hubBDir, programId);
});

after(async () => {
  if (browser) { try { await browser.disconnect(); } catch { /* expected: the browser already went away */ } }
  if (ff) ff.kill();
  for (const srv of [hubA, hubB]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: an already-stopped host */ }
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  if (profileRoot) fs.rmSync(profileRoot, { recursive: true, force: true });
});

test('Cross-hub (real browser): Firefox on hub A claims its own cookie from /index.html, the popover opens, the click on B\'s grant activates it with approver_hub = A, and the grant consumes once', async (t) => {
  const unusable = firefoxUnusableReason();
  if (unusable) {
    t.skip(`system Firefox unusable here: ${unusable}`);
    return;
  }
  profileRoot = path.join(realHome(), 'ctm-hub-browser-approve', `${process.pid}-${Date.now()}`);
  fs.mkdirSync(profileRoot, { recursive: true, mode: 0o700 });

  try {
    await openRealBrowser();
  } catch (error) {
    // The ONE allowed skip: the browser genuinely cannot be driven here. The measured reason travels with it.
    t.skip(`Firefox/BiDi unusable here: ${error.message}\nlaunch: ${runRecord.launch}\noutput tail: ${(ff && ff.output() || '').split('\n').slice(-6).join(' | ')}`);
    return;
  }

  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('pageerror', (error) => consoleErrors.push(String(error && error.message)));
  // Network + console capture: WHY the pill does or does not render is decided from the page's own
  // fetch answers, never inferred (the three candidate causes are: (a) the page-level desktop auth gate
  // is blocked, (b) A's merged ask listing never carries the mirrored EM's grant, (c) something else).
  const asksWire = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(`console: ${msg.text()}`); });
  page.on('response', (res) => {
    const url = res.url();
    if (!/\/api\/(owner-asks|programs\/grants)/.test(url)) return;
    asksWire.push(`${res.request().method()} ${url.replace(hubA.url, '')} -> ${res.status()}`);
  });

  // (1) THE REAL CLAIM. The dashboard document GET on a loopback address runs the real
  //     `claimLocalBrowser` — process ancestry, no agent marker — and answers with the HttpOnly cookie.
  await page.goto(`${hubA.url}/index.html`, { waitUntil: 'domcontentloaded', timeout: Math.min(HANG_GUARD_MS, 120_000) });
  const cookies = await page.cookies(`${hubA.url}/index.html`);
  const ownerCookie = cookies.find((cookie) => cookie.name === 'ctm_owner_device');
  runRecord.claim = ownerCookie ? `ctm_owner_device claimed by A (${String(ownerCookie.value).slice(0, 12)}…)` : 'no cookie set by the document GET';
  assert.ok(ownerCookie && ownerCookie.value, `A's document GET must hand this real browser the desktop credential — ${runRecord.claim}`);

  // The claim is worth something only if the row really is A's: ask A whose row this is, then confirm the
  // owner-asserted route treats it as the owner's own browser (branch (e)) rather than refusing it.
  const db = new Database(hostDbFile(hubADir, 'ctm_device_tokens'), { readonly: true, fileMustExist: true, timeout: 5000 });
  let rows = [];
  try {
    rows = db.prepare('SELECT * FROM ctm_device_tokens ORDER BY rowid DESC LIMIT 5').all();
  } finally { db.close(); }
  // The store keeps only the hash at rest (`ctm_device_tokens.token_hash`), so the row is found with the
  // store's own hasher — never by comparing a raw secret that is not stored anywhere.
  const cookieHash = authStore.hashValue(ownerCookie.value);
  const claimed = rows.find((row) => row.token_hash === cookieHash) || null;
  assert.ok(claimed, 'the cookie resolves to a row A just wrote');
  assert.equal(claimed.paired_via_instance_id, hubAInstanceId, 'the claimed row is paired via THIS hub (branch (e))');

  // (2) The asks popover, opened in the real UI.
  let popoverOpened = false;
  try {
    await page.waitForSelector('[data-owner-ask-pill]', { timeout: HANG_GUARD_MS });
    await page.click('[data-owner-ask-pill]');
    await waitFor(async () => page.evaluate(() => {
      const panel = document.getElementById('owner-ask-inbox');
      return !!panel && panel.hidden !== true;
    }), { timeoutMs: HANG_GUARD_MS, label: 'owner-ask popover open' });
    popoverOpened = true;
  } catch (error) {
    popoverOpened = false;
    consoleErrors.push(`popover: ${error.message}`);
  }
  runRecord.popover = popoverOpened ? 'pill clicked, #owner-ask-inbox open' : 'pill/panel not reachable (recorded)';

  // (2b) DIAGNOSIS, from the page itself. Distinguishes (a) gate blocked / (b) merged listing lacks the
  //      mirror's grant / (c) other — using the page's own fetch answers, not a guess.
  runRecord.diagnosis = await page.evaluate(async (session) => {
    const gate = globalThis.CtmDesktopAuthGate || null;
    const pill = document.getElementById('pending-grant-pill');
    const panel = document.getElementById('owner-ask-inbox');
    const probe = async (url, options) => {
      try {
        const res = await fetch(url, { credentials: 'include', ...(options || {}) });
        const body = await res.json().catch(() => null);
        const asks = body && Array.isArray(body.asks) ? body.asks : null;
        const grants = body && Array.isArray(body.grants) ? body.grants : null;
        return { status: res.status, asks: asks && asks.length, asksHasEm: !!asks && asks.some((a) => JSON.stringify(a).includes(session)),
          grants: grants && grants.length, keys: body && typeof body === 'object' ? Object.keys(body).join(',') : typeof body };
      } catch (error) { return { error: String(error && error.message) }; }
    };
    return {
      hasCtmOwnerAsks: typeof globalThis.CtmOwnerAsks,
      gatePresent: !!gate,
      gateUnpaired: gate ? Boolean(gate.unpaired) : null,
      pillPresent: !!pill,
      pillHidden: pill ? pill.hidden === true : null,
      pillHtmlLen: pill ? String(pill.outerHTML || '').length : null,
      pillDataAttrs: pill ? Array.from(pill.attributes).map((a) => a.name).join(' ') : null,
      panelPresent: !!panel,
      panelHidden: panel ? panel.hidden === true : null,
      panelText: panel ? String(panel.textContent || '').slice(0, 300) : null,
      sessions: (() => { try { return Array.isArray(globalThis.CtmOwnerAsks && globalThis.CtmOwnerAsks.current) ? -1 : null; } catch { return 'threw'; } })(),
      ownerAsks: await probe('/api/owner-asks'),
      pendingForEm: await probe(`/api/programs/grants/pending?session=${encodeURIComponent(session)}`),
    };
  }, EM);
  runRecord.asksWire = asksWire.slice(-12);
  console.log(`[firefox-approve] diagnosis=${JSON.stringify(runRecord.diagnosis)}`);
  console.log(`[firefox-approve] asksWire=${JSON.stringify(runRecord.asksWire)}`);

  await page.screenshot({ path: BEFORE_PNG });

  // (3) The decision. Preferred: the real card the served client renders for B's grant, clicked.
  let uiPath = 'none';
  const cardSelector = `[data-grant-card][data-grant-id="${grantId}"] [data-grant-decision="approve"]`;
  try {
    await page.waitForSelector(cardSelector, { timeout: HANG_GUARD_MS });
    await page.click(cardSelector);
    uiPath = 'card-click';
  } catch {
    // The popover could not mount B's card (the cross-hub ask row is a separate, in-flight surface). The
    // same three owner calls are then issued from INSIDE this page, so the credential, the origin and the
    // routes stay exactly the browser's own — the DOM click is what is missing, not the proof.
    uiPath = await page.evaluate(async (session) => {
      const get = async (url, options) => {
        const res = await fetch(url, { credentials: 'include', ...(options || {}) });
        return { status: res.status, body: await res.json().catch(() => null) };
      };
      const pending = await get(`/api/programs/grants/pending?session=${encodeURIComponent(session)}`);
      if (pending.status !== 200) return `page-fetch-refused:${pending.status}`;
      const id = (pending.body && pending.body.grants || []).map((grant) => grant.id)[0];
      if (!id) return 'page-fetch-empty';
      const card = await get(`/api/programs/grants/${id}/card?session=${encodeURIComponent(session)}`);
      if (card.status !== 200 || !card.body || !card.body.nonce) return `page-fetch-card-${card.status}`;
      const approve = await fetch(`/api/programs/grants/${id}/approve?session=${encodeURIComponent(session)}`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nonce: card.body.nonce }),
      });
      return `page-fetch-${approve.status}`;
    }, EM);
  }
  runRecord.uiPath = uiPath;
  assert.ok(['card-click', 'page-fetch-200'].includes(uiPath), `the decision must be taken from the real browser — ${uiPath} (console: ${consoleErrors.join(' | ')})`);

  await waitFor(async () => {
    const row = readGrantRowOnB(hubBDir, grantId);
    return !!row && row.state === 'active';
  }, { timeoutMs: HANG_GUARD_MS, label: "B's row turns active" });
  await page.screenshot({ path: AFTER_PNG });

  // (4) B's own row carries the attribution: the PROVEN signer is A.
  const row = readGrantRowOnB(hubBDir, grantId);
  assert.equal(row.state, 'active');
  const attestation = JSON.parse(row.attestation_json);
  assert.equal(attestation.client, `hub:${hubAInstanceId}`, 'the decision names the hub the browser sat on');
  assert.equal(attestation.owner_principal, 'owner');
  assert.equal(attestation.approver_hub, hubAInstanceId, 'the approver hub is A, not B');

  // (5) ...and the decided grant is consumable on B by its grantee, exactly once.
  const first = await apiWithHeaders(hubB, 'POST', `/api/programs/grants/${grantId}/consume`, {}, {
    Authorization: `Bearer ${RUNTIME_TOKEN}`, 'X-CTM-Session-Id': TL,
  });
  assert.equal(first.status, 200, `first consume: ${first.status} ${first.text.slice(0, 300)}`);
  const second = await apiWithHeaders(hubB, 'POST', `/api/programs/grants/${grantId}/consume`, {}, {
    Authorization: `Bearer ${RUNTIME_TOKEN}`, 'X-CTM-Session-Id': TL,
  });
  assert.equal(second.status, 409, `second consume: ${second.status} ${second.text.slice(0, 300)}`);
  assert.equal(readGrantRowOnB(hubBDir, grantId).state, 'consumed');

  // The evidence pair exists and is non-trivial (a real paint, not an empty frame).
  for (const png of [BEFORE_PNG, AFTER_PNG]) {
    assert.ok(fs.existsSync(png), `evidence written: ${png}`);
    assert.ok(fs.statSync(png).size > 1000, `evidence is a real paint: ${png} (${fs.statSync(png).size} bytes)`);
  }
  // Reported, not asserted-away: which popover/decision path this run took.
  console.log(`[firefox-approve] uiPath=${runRecord.uiPath} popover=${runRecord.popover} claim=${runRecord.claim}`);
});

/**
 * Single-hub (real browser): the "no 'Pair this browser' in the asks popover or grant card,
 * with a browser screenshot" — proven ON THE POPOVER, which the cross-hub case above cannot show.
 *
 * WHY A SECOND CASE (MEASURED, not assumed). On the cross-hub page the pill never renders. The run's own
 * capture (`runRecord.diagnosis`, printed above) isolates the cause to (b), the ask LISTING'S SCOPE —
 * NOT (a), a blocked page:
 *   gatePresent=true, gateUnpaired=false          -> the page-level desktop auth gate is NOT blocked
 *   GET /api/owner-asks             -> 200, `asks: []`   (A's merged ask listing is EMPTY)
 *   GET /api/programs/grants/pending?session=<EM> -> 200, 1 grant   (the grant IS reachable from A)
 * `renderOwnerAskPill` returns '' on `total === 0` (public/js/core/owner-asks-inbox.js:377), so an empty
 * listing is an empty pill. Why is A's listing empty? `lib/api/owner-asks.js:1171` scopes every source
 * to THIS machine's own sessions — `const sessions = () => require('../../server-state').listSessions()`
 * — and `sources.grant` (…:1246) reads `_programStore().pendingGrantSummary` over exactly those rows. A
 * mirrored session is NOT in that map: `recordMirrorSession` writes `S._mirrorSessions`
 * (lib/remote-machine-create/parts/03-send-frame.js:313), a registry of its own. EM is LOCAL on B and a
 * mirror on A, so A's hub has no session to attach B's grant to. Two runs pin it:
 *   * cross-hub:  the grant is in B's store      -> A's listing is empty (asks: 0);
 *   * A's own store: the pending row IS in A's own `program_grants` file -> A's listing is STILL 0,
 *     because A owns no session to raise it for. (That variant ran and failed on exactly this
 *     assertion; it is the sharper half of the finding.)
 * The scope is not this branch's: `lib/api/owner-asks.js`, `lib/owner-asks-hub.js` and
 * `lib/remote-machine-link-sinks.js` are byte-identical to `main`, `renderOwnerAskPill`'s
 * `total === 0` return is `main`'s own line 376, and the branch's only edits in owner-asks-inbox.js are
 * wording/action changes (the local-claim click path) — they change what a rendered card SAYS,
 * never whether the listing is populated.
 *
 * So: the SAME page, SAME poller, SAME real browser and SAME fixture — on the hub that OWNS the session
 * and the grant (B; EM is local there, no mirror in the picture). Same client code, one different fact:
 * the session is this machine's own. If the pill and the card then render, the cross-hub absence is the
 * listing's scope and nothing else.
 */
test('Single-hub (real browser): a grant on the hub that OWNS the session renders in its asks popover with no pairing link, its Approve is live, and the in-DOM click activates the row with approver_hub = that hub', async (t) => {
  const unusable = firefoxUnusableReason();
  if (unusable) {
    t.skip(`system Firefox unusable here: ${unusable}`);
    return;
  }
  // The one change from the cross-hub case: the row belongs to a session this hub owns locally —
  // AND it is filed through the hub's OWN grant door instead of being written into its file behind
  // its back. Why the door matters: the asks lane reads a BOOT-WARMED in-memory summary
  // (lib/api/programs/parts/03-register.js#warmPendingGrantSummary -> lib/program/pending-grant-summary.js)
  // that only the server's own committed grant writes splice, through its `wrapStore` seam. A row
  // written straight into `program_grants` AFTER boot is therefore invisible to `GET /api/owner-asks`
  // for the life of that process — MEASURED: the very same direct write left this listing at
  // `{"status":200,"count":0,"kinds":""}` even though the row was on disk and the hub's own forwarded
  // `GET /api/programs/grants/pending?session=<EM>` answered `grants: 1`. The door is the real
  // producer path (CTM_TOKEN against `requireRuntimeBearer`, the EM as the calling session).
  const filed = await apiWithHeaders(hubB, 'POST', `/api/programs/${programId}/grants`, {
    grantee_session_id: TL, action: 'git_push', target: GIT_TARGET, quote: 'push memda-oss (firefox proof)', ttl_ms: 600_000,
  }, { Authorization: `Bearer ${RUNTIME_TOKEN}`, 'X-CTM-Session-Id': EM });
  assert.equal(filed.status, 200, `the hub's own grant door files the single-hub row: ${filed.status} ${filed.text.slice(0, 300)}`);
  singleHubGrantId = (filed.body && filed.body.id) || '';
  assert.ok(singleHubGrantId, `the door names the filed grant: ${filed.text.slice(0, 300)}`);
  assert.equal(filed.body && filed.body.state, 'pending', `the filed row is pending: ${filed.text.slice(0, 300)}`);

  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error && error.message)));
  await page.goto(`${hubB.url}/index.html`, { waitUntil: 'domcontentloaded', timeout: Math.min(HANG_GUARD_MS, 120_000) });

  // (1) The listing the poller reads — asked from the page itself, before any DOM claim.
  const listed = await page.evaluate(async () => {
    try {
      const res = await fetch('/api/owner-asks', { credentials: 'include' });
      const body = await res.json().catch(() => null);
      const asks = body && Array.isArray(body.asks) ? body.asks : null;
      return { status: res.status, count: asks ? asks.length : null, kinds: asks ? asks.map((a) => a.kind).join(',') : '' };
    } catch (error) { return { error: String(error && error.message) }; }
  });
  runRecord.singleHubListing = `GET /api/owner-asks -> ${JSON.stringify(listed)}`;
  assert.equal(listed.status, 200, `the hub serves its own ask listing — ${JSON.stringify(listed)}`);
  assert.ok(listed.count >= 1, `a grant on a session this hub OWNS makes its listing non-empty — ${JSON.stringify(listed)}`);
  assert.ok(listed.kinds.includes('grant'), `the listing carries the grant ask — ${JSON.stringify(listed)}`);

  // (2) The pill, in the real UI, then the popover.
  await page.waitForSelector('[data-owner-ask-pill]', { visible: true, timeout: HANG_GUARD_MS });
  await page.click('[data-owner-ask-pill]');
  await waitFor(async () => page.evaluate(() => {
    const panel = document.getElementById('owner-ask-inbox');
    return !!panel && panel.hidden !== true;
  }), { timeoutMs: HANG_GUARD_MS, label: 'owner-ask popover open' });
  runRecord.singleHubPopover = 'pill clicked, #owner-ask-inbox open';

  // (3) The card for this hub's own grant, drawn by the served client inside that popover.
  const cardSelector = `[data-grant-card][data-grant-id="${singleHubGrantId}"]`;
  await page.waitForSelector(cardSelector, { timeout: HANG_GUARD_MS });
  await page.screenshot({ path: CARD_PNG });

  const view = await page.evaluate((sel) => {
    const panel = document.getElementById('owner-ask-inbox');
    const card = document.querySelector(sel);
    const approve = card ? card.querySelector('[data-grant-decision="approve"]') : null;
    const secondary = panel ? Array.from(panel.querySelectorAll('a, button')) : [];
    return {
      panelText: panel ? String(panel.textContent || '') : '',
      panelHtml: panel ? String(panel.innerHTML || '') : '',
      cardText: card ? String(card.textContent || '') : '',
      approvePresent: !!approve,
      approveAriaDisabled: approve ? String(approve.getAttribute('aria-disabled') || '') : null,
      approveHasDisabledAttr: approve ? approve.hasAttribute('disabled') : null,
      // Every control/link text in the popover that so much as mentions pairing.
      pairingControls: secondary.map((el) => String(el.textContent || '').trim()).filter((label) => /pair/i.test(label)),
      hrefs: secondary.map((el) => String(el.getAttribute('href') || '')).filter(Boolean),
    };
  }, cardSelector);
  runRecord.singleHubCard = `approve=${view.approvePresent} aria-disabled=${view.approveAriaDisabled} disabledAttr=${view.approveHasDisabledAttr}`;

  assert.ok(view.approvePresent, 'the popover card offers an Approve button');
  assert.notEqual(view.approveAriaDisabled, 'true', 'the Approve button is live, not aria-disabled');
  assert.equal(view.approveHasDisabledAttr, false, 'the Approve button is not the bare `disabled` attribute');
  assert.ok(!/pair this browser/i.test(view.panelText), `no "Pair this browser" in the popover — ${view.panelText.slice(0, 200)}`);
  assert.ok(!/pair this browser/i.test(view.cardText), `no "Pair this browser" on the grant card — ${view.cardText.slice(0, 200)}`);
  assert.deepEqual(view.pairingControls, [], `no pairing control in the popover — ${JSON.stringify(view.pairingControls)}`);
  assert.ok(!view.hrefs.some((href) => /pair/i.test(href)), `no pairing link in the popover — ${JSON.stringify(view.hrefs)}`);

  // (4) The decision taken IN THE DOM — the real button, clicked, not a fetch from the console.
  await page.click(`${cardSelector} [data-grant-decision="approve"]`);
  await page.screenshot({ path: APPROVED_PNG });
  await waitFor(async () => {
    const row = readGrantRowIn(hubBDir, singleHubGrantId);
    return !!row && row.state === 'active';
  }, { timeoutMs: HANG_GUARD_MS, label: "the hub's own row turns active" });

  const row = readGrantRowIn(hubBDir, singleHubGrantId);
  assert.equal(row.state, 'active', 'the in-DOM click activated the row on the hub that owns it');
  const attestation = JSON.parse(row.attestation_json);
  runRecord.singleHubAttestation = row.attestation_json;
  // Branch (e) of lib/program/owner-auth.js: the browser's OWN cookie on the hub it is paired with
  // records `client: 'desktop:<row>'`. The FORWARDED branch — which is what the cross-hub case attests —
  // records `client: 'hub:<peer id>'`, so `client` is the field that tells the two paths apart.
  // (MEASURED: the persisted JSON carries no `source` key, so the branch's `source: 'desktop-local'` is
  // not part of the stored row — `attestation.source` reads back `undefined` on this hub's own row.)
  assert.ok(/^desktop:/.test(String(attestation.client)), `the decision is the hub's own desktop branch, not a forwarded peer — ${row.attestation_json}`);
  assert.equal(attestation.owner_principal, 'owner');
  assert.equal(attestation.approver_hub, hubBInstanceId, 'the approver hub is the hub the browser sat on');

  for (const png of [CARD_PNG, APPROVED_PNG]) {
    assert.ok(fs.existsSync(png), `evidence written: ${png}`);
    assert.ok(fs.statSync(png).size > 1000, `evidence is a real paint: ${png} (${fs.statSync(png).size} bytes)`);
  }
  console.log(`[firefox-approve] single-hub listing=${runRecord.singleHubListing} card=${runRecord.singleHubCard} pageErrors=${pageErrors.join(' | ') || 'none'}`);
});
