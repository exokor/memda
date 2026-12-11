'use strict';

// The folder-trust dialog is not a composer draft. On Claude Code's folder-trust screen -- with its
// model route switched -- the park reader (lib/park-composer-draft.js -> lib/terminal-composer.js)
// must not take the dialog's highlighted `❯ No, exit` row for a composer row, while the choice reader
// (lib/terminal-choice.js's unnumbered-selector test) classifies the same screen as a dialog.
//
//   - the folder-trust screen and the 2.1.326 `--add-dir` variant -> unknown/composer-dialog, never text
//   - a genuinely typed composer is still text -> the `draft` protection -> refusal
//   - the relaunch park of a trust-dialog session carries no `draft` protection
//   - the model-switch controller no longer fails that switch with relaunch_failed
//   - the claude plan logs exactly one compact folder-trust line, and a trust write that throws
//     is named on it while the plan still succeeds
//
// The pre-trust report only rode the plan (maintenance.claudeTrustReport), so a missed write left no
// trace in the instance log.
//
// Hygiene: every fixture is a throwaway directory under os.tmpdir() and every spec passes its own
// HOME/data dir, so nothing here reads or writes a real home.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { composerDraftVerdict, readComposerDraft } = require('../lib/park-composer-draft');
const { composerState } = require('../lib/terminal-composer');
const { getVisibleRows } = require('../lib/headless-visible-rows');
const { Terminal } = require('@xterm/headless');
const { evaluateManualPark, evaluatePark, lifecycleConfigFromEnv } = require('../lib/session-lifecycle');
const { applyRelaunchPolicy, RELAUNCH_PROTECTION_POLICY, RELAUNCH_REFUSING_PROTECTIONS } = require('../lib/park-relaunch-policy');
const { parkRefusalDetail } = require('../lib/session-model-action-preconditions');
const { prepareLaunchPlan } = require('../lib/launch-plan-worker');
const { createLeadModelSwitch } = require('../lib/lead-model-switch');
const { createLeadModelSwitchHarness } = require('./helpers/claude-model-truth-harness');
const claudeFolderTrust = require('../lib/claude-folder-trust');

const DRAFT_SENTENCE = 'Send or clear the draft in this tab, then try again.';

// The dialog screen, one mirror row per line. The mirror's rows keep their leading indent
// (lib/headless-visible-rows.js translateToString(true) trims the RIGHT edge only), and the ❯ row's
// label column is the column its sibling starts at -- the same structure the 2.1.326 fixture below
// carries, and the one lib/terminal-choice.js's unnumbered-selector test reads (aligned
// siblings + the "Enter to confirm" footer).
const TRUST_DIALOG_ROWS = [
  ' ❯ No, exit',
  '   Yes, I trust this folder',
  ' Enter to confirm · Esc to cancel',
].map((text) => ({ text, wrapped: false, dim: false }));

const TYPED_DRAFT_ROWS = [{ text: '❯ fix the login bug', wrapped: false, dim: false }];

const ADD_DIR_FIXTURE = path.join(__dirname, 'fixtures', 'claude-dialogs', 'adddir-trust-2.1.326.txt');
function fixtureRows(file) {
  return fs.readFileSync(file, 'utf8').split('\n').map((text) => ({ text, wrapped: false, dim: false }));
}

/* -----------------------------------------------------------------------------------------------
 * The dialog is not a composer draft
 * --------------------------------------------------------------------------------------------- */

test('a live unnumbered selector dialog is never a composer draft', () => {
  const screens = [['the folder-trust screen', TRUST_DIALOG_ROWS], ['the 2.1.326 --add-dir variant', fixtureRows(ADD_DIR_FIXTURE)]];
  for (const [label, rows] of screens) {
    const verdict = composerDraftVerdict(rows, 1234);
    assert.notEqual(verdict.state, 'text', `${label} must never read as composer text`);
    assert.equal(verdict.state, 'unknown', label);
    assert.equal(verdict.reason, 'composer-dialog', `${label} carries its own reason, so the park log names it`);
    assert.equal(verdict.chars, 0, label);
    assert.equal(verdict.at, 1234, label);
  }
});

