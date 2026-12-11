// @test-inputs: ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js ../public/js/fleet-settings-view.js ../public/js/app/machines-page.js ../public/m/machines.js ../public/index.html ../public/m/index.html ../public/js/index/
'use strict';

// The coordinator switch tells the truth on the Machines page.
//
// The three SHIPPED files run as classic scripts in one vm realm, in public/index.html's own order, and
// every case drives their real functions — no browser, no DOM beyond the tiny fake the click needs.
// The words asserted here are the owner-facing copy; the step/count numbers come from the additive
// switch-view fields (`steps`/`gatingEta`/`historyEta`/`stalledSinceMs`/`lastProblem`/`waitReason`/
// `safeToCancel`), and the LAST case proves the same sentences survive an older server that sends none
// of them (derived from `phase`/`progress.domains`/`eta`/`lastWait`).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const NOW = 1750000000000;
const FILES = [
  'public/js/machines-view-model.js',
  // The view model's coordinator-switch half
  // rides its own classic script, loaded IMMEDIATELY after the view model on both pages.
  'public/js/machines-switch-view.js',
  'public/js/fleet-settings-view.js',
  'public/js/machine-hub-presenter.js',
  // And the presenter's switch words, loaded IMMEDIATELY after the presenter on both pages.
  'public/js/machine-hub-switch-words.js',
];

function realm() {
  const context = { console, URL, TextEncoder };
  vm.createContext(context);
  for (const rel of FILES) vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), context, { filename: rel });
  assert.equal(typeof context.machinesVmSwitchTruth, 'function', 'the realm carries the view model');
  assert.equal(typeof context.machineHubSwitchChip, 'function', 'the realm carries the presenter');
  return context;
}
const R = realm();
/** Cross-realm objects (the vm realm has its own Object.prototype) never satisfy deepStrictEqual — so
 *  every structural comparison below goes through this plain copy first. */
const plain = (value) => JSON.parse(JSON.stringify(value));

/** The page's own facts shape: rows carry the display names the copy needs. */
function facts(over) {
  return Object.assign({
    now: NOW,
    rows: [
      { instanceId: 'box-b', displayName: 'box-b-1', health: 'reachable', lastSeenAt: NOW },
      { instanceId: 'box-c', displayName: 'laptop-a-2', health: 'reachable', lastSeenAt: NOW },
    ],
    pool: { hasPool: true, members: [], problems: [], secret: { of: 1, converged: 1 } },
    selfHub: { instanceId: 'self-1', displayName: 'hub-a', hub: null, population: { configured: true, assignment: { coordinatorIds: ['hub-1', 'box-b'], revision: 3 } } },
  }, over || {});
}
function withSwitch(view) { return facts({ selfHub: Object.assign(facts().selfHub, { switch: view }) }); }

/** The new-server switch view: every field present. */
const FULL = {
  switchId: 'sw-1',
  kind: 'switch',
  phase: 'copying',
  targetId: 'box-b',
  oldPrimaryId: 'self-1',
  cancellable: true,
  safeToCancel: true,
  waitReason: 'draining',
  progress: { total: 54741, domains: { brain: 9942, conversation: 0, history: 44799 } },
  steps: [
    { id: 'memory', state: 'active', remaining: 9942 },
    { id: 'sessions', state: 'done', remaining: 0 },
    { id: 'switch', state: 'pending' },
    { id: 'history', state: 'pending', remaining: 44799 },
  ],
  gatingEta: { msRemaining: 600000 },
  historyEta: { msRemaining: 1800000 },
};

