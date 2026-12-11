'use strict';

const crypto = require('crypto');

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

// Fields a busy session rewrites on every rebuild.
// They carry no durable session identity, so excluding them from the revision hash is what
// lets a rebuild that only re-derived activity/RSS/idle values stay "unchanged". Left in,
// each rebuild looks like a real change and the client's refetch -> dirty-mark -> rebuild
// -> broadcast cycle never quiesces.
const STANDUP_REVISION_VOLATILE_KEYS = Object.freeze([
  'ageMs', 'verdictAt', 'lastActivity', 'lastAgentOutputAt', 'rss_mb', 'rssMB', 'idleMin', 'idle_min',
]);

function canonicalSessionForRevision(session) {
  const out = {};
  for (const key of Object.keys(session || {}).sort()) {
    if (STANDUP_REVISION_VOLATILE_KEYS.includes(key)) continue;
    if (key === 'evidence' && Array.isArray(session[key])) {
      out[key] = session[key].filter((item) => !/^last activity\b/i.test(String(item || '')));
      continue;
    }
    out[key] = session[key];
  }
  return out;
}

// Which data-changed broadcasts imply the standup materialized snapshot is stale. A
// standup 'refreshed' broadcast is the rebuild *finishing* — treating it as a dirty-mark
// reactivates the same loop one hop later, so it is explicitly excluded.
function dataChangedMarksStandupDirty(resource, method) {
  if (resource !== 'sessions' && resource !== 'standup' && resource !== 'session') return false;
  return !(resource === 'standup' && method === 'refreshed');
}

function publicLaneSummary(lane) {
  const { sessions, ...rest } = lane || {};
  return rest;
}

function hashValue(value) {
  return crypto.createHash('sha1').update(stableStringify(value)).digest('hex');
}

function snapshotIndex(snapshot) {
  const sessions = Array.isArray(snapshot?.sessions) ? snapshot.sessions : [];
  const sessionHashes = new Map();
  const sessionsById = new Map();
  const order = [];

  for (const session of sessions) {
    const id = String(session?.id || '');
    if (!id) continue;
    order.push(id);
    sessionsById.set(id, session);
    sessionHashes.set(id, hashValue(canonicalSessionForRevision(session)));
  }

  const revisionPayload = {
    counts: snapshot?.counts || {},
    bucketCounts: snapshot?.bucketCounts || {},
    order,
    sessions: order.map((id) => [id, sessionHashes.get(id)]),
  };

  return {
    revision: hashValue(revisionPayload).slice(0, 20),
    generatedAt: snapshot?.generatedAt || new Date().toISOString(),
    counts: snapshot?.counts || {},
    bucketCounts: snapshot?.bucketCounts || {},
    lanes: Array.isArray(snapshot?.lanes) ? snapshot.lanes.map(publicLaneSummary) : [],
    order,
    sessionsById,
    sessionHashes,
  };
}

// Loop guard: the server pushes a data-changed('standup') broadcast only when a
// background rebuild actually changed something, otherwise refresh -> broadcast -> client
// refetch -> (no-op) dirty-mark -> refresh would cycle forever. Comparing revisions (rather
// than object identity) means a rebuild that reproduces byte-identical content — the common
// case for a dirty-mark that turned out to be a no-op — is correctly treated as unchanged.
function snapshotRevisionChanged(previousSnapshot, nextSnapshot) {
  if (!nextSnapshot) return false;
  const nextRevision = snapshotIndex(nextSnapshot).revision;
  if (!previousSnapshot) return true;
  const previousRevision = snapshotIndex(previousSnapshot).revision;
  return previousRevision !== nextRevision;
}

// The one derivation of a standup response's shape, shared by the route's
// `X-CTM-Standup-Shape` header and its unit test so the two can never drift. A full response
// (incremental false) is the "server could not diff `since`" case.
function standupResponseShape(payload) {
  if (payload?.unchanged) return 'unchanged';
  if (payload?.incremental) return 'delta';
  return 'full';
}

function createStandupIncrementalCache(options = {}) {
  const maxEntries = Math.max(2, Number(options.maxEntries) || 12);
  const entries = new Map();
  // The outcome of buildResponse was previously invisible. Count it so the
  // delta-versus-full decision can be read live (diagnostics + the route header).
  const served = { unchanged: 0, delta: 0, full: 0 };
  // Full responses to a non-empty `since` only. ringFull at the moment of the miss (before
  // remember) means the revision was probably evicted; ringNotFull means this boot never
  // served it (a CTM restart empties the ring) — these counters distinguish the two.
  const sinceMiss = { ringFull: 0, ringNotFull: 0 };

  // Store only what a later diff reads. Previously the whole snapshotIndex
  // (incl. sessionsById — every session object of up to 24 old snapshots) was pinned; the diff
  // at lines below reads only `previous.sessionHashes` and `previous.order`.
  function remember(index) {
    if (!index?.revision) return;
    entries.delete(index.revision);
    entries.set(index.revision, {
      revision: index.revision,
      order: index.order,
      sessionHashes: index.sessionHashes,
    });
    while (entries.size > maxEntries) {
      const first = entries.keys().next().value;
      entries.delete(first);
    }
  }

  function stats() {
    return {
      entries: entries.size,
      maxEntries,
      served: { ...served },
      sinceMiss: { ...sinceMiss },
    };
  }

  function buildResponse(snapshot, sinceRevision = '') {
    const current = snapshotIndex(snapshot);
    const since = String(sinceRevision || '').trim();

    let response;
    if (since && since === current.revision) {
      served.unchanged += 1;
      response = {
        generatedAt: current.generatedAt,
        revision: current.revision,
        incremental: true,
        unchanged: true,
        counts: current.counts,
        bucketCounts: current.bucketCounts,
        lanes: current.lanes,
        sessionOrder: current.order,
        removedSessionIds: [],
        sessions: [],
      };
    } else {
      const previous = since ? entries.get(since) : null;
      if (previous) {
        served.delta += 1;
        const changed = [];
        for (const id of current.order) {
          if (previous.sessionHashes.get(id) !== current.sessionHashes.get(id)) {
            changed.push(current.sessionsById.get(id));
          }
        }
        const removed = [];
        for (const id of previous.order) {
          if (!current.sessionsById.has(id)) removed.push(id);
        }
        response = {
          generatedAt: current.generatedAt,
          revision: current.revision,
          incremental: true,
          unchanged: false,
          counts: current.counts,
          bucketCounts: current.bucketCounts,
          lanes: current.lanes,
          sessionOrder: current.order,
          removedSessionIds: removed,
          sessions: changed,
        };
      } else {
        served.full += 1;
        if (since) {
          // Read the ring occupancy BEFORE remember(current) — that is what the caller's
          // `since` hit against.
          if (entries.size >= maxEntries) sinceMiss.ringFull += 1;
          else sinceMiss.ringNotFull += 1;
        }
        response = {
          ...snapshot,
          revision: current.revision,
          incremental: false,
          unchanged: false,
        };
      }
    }

    remember(current);
    return response;
  }

  return {
    buildResponse,
    stats,
    _entries: entries,
  };
}

module.exports = {
  createStandupIncrementalCache,
  standupResponseShape,
  stableStringify,
  snapshotIndex,
  snapshotRevisionChanged,
  dataChangedMarksStandupDirty,
  STANDUP_REVISION_VOLATILE_KEYS,
};
