'use strict';

const crypto = require('crypto');

// Track the set of working directories a single coding session has touched.
//
// Memda resolves a coding turn's cwd per-request (coding-run-controller), so one
// long-lived session reused across two unrelated repos silently follows whichever
// directory it was last pointed at. Asked about a file built earlier in a DIFFERENT
// directory, the agent globbed its current cwd and missed it (a session that had
// built a file in one repo, was later reused for a different app repo, then asked
// for that file's path returned the current repo's files). Mirrors how
// OpenCode/Claude Code keep a session grounded: surface every root the session has
// worked in, every turn, instead of relying on a cwd-scoped search.
//
// Stored in brain KV (synchronous, survives restarts) keyed by the CTM chat
// session id — the stable key that groups sequential runTurn calls into one
// logical coding session (NOT the per-run transcript id).

const KEY_PREFIX = 'coding_session_workspaces:';
const ANCHOR_KEY_PREFIX = 'coding_session_anchor:';
const MAX_WORKSPACES = 12;

function readWorkspaces(brain, sessionKey) {
  if (!brain || !sessionKey || typeof brain.getKv !== 'function') return [];
  try {
    const raw = brain.getKv(KEY_PREFIX + sessionKey);
    if (!raw) return [];
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(arr) ? arr.filter((v) => typeof v === 'string' && v) : [];
  } catch {
    return [];
  }
}

// Append cwd to the session's recorded set (dedup, most-recent-wins cap) and
// persist. Returns the updated set. Never throws — a brain hiccup must not break a
// coding turn; the worst case is the prompt missing the extra-directory hint.
function recordSessionWorkspace(brain, sessionKey, cwd) {
  const existing = readWorkspaces(brain, sessionKey);
  if (!cwd) return existing;
  if (existing.includes(cwd)) return existing;
  const updated = [...existing, cwd].slice(-MAX_WORKSPACES);
  if (brain && sessionKey && typeof brain.setKv === 'function') {
    try {
      brain.setKv(KEY_PREFIX + sessionKey, JSON.stringify(updated));
    } catch {
      /* expected: brain.setKv throws on SQLITE_BUSY or a closed brain DB; the caller is
         returned the same in-memory `updated` list it would have gotten on success, and
         the only loss is that the extra-directory hint is absent from the NEXT turn's
         prompt — a coding turn must not fail because a KV write did. */
    }
  }
  return updated;
}

function readSessionAnchor(brain, sessionKey) {
  if (!brain || !sessionKey || typeof brain.getKv !== 'function') return '';
  try {
    const raw = brain.getKv(ANCHOR_KEY_PREFIX + sessionKey);
    return typeof raw === 'string' ? raw : '';
  } catch {
    return '';
  }
}

// The session's anchor is the FIRST workspace root it was grounded in — set ONCE and
// never changed, so a coding session has a stable "home" project (the OpenCode/Claude
// one-session-per-project model) even when a later turn is pointed at a different
// directory. Returns the anchor (existing or newly set), or '' when none is available.
function recordSessionAnchor(brain, sessionKey, root) {
  const existing = readSessionAnchor(brain, sessionKey);
  if (existing) return existing;
  if (!root) return '';
  const anchor = String(root);
  if (brain && sessionKey && typeof brain.setKv === 'function') {
    try {
      brain.setKv(ANCHOR_KEY_PREFIX + sessionKey, anchor);
    } catch {
      /* expected: brain.setKv throws on SQLITE_BUSY or a closed brain DB; the caller still
         gets `anchor` for this turn, and because readSessionAnchor will return '' next
         turn the anchor is simply re-derived and re-written then — set-once is preserved
         by the read above, never by this write succeeding. */
    }
  }
  return anchor;
}

// ── Durable Working Set state ───────────────────────────────────────────────
// The session's recent USER instructions (verbatim) + the files it has changed.
// These feed the always-present <working_set> prompt block so they survive a
// compaction — the agent keeps the thread (what you told it, what it changed)
// even after old conversation is summarized away. Same brain-KV-by-session-key
// pattern as the anchor/workspaces above.

const USER_TURNS_KEY_PREFIX = 'coding_session_user_turns:';
const CHANGED_FILES_KEY_PREFIX = 'coding_session_changed_files:';
const MAX_USER_TURNS = 24;
const MAX_USER_TURN_CHARS = 4000;
const MAX_CHANGED_FILES = 60;

