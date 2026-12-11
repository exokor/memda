'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Activity = require('../public/js/session-activity-utils.js');

describe('cleanup safety', () => {
  const { createSessionCleanup } = require('../lib/session-cleanup');
  const rules = require('../lib/auth-rules');
  const api = require('../lib/api/session-cleanup');
  const now = Date.parse('2026-11-04T12:00:00Z');
  const s = { id: 'old', createdAt: now - 40 * 86400000 };
  function service(overrides = {}) {
    return createSessionCleanup({ listSessions: () => [s], getSession: () => s,
      viewFor: () => ({ liveStatus: 'idle', queueDepth: 0 }),
      verdictFor: () => ({ status: 'idle' }), closeSession: async () => {}, now: () => now,
      ...overrides });
  }
  it('treats null JSON and absent lifecycle evidence as unsafe', async () => {
    await assert.rejects(service().preview(null), { status: 400 });
    assert.equal((await service({ viewFor: () => null }).preview({})).candidates.length, 0);
    assert.equal((await service({ verdictFor: () => ({ status: 'idle', providerTurn: { open: true } }) }).preview({})).candidates.length, 0);
  });
  it('uses read-only preview auth and the same admin/step-up policy as kill', () => {
    const preview = rules.getHttpAuthRule('POST', '/api/sessions/cleanup/preview');
    const close = rules.getHttpAuthRule('POST', '/api/sessions/cleanup/close');
    assert.equal(preview.scope, 'read');
    assert.equal(preview.mutation, false);
    const kill = rules.getWsAuthRule('kill');
    assert.equal(close.scope, kill.scope);
    assert.equal(close.stepUp, kill.stepUp);
    assert.equal(close.mutation, true);
    assert.equal(close.peerControl, true);
    assert.equal(close.reach, 'drive');
    assert.equal(preview.peerControl, true);
    assert.equal(preview.reach, 'read');
    const reader = { authenticated: true, isLoopback: false, scopes: new Set(['read']), stepUpFresh: true };
    assert.equal(rules.authorize(reader, preview).ok, true);
    assert.equal(rules.authorize(reader, close).ok, false);
  });
  it('never counts a replacement object as an accepted close', async () => {
    let current = s;
    const cleanup = service({ getSession: () => current,
      closeSession: async () => { current = { ...s }; } });
    const preview = await cleanup.preview({});
    const result = await cleanup.close({ days: 14, selections: preview.candidates });
    assert.deepEqual(result.closed, []);
    assert.equal(result.failed[0].reason, 'close_not_accepted');
  });
  it('recognizes deliberately ledgerless chats and non-live lifecycle states', async () => {
    for (const [raw, view, verdict] of [
      [{ ...s, type: 'memda' }, { liveStatus: 'idle', queueDepth: 0 }, null],
      [{ ...s, _restoreDeferred: true }, { liveStatus: 'parked', queueDepth: 0 }, { status: 'unknown' }],
      [{ ...s, _exited: true }, { liveStatus: '', queueDepth: 0 }, { status: 'exited' }],
    ]) {
      const cleanup = service({ listSessions: () => [raw], getSession: () => raw,
        viewFor: () => view, verdictFor: () => verdict });
      assert.equal((await cleanup.preview({})).candidates.length, 1);
    }
    const active = { ...s, type: 'memda', abortController: {} };
    assert.equal((await service({ listSessions: () => [active], viewFor: () => ({ liveStatus: 'running', queueDepth: 0 }), verdictFor: () => null }).preview({})).candidates.length, 0);
    const waking = { ...s, _restoreDeferred: true, ptyProcess: {} };
    assert.equal((await service({ listSessions: () => [waking], viewFor: () => ({ liveStatus: 'parked', queueDepth: 0 }), verdictFor: () => ({ status: 'unknown' }) }).preview({})).candidates.length, 0);
  });
  it('registers the exact routes and returns 413 for the real body-parser error', async () => {
    assert.doesNotThrow(() => api.register());
    const responses = [];
    api.configure({ listSessions: () => [], getSession: () => null, viewFor: () => null,
      verdictFor: () => null, closeSession: async () => {},
      readJsonRequestBody: async (_req, options) => {
        assert.equal(options.limitBytes, 65536);
        throw new Error('request_body_too_large');
      },
      sendJsonResponse: (_res, status, body) => responses.push({ status, body }) });
    await api.routes()[0].handler({}, {});
    assert.equal(responses[0].status, 413);
    assert.equal(responses[0].body.error, 'request_body_too_large');
  });
});

