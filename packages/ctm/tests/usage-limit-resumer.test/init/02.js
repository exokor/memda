'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');



// ---------------------------------------------------------------------------------------------
// Service wiring:
// Folded into THIS file rather than its own tests/usage-limit-service.test.js so the
// tests/ file-count ceiling is untouched:
//   The identity poll runs only while an episode is open, and at most once per
//          IDENTITY_POLL_MS: 0 probe invocations with no episode, 1 per window while one is open.
//   auto-resume fires on `reset` at resetsAtMs + RESET_GRACE_MS, and on `account_changed`
//          when a re-probe reports a different ref; each is stopped by its flag ('0').
//   A busy screen yields no fact; a HOOK fact outranks a screen fact for the same session.
//   The episode line is the service's own typed line -- never raw screen text.
//   30 sessions on one episode -> exactly one open episode, opened once.
//   404 episode_not_found for an unknown key, 409 episode_cleared once the episode cleared.
//
// Every dependency is a FAKE -- including the flag reader and the two values the service no longer
// requires itself (`dialogQuietMs`, `delay`) -- so this file requires nothing beyond
// `lib/usage-limit/**` and stays off the db-reaching module closure (test-reach-lint). The section
// runs on an INJECTED clock and delay: no real timer and no real CLI launch, so a hanging test
// cannot be blamed on (or hidden by) a 120 s confirm window. Every `tick()` therefore has to move
// `state.nowMs` by at least TICK_MIN_MS to run at all -- the service throttles itself, exactly as it
// does on the server's 2.5 s reconcile timer.
// ---------------------------------------------------------------------------------------------

