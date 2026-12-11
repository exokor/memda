'use strict';

// KEYED claim supersession ACROSS notes.
//
// WHY. A native memory note is written by the coding agent, not by Memda, and a changed fact is
// often appended as a new line in WHATEVER note was open (a changed size sat on line 11 of a
// multi-topic note while an unrelated, older note still showed the previous value). Nothing compares
// claims across notes, so the stale number stays the only number any channel shows. This module is the
// ONE pure, deterministic keyed comparison that lets an older note's render carry a `newer:` line.
//
// THE RULE, generic — no name, no unit and no file is special-cased:
//   * a claim KEY is `(entity, dimension)`;
//   * an ENTITY is a file-like token (`/\b[\w.-]+\.(db|sqlite|json|jsonl|log)\b/`) or a back-ticked
//     identifier;
//   * a DIMENSION is the unit's class — bytes {KB,MB,GB,TB}, duration {ms,s,min,h}, count {rows,files}
//     — and a value normalises to the class BASE unit so 2 GB and 2048 MB compare equal;
//   * a claim's as_of is the date on its own line if it has one, else the note's as_of;
//   * when note A states key K and another note B states K with a LATER as_of and a value differing by
//     more than RELATIVE_DIFF (10%, relative), A's render gains one
//     `newer: <entity> <value><unit> as of <date> (<B's stem>)` line (at most MAX_NEWER_LINES, newest
//     first). A is NEVER dropped or reordered (annotate, never hide).
//
// The module is PURE over its arguments (no clock, no I/O, no require of the brain singleton), so it
// is unit-testable and safe to call from the read path. `claimIndexFor(db, {now})` is the ONE thin cache
// over its pure builder: the index is rebuilt only when `max(valid_from)` of active memory-file
// rows changes (re-checked at most once per CLAIM_INDEX_RECHECK_MS, so one recall pass costs one probe),
// and it is READ-ONLY against the brain — no schema change, no migration. `noteClaimSupersede()` is the
// feature's ONE kill switch, read by BOTH the read path and the renderer.

const RELATIVE_DIFF = 0.10;
const MAX_NEWER_LINES = 2;

// The feature's ONE kill switch (default ON, `!== '0'`). It is read HERE — beside the feature it
// switches — and both sides of the feature call it: `derivedNoteFromRow` (does the read build/attach a
// claim index at all?) and the renderer's `_block` (does it render the `newer:` lines?). One reader
// means the two sides can never disagree about whether the feature is on, and `=0` restores today's
// bytes AND today's read cost (the baseline). The env-flags seam is required LAZILY so this module
// stays loadable with no env plumbing, exactly like the sibling flag.
let _claimFlags = null;
function noteClaimSupersede() {
  if (_claimFlags === null) {
    _claimFlags = require('../lib/env-flags');
    _claimFlags.registerFlag('MEMDA_NOTE_CLAIM_SUPERSEDE', {
      kind: 'bool',
      default: true,
      desc: 'For a native derived-document note, render the '
        + '`newer:` line(s) naming a later note that states a different value for the same (entity, '
        + 'dimension) claim. Default ON; 0 restores today\'s bytes.',
    });
  }
  return _claimFlags.boolFlag('MEMDA_NOTE_CLAIM_SUPERSEDE', true);
}

