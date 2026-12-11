'use strict';

// The MEASURE step of the daily `writing-rules` job.
//
// WHY IT EXISTS. A measure rule used to be keyed by the SET of measures the model chose to group
// (`brain/agent-memory-writing.js#measureKey` over many names), so a run that grouped differently
// wrote new keys and never retired the old rules: two active rules could quote one measure.
// This gives a measure rule the identity the DATA already has — its ONE measure — so a rerun reuses the row
// instead of minting a new one.
//
//   One row: `basis.measures` holds exactly one entry, key `writing/<surface>/measure/<name>`.
//        A stored measure rule with more than one measure is LEGACY.
//   Re-proof, no model call: for every live rule, rebuild its basis from today's table rows and
//        re-run `validateSummarizedBasis` on its stored text. Unchanged numbers write nothing.
//   Ask only what is open: a measure is HELD when an active single-measure rule for it passed
//        re-proof; the model is asked about the rest, one rule per asked measure.
//   The write is the caller's (`memory/writing-rules.js`): a candidate whose key equals a live
//        rule's key is an UPDATE, never a maintenance call.
//   A measure the model was asked about and returned no valid rule for is DECLINED at today's
//        row and is not asked again until that row changes.
//   A legacy rule is superseded once every measure it quotes is SETTLED — held, or declined at
//        today's row (the same comparison the open-measure test uses) — and at least one of them is
//        held; the successor is the held rule of its first HELD measure in sorted order. A legacy
//        rule a partly covered run leaves (a held measure beside a declined one, an earlier
//        backfill) is therefore retired too, not left active beside its own single-measure successor.
//        A legacy rule none of whose measures is held stays (no single rule overlaps it then).
//
// WHERE IT LIVES. This module is a LEAF: it may reach `lib/writing-measures.js` and
// `brain/agent-memory-writing.js`, and it must NEVER require `memory/writing-rules.js` (no cycle).
// The store writes ride the caller's `facade` (memory/writing-rules.js), so nothing here opens a
// database or a model of its own.

const { WRITING_MEASURES } = require('../lib/writing-measures');
const { validateSummarizedBasis, measureKey } = require('../brain/agent-memory-writing');

// The maintenance reply is bounded the same way the other writing steps bound theirs.
const MAX_REPLY_TOKENS = 2048;
// The reason codes the run record's `measure.reasons` block carries (counts only).
const MEASURE_REASONS = Object.freeze([
  'measure_not_asked', 'duplicate_measure', 'invalid_basis',
  'number_not_in_basis', 'too_few_rows', 'unparseable',
]);

// Verbatim: the measuring instruction. The model writes text for a NAMED measure; it never names
// a grouping, so measure identity is a fact of the data, not a model choice.
const SUMMARIZE_PROMPT =
  'The table measures how one person writes one kind of text. For each measure it gives the 10th '
  + 'percentile, the median and the 90th percentile over their own texts. For each measure named in '
  + 'ASK, write at most one short rule a writer should follow to match this person, about that '
  + 'measure only. Skip a measure when no rule would help a writer. Use only numbers from that '
  + "measure's row. Return ONLY JSON: [{\"measure\": string, \"summary\": string, \"how_to_apply\": string}].";

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The reply as an array, or null (fences tolerated, nothing else guessed). */
function _parseReply(reply) {
  const text = String(reply === null || reply === undefined ? '' : reply).trim();
  if (!text) return null;
  const attempts = [text];
  const open = text.indexOf('[');
  const close = text.lastIndexOf(']');
  if (open !== -1 && close > open) attempts.push(text.slice(open, close + 1));
  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      continue; // expected: not JSON on this attempt; the bracket-sliced form may still be
    }
  }
  return null;
}

/** A zero-filled reason tally, so the run record's schema is the same on every run. */
function emptyMeasureReasons() {
  const out = {};
  for (const code of MEASURE_REASONS) out[code] = 0;
  return out;
}

