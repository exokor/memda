'use strict';

// Claude Code adapter tests:
//   - a documented StopFailure/rate_limit payload becomes a weekly fact with the parsed reset.
//   - the documented screens (limit menu, reordered menu, footerless menu, waiting, stale,
//     composer) map to the right LimitUi, and cancelKey is esc only behind "Esc to cancel".
//     Plus: a running turn is unknown (never typed into), waiting without a composer row has a
//     null draft, a wrapped limit line is rejoined, and a kind-less message is `unknown`.
//   - selfContinueFromHook fires only for the documented quota_auto_resume_fired notification.
//   - probeIdentity runs only `claude auth status --json` and returns a sha256, never an email.
//   - the module satisfies the adapter contract (validateAdapter).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const adapter = require('../lib/usage-limit/adapters/claude-code');
const { validateAdapter } = require('../lib/usage-limit/types');
const { hasSelectorDialog } = require('../lib/terminal-composer');
const { detectActivelyGenerating } = require('../workers/state-detectors/claude-code');

// 10:00 America/Los_Angeles (PST, UTC-8) == 18:00 UTC, a Friday.
const AT = Date.UTC(2026, 10, 27, 18, 0, 0);
const LA = 'America/Los_Angeles';
const WEEKLY_RESET_MS = Date.UTC(2026, 10, 30, 19, 0, 0); // Nov 30 11:00 America/Los_Angeles

function rowsOf(text) {
  return String(text)
    .split('\n')
    .map((line) => ({ text: line, wrapped: false, dim: false }));
}

function screenOf(text, rows) {
  return { text, rows: rows === undefined ? rowsOf(text) : rows };
}

// ---------------------------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------------------------

test('the adapter passes validateAdapter and carries the documented constants', () => {
  assert.doesNotThrow(() => validateAdapter(adapter));
  assert.equal(adapter.providerId, 'claude-code');
  assert.equal(adapter.resumeText, 'continue');
  assert.equal(adapter.selfContinues, true);
  assert.equal(adapter.usageSource, null);
  // The human name for the typed excerpt line lives on the ADAPTER, so the generic
  // core holds no provider spelling (the service line falls back to the id when a name is absent).
  assert.equal(adapter.displayName, 'Claude Code');
  // The CLI harness this provider serves, in the LAUNCHER's spelling
  // (lib/program/lane-launch.js#HARNESS_AGENT) — provider data the registry reads, never a core table.
  assert.deepEqual(adapter.harnesses, ['claude-code']);
});

// ---------------------------------------------------------------------------------------------
// hook facts
// ---------------------------------------------------------------------------------------------

test('a documented StopFailure/rate_limit payload becomes a weekly fact', () => {
  const payload = {
    hook_event_name: 'StopFailure',
    error: 'rate_limit',
    last_assistant_message: "You've hit your weekly limit · resets Nov 30, 11am (America/Los_Angeles)",
  };
  // The explicit zone in the message wins in both box zones.
  for (const timeZone of [LA, 'UTC']) {
    const fact = adapter.factFromHook({ route: 'stop', payload, at: AT }, { timeZone });
    assert.deepEqual(fact, {
      providerId: 'claude-code',
      limitKind: 'weekly',
      resetsAtMs: WEEKLY_RESET_MS,
      resetText: 'Nov 30, 11am (America/Los_Angeles)',
      paidOptionOffered: false,
      source: 'hook',
      at: AT,
    }, `timeZone=${timeZone}`);
  }
});

test('the message may arrive in error_details instead of last_assistant_message', () => {
  const payload = {
    hook_event_name: 'StopFailure',
    error: 'rate_limit',
    error_details: "You've hit your session limit · resets 3:45pm",
  };
  const fact = adapter.factFromHook({ route: 'stop', payload, at: AT }, { timeZone: LA });
  assert.equal(fact.limitKind, 'session');
  assert.equal(fact.source, 'hook');
  assert.equal(fact.resetsAtMs, Date.UTC(2026, 10, 27, 23, 45, 0)); // next 3:45pm PST
});

test('a rate_limit with no documented limit message is transient throttling, not a fact', () => {
  const payload = {
    hook_event_name: 'StopFailure',
    error: 'rate_limit',
    last_assistant_message: 'Overloaded: retrying in a moment.',
  };
  assert.equal(adapter.factFromHook({ route: 'stop', payload, at: AT }, { timeZone: LA }), null);
});