// ── the banner (and the target card) carry the step line, the counts, the chip, the eta and
// The safety line ───────────────────────────────────────────────────────────────────
test('the switch banner reads the step line, the per-domain counts, the state chip, the eta and the safety line', () => {
  const truth = R.machinesVmSwitchTruth(withSwitch(FULL));
  assert.equal(truth.stepText, '1 Copy memory · 2 Copy session list · 3 Switch over · 4 History backfill (background)');
  assert.equal(truth.counts, 'memory 9,942 left · session list done · history 44,799 left');
  assert.deepEqual(plain(truth.chip), { tone: 'muted', text: 'Waiting: Copying the last changes' });
  assert.equal(truth.eta, 'about 10 min · history backfill about 30 min');
  assert.equal(truth.stepNumber, 1, 'step 1 is the active step');
  assert.equal(
    truth.safety,
    'Safe to leave running. Until step 3, Cancel puts everything back and nothing is lost. '
      + 'After step 3, box-b-1 is the coordinator and hub-a keeps a copy.',
  );
  // The active step is the emphasised one, and every step carries its state for the card's own styling.
  assert.match(R.machineHubSwitchLineHtml(R.machinesSwitchView(withSwitch(FULL)), { instanceId: 'box-b' }),
    /data-machine-hub-switch-chip data-tone="muted">Waiting: Copying the last changes</);
  const panel = R.machinesVmSwitchPanelHtml(withSwitch(FULL));
  assert.match(panel, /Coordinator switch — step 1 of 3/);
  assert.match(panel, /<strong>1 Copy memory<\/strong>/);
  assert.match(panel, /Coordinator switch — step 1 of 3/);
});

test('the fleet bar paints the switch facts, and the state chip drives the bar tone', () => {
  const fleet = R.machinesFleetStatus(withSwitch(FULL));
  assert.equal(fleet.state, 'FS-8');
  assert.equal(fleet.tone, 'muted');
  assert.equal(fleet.line, '1 Copy memory · 2 Copy session list · 3 Switch over · 4 History backfill (background)');
  assert.equal(fleet.counts, 'memory 9,942 left · session list done · history 44,799 left');
  assert.deepEqual(plain(fleet.chip), { tone: 'muted', text: 'Waiting: Copying the last changes' });
  assert.equal(fleet.eta, 'about 10 min · history backfill about 30 min');
  assert.deepEqual(plain(fleet.action), { id: 'show-switch', label: 'Show progress' });
  const html = R.machinesFleetBarHtml(fleet, R.MACHINES_FLEET_CLASSES);
  assert.match(html, /1 Copy memory · 2 Copy session list · 3 Switch over · 4 History backfill \(background\)/);
  assert.match(html, /memory 9,942 left · session list done · history 44,799 left/);
  assert.match(html, /data-fleet-chip="muted">Waiting: Copying the last changes/);
  assert.match(html, /Safe to leave running\. Until step 3, Cancel puts everything back and nothing is lost\./);
  // A stalled copy is a warn; a problem is bad — the chip's tone is the bar's tone.
  assert.equal(R.machinesFleetStatus(withSwitch(Object.assign({}, FULL, { stalledSinceMs: NOW - 4 * 60000 }))).tone, 'warn');
  assert.equal(R.machinesFleetStatus(withSwitch(Object.assign({}, FULL, { lastProblem: { code: 'copy_failed', message: 'The copy stopped', since: NOW - 60000, lastSeen: NOW } }))).tone, 'bad');
});

