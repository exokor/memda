/* public/js/model-search.js — CtmModelSearch. The ONE model/route matcher for CTM's browser
 * clients: the desktop picker (js/model-picker.js), the phone sheet (m/model-sheet.js) and every
 * surface that switches over calls this module instead of a plain lowercase substring.
 *
 * Why it exists: a plain `label.toLowerCase().includes(q)` matches nothing for real-world queries:
 * a display name spells one version
 * several ways ("DeepSeek v4.1 Flash" vs the id "deepseek-v4p1-flash") and because every word of a
 * multi-word query has to land somewhere (version folding, camel-hump initials,
 * word-prefix/infix scoring).
 *
 * Shape: a classic script — no ES modules, no bundler, no dependency. It publishes
 * `window.CtmModelSearch` in the browser and `module.exports` under Node (tests), the same UMD idiom
 * public/js/machine-pool-shared.js uses. It is pure: no DOM, no network, no clock, no storage.
 *
 * Public surface:
 *   fold(text)                          -> the folded string
 *   index(fields)                       -> a precomputed, cached index handle
 *   match(query, index)                 -> null | { score, ranges }
 *   filterGroups(groups, query, fieldsOf) -> new groups with matching rows, score-sorted
 *   SCORES, SECONDARY_WEIGHT
 *
 * fields is `[primaryDisplayName, secondaryModelId, providerOrRoute, …]`: fields[0] is the string the
 * user reads (and the one whose character offsets `ranges` reports); fields[1..] are the model id,
 * provider, route and tenant, which the user also types ("portkey flash", "anthropic").
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.CtmModelSearch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Per-token scores, best-first. A secondary field (index >= 1) is worth SECONDARY_WEIGHT of the
  // same hit in the primary field: typing half a display name should not be beaten by a provider
  // that happens to contain the same word.
  const SCORES = Object.freeze({ EXACT: 3, VERSION: 3, PREFIX: 2, INITIALS: 1.5, INFIX: 1 });
  const SECONDARY_WEIGHT = 0.6;

  function isDigit(ch) { return ch >= '0' && ch <= '9'; }
  function isLower(ch) { return ch >= 'a' && ch <= 'z'; }
  function isUpperAlpha(ch) { return ch >= 'A' && ch <= 'Z'; }
  function isAlnum(ch) {
    return isDigit(ch) || (ch >= 'a' && ch <= 'z') || isUpperAlpha(ch);
  }

  // ── fold ──────────────────────────────────────────────────────────────────────────────────────
  // Folded text is lowercase words over [a-z0-9.], joined by single spaces, with the version
  // spellings hosts disagree about collapsed to one form:
  //   Digit 'p' digit  -> digit '.' digit      ("v4p1" -> "v4.1")
  //   Digit [-_] digit -> digit '.' digit      ("4-5" -> "4.5"), EXCEPT when the second digit
  //        starts a run of 6+ digits: a date-like run stays its own token ("-20251001" kept)
  //   Every other char outside [a-z0-9.] -> one space; collapse; trim
  // foldParts keeps, per folded character, the offset it came from in the ORIGINAL string, so
  // match() can report [start, end) offsets into fields[0] for highlighting.
  function foldParts(text) {
    const src = text == null ? '' : String(text);
    // Lowercase per character, carrying the original offset. (toLowerCase can change length for a
    // few Unicode chars; each produced char keeps the offset of the char it came from.)
    const lowered = [];
    for (let i = 0; i < src.length; i++) {
      const lc = src[i].toLowerCase();
      for (let k = 0; k < lc.length; k++) lowered.push({ ch: lc[k], at: i });
    }
    // Fold step 1: a 'p' between two digits becomes a dot (1p2 -> 1.2).
    const f1 = [];
    for (let i = 0; i < lowered.length; i++) {
      const c = lowered[i];
      if (c.ch === 'p' && i > 0 && i + 1 < lowered.length
          && isDigit(lowered[i - 1].ch) && isDigit(lowered[i + 1].ch)) {
        f1.push({ ch: '.', at: c.at });
      } else {
        f1.push(c);
      }
    }
    // Fold step 2: a short '-'/'_' run between digits becomes a dot (1-2 -> 1.2).
    const f2 = [];
    for (let i = 0; i < f1.length; i++) {
      const c = f1[i];
      if ((c.ch === '-' || c.ch === '_') && i > 0 && i + 1 < f1.length
          && isDigit(f1[i - 1].ch) && isDigit(f1[i + 1].ch)) {
        let run = 0;
        for (let j = i + 1; j < f1.length && isDigit(f1[j].ch); j++) run += 1;
        if (run < 6) { f2.push({ ch: '.', at: c.at }); continue; }
      }
      f2.push(c);
    }
    // Keep [a-z0-9.], everything else is a word break.
    const words = [];
    let cur = null;
    for (const c of f2) {
      if (!(isLower(c.ch) || isDigit(c.ch) || c.ch === '.')) {
        if (cur) { words.push(cur); cur = null; }
        continue;
      }
      if (!cur) cur = { w: '', start: c.at, end: c.at + 1 };
      cur.w += c.ch;
      cur.end = c.at + 1;
    }
    if (cur) words.push(cur);
    return { folded: words.map((x) => x.w).join(' '), words };
  }

  function fold(text) { return foldParts(text).folded; }

  // ── initials ──────────────────────────────────────────────────────────────────────────────────
  // Camel-hump initials from the ORIGINAL casing, so "DeepSeek" is worth a "ds" query. Humps split
  // where a lowercase/digit is followed by an uppercase, and on every non-alphanumeric. Each hump
  // contributes its first letter; a hump with no letter (a bare version number, e.g. the "1" in
  // "v4.1") contributes nothing — "DeepSeek v4.1 Flash" -> deep,seek,v4,1,flash -> "dsvf".
  function splitHumps(text) {
    const s = text == null ? '' : String(text);
    const humps = [];
    let i = 0;
    while (i < s.length) {
      if (!isAlnum(s[i])) { i += 1; continue; }
      let j = i;
      while (j < s.length && isAlnum(s[j])) j += 1;
      const run = s.slice(i, j);
      let cur = run[0];
      for (let k = 1; k < run.length; k++) {
        const prev = run[k - 1];
        const ch = run[k];
        if (isUpperAlpha(ch) && !isUpperAlpha(prev)) { humps.push(cur); cur = ch; }
        else cur += ch;
      }
      humps.push(cur);
      i = j;
    }
    return humps;
  }

  function initialsOf(text) {
    let out = '';
    for (const hump of splitHumps(text)) {
      for (let k = 0; k < hump.length; k++) {
        const ch = hump[k].toLowerCase();
        if (isLower(ch)) { out += ch; break; }
      }
    }
    return out;
  }

  // ── index ─────────────────────────────────────────────────────────────────────────────────────
  // Precompute the folded words (with original offsets) and the initials once per fields array, and
  // cache by the array's identity: a picker's rows keep the same fields arrays across keystrokes, so
  // the cache is what turns a 4,600-row filter into a sub-5 ms operation.
  const indexCache = new WeakMap();

  function buildField(text) {
    const parts = foldParts(text);
    return { folded: parts.folded, words: parts.words, initials: initialsOf(text) };
  }

  function index(fields) {
    const arr = Array.isArray(fields) ? fields : [fields == null ? '' : String(fields)];
    const cached = indexCache.get(arr);
    if (cached) return cached;
    const built = arr.map(buildField);
    const primary = built[0] || buildField('');
    const idx = Object.freeze({ fields: built, primary, secondary: built.slice(1) });
    indexCache.set(arr, idx);
    return idx;
  }

  // ── match ─────────────────────────────────────────────────────────────────────────────────────
  // "v4.1" and "4.1" are the same version, and a bare "v41"/"41" is the same version spelled without
  // its dot; everything else compares literally.
  function stripV(s) { return s.length > 1 && s[0] === 'v' ? s.slice(1) : s; }

  function versionEqual(a, b) {
    const x = stripV(a);
    const y = stripV(b);
    if (x === y) return true;
    // A 2-3 digit token also tries the dot after its first digit: "41" -> "4.1", "v41" -> "v4.1".
    if (/^\d{2,3}$/.test(x)) return (x[0] + '.' + x.slice(1)) === y;
    return false;
  }

  function scoreWord(tok, word) {
    if (tok === word) return SCORES.EXACT;
    if (versionEqual(tok, word)) return SCORES.VERSION;
    if (word.startsWith(tok)) return SCORES.PREFIX;
    if (tok.length >= 3 && word.includes(tok)) return SCORES.INFIX;
    return 0;
  }

  // The best score this token reaches in one field, and (primary field only) the [start, end) of the
  // word that produced it.
  function scoreField(tok, field) {
    let raw = 0;
    let range = null;
    for (const word of field.words) {
      const s = scoreWord(tok, word.w);
      if (s > raw) {
        raw = s;
        range = (word.start != null) ? [word.start, word.end] : null;
      }
    }
    if (tok.length >= 2 && field.initials && field.initials.startsWith(tok) && SCORES.INITIALS > raw) {
      raw = SCORES.INITIALS;   // initials carry no word, so no highlight range
      range = null;
    }
    return { raw, range };
  }

  function tokensOf(query) {
    const folded = fold(query);
    return folded ? folded.split(' ').filter(Boolean) : [];
  }

  function match(query, idx) {
    const tokens = tokensOf(query);
    if (!tokens.length) return { score: 1, ranges: [] };
    const fields = (idx && idx.fields) || [];
    let total = 0;
    const ranges = [];
    for (const tok of tokens) {
      let best = null;
      for (let f = 0; f < fields.length; f++) {
        const { raw, range } = scoreField(tok, fields[f]);
        if (raw <= 0) continue;
        const score = raw * (f === 0 ? 1 : SECONDARY_WEIGHT);
        if (!best || score > best.score) best = { score, range: f === 0 ? range : null };
      }
      // EVERY token has to land somewhere, or the row is not a match at all.
      if (!best) return null;
      total += best.score;
      if (best.range) ranges.push(best.range);
    }
    ranges.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    return { score: total, ranges: dedupeRanges(ranges) };
  }

  function dedupeRanges(ranges) {
    const out = [];
    for (const r of ranges) {
      const last = out[out.length - 1];
      if (last && last[0] === r[0] && last[1] === r[1]) continue;
      out.push(r);
    }
    return out;
  }

  // ── filterGroups ──────────────────────────────────────────────────────────────────────────────
  // groups: [{ id, label, rows: [...], ...rest }]; fieldsOf(row) -> fields array. Group order is
  // kept, rows sort by score desc (ties keep their order in `rows`), and a group with no match is
  // dropped. A blank query returns the SAME array — callers cache it and must not be handed a copy
  // that would re-render every group.
  function filterGroups(groups, query, fieldsOf) {
    if (!Array.isArray(groups)) return groups;
    const tokens = tokensOf(query);
    if (!tokens.length) return groups;
    const folded = tokens.join(' ');
    const out = [];
    for (const group of groups) {
      if (!group) continue;
      const rows = Array.isArray(group.rows) ? group.rows : [];
      const hits = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const m = match(folded, index(fieldsOf ? fieldsOf(row) : row));
        if (m) hits.push({ row, score: m.score, i });
      }
      if (!hits.length) continue;
      hits.sort((a, b) => (b.score - a.score) || (a.i - b.i));
      out.push(Object.assign({}, group, { rows: hits.map((h) => h.row) }));
    }
    return out;
  }

  return {
    fold,
    index,
    match,
    filterGroups,
    SCORES,
    SECONDARY_WEIGHT,
  };
});
