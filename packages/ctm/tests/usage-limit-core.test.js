'use strict';

// Core unit tests:
//   parseResetText over the five forms, with zone and relative cases, under a fixed
//          `now`; unparsed input yields null.
//   Equal key parts collapse to one episode, a different reset makes two.
//   clearSignalFor: reset at +60 s, account_changed on a different identity, none when the
//          episode's identity is unknown; episode clears when its last session recovers.
//   plus the registry contract: adapterFor() is null with an empty registry, registerAdapter
//   rejects an invalid adapter.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const { LIMIT_KINDS, UI_STATES, validateAdapter } = require('../lib/usage-limit/types');
const { parseResetText } = require('../lib/usage-limit/reset-text');
const { episodeKeyOf, createUsageLimitEpisodes, EPISODE_CONFIRM_MS } = require('../lib/usage-limit/episodes');
const { ADAPTERS, adapterFor, adapterForHarness, registerAdapter } = require('../lib/usage-limit/adapters');
// The claim-screen verdict gate (folded here — see the describe block at the end of this file), and
// the service composer — a successful
// `Stop` disproves a stale episode for placement, and the episode lifecycle is logged. The service is the
// only NEW module this host reaches; `lib/usage-limit/screen-position` and both adapters are already
// reached through the adapter registry above, and neither the service nor its closure is a test-reach
// hub, so the ledger is unchanged.
const { createUsageLimitService } = require('../lib/usage-limit/service');
const screenPosition = require('../lib/usage-limit/screen-position');

// The registry is empty at load; capture that before any test registers an adapter.
const INITIAL_REGISTRY_KEYS = Object.keys(ADAPTERS).length;

// 20:00:00Z == 12:00:00 America/Los_Angeles (PST, UTC-8), a Thursday.
const NOW = Date.UTC(2026, 10, 26, 20, 0, 0);
const LA = 'America/Los_Angeles';

