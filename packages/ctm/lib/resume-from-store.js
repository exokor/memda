'use strict';

// Resume context builder (session-transcript-storage design
// sections 6.2, 6.3, 6.4). Pure: it reads a read-only handle to the base database and returns
// the message list a vendor transcript writer serializes plus an honest coverage record. It
// runs in the read-pool worker; nothing here touches the filesystem, the environment or timers.
//
// messages[0] carries the preface (renderPreface) as a user message, merged with the first user
// message. The summary lives only inside the preface.

const { Buffer } = require('node:buffer');
const TurnIndex = require('./conversation-turn-index');
const { TURN_ROWS_SQL, LEGACY_SUMMARY_CAP, TRUNCATION_MARKER, indexMissing } = require('./conversation-page-v4');

const DEFAULT_BUDGET_TOKENS = 120000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * (1 << 20);
const TURN_PAGE = 24;
const JOIN_BYTES = 2; // "\n\n" between merged same-role messages
const MAX_TITLE_CHARS = 200;
const _COMPACT_MARKER_CHARS = 32; // slack for the elision marker of an over-long single prompt

const _bytes = (text) => Buffer.byteLength(text, 'utf8');
const _iso = (ms) => new Date(Number(ms)).toISOString();

const _STORE_COMPLETE_SENTENCE = {
  yes: 'The stored copy is complete.',
  no: 'The stored copy is known to be incomplete.',
  unknown: 'Whether the stored copy is complete is unknown.',
};

// Exact section 6.4 text.
function renderPreface({ title, coverage, summaryText, actionDigestBlock = '' }) {
  const c = coverage || {};
  const sentence = _STORE_COMPLETE_SENTENCE[c.storeComplete] || _STORE_COMPLETE_SENTENCE.unknown;
  const summaryBlock = summaryText ? `\n\nSummary of earlier work:\n${summaryText}` : '';
  return `[CTM] This session continues "${title}" from history stored by CTM. The original transcript
is not available, so this is a reconstruction.

Included below: ${c.turnsIncluded} of ${c.turnsTotal} turns, verbatim, from ${c.firstIncludedAt} to ${c.lastIncludedAt}.
Not included: tool outputs, images, and reasoning. ${sentence}

Before editing anything: re-read the files you intend to change and check \`git status\` and
\`git log -5\`. Treat statements below about file contents or test results as unverified.${summaryBlock}${actionDigestBlock}`;
}

// ---- Action digest ---------------------------------------------------------------
// One compact line per included turn, from session_action_digest rows the archiver's whole-file pass wrote.
// The block is read here and nowhere else; it counts against the budget like any other preface text.
const DIGEST_HEADER = '\n\nActions recorded in the included turns:\n';
const DIGEST_LINE_CAP = 240; // characters per line
const DIGEST_LABEL_CHARS = 40;
const DIGEST_CMD_CHARS = 50;
const DIGEST_MIN_NEWEST_ROOM = 512; // below this much room the newest turn is written without its digest line

const _clip = (text, max) => (text.length > max ? `${text.slice(0, Math.max(0, max - 1))}\u2026` : text);
const _clipLeft = (text, max) => (text.length > max ? `\u2026${text.slice(text.length - Math.max(0, max - 1))}` : text);

// `- <prompt start>: N calls (shell=2, edit=1), E errors; edited a/b.js (+3/\u22121), ...; failed: cmd (exit 1); last test: cmd ok`
function _digestLine(label, row) {
  let digest;
  try {
    digest = JSON.parse(row.digest_json);
  } catch (err) {
    if (err instanceof SyntaxError) return ''; // expected: an unreadable row is no digest for that turn
    throw err;
  }
  const total = Number(row.calls_total) || 0;
  if (total <= 0 || !digest || typeof digest !== 'object') return '';
  const kinds = Object.entries(digest.calls || {}).filter(([, n]) => Number(n) > 0).map(([k, n]) => `${k}=${n}`).join(', ');
  const head = `- ${_clip(label.replace(/\s+/g, ' ').trim(), DIGEST_LABEL_CHARS)}: ${total} calls${kinds ? ` (${kinds})` : ''}, ${Number(row.errors_total) || 0} errors`;
  const failed = Array.isArray(digest.failed) ? digest.failed.slice(0, 1) : [];
  let tail = failed.map((f) => `; failed: ${_clip(String(f.cmd), DIGEST_CMD_CHARS)}${f.exit == null ? '' : ` (exit ${f.exit})`}`).join('');
  if (digest.lastTest && digest.lastTest.cmd) tail += `; last test: ${_clip(String(digest.lastTest.cmd), DIGEST_CMD_CHARS)} ${digest.lastTest.status || ''}`.trimEnd();
  let edited = '';
  let room = DIGEST_LINE_CAP - head.length - tail.length - '; edited '.length;
  for (const e of Array.isArray(digest.edited) ? digest.edited : []) {
    const stat = ` (+${Number(e.add) || 0}/\u2212${Number(e.rem) || 0})`;
    const sep = edited ? ', ' : '';
    const pathRoom = room - sep.length - stat.length;
    if (pathRoom < 12) break;
    edited += sep + _clipLeft(String(e.path), pathRoom) + stat;
    room -= sep.length + Math.min(String(e.path).length, pathRoom) + stat.length;
  }
  return `${head}${edited ? `; edited ${edited}` : ''}${tail}`.slice(0, DIGEST_LINE_CAP);
}