test('the state chip names the wait reason, the stall and the sticky problem', () => {
  const chip = (over) => plain(R.machineHubSwitchChip(Object.assign({ phase: 'copying', targetId: 'box-b' }, over), { now: NOW, names: {} }));
  assert.deepEqual(chip({}), { tone: 'muted', text: 'Copying' });
  assert.deepEqual(chip({ waitReason: 'target_unreachable' }), { tone: 'muted', text: "Waiting: Can't reach the new coordinator — waiting for it" });
  assert.deepEqual(chip({ waitReason: 'old_unreachable', names: {} }), { tone: 'muted', text: "Waiting: Can't reach the old coordinator — waiting for it" });
  assert.deepEqual(chip({ waitReason: 'target_not_admitted_on_old' }), { tone: 'muted', text: "Waiting: the old coordinator hasn't accepted the new coordinator yet" });
  assert.deepEqual(chip({ waitReason: 'vectors_unavailable:history' }), { tone: 'muted', text: "Waiting: Can't read history progress" });
  assert.deepEqual(chip({ waitReason: 'members_reaching_target' }), { tone: 'muted', text: 'Waiting: Waiting for the other machines to reach the new coordinator' });
  assert.deepEqual(chip({ waitReason: 'derivation_cache' }), { tone: 'muted', text: 'Waiting: Finishing memory hand-over' });
  // The lastWait.reason of an OLDER server reads the same.
  assert.deepEqual(chip({ lastWait: { reason: 'draining' } }), { tone: 'muted', text: 'Waiting: Copying the last changes' });
  // A stall says how long, and keeps the reason; a problem outranks the stall.
  assert.deepEqual(chip({ stalledSinceMs: NOW - 5 * 60000, waitReason: 'draining' }), { tone: 'warn', text: 'Stalled 5 min: Copying the last changes' });
  assert.deepEqual(
    chip({ stalledSinceMs: NOW - 5 * 60000, lastProblem: { code: 'copy_failed', message: 'The copy stopped' } }),
    { tone: 'bad', text: 'Problem: The copy stopped' },
  );
});

// ── "Show progress" opens an inline panel (steps + counts + reason + since), not a scroll ────
test('Show progress mounts the inline panel in the target card, and closes it on the next click', () => {
  let panel = null;
  const host = {
    insertAdjacentHTML(_position, html) { panel = { html: html, remove() { panel = null; } }; },
    querySelector(sel) { return sel.indexOf('machine-hub-switch-panel') >= 0 ? panel : null; },
  };
  const doc = { querySelector(sel) { return sel.indexOf('data-machine-hub-role="box-b"') >= 0 ? host : null; } };
  const pageFacts = withSwitch(Object.assign({}, FULL, { stalledSinceMs: NOW - 4 * 60000 }));
  const caps = { doc, facts: () => pageFacts, timers: { set() {}, clear() {} } };

  assert.equal(R.machinesFleetAction(caps, 'show-switch'), true, 'the click opens a panel');
  assert.ok(panel, 'a panel node was mounted');
  assert.match(panel.html, /Coordinator switch — step 1 of 3/);
  assert.match(panel.html, /<strong>1 Copy memory<\/strong> · 2 Copy session list · 3 Switch over · 4 History backfill \(background\)/);
  assert.match(panel.html, /memory 9,942 left/);
  assert.match(panel.html, /Stalled 4 min: Copying the last changes · stalled since 4 min ago/);
  assert.equal(R.machinesFleetAction(caps, 'show-switch'), true, 'the second click closes it again');
  assert.equal(panel, null, 'the panel is gone');
});

// ── the raw rows move behind "Technical details", and the role sentence says the step ───────
test('the card discloses "Technical details" and the switch target reads "Becoming coordinator — step N of 3"', () => {
  const card = R.machineHubCardHtml(R.machineHubNormalize(null, {}), { instanceId: 'box-b', name: 'box-b-1', switchView: FULL });
  assert.match(card, /<summary>Technical details<\/summary>/);
  assert.equal(/<summary>Details<\/summary>/.test(card), false, 'the old bare summary is gone');

  const hubView = { present: true, capability: 'hub-role-v1', enabled: false, configured: true, revision: 1 };
  assert.equal(R.machinesVmRoleSentence('box-b', hubView, withSwitch(FULL), NOW, facts().rows[0]), 'Becoming coordinator — step 1 of 3');
  // The old coordinator keeps its own role sentence (it is the assignment's first coordinator, and it
  // is NOT the switch target): never "Becoming coordinator".
  assert.equal(R.machinesVmRoleSentence('hub-1', hubView, withSwitch(FULL), NOW, null), 'Coordinator — phones and away machines connect here');
});