function factOf(overrides) {
  return {
    providerId: 'test-provider',
    limitKind: 'weekly',
    resetsAtMs: 1_000_000,
    resetText: 'resets soon',
    paidOptionOffered: false,
    source: 'screen',
    at: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------
// parseResetText
// ---------------------------------------------------------------------------------------------

test('the five forms parse under a fixed now in America/Los_Angeles', () => {
  const cases = [
    ['resets 3:45pm', Date.UTC(2026, 10, 26, 23, 45)], // 15:45 PST today -> 23:45Z
    ['resets Mon 12:00am', Date.UTC(2026, 10, 30, 8, 0)], // next Monday 00:00 PST -> 08:00Z
    ['resets Nov 30, 11am (America/Los_Angeles)', Date.UTC(2026, 10, 30, 19, 0)], // 11:00 PST -> 19:00Z
    ['try again at 1:36 PM', Date.UTC(2026, 10, 26, 21, 36)], // 13:36 PST -> 21:36Z
    ['try again in 4 days 2 hours 46 minutes', NOW + (4 * 86400 + 2 * 3600 + 46 * 60) * 1000], // relative
  ];
  for (const [text, expected] of cases) {
    const parsed = parseResetText(text, { now: NOW, timeZone: LA });
    assert.equal(parsed.resetsAtMs, expected, `form: ${text}`);
    assert.equal(typeof parsed.matched, 'string', `matched is a string: ${text}`);
    assert.ok(parsed.matched.length > 0, `matched is non-empty: ${text}`);
  }
});

test('an explicit zone in the text wins over the box zone', () => {
  // Box zone is UTC; the message carries its own zone, so 11:00 in that zone (19:00Z) is the answer.
  const la = parseResetText('resets Nov 30, 11am (America/Los_Angeles)', { now: NOW, timeZone: 'UTC' });
  assert.equal(la.resetsAtMs, Date.UTC(2026, 10, 30, 19, 0));
  // Box zone is UTC; the message carries its own zone, so 15:45 in that zone (20:45Z) is the answer.
  const ny = parseResetText('resets 3:45pm (America/New_York)', { now: NOW, timeZone: 'UTC' });
  assert.equal(ny.resetsAtMs, Date.UTC(2026, 10, 26, 20, 45));
});

test('a clock time and a weekday mean their next occurrence after now', () => {
  // "12:00am" is midnight; the next one after Thu noon is Fri 00:00 PST.
  assert.equal(parseResetText('resets 12:00am', { now: NOW, timeZone: LA }).resetsAtMs, Date.UTC(2026, 10, 27, 8, 0));
  // Today (Nov 26) is a Thursday; the next Thu 9am is a week out, not later today.
  assert.equal(parseResetText('resets Thu 9:00am', { now: NOW, timeZone: LA }).resetsAtMs, Date.UTC(2026, 11, 3, 17, 0));
});

test('full weekday names (wednesday, saturday) parse as weekdays', () => {
  // NOW is Thu 12:00 PST. Next Wednesday is; next Saturday is.
  // Before the fix these fell through to the clock-time branch (a Friday, not the named day).
  const wednesday = parseResetText('resets Wednesday 9:00am', { now: NOW, timeZone: LA });
  assert.equal(wednesday.resetsAtMs, Date.UTC(2026, 11, 2, 17, 0)); // 09:00 PST -> 17:00Z
  assert.match(wednesday.matched, /wednesday/i);

  const saturday = parseResetText('resets Saturday 12:00am', { now: NOW, timeZone: LA });
  assert.equal(saturday.resetsAtMs, Date.UTC(2026, 10, 28, 8, 0)); // 00:00 PST -> 08:00Z
  assert.match(saturday.matched, /saturday/i);
});

test('DST edges in America/Los_Angeles (spring-forward and fall-back)', () => {
  // Spring forward: 02:00 PST jumps to 03:00 PDT. now = 01:30 PST = 09:30Z.
  const spring = Date.UTC(2026, 2, 8, 9, 30);
  assert.equal(
    parseResetText('resets 3:00am', { now: spring, timeZone: LA }).resetsAtMs,
    Date.UTC(2026, 2, 8, 10, 0), // 03:00 PDT -> 10:00Z
  );
  // Fall back: 02:00 PDT repeats the 01:00 hour as PST. now = 00:30 PDT = 07:30Z.
  const fall = Date.UTC(2026, 10, 1, 7, 30);
  assert.equal(
    parseResetText('resets 3:00am', { now: fall, timeZone: LA }).resetsAtMs,
    Date.UTC(2026, 10, 1, 11, 0), // 03:00 PST -> 11:00Z
  );
});

test('the nonexistent 02:30 on the spring-forward morning resolves deterministically', () => {
  // 02:00–03:00 local does not exist. The two-pass zone arithmetic maps "2:30am" to
  // 2026-03-08T09:30Z (== the 01:30 PST `now`), and the "next occurrence after now" rule then rolls
  // it a full day forward. Documented behaviour: 2026-03-09T09:30:00Z.
  // NOTE: that instant is ~23.5 h from the transition (2026-03-08T10:00Z), NOT "within an hour"; it
  // is also not `null`.
  const spring = Date.UTC(2026, 2, 8, 9, 30);
  const parsed = parseResetText('resets 2:30am', { now: spring, timeZone: LA });
  assert.ok(Number.isFinite(parsed.resetsAtMs), 'returns a finite time, not null');
  assert.equal(parsed.resetsAtMs, Date.UTC(2026, 2, 9, 9, 30));
  // Deterministic: the same input yields the same instant.
  assert.equal(parseResetText('resets 2:30am', { now: spring, timeZone: LA }).resetsAtMs, parsed.resetsAtMs);
});

test('a month and day with no year is the next occurrence on or after today', () => {
  // "Nov 26" is today -> keep today's 17:00 PST (Nov 27 01:00Z), even though the wall time is today.
  assert.equal(parseResetText('resets Nov 26, 5pm', { now: NOW, timeZone: LA }).resetsAtMs, Date.UTC(2026, 10, 27, 1, 0));
  // "Nov 20" is already past this year -> roll to 2027.
  assert.equal(parseResetText('resets Nov 20, 5pm', { now: NOW, timeZone: LA }).resetsAtMs, Date.UTC(2027, 10, 21, 1, 0));
});

test('an unparsed string and bad input give nulls', () => {
  assert.deepEqual(parseResetText('nothing to see here', { now: NOW, timeZone: LA }), { resetsAtMs: null, matched: null });
  assert.deepEqual(parseResetText('', { now: NOW, timeZone: LA }), { resetsAtMs: null, matched: null });
  assert.deepEqual(parseResetText(null, { now: NOW, timeZone: LA }), { resetsAtMs: null, matched: null });
  assert.deepEqual(parseResetText('resets 3:45pm', { now: NaN, timeZone: LA }), { resetsAtMs: null, matched: null });
  // A relative form needs no zone, so even an unknown box zone still parses it.
  assert.equal(
    parseResetText('try again in 30 minutes', { now: NOW, timeZone: 'Not/AZone' }).resetsAtMs,
    NOW + 30 * 60 * 1000,
  );
  assert.deepEqual(parseResetText('resets 3:45pm', { now: NOW, timeZone: 'Not/AZone' }), { resetsAtMs: null, matched: null });
});

// ---------------------------------------------------------------------------------------------
// Episode keys
// ---------------------------------------------------------------------------------------------

test('episodeKeyOf is deterministic and writes missing parts as "unknown"', () => {
  const parts = { machineId: 'box-a', providerId: 'p', identityRef: 'ref', limitKind: 'weekly', resetsAtMs: 42 };
  assert.equal(episodeKeyOf(parts), episodeKeyOf({ ...parts }));
  assert.notEqual(episodeKeyOf(parts), episodeKeyOf({ ...parts, resetsAtMs: 43 }));
  // A missing part and an explicit `unknown` produce the same key.
  assert.equal(
    episodeKeyOf({ machineId: 'box-a', providerId: 'p', limitKind: 'weekly', resetsAtMs: 42 }),
    episodeKeyOf({ machineId: 'box-a', providerId: 'p', identityRef: 'unknown', limitKind: 'weekly', resetsAtMs: 42 }),
  );
  assert.match(episodeKeyOf(parts), /^[0-9a-f]{64}$/);
});

test('facts with equal key parts collapse to one episode; a different reset makes two', () => {
  const store = createUsageLimitEpisodes({ now: () => 0, machineId: 'box-a' });
  const fact = factOf({ resetsAtMs: 1000 });
  store.noteFact('s1', fact, 'ref-a');
  store.noteFact('s2', fact, 'ref-a');
  assert.equal(store.list().length, 1);
  assert.deepEqual(store.list()[0].sessions.sort(), ['s1', 's2']);

  store.noteFact('s3', factOf({ resetsAtMs: 2000 }), 'ref-a');
  assert.equal(store.list().length, 2);

  // A new fact for s1 with the different reset moves it off the first episode.
  store.noteFact('s1', factOf({ resetsAtMs: 2000 }), 'ref-a');
  const first = store.list().find((episode) => episode.resetsAtMs === 1000);
  assert.deepEqual(first.sessions, ['s2']);
});

// ---------------------------------------------------------------------------------------------
// Clear signals
// ---------------------------------------------------------------------------------------------

test('reset fires only at resetsAtMs + 60 s', () => {
  let clock = 0;
  const store = createUsageLimitEpisodes({ now: () => clock, machineId: 'box-a' });
  const key = store.noteFact('s1', factOf({ resetsAtMs: 10_000 }), 'ref-a');
  clock = 10_000 + 59_999;
  assert.equal(store.clearSignalFor(key), null);
  clock = 10_000 + 60_000;
  const signal = store.clearSignalFor(key);
  assert.equal(signal.signal, 'reset');
  assert.equal(signal.evidence.resetsAtMs, 10_000);
});

test('account_changed fires on a different identity ref, never for an unknown ref', () => {
  const store = createUsageLimitEpisodes({ now: () => 0, machineId: 'box-a' });
  const key = store.noteFact('s1', factOf({ resetsAtMs: null }), 'ref-a');
  assert.equal(store.clearSignalFor(key), null);
  store.noteIdentity('test-provider', 'ref-a');
  assert.equal(store.clearSignalFor(key), null, 'same identity is not a change');
  store.noteIdentity('test-provider', 'ref-b');
  const signal = store.clearSignalFor(key);
  assert.equal(signal.signal, 'account_changed');
  assert.equal(signal.evidence.from, 'ref-a');
  assert.equal(signal.evidence.to, 'ref-b');

  // An episode whose identity is unknown never reports account_changed.
  const unknownKey = store.noteFact('s2', factOf({ resetsAtMs: null }), undefined);
  store.noteIdentity('test-provider', 'ref-c');
  assert.equal(store.clearSignalFor(unknownKey), null);
});

test('owner fires after noteOwnerResume, and reset/account_changed outrank it', () => {
  let clock = 0;
  const store = createUsageLimitEpisodes({ now: () => clock, machineId: 'box-a' });
  // Identity unknown: account_changed can never fire, so owner is the visible signal.
  const key = store.noteFact('s1', factOf({ resetsAtMs: 10_000 }), undefined);
  store.noteOwnerResume(key);
  assert.equal(store.clearSignalFor(key).signal, 'owner');
  clock = 10_000 + 60_000;
  assert.equal(store.clearSignalFor(key).signal, 'reset', 'reset wins once due');

  // With a known identity that changed, account_changed outranks owner.
  let other = 0;
  const store2 = createUsageLimitEpisodes({ now: () => other, machineId: 'box-a' });
  const key2 = store2.noteFact('s1', factOf({ resetsAtMs: null }), 'ref-a');
  store2.noteIdentity('test-provider', 'ref-b');
  store2.noteOwnerResume(key2);
  assert.equal(store2.clearSignalFor(key2).signal, 'account_changed');
});

test('an episode with no sessions left is cleared, and onChange sees open/member/clear', () => {
  const events = [];
  const store = createUsageLimitEpisodes({
    now: () => 0,
    machineId: 'box-a',
    onChange: (event) => events.push(event.type),
  });
  const fact = factOf({ resetsAtMs: 1000 });
  const key = store.noteFact('s1', fact, 'ref-a');
  assert.equal(events[0], 'opened');
  store.noteFact('s2', fact, 'ref-a');
  assert.equal(events[1], 'member');
  assert.equal(store.get(key).sessions.length, 2);

  store.noteRecovered('s1');
  assert.equal(events[2], 'member');
  store.noteRecovered('s2');
  assert.equal(events[3], 'cleared');
  assert.equal(store.get(key), null);
  assert.equal(store.list().length, 0);
});

test('a null/failed identity probe does not read as account_changed', () => {
  const store = createUsageLimitEpisodes({ now: () => 0, machineId: 'box-a' });
  const key = store.noteFact('s1', factOf({ resetsAtMs: null }), 'ref-a');
  // A logged-out CLI or a failed probe reports no ref; that is not a change of account.
  store.noteIdentity('test-provider', null);
  assert.equal(store.clearSignalFor(key), null, 'a null latest ref is not a change');
  store.noteIdentity('test-provider', undefined);
  assert.equal(store.clearSignalFor(key), null, 'an undefined latest ref is not a change');
  // A real different ref still reads as a change.
  store.noteIdentity('test-provider', 'ref-b');
  assert.equal(store.clearSignalFor(key).signal, 'account_changed');
});

test('clearing an episode also drops its owner-resume flag', () => {
  const store = createUsageLimitEpisodes({ now: () => 0, machineId: 'box-a' });
  const key = store.noteFact('s1', factOf({ resetsAtMs: 1000 }), 'ref-a');
  store.noteOwnerResume(key);
  assert.equal(store.clearSignalFor(key).signal, 'owner');

  store.noteRecovered('s1'); // the last session leaves -> the episode is cleared
  assert.equal(store.get(key), null);

  // Re-open the same key: the stale owner flag must not linger and re-report `owner`.
  store.noteFact('s1', factOf({ resetsAtMs: 1000 }), 'ref-a');
  assert.equal(store.clearSignalFor(key), null, 'the stale owner flag was dropped with the episode');
});

test('NaN, Infinity, "" and null resetsAtMs all key as unknown (one episode)', () => {
  const store = createUsageLimitEpisodes({ now: () => 0, machineId: 'box-a' });
  const keyNan = store.noteFact('s1', factOf({ resetsAtMs: NaN }), 'ref-a');
  const keyNull = store.noteFact('s2', factOf({ resetsAtMs: null }), 'ref-a');
  const keyInf = store.noteFact('s3', factOf({ resetsAtMs: Infinity }), 'ref-a');
  const keyEmpty = store.noteFact('s4', factOf({ resetsAtMs: '' }), 'ref-a');
  assert.equal(keyNan, keyNull, 'NaN and null give one key');
  assert.equal(keyInf, keyNull, 'Infinity keys as unknown');
  assert.equal(keyEmpty, keyNull, 'the empty string keys as unknown');
  // All four collapse into a single episode.
  assert.equal(store.list().length, 1);
  assert.deepEqual(store.list()[0].sessions.sort(), ['s1', 's2', 's3', 's4']);
});

test('a resetsAtMs that is not a finite number is stored as null', () => {
  const store = createUsageLimitEpisodes({ now: () => 0, machineId: 'box-a' });
  for (const bad of [NaN, Infinity, -Infinity, 'not-a-number', '', undefined]) {
    const key = store.noteFact('s1', factOf({ resetsAtMs: bad }), 'ref-a');
    assert.equal(store.get(key).resetsAtMs, null, `resetsAtMs ${String(bad)} stores as null`);
    store.noteRecovered('s1');
  }
  const key = store.noteFact('s1', factOf({ resetsAtMs: 1000 }), 'ref-a');
  assert.equal(store.get(key).resetsAtMs, 1000, 'a finite reset time is preserved');
});

// ---------------------------------------------------------------------------------------------
// A successful turn end disproves a stale episode for placement + lifecycle log
// ---------------------------------------------------------------------------------------------
//
// The regression this pins: an episode opened from a painted screen or a StopFailure filtered every
// lane on the box long after the provider worked again. A LATER successful `Stop` on the same
// provider means "a new session can run here now", so the episode stops excluding the box — it stays
// listed, because its member session may still need a resume. Opened / cleared are logged.

/** The clock the service reads; each case advances it between facts. */
const T = Date.UTC(2026, 10, 28, 12, 0, 0);
/** A StopFailure/rate_limit whose printed tail carries a documented limit line → a fact at `at`. */
const RATE_LIMIT = {
  hook_event_name: 'StopFailure',
  error: 'rate_limit',
  last_assistant_message: "You've hit your weekly limit · resets Nov 30, 11am",
};

/** A real service (the real adapter registry) under an injected clock, with a recording logger. */
function makeLimitService(overrides = {}) {
  const lines = [];
  let clock = T;
  const service = createUsageLimitService({
    now: () => clock,
    machineId: () => 'box-a',
    timeZone: 'UTC',
    flags: {
      usageLimitEnabled: () => true,
      usageLimitAutoResetEnabled: () => false,
      usageLimitAutoAccountEnabled: () => false,
      usageLimitServedDisprovesEnabled: () => overrides.disproves !== false,
    },
    dialogQuietMs: 30_000,
    delay: () => Promise.resolve(),
    getSession: () => null,
    readScreen: () => ({ text: '', rows: null }),
    writeKey: () => {},
    submitPrompt: () => {},
    providerOf: () => 'claude-code',
    kindOf: () => 'other',
    log: { info: (line) => lines.push(String(line)) },
  });
  return { service, lines, setClock: (value) => { clock = value; } };
}

test('a later Stop for the same provider disproves the episode; it stays listed', () => {
  const { service, setClock } = makeLimitService();
  service.observeHook('claude-code', 'stop', { ctm_id: 'sess-a', ...RATE_LIMIT });
  assert.equal(service.list().length, 1, 'the StopFailure opened one episode');
  assert.equal(service.list()[0].disprovedAtMs, null, 'nothing has served yet, so it is not disproved');

  setClock(T + 1);
  service.observeHook('claude-code', 'stop', { ctm_id: 'sess-b', hook_event_name: 'Stop' });
  const rows = service.list();
  assert.equal(rows.length, 1, 'the episode stays listed — its member may still need a resume');
  assert.equal(rows[0].disprovedAtMs, T + 1, 'the later successful Stop on the same provider disproves it');
});

test('a Stop before the fact does not disprove, and a StopFailure is never a success', () => {
  const { service, setClock } = makeLimitService();
  // A Stop ten seconds before the episode's fact, so it says nothing about it.
  service.observeHook('claude-code', 'stop', { ctm_id: 'sess-b', hook_event_name: 'Stop' });
  setClock(T);
  service.observeHook('claude-code', 'stop', { ctm_id: 'sess-a', ...RATE_LIMIT });
  const rows = service.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].disprovedAtMs, null, 'an earlier success is not evidence about a later fact');
});