// turn_id -> row for the turns of one page; empty when the handle has no digest table.
function _digestRowsFor(digestDb, sessionId, turns) {
  if (!digestDb || !turns.length || !_tableExists(digestDb, 'session_action_digest')) return new Map();
  const marks = turns.map(() => '?').join(',');
  const rows = digestDb.prepare(`SELECT turn_id, calls_total, errors_total, digest_json FROM session_action_digest
    WHERE session_id = ? AND turn_id IN (${marks})`).all(sessionId, ...turns.map((t) => t.turnId));
  return new Map(rows.map((r) => [r.turn_id, r]));
}

function _tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// The store is keyed by the CTM (owner) id. An agent id maps through agent_sessions.ctm_session_id
// when the caller hands a handle that owns that table (`coreDb`); otherwise the id is the owner.
function _resolveOwner(coreDb, id) {
  if (!coreDb) return { sessionId: id, resolvedFrom: 'ctm' };
  const mapped = coreDb.prepare(`
    SELECT ctm_session_id FROM agent_sessions
     WHERE agent_session_id = ? AND ctm_session_id IS NOT NULL AND ctm_session_id != '' LIMIT 1
  `).get(id);
  if (mapped && mapped.ctm_session_id && mapped.ctm_session_id !== id) {
    return { sessionId: String(mapped.ctm_session_id), resolvedFrom: 'agent' };
  }
  return { sessionId: id, resolvedFrom: 'ctm' };
}