test('the hook message scan applies the same painted-line rule', () => {
  const weekly = "You've hit your weekly limit · resets Nov 30, 11am (America/Los_Angeles)";
  const event = (last_assistant_message) => ({ route: 'stop', payload: { hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message }, at: AT });
  const painted = adapter.factFromHook(event(`⎿  ${weekly}`), { timeZone: 'UTC' });
  assert.equal(painted.limitKind, 'weekly');
  assert.equal(painted.resetsAtMs, WEEKLY_RESET_MS);
  assert.equal(adapter.factFromHook(event(`the agent said ${weekly}`), { timeZone: 'UTC' }), null);
  assert.equal(adapter.factFromHook(event(`\`${weekly}\``), { timeZone: 'UTC' }), null);
});

test('an unrelated StopFailure error is not a limit fact', () => {
  const payload = {
    hook_event_name: 'StopFailure',
    error: 'server_error',
    last_assistant_message: "You've hit your weekly limit · resets Nov 30, 11am (America/Los_Angeles)",
  };
  assert.equal(adapter.factFromHook({ route: 'stop', payload, at: AT }, { timeZone: LA }), null);
});

test('a non-StopFailure event is not a limit fact', () => {
  const payload = { hook_event_name: 'Stop', error: 'rate_limit', last_assistant_message: "You've hit your session limit · resets 3:45pm" };
  assert.equal(adapter.factFromHook({ route: 'stop', payload, at: AT }, { timeZone: LA }), null);
});

// ---------------------------------------------------------------------------------------------
// screen fixtures
// ---------------------------------------------------------------------------------------------

const MENU_FOOTER = 'Enter to confirm · Esc to cancel';
const MENU_LIMIT_LINE = "You've hit your session limit · resets 3:45pm";

test('the documented limit menu reads as menu/esc, and offers a paid option', () => {
  const text = [
    MENU_LIMIT_LINE,
    '',
    'What do you want to do?',
    '1. Stop and wait for limit to reset',
    '2. Wait here, then continue automatically at Nov 30, 11am',
    '3. Switch to usage credits',
    '',
    MENU_FOOTER,
  ].join('\n');
  const screen = screenOf(text);
  assert.deepEqual(adapter.readUi(screen), { ui: 'menu', cancelKey: 'esc', draft: null });
  const fact = adapter.factFromScreen(screen, AT, { timeZone: LA });
  assert.equal(fact.limitKind, 'session');
  assert.equal(fact.paidOptionOffered, true);
  assert.equal(fact.source, 'screen');
  assert.equal(fact.resetsAtMs, Date.UTC(2026, 10, 27, 23, 45, 0));
});

test('the same menu with the credits row first is still menu/esc (row order is never read)', () => {
  const text = [
    MENU_LIMIT_LINE,
    '2. Wait here, then continue automatically at Nov 30, 11am',
    '1. Switch to usage credits',
    '3. Stop and wait for limit to reset',
    'What do you want to do?',
    MENU_FOOTER,
  ].join('\n');
  assert.deepEqual(adapter.readUi(screenOf(text)), { ui: 'menu', cancelKey: 'esc', draft: null });
});

test('a limit menu with no footer advertises no cancel key', () => {
  const text = [
    MENU_LIMIT_LINE,
    'What do you want to do?',
    '1. Stop and wait for limit to reset',
    '2. Switch to usage credits',
  ].join('\n');
  assert.deepEqual(adapter.readUi(screenOf(text)), { ui: 'menu', cancelKey: null, draft: null });
});

test('the wait line over an empty composer is waiting with an empty draft', () => {
  const text = 'Continuing automatically at 3:45pm · Esc to cancel';
  assert.deepEqual(adapter.readUi(screenOf(text, [{ text: '❯ ', wrapped: false, dim: false }])), {
    ui: 'waiting', cancelKey: null, draft: '',
  });
});

test('the short wait line is waiting too', () => {
  const text = 'Continuing shortly · Esc to cancel';
  assert.equal(adapter.readUi(screenOf(text, [{ text: '❯ ', wrapped: false, dim: false }])).ui, 'waiting');
});