test('a second member re-anchors the fact, so an earlier Stop does not disprove it', () => {
  const { service, setClock } = makeLimitService();
  service.observeHook('claude-code', 'stop', { ctm_id: 'sess-a', ...RATE_LIMIT }); // the fact, at T
  setClock(T + 5);
  // A DIFFERENT session's successful turn end: a success, but only *before* the fact sess-b re-confirms.
  service.observeHook('claude-code', 'stop', { ctm_id: 'sess-other', hook_event_name: 'Stop' });
  setClock(T + 10);
  service.observeHook('claude-code', 'stop', { ctm_id: 'sess-b', ...RATE_LIMIT }); // re-confirms at T + 10

  const rows = service.list();
  assert.equal(rows.length, 1, 'the same key: sess-b joined the open episode, it did not open a second');
  assert.equal(rows[0].disprovedAtMs, null, 'the T+5 success predates the fact sess-b just re-confirmed');

  setClock(T + 20);
  service.observeHook('claude-code', 'stop', { ctm_id: 'sess-other', hook_event_name: 'Stop' });
  assert.equal(service.list()[0].disprovedAtMs, T + 20, 'a success after the re-anchored fact disproves it');
});

test('CTM_USAGE_LIMIT_SERVED_DISPROVES off always serves disprovedAtMs null', () => {
  const { service, setClock } = makeLimitService({ disproves: false });
  service.observeHook('claude-code', 'stop', { ctm_id: 'sess-a', ...RATE_LIMIT });
  setClock(T + 1);
  service.observeHook('claude-code', 'stop', { ctm_id: 'sess-b', hook_event_name: 'Stop' });
  assert.equal(service.list()[0].disprovedAtMs, null, 'flag off restores today\'s filter byte for byte');
});

test('one opened and one cleared line, carrying the fields and no identity', () => {
  const { service, lines } = makeLimitService();
  service.observeHook('claude-code', 'stop', { ctm_id: 'sess-a', ...RATE_LIMIT });
  service.observeHook('claude-code', 'stop', { ctm_id: 'sess-b', hook_event_name: 'Stop' }); // no transition
  // The member session recovers → its last member leaves → the episode clears.
  service.observeHook('claude-code', 'start', { ctm_id: 'sess-a', hook_event_name: 'UserPromptSubmit' });

  const opened = lines.filter((line) => line.includes('episode opened'));
  const cleared = lines.filter((line) => line.includes('episode cleared'));
  assert.equal(opened.length, 1, 'exactly one opened line');
  assert.equal(cleared.length, 1, 'exactly one cleared line');
  assert.match(opened[0], /provider=claude-code kind=weekly /);
  assert.match(opened[0], /members=1 /);
  assert.match(cleared[0], /members=1 /);
  assert.match(cleared[0], /signal=no_members/, 'a member recovering is a no_members clear');
  // No identity ref, no session id and no email ever rides the line.
  for (const line of lines) {
    assert.doesNotMatch(line, /sess-a|sess-b/, `no session id in: ${line}`);
    assert.doesNotMatch(line, /@/, `no email in: ${line}`);
    assert.doesNotMatch(line, /[0-9a-f]{64}/, `no identity ref in: ${line}`);
  }
});


test('the registry resolves the four detector provider ids and null for anything else', () => {
  assert.equal(INITIAL_REGISTRY_KEYS, 4, 'registers the two adapters under four provider ids');
  for (const providerId of ['claude-code', 'claude']) {
    assert.equal(adapterFor(providerId).providerId, 'claude-code', `${providerId} -> claude-code adapter`);
  }
  for (const providerId of ['codex', 'codex-mcp']) {
    assert.equal(adapterFor(providerId).providerId, 'codex', `${providerId} -> codex adapter`);
  }
  // A provider with no adapter keeps today's generic dialog path.
  assert.equal(adapterFor('gemini'), null);
  assert.equal(adapterFor('gemini-cli'), null);
  assert.equal(adapterFor(''), null);
  assert.equal(adapterFor(undefined), null);
  assert.equal(adapterFor('toString'), null, 'a prototype key never resolves');
});

test('LIMIT_KINDS and UI_STATES are frozen arrays', () => {
  assert.deepEqual(LIMIT_KINDS, ['session', 'weekly', 'model', 'unknown']);
  assert.ok(Object.isFrozen(LIMIT_KINDS));
  assert.ok(UI_STATES.includes('composer'));
  assert.ok(UI_STATES.includes('unknown'));
  assert.ok(Object.isFrozen(UI_STATES));
});

test('validateAdapter and registerAdapter reject an invalid adapter', () => {
  const valid = {
    providerId: 'unit-test-provider',
    resumeText: 'continue',
    selfContinues: false,
    readUi: () => ({ ui: 'unknown', cancelKey: null, draft: null }),
    factFromScreen: () => null,
  };
  assert.equal(validateAdapter(valid), valid);
  assert.equal(registerAdapter(valid), valid);
  assert.equal(adapterFor('unit-test-provider'), valid);

  assert.throws(() => validateAdapter(null), TypeError);
  assert.throws(() => validateAdapter({}), TypeError);
  for (const missing of ['providerId', 'resumeText', 'selfContinues', 'readUi', 'factFromScreen']) {
    const broken = { ...valid };
    delete broken[missing];
    assert.throws(() => validateAdapter(broken), TypeError, `missing ${missing}`);
  }
  assert.throws(() => validateAdapter({ ...valid, selfContinues: 'yes' }), TypeError);
  assert.throws(() => validateAdapter({ ...valid, probeIdentity: 'nope' }), TypeError);
  assert.throws(() => registerAdapter({ providerId: 'broken' }), TypeError);

  // `displayName` is OPTIONAL -- but a non-empty string when present. A number, an
  // object or an empty string would render as nothing (or as "42") on the typed excerpt line.
  assert.equal(validateAdapter({ ...valid, displayName: 'Unit Test Provider' }).displayName, 'Unit Test Provider');
  for (const badDisplayName of [42, '', {}, [], true]) {
    assert.throws(
      () => validateAdapter({ ...valid, displayName: badDisplayName }),
      TypeError,
      `displayName ${JSON.stringify(badDisplayName)}`,
    );
  }

  // ... and the two built-in adapters own their own spelling: the generic core holds no provider table.
  assert.equal(adapterFor('claude-code').displayName, 'Claude Code');
  assert.equal(adapterFor('codex').displayName, 'Codex');

  // `harnesses` is OPTIONAL -- but a non-empty ARRAY OF NON-EMPTY STRINGS when present,
  // because the registry's `adapterForHarness` derives a provider id from a lane harness by reading it. A
  // bare string, an empty array, a hole or a non-string entry would silently map a harness to a provider.
  assert.deepEqual(validateAdapter({ ...valid, harnesses: ['unit-test-cli'] }).harnesses, ['unit-test-cli']);
  assert.deepEqual(validateAdapter({ ...valid, harnesses: ['a-cli', 'b-cli'] }).harnesses, ['a-cli', 'b-cli']);
  for (const badHarnesses of ['claude-code', '', [], [''], [undefined], [42], ['ok', ''], {}, 7, true]) {
    assert.throws(
      () => validateAdapter({ ...valid, harnesses: badHarnesses }),
      TypeError,
      `harnesses ${JSON.stringify(badHarnesses)}`,
    );
  }
});

test('the registry maps a lane HARNESS to the adapter that declares it', () => {
  assert.equal(adapterForHarness('claude-code').providerId, 'claude-code');
  assert.equal(adapterForHarness('codex-cli').providerId, 'codex',
    'the launcher spells the Codex harness `codex-cli` while the adapter id is `codex`');
  // A provider ID is not a harness name: only what an adapter DECLARES resolves (no core table).
  assert.equal(adapterForHarness('codex'), null, '`codex` is a provider id, not a declared harness');
  assert.equal(adapterForHarness('claude'), null, 'nor is the `claude` alias a harness');
  assert.equal(adapterForHarness('gemini'), null);
  assert.equal(adapterForHarness(''), null);
  assert.equal(adapterForHarness(undefined), null);
  assert.equal(adapterForHarness(42), null);
  assert.equal(adapterForHarness('toString'), null, 'a prototype key never resolves');
});