/** The one message: the instruction, the surface, the whole table, then the ASK list. */
function summarizeMessages(table, surface, ask) {
  const names = Array.isArray(ask) ? ask : [];
  return [{
    role: 'user',
    content: `${SUMMARIZE_PROMPT}\n\nSURFACE: ${surface}\n\nTABLE:\n${JSON.stringify(table)}`
      + `\n\nASK: ${JSON.stringify(names)}`,
  }];
}

/**
 * The single measure of a live measure rule, or null when the note is not a one-measure
 * measure rule (a legacy grouped rule, a wording rule, a stated rule, or nothing at all).
 * @returns {string|null}
 */
function measureRuleOf(note) {
  const basis = note && note.basis;
  if (!_isPlainObject(basis) || basis.kind !== 'measure') return null;
  const measures = Array.isArray(basis.measures) ? basis.measures : [];
  if (measures.length !== 1) return null;
  const only = measures[0];
  return _isPlainObject(only) && typeof only.name === 'string' && only.name ? only.name : null;
}

/** The measure names a basis carries, as strings (never guessed from a malformed row). */
function _measureNames(basis) {
  const measures = _isPlainObject(basis) && Array.isArray(basis.measures) ? basis.measures : [];
  return measures.map((m) => (m && typeof m.name === 'string' ? m.name : '')).filter(Boolean);
}

/** Today's row for one measure (the `_verifyRewrite` mapping), or the stored entry when it is gone. */
function _todayMeasure(measure, table) {
  const name = measure && measure.name;
  const row = table.find((candidate) => candidate.name === name);
  return row || measure;
}

/** The rule's basis, rebuilt with today's rows for its measures (`_verifyRewrite`, writing-rules.js). */
function _todayBasis(basis, table) {
  return { ...basis, measures: (Array.isArray(basis.measures) ? basis.measures : []).map((m) => _todayMeasure(m, table)) };
}

// "numbers differ" compares p10/p50/p90 per measure ONLY — never `computed_at` or `population`.
function _numbersDiffer(before, after) {
  const a = Array.isArray(before) ? before : [];
  const b = Array.isArray(after) ? after : [];
  if (a.length !== b.length) return true;
  for (let index = 0; index < a.length; index += 1) {
    const x = a[index] || {};
    const y = b[index] || {};
    if (x.p10 !== y.p10 || x.p50 !== y.p50 || x.p90 !== y.p90) return true;
  }
  return false;
}

/**
 * Re-prove every live measure rule against today's table, without writing anything.
 *
 * @param {{table:object[], notes:object[]}} args
 * @returns {{held:Set<string>, reproof:Array<{note:object, name:string|null, ok:boolean, changed:boolean, today:object}>}}
 *   `held` is the measures a one-measure rule passed re-proof for — status-independent, because an
 *   active rule that passes is held and a disputed one that passes is shown again.
 */
function heldMeasures({ table, notes }) {
  const held = new Set();
  const reproof = [];
  for (const note of Array.isArray(notes) ? notes : []) {
    const basis = note && note.basis;
    if (!_isPlainObject(basis) || basis.kind !== 'measure') continue;
    if (!_measureNames(basis).length) continue;
    const today = _todayBasis(basis, table);
    const check = validateSummarizedBasis({
      summary: note.summary, why: note.why ?? null, how_to_apply: note.how_to_apply ?? null, basis: today,
    });
    const ok = check.ok === true;
    const name = measureRuleOf(note);
    if (ok && name) held.add(name);
    reproof.push({ note, name, ok, changed: ok ? _numbersDiffer(basis.measures, today.measures) : false, today });
  }
  return { held, reproof };
}

/**
 * The writes: apply the re-proof table to every live measure rule of one surface. Returns
 * counts only (never rule text), so the run record can carry them.
 *
 * @returns {Promise<{refreshed:number, hidden:number, shown:number, failed:number}>}
 */