test('the reason rides the real reader too, and the choice reader claims the same screen', async () => {
  const verdict = await readComposerDraft({ id: 'sess-1' }, { getRows: async () => TRUST_DIALOG_ROWS, now: () => 9 });
  assert.deepEqual(verdict, { state: 'unknown', reason: 'composer-dialog', chars: 0, at: 9 });
  // One screen, one verdict: the screen the park reads as a dialog is exactly the screen the choice
  // reader already classifies as an unnumbered selector (lib/terminal-choice.js).
  const menu = require('../lib/terminal-choice').extractTerminalChoice(TRUST_DIALOG_ROWS.map((r) => r.text).join('\n'));
  assert.equal(menu && menu.kind, 'selector');
  // Recognising the dialog never types into it -- a selector menu is arrow-only, and no caller
  // of this module answers it (the park path only reads).
  assert.ok(menu.options.every((option) => option.navOnly === true));
});

/* -----------------------------------------------------------------------------------------------
 * A typed composer stays fail-closed
 * --------------------------------------------------------------------------------------------- */

test('a genuinely typed composer is still text -> draft -> refuse', async () => {
  const verdict = composerDraftVerdict(TYPED_DRAFT_ROWS, 7);
  assert.deepEqual(verdict, { state: 'text', reason: 'composer-text', chars: 17, at: 7 });
  const view = await lifecycleViewFor(TYPED_DRAFT_ROWS);
  const applied = applyRelaunchPolicy(evaluateManualPark(view, { now: 2_000, connectedClients: 1 }, lifecycleConfigFromEnv({})));
  assert.ok(applied.protections.includes('draft'), JSON.stringify(applied));
  assert.equal(applied.eligible, false);
  assert.equal(RELAUNCH_PROTECTION_POLICY.draft, 'refuse');
  assert.ok(RELAUNCH_REFUSING_PROTECTIONS.has('draft'));
  // The refusal sentence the draft still earns.
  assert.equal(parkRefusalDetail(applied.protections), DRAFT_SENTENCE);
});

/* -----------------------------------------------------------------------------------------------
 * The CLI's own hint row is not a typed draft
 * -----------------------------------------------------------------------------------------------
 * After a turn fails the CLI paints its hint in the composer row, and the SGR bytes are the whole
 * signal: the first character after the prompt glyph is INVERSE (the CLI's own cursor block on ghost
 * text) and every later character is DIM, so no cell after the glyph is normal-styled. A genuinely
 * typed draft has every character after the glyph fg-default, not dim, not inverse.
 * lib/headless-visible-rows.js's `rowContentIsPlaceholder` is exactly that per-cell decision with
 * the prompt glyph skipped, so the hint row reads empty and the draft row keeps its text.
 * --------------------------------------------------------------------------------------------- */

const HINT_ROW_BYTES = '❯ \x1b[7mS\x1b[0m\x1b[2mynthetic hint after a failed turn\x1b[0m';
const TYPED_ROW_BYTES = '❯ hello';
const CODEX_PLACEHOLDER_BYTES = '› \x1b[2msynthetic placeholder prompt\x1b[0m';

// One captured line through the same @xterm/headless write + getVisibleRows projection the headless
// worker uses, so the fixture exercises the real mirror reader, not a hand-built row list.
async function mirrorRowsForLine(bytes) {
  const term = new Terminal({ cols: 60, rows: 2, allowProposedApi: true });
  try {
    await new Promise((resolve) => term.write(bytes, resolve));
    return getVisibleRows(term, 0);
  } finally {
    term.dispose();
  }
}

test('the CLI hint row is an empty composer, never a draft', async () => {
  const rows = await mirrorRowsForLine(HINT_ROW_BYTES);
  assert.equal(rows[0].text, '❯ Synthetic hint after a failed turn');
  assert.equal(rows[0].dim, true, 'the row is a placeholder: nothing after the glyph is normal-styled');
  assert.equal(composerState(rows).empty, true);
  assert.deepEqual(composerDraftVerdict(rows, 11), { state: 'empty', reason: 'composer-empty', chars: 0, at: 11 });
});