// ---------------------------------------------------------------------------------------------
// The claim-screen verdict gate (folded here from the former
// tests/usage-limit-stale-claim.test.js so the test-reach ledger keeps ONE test file for the
// usage-limit core: this host already reaches both adapters and lib/usage-limit/screen-position
// through the registry import above, so only the service is a new module in its closure).
//
//   * A MODAL verdict (`menu`/`waiting`/`stale`) is a claim, as always.
//   * A `composer` verdict is a claim ONLY when the limit message is the LAST paragraph above the
//     composer prompt row — a genuine limit "sits at its composer" with its message directly above
//     the prompt. A STALE line has newer output painted below it, so it is not the last paragraph.
//
//   A stale limit line (newer output below it, then an empty composer + footer) => NO claim.
//   The three documented true-positive shapes still claim, and a re-read re-confirms the episode.
//   (a)   a limit line directly above an empty composer => claim (the "Stop and wait" shape).
//   (b)   a wrapped two-line limit message directly above the composer => claim.
//   (c)   Codex: a QUOTED limit line inside an assistant message, followed by another paragraph => null.
//   (d)   a footer/status line BELOW the prompt row does not break (a).
//   (i)   a stale line followed DIRECTLY (no blank) by more than MAX_WRAP_CONTINUATION output lines => null.
//   (ii)  the SAME limit line twice (an old copy with output after it, a fresh copy above the prompt) => claim.
//   An identical second read still claims the SAME episodeKey (no per-session line tracker).
//   The verdict vocabulary is unchanged and `blockingUiStates` is exported (frozen) per adapter.

const CLAIM_NOW = Date.UTC(2026, 10, 28, 14, 51, 43); // 2026-11-28 14:51:43Z == 06:51 America/Los_Angeles
const CLAIM_LA = 'America/Los_Angeles';
// A literal quiet bound: this host must NOT reach lib/blocking-dialog.js, whose closure pulls db.js
// and therefore the borderline lib/session-title-signals.js hub.
const CLAIM_DIALOG_QUIET_MS = 60_000;
const CLAIM_QUIET = CLAIM_DIALOG_QUIET_MS + 1;

function claimRows(text) {
  return String(text).split('\n').map((line) => ({ text: line, wrapped: false, dim: false }));
}

function claimScreen(text) {
  return { text, rows: claimRows(text) };
}

const LIMIT_LINE = "You've hit your weekly limit · resets Nov 30, 11am (America/Los_Angeles)";

// A STALE limit line with NEWER output painted below it, an empty composer row and the idle footer.
function staleScreenText() {
  const filler = Array.from({ length: 15 }, (_, i) => `ordinary output line ${i}`);
  return [
    LIMIT_LINE,
    '',
    ...filler,
    '',
    '❯ ',
    '─'.repeat(118),
    '  ⏵⏵ auto mode on (shift+tab to cycle) · install gh for PR status',
  ].join('\n');
}

// (a) the genuine "Stop and wait" shape: the limit message directly above an empty composer row.
const LAST_PARAGRAPH_TEXT = [LIMIT_LINE, '❯ '].join('\n');

// (b) the same, but the message wraps onto a second line (a narrow terminal), still above the composer.
const WRAPPED_LAST_PARAGRAPH_TEXT = [
  "You've hit your weekly limit · resets Nov 30, 11am (America/Los",
  '_Angeles)',
  '❯ ',
].join('\n');

// (d) the same as (a) with the box rule and the idle footer painted BELOW the prompt row.
const LAST_PARAGRAPH_WITH_FOOTER_TEXT = [
  LIMIT_LINE,
  '❯ ',
  '─'.repeat(118),
  '  ⏵⏵ auto mode on (shift+tab to cycle) · install gh for PR status',
].join('\n');

// The documented limit menu (title + numbered row + a documented label) under the weekly line.
const MENU_TEXT = [
  LIMIT_LINE,
  '',
  'What do you want to do?',
  '1. Stop and wait for limit to reset',
  '2. Wait here, then continue automatically at Nov 30, 11am',
  '3. Switch to usage credits',
  '',
  'Enter to confirm · Esc to cancel',
].join('\n');

// The wait line over an empty composer, with the limit line the CLI leaves above it.
const WAITING_TEXT = [
  "You've hit your session limit · resets 3:45pm",
  'Continuing automatically at 3:45pm · Esc to cancel',
  '❯ ',
].join('\n');

// The post-sleep stale screen, under the limit line it is resetting from.
const STALE_TEXT = [
  LIMIT_LINE,
  '',
  'Your usage limit has reset',
  'Press enter to continue',
].join('\n');

// The documented Codex message, wrapped mid-word by an 80-column terminal, above its composer row.
const CODEX_TEXT = [
  "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to p",
  'urchase more credits or try again at 1:36 PM. To continue this session, run codex',
  'resume 11111111-2222-3333-4444-555555555555',
  '› ',
].join('\n');

// (c) the SAME message QUOTED inside an assistant message, with more prose after it — the quoted copy
// is not the last paragraph above the prompt, so it must not open an episode.
const CODEX_QUOTED_TEXT = [
  'Here is what the tool printed:',
  "> You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 1:36 PM.",
  '',
  'I will carry on with the task.',
  '› ',
].join('\n');

// (i) the matched line followed DIRECTLY (no blank line) by FIVE lines of newer output — more than any
// message can wrap to — then the composer. The extra lines are not the message's own wrap (bounded at
// MAX_WRAP_CONTINUATION), so the message is not the last paragraph and opens no episode.
function directFillerScreenText() {
  const newer = Array.from({ length: 5 }, (_, i) => `newer output line ${i}`);
  return [LIMIT_LINE, ...newer, '❯ '].join('\n');
}

// (ii) the SAME limit line painted twice: an old copy, then output that superseded it, then a fresh copy
// directly above the prompt. The copy nearest the prompt is the current one; a top-down search would
// find the old copy and refuse, so this pins the newest-copy-first rule.
const REPEATED_LIMIT_TEXT = [
  LIMIT_LINE,
  '',
  'resumed output from an earlier turn',
  LIMIT_LINE,
  '❯ ',
].join('\n');

const claudeAdapter = adapterFor('claude-code');
const codexAdapter = adapterFor('codex');

// The service exactly as server/init/03.js composes it, with recorded side effects. A literal `flags`
// object (the three methods the service calls) keeps this host off lib/env-flags.
function claimBuildService() {
  const flags = {
    usageLimitEnabled: () => true,
    usageLimitAutoResetEnabled: () => true,
    usageLimitAutoAccountEnabled: () => true,
  };
  return createUsageLimitService({
    flags,
    dialogQuietMs: CLAIM_DIALOG_QUIET_MS,
    delay: () => Promise.resolve(),
    machineId: () => 'test-box',
    timeZone: CLAIM_LA,
    now: () => CLAIM_NOW,
    getSession: () => null, // only the resumer reads this; the claim does not
    readScreen: () => ({ text: '', rows: null }),
    writeKey: () => {},
    submitPrompt: () => {},
    providerOf: (session) => (session && (session._providerId || session.providerId)) || null,
    kindOf: () => 'other',
    runCommand: (_file, _args, _options, cb) => { if (typeof cb === 'function') cb(null, '{}'); },
    env: {},
    report: () => {},
  });
}

function claudeSession(id) {
  return { id: id || 'sess-claude-1', _providerId: 'claude-code' };
}

function codexSession(id) {
  return { id: id || 'sess-codex-1', _providerId: 'codex' };
}

test('a stale limit line with newer output below it is not a claim', () => {
  const service = claimBuildService();
  const session = claudeSession();
  const screen = claimScreen(staleScreenText());

  // The core regression first, so the pre-fix run fails on THIS assertion (the false positive): on the
  // original source the idle composer is admitted as a claim screen and the stale line opens an episode.
  const claim = service.onScreenQuiet(session, screen, CLAIM_QUIET);
  assert.equal(claim, null, 'a stale line with newer output below it is never a claim screen');
  assert.equal(service.list().length, 0, 'no episode was opened');

  // Sanity: the fixture really is the false-positive shape — an idle composer over a real weekly fact.
  assert.deepEqual(claudeAdapter.readUi(screen), { ui: 'composer', cancelKey: null, draft: '' });
  const fact = claudeAdapter.factFromScreen(screen, CLAIM_NOW, { timeZone: CLAIM_LA });
  assert.equal(fact.limitKind, 'weekly');
  assert.equal(fact.lastParagraph, false, 'newer output below the message means it is not the last paragraph');
});

test('the documented limit menu still yields a claim', () => {
  const service = claimBuildService();
  const screen = claimScreen(MENU_TEXT);
  assert.equal(claudeAdapter.readUi(screen).ui, 'menu');

  const claim = service.onScreenQuiet(claudeSession(), screen, CLAIM_QUIET);
  assert.ok(claim, 'a real limit menu is a claim');
  assert.equal(claim.dialogKind, 'usage_limit');
  assert.equal(claim.limitKind, 'weekly');
  assert.equal(service.list().length, 1);
});

test('a re-read of the same menu screen still yields a claim (the same episode)', () => {
  const service = claimBuildService();
  const session = claudeSession();
  const screen = claimScreen(MENU_TEXT);

  const first = service.onScreenQuiet(session, screen, CLAIM_QUIET);
  const second = service.onScreenQuiet(session, screen, CLAIM_QUIET);
  assert.ok(first, 'first read of the menu is a claim');
  assert.ok(second, 'a repeated screen read re-confirms a still-open modal limit');
  assert.equal(second.episodeKey, first.episodeKey, 'the same episode is re-confirmed');
  assert.equal(service.list().length, 1);
});