async function reproveMeasureRules({ table, notes, facade, nowIso }) {
  // The signature is `{surface, table, notes, facade, population, nowIso}`; the re-proof reads
  // the surface off the notes it is handed and keeps each rule's own population (the `_verifyRewrite`
  // mapping), so `surface`/`population` are the caller's context and are not read here.
  const { reproof } = heldMeasures({ table, notes });
  let refreshed = 0;
  let hidden = 0;
  let shown = 0;
  let failed = 0;
  for (const entry of reproof) {
    const note = entry.note;
    const disputed = note.status === 'disputed';
    if (!entry.ok) {
      // active + fails -> hide, keep. disputed + fails -> nothing.
      if (!disputed) {
        const outcome = await facade.setShown(note.id, false);
        if (outcome && outcome.ok !== false) hidden += 1;
        else failed += 1;
      }
      continue;
    }
    // disputed + ok -> show first, then the active-ok rows below.
    if (disputed) {
      const outcome = await facade.setShown(note.id, true);
      if (!(outcome && outcome.ok !== false)) {
        failed += 1;
        continue;
      }
      shown += 1;
    }
    if (!entry.changed) continue; // active + ok + equal -> nothing
    const basis = { ...entry.today, computed_at: nowIso };
    const outcome = await facade.updateSummarized({
      id: note.id,
      expected_revision: note.revision,
      summary: note.summary,
      how_to_apply: note.how_to_apply ?? null,
      basis,
    });
    if (outcome && outcome.ok === true) refreshed += 1;
    else failed += 1;
  }
  return { refreshed, hidden, shown, failed };
}

/**
 * Whether `name` was DECLINED at exactly today's row (the declined map's p10/p50/p90
 * equal the measure's row). The ONE comparison both "is it open" and "is a legacy rule's
 * measure settled" read, so `openMeasures` and the retirement can never drift apart.
 * @returns {boolean}
 */
function _declinedAtTodayRow(name, table, declined) {
  const row = (Array.isArray(table) ? table : []).find((candidate) => candidate.name === name);
  if (!row) return false;
  const previous = _isPlainObject(declined) ? declined[name] : null;
  return _isPlainObject(previous)
    && previous.p10 === row.p10 && previous.p50 === row.p50 && previous.p90 === row.p90;
}

/**
 * The measures to ask the model about: not held, and not declined at today's row.
 * @returns {string[]} names in {@link WRITING_MEASURES} order
 */
function openMeasures({ table, held, declined }) {
  const heldSet = held instanceof Set ? held : new Set(Array.isArray(held) ? held : []);
  const open = [];
  for (const name of WRITING_MEASURES) {
    if (heldSet.has(name)) continue;
    if (_declinedAtTodayRow(name, table, declined)) continue; // declined at exactly today's numbers
    open.push(name);
  }
  return open;
}

// A validateSummarizedBasis reason is one of the declared codes; anything else (never produced by this
// path) is counted as `invalid_basis` rather than inventing a key.
function _bumpReason(reasons, code) {
  const key = MEASURE_REASONS.includes(code) ? code : 'invalid_basis';
  reasons[key] = (reasons[key] || 0) + 1;
}

/**
 * The ONE model call for the surface's open measures: at most one rule per asked measure,
 * each about that measure only. A candidate is `{measure, summary, how_to_apply, basis}` with the one
 * row as its basis; `validateSummarizedBasis` decides the rest.
 *
 * @returns {Promise<{kept:object[], rejected:number, reasons:object, declined:string[]}>}
 */