function _title(coreDb, sessionId, pinText) {
  let title = '';
  if (coreDb) {
    try {
      const row = coreDb.prepare('SELECT title FROM ctm_sessions WHERE id = ? LIMIT 1').get(sessionId);
      title = row && row.title ? String(row.title).trim() : '';
    } catch (err) {
      if (!/no such (table|column)/i.test(String(err && err.message))) throw err;
      /* expected: a handle without ctm_sessions.title falls back to the first prompt */
    }
  }
  if (!title) title = String(pinText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return title.slice(0, MAX_TITLE_CHARS);
}

function _humanTurnCount(db, sessionId) {
  return Number(db.prepare(
    "SELECT count(*) AS n FROM conversation_turn_index_v2 WHERE session_id = ? AND kind = 'human'",
  ).get(sessionId).n);
}

function _storeComplete(db, sessionId) {
  if (!_tableExists(db, 'conversation_sources') || !_tableExists(db, 'conversation_ingest_cursor_v2')) return 'unknown';
  const rows = db.prepare(`
    SELECT s.source_id AS source_id, c.byte_offset AS byte_offset, c.source_size AS source_size
      FROM conversation_sources s
      LEFT JOIN conversation_ingest_cursor_v2 c ON c.source_id = s.source_id
     WHERE s.canonical_session_id = ? AND s.state = 'active'
  `).all(sessionId);
  if (!rows.length) return 'unknown';
  if (rows.some((r) => r.byte_offset != null && Number(r.byte_offset) < Number(r.source_size))) return 'no';
  if (rows.every((r) => r.byte_offset != null)) return 'yes';
  return 'unknown';
}

const _VISIBLE_ONE_SQL = (where, order) => `
  SELECT i.stable_key AS stable_key, i.turn_id AS turn_id, i.kind AS kind, i.provenance AS provenance,
         i.text AS text, i.created_at_ms AS created_at_ms
    FROM conversation_text_items_v2 i
    JOIN conversation_item_placement_v2 p ON p.session_id = i.session_id AND p.stable_key = i.stable_key
   WHERE i.session_id = ? AND p.visible = 1 AND ${where}
   ORDER BY p.position_key ${order}, i.stable_key ${order} LIMIT 1`;

function _newestSummary(db, sessionId) {
  return db.prepare(_VISIBLE_ONE_SQL("i.kind = 'assistant_context_summary'", 'DESC')).get(sessionId)
    || db.prepare(_VISIBLE_ONE_SQL("i.kind = 'context_note' AND i.provenance = 'compaction'", 'DESC')).get(sessionId)
    || null;
}

function _firstHumanPrompt(db, sessionId) {
  return db.prepare(_VISIBLE_ONE_SQL("i.kind = 'user_prompt' AND i.provenance = 'human'", 'ASC')).get(sessionId) || null;
}

// Cut `text` to at most `maxBytes` UTF-8 bytes on a character boundary, marking the cut.
function _fitText(text, maxBytes) {
  if (_bytes(text) <= maxBytes) return text;
  const keep = Math.max(0, maxBytes - _bytes(TRUNCATION_MARKER));
  let cut = Math.min(text.length, keep);
  while (cut > 0 && _bytes(text.slice(0, cut)) > keep) cut = Math.floor(cut * 0.9);
  return `${text.slice(0, cut)}${TRUNCATION_MARKER}`;
}

// One turn's written rows, chronological: user_prompt+human -> user; assistant_final -> assistant;
// assistant_progress -> assistant only when the turn has no assistant_final. Everything else is dropped.
function _turnMessages(db, sessionId, turn) {
  const rows = db.prepare(TURN_ROWS_SQL).all(sessionId, turn.turnId, turn.firstPositionKey, turn.lastPositionKey);
  const hasFinal = rows.some((r) => r.kind === 'assistant_final');
  const out = [];
  for (const r of rows) {
    let role = null;
    if (r.kind === 'user_prompt' && (r.provenance || '') === 'human') role = 'user';
    else if (r.kind === 'assistant_final') role = 'assistant';
    else if (r.kind === 'assistant_progress' && !hasFinal) role = 'assistant';
    if (!role || !r.text) continue;
    out.push({ role, text: r.text, createdAtMs: Number(r.created_at_ms), isPrompt: role === 'user' });
  }
  return out;
}

const _cost = (msgs) => msgs.reduce((sum, m) => sum + _bytes(m.text) + JOIN_BYTES, 0);

// Newest turn alone exceeds the budget: keep its prompt and its last rows, whole rows, trimming the middle.
function _trimNewest(msgs, avail) {
  const head = msgs.length && msgs[0].isPrompt ? [msgs[0]] : [];
  let room = avail;
  const kept = [];
  if (head.length) {
    const fitted = { ...head[0], text: _fitText(head[0].text, Math.max(64, Math.min(avail >> 2, _bytes(head[0].text)) - JOIN_BYTES)) };
    kept.push(fitted);
    room -= _bytes(fitted.text) + JOIN_BYTES;
  }
  const tail = [];
  for (let i = msgs.length - 1; i >= head.length; i -= 1) {
    const c = _bytes(msgs[i].text) + JOIN_BYTES;
    if (c > room) break;
    tail.unshift(msgs[i]);
    room -= c;
  }
  if (!tail.length && msgs.length > head.length) {
    const last = msgs[msgs.length - 1];
    tail.push({ ...last, text: _fitText(last.text, Math.max(64, room - JOIN_BYTES)) });
  }
  return [...kept, ...tail];
}

function _merge(messages) {
  const out = [];
  for (const m of messages) {
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) prev.text = `${prev.text}\n\n${m.text}`;
    else out.push({ role: m.role, text: m.text, timestamp: _iso(m.createdAtMs) });
  }
  return out;
}

function _emptyCoverage(turnsTotal, storeComplete) {
  return {
    turnsTotal, turnsIncluded: 0, firstIncludedAt: '', lastIncludedAt: '',
    summary: 'absent', storeComplete, actionDigest: 'absent', estimatedTokens: 0,
  };
}