test('the post-sleep stale screen reads as stale', () => {
  const text = ['Your usage limit has reset', '', 'Press enter to continue'].join('\n');
  assert.deepEqual(adapter.readUi(screenOf(text)), { ui: 'stale', cancelKey: null, draft: null });
});

test('composer rows read as composer with their draft', () => {
  const text = '❯ continue';
  assert.deepEqual(adapter.readUi(screenOf(text, [{ text: '❯ continue', wrapped: false, dim: false }])), {
    ui: 'composer', cancelKey: null, draft: 'continue',
  });
});

test('a numbered dialog is neither the limit menu nor a composer', () => {
  // The prompt-glyph row is what makes this fixture interesting: an unguarded composer rule reads
  // "❯ 1. Yes" as a draft. It is a choice option, so the screen is a dialog, never a draft.
  const text = ['What do you want to do?', '❯ 1. Yes', '  2. No'].join('\n');
  const rows = rowsOf(text);
  const ui = adapter.readUi({ text, rows });
  assert.notEqual(ui.ui, 'menu');
  assert.notEqual(ui.ui, 'composer');
  assert.deepEqual(ui, { ui: 'unknown', cancelKey: null, draft: null });
  assert.equal(adapter.factFromScreen({ text, rows }, AT, { timeZone: LA }), null);
});

test('any other live selector dialog is unknown, never a composer', () => {
  const rows = [
    { text: '❯ No, exit', wrapped: false, dim: false },
    { text: '  Yes, I trust this folder', wrapped: false, dim: false },
    { text: 'Enter to confirm · Esc to cancel', wrapped: false, dim: false },
  ];
  assert.equal(hasSelectorDialog(rows), true);
  const ui = adapter.readUi({ text: rows.map((row) => row.text).join('\n'), rows });
  assert.deepEqual(ui, { ui: 'unknown', cancelKey: null, draft: null });
});

test('a limit message above the last 20 non-empty lines does not count', () => {
  const filler = Array.from({ length: 40 }, (_, i) => `ordinary output line ${i}`);
  const text = [MENU_LIMIT_LINE, ...filler].join('\n');
  assert.equal(adapter.factFromScreen({ text, rows: null }, AT, { timeZone: LA }), null);

  // The same line at the bottom of the tail is a fact, so the fixture is meaningful.
  const near = [...filler, MENU_LIMIT_LINE].join('\n');
  const fact = adapter.factFromScreen({ text: near, rows: null }, AT, { timeZone: LA });
  assert.equal(fact.limitKind, 'session');
});

test('unreadable rows can never give a composer or a waiting draft', () => {
  assert.deepEqual(adapter.readUi({ text: '❯ continue', rows: null }), {
    ui: 'unknown', cancelKey: null, draft: null,
  });
  assert.deepEqual(adapter.readUi({ text: 'Continuing shortly · Esc to cancel', rows: null }), {
    ui: 'unknown', cancelKey: null, draft: null,
  });
  // The text-only rules still hold with unreadable rows.
  assert.equal(adapter.readUi({ text: ['Your usage limit has reset', 'Press enter to continue'].join('\n'), rows: null }).ui, 'stale');
  assert.equal(adapter.readUi({ text: [MENU_LIMIT_LINE, 'What do you want to do?', '1. Stop and wait for limit to reset', MENU_FOOTER].join('\n'), rows: null }).ui, 'menu');
});

test('the documented model and generic limit forms map to their kinds', () => {
  const cases = [
    ["You've hit your Opus limit · resets 3:45pm", 'model'],
    ["You've hit your Sonnet limit · resets Mon 12:00am", 'model'],
    ['Usage limit reached · limit resets 3:45pm', 'unknown'],
    ["You've hit your five-hour limit · resets 3:45pm", 'unknown'],
  ];
  for (const [line, kind] of cases) {
    const fact = adapter.factFromScreen({ text: line, rows: null }, AT, { timeZone: LA });
    assert.equal(fact.limitKind, kind, line);
  }
});

test('a curly apostrophe is the same message', () => {
  const fact = adapter.factFromScreen({ text: 'You’ve hit your session limit · resets 3:45pm', rows: null }, AT, { timeZone: LA });
  assert.equal(fact.limitKind, 'session');
  assert.equal(fact.resetsAtMs, Date.UTC(2026, 10, 27, 23, 45, 0));
});