test('the real typed draft on the same CLI stays a draft with its text', async () => {
  const rows = await mirrorRowsForLine(TYPED_ROW_BYTES);
  const state = composerState(rows);
  assert.equal(state.empty, false);
  assert.equal(state.text, 'hello');
  assert.deepEqual(composerDraftVerdict(rows, 11), { state: 'text', reason: 'composer-text', chars: 5, at: 11 });
});

test('a fully dim Codex placeholder is still empty', async () => {
  const rows = await mirrorRowsForLine(CODEX_PLACEHOLDER_BYTES);
  assert.equal(rows[0].text, '› synthetic placeholder prompt');
  assert.equal(rows[0].dim, true);
  assert.equal(composerState(rows).empty, true);
  assert.deepEqual(composerDraftVerdict(rows, 11), { state: 'empty', reason: 'composer-empty', chars: 0, at: 11 });
});

/* -----------------------------------------------------------------------------------------------
 * The relaunch park of a trust-dialog session carries no draft protection
 * --------------------------------------------------------------------------------------------- */

// The relaunch park decision, in lib/session-park.js's own order: the REAL composer read, the REAL
// lifecycle-view field mapping (`composerDraft: session?._parkComposerDraft?.state || 'unread'`,
// server/parts/26-record-lifecycle.js), the REAL evaluateManualPark and the REAL applyRelaunchPolicy
// every relaunching call site funnels through.
async function lifecycleViewFor(rows, overrides = {}) {
  const session = {
    id: 'sess-1', state: 'live', cmd: 'claude', cwd: '/tmp/proj', ptyProcess: { pid: 4321 },
    _lifecyclePinned: true, liveStatus: 'idle', queueDepth: 0, createdAt: 1_000,
    lastMeaningfulActivityAt: 1_000, lastPtyActivity: 1_000,
    ...overrides,
  };
  session._parkComposerDraft = await readComposerDraft(session, { getRows: async () => rows, now: () => 2_000 });
  return {
    ...session,
    composerDraft: session._parkComposerDraft.state,
    pinned: !!session._lifecyclePinned,
    isActiveTab: false, isMru: false,
    hasPendingApproval: false, hasPendingInput: false, hasBackgroundShell: false, isRestoring: false,
    recentNonStatusActivityAt: 0, lastActivatedAt: 0, lastFocusedAt: 0, cpuPct: 0, visibilityGraceUntil: 0,
    resumable: true, parkable: true,
  };
}

async function relaunchPark(rows) {
  const view = await lifecycleViewFor(rows);
  return applyRelaunchPolicy(evaluateManualPark(view, { now: 2_000, connectedClients: 1 }, lifecycleConfigFromEnv({})));
}

test('the relaunch park of a trust-dialog session is no longer refused as a draft', async () => {
  const applied = await relaunchPark(TRUST_DIALOG_ROWS);
  assert.equal(applied.protections.includes('draft'), false, JSON.stringify(applied));
  assert.equal(applied.eligible, true, 'the dialog is not a draft: nothing protects the relaunch');
  assert.deepEqual(applied.ignored, ['pinned'], 'the pin is still the only reclamation protection');
  // That refusal sentence can no longer be produced from this screen.
  assert.equal(parkRefusalDetail(applied.protections), 'The session could not be restarted right now. Try again in a moment.');

  // An AUTOMATIC park of the same screen keeps the other half of the contract: an unreadable/vendor
  // composer is `composer-unknown`, and the relaunch table waits on it rather than refusing.
  const auto = evaluatePark(await lifecycleViewFor(TRUST_DIALOG_ROWS), { now: 2_000, connectedClients: 1 }, lifecycleConfigFromEnv({}));
  assert.ok(auto.protections.includes('composer-unknown'), JSON.stringify(auto));
  assert.equal(auto.protections.includes('draft'), false);
  assert.equal(RELAUNCH_PROTECTION_POLICY['composer-unknown'], 'wait');
  assert.equal(applyRelaunchPolicy(auto).eligible, false);
});

/* -----------------------------------------------------------------------------------------------
 * Wiring -- the model switch itself no longer fails with relaunch_failed
 * --------------------------------------------------------------------------------------------- */