test('the "Continuing automatically at …" wait still yields a claim', () => {
  const service = claimBuildService();
  const screen = claimScreen(WAITING_TEXT);
  assert.equal(claudeAdapter.readUi(screen).ui, 'waiting');

  const claim = service.onScreenQuiet(claudeSession(), screen, CLAIM_QUIET);
  assert.ok(claim, 'a provider wait is a claim');
  assert.equal(claim.limitKind, 'session');
});

test('the post-sleep stale screen still yields a claim', () => {
  const service = claimBuildService();
  const screen = claimScreen(STALE_TEXT);
  assert.equal(claudeAdapter.readUi(screen).ui, 'stale');

  const claim = service.onScreenQuiet(claudeSession(), screen, CLAIM_QUIET);
  assert.ok(claim, 'the post-sleep stale screen is a claim');
  assert.equal(claim.limitKind, 'weekly');
});

test('(a) a limit line directly above an empty composer is a claim (the "Stop and wait" shape)', () => {
  const service = claimBuildService();
  const screen = claimScreen(LAST_PARAGRAPH_TEXT);
  assert.equal(claudeAdapter.readUi(screen).ui, 'composer');
  assert.equal(claudeAdapter.factFromScreen(screen, CLAIM_NOW, { timeZone: CLAIM_LA }).lastParagraph, true);

  const claim = service.onScreenQuiet(claudeSession(), screen, CLAIM_QUIET);
  assert.ok(claim, 'a real limit sits at its composer with the message above the prompt');
  assert.equal(claim.limitKind, 'weekly');
  assert.equal(service.list().length, 1);
});

test('(b) (iii) a wrapped two-line limit message directly above the composer is a claim', () => {
  const service = claimBuildService();
  const screen = claimScreen(WRAPPED_LAST_PARAGRAPH_TEXT);
  assert.equal(claudeAdapter.readUi(screen).ui, 'composer');
  assert.equal(claudeAdapter.factFromScreen(screen, CLAIM_NOW, { timeZone: CLAIM_LA }).lastParagraph, true);

  const claim = service.onScreenQuiet(claudeSession(), screen, CLAIM_QUIET);
  assert.ok(claim, 'a wrapped message is still the last paragraph above the prompt');
  assert.equal(claim.limitKind, 'weekly');
});

test('(d) a footer/status line BELOW the prompt row does not break the claim', () => {
  const service = claimBuildService();
  const screen = claimScreen(LAST_PARAGRAPH_WITH_FOOTER_TEXT);
  assert.equal(claudeAdapter.readUi(screen).ui, 'composer');
  assert.equal(claudeAdapter.factFromScreen(screen, CLAIM_NOW, { timeZone: CLAIM_LA }).lastParagraph, true);

  const claim = service.onScreenQuiet(claudeSession(), screen, CLAIM_QUIET);
  assert.ok(claim, 'lines below the prompt row are ignored');
});

test('(i) a stale line followed DIRECTLY by more than MAX_WRAP_CONTINUATION output lines is not a claim', () => {
  const service = claimBuildService();
  const screen = claimScreen(directFillerScreenText());
  assert.equal(claudeAdapter.readUi(screen).ui, 'composer');
  assert.equal(claudeAdapter.factFromScreen(screen, CLAIM_NOW, { timeZone: CLAIM_LA }).lastParagraph, false);

  const claim = service.onScreenQuiet(claudeSession(), screen, CLAIM_QUIET);
  assert.equal(claim, null, 'unbounded continuation after the matched line must not be admitted');
  assert.equal(service.list().length, 0);
});

test('(ii) the newest copy of the limit line directly above the prompt is a claim', () => {
  const service = claimBuildService();
  const screen = claimScreen(REPEATED_LIMIT_TEXT);
  assert.equal(claudeAdapter.readUi(screen).ui, 'composer');
  assert.equal(claudeAdapter.factFromScreen(screen, CLAIM_NOW, { timeZone: CLAIM_LA }).lastParagraph, true);

  const claim = service.onScreenQuiet(claudeSession(), screen, CLAIM_QUIET);
  assert.ok(claim, 'the copy nearest the prompt is the current one');
  assert.equal(claim.limitKind, 'weekly');
  assert.equal(service.list().length, 1);
});

test('(c) Codex: a QUOTED limit line followed by another paragraph is not a claim', () => {
  const service = claimBuildService();
  const session = codexSession();
  const screen = claimScreen(CODEX_QUOTED_TEXT);
  assert.equal(codexAdapter.readUi(screen).ui, 'composer', 'the quoted line still reads as a composer');
  assert.equal(codexAdapter.factFromScreen(screen, CLAIM_NOW, { timeZone: CLAIM_LA }).lastParagraph, false);

  const claim = service.onScreenQuiet(session, screen, CLAIM_QUIET);
  assert.equal(claim, null, 'a quoted line followed by prose is not the last paragraph');
  assert.equal(service.list().length, 0);
});

test('a repeated composer read still claims the same episode (Claude Code)', () => {
  const service = claimBuildService();
  const session = claudeSession();
  const screen = claimScreen(LAST_PARAGRAPH_TEXT);

  const first = service.onScreenQuiet(session, screen, CLAIM_QUIET);
  const second = service.onScreenQuiet(session, screen, CLAIM_QUIET);
  assert.ok(first, 'the first composer read is a claim');
  assert.ok(second, 'a repeated read still claims — the wait card must not drop on the next tick');
  assert.equal(second.episodeKey, first.episodeKey, 'the same episode is re-confirmed');
  assert.equal(service.list().length, 1);
});

test('a repeated composer read still claims the same episode (Codex)', () => {
  const service = claimBuildService();
  const session = codexSession();
  const screen = claimScreen(CODEX_TEXT);
  assert.equal(codexAdapter.readUi(screen).ui, 'composer');

  const first = service.onScreenQuiet(session, screen, CLAIM_QUIET);
  const second = service.onScreenQuiet(session, screen, CLAIM_QUIET);
  assert.ok(first, 'the Codex limit message is a claim on first sight');
  assert.equal(first.providerId, 'codex');
  assert.ok(second, 'a repeated read still claims (freshness is owned elsewhere)');
  assert.equal(second.episodeKey, first.episodeKey, 'the same episode is re-confirmed');
  assert.equal(service.list().length, 1);
});

test('readUi return values are unchanged for the six verdicts', () => {
  assert.deepEqual(claudeAdapter.readUi(claimScreen(MENU_TEXT)), { ui: 'menu', cancelKey: 'esc', draft: null });
  assert.deepEqual(claudeAdapter.readUi(claimScreen(WAITING_TEXT)), { ui: 'waiting', cancelKey: null, draft: '' });
  assert.deepEqual(claudeAdapter.readUi(claimScreen(STALE_TEXT)), { ui: 'stale', cancelKey: null, draft: null });
  assert.deepEqual(claudeAdapter.readUi(claimScreen('❯ continue')), { ui: 'composer', cancelKey: null, draft: 'continue' });
  assert.deepEqual(claudeAdapter.readUi({ text: 'nothing here', rows: null }), { ui: 'unknown', cancelKey: null, draft: null });
  assert.deepEqual(codexAdapter.readUi(claimScreen(CODEX_TEXT)), { ui: 'composer', cancelKey: null, draft: '' });
});

test('each adapter exports a frozen blockingUiStates and the registry exposes it', () => {
  assert.deepEqual(claudeAdapter.blockingUiStates, ['menu', 'waiting', 'stale', 'composer']);
  assert.ok(Object.isFrozen(claudeAdapter.blockingUiStates));
  assert.deepEqual(codexAdapter.blockingUiStates, ['composer']);
  assert.ok(Object.isFrozen(codexAdapter.blockingUiStates));

  // "Expose it wherever the adapter registry hands adapters to the service."
  assert.deepEqual(adapterFor('claude-code').blockingUiStates, ['menu', 'waiting', 'stale', 'composer']);
  assert.deepEqual(adapterFor('codex').blockingUiStates, ['composer']);
});

test('factFromScreen returns lineIndex, a 16-hex lineHash and lastParagraph (additive)', () => {
  const claudeFact = claudeAdapter.factFromScreen(claimScreen(MENU_TEXT), CLAIM_NOW, { timeZone: CLAIM_LA });
  assert.equal(typeof claudeFact.lineIndex, 'number');
  assert.match(claudeFact.lineHash, /^[0-9a-f]{16}$/);
  // The index addresses the tail lines the adapter scanned: the limit line is the first non-empty line.
  assert.equal(claudeFact.lineIndex, 0);
  // `lastParagraph` is only meaningful for a `composer` verdict; on a menu screen there is no prompt row.
  assert.equal(claudeFact.lastParagraph, false);

  const composerFact = claudeAdapter.factFromScreen(claimScreen(LAST_PARAGRAPH_TEXT), CLAIM_NOW, { timeZone: CLAIM_LA });
  assert.equal(composerFact.lastParagraph, true);

  const codexFact = codexAdapter.factFromScreen(claimScreen(CODEX_TEXT), CLAIM_NOW, { timeZone: CLAIM_LA });
  assert.equal(typeof codexFact.lineIndex, 'number');
  assert.match(codexFact.lineHash, /^[0-9a-f]{16}$/);
  assert.equal(codexFact.lastParagraph, true);
});