// URL stripping (the rule, duplicated locally since this module owns no adapter): a value or entity
// token that only appears inside a link is never a claim.
const URL_RE = /https?:\/\/\S+/g;
// The date tokens of `adapters/memory-file-updates.js` (this module does not own that file, so the
// tiny regex is duplicated here rather than exported from it): `YYYY-MM-DD` or `MM-DD`, bounded so a
// `87-6`/`2026-13-40` fragment is not a date.
const DATE_RE = /(?<![\d-])(\d{4}-\d{2}-\d{2}|\d{1,2}-\d{1,2})(?![\d-])/;
// The file-like entity token, and the back-ticked identifier entity.
const ENTITY_FILE_RE = /\b[\w.-]+\.(db|sqlite|json|jsonl|log)\b/gi;
const ENTITY_TICK_RE = /`([^`\n]+)`/g;
// `<number><unit>` with a word boundary on both sides. The alternation is ordered so `ms`/`min` are
// tried before the bare `s`, and the unit is matched case-insensitively.
const VALUE_RE = /\b(\d+(?:\.\d+)?)\s*(ms|min|s|h|kb|mb|gb|tb|rows|files)\b/gi;

// unit -> { dimension, multiplier to the class BASE unit }. Base units: bytes -> byte, duration -> ms,
// count -> count. Display keeps the token as written (the caller renders `<number><unit>`).
const UNITS = Object.freeze({
  kb: { dimension: 'bytes', factor: 1024 },
  mb: { dimension: 'bytes', factor: 1024 ** 2 },
  gb: { dimension: 'bytes', factor: 1024 ** 3 },
  tb: { dimension: 'bytes', factor: 1024 ** 4 },
  ms: { dimension: 'duration', factor: 1 },
  s: { dimension: 'duration', factor: 1000 },
  min: { dimension: 'duration', factor: 60000 },
  h: { dimension: 'duration', factor: 3600000 },
  rows: { dimension: 'count', factor: 1 },
  files: { dimension: 'count', factor: 1 },
});

function _text(value) {
  if (value === null || value === undefined) return '';
  return String(value);
}

function _known(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return s === '' ? null : s;
}

function _metadata(raw) {
  if (raw && typeof raw === 'object') return Array.isArray(raw) ? null : raw;
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // expected: malformed legacy metadata is simply not a claim source
  }
}

// The `YYYY-MM-DD` prefix of a stored timestamp, or null when there is none.
function _isoDate(value) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value || '');
  return m ? m[1] : null;
}

// A matched date token as a normalised `YYYY-MM-DD`, or null when it is not a real calendar month/day.
// A token with no explicit year borrows the note's as_of year; with none available the date is unknown
// (the "no as_of and no line date" note is then never a source or a target).
function _lineDate(token, fallbackYear) {
  const m = /^(?:(\d{4})-)?(\d{1,2})-(\d{1,2})$/.exec(token || '');
  if (!m) return null;
  const year = m[1] || fallbackYear;
  if (!year) return null;
  const mm = Number(m[2]);
  const dd = Number(m[3]);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  return `${year}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

function _yearOf(isoDate) {
  const m = /^(\d{4})/.exec(isoDate || '');
  return m ? m[1] : null;
}

// Every entity token on one (URL-stripped) line, de-duplicated in appearance order.
function _entities(line) {
  const out = [];
  const seen = new Set();
  const push = (value) => {
    const entity = _known(value);
    if (!entity) return;
    const key = entity.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(entity);
  };
  for (const m of line.matchAll(ENTITY_FILE_RE)) push(m[0]);
  for (const m of line.matchAll(ENTITY_TICK_RE)) push(m[1]);
  return out;
}

// Every `<number><unit>` value on one (URL-stripped) line, normalised to the class base unit.
function _values(line) {
  const out = [];
  const re = new RegExp(VALUE_RE.source, VALUE_RE.flags);
  let m;
  while ((m = re.exec(line)) !== null) {
    const unit = m[2];
    const spec = UNITS[unit.toLowerCase()];
    if (!spec) continue;
    const number = Number(m[1]);
    if (!Number.isFinite(number)) continue;
    out.push({ dimension: spec.dimension, base: number * spec.factor, unit, display: `${m[1]}${m[2]}` });
  }
  return out;
}

// Pair the entities of one line with its values: index-wise when the counts agree, and a lone entity
// (or lone value) with the other side. A line with neither, or only one side, yields no claim.
function _pairs(entities, values) {
  const pairs = [];
  if (!entities.length || !values.length) return pairs;
  if (entities.length === 1) {
    for (const value of values) pairs.push([entities[0], value]);
  } else if (values.length === 1) {
    for (const entity of entities) pairs.push([entity, values[0]]);
  } else {
    const n = Math.min(entities.length, values.length);
    for (let i = 0; i < n; i += 1) pairs.push([entities[i], values[i]]);
  }
  return pairs;
}

/**
 * Extract the `(entity, dimension)` claims a note text states. `text` is the note's description
 * + body; `asOf` is the note's own as_of date (`YYYY-MM-DD` or null), used for a line that carries no
 * date of its own.
 *
 * @param {string} text
 * @param {{asOf?: string|null}} [opts]
 * @returns {Array<{entity:string, dimension:'bytes'|'duration'|'count', value:number, unit:string,
 *   display:string, asOf:string|null}>} `value` is normalised to the dimension's base unit.
 */