function _readKvArray(brain, key) {
  if (!brain || typeof brain.getKv !== 'function') return [];
  try {
    const raw = brain.getKv(key);
    if (!raw) return [];
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(arr) ? arr.filter((v) => typeof v === 'string' && v) : [];
  } catch {
    return [];
  }
}

function readSessionUserTurns(brain, sessionKey) {
  if (!sessionKey) return [];
  return _readKvArray(brain, USER_TURNS_KEY_PREFIX + sessionKey);
}

// Append the user's verbatim instruction for this turn. Dedupes an immediate repeat
// (edit-resend), caps count + per-entry length. Never throws.
function recordSessionUserTurn(brain, sessionKey, text) {
  const existing = readSessionUserTurns(brain, sessionKey);
  const clean = String(text || '').trim();
  if (!clean) return existing;
  const entry = clean.length > MAX_USER_TURN_CHARS ? `${clean.slice(0, MAX_USER_TURN_CHARS)}…` : clean;
  if (existing[existing.length - 1] === entry) return existing;
  const updated = [...existing, entry].slice(-MAX_USER_TURNS);
  if (brain && sessionKey && typeof brain.setKv === 'function') {
    try {
      brain.setKv(USER_TURNS_KEY_PREFIX + sessionKey, JSON.stringify(updated));
    } catch {
      /* expected: brain.setKv throws on SQLITE_BUSY or a closed brain DB; the caller gets
         the same `updated` turn list back, and the only loss is that this instruction is
         missing from the <working_set> block after a later compaction — recording the
         user's turn must never abort the turn itself. */
    }
  }
  return updated;
}

function readSessionChangedFiles(brain, sessionKey) {
  if (!sessionKey) return [];
  return _readKvArray(brain, CHANGED_FILES_KEY_PREFIX + sessionKey);
}

// Union the turn's changed-file paths into the session's running set (dedup, capped).
function recordSessionChangedFiles(brain, sessionKey, files) {
  const existing = readSessionChangedFiles(brain, sessionKey);
  const incoming = (Array.isArray(files) ? files : []).map((f) => String(f || '').trim()).filter(Boolean);
  if (!incoming.length) return existing;
  const merged = [...existing];
  for (const f of incoming) if (!merged.includes(f)) merged.push(f);
  const updated = merged.slice(-MAX_CHANGED_FILES);
  if (brain && sessionKey && typeof brain.setKv === 'function') {
    try {
      brain.setKv(CHANGED_FILES_KEY_PREFIX + sessionKey, JSON.stringify(updated));
    } catch {
      /* expected: brain.setKv throws on SQLITE_BUSY or a closed brain DB; the caller gets
         the merged `updated` path list regardless, and the only loss is that these paths
         are missing from the <working_set> block on a later turn — the file changes
         themselves are already on disk and in the turn diff. */
    }
  }
  return updated;
}

// ── Repeat-ask detection ────────────────────────────────────────────────────
// A user sent the IDENTICAL prompt into one coding session 3 times.
// recordSessionUserTurn's edit-resend dedup (above, :110) silently collapses
// an immediate repeat to a single stored entry, so the repeat *signal* never
// reaches the model and run 3 replayed the earlier answer with ZERO tool
// calls. detectRepeatAsk is a separate, non-mutating-of-user-turns detector
// that keeps its OWN counter in brain KV, precisely because the deduped
// storage above cannot answer "how many times in a row was this asked" —
// three identical prompts leave only one stored entry to count.

const REPEAT_ASK_KEY_PREFIX = 'coding_session_repeat_ask:';

// Normalize an ask for repeat comparison: trim, collapse all whitespace runs
// (including newlines/tabs) to a single space, lowercase, strip trailing
// punctuation. Deliberately does NOT touch URLs/ids mid-string — two asks
// that differ only by a spreadsheet id are different asks, not a repeat.
function normalizeAskForRepeatCompare(text) {
  if (typeof text !== 'string') return '';
  return text
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/[.?!]+\s*$/, '')
    .trim();
}