function buildResumeContext(db, {
  ctmSessionId, budgetTokens = DEFAULT_BUDGET_TOKENS, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  coreDb = null, digestDb = db,
} = {}) {
  if (!db) throw new TypeError('db is required');
  const requested = String(ctmSessionId || '').trim();
  if (!requested) throw new TypeError('ctmSessionId is required');
  const owner = _resolveOwner(coreDb, requested);
  const sessionId = owner.sessionId;
  const budget = Math.max(0, Math.min(Math.floor(Number(budgetTokens) || 0) * 4, Math.floor(Number(maxOutputBytes) || 0)));

  if (!_tableExists(db, 'conversation_text_items_v2')) {
    return { messages: [], owner, coverage: _emptyCoverage(0, 'unknown') };
  }
  if (db.readonly === true && indexMissing(db, sessionId)) {
    throw Object.assign(new Error('turn index missing for a session with visible rows'), { code: 'turn_index_missing' });
  }
  if (db.readonly !== true) TurnIndex.ensureTurnIndex(db, sessionId);
  const turnsTotal = _humanTurnCount(db, sessionId);
  const storeComplete = _storeComplete(db, sessionId);
  const pin = _firstHumanPrompt(db, sessionId);
  if (!pin) return { messages: [], owner, coverage: _emptyCoverage(turnsTotal, storeComplete) };

  const title = _title(coreDb, sessionId, pin.text);
  // Worst-case preface: every count at its ceiling, so the real one (rendered afterwards) never exceeds it.
  const summaryRow = _newestSummary(db, sessionId);
  const summaryFull = summaryRow ? String(summaryRow.text) : '';
  const worst = { turnsIncluded: turnsTotal, turnsTotal, firstIncludedAt: _iso(0), lastIncludedAt: _iso(0), storeComplete: 'no' };
  const prefaceCeiling = _bytes(renderPreface({ title, coverage: worst, summaryText: '' })) + JOIN_BYTES + _COMPACT_MARKER_CHARS;
  let remaining = budget - prefaceCeiling;

  let summaryText = '';
  if (summaryFull) {
    const cost = _bytes(summaryFull) + _bytes('\n\nSummary of earlier work:\n');
    if (cost <= remaining) { summaryText = summaryFull; remaining -= cost; }
  }

  // The first human prompt, capped at a quarter of the budget; refunded if its own turn is included.
  const pinText = _fitText(String(pin.text), Math.max(64, budget >> 2));
  const pinCost = _bytes(pinText) + JOIN_BYTES;
  remaining -= pinCost;
  let pinUsed = true;

  const included = []; // newest first: { turn, msgs }
  let edge = null;
  let stop = false; // the budget is spent: the next-older turn does not fit
  let digestLines = 0; // lines reserved so far; the header is paid with the first
  const digestCost = (line) => (line ? (digestLines ? 1 : _bytes(DIGEST_HEADER)) + _bytes(line) : 0);
  while (!stop) {
    const page = TurnIndex.selectTurnsBefore(db, sessionId, edge, TURN_PAGE); // oldest first
    if (!page.length) break;
    edge = { positionKey: page[0].firstPositionKey, turnId: page[0].turnId };
    const digestRows = _digestRowsFor(digestDb, sessionId, page);
    for (let i = page.length - 1; i >= 0 && !stop; i -= 1) {
      const turn = page[i];
      if (turn.kind !== 'human') continue; // setup/compaction turns never produce a written message
      const msgs = _turnMessages(db, sessionId, turn);
      if (!msgs.length) continue;
      const isPinTurn = pinUsed && turn.turnId === pin.turn_id;
      const avail = remaining + (isPinTurn ? pinCost : 0);
      const drow = digestRows.get(turn.turnId);
      let line = drow ? _digestLine(String((msgs.find((m) => m.isPrompt) || msgs[0]).text), drow) : '';
      let extra = digestCost(line);
      let taken = null;
      if (_cost(msgs) + extra <= avail) taken = msgs;
      else if (!included.length) {
        if (avail - extra < DIGEST_MIN_NEWEST_ROOM) { line = ''; extra = 0; }
        taken = _trimNewest(msgs, avail - extra);
      }
      if (!taken) { stop = true; break; }
      included.push({ turn, msgs: taken, line });
      if (line) digestLines += 1;
      remaining = avail - _cost(taken) - extra;
      if (isPinTurn) pinUsed = false;
      if (taken !== msgs) stop = true;
    }
    if (page.length < TURN_PAGE) break;
  }
  included.reverse();

  const flat = [];
  if (pinUsed) flat.push({ role: 'user', text: pinText, createdAtMs: Number(pin.created_at_ms), isPrompt: true });
  for (const t of included) flat.push(...t.msgs);

  let summary = 'absent';
  if (summaryText) {
    summary = summaryText.length === LEGACY_SUMMARY_CAP || summaryText.endsWith(TRUNCATION_MARKER) ? 'truncated' : 'present';
  }
  const coverage = {
    turnsTotal,
    turnsIncluded: included.length,
    firstIncludedAt: included.length ? _iso(included[0].turn.startedAtMs) : '',
    lastIncludedAt: included.length ? _iso(included[included.length - 1].turn.endedAtMs) : '',
    summary, storeComplete, actionDigest: digestLines ? 'present' : 'absent', estimatedTokens: 0,
  };
  const digestLinesText = included.map((t) => t.line).filter(Boolean);
  const actionDigestBlock = digestLinesText.length ? `${DIGEST_HEADER}${digestLinesText.join('\n')}` : '';
  const prefaceText = renderPreface({ title, coverage, summaryText, actionDigestBlock });
  const messages = _merge([{ role: 'user', text: prefaceText, createdAtMs: flat[0].createdAtMs }, ...flat]);
  coverage.estimatedTokens = Math.ceil(messages.reduce((sum, m) => sum + _bytes(m.text), 0) / 4);
  return { messages, owner, coverage };
}


