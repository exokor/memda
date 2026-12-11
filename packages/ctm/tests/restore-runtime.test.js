'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const restoreRuntime = require('../lib/restore-runtime');

describe('restore-runtime', () => {
  it('marks startup restore as resuming and suppresses replay activity', () => {
    const now = Date.parse('2026-05-25T10:00:00.000Z');
    const session = { id: 'restore-session', lastActivity: now - 60_000, lastPtyActivity: 0 };

    const state = restoreRuntime.beginRestoreState(session, { now, runningHoldMs: 25_000 });

    assert.equal(state.until, now + 25_000);
    assert.equal(session._restoredFromStartup, true);
    assert.equal(session._restoreStarting, true);
    assert.equal(restoreRuntime.restoreStartingActive(session, now + 1_000), true);
    assert.equal(restoreRuntime.restoreActivitySuppressed(session, now + 1_000), true);
  });

  it('uses a bounded restore window even when a provider running hold is shorter', () => {
    const now = Date.parse('2026-05-25T10:00:00.000Z');
    const session = {};

    restoreRuntime.beginRestoreState(session, { now, runningHoldMs: 1_000 });

    assert.equal(
      session._restoreStartingUntil,
      now + restoreRuntime.DEFAULT_RESTORE_ACTIVITY_SUPPRESSION_MS,
    );
  });

  it('lets real user input end restore suppression before provider output arrives', () => {
    const now = Date.parse('2026-05-25T10:00:00.000Z');
    const session = {};
    restoreRuntime.beginRestoreState(session, { now, runningHoldMs: 20_000 });

    restoreRuntime.markUserInput(session, now + 2_000);

    assert.equal(session.lastUserInputAt, now + 2_000);
    assert.equal(session._restoredFromStartup, false);
    assert.equal(session._restoreStarting, false);
    assert.equal(restoreRuntime.restoreActivitySuppressed(session, now + 3_000), false);
  });

  it('lets real user input end a frame-gated restore after replay suppression expires', () => {
    const now = Date.parse('2026-05-25T10:00:00.000Z');
    const session = {};
    restoreRuntime.beginRestoreState(session, { now, runningHoldMs: 10_000 });

    restoreRuntime.markUserInput(session, now + 11_000);

    assert.equal(session.lastUserInputAt, now + 11_000);
    assert.equal(session._restoredFromStartup, false);
    assert.equal(session._restoreStarting, false);
  });

  it('ends restore suppression when the provider renders its first ready frame', () => {
    const now = Date.parse('2026-05-25T10:00:00.000Z');
    const session = {};
    restoreRuntime.beginRestoreState(session, { now, runningHoldMs: 20_000 });

    const changed = restoreRuntime.markProviderReady(session, now + 2_000, 'claude-ready-frame');

    assert.equal(changed, true);
    assert.equal(session._restoredFromStartup, false);
    assert.equal(session._restoreStarting, false);
    assert.equal(session._restoreProviderReadyAt, now + 2_000);
    assert.equal(session._restoreProviderReadySource, 'claude-ready-frame');
    assert.equal(restoreRuntime.restoreActivitySuppressed(session, now + 3_000), false);
    assert.equal(restoreRuntime.markProviderReady(session, now + 4_000, 'duplicate-frame'), false);
    assert.equal(session._restoreProviderReadySource, 'claude-ready-frame');
  });

  it('expires replay suppression without inventing running activity', () => {
    const now = Date.parse('2026-05-25T10:00:00.000Z');
    const session = {};
    restoreRuntime.beginRestoreState(session, { now, runningHoldMs: 10_000 });

    assert.equal(restoreRuntime.restoreStartingActive(session, now + 11_000), false);
    assert.equal(restoreRuntime.restoreActivitySuppressed(session, now + 11_000), false);
  });

  // The `restore` park protection's end
  // time, which a park refusal hands to a queued lead-model switch as `retryAt`.
  describe('restoreProtectionUntil', () => {
    const now = Date.parse('2026-05-25T10:00:00.000Z');
    const storm = (extra) => ({ restoreInProgress: false, restoreCompletedAt: 0, graceMs: 90_000, now, ...extra });

    it('is null when calm', () => {
      assert.equal(restoreRuntime.restoreProtectionUntil({}, storm()), null);
      assert.equal(restoreRuntime.restoreProtectionUntil(null, storm()), null);
      // a per-session window that has already expired is calm too
      const expired = { _restoreStarting: true, _restoreStartingUntil: now - 1 };
      assert.equal(restoreRuntime.restoreProtectionUntil(expired, storm()), null);
    });

    it('returns restoreCompletedAt + graceMs while inside the post-loop grace', () => {
      const completedAt = now - 30_000;
      assert.equal(
        restoreRuntime.restoreProtectionUntil({}, storm({ restoreCompletedAt: completedAt })),
        completedAt + 90_000,
      );
      // exactly at the grace boundary the protection no longer applies
      assert.equal(
        restoreRuntime.restoreProtectionUntil({}, storm({ restoreCompletedAt: now - 90_000 })),
        null,
      );
    });

    it('returns now + graceMs while the restore loop is still running (lower bound)', () => {
      assert.equal(
        restoreRuntime.restoreProtectionUntil({}, storm({ restoreInProgress: true })),
        now + 90_000,
      );
      // a negative graceMs must never move the answer into the past
      assert.equal(
        restoreRuntime.restoreProtectionUntil({}, storm({ restoreInProgress: true, graceMs: -1 })),
        now,
      );
    });

    it('returns _restoreStartingUntil for an active per-session window with a future until', () => {
      const session = { _restoreStarting: true, _restoreStartingUntil: now + 45_000 };
      assert.equal(restoreRuntime.restoreProtectionUntil(session, storm()), now + 45_000);
    });

    it('is null for an open-ended (until 0) per-session window outside the storm', () => {
      // `until` 0 means "ends when the restore finishes", a status edge — no clock to hand out.
      const session = { _restoreStarting: true, _restoreStartingUntil: 0 };
      assert.equal(restoreRuntime.restoreProtectionUntil(session, storm()), null);
    });

    it('returns the max when both the per-session window and the storm apply', () => {
      const session = { _restoreStarting: true, _restoreStartingUntil: now + 45_000 };
      assert.equal(
        restoreRuntime.restoreProtectionUntil(session, storm({ restoreInProgress: true })),
        now + 90_000,
        'the later of the two bounds wins',
      );
      const later = { _restoreStarting: true, _restoreStartingUntil: now + 120_000 };
      assert.equal(
        restoreRuntime.restoreProtectionUntil(later, storm({ restoreInProgress: true })),
        now + 120_000,
      );
    });
  });
});
