'use strict';

// Shared "user-prompt index" compute for the Queue Builder prompt-preview. Extracted from
// server.js so the SAME logic runs on the main thread (live connection, fallback) AND on
// the read-pool worker (read-only connection) — keeping the SELECT-all-user-rows + sort +
// exclusions + sha1-per-prompt fingerprint OFF the main event loop. It is a pure
// read: takes a db handle + already-resolved inputs (sourceIds, exclusion rows, a flag for
// whether the session has a Codex source) so the worker needs no owner/source resolution.
//
// Output is identical by construction to the previous inline path, so moving it off-thread
// (or falling back to it on main) can never change the prompt list.

const crypto = require('crypto');
const { sortTimelineMessagesInPlace } = require('./timeline-order');
const { classifyUserProvenance } = require('@memda/shared/conversation-provenance');
// The v2 prompt rows are filtered by the ONE origin predicate too, so a CTM
// delivery stored as user_prompt/human never reaches the prompt index.
const { isOwnerPrompt } = require('../public/js/core/message-origin');

// The prompt index lists what the HUMAN asked. It reads the provenance
// the parser stamped and only falls back to a text-envelope classification for
// rows that predate the stamp (legacy projections).
function _notHuman(msg, text) {
  const stamped = String(msg?.provenance || msg?.metadata?.provenance || '');
  if (stamped) return stamped !== 'human';
  return classifyUserProvenance({ provider: 'claude', text }).provenance !== 'human';
}

// Lazy so a require cycle in session-history (large) can't break worker boot.
let _isCodexSyntheticUserText = null;
function _codexSynthetic(text) {
  if (!_isCodexSyntheticUserText) {
    try { _isCodexSyntheticUserText = require('./session-history').isCodexSyntheticUserText; }
    catch { _isCodexSyntheticUserText = () => false; }
  }
  return _isCodexSyntheticUserText(text);
}

function _normalizePromptVersionText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
}
function _promptVersionHash(input) {
  return crypto.createHash('sha1').update(String(input || '')).digest('hex').slice(0, 16);
}
function _sessionMessageTextHash(text) {
  return crypto.createHash('sha256').update(String(text || '').replace(/\s+/g, ' ').trim()).digest('hex');
}
function _msgText(m) { return (m && (m.text || m.content || m.message)) || ''; }
function _msgTs(m) { return (m && (m.timestamp || m.created_at || m.createdAt)) || ''; }

// Per-prompt preview cap (chars) and per-session row ceiling. Env-overridable. The client
// (index.html `_extractPromptPreview`) only ever keeps the first meaningful line of each
// prompt, so retaining/shipping full multi-KB bodies is pure waste — and the dominant driver
// of the apiSessionPrompts OOM was a leading multi-KB <system-reminder>…</system-reminder>
// block on every prompt. We strip the SAME blocks the client strips first (so the client's
// extraction output is byte-identical), then cap length. maxRows bounds a pathological session.
const PROMPT_PREVIEW_MAX_CHARS = Math.max(200, Number(process.env.CTM_PROMPT_PREVIEW_MAX_CHARS) || 2000);
const PROMPT_INDEX_MAX_ROWS = Math.max(200, Number(process.env.CTM_PROMPT_INDEX_MAX_ROWS) || 5000);
const USER_PROMPT_TAIL_IDENTITY_MAX = 200;