// ── the switch target offers no "Remove access hub" while the switch runs ─────────────
test('Remove access hub is hidden on the switch target until the switch is done or cancelled', () => {
  const coordinator = { configured: true, primaryId: 'self-1', backupId: 'box-b', rows: [] };
  const hubView = R.machineHubNormalize({ configured: true, enabled: true, revision: 1, capabilities: ['hub-role-v1'] }, { now: NOW });
  const running = R.machineHubActions(hubView, { instanceId: 'box-b', name: 'box-b-1', switchView: FULL, coordinator: coordinator });
  assert.equal(running.roleHidden, true);
  assert.equal(running.roleVerb, '');
  assert.equal(/data-machine-hub-action="role"/.test(
    R.machineHubCardHtml(hubView, { instanceId: 'box-b', name: 'box-b-1', switchView: FULL, coordinator: coordinator }),
  ), false, 'the target card renders no role button at all');
  // A machine that is NOT the target keeps its own role control.
  const other = R.machineHubActions(hubView, { instanceId: 'box-c', name: 'laptop-a-2', switchView: FULL, coordinator: coordinator });
  assert.equal(other.roleHidden, false);
  assert.equal(other.roleVerb, 'Remove access hub');
  // A finished switch gives the button back.
  const finished = R.machineHubActions(hubView, { instanceId: 'box-b', name: 'box-b-1', switchView: Object.assign({}, FULL, { phase: 'done' }), coordinator: coordinator });
  assert.equal(finished.roleHidden, false);
  assert.equal(finished.roleVerb, 'Remove access hub');
});

// ── a switch in flight is not displaced by FS-5 — both show ────────────────────────────
test('FS-5 and the switch banner both show, each with its own control', () => {
  const broken = facts({
    rows: [{ instanceId: 'box-d', displayName: 'box-d', health: 'unreachable', lastSeenAt: NOW - 300000 }],
    selfHub: Object.assign(facts().selfHub, { switch: FULL }),
  });
  const fleet = R.machinesFleetStatus(broken);
  assert.equal(fleet.state, 'FS-5', 'the problem row is still the headline');
  assert.equal(Array.isArray(fleet.also), true, 'the switch status rides along');
  assert.equal(fleet.also[0].state, 'FS-8');
  assert.equal(fleet.also[0].action.id, 'show-switch');
  const html = R.machinesFleetBarHtml(fleet, R.MACHINES_FLEET_CLASSES);
  assert.match(html, /data-fleet-state="FS-5"/);
  assert.match(html, /data-fleet-also="FS-8"/);
  assert.match(html, /data-fleet-action="show-switch"[^>]*>Show progress</);
  // The switch alone still reads FS-8 with no `also`.
  assert.equal(R.machinesFleetStatus(withSwitch(FULL)).also, undefined);
});

// ── the page polls every 15 s while a switch runs ─────────────────────────────────────
test('the poll plan is 15 s while a switch is active, and inactive when none runs', () => {
  assert.deepEqual(plain(R.machinesVmSwitchPoll(withSwitch(FULL))), { active: true, intervalMs: 15000 });
  assert.deepEqual(plain(R.machinesVmSwitchPoll(withSwitch(Object.assign({}, FULL, { phase: 'done' })))), { active: false, intervalMs: 15000 });
  assert.deepEqual(plain(R.machinesVmSwitchPoll(facts())), { active: false, intervalMs: 15000 });
});