test('ANSI colour codes around the message do not defeat recognition', () => {
  const text = `\u001b[1m${MENU_LIMIT_LINE}\u001b[0m`;
  const fact = adapter.factFromScreen({ text, rows: null }, AT, { timeZone: LA });
  assert.equal(fact.limitKind, 'session');
  assert.equal(fact.resetText, '3:45pm');
});

test('a running turn is unknown, never waiting and never a composer', () => {
  // The wait line lingers in the tail after the session already continued, next to a live busy status.
  const text = [
    '✻ Thinking… (18s · ↓ 1.2k tokens)',
    'Continuing automatically at 3:45pm · Esc to cancel',
    '❯ ',
  ].join('\n');
  assert.equal(detectActivelyGenerating(text), true);
  assert.deepEqual(adapter.readUi({ text, rows: rowsOf(text) }), { ui: 'unknown', cancelKey: null, draft: null });

  // A busy turn above a composer holding text is unknown too -- nothing may be typed into it.
  const busyComposer = ['✻ Running tests… (5s)', '❯ continue'].join('\n');
  assert.equal(detectActivelyGenerating(busyComposer), true);
  assert.equal(adapter.readUi({ text: busyComposer, rows: rowsOf(busyComposer) }).ui, 'unknown');

  // The busy check outranks menu and stale too -- they are the two states that make the core
  // send Esc or Enter, and their lines can linger while the session has already moved on.
  const menuPlusBusy = [MENU_LIMIT_LINE, 'What do you want to do?', '1. Stop and wait for limit to reset', MENU_FOOTER, '✻ Thinking… (18s)'].join('\n');
  assert.equal(detectActivelyGenerating(menuPlusBusy), true);
  assert.equal(adapter.readUi({ text: menuPlusBusy, rows: rowsOf(menuPlusBusy) }).ui, 'unknown');
  const stalePlusBusy = ['Your usage limit has reset', 'Press enter to continue', '✻ Thinking… (18s)'].join('\n');
  assert.equal(detectActivelyGenerating(stalePlusBusy), true);
  assert.equal(adapter.readUi({ text: stalePlusBusy, rows: rowsOf(stalePlusBusy) }).ui, 'unknown');
  // The same screens without the busy line keep their states, so the fixtures are meaningful.
  const menuQuiet = [MENU_LIMIT_LINE, 'What do you want to do?', '1. Stop and wait for limit to reset', MENU_FOOTER].join('\n');
  assert.equal(adapter.readUi({ text: menuQuiet, rows: rowsOf(menuQuiet) }).ui, 'menu');
  const staleQuiet = ['Your usage limit has reset', 'Press enter to continue'].join('\n');
  assert.equal(adapter.readUi({ text: staleQuiet, rows: rowsOf(staleQuiet) }).ui, 'stale');
});

test('waiting with readable rows but no composer row has a null draft', () => {
  const text = 'Continuing automatically at 3:45pm · Esc to cancel';
  const rows = [{ text, wrapped: false, dim: false }];
  assert.deepEqual(adapter.readUi({ text, rows }), { ui: 'waiting', cancelKey: null, draft: null });
});

test('a wrapped limit line is rejoined before the reset portion is taken', () => {
  const wraps = [
    // The zone moved to its own line.
    ["You've hit your weekly limit · resets Nov 30, 11am", '(America/Los_Angeles)'],
    // The line ends mid-parenthesis.
    ["You've hit your weekly limit · resets Nov 30, 11am (America/Los_Angeles", ')'],
    // The zone name itself is split.
    ["You've hit your weekly limit · resets Nov 30, 11am (America/Los", '_Angeles)'],
  ];
  for (const lines of wraps) {
    // timeZone UTC proves the zone was recovered from the wrap, not the box.
    const fact = adapter.factFromScreen({ text: lines.join('\n'), rows: null }, AT, { timeZone: 'UTC' });
    assert.equal(fact.limitKind, 'weekly', lines.join('|'));
    assert.equal(fact.resetText, 'Nov 30, 11am (America/Los_Angeles)', lines.join('|'));
    assert.equal(fact.resetsAtMs, WEEKLY_RESET_MS, lines.join('|'));
  }
});