async function measureCandidates({ table, surface, population, complete, model, computedAt, ask = [] }) {
  const reasons = emptyMeasureReasons();
  const kept = [];
  let rejected = 0;
  const asked = Array.isArray(ask) ? ask.filter((name) => typeof name === 'string' && name) : [];
  if (!asked.length) return { kept, rejected, reasons, declined: [] };

  const reply = await complete(summarizeMessages(table, surface, asked), { maxTokens: MAX_REPLY_TOKENS });
  const parsed = _parseReply(reply);
  if (!parsed) {
    // An unreadable reply is never a verdict: it says nothing about any measure, so nothing is
    // declined and the next run asks the same measures again. Only a parsed reply that gives no
    // valid rule for an asked measure declines it.
    reasons.unparseable = 1;
    return { kept, rejected, reasons, declined: [] };
  }

  const askedSet = new Set(asked);
  const seen = new Set();
  const keptNames = new Set();
  for (const entry of parsed) {
    if (!_isPlainObject(entry)) {
      rejected += 1;
      _bumpReason(reasons, 'invalid_basis');
      continue;
    }
    const name = typeof entry.measure === 'string' ? entry.measure.trim() : '';
    if (!askedSet.has(name)) {
      rejected += 1;
      _bumpReason(reasons, 'measure_not_asked');
      continue;
    }
    if (seen.has(name)) {
      rejected += 1;
      _bumpReason(reasons, 'duplicate_measure');
      continue;
    }
    seen.add(name);
    const summary = typeof entry.summary === 'string' ? entry.summary.trim() : '';
    if (!summary) {
      rejected += 1;
      _bumpReason(reasons, 'invalid_basis'); // a rule with no text is not a rule
      continue;
    }
    const row = (Array.isArray(table) ? table : []).find((candidate) => candidate.name === name);
    const basis = {
      kind: 'measure', population, measures: row ? [row] : [], model: model ?? null, computed_at: computedAt,
    };
    const check = validateSummarizedBasis({ summary, why: null, how_to_apply: entry.how_to_apply ?? null, basis });
    if (!check.ok) {
      rejected += 1;
      _bumpReason(reasons, check.reason);
      continue;
    }
    kept.push({
      measure: name,
      summary,
      how_to_apply: typeof entry.how_to_apply === 'string' ? entry.how_to_apply : null,
      basis,
    });
    keptNames.add(name);
  }
  const declined = asked.filter((name) => !keptNames.has(name));
  return { kept, rejected, reasons, declined };
}

/**
 * Supersede every live legacy rule (a `measure` basis quoting more than one measure)
 * whose every measure is SETTLED — held, or declined at exactly today's row — and at least one of
 * which is held, into the held rule of its first HELD measure in sorted order. A legacy rule none of
 * whose measures is held stays (no single rule overlaps it then), and one with an unsettled measure
 * (e.g. an unparseable reply, which declines nothing) stays for this run and is retired by a later
 * run once settled.
 *
 * @param {{notes:object[], held:Set<string>|string[], declined:object, table:object[], facade:object}} args
 * @returns {Promise<{superseded:number, failed:number}>}
 */
async function retireLegacyMeasureRules({ notes, held, declined, table, facade }) {
  // The signature is `{surface, notes, held, declined, table, facade}`; the caller already scoped
  // `notes` to the surface, so `surface` is not read here.
  const list = Array.isArray(notes) ? notes : [];
  const heldSet = held instanceof Set ? held : new Set(Array.isArray(held) ? held : []);
  const successors = new Map();
  for (const note of list) {
    const name = measureRuleOf(note);
    if (name && heldSet.has(name)) successors.set(name, note.id);
  }
  let superseded = 0;
  let failed = 0;
  for (const note of list) {
    const basis = note && note.basis;
    if (!_isPlainObject(basis) || basis.kind !== 'measure') continue;
    const sorted = [...new Set(_measureNames(basis))].sort();
    if (sorted.length <= 1) continue; // not a legacy (grouped) rule
    const settled = sorted.every((name) => heldSet.has(name) || _declinedAtTodayRow(name, table, declined));
    if (!settled) continue;
    const successorId = sorted.map((name) => successors.get(name)).find((id) => id !== undefined);
    if (!successorId) continue; // no held measure: no single rule overlaps it, so nothing to retire into
    const outcome = facade.supersedeInto([note.id], successorId);
    if (outcome && outcome.ok === true) superseded += 1;
    else failed += 1;
  }
  return { superseded, failed };
}

module.exports = {
  SUMMARIZE_PROMPT,
  MEASURE_REASONS,
  MAX_REPLY_TOKENS,
  emptyMeasureReasons,
  summarizeMessages,
  measureRuleOf,
  heldMeasures,
  reproveMeasureRules,
  openMeasures,
  measureCandidates,
  retireLegacyMeasureRules,
  measureKey,
};
