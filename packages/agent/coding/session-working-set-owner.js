'use strict';

const {
  KEY_PREFIX: WORKSPACES_PREFIX,
  ANCHOR_KEY_PREFIX,
  USER_TURNS_KEY_PREFIX,
  CHANGED_FILES_KEY_PREFIX,
} = require('./session-workspaces');
const { KEY_PREFIX: PLAN_KEY_PREFIX } = require('./session-plan');

const WORKING_SET_OWNER_TIMEOUT_MS = 750;
const MAX_SESSION_KEY_CHARS = 512;
const MAX_PROMPT_CHARS = 4000;

function normalizeSessionKey(value) {
  return String(value || '').trim().slice(0, MAX_SESSION_KEY_CHARS);
}

function workingSetKeys(sessionKey) {
  const key = normalizeSessionKey(sessionKey);
  if (!key) return [];
  return [
    `${WORKSPACES_PREFIX}${key}`,
    `${ANCHOR_KEY_PREFIX}${key}`,
    `${USER_TURNS_KEY_PREFIX}${key}`,
    `${CHANGED_FILES_KEY_PREFIX}${key}`,
    `${PLAN_KEY_PREFIX}${key}`,
  ];
}

function boundedTimeout(value) {
  // A caller's NUMBER 0 is the owner client's own "no request timer" (lib/brain-owner-request.js: a
  // timeoutMs of 0 sets no deadline), passed through as-is -- a test's real worker must not race a
  // wall-clock bound under host load. The env knob is a string, so an unset or `0` env keeps the default.
  if (value === 0) return 0;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return WORKING_SET_OWNER_TIMEOUT_MS;
  return Math.max(1, Math.min(5000, Math.floor(parsed)));
}

function normalizeSnapshot(result, sessionKey) {
  const allowed = new Set(workingSetKeys(sessionKey));
  const values = new Map();
  for (const entry of Array.isArray(result?.entries) ? result.entries : []) {
    if (allowed.has(entry?.key)) values.set(entry.key, entry.value ?? null);
  }
  return values;
}

function parseArray(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mutationForSet(sessionKey, key, previous, value) {
  const next = value ?? null;
  if (key === `${WORKSPACES_PREFIX}${sessionKey}`) {
    const prior = new Set(parseArray(previous).map(String));
    return { workspaces: parseArray(next).map(String).filter((item) => item && !prior.has(item)) };
  }
  if (key === `${ANCHOR_KEY_PREFIX}${sessionKey}`) {
    return previous ? {} : { anchor: String(next || '') };
  }
  if (key === `${USER_TURNS_KEY_PREFIX}${sessionKey}`) {
    const prior = parseArray(previous);
    const updated = parseArray(next);
    if (JSON.stringify(prior) === JSON.stringify(updated) || !updated.length) return {};
    return { userTurns: [String(updated.at(-1) || '')] };
  }
  if (key === `${CHANGED_FILES_KEY_PREFIX}${sessionKey}`) {
    const prior = new Set(parseArray(previous).map(String));
    return { changedFiles: parseArray(next).map(String).filter((item) => item && !prior.has(item)) };
  }
  if (key === `${PLAN_KEY_PREFIX}${sessionKey}`) {
    return { plan: parseArray(next), replacePlan: true };
  }
  return {};
}

function hasMutation(mutation) {
  return mutation.replacePlan === true
    || Boolean(mutation.anchor)
    || ['workspaces', 'userTurns', 'changedFiles'].some((key) => mutation[key]?.length);
}

function createWorkingSetBrainFacade({ client, sessionKey, snapshot, timeoutMs } = {}) {
  const normalizedSession = normalizeSessionKey(sessionKey);
  const allowed = new Set(workingSetKeys(normalizedSession));
  const values = normalizeSnapshot(snapshot, normalizedSession);
  const pending = new Set();
  const requestTimeoutMs = boundedTimeout(timeoutMs);

  const track = (request) => {
    const promise = Promise.resolve(request).catch(() => null);
    pending.add(promise);
    promise.finally(() => pending.delete(promise));
  };

  return {
    getKv(key) {
      if (!allowed.has(key)) return null;
      return values.has(key) ? values.get(key) : null;
    },
    setKv(key, value) {
      if (!allowed.has(key)) return null;
      const previous = values.has(key) ? values.get(key) : null;
      const mutation = mutationForSet(normalizedSession, key, previous, value);
      values.set(key, value ?? null);
      if (!hasMutation(mutation)) return value ?? null;
      try {
        track(client.updateCodingSessionWorkingSet(
          normalizedSession,
          mutation,
          { bestEffort: true, timeoutMs: requestTimeoutMs }
        ));
      } catch {
        // The turn can keep using its local snapshot. A later preflight retries
        // from durable state without opening a competing SQLite connection.
      }
      return value ?? null;
    },
    async flush({ timeoutMs: flushTimeoutMs = requestTimeoutMs } = {}) {
      if (!pending.size) return { ok: true, pending: 0 };
      let timer = null;
      const outcome = await Promise.race([
        Promise.allSettled([...pending]).then(() => ({ ok: true, pending: 0 })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ ok: false, timedOut: true, pending: pending.size }), boundedTimeout(flushTimeoutMs));
        }),
      ]);
      if (timer) clearTimeout(timer);
      return outcome;
    },
  };
}

async function hydrateCodingSessionWorkingSet({
  client,
  sessionKey,
  cwd,
  root,
  prompt,
  timeoutMs = process.env.MEMDA_WORKING_SET_OWNER_TIMEOUT_MS,
} = {}) {
  const normalizedSession = normalizeSessionKey(sessionKey);
  if (!client?.prepareCodingSessionWorkingSet || !client?.updateCodingSessionWorkingSet || !normalizedSession) {
    return null;
  }
  const requestTimeoutMs = boundedTimeout(timeoutMs);
  const snapshot = await client.prepareCodingSessionWorkingSet({
    sessionKey: normalizedSession,
    cwd: String(cwd || '').slice(0, 4096),
    root: String(root || '').slice(0, 4096),
    prompt: String(prompt || '').trim().slice(0, MAX_PROMPT_CHARS),
  }, { timeoutMs: requestTimeoutMs });
  return createWorkingSetBrainFacade({
    client,
    sessionKey: normalizedSession,
    snapshot,
    timeoutMs: requestTimeoutMs,
  });
}

module.exports = {
  WORKING_SET_OWNER_TIMEOUT_MS,
  createWorkingSetBrainFacade,
  hydrateCodingSessionWorkingSet,
  normalizeSessionKey,
  workingSetKeys,
};