test('a kind-less "You\'ve hit your limit" message is unknown', () => {
  const fact = adapter.factFromScreen({ text: "You've hit your limit · resets 3:45pm", rows: null }, AT, { timeZone: LA });
  assert.equal(fact.limitKind, 'unknown');
  assert.equal(fact.resetsAtMs, Date.UTC(2026, 10, 27, 23, 45, 0));
  assert.equal(fact.resetText, '3:45pm');
});

test('only a painted limit line counts; a quoted copy does not', () => {
  const weekly = "You've hit your weekly limit · resets Nov 30, 11am (America/Los_Angeles)";
  // The TUI's "⎿" arm (and any other decoration) may precede a painted line.
  for (const painted of [`⎿  ${weekly}`, `· ${weekly}`, `   ${weekly}`]) {
    const fact = adapter.factFromScreen({ text: painted, rows: null }, AT, { timeZone: 'UTC' });
    assert.equal(fact && fact.limitKind, 'weekly', painted);
    assert.equal(fact.resetsAtMs, WEEKLY_RESET_MS, painted);
  }
  // Prose and quoted copies are the agent talking ABOUT a limit, not the CLI painting one.
  const quoted = [
    `the agent said ${weekly}`,
    `\`${weekly}\``,
    `"${weekly}"`,
    `> ${weekly}`,
    `[${weekly}]`,
    "the agent said You've hit your session limit · resets 3:45pm",
  ];
  for (const text of quoted) {
    assert.equal(adapter.factFromScreen({ text, rows: null }, AT, { timeZone: LA }), null, text);
  }
  // The generic form is anchored the same way.
  assert.equal(adapter.factFromScreen({ text: 'Usage limit reached · limit resets 3:45pm', rows: null }, AT, { timeZone: LA }).limitKind, 'unknown');
  assert.equal(adapter.factFromScreen({ text: 'the log said Usage limit reached · limit resets 3:45pm', rows: null }, AT, { timeZone: LA }), null);
});

test('a wrap between the date and the time is rejoined, not read as midnight', () => {
  const wraps = [
    ["You've hit your weekly limit · resets Nov 30,", '11am (America/Los_Angeles)'],
    ["You've hit your weekly limit · resets Nov 30", '11am (America/Los_Angeles)'],
  ];
  for (const lines of wraps) {
    // timeZone UTC proves the zone came from the wrap; 08:00 UTC would be midnight in the message's own zone.
    const fact = adapter.factFromScreen({ text: lines.join('\n'), rows: null }, AT, { timeZone: 'UTC' });
    assert.equal(fact.limitKind, 'weekly', lines.join('|'));
    assert.equal(fact.resetsAtMs, WEEKLY_RESET_MS, lines.join('|'));
    assert.notEqual(fact.resetsAtMs, Date.UTC(2026, 10, 30, 8, 0, 0), lines.join('|'));
  }
});

// ---------------------------------------------------------------------------------------------
// self-continue hook
// ---------------------------------------------------------------------------------------------

test('selfContinueFromHook fires only for quota_auto_resume_fired', () => {
  const notification = (type) => ({ route: 'notification', payload: { hook_event_name: 'Notification', notification_type: type } });
  assert.equal(adapter.selfContinueFromHook(notification('quota_auto_resume_fired')), true);
  assert.equal(adapter.selfContinueFromHook(notification('quota_auto_resume_stale')), false);
  assert.equal(adapter.selfContinueFromHook(notification('quota_auto_resume_disabled')), false);
  assert.equal(adapter.selfContinueFromHook({ route: 'stop', payload: { hook_event_name: 'StopFailure', notification_type: 'quota_auto_resume_fired' } }), false);
  assert.equal(adapter.selfContinueFromHook(null), false);
});

// ---------------------------------------------------------------------------------------------
// identity probe
// ---------------------------------------------------------------------------------------------

function fakeExecFile(result) {
  const calls = [];
  const execFile = (file, args, options, callback) => {
    calls.push({ file, args, options });
    process.nextTick(() => callback((result && result.error) || null, (result && result.stdout) || '', (result && result.stderr) || ''));
  };
  return { calls, execFile };
}