// compareActiveByActivity / compareActiveByStatusThenActivity
// were deleted from session-activity-utils.js — zero production callers
// (confirmed: `grep -rn --include='*.js' --include='*.html' -e
// compareActiveByStatusThenActivity -e compareActiveByActivity public/`
// returned only their own definitions/exports). The tests that used to live
// here asserted the alphabetical-after-10-minute-bucket behaviour of those
// dead functions, which is NOT what the live sidebar comparator does. They
// are not ported here 1:1 (that would assert behaviour the app does not
// have); the live comparator (`compareActiveByStatusThenDisplayOrder` in
// public/index.html, driven by `SessionActivityUtils.sessionRecency()`) is
// exercised directly, through the real index.html slice, in
// tests/active-session-collapse.test.js — see the gate ("shown
// sessions are ordered by the exact value the chip displays") and gate
// ("flag-off comparator output matches the legacy path"),
// plus the standing ordering tests further down that file (status-group
// precedence, stable tab order within interactive groups, real-agent-activity
// ordering within quiet groups).

describe('SessionActivityUtils', () => {
  it('uses file modified time as the displayed touched value', () => {
    const now = Date.parse('2026-04-28T18:00:00.000Z');
    const fileModifiedAt = new Date(now - 60_000).toISOString();
    const lastActivity = now;

    assert.equal(
      Activity.sessionTouchedValue({ meta: { fileModifiedAt, lastActivity } }),
      fileModifiedAt,
    );
  });

  it('uses the freshest available signal for activity ranking', () => {
    const now = Date.parse('2026-04-28T18:00:00.000Z');
    const fileModifiedAt = new Date(now - 60_000).toISOString();
    const lastActivity = now;

    assert.equal(Activity.sessionTouchedAtMs({ meta: { fileModifiedAt, lastActivity } }, now), lastActivity);
  });

  it('uses durable update time for recent-session ranking before live activity', () => {
    const now = Date.parse('2026-04-28T18:00:00.000Z');
    const fileModifiedAt = new Date(now - 15 * 60_000).toISOString();
    const lastActivity = now;

    assert.equal(
      Activity.recentSessionUpdatedAtMs({ fileModifiedAt, lastActivity }, now),
      Date.parse(fileModifiedAt),
    );
    assert.equal(
      Activity.recentSessionUpdatedValue({ fileModifiedAt, lastActivity }, now),
      fileModifiedAt,
    );
  });

  it('uses transcript message time before file mtime for recent-session ranking', () => {
    const now = Date.parse('2026-06-04T22:00:00.000Z');
    const fileModifiedAt = new Date(now).toISOString();
    const lastMessageAt = '2026-05-23T16:40:23.622Z';

    assert.equal(
      Activity.recentSessionUpdatedAtMs({ fileModifiedAt, lastMessageAt }, now),
      Date.parse(lastMessageAt),
    );
    assert.equal(
      Activity.recentSessionUpdatedValue({ fileModifiedAt, lastMessageAt }, now),
      lastMessageAt,
    );
  });

  it('keeps durable recent-session timestamps even when they are ahead of the browser clock', () => {
    const now = Date.parse('2026-04-28T18:00:00.000Z');
    const fileModifiedAt = new Date(now + 2 * 60 * 60_000).toISOString();
    const createdAt = new Date(now - 30 * 60_000).toISOString();

    assert.equal(
      Activity.recentSessionUpdatedAtMs({ fileModifiedAt, createdAt }, now),
      Date.parse(fileModifiedAt),
    );
    assert.equal(Activity.recentSessionUpdatedValue({ fileModifiedAt, createdAt }, now), fileModifiedAt);
  });

  it('ignores impossible future activity for sidebar ranking and displayed age', () => {
    const now = Date.parse('2026-04-28T18:00:00.000Z');
    const future = new Date(now + 2 * 60 * 60_000).toISOString();
    const createdAt = new Date(now - 30 * 60_000).toISOString();

    assert.equal(
      Activity.sessionTouchedAtMs({ meta: { lastActivity: future, createdAt } }, now),
      Date.parse(createdAt),
    );
    assert.equal(
      Activity.sessionTouchedValue({ meta: { lastActivity: future, createdAt } }, now),
      createdAt,
    );
    assert.equal(Activity.normalizeObservedTimeMs(future, now), 0);
  });

  // Status-group-then-recency ordering (the live comparator's behaviour) is
  // covered end-to-end in tests/active-session-collapse.test.js — see the
  // module comment above this describe block.
});