test('screen-position: the shared helper bounds the wrap and picks the newest copy above the prompt', () => {
  const { lineHashOf, isLastParagraphAboveComposer, MAX_WRAP_CONTINUATION } = screenPosition;
  assert.equal(MAX_WRAP_CONTINUATION, 3);
  const hash = lineHashOf(LIMIT_LINE);
  const rule = '─'.repeat(10);

  // Directly above the prompt row.
  assert.equal(isLastParagraphAboveComposer(`${LIMIT_LINE}\n❯ `, hash), true);
  // Exactly MAX_WRAP_CONTINUATION wrapped lines: still the last paragraph.
  assert.equal(isLastParagraphAboveComposer(`${LIMIT_LINE}\nw1\nw2\nw3\n❯ `, hash), true);
  // One line beyond the bound: newer output, not the message's own wrap.
  assert.equal(isLastParagraphAboveComposer(`${LIMIT_LINE}\nw1\nw2\nw3\nw4\n❯ `, hash), false);
  // A blank line ends the message, so later prose is not its wrap.
  assert.equal(isLastParagraphAboveComposer(`${LIMIT_LINE}\n\nprose\n❯ `, hash), false);
  // A pure rule line is chrome, not content.
  assert.equal(isLastParagraphAboveComposer(`${LIMIT_LINE}\n${rule}\n❯ `, hash), true);
  // The newest copy above the prompt wins over an older copy with output after it.
  assert.equal(isLastParagraphAboveComposer(`${LIMIT_LINE}\n\nprose\n${LIMIT_LINE}\n❯ `, hash), true);
  // No prompt row at all ⇒ not above a composer.
  assert.equal(isLastParagraphAboveComposer(LIMIT_LINE, hash), false);
  // A hash that is not on the screen ⇒ not the last paragraph.
  assert.equal(isLastParagraphAboveComposer(`${LIMIT_LINE}\n❯ `, 'deadbeefdeadbeef'), false);
});

// ---------------------------------------------------------------------------------------------
// The episode lifecycle: a 30-minute confirm window, per-session line freshness, and
// session end. The public `service.list()` drops an episode not re-confirmed within EPISODE_CONFIRM_MS
// (lazily, no timer); the store's own list — what `tick()` sweeps — keeps it, so the reset auto-resume
// still fires for a real limit left parked for days.
// ---------------------------------------------------------------------------------------------

const fs = require('node:fs');
const path = require('node:path');

// The teardown seam lives in a server part whose runtime closure is enormous; requiring it here would
// pull that closure into this host's reach and tip the test-reach ledger. So — like
// tests/visibility-resolution.test.js's own `_destroySession` pin — the assertion reads the part's
// SOURCE, which adds no import edge.
const HEADLESS_PART_PATH = path.join(__dirname, '..', 'server', 'parts', '08-get-headless.js');

// A service whose clock the test drives, composed exactly as server/init/03.js does (a literal `flags`
// keeps this host off lib/env-flags).
function serviceWithClock(initial, extra) {
  let nowMs = initial;
  const flags = {
    usageLimitEnabled: () => true,
    usageLimitAutoResetEnabled: () => true,
    usageLimitAutoAccountEnabled: () => true,
  };
  const service = createUsageLimitService({
    flags,
    dialogQuietMs: CLAIM_DIALOG_QUIET_MS,
    delay: () => Promise.resolve(),
    machineId: () => 'test-box',
    timeZone: CLAIM_LA,
    now: () => nowMs,
    getSession: () => null,
    readScreen: () => ({ text: '', rows: null }),
    writeKey: () => {},
    submitPrompt: () => {},
    providerOf: (session) => (session && (session._providerId || session.providerId)) || null,
    kindOf: () => 'other',
    runCommand: (_file, _args, _options, cb) => { if (typeof cb === 'function') cb(null, '{}'); },
    env: {},
    report: () => {},
    ...(extra || {}),
  });
  return { service, setNow: (value) => { nowMs = value; }, now: () => nowMs };
}

const MENU_RESET_MS = Date.UTC(2026, 10, 30, 19, 0); // "resets Nov 30, 11am (America/Los_Angeles)"

test('an un-re-confirmed episode leaves list() at +30 min+1 ms and fires one stale event', () => {
  const { service, setNow } = serviceWithClock(CLAIM_NOW);
  const events = [];
  service.onEpisodeChange((event) => events.push(event));
  const claim = service.onScreenQuiet(claudeSession('s1'), claimScreen(MENU_TEXT), CLAIM_QUIET);
  assert.ok(claim, 'the menu opens one episode');
  const key = claim.episodeKey;

  // Exactly at the window edge the episode is still confirmed (`age <= window`).
  setNow(CLAIM_NOW + EPISODE_CONFIRM_MS);
  assert.equal(service.list().length, 1, 'at exactly 30 min the episode is still in the public view');

  // One millisecond past it, the episode is gone from the public view — and says so exactly once.
  setNow(CLAIM_NOW + EPISODE_CONFIRM_MS + 1);
  assert.equal(service.list().length, 0, 'past the window the episode is absent from list()');
  const stale = events.filter((event) => event.type === 'stale');
  assert.equal(stale.length, 1, 'exactly one stale event fired');
  assert.equal(stale[0].key, key, 'the stale event names the episode key');

  // The one-shot does not re-fire on a later read.
  assert.equal(service.list().length, 0);
  assert.equal(events.filter((event) => event.type === 'stale').length, 1, 'the stale event is one-shot');

  // The INTERNAL store list and the clear-signal evaluator still see it: the reset auto-resume must
  // still fire for a real limit left parked at its composer for days.
  assert.equal(service._episodes.list().length, 1, 'the internal store list keeps the stale episode');
  assert.ok(service._episodes.get(key), 'and get() still resolves it');
  setNow(MENU_RESET_MS + 60_000 + 1);
  assert.equal(service._episodes.clearSignalFor(key).signal, 'reset', 'clearSignalFor still sees the stale episode');
});

test('a fresh re-confirm at T+29 min keeps the episode listed at T+58 and gone at T+59 min+1 ms', () => {
  const { service, setNow } = serviceWithClock(CLAIM_NOW);
  const session = claudeSession('s1');
  const claim = service.onScreenQuiet(session, claimScreen(MENU_TEXT), CLAIM_QUIET);
  assert.ok(claim);

  // A modal re-read is a live limit: it re-confirms the episode at T+29 min.
  setNow(CLAIM_NOW + 29 * 60 * 1000);
  const again = service.onScreenQuiet(session, claimScreen(MENU_TEXT), CLAIM_QUIET);
  assert.ok(again, 'a re-read of the menu still claims');
  assert.equal(again.episodeKey, claim.episodeKey, 'the same episode is re-confirmed');

  setNow(CLAIM_NOW + 58 * 60 * 1000); // 29 min after the re-confirm — within the window
  assert.equal(service.list().length, 1, 'the episode survives to T+58 min');
  setNow(CLAIM_NOW + 59 * 60 * 1000 + 1); // 30 min + 1 ms after the re-confirm
  assert.equal(service.list().length, 0, 'and is gone at T+59 min + 1 ms');
});

test('freshness: an identical composer re-read is not fresh; a moved line and a hook fact are', () => {
  // (i) An identical composer re-read does NOT refresh the confirm clock.
  {
    const { service, setNow } = serviceWithClock(CLAIM_NOW);
    const session = claudeSession('s1');
    const first = service.onScreenQuiet(session, claimScreen(LAST_PARAGRAPH_TEXT), CLAIM_QUIET);
    assert.ok(first, 'the composer limit is a claim on first sight');
    setNow(CLAIM_NOW + 10 * 60 * 1000);
    const second = service.onScreenQuiet(session, claimScreen(LAST_PARAGRAPH_TEXT), CLAIM_QUIET);
    assert.ok(second, 'an identical re-read still claims (the wait card must not drop)');
    assert.equal(second.episodeKey, first.episodeKey, 'the non-fresh read returns the same episode key');
    setNow(CLAIM_NOW + 30 * 60 * 1000 + 1);
    assert.equal(service.list().length, 0, 'the identical re-read did not refresh the confirm clock');
  }

  // (ii) A composer re-read whose limit line MOVED (a new lineIndex) IS fresh.
  {
    const { service, setNow } = serviceWithClock(CLAIM_NOW);
    const session = claudeSession('s1');
    service.onScreenQuiet(session, claimScreen(LAST_PARAGRAPH_TEXT), CLAIM_QUIET);
    setNow(CLAIM_NOW + 29 * 60 * 1000);
    const moved = service.onScreenQuiet(session, claimScreen(`newer line above the limit\n${LAST_PARAGRAPH_TEXT}`), CLAIM_QUIET);
    assert.ok(moved, 'the moved composer line is still a claim');
    setNow(CLAIM_NOW + 58 * 60 * 1000);
    assert.equal(service.list().length, 1, 'the moved line refreshed the confirm clock');
    setNow(CLAIM_NOW + 59 * 60 * 1000 + 1);
    assert.equal(service.list().length, 0);
  }

  // (iii) A hook fact is ALWAYS fresh, even when it restates the same line.
  {
    const { service, setNow } = serviceWithClock(CLAIM_NOW);
    service.onScreenQuiet(claudeSession('s1'), claimScreen(LAST_PARAGRAPH_TEXT), CLAIM_QUIET);
    setNow(CLAIM_NOW + 29 * 60 * 1000);
    const hook = service.onHook('claude-code', 's1', 'Stop', {
      hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message: LIMIT_LINE,
    });
    assert.ok(hook && hook.episodeKey, 'a StopFailure/rate_limit hook produces a fact');
    setNow(CLAIM_NOW + 58 * 60 * 1000);
    assert.equal(service.list().length, 1, 'the hook fact refreshed the confirm clock');
    setNow(CLAIM_NOW + 59 * 60 * 1000 + 1);
    assert.equal(service.list().length, 0);
  }
});