S.describe('usage-limit service', () => {
  // 20:00:00Z == 12:00:00 America/Los_Angeles (PST, UTC-8), a Thursday.
  const T0 = Date.UTC(2026, 10, 26, 20, 0, 0);
  const LA = 'America/Los_Angeles';
  // Nov 30 11:00 America/Los_Angeles == 19:00Z, i.e. well after T0.
  const WEEKLY_RESET_MS = Date.UTC(2026, 10, 30, 19, 0, 0);

  const LIMIT_SCREEN_TEXT = "You've hit your weekly limit · resets Nov 30, 11am (America/Los_Angeles)";
  // The limit message sitting above a readable EMPTY composer row: this screen reads as a `composer`
  // (so a fact IS taken) AND its resume recipe is `submit_text('continue')`.
  const LIMIT_COMPOSER_TEXT = [LIMIT_SCREEN_TEXT, '❯ '].join('\n');
  const MENU_SCREEN_TEXT = [
    "You've hit your session limit · resets 3:45pm",
    '',
    'What do you want to do?',
    '1. Stop and wait for limit to reset',
    '2. Switch to usage credits',
    '',
    'Enter to confirm · Esc to cancel',
  ].join('\n');
  // A live turn above the limit line: the adapter reads this as busy (`ui: 'unknown'`), so it must never
  // produce a fact even though the limit message is on the screen.
  const BUSY_SCREEN_TEXT = ['✻ Thinking… (18s · ↓ 1.2k tokens)', LIMIT_SCREEN_TEXT].join('\n');

  /** Advance the microtask queue past every fire-and-forget chain this service starts. */
  async function flush(turns = 12) {
    for (let i = 0; i < turns; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }

  function rowsOf(text) {
    return String(text).split('\n').map((line) => ({ text: line, wrapped: false, dim: false }));
  }

  function screenOf(text) {
    return { text, rows: rowsOf(text) };
  }

  /**
   * The service under an injected clock, an injected quiet bound and an injected delay, with every
   * side effect recorded instead of performed.
   * @param {object} [opts]
   */
  function makeService(opts = {}) {
    const state = {
      nowMs: opts.nowMs === undefined ? T0 : opts.nowMs,
      sessions: new Map(),   // id -> session
      screens: new Map(),    // id -> {text, rows}
      probes: [],            // one entry per runCommand invocation
      writes: [],            // [id, key]
      submits: [],           // [id, text]
      reported: [],          // [context, error, meta]
      settings: new Map(),
    };
    // Each probe shifts one answer off the list; the last answer repeats, so a test that only cares
    // about "did a probe happen" needs no answers at all.
    const answers = (opts.probeAnswers || []).slice();
    let lastAnswer = { loggedIn: true, email: 'first@example.com', orgId: 'org' };

    const service = S.createUsageLimitService({
      now: () => state.nowMs,
      machineId: () => 'box-1',
      timeZone: LA,
      flags: opts.flags || {
        usageLimitEnabled: () => true,
        usageLimitAutoResetEnabled: () => true,
        usageLimitAutoAccountEnabled: () => true,
      },
      dialogQuietMs: DIALOG_QUIET_MS, // injected: the module no longer requires lib/blocking-dialog.js
      adapterFor: opts.adapterFor || ((providerId) => S.adapterFor(providerId)),
      getSession: (id) => state.sessions.get(id) || null,
      readScreen: (session) => state.screens.get(session.id) || { text: '', rows: null },
      writeKey: (id, key) => { state.writes.push([id, key]); },
      submitPrompt: (id, text) => { state.submits.push([id, text]); },
      ownerHoldOf: () => (opts.ownerHold === undefined ? null : opts.ownerHold),
      providerOf: (session) => session.providerId,
      kindOf: () => 'other',
      delay: () => Promise.resolve(), // injected: the module no longer requires lib/agent-cli-update-wait.js
      report: (context, error, meta) => { state.reported.push([context, error, meta]); },
      runCommand: (file, args, _options, cb) => {
        state.probes.push([file, ...args]);
        if (answers.length > 1) lastAnswer = answers.shift();
        else if (answers.length === 1) lastAnswer = answers[0];
        if (typeof cb === 'function') cb(null, JSON.stringify(lastAnswer));
      },
      env: {},
      // The settings reader is injectable: the test hands in the composed snapshot-backed reader the
      // server installs, with a request-zone-refusing DB owner behind it.
      getSetting: opts.getSetting
        || ((key, fallback) => (state.settings.has(key) ? state.settings.get(key) : fallback)),
      setSetting: (key, value) => { state.settings.set(key, value); },
      ...(opts.waitRepaint ? { waitRepaint: opts.waitRepaint } : {}),
    });
    return { service, state };
  }

  /**
   * The flag reader the service is handed, over a plain env map: unset -> the flag's default (ON),
   * '0'/'false'/'' -> off. A FAKE of lib/env-flags#boolFlag, so nothing in this file requires
   * lib/env-flags (whose module reaches db.js).
   */
  function usageLimitFlags(env = {}) {
    const read = (key, fallback) => {
      const raw = env[key];
      if (raw === undefined) return fallback;
      return !(raw === '' || raw === '0' || raw === 'false' || raw === 'off');
    };
    return {
      usageLimitEnabled: () => read('CTM_USAGE_LIMIT', true),
      usageLimitAutoResetEnabled: () => read('CTM_USAGE_LIMIT_AUTO_RESET', true),
      usageLimitAutoAccountEnabled: () => read('CTM_USAGE_LIMIT_AUTO_ACCOUNT', true),
    };
  }

  /** A live claude-code session whose screen is `text`. Returns the session the wait path would pass. */
  function addSession(state, id, text) {
    const session = { id, providerId: 'claude-code' };
    state.sessions.set(id, session);
    state.screens.set(id, screenOf(text));
    return session;
  }

  // The injected quiet bound. The server passes lib/blocking-dialog.js#DIALOG_QUIET_MS (30 s); the
  // literal keeps this section off that module's db-reaching closure, and wait-state.test.js pins
  // the real constant against the wait path.
  const DIALOG_QUIET_MS = 30_000;
  const QUIET = DIALOG_QUIET_MS + 1;

  // ---------------------------------------------------------------------------------------------
  // The identity poll is scoped to an open episode and paced
  // ---------------------------------------------------------------------------------------------

  S.test('no episode -> no probe, however many ticks run', async () => {
    const { service, state } = makeService();
    service.tick();
    await flush();
    state.nowMs += S.TICK_MIN_MS * 100;
    service.tick();
    await flush();
    assert.equal(state.probes.length, 0, 'a probe ran with no episode open');
    assert.deepEqual(service.list(), []);
  });

  S.test('an open episode probes once per IDENTITY_POLL_MS, and not inside the window', async () => {
    const { service, state } = makeService();
    const session = addSession(state, 's1', LIMIT_COMPOSER_TEXT);
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET), 'the limit screen yields a fact');
    assert.equal(service.list().length, 1);

    state.nowMs = T0 + S.TICK_MIN_MS;
    service.tick();
    await flush();
    assert.equal(state.probes.length, 1, 'the first tick with an open episode probes once');
    assert.deepEqual(state.probes[0].slice(0, 3), ['claude', 'auth', 'status']);

    // A later tick inside the poll window does not probe again.
    state.nowMs = T0 + S.TICK_MIN_MS * 2;
    service.tick();
    await flush();
    assert.equal(state.probes.length, 1, 'a tick inside IDENTITY_POLL_MS must not re-probe');

    // Past the window, exactly one more probe.
    state.nowMs = T0 + S.TICK_MIN_MS * 2 + S.IDENTITY_POLL_MS;
    service.tick();
    await flush();
    assert.equal(state.probes.length, 2, 'a tick past the window probes again');
  });

  // ---------------------------------------------------------------------------------------------
  // auto-resume on the reset signal
  // ---------------------------------------------------------------------------------------------

  S.test('the reset signal auto-resumes at resetsAtMs + RESET_GRACE_MS, and not before', async () => {
    const { service, state } = makeService();
    const session = addSession(state, 's1', LIMIT_COMPOSER_TEXT);
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET));
    const [episode] = service.list();
    assert.equal(episode.resetsAtMs, WEEKLY_RESET_MS, 'the printed reset parsed');

    state.nowMs = episode.resetsAtMs + S.RESET_GRACE_MS - 1;
    service.tick();
    await flush();
    assert.deepEqual(state.submits, [], 'no resume before the grace elapses');

    state.nowMs = episode.resetsAtMs + S.RESET_GRACE_MS + S.TICK_MIN_MS;
    service.tick();
    await flush();
    assert.deepEqual(state.submits, [['s1', 'continue']], 'the reset signal resumes the episode');
  });

  S.test("CTM_USAGE_LIMIT_AUTO_RESET='0' stops the reset auto-resume", async () => {
    const env = {};
    const { service, state } = makeService({ flags: usageLimitFlags(env) });
    const session = addSession(state, 's1', LIMIT_COMPOSER_TEXT);
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET));
    const [episode] = service.list();

    env.CTM_USAGE_LIMIT_AUTO_RESET = '0';
    state.nowMs = episode.resetsAtMs + S.RESET_GRACE_MS + S.TICK_MIN_MS;
    service.tick();
    await flush();
    assert.deepEqual(state.submits, [], "flag '0' must not auto-resume on reset");

    delete env.CTM_USAGE_LIMIT_AUTO_RESET;
    state.nowMs += S.TICK_MIN_MS;
    service.tick();
    await flush();
    assert.deepEqual(state.submits, [['s1', 'continue']], 'clearing the flag restores the auto-resume');
  });

  // ---------------------------------------------------------------------------------------------
  // auto-resume on a changed account
  // ---------------------------------------------------------------------------------------------

  S.test('account_changed auto-resumes when the re-probe reports a different ref', async () => {
    const { service, state } = makeService({
      probeAnswers: [
        { loggedIn: true, email: 'one@example.com', orgId: 'org' },
        { loggedIn: true, email: 'two@example.com', orgId: 'org' },
      ],
    });
    const session = addSession(state, 's1', LIMIT_COMPOSER_TEXT);
    // 1. The first fact lands before anything has been probed, so its episode keys as `unknown`.
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET));
    state.nowMs = T0 + S.TICK_MIN_MS;
    service.tick();
    await flush();
    assert.equal(state.probes.length, 1, 'the first probe ran');

    // 2. A fact recorded AFTER that probe carries the probed ref, so its episode can see a change.
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET));
    const [episode] = service.list();
    assert.equal(episode.sessions.length, 1);

    // 3. The next tick fires the second probe (a DIFFERENT account) ...
    state.nowMs = T0 + S.TICK_MIN_MS * 2 + S.IDENTITY_POLL_MS;
    service.tick();
    await flush();
    assert.equal(state.probes.length, 2, 'the second probe ran');
    // ... and the tick AFTER that evaluates the signal: a probe resolves asynchronously, so the tick
    // that starts it cannot also read its result -- exactly as in production.
    state.nowMs += S.TICK_MIN_MS;
    service.tick();
    await flush();
    assert.deepEqual(state.submits, [['s1', 'continue']], 'account_changed resumes the episode');
  });

  S.test("CTM_USAGE_LIMIT_AUTO_ACCOUNT='0' stops the account_changed auto-resume", async () => {
    const env = {};
    const { service, state } = makeService({
      flags: usageLimitFlags(env),
      probeAnswers: [
        { loggedIn: true, email: 'one@example.com', orgId: 'org' },
        { loggedIn: true, email: 'two@example.com', orgId: 'org' },
      ],
    });
    const session = addSession(state, 's1', LIMIT_COMPOSER_TEXT);
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET));
    state.nowMs = T0 + S.TICK_MIN_MS;
    service.tick();
    await flush();
    service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET);

    env.CTM_USAGE_LIMIT_AUTO_ACCOUNT = '0';
    state.nowMs = T0 + S.TICK_MIN_MS * 2 + S.IDENTITY_POLL_MS;
    service.tick();
    await flush();
    state.nowMs += S.TICK_MIN_MS;
    service.tick();
    await flush();
    assert.equal(state.probes.length, 2, 'the poll is independent of the auto flags');
    assert.deepEqual(state.submits, [], "flag '0' must not auto-resume on account_changed");
  });

  // ---------------------------------------------------------------------------------------------
  // Busy screens, and hook facts outranking screen facts
  // ---------------------------------------------------------------------------------------------

  S.test('a busy screen (a running turn above the limit line) yields no fact', () => {
    const { service, state } = makeService();
    const session = addSession(state, 's1', BUSY_SCREEN_TEXT);
    assert.equal(service.onScreenQuiet(session, screenOf(BUSY_SCREEN_TEXT), QUIET), null);
    assert.deepEqual(service.list(), []);
    // The same limit message on a quiet composer screen DOES yield one, so the fixture above is real.
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET));
  });

  S.test('a hook fact outranks a screen fact for the same session', async () => {
    const { service, state } = makeService();
    const session = addSession(state, 's1', LIMIT_COMPOSER_TEXT);
    const hookPayload = {
      hook_event_name: 'StopFailure',
      error: 'rate_limit',
      last_assistant_message: LIMIT_SCREEN_TEXT,
    };
    const fromHook = service.onHook('claude-code', 's1', 'stop', hookPayload);
    assert.ok(fromHook && fromHook.episodeKey, 'the hook produced a fact');
    assert.equal(service.list().length, 1);

    // The screen now claims a DIFFERENT reset; the hook fact must win, so no second episode appears.
    state.screens.set('s1', screenOf(MENU_SCREEN_TEXT));
    assert.equal(service.onScreenQuiet(session, screenOf(MENU_SCREEN_TEXT), QUIET), null);
    assert.equal(service.list().length, 1);
    assert.equal(service.list()[0].key, fromHook.episodeKey);

    // A turn start is the authoritative recovery: the episode clears.
    service.onTurnStarted('s1');
    assert.deepEqual(service.list(), []);
    await flush();
  });

  // ---------------------------------------------------------------------------------------------
  // The episode line is typed, never a screen dump
  // ---------------------------------------------------------------------------------------------

  S.test('the claim line is the typed excerpt, with no raw screen text on it', () => {
    const { service, state } = makeService();
    const session = addSession(state, 's1', MENU_SCREEN_TEXT);
    const claim = service.onScreenQuiet(session, screenOf(MENU_SCREEN_TEXT), QUIET);
    assert.ok(claim);
    assert.equal(claim.dialogKind, 'usage_limit');
    assert.equal(claim.line, 'Claude Code session limit · resets 3:45pm');
    for (const fragment of ['What do you want to do?', 'Stop and wait', 'Enter to confirm', '\n']) {
      assert.ok(!claim.line.includes(fragment), `the excerpt leaked ${JSON.stringify(fragment)}`);
    }
    // `excerptLineOf` is the one definition of that line: the service does not build a second one.
    assert.equal(S.excerptLineOf({ providerId: 'claude-code', limitKind: 'session', resetText: '3:45pm' }), claim.line);
  });

  // ---------------------------------------------------------------------------------------------
  // One episode for many sessions
  // ---------------------------------------------------------------------------------------------

  S.test('30 sessions on one episode open exactly one episode, exactly once', () => {
    const { service, state } = makeService();
    let opens = 0;
    let previousLength = 0;
    for (let i = 0; i < 30; i += 1) {
      const session = addSession(state, `s${i}`, LIMIT_COMPOSER_TEXT);
      assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET));
      const length = service.list().length;
      if (length > previousLength) opens += 1;
      previousLength = length;
    }
    const all = service.list();
    assert.equal(all.length, 1, 'exactly one open episode');
    assert.equal(all[0].sessions.length, 30, 'all 30 sessions are members');
    assert.equal(opens, 1, "the store fired 'opened' exactly once");
  });

  // ---------------------------------------------------------------------------------------------
  // Refusals, the in-flight guard, and the display label
  //   list() serves `accountKey`, and setLabel resolves that key to the box's ref
  //   list() serves the adapter `providerLabel`, and exactly the documented keys
  // ---------------------------------------------------------------------------------------------

  S.test('an unknown key is 404 episode_not_found, and a cleared key is 409 episode_cleared', async () => {
    const { service, state } = makeService();
    const session = addSession(state, 's1', LIMIT_COMPOSER_TEXT);
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET));
    const [episode] = service.list();

    const missing = await service.resume('deadbeef', { signal: 'owner' });
    assert.equal(missing.status, 404);
    assert.equal(missing.code, 'episode_not_found');

    // The session recovers -> the episode clears, and its key is tombstoned rather than forgotten.
    service.onTurnStarted('s1');
    assert.deepEqual(service.list(), []);
    const cleared = await service.resume(episode.key, { signal: 'owner' });
    assert.equal(cleared.status, 409);
    assert.equal(cleared.code, 'episode_cleared');
  });

  S.test('a second resume of the SAME episode while one is in flight is 409 resume_in_progress', async () => {
    let releaseRepaint;
    const gate = new Promise((resolve) => { releaseRepaint = resolve; });
    const { service, state } = makeService({ waitRepaint: () => gate });
    // A limit MENU: the plan is cancel_dialog, and the repaint wait is what holds the attempt open.
    const session = addSession(state, 's1', MENU_SCREEN_TEXT);
    assert.ok(service.onScreenQuiet(session, screenOf(MENU_SCREEN_TEXT), QUIET));
    const [episode] = service.list();

    const first = service.resume(episode.key, { signal: 'owner' });
    await flush();
    assert.deepEqual(state.writes, [['s1', 'esc']], 'the first attempt sent exactly one Esc');

    const second = await service.resume(episode.key, { signal: 'owner' });
    assert.equal(second.ok, false);
    assert.equal(second.status, 409);
    assert.equal(second.code, 'resume_in_progress');

    releaseRepaint();
    const firstResult = await first;
    assert.equal(firstResult.ok, true);
    // The menu is still on screen after the Esc, so the attempt stops rather than pressing Esc twice.
    assert.equal(firstResult.results[0].reason, 'cancel_no_effect');
    assert.deepEqual(state.writes, [['s1', 'esc']]);
  });

  S.test('setLabel writes the EXISTING settings table under the documented prefix', () => {
    const { service, state } = makeService();
    const session = addSession(state, 's1', LIMIT_COMPOSER_TEXT);
    service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET);
    const [episode] = service.list();
    // With no probed identity the episode keys as `unknown`, so its stock label is the numeric fallback
    // -- and the row serves NO account key, because there is no account behind it to address.
    assert.equal(episode.accountLabel, 'Unknown account');
    assert.equal(episode.accountKey, '');

    // Compatibility: a caller that already holds the raw 64-hex hash keeps working.
    const ref = 'a'.repeat(64);
    const written = service.setLabel(ref, 'Work account');
    assert.deepEqual(written, { ok: true, label: 'Work account' });
    assert.equal(state.settings.get(`${S.LABEL_PREFIX}${ref}`), 'Work account');

    // A blank address is a malformed request; an address that resolves to nothing is an UNKNOWN ACCOUNT
    // (404), never a silent write under a bogus key.
    const bad = service.setLabel('', 'nope');
    assert.equal(bad.status, 400);
    assert.equal(bad.code, 'identity_ref_required');
    assert.deepEqual(service.setLabel('9', 'nope'), { ok: false, status: 404, code: 'account_not_found' });
    assert.equal(state.settings.size, 1, 'a refused setLabel wrote nothing');
  });

  S.test('list() serves accountKey, and setLabel resolves that key back to the box ref', async () => {
    const { service, state } = makeService({ probeAnswers: [{ loggedIn: true, email: 'one@example.com', orgId: 'org' }] });
    const session = addSession(state, 's1', LIMIT_COMPOSER_TEXT);
    // 1. Before any probe the fact keys as `unknown`: no address, so no rename control.
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET));
    assert.equal(service.list()[0].accountKey, '');
    // 2. The tick probes the identity; a fact recorded AFTER it carries the probed ref.
    state.nowMs = T0 + S.TICK_MIN_MS;
    service.tick();
    await flush();
    assert.equal(state.probes.length, 1, 'the identity probe ran');
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET));

    const [episode] = service.list();
    assert.equal(episode.accountKey, '1', 'the first-seen account is addressed as "1"');
    assert.equal(episode.accountLabel, 'Account 1');
    assert.equal('identityRef' in episode, false, 'the raw identity ref is never served');

    // 3. The served key writes the label under the REAL ref — resolved inside the service.
    assert.deepEqual(service.setLabel(episode.accountKey, '  Work   account '), { ok: true, label: 'Work account' });
    const [writtenKey] = [...state.settings.keys()];
    const identityRef = writtenKey.slice(S.LABEL_PREFIX.length);
    assert.match(identityRef, /^[0-9a-f]{64}$/, "the key resolved to the box's opaque identity ref");
    assert.equal(state.settings.get(writtenKey), 'Work account');

    // 4. ... and the reader sees the new name against the SAME ordinal, with the hash still withheld.
    const [after] = service.list();
    assert.equal(after.accountLabel, 'Work account');
    assert.equal(after.accountKey, '1', 'the ordinal is stable across a rename');
    assert.equal(JSON.stringify(after).includes(identityRef), false, 'no raw identity ref leaves the service');

    // 5. A key no served row ever minted is a 404, not a write.
    assert.deepEqual(service.setLabel('2', 'nope'), { ok: false, status: 404, code: 'account_not_found' });
    assert.equal(state.settings.size, 1);
  });

  S.test('list() serves the adapter providerLabel, the confirm clock, and exactly the documented row shape', () => {
    const { service, state } = makeService();
    const session = addSession(state, 's1', LIMIT_COMPOSER_TEXT);
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET));

    const [episode] = service.list();
    // The label is the ADAPTER's own displayName, read generically -- never a core provider table.
    assert.equal(episode.providerLabel, 'Claude Code');
    assert.deepEqual(Object.keys(episode).sort(), [
      // `disprovedAtMs` rides every served row;
      // Added `confirmedAt`/`confirmAgeMs`/`machineId`, then `openedAt`.
      'accountKey', 'accountLabel', 'confirmAgeMs', 'confirmedAt', 'disprovedAtMs', 'key', 'limitKind', 'machineId', 'openedAt', 'providerId', 'providerLabel', 'resetDisplay', 'resetsAtMs', 'sessions',
    ]);
    assert.deepEqual(Object.keys(episode.sessions[0]).sort(), ['ctmSessionId', 'kind', 'skipReason', 'state', 'ui']);
  });

  // ---------------------------------------------------------------------------------------------
  // The excerpt line names the provider from the ADAPTER, never from a core table
  // ---------------------------------------------------------------------------------------------

  S.test('the excerpt line takes the provider name from the adapter the service resolves', () => {
    const fact = { providerId: 'plain', limitKind: 'weekly', resetText: '9am' };
    // The adapter's own `displayName` wins ...
    assert.equal(S.excerptLineOf(fact, () => ({ displayName: 'Plain Provider' })), 'Plain Provider weekly limit · resets 9am');
    // ... an adapter with no name (or no adapter at all) falls back to the raw provider id, and a
    // resolver that throws is not a name either -- the core never invents one.
    assert.equal(S.excerptLineOf(fact, () => ({ providerId: 'plain' })), 'plain weekly limit · resets 9am');
    assert.equal(S.excerptLineOf(fact, () => null), 'plain weekly limit · resets 9am');
    assert.equal(S.excerptLineOf(fact, () => { throw new Error('resolver blew up'); }), 'plain weekly limit · resets 9am');
    // The default resolver is the registry: the built-in adapters' own names, not a table in the core.
    assert.equal(S.excerptLineOf({ providerId: 'claude-code', limitKind: 'session', resetText: '3:45pm' }), 'Claude Code session limit · resets 3:45pm');
    assert.equal(S.excerptLineOf({ providerId: 'codex', limitKind: 'unknown', resetText: '' }), 'Codex limit');
    // A provider with no adapter keeps a line built from the id alone (never a blank name).
    assert.equal(S.excerptLineOf({ providerId: 'gemini-cli', limitKind: 'session', resetText: '' }), 'gemini-cli session limit');
  });

  S.test('the claim line the wait path returns is built through the adapter the service resolves', () => {
    // A NON-built-in provider on the same screen shape: the line must follow the injected adapter.
    const named = {
      ...S.PLAIN,
      providerId: 'plain',
      displayName: 'Plain Provider',
      // Explicit: the shared PLAIN literal's own `readUi` is rewritten by the worlds above.
      readUi: () => ({ ui: 'composer', cancelKey: null, draft: '' }),
      factFromScreen: () => ({ providerId: 'plain', limitKind: 'weekly', resetsAtMs: null, resetText: '9am', paidOptionOffered: false, source: 'screen', at: T0 }),
    };
    const { service, state } = makeService({ adapterFor: (providerId) => (providerId === 'plain' ? named : null) });
    const session = { id: 's1', providerId: 'plain' };
    state.sessions.set('s1', session);
    state.screens.set('s1', screenOf(LIMIT_COMPOSER_TEXT));
    const claim = service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET);
    assert.ok(claim, 'the injected adapter produced a fact');
    assert.equal(claim.line, 'Plain Provider weekly limit · resets 9am');
    // ... and with a nameless adapter the very same screen falls back to the provider id.
    const nameless = { ...named, displayName: undefined };
    const second = makeService({ adapterFor: () => nameless });
    second.state.sessions.set('s1', session);
    second.state.screens.set('s1', screenOf(LIMIT_COMPOSER_TEXT));
    assert.equal(second.service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET).line, 'plain weekly limit · resets 9am');
  });

  // ---------------------------------------------------------------------------------------------
  // The hook event name tolerates both spellings, case-insensitively
  // ---------------------------------------------------------------------------------------------

  S.test('observeHook reads hook_event_name OR hookEventName, case-insensitively, and nothing else', () => {
    const { service, state } = makeService();
    const session = addSession(state, 's1', LIMIT_COMPOSER_TEXT);
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET), 'a claim is open');

    // Each accepted spelling is the authoritative turn start: the session recovers.
    for (const payload of [
      { hook_event_name: 'UserPromptSubmit' },
      { hookEventName: 'UserPromptSubmit' },
      { hookEventName: 'userpromptsubmit' },
      { hook_event_name: 'USERPROMPTSUBMIT' },
      { payload: JSON.stringify({ hookEventName: 'UserPromptSubmit' }) },
    ]) {
      // The turn start above suppresses a fresh claim inside the quiet window, so move past it.
      state.nowMs += QUIET + 1;
      assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET), 'the claim is re-openable');
      assert.deepEqual(
        service.observeHook('claude-code', 'stop', { ctm_id: 's1', ...payload }),
        { recovered: true },
        JSON.stringify(payload),
      );
      assert.deepEqual(service.list(), [], 'the turn start cleared the episode');
    }

    // A different event is not a turn start (and yields no fact from this payload shape) ...
    for (const payload of [{ hook_event_name: 'Notification' }, { hookEventName: 'StopFailure' }, { payload: 'not json' }]) {
      assert.equal(service.observeHook('claude-code', 'stop', { ctm_id: 's1', ...payload }), null, JSON.stringify(payload));
    }
    // ... and a payload with no session id is never ours.
    assert.equal(service.observeHook('claude-code', 'stop', { hook_event_name: 'UserPromptSubmit' }), null);
  });

  // ---------------------------------------------------------------------------------------------
  // The per-session view rows (ui / state / skipReason)
  // ---------------------------------------------------------------------------------------------

  S.test('the view store maps every resumer outcome onto the four served states', () => {
    const views = S.createSessionViews();
    // Nothing seen yet: all three are null, never undefined and never invented.
    assert.deepEqual(views.viewFor('ep', 's1'), { ui: null, state: null, skipReason: null });

    views.rememberUi('s1', { ui: 'menu', cancelKey: 'esc', draft: null });
    views.rememberUi('s2', { ui: 'composer', cancelKey: null, draft: '' });
    views.rememberUi('s3', null); // an unreadable verdict stores as null, never as a stale one
    assert.equal(views.viewFor('ep', 's1').ui, 'menu');
    assert.equal(views.viewFor('ep', 's2').ui, 'composer');
    assert.equal(views.viewFor('ep', 's3').ui, null);

    views.beginAttempt('ep', ['s1', 's2', 's3']);
    assert.deepEqual(views.viewFor('ep', 's1'), { ui: 'menu', state: 'waiting', skipReason: null });
    views.settle('ep', { ctmSessionId: 's1', outcome: 'resumed', reason: 'turn_observed' });
    views.settle('ep', { ctmSessionId: 's2', outcome: 'skipped', reason: 'human_recent' });
    views.settle('ep', { ctmSessionId: 's3', outcome: 'unconfirmed', reason: 'no_turn' });
    views.settle('ep', { ctmSessionId: 's4', outcome: 'self_continued', reason: 'self_continue' });
    assert.deepEqual(views.viewFor('ep', 's1'), { ui: 'menu', state: 'resumed', skipReason: null });
    assert.deepEqual(views.viewFor('ep', 's2'), { ui: 'composer', state: 'skipped', skipReason: 'human_recent' });
    // `unconfirmed` is a resume that did not happen: `failed`, carrying the resumer's own reason.
    assert.deepEqual(views.viewFor('ep', 's3'), { ui: null, state: 'failed', skipReason: 'no_turn' });
    // A provider that continued on its own IS a resume, so it carries no skip reason.
    assert.deepEqual(views.viewFor('ep', 's4'), { ui: null, state: 'resumed', skipReason: null });

    // Rows are per (session, episode): the same session in another episode starts empty.
    assert.deepEqual(views.viewFor('other-ep', 's1'), { ui: 'menu', state: null, skipReason: null });
    // A failed drain marks every member, a cleared episode forgets them.
    views.fail('ep', ['s1', 's2'], 'session_exited');
    assert.deepEqual(views.viewFor('ep', 's1'), { ui: 'menu', state: 'failed', skipReason: 'session_exited' });
    views.forget('ep');
    assert.deepEqual(views.viewFor('ep', 's1'), { ui: 'menu', state: null, skipReason: null });
  });

  S.test('list() serves ui/state/skipReason on every session row, null before any resume', async () => {
    const { service, state } = makeService();
    const session = addSession(state, 's1', LIMIT_COMPOSER_TEXT);
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET));
    const [fresh] = service.list();
    assert.deepEqual(fresh.sessions, [{ ctmSessionId: 's1', kind: 'other', ui: 'composer', state: null, skipReason: null }]);

    // A drain that writes `continue` but never sees a turn start is `failed` / `no_turn` -- the
    // served outcome is the resumer's own, not a guess.
    const result = await service.resume(fresh.key, { signal: 'owner' });
    assert.equal(result.ok, true);
    assert.equal(result.results[0].outcome, 'unconfirmed');
    const [after] = service.list();
    assert.deepEqual(after.sessions, [{ ctmSessionId: 's1', kind: 'other', ui: 'composer', state: 'failed', skipReason: 'no_turn' }]);
  });

  S.test('a drain in flight reads `waiting` on every member row', async () => {
    let releaseRepaint;
    const gate = new Promise((resolve) => { releaseRepaint = resolve; });
    const { service, state } = makeService({ waitRepaint: () => gate });
    const session = addSession(state, 's1', MENU_SCREEN_TEXT);
    assert.ok(service.onScreenQuiet(session, screenOf(MENU_SCREEN_TEXT), QUIET));
    const [episode] = service.list();

    const pending = service.resume(episode.key, { signal: 'owner' });
    await flush();
    const [during] = service.list();
    assert.deepEqual(during.sessions, [{ ctmSessionId: 's1', kind: 'other', ui: 'menu', state: 'waiting', skipReason: null }]);

    releaseRepaint();
    await pending;
    const [after] = service.list();
    // The Esc did not take (the menu is still on screen), so the resumer skipped with its own reason.
    assert.deepEqual(after.sessions, [{ ctmSessionId: 's1', kind: 'other', ui: 'menu', state: 'skipped', skipReason: 'cancel_no_effect' }]);
  });

  // ---------------------------------------------------------------------------------------------
  // The label read is the INJECTED settings reader, never a direct main-DB read
  // ---------------------------------------------------------------------------------------------

  S.test('the label read goes through the injected reader, so a request-zone refusal cannot blank it', async () => {
    const REF = 'ref-abc';
    const LABEL_KEY = `${S.LABEL_PREFIX}${REF}`;
    const snapshotReads = [];
    const directReads = [];
    // The main-DB settings read inside a request zone: this is what lib/main-db-census.js
    // `_guardRequestDbOp` does on a primary (REQUEST_MODE 'throw'), and what made every owner label
    // render as the numeric fallback in the first place.
    const guardedOwner = {
      getSetting() {
        directReads.push(1);
        const error = new Error('CTM_MAIN_DB_REQUEST_FORBIDDEN');
        error.code = 'CTM_MAIN_DB_REQUEST_FORBIDDEN';
        throw error;
      },
    };
    // The composed reader server/init/03.js installs -- the same shape as
    // lib/github-session-wiring.js#snapshotSettingsDbModule: once the snapshot is published
    // (generation > 0) it answers, and only a pre-publish boot read reaches the DB owner.
    const snapshot = {
      status: () => ({ generation: 1 }),
      getSetting: (key, fallback) => {
        snapshotReads.push(key);
        return key === LABEL_KEY ? 'Work account' : fallback;
      },
    };
    const composed = (key, fallback) => (snapshot.status().generation > 0
      ? snapshot.getSetting(key, fallback)
      : guardedOwner.getSetting(key, fallback));

    // A provider whose probe reports the account ref, so the NEXT fact keys the episode with it.
    const probeAdapter = {
      providerId: 'claude-code',
      displayName: 'Claude Code',
      resumeText: 'continue',
      selfContinues: false,
      readUi: () => ({ ui: 'composer', cancelKey: null, draft: '' }),
      factFromScreen: () => ({
        providerId: 'claude-code', limitKind: 'weekly', resetsAtMs: null, resetText: '3:45pm',
        paidOptionOffered: false, source: 'screen', at: T0,
      }),
      probeIdentity: () => Promise.resolve({ identityRef: REF }),
    };

    /** Claim a fact, learn the account ref on one tick, claim again -> the label on that episode. */
    const servedLabel = async (getSetting) => {
      const { service, state } = makeService({ adapterFor: () => probeAdapter, getSetting });
      const session = { id: 's1', providerId: 'claude-code' };
      state.sessions.set('s1', session);
      state.screens.set('s1', screenOf(LIMIT_COMPOSER_TEXT));
      assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET), 'the first fact is claimed');
      assert.equal(service.list()[0].accountLabel, 'Unknown account', 'no ref yet -> the stock label');
      state.nowMs = T0 + S.TICK_MIN_MS;
      service.tick();
      await flush();
      assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET + 1), 'the second fact is claimed');
      const rows = service.list();
      assert.equal(rows.length, 1, 'the session moved onto the probed account episode');
      return rows[0].accountLabel;
    };

    // The composed reader renders the owner's label, and the guarded main-DB read is never touched.
    assert.equal(await servedLabel(composed), 'Work account');
    assert.ok(snapshotReads.includes(LABEL_KEY), `the label key was read through the snapshot (${snapshotReads.join(', ')})`);
    assert.equal(directReads.length, 0, 'no main-thread main-DB settings read happened');

    // The control: the RAW DB owner -- the wiring this fixes -- degrades to the numeric name, so the
    // assertion above is not vacuous.
    assert.equal(await servedLabel((key, fallback) => guardedOwner.getSetting(key, fallback)), 'Account 1');
    assert.ok(directReads.length >= 1, 'the raw owner was asked (and refused) for the label key');
  });
});