describe('SessionActivityUtils.sessionRecency', () => {
  const now = Date.parse('2026-04-28T18:00:00.000Z');

  it('the badge clock is lastAgentOutputAt only; viewer/pty/activity clocks are ignored', () => {
    const result = Activity.sessionRecency({
      meta: {
        lastMeaningfulActivityAt: new Date(now - 5 * 1000).toISOString(),
        lastAgentOutputAt: new Date(now - 1 * 60_000).toISOString(),
        lastPtyActivity: new Date(now - 2 * 1000).toISOString(),
        lastActivity: new Date(now - 1 * 1000).toISOString(),
      },
    }, now);

    assert.equal(result.atMs, now - 1 * 60_000);
    assert.equal(result.source, 'lastAgentOutputAt');
    assert.equal(result.confidence, 'activity');
  });

  it('mutation/liveness-only fields (fileModifiedAt/modifiedAt/timestamp) never yield confidence:activity', () => {
    const now2 = Date.parse('2026-04-28T18:00:00.000Z');
    const createdAt = new Date(now2 - 30 * 60_000).toISOString();

    const withCreated = Activity.sessionRecency({
      meta: {
        fileModifiedAt: new Date(now2 - 60_000).toISOString(),
        modifiedAt: new Date(now2 - 60_000).toISOString(),
        timestamp: new Date(now2 - 60_000).toISOString(),
        createdAt,
      },
    }, now2);
    assert.equal(withCreated.confidence, 'created');
    assert.equal(withCreated.atMs, Date.parse(createdAt));

    const withoutCreated = Activity.sessionRecency({
      meta: {
        fileModifiedAt: new Date(now2 - 60_000).toISOString(),
        modifiedAt: new Date(now2 - 60_000).toISOString(),
        timestamp: new Date(now2 - 60_000).toISOString(),
      },
    }, now2);
    assert.equal(withoutCreated.confidence, 'unknown');
    assert.equal(withoutCreated.atMs, 0);
  });

  // (was: "lastActivity alone yields confidence:activity"). lastActivity moves on viewer
  // repaints/keystrokes, so it must NOT read as agent activity; the server ledger now stamps
  // lastAgentOutputAt on every live row. The persisted lastMeaningfulActivityAt is the one
  // fallback when the ledger has no agent output (lost on restart) -- covered further down.
  it('lastActivity / lastPtyActivity alone are NOT activity', () => {
    const value = new Date(now - 69 * 3_600_000).toISOString();
    for (const field of ['lastActivity', 'lastPtyActivity']) {
      const result = Activity.sessionRecency({ meta: { [field]: value } }, now);
      assert.equal(result.confidence, 'unknown', field);
    }
  });

  it('the live client row (_statusRow.lastAgentOutputAt) is read between list refreshes', () => {
    const atMs = now - 90_000;
    const result = Activity.sessionRecency({ meta: {}, _statusRow: { lastAgentOutputAt: atMs } }, now);
    assert.equal(result.confidence, 'activity');
    assert.equal(result.atMs, atMs);
    assert.equal(result.source, 'lastAgentOutputAt');
    assert.equal(Activity.recencyLabel({ meta: {}, _statusRow: { lastAgentOutputAt: atMs } }, now).text, '1m');
  });

  it('falls back to createdAt with confidence:created when no activity field is present', () => {
    const createdAt = new Date(now - 10 * 60_000).toISOString();
    const result = Activity.sessionRecency({ meta: { createdAt } }, now);
    assert.equal(result.confidence, 'created');
    assert.equal(result.atMs, Date.parse(createdAt));
    assert.equal(result.source, 'createdAt');
  });

  it('returns unknown/zero when nothing is present', () => {
    const result = Activity.sessionRecency({ meta: {} }, now);
    assert.deepEqual(result, { atMs: 0, source: '', confidence: 'unknown' });
  });

  it('accepts snake_case keys for activity fields', () => {
    const value = new Date(now - 2 * 60_000).toISOString();
    const result = Activity.sessionRecency({ meta: { last_agent_output_at: value } }, now);
    assert.equal(result.confidence, 'activity');
    assert.equal(result.atMs, Date.parse(value));
    assert.equal(result.source, 'lastAgentOutputAt');
  });

  it('accepts snake_case createdAt', () => {
    const value = new Date(now - 2 * 60_000).toISOString();
    const result = Activity.sessionRecency({ meta: { created_at: value } }, now);
    assert.equal(result.confidence, 'created');
    assert.equal(result.atMs, Date.parse(value));
  });

  it('falls back to session itself when meta is absent (mirrors sessionMeta)', () => {
    const value = new Date(now - 2 * 60_000).toISOString();
    const result = Activity.sessionRecency({ lastAgentOutputAt: value }, now);
    assert.equal(result.confidence, 'activity');
    assert.equal(result.atMs, Date.parse(value));
  });

  it('formatter ladder boundaries', () => {
    const cases = [
      [59_000, 'now'],
      [60_000, '1m'],
      [59 * 60_000, '59m'],
      [60 * 60_000, '1h'],
      [47 * 3_600_000, '47h'],
      [48 * 3_600_000, '2d'],
      [29 * 86_400_000, '29d'],
      [30 * 86_400_000, new Date(now - 30 * 86_400_000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })],
      [400 * 86_400_000, new Date(now - 400 * 86_400_000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })],
    ];

    for (const [deltaMs, expected] of cases) {
      const atMs = now - deltaMs;
      const text = Activity.formatRecency(atMs, now);
      assert.equal(text, expected, `delta=${deltaMs}`);
      assert.doesNotMatch(text, /^\d+$/);
      assert.doesNotMatch(text, /[MG]$/);
    }
  });

  it('sessionRecency never returns NaN, atMs===0 iff confidence===unknown, over a mixed fixture', () => {
    const fixture = [
      null,
      undefined,
      '',
      0,
      '2026-04-28T17:59:00.000Z',
      new Date(now + 10 * 365 * 86_400_000).toISOString(),
      new Date(now - 10 * 365 * 86_400_000).toISOString(),
    ];

    const results = fixture.map((value) =>
      Activity.sessionRecency({ meta: { lastAgentOutputAt: value, createdAt: value } }, now));

    for (const result of results) {
      assert.equal(Number.isNaN(result.atMs), false);
      assert.equal(result.atMs === 0, result.confidence === 'unknown');
    }
  });

  it('sorting by atMs descending is anti-symmetric and stable', () => {
    const now2 = Date.parse('2026-04-28T18:00:00.000Z');
    const sessions = [
      { id: 'a', meta: { lastAgentOutputAt: null } },
      { id: 'b', meta: { lastAgentOutputAt: undefined } },
      { id: 'c', meta: { lastAgentOutputAt: '' } },
      { id: 'd', meta: { lastAgentOutputAt: 0 } },
      { id: 'e', meta: { lastAgentOutputAt: '2026-04-28T17:00:00.000Z' } },
      { id: 'f', meta: { lastAgentOutputAt: new Date(now2 + 10 * 365 * 86_400_000).toISOString() } },
      { id: 'g', meta: { lastAgentOutputAt: new Date(now2 - 10 * 365 * 86_400_000).toISOString() } },
    ];

    const entries = sessions.map((s) => [s.id, s, Activity.sessionRecency(s, now2)]);

    const compare = (a, b) => {
      const diff = b[2].atMs - a[2].atMs;
      if (diff !== 0) return diff;
      return 0; // stable: preserve original relative order for ties
    };

    const sortedOnce = [...entries].sort(compare);
    const sortedTwice = [...sortedOnce].sort(compare);

    assert.deepEqual(sortedOnce.map((e) => e[0]), sortedTwice.map((e) => e[0]));

    // anti-symmetry: for any distinct pair, compare(a,b) and compare(b,a) have opposite (or both-zero) sign
    for (let i = 0; i < entries.length; i++) {
      for (let j = 0; j < entries.length; j++) {
        if (i === j) continue;
        const ab = compare(entries[i], entries[j]);
        const ba = compare(entries[j], entries[i]);
        assert.equal(ab === 0, ba === 0);
        if (ab !== 0) assert.equal(Math.sign(ab), -Math.sign(ba));
      }
    }

    for (const [, , result] of entries) {
      assert.equal(Number.isNaN(result.atMs), false);
    }
  });

  it('recencyLabel: unknown/created/activity shapes', () => {
    const unknown = Activity.recencyLabel({ meta: {} }, now);
    assert.deepEqual(unknown, { text: '—', title: 'No recorded activity for this session', kind: 'unknown' });

    const createdAt = new Date(now - 5 * 60_000).toISOString();
    const created = Activity.recencyLabel({ meta: { createdAt } }, now);
    assert.equal(created.kind, 'created');
    assert.equal(created.text, Activity.formatRecency(Date.parse(createdAt), now));
    assert.equal(created.title, 'Created ' + new Date(Date.parse(createdAt)).toLocaleString());

    const lastAgentOutputAt = new Date(now - 2 * 60_000).toISOString();
    const activity = Activity.recencyLabel({ meta: { lastAgentOutputAt } }, now);
    assert.equal(activity.kind, 'activity');
    assert.equal(activity.text, Activity.formatRecency(Date.parse(lastAgentOutputAt), now));
    assert.equal(activity.title, 'Last agent output: ' + new Date(Date.parse(lastAgentOutputAt)).toLocaleString());
  });

  it('lastMeaningfulActivityAt fallback: no agent output -> the persisted clock beats creation age', () => {
    const createdAt = new Date(now - 5 * 86_400_000).toISOString();
    const lastMeaningfulActivityAt = now - 2 * 3_600_000;
    const session = { meta: { createdAt, lastMeaningfulActivityAt } };
    const result = Activity.sessionRecency(session, now);
    assert.equal(result.atMs, lastMeaningfulActivityAt);
    assert.equal(result.source, 'lastMeaningfulActivityAt');
    assert.equal(result.confidence, 'activity');
    const label = Activity.recencyLabel(session, now);
    assert.equal(label.text, '2h');
    assert.equal(label.kind, 'activity');
    assert.ok(label.title.startsWith('Last active: '), label.title);
  });

  it('lastMeaningfulActivityAt fallback: lastAgentOutputAt still wins outright even when the meaningful clock is newer', () => {
    const lastAgentOutputAt = now - 3 * 3_600_000;
    const session = {
      meta: {
        createdAt: new Date(now - 5 * 86_400_000).toISOString(),
        lastAgentOutputAt,
        lastMeaningfulActivityAt: now - 60_000,
      },
    };
    const result = Activity.sessionRecency(session, now);
    assert.equal(result.source, 'lastAgentOutputAt');
    assert.equal(result.atMs, lastAgentOutputAt);
    const label = Activity.recencyLabel(session, now);
    assert.equal(label.text, '3h');
    assert.ok(label.title.startsWith('Last agent output: '), label.title);
  });

  it('lastMeaningfulActivityAt fallback: a value equal to createdAt carries no information', () => {
    const createdMs = now - 5 * 86_400_000;
    const session = { meta: { createdAt: createdMs, lastMeaningfulActivityAt: createdMs } };
    const result = Activity.sessionRecency(session, now);
    assert.equal(result.confidence, 'created');
    assert.equal(result.source, 'createdAt');
    const label = Activity.recencyLabel(session, now);
    assert.equal(label.kind, 'created');
    assert.ok(label.title.startsWith('Created '), label.title);
  });

  it('lastMeaningfulActivityAt fallback: accepts snake_case last_meaningful_activity_at', () => {
    const createdAt = new Date(now - 5 * 86_400_000).toISOString();
    const value = now - 2 * 3_600_000;
    const result = Activity.sessionRecency({ meta: { created_at: createdAt, last_meaningful_activity_at: value } }, now);
    assert.equal(result.atMs, value);
    assert.equal(result.source, 'lastMeaningfulActivityAt');
    assert.equal(result.confidence, 'activity');
  });

  it('exports RECENCY_ACTIVITY_FIELDS and excludes mutation/liveness clocks', () => {
    assert.deepEqual(Activity.RECENCY_ACTIVITY_FIELDS, ['lastAgentOutputAt']);
    for (const forbidden of ['fileModifiedAt', 'modifiedAt', 'timestamp', 'last_heartbeat']) {
      assert.equal(Activity.RECENCY_ACTIVITY_FIELDS.includes(forbidden), false);
    }
  });
});