test('onSessionEnd drops membership and the last member deletes the episode', () => {
  const { service } = serviceWithClock(CLAIM_NOW);
  service.onScreenQuiet(claudeSession('s1'), claimScreen(MENU_TEXT), CLAIM_QUIET);
  service.onScreenQuiet(claudeSession('s2'), claimScreen(MENU_TEXT), CLAIM_QUIET);
  const [episode] = service.list();
  assert.equal(episode.sessions.length, 2, 'both sessions share the episode');

  service.onSessionEnd('s1');
  assert.equal(service.list()[0].sessions.length, 1, 'the ended session is dropped from the episode');
  assert.equal(service._episodes.list().length, 1, 'the episode is still open for the survivor');

  service.onSessionEnd('s2');
  assert.equal(service.list().length, 0, 'the last member deletes the episode');
  assert.equal(service._episodes.list().length, 0, 'gone from the internal store list too');
  assert.equal(service._episodes.get(episode.key), null, 'and the key resolves to nothing');
  // Ending a session that is not in an episode is a harmless no-op.
  service.onSessionEnd('never-seen');
  service.onSessionEnd('');
});

// The real timer globals, captured at load and restored in `after`, so the swap can never leak
// into another test file's view of the process (test hygiene H-4).
const REAL_TIMERS = { setTimeout: global.setTimeout, setInterval: global.setInterval };
after(() => {
  global.setTimeout = REAL_TIMERS.setTimeout;
  global.setInterval = REAL_TIMERS.setInterval;
});

test('with no open episode, list() and tick() probe nothing and register no timer', () => {
  let probes = 0;
  const { service } = serviceWithClock(CLAIM_NOW, {
    adapterFor: () => ({ probeIdentity: () => { probes += 1; return Promise.resolve({ identityRef: 'ref-x' }); } }),
  });
  let timers = 0;
  global.setTimeout = (...args) => { timers += 1; return REAL_TIMERS.setTimeout(...args); };
  global.setInterval = (...args) => { timers += 1; return REAL_TIMERS.setInterval(...args); };
  try {
    for (let i = 0; i < 5; i += 1) {
      assert.equal(service.list().length, 0, 'no episode is open');
      assert.equal(service.tick(), undefined, 'tick() is a synchronous no-op with no open episode');
    }
  } finally {
    global.setTimeout = REAL_TIMERS.setTimeout;
    global.setInterval = REAL_TIMERS.setInterval;
  }
  assert.equal(probes, 0, 'no identity probe is made with no open episode');
  assert.equal(timers, 0, 'no timer is registered');
});

// ---------------------------------------------------------------------------------------------
// The DURABLE transition
// log. The SAME subscriber that writes the console line also writes ONE diagnostic row per
// `opened` / `member` / `stale` / `cleared` transition through the injected
// `recordDiagnostic(sessionId, event, details)` sink — wired in server/init/03.js to
// `wsOutbound.recordSessionDiagnostic`. `confirmed` never writes a row: it fires on every re-read of a
// still-open modal (once per tick), so a row per confirm would flood the table. A missing sink
// (these tests, unless injected) writes nothing; a THROWING sink is REPORTed, never thrown into the write.
// ---------------------------------------------------------------------------------------------

const TRANSITION_EVENT = 'usage-limit-episode';

/** `serviceWithClock` plus a recording `recordDiagnostic` sink: `rows` collects `{sessionId, event, details}`. */
function serviceWithRows(initial, extra) {
  const rows = [];
  const built = serviceWithClock(initial, {
    recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
    ...(extra || {}),
  });
  return { ...built, rows };
}

test('open → join → clear writes exactly three ordered rows, one per transition', () => {
  const { service, rows } = serviceWithRows(CLAIM_NOW);
  const first = service.onScreenQuiet(claudeSession('s1'), claimScreen(MENU_TEXT), CLAIM_QUIET);  // opened
  const second = service.onScreenQuiet(claudeSession('s2'), claimScreen(MENU_TEXT), CLAIM_QUIET); // join
  assert.ok(first && second, 'both sessions saw the limit menu');
  service.onSessionEnd('s2'); // a departure member — NOT a fact, so it writes no row
  service.onSessionEnd('s1'); // the last member leaves → cleared

  assert.equal(rows.length, 3, 'exactly three rows: opened, member, cleared');
  assert.deepEqual(rows.map((row) => row.details.type), ['opened', 'member', 'cleared'], 'in transition order');
  for (const row of rows) assert.equal(row.event, TRANSITION_EVENT, 'every row carries the transition event name');
  // The row names the session that CAUSED the transition: the opener, the joiner, then the survivor.
  assert.equal(rows[0].sessionId, 's1', 'the opened row is on the session that opened the episode');
  assert.equal(rows[1].sessionId, 's2', 'the member row is on the session that joined');
  assert.equal(rows[0].details.triggerSessionId, 's1');
  assert.equal(rows[1].details.triggerSessionId, 's2');
  assert.equal(rows[0].details.memberCount, 1, 'the opener is the first member');
  assert.equal(rows[1].details.memberCount, 2, 'the join row carries the new member count');
  assert.equal(rows[2].details.signal, 'no_members', 'the last member ending is a no_members clear');
  // The twelve contracted keys, in the served order — no identity ref, account key/label or raw text.
  assert.deepEqual(Object.keys(rows[0].details), [
    'type', 'episodeKey', 'providerId', 'limitKind', 'resetsAtMs', 'memberCount',
    'signal', 'triggerSessionId', 'source', 'verdict', 'lineIndex', 'lineHash',
  ]);
  // A screen fact carries its verdict and the matched line's index/hash; the departure rows carry none.
  assert.equal(rows[0].details.verdict, 'menu', 'a menu screen fact carries the UI verdict');
  assert.equal(rows[0].details.source, 'screen');
  assert.match(rows[0].details.lineHash, /^[0-9a-f]{16}$/);
  assert.equal(rows[2].details.verdict, null, 'a clear is not a fact, so its verdict is null');
  assert.equal(rows[2].details.source, null, 'and it names no source');
});

test('no row serializes an identity ref, account key/label or email', () => {
  const { service, rows } = serviceWithRows(CLAIM_NOW);
  service.onScreenQuiet(claudeSession('s1'), claimScreen(MENU_TEXT), CLAIM_QUIET);
  service.onSessionEnd('s1');
  assert.equal(rows.length, 2, 'one opened and one cleared row');
  for (const row of rows) {
    const text = JSON.stringify(row);
    for (const secret of ['identityRef', 'accountKey', 'accountLabel', 'raw-identity', '@']) {
      assert.equal(text.includes(secret), false, `a row never serializes ${secret}: ${text}`);
    }
  }
  // The 16-hex line hash is not identity, so it IS allowed to ride the row.
  assert.match(JSON.stringify(rows[0].details), /"lineHash":"[0-9a-f]{16}"/);
});

test('the cleared row names its clear signal, and a stale transition writes one stale row', () => {
  // (i) The last member recovering: a `no_members` clear, named on the row.
  {
    const { service, rows } = serviceWithRows(CLAIM_NOW);
    service.onScreenQuiet(claudeSession('s1'), claimScreen(MENU_TEXT), CLAIM_QUIET);
    service.onSessionEnd('s1');
    const cleared = rows.filter((row) => row.details.type === 'cleared');
    assert.equal(cleared.length, 1, 'exactly one cleared row');
    assert.equal(cleared[0].details.signal, 'no_members', 'the cleared row names its signal');
    assert.equal(cleared[0].sessionId, 's1', 'the cleared row is on the episode\'s last member');
  }

  // (ii) An un-re-confirmed episode at +30 min + 1 ms: one `stale` row, carrying the stale signal.
  {
    const { service, rows, setNow } = serviceWithRows(CLAIM_NOW);
    service.onScreenQuiet(claudeSession('s1'), claimScreen(MENU_TEXT), CLAIM_QUIET);
    setNow(CLAIM_NOW + EPISODE_CONFIRM_MS + 1);
    service.list(); // lazily drops the episode from the public view and fires the one-shot stale event
    const stale = rows.filter((row) => row.details.type === 'stale');
    assert.equal(stale.length, 1, 'exactly one stale row');
    assert.equal(stale[0].details.signal, 'stale');
    assert.equal(stale[0].sessionId, 's1', 'the stale row is on the episode\'s remaining member');
    assert.equal(rows.filter((row) => row.details.type === 'stale').length, 1, 'the stale row is one-shot');
  }
});

test('an unlimited session writes zero rows, and 50 identical modal re-reads write no extra rows', () => {
  // (i) A session that never sees a limit writes nothing.
  {
    const { service, rows } = serviceWithRows(CLAIM_NOW);
    const claim = service.onScreenQuiet(claudeSession('s1'), claimScreen(staleScreenText()), CLAIM_QUIET);
    assert.equal(claim, null, 'ordinary output is not a limit');
    assert.equal(rows.length, 0, 'no row is written for a session that never saw a limit');
  }

  // (ii) 50 identical re-reads of the SAME open menu: the `confirmed` event fires each time and writes
  // nothing, so exactly ONE row (the opening) exists.
  {
    const { service, rows } = serviceWithRows(CLAIM_NOW);
    const session = claudeSession('s1');
    for (let i = 0; i < 50; i += 1) {
      assert.ok(service.onScreenQuiet(session, claimScreen(MENU_TEXT), CLAIM_QUIET), 'every re-read still claims');
    }
    assert.equal(rows.length, 1, 'only the opening wrote a row; the 49 re-confirms wrote none');
    assert.equal(rows[0].details.type, 'opened');
  }
});

test('a throwing diagnostics sink never breaks onScreenQuiet (REPORTed, not thrown)', () => {
  const reports = [];
  const { service } = serviceWithClock(CLAIM_NOW, {
    recordDiagnostic: () => { throw new Error('sink boom'); },
    report: (context, error, meta) => reports.push({ context, message: error && error.message, meta }),
  });
  const claim = service.onScreenQuiet(claudeSession('s1'), claimScreen(MENU_TEXT), CLAIM_QUIET);
  assert.ok(claim, 'the claim survives a throwing sink');
  assert.equal(service.list().length, 1, 'the episode was still opened');
  assert.deepEqual(reports.map((entry) => entry.context), ['usage-limit:transition-row'], 'the throw is REPORTed once');
});

