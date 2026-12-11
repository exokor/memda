'use strict';

// The verifier's goal comes from the user's OWN recent prompts (provenance
// 'human' only — never assistant text, never the tab title alone). `runOp`
// dispatches the 'readSessionUserPrompts' DB-owner op; a Memda-bridge session
// (goalSource already 'memda_prompt') short-circuits straight to its own goal.
// Any failure (throw/reject/timeout) degrades to goalSource:'none' — never throws.
//
// Additive to the { goal, goalSource, cwd } contract:
//   latest:  string  — newest human prompt, trimmed, <= 600 chars (head-truncated)
//   earlier: string[]— remaining rows oldest->newest, whitespace-collapsed, <= 300 chars each
//   title:   string  — session.title or ''
// The `goal` blob is unchanged so subprocess verifiers keep reading it.
//
// Approver peer-provenance design: CTM peer deliveries (program
// batches, session asks/replies) are dropped at READ time — a wider read is
// filtered through matchCtmDeliveryEnvelope, so older rows never
// become `latest`.

const { matchCtmDeliveryEnvelope } = require('@memda/shared/conversation-provenance');

const GOAL_READ_ROWS = 12;
const MAX_CACHE_ENTRIES = 500;
const _cache = new Map();
const _warnedAt = new Map();

function _warnOnce(sessionId, message) {
  const now = Date.now();
  const last = _warnedAt.get(sessionId) || 0;
  if (now - last < 5 * 60 * 1000) return;
  _warnedAt.set(sessionId, now);
  console.warn(`[approval-goal] read failed session=${String(sessionId).slice(0, 8)} err=${String(message || '').slice(0, 120)}`);
}

function _withTimeout(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), ms);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve({ value }); },
      (error) => { clearTimeout(timer); resolve({ error }); },
    );
  });
}

function _assembleGoal(title, rows, maxChars) {
  // rows arrive newest-first; assemble oldest->newest, truncating the OLDEST
  // entries first when over budget.
  const ordered = rows.slice().reverse().map((r) => String((r && r.text) || '').trim()).filter(Boolean);
  while (ordered.length > 1) {
    const candidate = (title ? `Session: ${title}\n` : '') + ordered.join('\n---\n');
    if (candidate.length <= maxChars) break;
    ordered.shift();
  }
  const body = (title ? `Session: ${title}\n` : '') + ordered.join('\n---\n');
  return body.slice(0, maxChars);
}

// Split the same rows into the CURRENT instruction (`latest`, the
// newest prompt, head-truncated) and the older ones (`earlier`, oldest->newest,
// whitespace-collapsed, empties dropped) so the judge can weight the newest first.
function _splitPrompts(rows) {
  const texts = (Array.isArray(rows) ? rows : []).map((r) => String((r && r.text) || ''));
  const latest = texts[0].trim().slice(0, 600);
  const earlier = texts.slice(1).reverse().map((t) => t.replace(/\s+/g, ' ').trim().slice(0, 300)).filter(Boolean);
  return { latest, earlier };
}

function _noGoal(cwd) {
  return { goal: '', goalSource: 'none', cwd, latest: '', earlier: [], title: '' };
}

async function buildGoalContext({ session, runOp, now = Date.now, ttlMs = 60_000, maxPrompts = 3, maxChars = 900 } = {}) {
  const cwd = String((session && (session.cwd || (session.meta && session.meta.cwd))) || '').trim();
  const sessionTitle = String((session && session.title) || '');
  if (session && session.goalSource === 'memda_prompt') {
    return { goal: String(session.goal || ''), goalSource: 'memda_prompt', cwd, latest: String(session.goal || ''), earlier: [], title: sessionTitle };
  }
  const sessionId = session && session.id;
  if (!sessionId || typeof runOp !== 'function') return _noGoal(cwd);
  const cached = _cache.get(sessionId);
  const t = now();
  if (cached && (t - cached.at) < ttlMs) return { ...cached.value, cwd };
  let result;
  try {
    const raced = await _withTimeout(runOp('readSessionUserPrompts', { sessionId, limit: Math.max(maxPrompts, GOAL_READ_ROWS) }), 50);
    if (raced.timedOut) { _warnOnce(sessionId, 'timeout'); result = _noGoal(cwd); }
    else if (raced.error) { _warnOnce(sessionId, raced.error && raced.error.message); result = _noGoal(cwd); }
    else {
      const read = Array.isArray(raced.value) ? raced.value : [];
      // Drop CTM's own program/session-ask deliveries, which persist as
      // provenance='human'. Order is preserved (newest first) before the slice.
      const rows = read.filter((r) => !matchCtmDeliveryEnvelope(String((r && r.text) || ''))).slice(0, maxPrompts);
      if (rows.length) {
        const { latest, earlier } = _splitPrompts(rows);
        result = { goal: _assembleGoal(sessionTitle, rows, maxChars), goalSource: 'user_prompts', latest, earlier, title: sessionTitle };
      } else {
        result = _noGoal(cwd);
      }
    }
  } catch (error) {
    _warnOnce(sessionId, error && error.message);
    result = _noGoal(cwd);
  }
  // Cache successes only: a transient owner timeout must not pin 'none' for a whole TTL.
  if (result.goalSource !== 'none') _cache.set(sessionId, { at: t, value: result });
  if (_cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = _cache.keys().next().value;
    _cache.delete(oldestKey);
  }
  return { ...result, cwd };
}

// Own the injected DB reader alongside goal assembly, rather than in the frozen
// approval-agent entrypoint. Each consumer keeps its own reader binding.
function createGoalContextReader() {
  let runOp = null;
  return {
    buildSessionContext(session) {
      return buildGoalContext({ session, runOp });
    },
    setRunOp(fn) {
      runOp = typeof fn === 'function' ? fn : null;
    },
  };
}

module.exports = { buildGoalContext, createGoalContextReader };