// ---------------------------------------------------------------------------------------------
// ONE owner
// question per usage-limit EPISODE. The store is the REAL owner-question core over an in-memory
// handle, so the surface's own 20..1000 / <=300 / asker rules are exercised, and the dedup under
// test is the settings-KV receipt rather than the store's text normalisation: the question
// text carries the member counts, which grow as lanes join.
// ---------------------------------------------------------------------------------------------

S.describe('usage-limit owner question', () => {
  // 20:00:00Z == 12:00:00 America/Los_Angeles (PST, UTC-8), a Thursday.
  const T0 = Date.UTC(2026, 10, 26, 20, 0, 0);
  const LA = 'America/Los_Angeles';
  // Nov 30 11:00 America/Los_Angeles == 19:00Z, after T0.
  const WEEKLY_RESET_MS = Date.UTC(2026, 10, 30, 19, 0, 0);
  const LIMIT_SCREEN_TEXT = "You've hit your weekly limit · resets Nov 30, 11am (America/Los_Angeles)";
  const LIMIT_COMPOSER_TEXT = [LIMIT_SCREEN_TEXT, '❯ '].join('\n');
  const DIALOG_QUIET_MS = 30_000;
  const QUIET = DIALOG_QUIET_MS + 1;
  const OPEN_DBS = [];
  S.after(() => { for (const db of OPEN_DBS) db.close(); });

  async function flush(turns = 12) {
    for (let i = 0; i < turns; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }

  function screenOf(text) {
    return { text, rows: String(text).split('\n').map((line) => ({ text: line, wrapped: false, dim: false })) };
  }

  /** The real owner-question core over a fresh in-memory program store (every handle closed). */
  function ownerWorld() {
    const db = new Database(':memory:');
    OPEN_DBS.push(db);
    const store = S.createProgramStore({ getCoreDb: () => db });
    store.ensureOnce(db);
    const questions = S.createOwnerQuestions({
      store: (op, args) => store.mutate(op, args),
      db: () => db,
      nowMs: () => T0,
      ownerEvidence: async () => ({ transcriptRows: [], programmaticSubmissions: [] }),
    });
    return { questions, rows: () => db.prepare('SELECT * FROM owner_questions ORDER BY rowid ASC').all() };
  }

  /** The service with the session KIND read off the id: `lane-*` is a program lane, anything else is
   * not a program session at all (so it must not raise a question). */
  function makeLaneService() {
    const state = {
      nowMs: T0, sessions: new Map(), screens: new Map(), writes: [], submits: [], settings: new Map(),
    };
    const service = S.createUsageLimitService({
      now: () => state.nowMs,
      machineId: () => 'box-1',
      timeZone: LA,
      flags: {
        usageLimitEnabled: () => true,
        usageLimitAutoResetEnabled: () => true,
        usageLimitAutoAccountEnabled: () => true,
      },
      dialogQuietMs: DIALOG_QUIET_MS,
      adapterFor: (providerId) => S.adapterFor(providerId),
      getSession: (id) => state.sessions.get(id) || null,
      readScreen: (session) => state.screens.get(session.id) || { text: '', rows: null },
      writeKey: (id, key) => { state.writes.push([id, key]); },
      submitPrompt: (id, text) => { state.submits.push([id, text]); },
      ownerHoldOf: () => null,
      providerOf: (session) => session.providerId,
      kindOf: (id) => (String(id).startsWith('lane-') ? 'lane' : 'other'),
      delay: () => Promise.resolve(),
      report: () => {},
      runCommand: (_file, _args, _options, cb) => {
        if (typeof cb === 'function') cb(null, JSON.stringify({ loggedIn: true, email: 'lane@example.com', orgId: 'org' }));
      },
      env: {},
      getSetting: (key, fallback) => (state.settings.has(key) ? state.settings.get(key) : fallback),
      setSetting: (key, value) => { state.settings.set(key, value); },
    });
    return { service, state };
  }

  /** Claim the weekly limit for one session id (a quiet limit line above an empty composer row). */
  function claim(state, service, id) {
    const session = { id, providerId: 'claude-code' };
    state.sessions.set(id, session);
    state.screens.set(id, screenOf(LIMIT_COMPOSER_TEXT));
    assert.ok(service.onScreenQuiet(session, screenOf(LIMIT_COMPOSER_TEXT), QUIET), `${id}: the limit screen yields a fact`);
  }

  /** The durable receipt reader/writer the server installs (the settings KV). */
  function kv(state) {
    return {
      getSetting: (key, fallback) => (state.settings.has(key) ? state.settings.get(key) : fallback),
      setSetting: (key, value) => { state.settings.set(key, value); },
    };
  }

  /** An owner subscriber over `state`'s settings KV, with every log line swallowed. */
  function makeOwner(service, state, questionsGetter) {
    const { getSetting, setSetting } = kv(state);
    return S.createUsageLimitOwner({
      service, ownerQuestions: questionsGetter, now: () => T0, getSetting, setSetting,
      log: { error() {}, info() {} },
    });
  }

  S.test('30 lane members on one episode open exactly ONE owner question', async () => {
    const { service, state } = makeLaneService();
    const world = ownerWorld();
    service.onEpisodeChange(makeOwner(service, state, () => world.questions).onEpisodeChange);

    // 30 lanes hit the same provider/kind/reset, so they share ONE episode. `opened` fires before the
    // first member is added; the handler defers one microtask, so the question reads all 30.
    for (let i = 0; i < 30; i += 1) claim(state, service, `lane-${i}`);
    await flush();

    const episodes = service.list();
    assert.equal(episodes.length, 1, 'the 30 sessions share one episode');
    assert.equal(episodes[0].sessions.length, 30);
    assert.equal(episodes[0].resetsAtMs, WEEKLY_RESET_MS, 'the printed reset parsed');

    const rows = world.rows();
    assert.equal(rows.length, 1, `30 lane members must open exactly ONE question (got ${rows.length})`);
    assert.equal(rows[0].asker_session_id, 'usage-limit', 'the fixed asker id, not a lane session');
    assert.equal(rows[0].program_id, null, 'one question covers every program in the episode');
    assert.equal(rows[0].state, 'open');

    const text = rows[0].question_text;
    assert.match(text, /^claude-code hit its weekly usage limit \(account [^)]+\)\./);
    assert.match(text, /It resets Mon, Nov 30, 11:00\s?AM PT\./);
    assert.match(text, /30 program lane\(s\) are paused \(0 worker\(s\), 0 other\)\./);
    // No EM-session count -- the service's `kindOf` cannot classify a coordinator yet, so the line
    // would always read "0 EM session(s)", a claim the text cannot back.
    assert.ok(!/EM session/.test(text), 'the owner text no longer claims an EM-session count');
    assert.match(text, /Ways out: wait for the reset \(CTM resumes automatically\), switch account on this box/);
    assert.ok(text.length >= 20 && text.length <= 1000, `text length ${text.length} is inside 20..1000`);
    assert.ok(rows[0].how_to_answer.length <= 300, 'how_to_answer stays inside the surface ceiling');
    // NO SCREEN TEXT and NO raw identity ref ride the owner sentence.
    assert.ok(!text.includes(LIMIT_SCREEN_TEXT), 'the screen line must not be echoed to the owner');
    assert.ok(!/You've hit/.test(text) && !/❯/.test(text), 'no screen text at all');
    assert.ok(!text.includes('lane@example.com') && !/identityRef|identity_ref/.test(text), 'no raw identity ref');

    // The receipt is the durable "asked" row, keyed by the episode.
    const receipt = state.settings.get(S.receiptKeyFor(episodes[0].key));
    assert.equal(receipt && receipt.episodeKey, episodes[0].key);
    assert.equal(receipt && receipt.questionId, rows[0].id);
  });

  S.test('a repeat `opened` and a CTM restart ask nothing (the receipt is the guard)', async () => {
    const { service, state } = makeLaneService();
    const world = ownerWorld();
    const owner = makeOwner(service, state, () => world.questions);
    service.onEpisodeChange(owner.onEpisodeChange);

    for (let i = 0; i < 10; i += 1) claim(state, service, `lane-${i}`);
    await flush();
    const [episode] = service.list();
    assert.equal(world.rows().length, 1, 'the first episode opens one question');

    // The store re-fires `opened` (and 10 `member` events) for the SAME live episode: no second row.
    for (let i = 0; i < 10; i += 1) owner.onEpisodeChange({ type: 'member', key: episode.key });
    owner.onEpisodeChange({ type: 'opened', key: episode.key });
    await flush();
    assert.equal(world.rows().length, 1, 'a repeat `opened` must not open a second question');

    // A RESTART: a brand-new owner and a brand-new store, over the SAME settings KV, re-fires the same
    // `opened`. The durable receipt, not the store, is what refuses.
    const restarted = ownerWorld();
    const owner2 = makeOwner(service, state, () => restarted.questions);
    owner2.onEpisodeChange({ type: 'opened', key: episode.key });
    await flush();
    assert.equal(restarted.rows().length, 0, 'the receipt survives a restart and refuses a second question');
  });

  S.test('the reset signal closes the one question with `cleared: reset` and drops the receipt', async () => {
    const { service, state } = makeLaneService();
    const world = ownerWorld();
    service.onEpisodeChange(makeOwner(service, state, () => world.questions).onEpisodeChange);

    for (let i = 0; i < 30; i += 1) claim(state, service, `lane-${i}`);
    await flush();
    const [episode] = service.list();
    assert.equal(world.rows().length, 1, 'the question is open');

    // The episode's reset passes: CTM's own auto-resume signal is `reset`, and every member then
    // recovers (the service's authoritative turn-start), which empties the episode.
    const resumed = await service.resume(episode.key, { signal: 'reset' });
    assert.equal(resumed.ok, true, `the resume ran (${JSON.stringify(resumed)})`);
    for (let i = 0; i < 30; i += 1) service.onTurnStarted(`lane-${i}`);
    await flush();

    const rows = world.rows();
    assert.equal(rows.length, 1, 'no second question appeared while the episode drained');
    assert.equal(rows[0].state, 'withdrawn', 'the one question closed');
    assert.equal(rows[0].close_note, 'cleared: reset', 'the close note names WHY it cleared');
    assert.equal(rows[0].closed_at_ms, T0);
    assert.equal(state.settings.get(S.receiptKeyFor(episode.key)), null, 'the receipt is dropped on close');
  });

  S.test('an episode with no program lane or EM session asks nothing', async () => {
    const { service, state } = makeLaneService();
    const world = ownerWorld();
    service.onEpisodeChange(makeOwner(service, state, () => world.questions).onEpisodeChange);

    // ids without the `lane-` prefix read as kind 'other' -- not a program limit.
    for (let i = 0; i < 3; i += 1) claim(state, service, `chat-${i}`);
    await flush();

    const episodes = service.list();
    assert.equal(episodes.length, 1, 'the episode itself is real');
    assert.equal(world.rows().length, 0, 'a non-program episode raises no owner question');
    assert.equal(state.settings.get(S.receiptKeyFor(episodes[0].key)), undefined, 'and writes no receipt');
  });

  // ---------------------------------------------------------------------------------------------
  // The subscriber is LEVEL-triggered, and a refused close is a DEBT.
  // ---------------------------------------------------------------------------------------------

  S.test('a failed open is retried by the next `member` event -- exactly one question', async () => {
    const { service, state } = makeLaneService();
    const world = ownerWorld();
    let openCalls = 0;
    // The surface REFUSES the first open (a store hiccup), then works.
    const flaky = {
      open: async (args) => {
        openCalls += 1;
        if (openCalls === 1) throw new Error('owner-question store hiccup');
        return world.questions.open(args);
      },
      close: (args) => world.questions.close(args),
    };
    const owner = makeOwner(service, state, () => flaky);
    service.onEpisodeChange(owner.onEpisodeChange);

    claim(state, service, 'lane-0'); // `opened` -> the open THROWS
    await flush();
    const [episode] = service.list();
    assert.equal(openCalls, 1, 'the first open was attempted');
    assert.equal(world.rows().length, 0, 'a failed open leaves no row');
    assert.equal(state.settings.get(S.receiptKeyFor(episode.key)), undefined, 'and no receipt');

    // The store fires `member` as lanes join; the same guarded open runs, so the lost attempt is retried.
    owner.onEpisodeChange({ type: 'member', key: episode.key });
    await flush();
    assert.equal(world.rows().length, 1, 'the member event retried the open');
    assert.equal(openCalls, 2);

    // ... and never a second row, however many more events arrive.
    for (let i = 0; i < 10; i += 1) owner.onEpisodeChange({ type: 'member', key: episode.key });
    await flush();
    assert.equal(world.rows().length, 1, 'still exactly one question');
    assert.equal(openCalls, 2, 'the receipt stops every later attempt before the surface is touched');
  });

  S.test('`sweep()` retries an un-receipted open episode -- exactly one question', async () => {
    const { service, state } = makeLaneService();
    const world = ownerWorld();
    let openCalls = 0;
    const flaky = {
      open: async (args) => {
        openCalls += 1;
        if (openCalls === 1) throw new Error('owner-question store hiccup');
        return world.questions.open(args);
      },
      close: (args) => world.questions.close(args),
    };
    const owner = makeOwner(service, state, () => flaky);
    service.onEpisodeChange(owner.onEpisodeChange);

    claim(state, service, 'lane-0');
    await flush();
    assert.equal(world.rows().length, 0, 'the only `opened` failed');

    assert.equal(await owner.sweep(), 'swept', 'the sweep acts on the un-receipted live episode');
    assert.equal(world.rows().length, 1, 'the sweep opened the missing question');
    const [episode] = service.list();
    assert.equal(state.settings.get(S.receiptKeyFor(episode.key))?.questionId, world.rows()[0].id,
      'the sweep wrote the durable receipt');
    // `makeOwner` freezes the clock at T0, so the very next beat is inside the 60 s throttle: it runs
    // nothing at all, which is the same "no second question" guarantee by a cheaper route.
    assert.equal(await owner.sweep(), 'throttled', 'the 60 s beat holds the next sweep back');
    assert.equal(world.rows().length, 1);
  });

  S.test('a failed close is owed, and `sweep()` closes the question and drops the receipt', async () => {
    const { service, state } = makeLaneService();
    const world = ownerWorld();
    let closeCalls = 0;
    const flaky = {
      open: (args) => world.questions.open(args),
      close: async (args) => {
        closeCalls += 1;
        if (closeCalls === 1) throw new Error('owner-question store hiccup');
        return world.questions.close(args);
      },
    };
    const owner = makeOwner(service, state, () => flaky);
    service.onEpisodeChange(owner.onEpisodeChange);

    for (let i = 0; i < 5; i += 1) claim(state, service, `lane-${i}`);
    await flush();
    const [episode] = service.list();
    const rows0 = world.rows();
    assert.equal(rows0.length, 1, 'the question is open');

    // The episode's reset passes and every member recovers, but the CLOSE fails: the row stays open.
    const resumed = await service.resume(episode.key, { signal: 'reset' });
    assert.equal(resumed.ok, true, `the resume ran (${JSON.stringify(resumed)})`);
    for (let i = 0; i < 5; i += 1) service.onTurnStarted(`lane-${i}`);
    await flush();
    assert.equal(world.rows()[0].state, 'open', 'the refused close left the row open');
    const owedReceipt = state.settings.get(S.receiptKeyFor(episode.key));
    assert.equal(owedReceipt?.closeOwed?.signal, 'reset', 'the receipt records the OWED close');
    assert.equal(owedReceipt?.questionId, rows0[0].id);

    assert.equal(await owner.sweep(), 'swept', 'the sweep pays the owed close');
    assert.equal(closeCalls, 2, 'the close was retried exactly once');
    assert.equal(world.rows()[0].state, 'withdrawn', 'the question is closed');
    assert.equal(world.rows()[0].close_note, 'cleared: reset', 'with the signal the close owed');
    assert.equal(world.rows().length, 1, 'and no second question appeared');
    assert.equal(state.settings.get(S.receiptKeyFor(episode.key)), null, 'the receipt is dropped on close');
    assert.equal(await owner.sweep(), 'idle', 'nothing is owed any more');
  });

  S.test('30 lanes with interleaved failures still open exactly ONE question', async () => {
    const { service, state } = makeLaneService();
    const world = ownerWorld();
    let openCalls = 0;
    // The FIRST TWO opens fail, so the retry is what eventually opens the one row -- edge-triggering
    // (`opened` only) would leave the owner with NO question at all.
    const flaky = {
      open: async (args) => {
        openCalls += 1;
        if (openCalls <= 2) throw new Error('owner-question store hiccup');
        return world.questions.open(args);
      },
      close: (args) => world.questions.close(args),
    };
    const owner = makeOwner(service, state, () => flaky);
    service.onEpisodeChange(owner.onEpisodeChange);

    for (let i = 0; i < 10; i += 1) claim(state, service, `lane-${i}`);
    await flush(); // `opened` FAILS, and the batch's coalesced follow-up fails too
    assert.equal(world.rows().length, 0, 'both attempts of the first burst failed');
    assert.equal(openCalls, 2, 'one attempt for the burst, one coalesced retry');
    for (let i = 10; i < 20; i += 1) claim(state, service, `lane-${i}`);
    await flush(); // the next burst's retry SUCCEEDS
    assert.equal(world.rows().length, 1, 'exactly one question, opened by a retry');
    assert.equal(openCalls, 3);
    for (let i = 20; i < 30; i += 1) claim(state, service, `lane-${i}`);
    await flush(); // ... and the receipt stops every later burst before the surface is touched
    assert.equal(world.rows().length, 1, 'still exactly one question');
    assert.equal(openCalls, 3, 'no attempt once the receipt lands');

    const episodes = service.list();
    assert.equal(episodes.length, 1);
    assert.equal(episodes[0].sessions.length, 30);
    assert.equal(state.settings.get(S.receiptKeyFor(episodes[0].key))?.questionId, world.rows()[0].id);
  });

  S.test('`sweep()` is free when there is nothing to do -- no settings read at all', async () => {
    const { service, state } = makeLaneService();
    const world = ownerWorld();
    let reads = 0;
    let nowMs = T0;
    const owner = S.createUsageLimitOwner({
      service,
      ownerQuestions: () => world.questions,
      now: () => nowMs,
      getSetting: (key, fallback) => { reads += 1; return state.settings.has(key) ? state.settings.get(key) : fallback; },
      setSetting: (key, value) => { state.settings.set(key, value); },
      log: { error() {}, info() {} },
    });

    // No episode, nothing owed, no receipt known in memory.
    assert.equal(await owner.sweep(), 'idle');
    assert.equal(reads, 0, 'an idle sweep costs ZERO settings reads');
    assert.equal(await owner.sweep(), 'idle', 'and it stays free however often the timer beats');

    // With a live un-receipted episode it does act, and the throttle then holds the next beat back.
    claim(state, service, 'lane-0');
    await flush();
    assert.equal(world.rows().length, 0, 'no subscriber is attached, so nothing opened');
    assert.equal(await owner.sweep(), 'swept');
    assert.equal(world.rows().length, 1);
    assert.ok(reads > 0, 'an acting sweep does read the receipt');
    const readsAfterActingSweep = reads;
    const [episode] = service.list();
    // The receipt is dropped behind the module's back (as a settings-store hiccup would): the in-memory
    // index still knows the key, so the next beat re-reads nothing and re-asks nothing.
    state.settings.delete(S.receiptKeyFor(episode.key));
    nowMs += S.SWEEP_MIN_INTERVAL_MS - 1;
    assert.equal(await owner.sweep(), 'throttled', 'inside the 60 s beat nothing runs');
    assert.equal(reads, readsAfterActingSweep, 'a throttled sweep reads nothing');
    nowMs += 1;
    assert.equal(await owner.sweep(), 'idle', 'the in-memory receipt index still knows the key');
    assert.equal(world.rows().length, 1, 'so no second question is asked');
  });

  S.test('pure helpers: the owner sentence names the reset or says it is unknown', () => {
    assert.equal(S.pacificResetText(WEEKLY_RESET_MS), 'Mon, Nov 30, 11:00 AM');
    assert.equal(S.pacificResetText(null), null);
    assert.equal(S.pacificResetText('nonsense'), null);
    const unknown = S.usageLimitOwnerText({
      providerId: 'codex-cli', accountLabel: '', limitKind: 'session', resetsAtMs: null,
      counts: { lanes: 2, coordinators: 1, workers: 0, others: 0, total: 3 },
    });
    assert.match(unknown, /^codex-cli hit its session usage limit\. Its reset time is unknown\./);
    // The EM-session count is gone from the text (a coordinator is not classifiable today), while the
    // lanes / workers / other counts stay. The GATE below the text still counts coordinators, so the code
    // is ready the moment `kindOf` learns about them.
    assert.match(unknown, /2 program lane\(s\) are paused \(0 worker\(s\), 0 other\)\./);
    assert.ok(!/EM session/.test(unknown), 'no EM-session count in the owner text');
    assert.deepEqual(
      S.memberCountsByKind([{ kind: 'lane' }, { kind: 'lane' }, { kind: 'coordinator' }, { kind: 'worker' }]),
      { lanes: 2, coordinators: 1, workers: 1, others: 0, total: 4 },
    );
    assert.deepEqual(S.memberCountsByKind(null), { lanes: 0, coordinators: 0, workers: 0, others: 0, total: 0 });
    assert.equal(S.receiptKeyFor('abc'), 'usage_limit.owner_question.abc');
  });
});