// Wake-failure chip: a deferred row whose wake was tried and REVERTED is not a plain
// deferral. The server stamps `session._wakeFailure` (server/parts/54-start-deferred.js) and the
// row payload exposes it as `wakeFailure`; the chip must say "can't resume" instead of the
// indistinguishable `deferred · 12d`.
describe('SessionActivityUtils.deferredWakeChip', () => {
  it('labels a reverted wake and names the reason in the title', () => {
    const chip = Activity.deferredWakeChip(
      { meta: { lifecycleState: 'deferred', restoreDeferred: true, wakeFailure: { epoch: 1, reason: 'not_started', at: 42 } } },
      '12d',
    );
    assert.deepEqual(chip, {
      label: "can't resume · 12d",
      title: "Can't resume — the session never started (not_started)",
    });
  });

  it('returns null for a plain deferral (no verdict, lifecycle "deferred")', () => {
    assert.equal(Activity.deferredWakeChip({ meta: { lifecycleState: 'deferred', restoreDeferred: true } }, '12d'), null);
    assert.equal(Activity.deferredWakeChip({ meta: { lifecycle_state: 'deferred' } }, '3h'), null);
  });

  it('accepts the snake_case wire spelling and every server reason token', () => {
    for (const [reason, phrase] of [
      ['capacity', 'CTM was at its live-session limit'],
      ['gate_busy', 'another wake was already in progress'],
      ['restore_error', 'the restore errored'],
    ]) {
      const chip = Activity.deferredWakeChip({ meta: { wake_failure: { reason } } }, '3h');
      assert.equal(chip.label, "can't resume · 3h");
      assert.equal(chip.title, `Can't resume — ${phrase} (${reason})`);
    }
  });

  it('falls back to the raw reason for an unknown token', () => {
    const chip = Activity.deferredWakeChip({ meta: { wakeFailure: { reason: 'mystery' } } }, '5m');
    assert.equal(chip.title, "Can't resume — the wake failed (mystery)");
  });

  it('treats a degraded lifecycle state as a failed wake even without a verdict', () => {
    const chip = Activity.deferredWakeChip({ meta: { lifecycleState: 'degraded', restoreDeferred: true } }, '2d');
    assert.deepEqual(chip, { label: "can't resume · 2d", title: "Can't resume — the restore failed" });
  });

  it('ignores malformed input instead of throwing', () => {
    assert.equal(Activity.deferredWakeChip(null, '1h'), null);
    assert.equal(Activity.deferredWakeChip(undefined, '1h'), null);
    assert.equal(Activity.deferredWakeChip({ meta: { wakeFailure: 'nope' } }, '1h'), null);
    assert.equal(Activity.deferredWakeChip({ meta: { wakeFailure: null, wake_failure: [] } }, '1h'), null);
  });
});