test('probeIdentity runs exactly `claude auth status --json` and returns a sha256', async () => {
  const { calls, execFile } = fakeExecFile({
    stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'Dev@Example.test', orgId: 'org-1' }),
  });
  const result = await adapter.probeIdentity({ runCommand: execFile, env: {} });
  assert.deepEqual(calls[0].file, 'claude');
  assert.deepEqual(calls[0].args, ['auth', 'status', '--json']);
  assert.equal(calls[0].options.timeout, 15_000);
  assert.match(result.identityRef, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(result), ['identityRef']);
  // The raw email appears nowhere in the result.
  assert.equal(JSON.stringify(result).includes('Dev@Example.test'), false);
  assert.equal(JSON.stringify(result).includes('example.test'), false);
});

test('the same email under two orgs gives two different refs', async () => {
  const stdout = (orgId) => JSON.stringify({ loggedIn: true, email: 'dev@example.test', orgId });
  const a = await adapter.probeIdentity({ runCommand: fakeExecFile({ stdout: stdout('org-1') }).execFile, env: {} });
  const b = await adapter.probeIdentity({ runCommand: fakeExecFile({ stdout: stdout('org-2') }).execFile, env: {} });
  assert.match(a.identityRef, /^[0-9a-f]{64}$/);
  assert.notEqual(a.identityRef, b.identityRef);
  // The email is case-insensitive: the same account hashes the same.
  const c = await adapter.probeIdentity({ runCommand: fakeExecFile({ stdout: stdout('org-1') }).execFile, env: {} });
  assert.equal(a.identityRef, c.identityRef);
});

test('not logged in, a timeout, or unparsable output all answer null', async () => {
  const loggedOut = fakeExecFile({ stdout: JSON.stringify({ loggedIn: false, email: '' }) });
  assert.deepEqual(await adapter.probeIdentity({ runCommand: loggedOut.execFile, env: {} }), { identityRef: null });

  const timedOut = fakeExecFile({ error: Object.assign(new Error('killed'), { killed: true }), stdout: '' });
  assert.deepEqual(await adapter.probeIdentity({ runCommand: timedOut.execFile, env: {} }), { identityRef: null });

  const garbage = fakeExecFile({ stdout: 'not json at all' });
  assert.deepEqual(await adapter.probeIdentity({ runCommand: garbage.execFile, env: {} }), { identityRef: null });

  const threw = { runCommand: () => { throw new Error('ENOENT'); } };
  assert.deepEqual(await adapter.probeIdentity(threw), { identityRef: null });
});

test('the probe bounds the child with an unignorable kill and needs an injected runner', async () => {
  let seen = null;
  const runCommand = (_file, _args, options, callback) => { seen = options; callback(null, ''); };
  assert.deepEqual(await adapter.probeIdentity({ runCommand, env: {} }), { identityRef: null });
  assert.equal(seen.timeout, 15000);
  assert.equal(seen.killSignal, 'SIGKILL');
  // No runner injected: the adapter launches nothing itself and answers null at once.
  assert.deepEqual(await adapter.probeIdentity({ env: {} }), { identityRef: null });
});

test('the probe env drops the API-key variables and keeps the rest', async () => {
  const { calls, execFile } = fakeExecFile({ stdout: JSON.stringify({ loggedIn: true, email: 'dev@example.test' }) });
  await adapter.probeIdentity({
    runCommand: execFile,
    env: { ANTHROPIC_API_KEY: 'sk-secret', ANTHROPIC_AUTH_TOKEN: 'tok', HOME: '/home/example' },
  });
  assert.equal('ANTHROPIC_API_KEY' in calls[0].options.env, false);
  assert.equal('ANTHROPIC_AUTH_TOKEN' in calls[0].options.env, false);
  assert.equal(calls[0].options.env.HOME, '/home/example');
});

test('two limit messages in the tail: the newest one wins', () => {
  const adapter = require('../lib/usage-limit/adapters/claude-code');
  const at = Date.UTC(2026, 10, 27, 18, 0, 0); // 10:00 AM PT
  const text = [
    "You've hit your session limit · resets 10:30am",
    '❯ continue',
    "You've hit your weekly limit · resets Nov 30, 11am (America/Los_Angeles)",
  ].join('\n');
  const fact = adapter.factFromScreen({ text, rows: null }, at, { timeZone: 'America/Los_Angeles' });
  assert.equal(fact.limitKind, 'weekly');
  assert.equal(fact.resetsAtMs, Date.UTC(2026, 10, 30, 19, 0, 0));
});