function extractClaims(text, { asOf = null } = {}) {
  const noteAsOf = _isoDate(asOf) || null;
  const fallbackYear = _yearOf(noteAsOf);
  const out = [];
  for (const rawLine of _text(text).split(/\r?\n/)) {
    const line = rawLine.replace(URL_RE, ' ');
    const entities = _entities(line);
    const values = _values(line);
    if (!entities.length || !values.length) continue;
    const dateMatch = DATE_RE.exec(line);
    const lineAsOf = dateMatch ? _lineDate(dateMatch[1], fallbackYear) : null;
    const claimAsOf = lineAsOf || noteAsOf;
    for (const [entity, value] of _pairs(entities, values)) {
      out.push({
        entity,
        dimension: value.dimension,
        value: value.base,
        unit: value.unit,
        display: value.display,
        asOf: claimAsOf,
      });
    }
  }
  return out;
}

// The originating file's stem (basename without its extension), from the row's stored `file` or
// `source_id`. Never a path: only the last segment, extension stripped.
function _stem(meta) {
  const source = _known(meta.file) || _known(meta.source_id) || '';
  const base = source.split(/[\\/]/).pop() || '';
  return base.replace(/\.[^.]+$/, '') || base;
}

function _claimKey(entity, dimension) {
  return `${entity.toLowerCase()}\u0000${dimension}`;
}

/**
 * Build the in-memory claim index from active `extraction_method='memory-file'` rows. Pure over
 * the rows: each row contributes the claims of its description + body, dated by its line or its
 * as_of. A claim with NO date is neither a source nor a target for supersession and is dropped.
 *
 * @param {Array<{id:*, object?:string, valid_from?:string, metadata_json?:string|object}>} rows
 * @returns {{byKey: Map<string, Array<object>>, byNote: Map<string, Array<object>>}}
 */
function buildClaimIndex(rows) {
  const byKey = new Map();
  const byNote = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.id === undefined || row.id === null) continue;
    const noteId = String(row.id);
    const meta = _metadata(row.metadata_json) || {};
    const description = _known(meta.source_summary) || _known(row.object) || '';
    const body = _known(meta.body) || '';
    const asOf = _isoDate(_known(meta.modified)) || _isoDate(_known(row.valid_from));
    const stem = _stem(meta);
    const own = [];
    for (const claim of extractClaims(`${description}\n${body}`, { asOf })) {
      if (!claim.asOf) continue; // never a source or a target
      const entry = {
        noteId,
        stem,
        entity: claim.entity,
        dimension: claim.dimension,
        value: claim.value,
        unit: claim.unit,
        display: claim.display,
        asOf: claim.asOf,
        key: _claimKey(claim.entity, claim.dimension),
      };
      if (!byKey.has(entry.key)) byKey.set(entry.key, []);
      byKey.get(entry.key).push(entry);
      own.push(entry);
    }
    byNote.set(noteId, own);
  }
  return { byKey, byNote };
}

// Is the newer value more than `relativeDiff` away from the stated one (relative to the stated value)?
// A zero baseline has no meaningful percentage, so any different non-zero value differs.
function _differs(newer, stated, relativeDiff) {
  if (stated === 0) return newer !== 0;
  return Math.abs(newer - stated) / Math.abs(stated) > relativeDiff;
}

/**
 * The `newer:` lines for ONE note: for each of its own claims, the newest claim on the SAME key, made
 * by ANOTHER note, with a STRICTLY later as_of and a value differing by more than `relativeDiff`
 * (default 10%, relative). At most `max` (default 2) lines, newest first. Pure.
 *
 * @param {*} noteId the note's id (the `id` its claims were indexed under)
 * @param {{byKey:Map, byNote:Map}} index from `buildClaimIndex`
 * @param {{max?:number, relativeDiff?:number}} [opts]
 * @returns {Array<{entity:string, value:number, unit:string, display:string, asOf:string, stem:string}>}
 */