// ── the members-reach preflight row resolves from facts when they are known ───────────
test('the members-reach row stops reading "?" once the facts answer it', () => {
  const serverRow = { id: 'members_reach', status: 'unknown', text: 'Checked during the copy — each machine must reach box-b-1' };
  const waiting = R.machinesVmSwitchReachFacts(withSwitch(Object.assign({}, FULL, { pendingMembers: ['box-c'] })), [plain(serverRow)]);
  assert.deepEqual(plain(waiting), [{ id: 'members_reach', status: 'warn', text: 'Waiting for laptop-a-2 to reach box-b-1' }]);
  const everyOne = R.machinesVmSwitchReachFacts(withSwitch(Object.assign({}, FULL, { pendingMembers: [] })), [plain(serverRow)]);
  assert.deepEqual(plain(everyOne), [{ id: 'members_reach', status: 'ok', text: 'Every machine can reach box-b-1' }]);
  // Nothing known: the server's own row travels untouched, and other rows are never rewritten.
  const untouched = plain(R.machinesVmSwitchReachFacts(facts(), [plain(serverRow), { id: 'size', status: 'ok', text: 'About 386177 changes to copy' }]));
  assert.deepEqual(untouched[0], serverRow);
  assert.equal(untouched.length, 2);
});

// ──
//    the card says the cause and the owner's fix in plain words instead of printing a raw
//    `population_*` code. The map lives in the switch half (public/js/machines-switch-view.js), which
//    the view model reads through `machinesSwitchCall`, so these cases drive the SHIPPED realm above.
// The closed set lib/population-runtime.js can record in `lastAttempts`: every BUSINESS_STATUS key
// (:100-129, 26 of them), plus population_configuration_changed — safeAttemptCode (:146) flattens
// anything else. The list is the input surface: a code missing from it is a code no card can read.
const SYNC_CODES = [
  'population_peer_required', 'population_source_invalid', 'population_source_self', 'population_source_unknown',
  'population_interest_invalid', 'population_revision_invalid', 'population_assignment_mismatch', 'population_moved',
  'population_assignment_newer', 'population_setup_required', 'population_role_unavailable', 'population_ambient_disabled',
  'population_capacity_reached', 'population_request_invalid', 'population_request_too_large', 'population_target_invalid',
  'population_transport_failed', 'population_transport_unavailable', 'population_redirect_refused', 'population_response_invalid',
  'population_response_too_large', 'population_interest_refused', 'population_cancelled', 'population_ack_expired',
  'population_clock_unavailable', 'population_deadline_exceeded', 'population_configuration_changed',
];
const T1_RAW_CODE = /\b[a-z]+(_[a-z0-9]+)+\b/;
const T1_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/i;
const T1_REV = /\brev \d/;
const T1_SHA = /\b[0-9a-f]{7}\b/;
const T1_SCRIPT = /bin\//;
/** A reachable row whose coordinator lane has failed 3 times in a row, with the code under test. */
const syncRow = (code) => ({
  instanceId: 'box-a', displayName: 'box-a', health: 'reachable',
  coordinatorSync: { ok: false, code: code, consecutiveFailures: 3, at: NOW },
});
/** The page's facts with the coordinator's own row named, so a sentence can name it. */
const syncFacts = () => facts({ rows: [{ instanceId: 'hub-1', displayName: 'Laptop A', health: 'reachable', lastSeenAt: NOW }] });

test('the assignment-mismatch card names the row and the coordinator', () => {
  const status = R.machinesCardStatus(syncRow('population_assignment_mismatch'), syncFacts());
  assert.equal(
    status.text,
    "Reachable, but box-a and this machine have different copies of the main-machine list (usually after a "
      + "machine's id changed), so shared history can't sync. To fix: open Fleet settings on Laptop A and click Apply.",
  );
  // The raw code is still on the status — the card's technical details render it.
  assert.equal(status.code, 'population_assignment_mismatch');
  assert.equal(status.tone, 'warn');
  assert.equal(status.section, 'details');
  // No coordinator resolves from the facts: the row's own name stands in for it (the row IS the
  // coordinator in that branch), never a raw instance id.
  const bare = R.machinesCardStatus(syncRow('population_assignment_mismatch'), { now: NOW });
  assert.ok(bare.text.endsWith('open Fleet settings on box-a and click Apply.'), bare.text);
});