// Detect whether `text` is a repeat of the last ask submitted for this
// session, and how many times in a row it's been asked. Maintains its own
// counter in brain KV (see header comment above) so the count survives the
// edit-resend dedup that collapses repeats out of the stored user-turn list.
// Never throws — a missing/broken brain must degrade to a sane non-repeat
// result, not break the coding turn.
function detectRepeatAsk(brain, sessionKey, text) {
  const normalized = normalizeAskForRepeatCompare(text);
  if (!normalized) return { repeated: false, repeatCount: 0, normalized: '' };

  const hash = crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 16);

  let prev = null;
  if (brain && sessionKey && typeof brain.getKv === 'function') {
    try {
      const raw = brain.getKv(REPEAT_ASK_KEY_PREFIX + sessionKey);
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === 'object' && typeof parsed.hash === 'string' && typeof parsed.count === 'number') {
        prev = parsed;
      }
    } catch {
      prev = null;
    }
  }

  const repeatCount = prev && prev.hash === hash ? prev.count + 1 : 1;
  const repeated = repeatCount > 1;

  if (brain && sessionKey && typeof brain.setKv === 'function') {
    try { brain.setKv(REPEAT_ASK_KEY_PREFIX + sessionKey, JSON.stringify({ hash, count: repeatCount })); } catch { /* expected: a KV write can fail under lock contention; the repeat counter is advisory and must never break a coding turn — worst case the next repeat re-counts from 1 */ }
  }

  return { repeated, repeatCount, normalized };
}

// ── knowledge-block supersession snapshots ─────────────────────────────
// (coding-prompts.js renderKnowledgeBlock) formats a knowledge section
// (project memory, verification ladder, ...) so it renders empty when
// unchanged from the {id, hash} snapshot the caller saw last time, and
// states a replacement when it changed. That machinery is a pure formatter —
// it never persists anything. This is the persistence half: one JSON blob
// per key (chat session id for project memory, repo id for the verification
// ladder — see coding-orchestrator.js callers), holding the last-emitted
// snapshot per section id, so "last turn" / "next turn" survive across
// separate runAgentLoop / plan() invocations exactly like sessionPlan above.

const KNOWLEDGE_SNAPSHOT_KEY_PREFIX = 'coding_session_knowledge_snapshot:';

function readKnowledgeSnapshot(brain, key, sectionId) {
  if (!brain || !key || !sectionId || typeof brain.getKv !== 'function') return null;
  try {
    const raw = brain.getKv(KNOWLEDGE_SNAPSHOT_KEY_PREFIX + key);
    if (!raw) return null;
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const snapshot = parsed && typeof parsed === 'object' ? parsed[sectionId] : null;
    if (snapshot && typeof snapshot === 'object' && typeof snapshot.id === 'string' && typeof snapshot.hash === 'string') {
      return snapshot;
    }
    return null;
  } catch {
    return null;
  }
}

// Persist `snapshot` ({id, hash} or null) for `sectionId` under `key`, merged
// with any other sections already stored there. Never throws — a brain
// hiccup here must not break the turn; the worst case is the next turn
// re-emitting a block it didn't strictly need to.
function recordKnowledgeSnapshot(brain, key, sectionId, snapshot) {
  if (!brain || !key || !sectionId || typeof brain.setKv !== 'function') return;
  let existing = {};
  if (typeof brain.getKv === 'function') {
    try {
      const raw = brain.getKv(KNOWLEDGE_SNAPSHOT_KEY_PREFIX + key);
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === 'object') existing = parsed;
    } catch {
      existing = {};
    }
  }
  existing[sectionId] = snapshot || null;
  // eslint-disable-next-line no-empty
  try {
    brain.setKv(KNOWLEDGE_SNAPSHOT_KEY_PREFIX + key, JSON.stringify(existing));
  } catch { /* expected: a KV write can fail under lock contention; the snapshot is a render-once optimisation, so losing it only re-renders an identical knowledge block next turn — never break a coding turn for it */ }
}

module.exports = {
  recordSessionWorkspace,
  readWorkspaces,
  recordSessionAnchor,
  readSessionAnchor,
  recordSessionUserTurn,
  readSessionUserTurns,
  recordSessionChangedFiles,
  readSessionChangedFiles,
  detectRepeatAsk,
  normalizeAskForRepeatCompare,
  readKnowledgeSnapshot,
  recordKnowledgeSnapshot,
  KEY_PREFIX,
  ANCHOR_KEY_PREFIX,
  USER_TURNS_KEY_PREFIX,
  CHANGED_FILES_KEY_PREFIX,
  REPEAT_ASK_KEY_PREFIX,
  KNOWLEDGE_SNAPSHOT_KEY_PREFIX,
  MAX_WORKSPACES,
};
