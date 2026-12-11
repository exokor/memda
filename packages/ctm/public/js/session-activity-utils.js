'use strict';

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.SessionActivityUtils = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ACTIVE_ACTIVITY_BUCKET_MS = 10 * 60 * 1000;
  const ACTIVE_STATUS_RANK = { running: 0, resuming: 1, waiting: 2, idle: 3, stale: 3, exited: 4 };
  const OBSERVED_TIME_FUTURE_SKEW_MS = 60 * 1000;

  function parseTimeMs(value) {
    if (value === null || value === undefined || value === '') return 0;
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    if (value instanceof Date) {
      const ms = value.getTime();
      return Number.isFinite(ms) ? ms : 0;
    }
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : 0;
  }

  function normalizeObservedTimeMs(value, now = Date.now()) {
    const ms = parseTimeMs(value);
    if (!ms) return 0;
    if (ms > now + OBSERVED_TIME_FUTURE_SKEW_MS) return 0;
    return ms > now ? now : ms;
  }

  function firstPresent(values) {
    for (const value of values) {
      if (value !== null && value !== undefined && value !== '') return value;
    }
    return '';
  }

  function sessionMeta(session) {
    return (session && session.meta) ? session.meta : (session || {});
  }

  function sessionLabel(id, session) {
    // The label is the payload's titleView, rendered by the one helper — not a
    // label/title/aiTitle precedence chain. An old row with no view keeps the legacy fields.
    const meta = sessionMeta(session);
    const view = meta.titleView || (typeof legacyTitleView === 'function' ? legacyTitleView(meta) : null);
    const label = (typeof titleViewText === 'function' ? titleViewText(view) : '') || firstPresent([meta.label, id]);
    return String(label || '').trim() || String(id || '');
  }

  // RECENT-SESSIONS-ONLY. sessionTouchedValue / sessionTouchedAtMs
  // / recentSessionUpdatedValue / recentSessionUpdatedAtMs back the "Recent
  // Sessions" tab (durable, server-round-tripped session rows), NOT the
  // ACTIVE SESSIONS sidebar. They disagree with each other on purpose for
  // that surface (sessionTouched* takes the FIRST present value of a
  // fileModifiedAt-led field list; recentSessionUpdated* takes the MAX over
  // largely the same fields, transcript-time first) and both are led by
  // fileModifiedAt/modifiedAt — mutation/liveness clocks that
  // RECENCY_ACTIVITY_FIELDS below deliberately excludes. Do not reuse either
  // family for sidebar work: the sidebar's single source of truth is
  // `sessionRecency()` / `recencyLabel()` further down this file.
  function sessionTouchedValue(session, now = Date.now()) {
    const meta = sessionMeta(session);
    const values = [
      meta.fileModifiedAt,
      meta.modifiedAt,
      meta.lastActivity,
      meta.timestamp,
      meta.createdAt,
    ];
    for (const value of values) {
      if (normalizeObservedTimeMs(value, now)) return value;
    }
    return '';
  }

  // RECENT-SESSIONS-ONLY. See sessionTouchedValue above; do not
  // use for sidebar recency/sort. Sidebar work belongs on sessionRecency().
  function sessionTouchedAtMs(session, now = Date.now()) {
    const meta = sessionMeta(session);
    const times = [
      meta.fileModifiedAt,
      meta.modifiedAt,
      meta.lastActivity,
      meta.timestamp,
      meta.createdAt,
    ].map((value) => normalizeObservedTimeMs(value, now)).filter((ms) => ms > 0);
    return times.length ? Math.max(...times) : 0;
  }

  // RECENT-SESSIONS-ONLY. See sessionTouchedValue above; do not
  // use for sidebar recency/sort. Sidebar work belongs on sessionRecency().
  function recentSessionUpdatedValue(session, now = Date.now()) {
    const meta = sessionMeta(session);
    const durableValues = [
      meta.lastMessageAt,
      meta.lastActivityAt,
      meta.activityAt,
      meta.fileModifiedAt,
      meta.modifiedAt,
    ];
    for (const value of durableValues) {
      if (parseTimeMs(value)) return value;
    }
    return sessionTouchedValue(session, now);
  }

  // RECENT-SESSIONS-ONLY. See sessionTouchedValue above; do not
  // use for sidebar recency/sort. Sidebar work belongs on sessionRecency().
  function recentSessionUpdatedAtMs(session, now = Date.now()) {
    const meta = sessionMeta(session);
    const transcriptTimes = [
      meta.lastMessageAt,
      meta.lastActivityAt,
      meta.activityAt,
    ].map(parseTimeMs).filter((ms) => ms > 0);
    if (transcriptTimes.length) return transcriptTimes[0];

    const durableTimes = [
      meta.fileModifiedAt,
      meta.modifiedAt,
    ].map(parseTimeMs).filter((ms) => ms > 0);
    if (durableTimes.length) return Math.max(...durableTimes);
    return sessionTouchedAtMs(session, now);
  }

  // compareActiveByActivity / compareActiveByStatusThenActivity
  // (and their private helpers activityBucket / compareLabels) were removed
  // here. They had zero production callers — the live sidebar comparator is
  // `compareActiveByStatusThenDisplayOrder` in public/index.html, which reads
  // `SessionActivityUtils.sessionRecency()` (see sessionRecency below), not
  // this file's comparators — yet these were the only comparators the test
  // suite exercised, and they bucketed activity to 10 minutes and then sorted
  // alphabetically by label, which is not what the app does. Confirmed via
  // `grep -rn --include='*.js' --include='*.html' -e compareActiveByStatusThenActivity
  // -e compareActiveByActivity public/` returning only this file's own
  // definitions/exports before deletion. Their tests were re-pointed at the
  // live comparator: see tests/active-session-collapse.test.js ("shown
  // sessions are ordered by the exact value the chip displays", flag-off
  // parity) and tests/session-activity-utils.test.js. ACTIVE_STATUS_RANK
  // remains exported/used (public/index.html reads it directly as the
  // fallback status-rank map for the live comparator);
  // ACTIVE_ACTIVITY_BUCKET_MS also remains exported/used (public/index.html
  // `activeActivityBucket()` still buckets by it for the client-only "recent"
  // activity heuristic — unrelated to the deleted sort comparators).

  // ONE clock for "how long ago" — the age of the agent's own
  // output (lastAgentOutputAt: agent-class PTY output or transcript growth, stamped by the
  // server ledger). Never lastActivity / lastPtyActivity / lastMeaningfulActivityAt: those move
  // on viewer repaints, keystrokes and attach, so a badge built on them reads "now" on an idle tab.
  // The live client row (`session._statusRow`) carries the newest value between list refreshes.
  // Fallback only when no agent output is known: the ledger value is lost on every CTM restart,
  // so sessionRecency() then reads the persisted lastMeaningfulActivityAt (when newer than
  // createdAt) instead of showing creation age; it is deliberately NOT in this list, so any
  // agent output still wins outright.
  const RECENCY_ACTIVITY_FIELDS = [
    'lastAgentOutputAt',
  ];

  function snakeCase(name) {
    return name.replace(/[A-Z]/g, (ch) => '_' + ch.toLowerCase());
  }

  function readField(meta, field) {
    if (meta[field] !== undefined) return meta[field];
    const snake = snakeCase(field);
    return meta[snake];
  }

  /**
   * The single recency accessor for the ACTIVE SESSIONS sidebar.
   * @returns {{ atMs:number, source:string, confidence:'activity'|'created'|'unknown' }}
   *   atMs === 0  <=>  confidence === 'unknown'
   */
  function sessionRecency(session, now = Date.now()) {
    const meta = sessionMeta(session);

    const liveRow = session && session._statusRow;
    let bestMs = 0;
    let bestSource = '';
    for (const field of RECENCY_ACTIVITY_FIELDS) {
      const ms = Math.max(
        normalizeObservedTimeMs(readField(meta, field), now),
        liveRow ? normalizeObservedTimeMs(liveRow[field], now) : 0,
      );
      if (ms > bestMs) {
        bestMs = ms;
        bestSource = field;
      }
    }
    if (bestMs > 0) {
      return { atMs: bestMs, source: bestSource, confidence: 'activity' };
    }

    const createdMs = normalizeObservedTimeMs(readField(meta, 'createdAt'), now);
    const meaningfulMs = normalizeObservedTimeMs(readField(meta, 'lastMeaningfulActivityAt'), now);
    if (meaningfulMs > 0 && meaningfulMs > createdMs) {
      return { atMs: meaningfulMs, source: 'lastMeaningfulActivityAt', confidence: 'activity' };
    }

    if (createdMs > 0) {
      return { atMs: createdMs, source: 'createdAt', confidence: 'created' };
    }

    return { atMs: 0, source: '', confidence: 'unknown' };
  }

  /** <1m -> 'now' | <60m -> 'Nm' | <48h -> 'Nh' | <30d -> 'Nd' | else absolute 'MMM D' */
  function formatRecency(atMs, now = Date.now()) {
    const ms = Number.isFinite(atMs) ? atMs : 0;
    const delta = Math.max(0, now - ms);

    if (delta < 60_000) return 'now';
    if (delta < 3_600_000) return Math.floor(delta / 60_000) + 'm';
    if (delta < 172_800_000) return Math.floor(delta / 3_600_000) + 'h';
    if (delta < 2_592_000_000) return Math.floor(delta / 86_400_000) + 'd';
    return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  /** @returns {{ text:string, title:string, kind:'activity'|'created'|'unknown' }} */
  function recencyLabel(session, now = Date.now()) {
    const { atMs, source, confidence } = sessionRecency(session, now);

    if (confidence === 'unknown') {
      return { text: '—', title: 'No recorded activity for this session', kind: 'unknown' };
    }

    const text = formatRecency(atMs, now);
    const locale = new Date(atMs).toLocaleString();
    if (confidence === 'created') {
      return { text, title: 'Created ' + locale, kind: 'created' };
    }
    if (source === 'lastMeaningfulActivityAt') {
      return { text, title: 'Last active: ' + locale, kind: 'activity' };
    }
    return { text, title: 'Last agent output: ' + locale, kind: 'activity' };
  }

  // Wake-failure chip: the server REVERTS a deferred placeholder to `deferred` when a wake
  // does not start (server/parts/54-start-deferred.js stamps `session._wakeFailure = {epoch, reason,
  // at}` and the row payload exposes it as `wakeFailure`; server/parts/55-set-deferred.js also
  // records a runtime lifecycle `degraded`). By lifecycle alone the row is indistinguishable from an
  // untried deferral, so its chip used to read `deferred · 12d` even though every wake failed.
  // The server's own verdict is the fix: `wakeFailure` (or a `degraded` lifecycle state) means the
  // last wake failed, and the chip says so.
  const WAKE_FAILURE_PHRASES = {
    capacity: 'CTM was at its live-session limit',
    gate_busy: 'another wake was already in progress',
    not_started: 'the session never started',
    restore_error: 'the restore errored',
  };

  /**
   * The server's reverted-wake verdict for a row, or null.
   * @returns {{reason:string, at:number}|null}
   */
  function wakeFailureOf(session) {
    const meta = sessionMeta(session);
    const raw = meta.wakeFailure || meta.wake_failure;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return { reason: String(raw.reason || '').trim(), at: Number(raw.at) || 0 };
  }

  /**
   * The deferred lifecycle chip's override, or null for a plain deferral.
   * @param {object} session  the sidebar/tab row (server payload row under `.meta`)
   * @param {string} age      the recency label already rendered for this row
   * @returns {{label:string, title:string}|null}
   */
  function deferredWakeChip(session, age) {
    const meta = sessionMeta(session);
    const failure = wakeFailureOf(session);
    const degraded = String(meta.lifecycleState || meta.lifecycle_state || '').toLowerCase() === 'degraded';
    if (!failure && !degraded) return null;
    const phrase = (failure && WAKE_FAILURE_PHRASES[failure.reason]) || 'the wake failed';
    const detail = failure
      ? `${phrase}${failure.reason ? ' (' + failure.reason + ')' : ''}`
      : 'the restore failed';
    return { label: `can't resume · ${age}`, title: `Can't resume — ${detail}` };
  }

  return {
    ACTIVE_ACTIVITY_BUCKET_MS,
    ACTIVE_STATUS_RANK,
    OBSERVED_TIME_FUTURE_SKEW_MS,
    RECENCY_ACTIVITY_FIELDS,
    formatRecency,
    deferredWakeChip,
    normalizeObservedTimeMs,
    parseTimeMs,
    recencyLabel,
    recentSessionUpdatedAtMs,
    recentSessionUpdatedValue,
    sessionLabel,
    sessionRecency,
    sessionTouchedAtMs,
    sessionTouchedValue,
  };
});