// The model-switch controller harness (the one behind
// tests/claude-model-truth.test/init/03.js's "a composer draft refuses the park" case), with its park
// seam wired to the REAL decision chain above: this is the exact park call
// lib/lead-model-switch/parts/02-create-lead.js makes and the exact refusal it maps onto
// `relaunch_failed`.
const ownerOfInfo = (info) => {
  if (!info) return null;
  const providerSessionId = String(info.providerThreadId || info.resumeId || '');
  if (!providerSessionId || !info.agent) return null;
  return { ctmSessionId: 's1', agentType: info.agent, providerSessionId, processGeneration: Number(info.processGeneration ?? info.generation ?? 0) };
};
const sameOwnerTuple = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function switchHarness(rows) {
  const harness = createLeadModelSwitchHarness({ createLeadModelSwitch, ownerOfInfo, sameOwnerTuple });
  return harness({
    parkResult: async () => {
      const applied = await relaunchPark(rows);
      return applied.eligible
        ? { ok: true, sessionId: 's1', reason: 'model' }
        : { ok: false, code: 'session_protected', statusCode: 409, sessionId: 's1', protections: applied.protections, retryAt: null };
    },
  });
}

test('the model switch over the trust dialog no longer fails with relaunch_failed', async () => {
  const h = switchHarness(TRUST_DIALOG_ROWS);
  const res = await h.svc.request('s1', h.pick());
  assert.equal(res.ok, true, JSON.stringify(res));
  await h.svc.settled('s1');
  const req = h.svc.get('s1');
  assert.notEqual(req.state, 'failed');
  assert.notEqual(req.reason, 'relaunch_failed');
  assert.equal(req.protections, undefined, 'the park was not refused, so no protections were reported');

  // The same switch over a typed draft still refuses, with the draft protection sentence.
  const draft = switchHarness(TYPED_DRAFT_ROWS);
  await draft.svc.request('s1', draft.pick());
  await draft.svc.settled('s1');
  assert.equal(draft.svc.get('s1').state, 'failed');
  assert.equal(draft.svc.get('s1').reason, 'relaunch_failed');
  assert.equal(draft.svc.get('s1').detail, DRAFT_SENTENCE);
  assert.deepEqual(draft.svc.get('s1').protections, ['draft']);
});

/* -----------------------------------------------------------------------------------------------
 * A PRE-SIGNAL `park_race_protected` whose only refusing protection is `draft` is a
 * requeue, not a terminal failure. `park_race_protected` is only ever produced by
 * `lib/session-park.js`'s abortBeforeSignal (the process is never signalled), and an unsent composer
 * is a human-resolvable, time-bounded condition -- so the request goes back to `queued` and waits
 * through the SAME bounded idle recheck (`IDLE_RECHECK_MAX` attempts at `IDLE_RECHECK_INTERVAL_MS`),
 * then fails with today's sentence. Every other refusing protection stays terminal exactly as before.
 * --------------------------------------------------------------------------------------------- */

// The switch's own classification of its park outcome, with the park result under test's control and
// the session idle so the re-check fires the park. `parkResult` is read per call, so a test can flip
// the refusal to a success (the draft was sent or cleared) between re-checks.
function draftRaceHarness() {
  const harness = createLeadModelSwitchHarness({ createLeadModelSwitch, ownerOfInfo, sameOwnerTuple });
  const state = { park: { ok: false, code: 'park_race_protected', statusCode: 409, protections: ['draft'], retryAt: null } };
  const h = harness({ idle: false, parkResult: () => state.park });
  return { h, state };
}
// The armed bounded idle re-check (`IDLE_RECHECK_INTERVAL_MS`, ~15 s; the harness's clock advances on
// every read, so the delay is not exactly 15_000 ms). A timer that has FIRED is neither cleared by the
// service (`armRetry` nulls its own slot inside the callback, so `settle` never calls `clearTimeout`)
// nor pending, so the test marks it `fired` itself -- otherwise a spent re-check would still look armed.
const pendingRechecks = (h) => h.timers.filter((t) => t && !t.cleared && !t.fired && t.ms > 5_000);
const armedRecheck = (h) => pendingRechecks(h).pop();
function fireRecheck(h) {
  const next = armedRecheck(h);
  assert.ok(next, 'a bounded idle re-check is armed');
  next.fired = true;
  next.fn();
  return next;
}