// The chip itself is sliced out of the shipped index.html and run in a VM against the REAL module,
// so the wiring (not just the decision) is what the red-first proof exercises.
describe('sessionLifecycleChipHtml (wake-failure wiring)', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const { extractFunctionSource } = require('./helpers/source-slice');
  let cached = null;

  function loadChipRenderer() {
    if (cached) return cached;
    const root = path.join(__dirname, '..');
    const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
    const util = fs.readFileSync(path.join(root, 'public', 'js', 'core', '01-util.js'), 'utf8');
    const script = [
      extractFunctionSource(html, 'sessionLifecycleView', { sourcePath: 'public/index.html' }).text,
      extractFunctionSource(html, '_lifecycleCompactMemory', { sourcePath: 'public/index.html' }).text,
      extractFunctionSource(html, 'sessionLifecycleChipHtml', { sourcePath: 'public/index.html' }).text,
      extractFunctionSource(util, 'escHtml', { sourcePath: 'public/js/core/01-util.js' }).text,
    ].join('\n');
    cached = { script, SessionActivityUtils: Activity };
    return cached;
  }

  function render(session, overrides) {
    const { script, SessionActivityUtils } = loadChipRenderer();
    const context = vm.createContext({ SessionActivityUtils, console, ...(overrides || {}) });
    vm.runInContext(script, context, { filename: 'index.html#chip' });
    return context.sessionLifecycleChipHtml(session);
  }

  const failedRow = () => ({
    meta: {
      lifecycleState: 'deferred',
      restore_deferred: true,
      lastAgentOutputAt: new Date(Date.now() - 12 * 86_400_000).toISOString(),
      wakeFailure: { epoch: 1, reason: 'not_started', at: Date.now() - 60_000 },
    },
  });

  it('renders "can\'t resume · <age>" and the reason title when the wake reverted', () => {
    const html = render(failedRow());
    assert.match(html, />can't resume · 12d</);
    assert.match(html, /title="Can't resume — the session never started \(not_started\)/);
    assert.match(html, /class="session-lifecycle-chip deferred"/);
  });

  it('keeps "deferred · <age>" for a plain deferral', () => {
    const html = render({ meta: { lifecycleState: 'deferred', restore_deferred: true, lastAgentOutputAt: failedRow().meta.lastAgentOutputAt } });
    assert.match(html, />deferred · 12d</);
    assert.match(html, /title="Boot-deferred; starts on input/);
  });

  it('falls back to the plain deferred chip when the module (or the new helper) is not loaded', () => {
    const row = failedRow();
    assert.match(render(row, { SessionActivityUtils: undefined }), />deferred · —</);
    assert.match(render(row, { SessionActivityUtils: { recencyLabel: Activity.recencyLabel } }), />deferred · 12d</);
  });
});