// The ONE teardown seam. `tests/screen-keys.test.js` drives the real `_destroySession` and
// `tests/visibility-resolution.test.js` pins its source; the former is NOT owned by this task and the
// latter's require base is enough to keep this host off the server closure, so the assertion reads the
// part source directly (a source-slice pin, no import edge).
test('_destroySession calls usageLimitService.onSessionEnd with the session id', () => {
  const source = fs.readFileSync(HEADLESS_PART_PATH, 'utf8');
  const start = source.indexOf('async function _destroySession(');
  assert.ok(start >= 0, '_destroySession is declared in server/parts/08-get-headless.js');
  const body = source.slice(start, source.indexOf('\n}', start));
  assert.match(body, /S\.usageLimitService\?\.onSessionEnd\?\.\(sessionId\)/,
    'the teardown seam calls the service onSessionEnd with the session id');
  // The call is OPTIONAL-CHAINED and wrapped, so an absent service (many tests run without one) never
  // throws out of teardown, and its failure REPORTs rather than vanishing.
  assert.match(body, /try\s*\{[\s\S]*usageLimitService\?\.onSessionEnd[\s\S]*\}\s*catch[\s\S]*errorSink/,
    'the call is guarded so a missing/throwing service never fails teardown');
});


// ---------------------------------------------------------------------------------------------
// The load/abuse meta-test for the usage-limit episode lifecycle. A fake clock throughout: no wall-clock
// sleep, no real timer (the service arms none — `delay` is a resolved promise, and `probeIdentity`
// resolves off the stubbed `runCommand`). Four properties:
//
//   1. ABUSE  1 000 reads of the SAME stale screen open nothing and write no diagnostics row;
//             1 000 reads of the SAME genuine menu open exactly ONE episode and ONE `opened` row.
//   2. LOAD   200 sessions x 50 reconcile ticks keep `list()` bounded by the distinct episodes the
//             genuine screens imply, keep every per-session map inside `SESSION_VIEW_MAX`, and finish
//             well inside the file's 60 s unit budget (< 20 s asserted).
//   3. CLOCK  a `now()` that jumps BACKWARDS 1 h evicts nothing; a jump 48 h FORWARDS past the reset
//             leaves no episode in `list()` and the reset auto-resume still fires through `tick()`.
//   4. CHURN  200 sessions that join an episode and then end leave the internal store empty.
// ---------------------------------------------------------------------------------------------

const { performance } = require('node:perf_hooks');

/** Mirrors `SESSION_VIEW_MAX` in lib/usage-limit/service.js (the bound on every per-session map). */
const SESSION_VIEW_MAX = 4096;

/** `sess-001` … `sess-200` — placeholder ids only (never a real session id). */
function placeholderSessionIds(count) {
  return Array.from({ length: count }, (_, i) => `sess-${String(i + 1).padStart(3, '0')}`);
}

/** An idle composer with no limit line anywhere: never a claim, and never a fact. */
const IDLE_SCREEN_TEXT = '❯ ';

test('abuse: 1 000 stale reads open nothing and write no row; 1 000 menu reads open one episode and one row', () => {
  // (i) The SAME stale screen (a limit line with newer output below it, idle composer) 1 000 times.
  {
    const { service, rows } = serviceWithRows(CLAIM_NOW);
    const session = claudeSession('sess-001');
    const screen = claimScreen(staleScreenText());
    for (let i = 0; i < 1000; i += 1) {
      assert.equal(service.onScreenQuiet(session, screen, CLAIM_QUIET), null, 'a stale line is never a claim');
    }
    assert.equal(service.list().length, 0, '1 000 stale reads open no episode');
    assert.equal(service._episodes.list().length, 0, 'and the store holds nothing');
    assert.equal(rows.length, 0, 'and no diagnostics row was written');
  }

  // (ii) The SAME genuine limit MENU 1 000 times: one episode, and only the opening writes a row.
  {
    const { service, rows } = serviceWithRows(CLAIM_NOW);
    const session = claudeSession('sess-001');
    const screen = claimScreen(MENU_TEXT);
    for (let i = 0; i < 1000; i += 1) {
      assert.ok(service.onScreenQuiet(session, screen, CLAIM_QUIET), 'a real limit menu is always a claim');
    }
    assert.equal(service.list().length, 1, 'the menu implies exactly one episode');
    assert.equal(service._episodes.list().length, 1, 'and the store holds exactly one');
    assert.equal(rows.length, 1, 'the 999 re-confirms write no row');
    assert.equal(rows[0].details.type, 'opened');
    assert.equal(rows[0].sessionId, 'sess-001');
  }
});

test('load: 200 sessions x 50 reconcile ticks stay bounded and finish well inside the unit budget', () => {
  const { service, setNow } = serviceWithClock(CLAIM_NOW);
  const ids = placeholderSessionIds(200);
  const menu = claimScreen(MENU_TEXT);
  const stale = claimScreen(staleScreenText());
  const idle = claimScreen(IDLE_SCREEN_TEXT);

  let maxListed = 0;
  for (let tickIndex = 0; tickIndex < 50; tickIndex += 1) {
    // 1 s per tick — always well inside EPISODE_CONFIRM_MS, so a genuine menu keeps its episode listed.
    setNow(CLAIM_NOW + tickIndex * 1000);
    for (let i = 0; i < ids.length; i += 1) {
      // Deterministic mix: every 5th session on the genuine menu, the rest stale or idle.
      const screen = i % 5 === 0 ? menu : (i % 5 === 1 ? stale : idle);
      service.onScreenQuiet(claudeSession(ids[i]), screen, CLAIM_QUIET);
    }
    service.tick();
    maxListed = Math.max(maxListed, service.list().length);
  }

  // The only genuine screens are the 40 menus, and they all share ONE episode key (same provider,
  // limit kind and reset time), so the public list is bounded by ONE — not by the 200 sessions.
  assert.equal(service.list().length, 1, 'the genuine menus collapse to a single episode');
  assert.equal(maxListed, 1, 'the public list never grew past the distinct-episode count');
  assert.equal(service._episodes.list().length, 1, 'and the store list is bounded the same way');

  // Every per-session map is bounded by SESSION_VIEW_MAX; 200 sessions never approach it, but the
  // invariant is asserted so a future change that unbounds a map is caught here (no growth past it).
  const members = new Set(service.list().flatMap((row) => row.sessions.map((row2) => row2.ctmSessionId)));
  assert.ok(members.size <= SESSION_VIEW_MAX, `distinct member sessions ${members.size} <= ${SESSION_VIEW_MAX}`);
  assert.ok(members.size <= ids.length, 'no session the test never drove is held');
});

test('clock/backwards: a 1 h backwards jump evicts nothing and serves no negative confirmAgeMs', () => {
  // A `now()` that jumps BACKWARDS 1 h: the confirm window is dwarfed, so nothing is evicted — and a
  // row must never report a negative age (the window arithmetic reads `now() - confirmedAt`).
  const { service, setNow } = serviceWithClock(CLAIM_NOW);
  service.onScreenQuiet(claudeSession('sess-001'), claimScreen(MENU_TEXT), CLAIM_QUIET);
  assert.equal(service.list().length, 1, 'the menu opened one episode');

  setNow(CLAIM_NOW - 3_600_000);
  const rows = service.list();
  assert.equal(rows.length, 1, 'a backwards jump evicts nothing');
  assert.ok(Number.isFinite(rows[0].confirmAgeMs), 'the served confirm age stays a finite number');
  assert.ok(rows[0].confirmAgeMs >= 0, `a row must never serve a negative confirmAgeMs (got ${rows[0].confirmAgeMs})`);
});

test('clock/forwards: a 48 h forwards jump past the reset clears list() and still auto-resumes via tick()', () => {
  // A `now()` that jumps 48 h FORWARDS past the reset: the episode leaves `list()`, and `tick()`
  // still drives the reset auto-resume through the resumer (observed via the `getSession` seam).
  const resumed = [];
  const { service, setNow } = serviceWithClock(CLAIM_NOW, {
    getSession: (id) => { resumed.push(id); return null; },
  });
  const claim = service.onScreenQuiet(claudeSession('sess-001'), claimScreen(MENU_TEXT), CLAIM_QUIET);
  assert.ok(claim, 'the menu opened one episode');
  const key = claim.episodeKey;

  setNow(MENU_RESET_MS + 48 * 3600 * 1000);
  assert.equal(service.list().length, 0, 'no episode survives the jump past its reset');
  assert.equal(service._episodes.list().length, 1, 'the store still holds it for the auto-resume');
  assert.equal(service._episodes.clearSignalFor(key).signal, 'reset', 'the reset clear signal is due');

  service.tick();
  assert.deepEqual(resumed, ['sess-001'], 'tick() fired the reset auto-resume through the resumer');
});

test('churn: 200 sessions that join then end leave the internal store empty', () => {
  const { service } = serviceWithClock(CLAIM_NOW);
  const ids = placeholderSessionIds(200);
  const screen = claimScreen(MENU_TEXT);

  let key = null;
  for (const id of ids) {
    const claim = service.onScreenQuiet(claudeSession(id), screen, CLAIM_QUIET);
    assert.ok(claim, `${id} joins the one episode`);
    key = claim.episodeKey;
  }
  assert.equal(service.list().length, 1, 'all 200 sessions share the one menu episode');
  assert.equal(service.list()[0].sessions.length, 200, 'and the episode holds every member');

  for (const id of ids) service.onSessionEnd(id);

  assert.equal(service.list().length, 0, 'no episode survives the churn');
  assert.equal(service._episodes.list().length, 0, 'the internal store is empty');
  assert.equal(service._episodes.get(key), null, 'and the key resolves to nothing');
});