test('a pre-signal park_race_protected on a draft requeues with a visible detail', async () => {
  const { h, state } = draftRaceHarness();
  const res = await h.svc.request('s1', h.pick());
  assert.equal(res.ok, true, JSON.stringify(res));
  await h.svc.settled('s1');
  assert.equal(h.svc.get('s1').state, 'queued', 'a busy lead waits first');

  h.state.idle = true;
  fireRecheck(h); // the idle re-check runs the park, which aborts before the signal on the draft
  await h.svc.settled('s1');
  const req = h.svc.get('s1');
  assert.equal(req.state, 'queued', 'the draft abort returns the request to queued, not failed');
  assert.notEqual(req.reason, 'relaunch_failed');
  assert.equal(req.detail, "Waiting for the tab's unsent text to be sent or cleared.");
  assert.ok(armedRecheck(h), 'a fresh bounded re-check is armed for the next idle');
  assert.equal(h.calls.park.length, 1, 'the park was attempted once');
});

test('once the composer is clear the next idle re-check parks and relaunches', async () => {
  const { h, state } = draftRaceHarness();
  await h.svc.request('s1', h.pick());
  await h.svc.settled('s1');
  h.state.idle = true;
  fireRecheck(h);
  await h.svc.settled('s1');
  assert.equal(h.svc.get('s1').state, 'queued', 'still waiting on the draft');

  state.park = { ok: true, sessionId: 's1', reason: 'model' }; // the tab's text was sent or cleared
  fireRecheck(h);
  await h.svc.settled('s1');
  const req = h.svc.get('s1');
  assert.equal(req.state, 'awaiting_turn', JSON.stringify(req));
  assert.notEqual(req.reason, 'relaunch_failed');
  assert.equal(h.calls.park.length, 2, 'the park was re-attempted after the wait');
});

test('a draft that outlasts the re-check budget fails with today\'s sentence', async () => {
  const { h } = draftRaceHarness();
  await h.svc.request('s1', h.pick());
  await h.svc.settled('s1');
  h.state.idle = true;

  let fired = 0;
  while (h.svc.get('s1').state === 'queued' && fired < 500) {
    if (!armedRecheck(h)) break;
    fireRecheck(h);
    fired += 1;
    await h.svc.settled('s1');
  }
  const req = h.svc.get('s1');
  assert.equal(req.state, 'failed', JSON.stringify(req));
  assert.equal(req.reason, 'relaunch_failed');
  assert.equal(req.detail, DRAFT_SENTENCE, 'the wait is bounded and ends with today\'s sentence');
  assert.deepEqual(req.protections, ['draft']);
  assert.equal(fired, 41, 'the wait is bounded (~10 minutes of 15 s attempts)');
});

test('every other refusing protection is still terminal at once', async () => {
  for (const protection of ['not-resumable', 'not-parkable-class', 'not-live']) {
    const { h, state } = draftRaceHarness();
    state.park = { ok: false, code: 'park_race_protected', statusCode: 409, protections: [protection], retryAt: null };
    await h.svc.request('s1', h.pick());
    await h.svc.settled('s1');
    h.state.idle = true;
    fireRecheck(h);
    await h.svc.settled('s1');
    const req = h.svc.get('s1');
    assert.equal(req.state, 'failed', `${protection} is terminal: ${JSON.stringify(req)}`);
    assert.equal(req.reason, 'relaunch_failed', protection);
    assert.equal(req.detail, parkRefusalDetail([protection]), protection);
    assert.deepEqual(req.protections, [protection], protection);
    assert.equal(armedRecheck(h), undefined, `${protection} arms no retry`);
  }
});

/* -----------------------------------------------------------------------------------------------
 * The claude plan logs one compact folder-trust line
 * --------------------------------------------------------------------------------------------- */

