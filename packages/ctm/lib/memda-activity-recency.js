'use strict';

function enabled(env = process.env) {
  return env.CTM_MEMDA_ACTIVITY_RECENCY !== '0';
}

function timestampMs(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0 && /^\d+(?:\.\d+)?$/.test(String(value).trim())) {
    return Math.floor(numeric);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function firstTimestamp(...values) {
  for (const value of values) {
    const parsed = timestampMs(value);
    if (parsed > 0) return parsed;
  }
  return 0;
}

function durableActivitySeed(options = {}) {
  const now = timestampMs(options.now) || Date.now();
  if (!options.isRestore) {
    return {
      createdAtMs: now,
      createdAtDurable: false,
      lastActivityMs: now,
      lastMeaningfulActivityAtMs: now,
      durableEventAtMs: now,
    };
  }

  const task = options.task || {};
  const transcriptMeta = options.transcriptMeta || {};
  const createdAtMs = firstTimestamp(
    task._ctmOriginalCreatedAt,
    task._createdAtMs,
    task.created_at,
    task.createdAt,
    transcriptMeta.timestamp,
  );
  const explicitActivityMs = firstTimestamp(
    task.last_meaningful_activity_at,
    task.lastMeaningfulActivityAt,
  );
  const transcriptActivityMs = timestampMs(options.transcriptLastEventAt);
  const rowActivityMs = timestampMs(options.lastMessageAt);
  const durableEventAtMs = Math.max(transcriptActivityMs, rowActivityMs);
  const lastMeaningfulActivityAtMs = explicitActivityMs || durableEventAtMs || 0;

  return {
    createdAtMs,
    createdAtDurable: createdAtMs > 0,
    lastActivityMs: lastMeaningfulActivityAtMs || createdAtMs || 0,
    lastMeaningfulActivityAtMs,
    durableEventAtMs,
  };
}

function activityProjection(session, now = Date.now()) {
  const meaningfulAt = timestampMs(session?.lastMeaningfulActivityAt);
  const durableCreatedAt = session?._createdAtDurable ? timestampMs(session?.createdAt) : 0;
  const displayAt = meaningfulAt || durableCreatedAt;
  return {
    lastMeaningfulActivityAt: meaningfulAt,
    idleMin: displayAt > 0
      ? Math.max(0, Math.floor((timestampMs(now) - displayAt) / 60_000))
      : null,
  };
}

module.exports = {
  activityProjection,
  durableActivitySeed,
  enabled,
  firstTimestamp,
  timestampMs,
};