test('every coordinator-sync code reads one plain sentence — cause, then an owner step — never a raw code', () => {
  const f = syncFacts();
  for (const code of SYNC_CODES.concat(['population_never_heard_of_it', ''])) {
    const status = R.machinesCardStatus(syncRow(code), f);
    const text = status.text;
    assert.ok(text && text.length > 0, `${code} has no text`);
    assert.equal(text.indexOf('population_'), -1, `${code} leaks a raw code: ${text}`);
    assert.ok(!T1_RAW_CODE.test(text), `${code} leaks a raw code: ${text}`);
    assert.ok(!T1_UUID.test(text) && !T1_REV.test(text) && !T1_SHA.test(text) && !T1_SCRIPT.test(text), `${code}: ${text}`);
    // A fix step may name ONE control — Fleet settings' Apply, which really exists
    // (public/js/fleet-settings-view.js:269, wired at :711). Every other code states no step it
    // cannot keep: it falls to the generic sentence, which names no control.
    if (text.indexOf('To fix:') >= 0) {
      assert.ok(text.indexOf('open Fleet settings') >= 0 && text.indexOf('click Apply') >= 0, `${code} names an unverified step: ${text}`);
    } else {
      assert.ok(text.indexOf('It retries on its own') >= 0, `${code} names neither a step nor the retry: ${text}`);
    }
  }
  // The generic sentence names the coordinator when the facts carry one, and never invents one.
  assert.equal(
    R.machinesCardStatus(syncRow('population_transport_failed'), f).text,
    'Reachable, but coordinator sync with Laptop A keeps failing. It retries on its own.',
  );
  assert.equal(
    R.machinesCardStatus(syncRow('population_deadline_exceeded'), { now: NOW }).text,
    'Reachable, but coordinator sync keeps failing. It retries on its own.',
  );
});

test('the raw code stays reachable on the status (card technical details), never in the sentence', () => {
  const f = syncFacts();
  for (const code of SYNC_CODES) {
    const status = R.machinesCardStatus(syncRow(code), f);
    assert.equal(status.code, code, `${code} is not kept on the status`);
    assert.equal(status.text.indexOf(code), -1, `${code} still appears in the sentence`);
  }
  // A code that arrives with a suffix (the runtime's own "code:detail" shape) still reads its sentence
  // and keeps the code verbatim on the status.
  const suffixed = R.machinesCardStatus(syncRow('population_transport_failed: dial timed out'), f);
  assert.equal(suffixed.text.indexOf('population_'), -1, suffixed.text);
  assert.equal(suffixed.code, 'population_transport_failed: dial timed out');
});

// ── Degradation: an OLDER server still renders the same sentences ────────
test('an older server (no steps/eta fields) still reads a step line, counts and "estimating…"', () => {
  const older = R.machinesVmSwitchTruth(withSwitch({ phase: 'copying', targetId: 'box-b', cancellable: true, progress: { total: 9942 } }));
  assert.equal(older.stepText, '1 Copy memory · 2 Copy session list · 3 Switch over · 4 History backfill (background)');
  assert.equal(older.stepNumber, 1, 'the pivot gate is the step that is claimed to be moving');
  assert.equal(older.counts, '', 'nothing is claimed that was not measured');
  assert.equal(older.eta, 'estimating…', 'no eta is invented');
  assert.deepEqual(plain(older.chip), { tone: 'muted', text: 'Copying' });
  assert.match(older.safety, /^Safe to leave running\. Until step 3, Cancel puts everything back/);
  // With per-domain counts the older shape still measures what it has.
  const withDomains = R.machinesVmSwitchTruth(withSwitch({ phase: 'copying', targetId: 'box-b', progress: { total: 5, domains: { brain: 0, conversation: 0, history: 5 } } }));
  assert.equal(withDomains.counts, 'memory done · session list done · history 5 left');
  assert.equal(withDomains.stepNumber, 3, 'the switch step is next');
  // After the pivot the history count says so, and the step list moves on.
  const afterPivot = R.machinesVmSwitchTruth(withSwitch({ phase: 'ready', targetId: 'box-b', progress: { total: 5, domains: { brain: 0, conversation: 0, history: 44799 } } }));
  assert.equal(afterPivot.counts, 'memory done · session list done · history 44,799 left (after the switch)');
  // The older view carries no `oldPrimaryId`, so the sentence names no machine it cannot name.
  assert.equal(afterPivot.safety, 'Safe to leave running. Until step 3, Cancel puts everything back and nothing is lost. '
    + 'After step 3, box-b-1 is the coordinator and the old coordinator keeps a copy.');
});