function newerLines(noteId, index, { max = MAX_NEWER_LINES, relativeDiff = RELATIVE_DIFF } = {}) {
  if (!index || !index.byNote || !index.byKey) return [];
  const own = index.byNote.get(String(noteId));
  if (!Array.isArray(own) || !own.length) return [];
  const cap = Number.isFinite(max) && max >= 0 ? Math.floor(max) : MAX_NEWER_LINES;
  const diff = Number.isFinite(relativeDiff) && relativeDiff >= 0 ? relativeDiff : RELATIVE_DIFF;
  // ONE line per KEY ("A's render gains one line"): a note that states a key on several lines —
  // the incident shape, where the description and the body carry the same sentence — is compared once,
  // against its NEWEST own statement of that key.
  const ownByKey = new Map();
  for (const claim of own) {
    const prev = ownByKey.get(claim.key);
    if (!prev || claim.asOf > prev.asOf) ownByKey.set(claim.key, claim);
  }
  const out = [];
  for (const claim of ownByKey.values()) {
    const others = index.byKey.get(claim.key) || [];
    let best = null;
    for (const other of others) {
      if (other.noteId === claim.noteId) continue; // never itself
      if (!(other.asOf > claim.asOf)) continue; // strictly later (ISO dates sort lexicographically)
      if (!_differs(other.value, claim.value, diff)) continue; // > relativeDiff away
      if (!best || other.asOf > best.asOf) best = other;
    }
    if (best) {
      out.push({ entity: claim.entity, value: best.value, unit: best.unit, display: best.display, asOf: best.asOf, stem: best.stem });
    }
  }
  out.sort((a, b) => (a.asOf < b.asOf ? 1 : a.asOf > b.asOf ? -1 : 0));
  return out.slice(0, cap);
}

// The cache, per database handle: `{ key, index, checkedAt }` keyed by `max(valid_from)` of active
// memory-file rows. A WeakMap keeps two stores (two tests, two brains) from ever sharing an index.
//
// The MAX check is the ONLY per-call work on the warm path, and `derivedNoteFromRow` runs once per
// recalled note — so an unthrottled check would put one O(active rows) query per note inside one
// recall. Re-checking at most once per CLAIM_INDEX_RECHECK_MS turns that into at
// most one query per recall pass, while a write still becomes visible within the window.
const _cache = new WeakMap();
const CLAIM_INDEX_RECHECK_MS = 2000;

// The default clock is MONOTONIC (a wall-clock step must never stretch or collapse the window); the
// tests inject their own `now` so no case depends on elapsed real time.
function _defaultNow() {
  return (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
}

/**
 * The cached claim index for a brain db: READ-ONLY, rebuilt only when `max(valid_from)` of the
 * active memory-file rows changes. Returns null when the store is absent or unreadable — the renderer
 * then adds no `newer:` line, exactly as before this module existed.
 *
 * The `max(valid_from)` probe is throttled to at most once per CLAIM_INDEX_RECHECK_MS per db handle:
 * inside the window the cached index is returned with NO query, and the first call after the window
 * re-checks — rebuilding only when the max actually moved. `now` is injectable so a test never waits.
 *
 * @param {*} db a better-sqlite3 handle
 * @param {{now?: () => number}} [opts]
 */
function claimIndexFor(db, { now = _defaultNow } = {}) {
  if (!db || typeof db.prepare !== 'function') return null;
  const cached = _cache.get(db);
  const t = typeof now === 'function' ? Number(now()) : NaN;
  if (cached && Number.isFinite(t) && t - cached.checkedAt < CLAIM_INDEX_RECHECK_MS) {
    return cached.index;
  }
  let key;
  let rows;
  try {
    const head = db.prepare(
      "SELECT MAX(valid_from) AS m FROM knowledge WHERE extraction_method = 'memory-file' AND status = 'active'",
    ).get();
    key = head ? String(head.m) : '';
    if (cached && cached.key === key) {
      if (Number.isFinite(t)) cached.checkedAt = t;
      return cached.index;
    }
    rows = db.prepare(
      "SELECT id, object, metadata_json, valid_from FROM knowledge WHERE extraction_method = 'memory-file' AND status = 'active'",
    ).all();
  } catch {
    // expected: no readable store here -- no claim index, so an older note renders exactly as today
    return null;
  }
  const index = buildClaimIndex(rows);
  _cache.set(db, { key, index, checkedAt: Number.isFinite(t) ? t : 0 });
  return index;
}

module.exports = {
  extractClaims,
  buildClaimIndex,
  newerLines,
  claimIndexFor,
  noteClaimSupersede,
  RELATIVE_DIFF,
  MAX_NEWER_LINES,
  CLAIM_INDEX_RECHECK_MS,
};