// ---- Resume ladder (section 6.2) --------------------------------------------
// One decision for both providers: where does a resume come from? Pure over injected probes; the
// read-pool op builds the probes from its read-only handles and the filesystem.
const TWO_GIB = 2 * 1024 * 1024 * 1024;
const _RESTORE_STATES = new Set(['archived', 'original_trashed', 'cold']);

// probes: statPlain(path) -> { exists, size, hasTurn }; manifestState(path) -> state|null;
// trashEntry(fileName) -> { trashPath, originalPath }|null;
// storeHasHuman(ctmSessionId) -> boolean; isLegacyCodexRollout(path) -> boolean;
// coverage(ctmSessionId) -> Coverage|null (optional; called only for a rung that can seed a resume).
function resolveResumeRung(input = {}, probes = {}) {
  const { ctmSessionId, provider, jsonlPath } = input;
  const plainPath = String(jsonlPath || '');
  const plain = plainPath ? probes.statPlain(plainPath) : { exists: false, size: 0, hasTurn: false };
  const detail = { plainExists: !!plain.exists, plainSize: Number(plain.size) || 0 };
  const done = (rung, extra = {}) => {
    const seeds = rung !== 'fresh' && (rung !== 'native' || extra.offerStoreFirst === true);
    return {
      rung,
      offerStoreFirst: extra.offerStoreFirst === true,
      coverage: seeds && typeof probes.coverage === 'function' ? (probes.coverage(ctmSessionId) || null) : null,
      detail: { ...detail, ...(extra.detail || {}) },
    };
  };

  if (plain.exists && plain.hasTurn) {
    const offerStoreFirst = String(provider) === 'codex' && Number(plain.size) >= TWO_GIB
      && probes.isLegacyCodexRollout(plainPath) === true;
    return done('native', { offerStoreFirst });
  }
  const state = plainPath ? probes.manifestState(plainPath) : null;
  if (state) detail.manifestState = state;
  if (_RESTORE_STATES.has(state)) return done('restore');
  const fileName = plainPath ? plainPath.split(/[\\/]/).pop() : '';
  const trashed = fileName ? probes.trashEntry(fileName) : null;
  // The trash rung rides the SAME two recorded facts as the preflight path, so the
  // card's "why" sentence is identical whichever route found the copy.
  if (trashed) {
    return done('trash', {
      detail: {
        trashPath: trashed.trashPath,
        originalPath: trashed.originalPath,
        trashReason: trashed.reason || '',
        trashedAt: trashed.trashedAt || '',
      },
    });
  }
  if (probes.storeHasHuman(ctmSessionId)) return done('store');
  return done('fresh');
}

module.exports = { buildResumeContext, resolveResumeRung, renderPreface, DEFAULT_BUDGET_TOKENS, DEFAULT_MAX_OUTPUT_BYTES };