// Strip the large system-injected blocks the client discards (mirrors index.html
// `_extractPromptPreview` lines that remove <image>…</image> and hyphenated system-tag pairs),
// then cap. We deliberately do NOT apply the client's first-line/skip-pattern filters here —
// the client still runs those on what we send, so its rendered preview is unchanged; we only
// remove the bulk it would throw away anyway. Keep this in sync with `_extractPromptPreview`.
function _promptPreviewText(text) {
  let s = String(text || '');
  if (!s) return '';
  s = s
    .replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, '')
    .replace(/<\/?image\b[^>]*>/gi, '')
    .replace(/^\s*\[Image #\d+\]\s*$/gmi, '')
    .replace(/<([a-z][a-z0-9]*(?:-[a-z0-9]+)+)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?[a-z][a-z0-9]*(?:-[a-z0-9]+)+[^>]*>/gi, '')
    .trim();
  return s.length > PROMPT_PREVIEW_MAX_CHARS ? s.slice(0, PROMPT_PREVIEW_MAX_CHARS) : s;
}

// Mirrors server.js _applySessionMessageExclusions, but takes already-loaded exclusion rows
// and the codex-synthetic decision as inputs (no DB / owner resolution needed here).
function applyExclusions(messages, { exclusionRows = [], filterCodexSynthetic = false } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return messages || [];
  const visible = messages.filter((msg) => {
    const role = String(msg && msg.role || '').trim();
    if (role !== 'user') return true;
    const text = _msgText(msg);
    if (_notHuman(msg, text)) return false;
    if (filterCodexSynthetic && _codexSynthetic(text)) return false;
    return true;
  });
  if (!Array.isArray(exclusionRows) || exclusionRows.length === 0) return visible;
  const exact = new Set();
  const textOnly = new Set();
  for (const row of exclusionRows) {
    const role = String(row && row.role || '').trim();
    const hash = String(row && row.text_hash || '').trim();
    const ts = String(row && row.timestamp || '').trim();
    if (!hash) continue;
    if (ts) exact.add(`${role}\0${ts}\0${hash}`);
    else textOnly.add(`${role}\0${hash}`);
  }
  if (exact.size === 0 && textOnly.size === 0) return visible;
  return visible.filter((msg) => {
    const role = String(msg && msg.role || '').trim();
    const ts = String(_msgTs(msg)).trim();
    const hash = _sessionMessageTextHash(_msgText(msg));
    return !exact.has(`${role}\0${ts}\0${hash}`) && !textOnly.has(`${role}\0${hash}`);
  });
}

// Mirrors server.js _promptSummaryFromMessages.
function summarize(messages, sourceIds = []) {
  const prompts = (Array.isArray(messages) ? messages : [])
    .map((message, index) => ({
      text: _normalizePromptVersionText(_msgText(message)),
      timestamp: String(_msgTs(message) || ''),
      index,
    }))
    .filter((p) => p.text);
  const last = prompts.length ? prompts[prompts.length - 1] : null;
  const promptFingerprint = prompts.length > 0
    ? _promptVersionHash(prompts.map((p) => [p.index, _promptVersionHash(p.text), p.timestamp].join(':')).join('|'))
    : '';
  return {
    sourceIds,
    cacheAvailable: prompts.length > 0,
    userPromptCount: prompts.length,
    lastPromptPreview: last ? last.text.slice(0, 240) : '',
    lastPromptTimestamp: last ? last.timestamp : '',
    promptFingerprint,
  };
}

// Resolve the prompt authority once per compute. Conversation Store v2 is the
// production source; session_message_rows and session_messages remain read-only compatibility fixtures.
function _promptRowsSource(d) {
  const has = (name) => {
    try {
      return !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    } catch {
      return false;
    }
  };
  if (has('conversation_text_items_v2') && has('conversation_item_placement_v2')) {
    return { kind: 'v2' };
  }
  if (has('session_message_rows')) {
    return {
      kind: 'legacy',
      table: 'session_message_rows',
      cols: 'role,text AS text,timestamp AS timestamp',
    };
  }
  return {
    kind: 'legacy',
    table: 'session_messages',
    cols: 'role,content AS text,created_at AS timestamp',
  };
}

// Dedup key: role + timestamp + text length + short prefix. A reimport/forward-copy storm can land
// the SAME prompt many times with only a small fraction of distinct texts, and CRUCIALLY each copy got
// a FRESH message_uuid, so
// message_uuid does NOT dedup them. The re-import copies DO share the original timestamp, so
// (timestamp + text) collapses the duplicates while preserving legitimately re-sent prompts — identical
// text at a DIFFERENT timestamp is a distinct send and keeps its own key. The key must be CHEAP: it
// is built for EVERY raw row (tens of thousands on a duplicated session), so no regex/hash — copies
// are byte-identical, so length + a 200-char prefix separates distinct prompts without touching the
// full body per row.
function _dedupKey(row) {
  const role = String(row && row.role || '').trim();
  const ts = String(row && row.timestamp || '').trim();
  const text = String(row && row.text || '');
  return `${role}\0${ts}\0${text.length}\0${text.slice(0, 200)}`;
}

function promptIdentityKey(message) {
  return _dedupKey(message);
}

// Absolute ceiling on raw rows scanned per source id, so a pathological store (millions of
// duplicate rows) can't make one compute iterate unbounded. Generous — normal and even heavily-
// duplicated real sessions are far under it.
const PROMPT_INDEX_SCAN_HARD_LIMIT = Math.max(PROMPT_INDEX_MAX_ROWS * 20, Number(process.env.CTM_PROMPT_INDEX_SCAN_LIMIT) || 200000);

// Load the raw user-prompt rows for the given source ids, deduped. We STREAM newest→oldest and
// dedup by message_uuid as we go, so memory is bounded to the DISTINCT set (not the raw row count)
// — deduping over ALL rows, never a pre-dedup SQL LIMIT that could hide distinct prompts living
// only in older duplicate rows. The output cap (maxRows) is applied by the caller AFTER exclusions
// so it counts REAL prompts, not the provider/synthetic noise rows that dominate some sessions.
// Returns oldest→newest (timeline sort) to match the previous contract. scanCapped => the raw scan
// hit its hard ceiling (surfaced so the caller can log; never a silent drop).
function loadUserPromptRows(d, sourceIds = []) {
  const src = _promptRowsSource(d);
  const stmt = src.kind === 'v2'
    ? d.prepare(`
      SELECT 'user' AS role,i.text AS text,i.created_at_ms AS createdAtMs
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE i.session_id=? AND i.kind='user_prompt' AND i.provenance IN ('human','') AND p.visible=1
       ORDER BY p.position_key DESC,p.stable_key DESC
    `)
    : d.prepare(
      `SELECT ${src.cols}
         FROM ${src.table}
        WHERE ctm_session_id = ? AND role = 'user'
        ORDER BY message_index DESC`,
    );
  const prompts = [];
  const seen = new Set();
  let scanCapped = false;
  for (const id of (Array.isArray(sourceIds) ? sourceIds : [])) {
    let scanned = 0;
    for (const row of stmt.iterate(String(id))) {
      if (++scanned > PROMPT_INDEX_SCAN_HARD_LIMIT) { scanCapped = true; break; }
      // `provenance='human'` is not enough — legacy rows carry `human` on a
      // typed-in CTM delivery, so the anchored-header rule decides. Bounded by the same hard
      // scan limit above, so the extra regex test per row cannot make this loop unbounded.
      if (src.kind === 'v2' && !isOwnerPrompt({ role: 'user', text: row.text })) continue;
      const normalized = src.kind === 'v2'
        ? {
            role: 'user',
            text: row.text || '',
            timestamp: new Date(Math.max(0, Number(row.createdAtMs || 0))).toISOString(),
          }
        : { role: row.role, text: row.text || '', timestamp: row.timestamp || '' };
      const key = _dedupKey(normalized);
      if (seen.has(key)) continue;
      seen.add(key);
      prompts.push(normalized);
    }
  }
  sortTimelineMessagesInPlace(prompts);
  return { prompts, scanCapped };
}

// The whole index-source compute: load rows → exclusions → summary → preview-truncate. Returns the
// filtered user-prompt messages (text reduced to the client-visible preview) + the summary. Runs on
// the read-pool worker (off main) or on main. Order matters: summarize() runs on the FULL text so
// the fingerprint/last-prompt preview keep full fidelity; only the RETAINED/SHIPPED messages array
// (cached in two caches + JSON-serialized to the client) is truncated — that array was the heap hog.
function computeUserPromptIndex(d, { sourceIds = [], exclusionRows = [], filterCodexSynthetic = false, maxRows = PROMPT_INDEX_MAX_ROWS } = {}) {
  const { prompts: raw, scanCapped } = loadUserPromptRows(d, sourceIds);
  let messages = applyExclusions(raw, { exclusionRows, filterCodexSynthetic });
  // Cap AFTER exclusions so it counts real prompts, keeping the most-recent maxRows (messages are
  // oldest→newest, so slice the tail). Fires only for a genuinely enormous session, not for the
  // provider/synthetic noise that exclusions already remove.
  const outputCapped = messages.length > maxRows;
  if (outputCapped) messages = messages.slice(messages.length - maxRows);
  const userPromptTailIdentityKeys = messages
    .slice(-USER_PROMPT_TAIL_IDENTITY_MAX)
    .map(promptIdentityKey);
  const summary = summarize(messages, sourceIds);
  const preview = [];
  const responsePrompts = [];
  for (const message of messages) {
    const text = _promptPreviewText(_msgText(message));
    const timestamp = _msgTs(message);
    preview.push({ role: message.role, text, timestamp });
    if (text) responsePrompts.push({ text, timestamp });
  }
  return {
    messages: preview,
    responsePrompts,
    summary,
    userPromptTailIdentityKeys,
    rowCount: messages.length,
    capped: outputCapped || scanCapped,
  };
}

module.exports = {
  computeUserPromptIndex,
  loadUserPromptRows,
  applyExclusions,
  summarize,
  promptIdentityKey,
  _promptPreviewText,
  PROMPT_PREVIEW_MAX_CHARS,
  PROMPT_INDEX_MAX_ROWS,
};