// ── the Machines file list ─────
// The rule this replaces ("no lag may add a <script> tag — index.html, m/index.html and sw.js are
// byte-pinned", public/js/fleet-settings-view.js:737-751) is retired: the pin is REGION-scoped, binding
// only a manifest's own script group (tools/split-file/browser-delivery.js), and a
// named cohesive file loaded right after its parent on both pages was already the shipped pattern. What
// must hold now is parity, not absence: one Machines list, one order, on both shells, and every src a
// real file.
const MACHINES_FILES = [
  'js/machine-pool-hub-bridge.js',
  'js/machine-pool-shared.js',
  'js/machines-view-model.js',
  // Each split child immediately after its parent.
  'js/machines-switch-view.js',
  'js/machines-card-html.js',
  'js/fleet-settings-view.js',
  'js/machine-access-shared.js',
  'js/machine-hub-presenter.js',
  'js/machine-hub-switch-words.js',
];

function pageScripts(page) {
  return [...fs.readFileSync(path.join(ROOT, page), 'utf8').matchAll(/<script[^>]*src="([^"]+)"/g)]
    .map((m) => m[1].split('?')[0].replace(/^\//, ''));
}

test('both pages load the SAME Machines file list in the SAME order, and every src exists', () => {
  for (const page of ['public/index.html', 'public/m/index.html']) {
    const srcs = pageScripts(page);
    assert.deepEqual(srcs.filter((s) => MACHINES_FILES.includes(s)), MACHINES_FILES,
      `${page} loads the Machines run in one order`);
    for (const s of srcs.filter((u) => !/^[a-z]+:/i.test(u))) {
      assert.ok(fs.existsSync(path.join(ROOT, 'public', s)), `${page}: ${s} exists`);
    }
  }
  // The offline shell precaches the same SET (its list is a precache allowlist, not a load order).
  const sw = fs.readFileSync(path.join(ROOT, 'public', 'm', 'sw.js'), 'utf8');
  for (const rel of MACHINES_FILES) {
    assert.ok(sw.includes("'/" + rel + '?v=__CTM_MOBILE_ASSET__\''), `public/m/sw.js precaches ${rel}`);
  }
  // The two frozen pages may not grow (lint/file-size.config.json freeze), and the five files this split
  // touches stay inside the 1500-line cap the same lint enforces. Both pages sit below the frozen
  // ledger: the hand-written "Add machine" submit copies moved into the ONE shared flow
  // (machinesPairRun, machine-access-shared.js), the Join-a-pool flow moved into its own classic script
  // (public/js/machine-join-pool.js), and later rounds (the /api/owner-presence read and the Search box
  // on the Machines card, the watchdog health-notes block) each added a few guarded call sites there.
  // Each page is re-pinned at its current measured length and may still not grow.
  const lines = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').length - 1;
  assert.equal(lines('public/js/app/machines-page.js'), 2552, 'the desktop page is frozen');
  assert.equal(lines('public/m/machines.js'), 2143, 'the phone page is frozen');
  for (const rel of FILES) assert.ok(lines(rel) <= 1500, `${rel} is ${lines(rel)} lines`);
});
