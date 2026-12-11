'use strict';

// The body-current projection of a native memory note.
//
// WHY. A native memory note (a `*.md` file with front matter `description:` and a body) is written
// by the coding agent, not by Memda. The agent appends a new fact as a DATED body line while leaving
// the front-matter `description` untouched — the description still described an older plan while the
// body carried a newer dated `Update` line. Every consumer
// renders only the description, so the newest, material fact was invisible.
//
// This module is the ONE pure extractor of "the newest dated lines" and the description's own dates.
// It has no I/O, no clock, no dependency, so `brain/agent-memory-native.js` can call it at READ time on
// every row (existing rows carry no extra ingest metadata). Rendered bytes stay deterministic.
//
// A BODY DATE is `MM-DD` or `YYYY-MM-DD` that appears either
//   * as an `Update MM-DD` marker anywhere in the line (the agent's own convention), or
//   * at the START of the line, after stripping leading whitespace and any run of `>`, `#`, `-`, `*`
//     (a journal-style dated header).
// URLs are stripped before matching, so a date inside a link is never counted.
//
// A line is SELECTED when its date is later than EVERY date in the description. When the description
// carries no date at all, only a line that carries the explicit `Update MM-DD` marker is selected —
// an undated description cannot order an undated line, so only the agent's own signal counts.
//
// Dates compare as month-day (`MM-DD`) — the full `YYYY-MM-DD` key is used only when BOTH sides carry an
// explicit year. So a bare `Update 12-03` is later than a described `2026-11-29`, and a body
// `2025-01-01` is NOT later than a described `11-29`.

const DEFAULT_MAX_LINES = 3;
const DEFAULT_MAX_CHARS = 400;

const URL_RE = /https?:\/\/\S+/g;
// One date token: `YYYY-MM-DD` preferred over `MM-DD` so a year-prefixed date is never read as
// `YY-MM` of the leading digits.
const DATE_SOURCE = '(?:\\d{4}-)?\\d{1,2}-\\d{1,2}';
// The `Update <date>` marker, anywhere in the line (the agent's own convention; case-insensitive).
const UPDATE_RE = new RegExp(`\\bupdate\\s+(${DATE_SOURCE})`, 'i');
// A date at the START of the line, after stripping leading whitespace and any run of `>`, `#`, `-`, `*`.
const LEAD_RE = new RegExp(`^[\\s>#*-]*(${DATE_SOURCE})(?![\\d-])`);

function _text(value) {
  if (value === null || value === undefined) return '';
  return String(value);
}

// Parse one matched date token into a normalised, comparable key, or null when it is not a real
// calendar month/day (a bare `87-6` or `2026-99-99` is not a date).
function _parseDate(raw) {
  const m = /^(?:(\d{4})-)?(\d{1,2})-(\d{1,2})$/.exec(raw);
  if (!m) return null;
  const year = m[1] || null;
  const mm = m[2].padStart(2, '0');
  const dd = m[3].padStart(2, '0');
  const month = Number(mm);
  const day = Number(dd);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { raw, year, mm, dd, key: year ? `${year}-${mm}-${dd}` : `${mm}-${dd}` };
}

// `a` later than `b`? 1 / 0 / -1, where > 0 means `a` is later. When BOTH sides carry an explicit year
// the full `YYYY-MM-DD` keys compare; in every other pair (both bare month-days, or a mixed pair) only
// the month-day `MM-DD` is compared.
function _compare(a, b) {
  // Both carry a year: compare the full date. Otherwise the year is unknown on one side, so compare
  // month-day only — a bare `Update 12-03` is later than a described `2026-11-29`, and an old
  // `2025-01-01` body line is NOT later than a described `11-29`.
  const ka = a.year && b.year ? a.key : `${a.mm}-${a.dd}`;
  const kb = a.year && b.year ? b.key : `${b.mm}-${b.dd}`;
  if (ka < kb) return -1;
  if (ka > kb) return 1;
  return 0;
}

// Every date token in a text, URL-stripped, in appearance order and de-duplicated by normalised key.
function _datesIn(text) {
  const cleaned = _text(text).replace(URL_RE, ' ');
  const re = new RegExp(`(?<![\\d-])(${DATE_SOURCE})(?![\\d-])`, 'g');
  const out = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    const parsed = _parseDate(m[1]);
    if (!parsed || seen.has(parsed.key)) continue;
    seen.add(parsed.key);
    out.push(parsed);
  }
  return out;
}

// The date a single body line carries, with whether it came from the explicit `Update` marker.
function _lineDate(line) {
  const cleaned = _text(line).replace(URL_RE, ' ');
  const marker = UPDATE_RE.exec(cleaned);
  if (marker) {
    const parsed = _parseDate(marker[1]);
    if (parsed) return { parsed, marker: true };
  }
  const lead = LEAD_RE.exec(cleaned);
  if (lead) {
    const parsed = _parseDate(lead[1]);
    if (parsed) return { parsed, marker: false };
  }
  return null;
}

function _bound(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/**
 * The newest dated body lines of a native memory note, plus the description's own dates.
 *
 * @param {string} description the front-matter description (also the first line of a Claude body)
 * @param {string} body the note body (front matter stripped)
 * @param {{maxLines?: number, maxChars?: number}} [opts] defaults `{ maxLines: 3, maxChars: 400 }`
 * @returns {{latest: string[], newestBodyDate: string|null, descriptionDates: string[]}}
 *   `latest` — whole body lines, newest first, at most `maxLines` and joined-length ≤ `maxChars`.
 *              Lines are dropped whole (never cut mid-line) and each is trimmed.
 */
function latestUpdates(description, body, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const maxLines = _bound(options.maxLines, DEFAULT_MAX_LINES);
  const maxChars = _bound(options.maxChars, DEFAULT_MAX_CHARS);

  const descDates = _datesIn(description);
  const descriptionDates = descDates.map((d) => d.raw);

  const candidates = [];
  let newest = null;
  const lines = _text(body).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const found = _lineDate(lines[i]);
    if (!found) continue;
    if (newest === null || _compare(found.parsed, newest) > 0) newest = found.parsed;
    if (descDates.length) {
      if (!descDates.every((d) => _compare(found.parsed, d) > 0)) continue;
    } else if (!found.marker) {
      continue; // an undated description orders nothing: only the explicit marker counts
    }
    const trimmed = _text(lines[i]).trim();
    if (!trimmed) continue;
    candidates.push({ parsed: found.parsed, text: trimmed, index: i });
  }

  candidates.sort((a, b) => _compare(b.parsed, a.parsed) || a.index - b.index);

  let chosen = candidates.slice(0, maxLines);
  const joinedLength = (list) => list.map((c) => c.text).join(' | ').length;
  // Drop whole lines from the OLDEST end until the joined length fits; a single line that cannot fit is
  // dropped too (never cut).
  while (chosen.length && joinedLength(chosen) > maxChars) chosen = chosen.slice(0, -1);

  return {
    latest: chosen.map((c) => c.text),
    newestBodyDate: newest ? newest.raw : null,
    descriptionDates,
  };
}

module.exports = {
  latestUpdates,
  DEFAULT_MAX_LINES,
  DEFAULT_MAX_CHARS,
};