// One throwaway launch root per test: a stub claude binary, its own HOME, its own data dir.
const roots = [];
test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});
function launchRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-park-dialog-'));
  roots.push(root);
  const claude = path.join(root, 'claude');
  fs.writeFileSync(claude, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(claude, 0o755);
  fs.mkdirSync(path.join(root, 'project'), { recursive: true });
  return root;
}
function specFor(root) {
  return {
    sessionId: 'claude-trust-spec', generation: 1, cmd: path.join(root, 'claude'), args: [],
    cwd: path.join(root, 'project'), env: { HOME: root, PATH: root }, homeDir: root,
    cliCacheFile: path.join(root, 'agent-cli-cache.json'), codexHome: path.join(root, '.codex'),
    memdaPort: 4863, skipProjectConfig: true,
  };
}
// The data dir decides whether the bundle-trees trust call runs at all, so it is pinned to an empty
// throwaway dir: a host that happens to carry <dataDir>/agent-bundles/trees must not change what
// these tests measure (or let them write into the fixture's own .claude.json).
async function withTempDataDir(body) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-park-dialog-data-'));
  roots.push(dataDir);
  const savedCtm = process.env.CTM_DATA_DIR;
  const savedMemda = process.env.MEMDA_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  delete process.env.MEMDA_DATA_DIR;
  try {
    return await body(dataDir);
  } finally {
    if (savedCtm === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedCtm;
    if (savedMemda === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = savedMemda;
  }
}

async function captureTrustLines(body) {
  const lines = [];
  const realLog = console.log;
  console.log = (...args) => lines.push(args.map((a) => String(a)).join(' '));
  try {
    const result = await body();
    return { result, lines: lines.filter((line) => line.includes('[claude-trust]')) };
  } finally {
    console.log = realLog;
  }
}

test('a claude plan logs exactly one folder-trust line, naming only the outcome and reason codes', async () => {
  await withTempDataDir(async () => {
    const root = launchRoot();
    const { result, lines } = await captureTrustLines(() => prepareLaunchPlan(specFor(root), { postMessage: () => {} }));
    assert.ok(result && result.maintenance, 'the plan still resolves');
    assert.equal(lines.length, 1, `exactly one line per claude plan, got: ${JSON.stringify(lines)}`);
    assert.match(lines[0], /^\[claude-trust\] outcome=/);
    assert.match(lines[0], /outcome=written/);
    assert.match(lines[0], /keys=\d+/);
    assert.match(lines[0], /skipped=none/);
    assert.match(lines[0], /trees=absent/);
    // The retry count and the read-back verdict are appended AFTER every existing
    // field, so the line's prefix is unchanged and only the tail grows.
    assert.match(lines[0], /^\[claude-trust\] outcome=written keys=\d+ skipped=none trees=absent seen=written attempts=\d+ verified=(yes|no|skipped)$/);
    assert.equal(lines[0].includes('\n'), false, 'one line, never a multi-line dump');
    // No credential values, no path and no id: the line names the outcome and reason codes only.
    assert.equal(lines[0].includes(root), false, 'the fixture home must not appear on the line');
    assert.equal(lines[0].includes('/'), false, 'no path of any kind on the line');
    assert.equal(lines[0].includes('session'), false, 'no session field on the line');
    assert.equal(lines[0].includes('claude-trust-spec'), false, 'the session id must not appear on the line');
    assert.equal(lines[0].includes('claude-t '), false, 'not even a shortened session id');
  });
});

test('a trust write that throws is named on the line, and the plan still succeeds', async () => {
  await withTempDataDir(async () => {
    const root = launchRoot();
    const original = claudeFolderTrust.ensureClaudeFoldersTrust;
    try {
      claudeFolderTrust.ensureClaudeFoldersTrust = () => { throw new Error(`trust write exploded at ${root}`); };
      const { result, lines } = await captureTrustLines(() => prepareLaunchPlan(specFor(root), { postMessage: () => {} }));
      assert.equal(result.agentType, 'claude', 'fail-open: the plan still resolves');
      assert.equal(result.maintenance.claudeTrustReport.error, `trust write exploded at ${root}`);
      assert.equal(lines.length, 1, `exactly one line, got: ${JSON.stringify(lines)}`);
      // An exception message is not a reason code (it can carry a path): it is logged as `thrown`.
      assert.match(lines[0], /outcome=error:thrown /);
      assert.equal(lines[0].includes(root), false, 'the message, and the path in it, never reach the line');
      assert.equal(lines[0].includes('session'), false, 'no session field on the line');
      assert.equal(fs.existsSync(path.join(root, '.claude.json')), false, 'a failed write writes nothing');
    } finally {
      claudeFolderTrust.ensureClaudeFoldersTrust = original;
    }
  });
});

test('a trust write that throws with a code names that code on the line', async () => {
  await withTempDataDir(async () => {
    const root = launchRoot();
    const original = claudeFolderTrust.ensureClaudeFoldersTrust;
    try {
      claudeFolderTrust.ensureClaudeFoldersTrust = () => {
        throw Object.assign(new Error(`lock busy under ${root}`), { code: 'CLIENT_CONFIG_LOCK_TIMEOUT' });
      };
      const { lines } = await captureTrustLines(() => prepareLaunchPlan(specFor(root), { postMessage: () => {} }));
      assert.equal(lines.length, 1, `exactly one line, got: ${JSON.stringify(lines)}`);
      assert.match(lines[0], /outcome=error:CLIENT_CONFIG_LOCK_TIMEOUT /);
      assert.equal(lines[0].includes(root), false, 'the message never reaches the line');
    } finally {
      claudeFolderTrust.ensureClaudeFoldersTrust = original;
    }
  });
});

// A lock refusal is a fixed CODE plus the fixed PHASE token (`step`)
// that refused and, for a raw error converted at the runtime boundary, the
// fixed errno/SQLite class. Naming the phase on the SAME compact line is what
// turns `outcome=error:CLIENT_CONFIG_LOCK_UNAVAILABLE` -- the fenced-soak line
// that could not say WHERE the lock stopped -- into a nameable branch. Every
// part is validated against CLAUDE_TRUST_CODE_RE; anything else is `unknown`,
// so free text (a path, a file name, a message) still cannot reach the line.
test('a lock refusal names its step and errno class on the line', async () => {
  await withTempDataDir(async () => {
    const root = launchRoot();
    const original = claudeFolderTrust.ensureClaudeFoldersTrust;
    try {
      // The lock's own error class is covered in memda; the trust step reads only the two
      // fixed string fields, so a plain coded error carries the same shape here.
      claudeFolderTrust.ensureClaudeFoldersTrust = () => {
        throw Object.assign(new Error('lock refused'), { code: 'CLIENT_CONFIG_LOCK_UNAVAILABLE', step: 'lock_runtime', errnoClass: 'SQLITE_CANTOPEN' });
      };
      const { result, lines } = await captureTrustLines(() => prepareLaunchPlan(specFor(root), { postMessage: () => {} }));
      assert.equal(result.agentType, 'claude', 'fail-open: the plan still resolves');
      assert.equal(result.maintenance.claudeTrustReport.error, 'CLIENT_CONFIG_LOCK_UNAVAILABLE');
      assert.equal(result.maintenance.claudeTrustReport.step, 'lock_runtime');
      assert.equal(result.maintenance.claudeTrustReport.errnoClass, 'SQLITE_CANTOPEN');
      assert.equal(lines.length, 1, `exactly one line, got: ${JSON.stringify(lines)}`);
      assert.match(lines[0], /outcome=error:CLIENT_CONFIG_LOCK_UNAVAILABLE:lock_runtime:SQLITE_CANTOPEN /);
      // Still one compact line, still no path and no id (the class message is
      // fixed text, and the raw failure never rides along).
      assert.equal(lines[0].includes('\n'), false, 'one line, never a multi-line dump');
      assert.equal(lines[0].includes(root), false, 'the fixture home must not appear on the line');
      assert.equal(lines[0].includes('/'), false, 'no path of any kind on the line');
      assert.equal(lines[0].includes('session'), false, 'no session field on the line');
    } finally {
      claudeFolderTrust.ensureClaudeFoldersTrust = original;
    }
  });
});

// An OWNERSHIP_LOST refusal that survived every retry names its phase on the same compact line,
// exactly as LOCK_UNAVAILABLE does, and the line carries the attempt count and the read-back verdict
// at its tail.
test('an exhausted trust retry names its phase and the attempt count on the line', async () => {
  await withTempDataDir(async () => {
    const root = launchRoot();
    const original = claudeFolderTrust.ensureClaudeFoldersTrust;
    try {
      claudeFolderTrust.ensureClaudeFoldersTrust = () => Object.assign(
        { added: false, keys: [root], skipped: [], configPath: path.join(root, '.claude.json'), verified: 'skipped' },
        { error: 'CLIENT_CONFIG_OWNERSHIP_LOST', step: 'revalidate_bytes', attempts: 4 },
      );
      const { result, lines } = await captureTrustLines(() => prepareLaunchPlan(specFor(root), { postMessage: () => {} }));
      assert.equal(result.agentType, 'claude', 'fail-open: the plan still resolves');
      assert.equal(lines.length, 1, `exactly one line, got: ${JSON.stringify(lines)}`);
      assert.equal(
        lines[0],
        '[claude-trust] outcome=error:CLIENT_CONFIG_OWNERSHIP_LOST:revalidate_bytes keys=1 skipped=none trees=absent seen=skipped attempts=4 verified=skipped',
      );
      assert.equal(lines[0].includes(root), false, 'the fixture home must not appear on the line');
      assert.equal(lines[0].includes('/'), false, 'no path of any kind on the line');
    } finally {
      claudeFolderTrust.ensureClaudeFoldersTrust = original;
    }
  });
});

// The two new tail fields are defaulted, so a report that predates them (or a hostile shape)
// can never break the one-line record; a non-identifier verdict degrades to a bounded token.
test('the tail fields are defaulted and bounded, never free text', async () => {
  await withTempDataDir(async () => {
    const root = launchRoot();
    const original = claudeFolderTrust.ensureClaudeFoldersTrust;
    try {
      claudeFolderTrust.ensureClaudeFoldersTrust = () => ({
        added: true, keys: [root], skipped: [], configPath: path.join(root, '.claude.json'),
        verified: `../hostile verdict ${root}`, attempts: -3,
      });
      const { lines } = await captureTrustLines(() => prepareLaunchPlan(specFor(root), { postMessage: () => {} }));
      assert.equal(lines.length, 1);
      assert.match(lines[0], / attempts=0 verified=thrown$/);
      assert.equal(lines[0].includes(root), false, 'the hostile verdict never reaches the line');
    } finally {
      claudeFolderTrust.ensureClaudeFoldersTrust = original;
    }
  });
});

test('a step that is not a fixed token is logged as `unknown`', async () => {
  await withTempDataDir(async () => {
    const root = launchRoot();
    const original = claudeFolderTrust.ensureClaudeFoldersTrust;
    try {
      claudeFolderTrust.ensureClaudeFoldersTrust = () => {
        throw Object.assign(new Error(`lock refused under ${root}`), {
          code: 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
          step: `${root} is not a token`,
        });
      };
      const { lines } = await captureTrustLines(() => prepareLaunchPlan(specFor(root), { postMessage: () => {} }));
      assert.equal(lines.length, 1, `exactly one line, got: ${JSON.stringify(lines)}`);
      assert.match(lines[0], /outcome=error:CLIENT_CONFIG_LOCK_UNAVAILABLE:unknown /);
      assert.equal(lines[0].includes(root), false, 'a step that is a path never reaches the line');
      assert.equal(lines[0].includes('/'), false, 'no path of any kind on the line');
    } finally {
      claudeFolderTrust.ensureClaudeFoldersTrust = original;
    }
  });
});

test('a codex plan (and a maintenance-only refresh) logs no folder-trust line', async () => {
  await withTempDataDir(async () => {
    const root = launchRoot();
    const codex = path.join(root, 'codex');
    fs.writeFileSync(codex, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(codex, 0o755);
    const { result, lines } = await captureTrustLines(() => prepareLaunchPlan({ ...specFor(root), cmd: codex }, { postMessage: () => {} }));
    assert.equal(result.maintenance.claudeTrustReport, null);
    assert.deepEqual(lines, []);
    const refresh = await captureTrustLines(() => prepareLaunchPlan({ ...specFor(root), maintenanceOnly: true }, { postMessage: () => {} }));
    assert.equal(refresh.result.maintenance.claudeTrustReport, null);
    assert.deepEqual(refresh.lines, []);
  });
});
