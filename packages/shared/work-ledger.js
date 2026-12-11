'use strict';

// The WORK-LEDGER primitive. A pure module (node core only, no fs / no environment / no
// database) shared by CTM and Memda.
//
// Every worker and lead report ends with exactly one fenced `work-ledger` JSON block. The block is
// parsed into data the reviewer must rule on, so a doubt the worker raised becomes a
// parsed row, never prose that is easy to skip. The refusal vocabulary mirrors the existing
// fenced-block parsers (`parseFinalVerdict`, `parseCheckpointVerdict`): `no_block | bad_json |
// bad_field (with field) | over_limit (with field)`. Over-limit arrays and strings are REFUSED, never
// silently truncated — a silent cut would let a real doubt disappear.
//
// This module also owns the CANONICAL work-ledger contract lines (`WORK_LEDGER_CONTRACT_LINES` + the example
// block): the worker prompt, the fresh-takeover JOB_RULES/REPORT_TEXT and the two delegate SKILL.md
// templates all carry the SAME bytes, so an edit to one copy reddens the pin test.

/** The one fence the ledger block carries. */
const WORK_LEDGER_FENCE = 'work-ledger';
/** A doubt must be one of these; there is no value for "out of scope" / "pre-existing". */
const DOUBT_DISPOSITIONS = Object.freeze(['handled', 'tested', 'open_risk']);
/** The result vocabulary of a `tests[]` row. */
const TEST_RESULTS = Object.freeze(['pass', 'fail', 'skip', 'unmeasured']);
/** The outcome vocabulary of a `conflicts[]` row (a fixer who keeps a test records the conflict). */
const CONFLICT_RESOLUTIONS = Object.freeze(['kept_test', 'changed_test']);
/**
 * The disposition vocabulary of a
 * `related[]` row — one column per site the `related_sites` tool listed. `not_affected` is a valid
 * answer: the worker cites the line that differs instead of being forced to edit every site.
 */
const RELATED_DISPOSITIONS = Object.freeze(['changed', 'probed', 'not_affected']);
/** The `relation` string cap of a `related[]` row (≤40). */
const RELATED_RELATION_MAX = 40;
/**
 * The most `relatedSites` rows a source may contribute to the reviewer's RS list.
 * The side file already bounds a terminal completeness block at 5, but the shared code takes at most 5 defensively so
 * a hand-built source cannot grow the side file without limit.
 */
const RELATED_SITES_MAX = 5;
/** Counts + the two string caps. An array or string over its cap is refused, never truncated. */
const LIMITS = Object.freeze({ claims: 30, doubts: 50, probes: 30, tests: 50, conflicts: 30, related: 30, text: 500, evidence: 500 });

/** The six array fields of a ledger; also the refusal `field` for an array-shaped problem. */
const ARRAY_FIELDS = Object.freeze(['claims', 'doubts', 'probes', 'tests', 'conflicts', 'related']);
/**
 * Row-drop policy (never stall): the EVIDENCE arrays whose off-shape rows are DROPPED (and
 * counted) instead of refusing the whole block. These row shapes are what workers most often get wrong
 * (`{command, result}` with no `summary`, `{command, outcome, detail}`, a probe shaped like a doubt, a
 * `related[]` row missing its `site`/`evidence`), and losing the block costs the `open_risk` doubts the
 * reviewer must rule on. The `related` array is validated here too: an off-shape related row is dropped and
 * counted in `droppedRows.related`, never fatal. `claims` and `doubts` are NOT here: a doubt is what
 * the reviewer must rule on, so an invalid doubt row still refuses.
 */
const DROPPABLE_FIELDS = Object.freeze(['probes', 'tests', 'conflicts', 'related']);
const CLAIM_ID_RE = /^C\d+$/;
/**
 * A doubt id is `D<k>` — or a QUALIFIED reviewer-doubt id `R<round>.D<k>`. The qualified form is
 * the closure channel: the lead re-disposes a still-open reviewer doubt by naming it with
 * the SAME qualified id the gate's refusal lists, so `doubt-ledger.js#openReviewerDoubtIds`
 * can look the row up. Refusing it would drop the whole source (`bad_field`) and the lead could never
 * mark an R doubt `open_risk`.
 */
const DOUBT_ID_RE = /^(?:R\d+\.)?D\d+$/;
/**
 * An ALREADY-qualified reviewer-doubt id (`R<round>.D<k>`). Such a row is the lead's
 * RE-DISPOSITION of another source's doubt, not a new doubt of its own namespace: it is rendered with
 * the id it already carries and is never re-namespaced into the must-row list — the reviewer-doubt
 * source (`R<round>`) already names it, so requiring `L.R<round>.D<k>` would demand an unrowable id
 * and refuse every closure round `doubt_unchecked` (the wedge the qualified-id path avoids).
 */
const QUALIFIED_DOUBT_ID_RE = /^R\d+\.D\d+$/;
/**
 * "evidence names a test" is deliberately literal — a loose match would let recall pass as
 * evidence. Kept as the one exported regex so the prompt family and the tests share it.
 */
const TEST_EVIDENCE_RE = /\.test\.[cm]?js\b|node bin\/run-test-suite\.js|run-hermetic\.js|::/;
/**
 * The receipt ids a checked `test_run`/`probe_run` cites — `PR-<12hex>`
 * from the probe door and `T<round>-<k>` from the CTM importer receipt.
 * `packages/ctm/lib/lane-review/constants.js#RECEIPT_ID_RE` carries the SAME pattern as its own
 * constant (it is NOT a re-export: the pattern is GLOBAL and a shared RegExp object would carry one
 * module's `lastIndex` into the other's `matchAll`, so each side declares its own). A pin test asserts
 * the two `source`/`flags` stay equal. GLOBAL: callers use matchAll, never .test().
 */
const RECEIPT_ID_RE = /\b(PR-[0-9a-f]{12}|T\d+-\d+)\b/g;
/** The LAST fenced `work-ledger` block wins. The opener allows trailing spaces/tabs; CRLF-safe. */
const LEDGER_BLOCK_RE = /```work-ledger[ \t]*\r?\n([\s\S]*?)```/g;

// ---------------------------------------------------------------------------------------------
// The canonical work-ledger contract lines. Model-neutral, plain sentences, no model
// names. (a)–(d) are the contract lines verbatim in meaning; the fifth line asks for the ledger block itself.

const WORK_LEDGER_CONTRACT_LINES = Object.freeze([
  'Close every doubt you raise: handle it with evidence, or list it as an open_risk with your reason; never decide alone that it is out of scope or pre-existing.',
  'The examples are a sample: probe at least 3 unlisted shapes, and for each review fix test the failure path of any call you added.',
  'An existing test outranks a contrary note unless the note gives a basis; record the conflict in the ledger.',
  'Do not rely on memory of upstream or library internals: read this repo\'s code, fixtures and tests; when you must invent a user-facing string, copy the form of its nearest neighbour and list it as a doubt.',
  'End your report with exactly one fenced `work-ledger` JSON block of this shape:',
]);

/** The four contract lines (a)–(d), a view of {@link WORK_LEDGER_CONTRACT_LINES} for the job-rules tier. */
const WORK_LEDGER_D7_LINES = Object.freeze(WORK_LEDGER_CONTRACT_LINES.slice(0, 4));
/** The ledger-request line, a view of {@link WORK_LEDGER_CONTRACT_LINES} for the report tier. */
const WORK_LEDGER_REQUEST_LINE = WORK_LEDGER_CONTRACT_LINES[4];

/**
 * The contract line (e) — "tested means
 * receipted". It is its OWN constant, deliberately NOT appended to {@link WORK_LEDGER_CONTRACT_LINES}
 * (whose base length stays 5, so the pin tests are unchanged): the two JS renderers append it after
 * the four contract lines ONLY when CTM_TESTED_NEEDS_RECEIPT is on, and the two static SKILL.md templates
 * carry its bytes verbatim. Model-neutral, one sentence.
 */
const WORK_LEDGER_D7_LINE_E = 'Before you rely on a belief that decides your fix, run a test or a probe and cite its receipt (`probe_run`); a test you ran without a receipt counts as handled, and the reviewer will check it.';

/**
 * The contract line (f) — "the related
 * sites of your change". Like line (e) it is its OWN constant, deliberately NOT appended to
 * {@link WORK_LEDGER_CONTRACT_LINES} (whose base length stays 5, so the pin tests are unchanged): the
 * two JS renderers append it right after line (e) ONLY when the related_sites tool will actually be
 * mounted for the worker (the related-sites flag AND the probe door — a worker without the tool is
 * never told to call it), and the two static SKILL.md templates carry its bytes verbatim, after line
 * (e). Model-neutral, one sentence.
 */
const WORK_LEDGER_D7_LINE_F = 'Before you report, call the related_sites tool. For each site it lists, change it, test or probe it, or explain why it does not need the same change, citing the line that differs; record each as one row of a "related" array in your ledger: {"site":"path:line","disposition":"changed","evidence":"..."} (or probed, or not_affected). The issue\'s wording alone is not a reason.';

/**
 * The minimal fenced example the contract line introduces. Every array `parseWorkLedger` accepts is
 * shown with exactly ONE well-formed row (the exact keys and value vocabularies `readClaim` /
 * `readDoubt` / `readProbe` / `readTest` / `readConflict` require), so a worker never has to guess a
 * row shape: a guessed `claims[]` row is `bad_field` and (claims not being droppable) loses the whole
 * block, and a guessed `probes[]`/`tests[]`/`conflicts[]` row is silently dropped.
 * The `related[]` row shape rides line (f), which is what tells the worker to call the tool at all.
 *
 * Every FREE-TEXT value is an angle-bracket placeholder a worker cannot mistake for a real fact, so a
 * verbatim copy can never submit a fabricated test result or claim; only the enumerated fields (the
 * `C1`/`D1`/`F1` ids and the `result`/`resolution`/`disposition` values the readers require) are
 * literals.
 */
const WORK_LEDGER_EXAMPLE = [
  '```' + WORK_LEDGER_FENCE,
  '{"claims":[{"id":"C1","text":"<what you claim>","evidence":"<why, or the test command and its result>"}],"doubts":[{"id":"D1","text":"<the risk you noticed>","disposition":"open_risk","evidence":"<why, or the test command and its result>"}],"probes":[{"input":"<input you tried>","expected":"<what you expected>","observed":"<what you saw>"}],"tests":[{"command":"<exact command you ran>","result":"pass","summary":"<what happened>"}],"conflicts":[{"finding_id":"F1","test":"<test file::test name>","resolution":"kept_test","why":"<why>"}]}',
  '```',
].join('\n');

// ---------------------------------------------------------------------------------------------
// Refusals + field readers.

function badField(field) {
  return { ok: false, reason: 'bad_field', field };
}

function overLimit(field) {
  return { ok: false, reason: 'over_limit', field };
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** A required string field: a non-string is `bad_field <typeField>`; too long is `over_limit <limitField>`. */
function readString(value, typeField, limit, limitField) {
  if (typeof value !== 'string') return badField(typeField);
  if (value.length > limit) return overLimit(limitField);
  return null;
}

function readClaim(raw) {
  if (!isPlainObject(raw)) return { error: badField('claims') };
  if (typeof raw.id !== 'string' || !CLAIM_ID_RE.test(raw.id)) return { error: badField('claims') };
  const text = readString(raw.text, 'claims', LIMITS.text, 'text');
  if (text) return { error: text };
  const evidence = readString(raw.evidence, 'claims', LIMITS.evidence, 'evidence');
  if (evidence) return { error: evidence };
  return { value: { id: raw.id, text: raw.text, evidence: raw.evidence } };
}

function readDoubt(raw) {
  if (!isPlainObject(raw)) return { error: badField('doubts') };
  if (typeof raw.id !== 'string' || !DOUBT_ID_RE.test(raw.id)) return { error: badField('doubts') };
  if (!DOUBT_DISPOSITIONS.includes(raw.disposition)) return { error: badField('disposition') };
  const text = readString(raw.text, 'doubts', LIMITS.text, 'text');
  if (text) return { error: text };
  let evidence = raw.evidence === undefined || raw.evidence === null ? '' : raw.evidence;
  if (typeof evidence !== 'string') return { error: badField('evidence') };
  if ((raw.disposition === 'handled' || raw.disposition === 'tested') && evidence.trim() === '') {
    return { error: badField('evidence') };
  }
  if (evidence.length > LIMITS.evidence) return { error: overLimit('evidence') };
  const value = { id: raw.id, text: raw.text, disposition: raw.disposition, evidence };
  if (raw.file !== undefined && raw.file !== null) {
    const file = readString(raw.file, 'doubts', LIMITS.text, 'text');
    if (file) return { error: file };
    value.file = raw.file;
  }
  if (raw.line !== undefined && raw.line !== null && raw.line !== '') {
    if (!Number.isInteger(raw.line)) return { error: badField('doubts') };
    value.line = raw.line;
  }
  return { value };
}

function readProbe(raw) {
  if (!isPlainObject(raw)) return { error: badField('probes') };
  for (const key of ['input', 'expected', 'observed']) {
    const bad = readString(raw[key], 'probes', LIMITS.text, 'text');
    if (bad) return { error: bad };
  }
  return { value: { input: raw.input, expected: raw.expected, observed: raw.observed } };
}

function readTest(raw) {
  if (!isPlainObject(raw)) return { error: badField('tests') };
  const command = readString(raw.command, 'tests', LIMITS.text, 'text');
  if (command) return { error: command };
  if (!TEST_RESULTS.includes(raw.result)) return { error: badField('result') };
  const summary = readString(raw.summary, 'tests', LIMITS.text, 'text');
  if (summary) return { error: summary };
  return { value: { command: raw.command, result: raw.result, summary: raw.summary } };
}

/**
 * One `related[]` row — a site the `related_sites` tool listed, with its disposition.
 * Shape: `{site: string (non-empty, ≤LIMITS.text), disposition ∈ RELATED_DISPOSITIONS, evidence: string
 * (non-empty, ≤LIMITS.evidence), relation?: string ≤RELATED_RELATION_MAX}`. An off-shape row returns an
 * error; because `related` is a DROPPABLE field the caller drops and counts it, never faults the block.
 */
function readRelated(raw) {
  if (!isPlainObject(raw)) return { error: badField('related') };
  const site = readString(raw.site, 'related', LIMITS.text, 'text');
  if (site) return { error: site };
  if (raw.site.trim() === '') return { error: badField('related') };
  if (!RELATED_DISPOSITIONS.includes(raw.disposition)) return { error: badField('disposition') };
  const evidence = readString(raw.evidence, 'related', LIMITS.evidence, 'evidence');
  if (evidence) return { error: evidence };
  if (raw.evidence.trim() === '') return { error: badField('evidence') };
  const value = { site: raw.site, disposition: raw.disposition, evidence: raw.evidence };
  if (raw.relation !== undefined && raw.relation !== null) {
    const relation = readString(raw.relation, 'related', RELATED_RELATION_MAX, 'relation');
    if (relation) return { error: relation };
    value.relation = raw.relation;
  }
  return { value };
}

function readConflict(raw) {
  if (!isPlainObject(raw)) return { error: badField('conflicts') };
  const finding = readString(raw.finding_id, 'conflicts', LIMITS.text, 'text');
  if (finding) return { error: finding };
  const test = readString(raw.test, 'conflicts', LIMITS.text, 'text');
  if (test) return { error: test };
  if (!CONFLICT_RESOLUTIONS.includes(raw.resolution)) return { error: badField('resolution') };
  const why = readString(raw.why, 'conflicts', LIMITS.text, 'text');
  if (why) return { error: why };
  return { value: { finding_id: raw.finding_id, test: raw.test, resolution: raw.resolution, why: raw.why } };
}

const READERS = Object.freeze({
  claims: readClaim,
  doubts: readDoubt,
  probes: readProbe,
  tests: readTest,
  conflicts: readConflict,
  related: readRelated,
});

/**
 * Parse the LAST fenced `work-ledger` block of a report.
 *
 * Refusals: `no_block` (no fence) | `bad_json` (the block is not JSON) | `bad_field` (with `field`) |
 * `over_limit` (with `field`). handled/tested doubts need `evidence.trim() !== ''`; a disposition
 * outside the three values is `bad_field`. Over-limit arrays (LIMITS counts) and strings
 * (LIMITS.text / LIMITS.evidence) are refused, never truncated. Missing arrays default to `[]`.
 * CRLF and unicode safe.
 *
 * NEVER STALLS: an off-shape row in an EVIDENCE array
 * ({@link DROPPABLE_FIELDS} — `probes`, `tests`, `conflicts`) is DROPPED and counted on the returned
 * `ledger.droppedRows` rather than refusing the whole block, so a block that is otherwise fine keeps
 * its claims and its `open_risk` doubts. (The count rides on the ledger object so the door's flattened
 * source `{ok, ledger}` forwards it to {@link renderLedgerSideFile} unchanged.) A malformed
 * `claims`/`doubts` row still refuses (`bad_field`): a doubt is exactly what the reviewer must rule on,
 * so it is never silently lost.
 *
 * @param {string} reportText
 * @returns {{ok:true, ledger:object} | {ok:false, reason:string, field?:string}}
 */
function parseWorkLedger(reportText) {
  const text = typeof reportText === 'string' ? reportText : '';
  const matches = [...text.matchAll(LEDGER_BLOCK_RE)];
  if (!matches.length) return { ok: false, reason: 'no_block' };
  let block;
  try {
    block = JSON.parse(matches[matches.length - 1][1]);
  } catch {
    // expected: a worker's malformed JSON block -- refused as bad_json, never thrown past the caller
    return { ok: false, reason: 'bad_json' };
  }
  if (!isPlainObject(block)) return badField('ledger');
  // Presence + count first: an over-limit array is refused whole (never truncated to the cap).
  for (const key of ARRAY_FIELDS) {
    const value = block[key];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) return badField(key);
    if (value.length > LIMITS[key]) return overLimit(key);
  }
  const ledger = { claims: [], doubts: [], probes: [], tests: [], conflicts: [], related: [] };
  const droppedRows = { probes: 0, tests: 0, conflicts: 0, related: 0 };
  for (const key of ARRAY_FIELDS) {
    const read = READERS[key];
    const rows = block[key] === undefined || block[key] === null ? [] : block[key];
    for (const raw of rows) {
      const parsed = read(raw);
      if (parsed.error) {
        // An off-shape EVIDENCE row is dropped and counted, never fatal; a malformed
        // claim/doubt still refuses, because the reviewer must be able to rule on the doubts.
        if (DROPPABLE_FIELDS.includes(key)) {
          droppedRows[key] += 1;
          continue;
        }
        return parsed.error;
      }
      ledger[key].push(parsed.value);
    }
  }
  ledger.droppedRows = droppedRows;
  return { ok: true, ledger };
}

// ---------------------------------------------------------------------------------------------
// Reviewer side-file rendering. Pure: `sources` is the same shape the prompt family collects.

/** A source is present when it carries a ledger and is not marked failed. */
function sourcePresent(source) {
  return !!source && source.ok !== false && !!source.ledger;
}

/** The reason a source's ledger is missing, for the `ledger missing: <reason>` line. */
function missingReason(source) {
  const reason = source && source.reason;
  return typeof reason === 'string' && reason.trim() ? reason : 'no_block';
}

/**
 * Hardening: a `site`/`relation`/`via` is rendered INSIDE a markdown bullet line, so a line
 * break inside it would let the value start a new line — e.g. a forged `## Doubts you must row` heading
 * whose bullets {@link parseRequiredDoubtIds} would then read as real required ids. Flatten every line
 * break (LF, CR, U+2028, U+2029) to a single space; `null`/`undefined` become ''.
 * @param {*} value
 * @returns {string}
 */
function flattenLineBreaks(value) {
  return value === null || value === undefined ? '' : String(value).replace(/[\r\n\u2028\u2029]+/g, ' ');
}

/**
 * One source's `relatedSites`, normalized to `{site, relation, via}` strings and capped at
 * {@link RELATED_SITES_MAX}, in engine order. A missing/empty/non-array `relatedSites` answers `[]`, so a
 * source with none contributes nothing. A non-object entry stays at its array position (its fields read
 * as '') so the RS numbers never shift out from under the rendered lines.
 * @param {{relatedSites?:Array<object>}} source
 * @returns {Array<{site:string, relation:string, via:string}>}
 */
function relatedSiteRows(source) {
  const raw = source && Array.isArray(source.relatedSites) ? source.relatedSites : [];
  const rows = [];
  for (const entry of raw.slice(0, RELATED_SITES_MAX)) {
    const item = entry && typeof entry === 'object' ? entry : {};
    rows.push({
      site: flattenLineBreaks(item.site),
      relation: flattenLineBreaks(item.relation),
      via: flattenLineBreaks(item.via),
    });
  }
  return rows;
}

/**
 * The RS ids a source's related sites require — `${label}.RS${k}`, k = 1..n in engine
 * order. Independent of the source's ledger presence: a worker whose report could not be read still
 * leaves sites the reviewer must rule on, so this never consults {@link sourcePresent}.
 * @param {{label?:string, relatedSites?:Array<object>}} source
 * @param {string} label
 * @returns {string[]}
 */
function relatedSiteIds(source, label) {
  return relatedSiteRows(source).map((_, index) => `${label}.RS${index + 1}`);
}

/** The side-file line for one related site — `- <id> — <site> (<relation> via <via>)`; the
 *  ` via <via>` clause is dropped cleanly when `via` is empty. */
function relatedSiteLine(id, row) {
  const via = row.via ? ` via ${row.via}` : '';
  return `- ${id} — ${row.site} (${row.relation}${via})`;
}

function renderClaims(claims) {
  if (!claims.length) return ['- claims: (none)'];
  return ['- claims:', ...claims.map((c) => `  - ${c.id} — ${c.text} (evidence: ${c.evidence})`)];
}

function renderDoubts(doubts, label) {
  if (!doubts.length) return ['- doubts: (none)'];
  const lines = ['- doubts:'];
  for (const d of doubts) {
    const where = d.file ? ` ${d.file}${d.line === undefined ? '' : `:${d.line}`}` : '';
    // A qualified id is ALREADY namespaced — render it as it is, never as `L.R1.D1`.
    const id = QUALIFIED_DOUBT_ID_RE.test(String(d.id)) ? String(d.id) : `${label}.${d.id}`;
    lines.push(`  - ${id} [${d.disposition}]${where} — ${d.text} (evidence: ${d.evidence})`);
  }
  return lines;
}

function renderProbes(probes) {
  if (!probes.length) return ['- probes: (none)'];
  return ['- probes:', ...probes.map((p) => `  - input: ${p.input} → expected: ${p.expected}, observed: ${p.observed}`)];
}

function renderTests(tests) {
  if (!tests.length) return ['- tests: (none)'];
  return ['- tests:', ...tests.map((t) => `  - \`${t.command}\` → ${t.result} — ${t.summary}`)];
}

/**
 * The `### related` section — one row per site the worker disposed of. Rendered ONLY when
 * the array is non-empty, so a ledger with no related rows renders exactly
 * as before; the five existing arrays keep their bytes. A `relation` is shown when the worker supplied
 * one; the disposition is bracketed so the reviewer can scan for `[not_affected]`.
 */
function renderRelated(related) {
  if (!related.length) return [];
  const lines = ['### related'];
  for (const r of related) {
    const relation = r.relation ? ` (relation: ${r.relation})` : '';
    lines.push(`- ${r.site} [${r.disposition}] — ${r.evidence}${relation}`);
  }
  return lines;
}

function renderConflicts(conflicts) {
  if (!conflicts.length) return ['- conflicts: (none)'];
  return ['- conflicts:', ...conflicts.map((c) => `  - ${c.finding_id} on \`${c.test}\` → ${c.resolution} — ${c.why}`)];
}

/**
 * Name the evidence rows the parse DROPPED rather than hid, so the reviewer (and the
 * counts) can see that a block was partly off-shape instead of silently shorter. One line per
 * {@link DROPPABLE_FIELDS} key with a positive count, in that fixed order; a missing/zero count adds
 * nothing (a well-formed ledger renders exactly as before). Pure; tolerates a missing `droppedRows`.
 * @param {{probes?:number, tests?:number, conflicts?:number}|undefined} droppedRows
 * @returns {string[]}
 */
function renderDroppedRows(droppedRows) {
  const counts = droppedRows && typeof droppedRows === 'object' ? droppedRows : null;
  if (!counts) return [];
  const lines = [];
  for (const key of DROPPABLE_FIELDS) {
    const count = Number(counts[key]);
    if (Number.isFinite(count) && count > 0) lines.push(`(${count} malformed ${key} rows dropped)`);
  }
  return lines;
}

/**
 * Render the reviewer side file. Pure. Doubt ids are namespaced per source: the lead is `L`, workers
 * are `W1..Wn` in launch order, so a verdict row cites `W2.D3`.
 *
 * A source may carry `relatedSites`; when at least one does, a
 * `## Related sites with no disposition` section (`- W<n>.RS<k> — <site> (<relation> via <via>)`) is
 * emitted after the source sections and before the must-row list, and the same `W<n>.RS<k>` ids appear
 * in that list. With no `relatedSites` anywhere the output is byte-identical to before.
 *
 * @param {{sources:Array<{label:string, title?:string, ok?:boolean, ledger?:object, reason?:string,
 *   relatedSites?:Array<object>}>, pointers?:Array}} input
 * @param {{needReceipt?:boolean, lookupReceipts?:Function}} [opts] the receipt-check seam, forwarded to
 *   {@link doubtsRequiringCheck} (omitted → today's behaviour, so no existing caller changes)
 * @returns {string} markdown
 */
function renderLedgerSideFile(input, opts = {}) {
  const sources = input && Array.isArray(input.sources) ? input.sources : [];
  const lines = ['# Work ledger', ''];
  for (const source of sources) {
    const label = source && source.label !== undefined && source.label !== null ? String(source.label) : '';
    const title = source && source.title ? ` — ${source.title}` : '';
    lines.push(`## ${label}${title}`);
    if (!sourcePresent(source)) {
      lines.push(`ledger missing: ${missingReason(source)}`);
      lines.push('');
      continue;
    }
    const ledger = source.ledger;
    lines.push(...renderClaims(Array.isArray(ledger.claims) ? ledger.claims : []));
    lines.push(...renderDoubts(Array.isArray(ledger.doubts) ? ledger.doubts : [], label));
    lines.push(...renderProbes(Array.isArray(ledger.probes) ? ledger.probes : []));
    // The related section sits right after probes, and only when it has rows.
    lines.push(...renderRelated(Array.isArray(ledger.related) ? ledger.related : []));
    lines.push(...renderTests(Array.isArray(ledger.tests) ? ledger.tests : []));
    lines.push(...renderConflicts(Array.isArray(ledger.conflicts) ? ledger.conflicts : []));
    // Name the evidence rows the parse dropped, right after the arrays they came from.
    lines.push(...renderDroppedRows(ledger.droppedRows));
    lines.push('');
  }
  // The related sites the lane's workers left with no disposition, rendered as their own
  // section (source order then k order) immediately before the must-row list. Emitted ONLY when at least
  // one source carries `relatedSites`, so a lane without leftovers renders byte-identically to before.
  const relatedSites = [];
  for (const source of sources) {
    const label = source && source.label !== undefined && source.label !== null ? String(source.label) : '';
    relatedSiteRows(source).forEach((row, index) => relatedSites.push(relatedSiteLine(`${label}.RS${index + 1}`, row)));
  }
  if (relatedSites.length) {
    lines.push('## Related sites with no disposition');
    lines.push(...relatedSites);
    lines.push('');
  }
  const must = doubtsRequiringCheck(sources, opts);
  lines.push('## Doubts you must row');
  lines.push(must.length ? must.map((id) => `- ${id}`).join('\n') : '- (none)');
  const pointers = input && Array.isArray(input.pointers) ? input.pointers : [];
  if (pointers.length) {
    lines.push('');
    lines.push('## Unlisted reasoning pointers');
    lines.push(pointers.map((p) => `- ${typeof p === 'string' ? p : (p && p.text !== undefined ? String(p.text) : JSON.stringify(p))}`).join('\n'));
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------
// Which doubts the reviewer MUST row.

/** Every distinct `PR-<12hex>` / `T<round>-<k>` id in `value` — matchAll, never `.test()` (the shared
 *  pattern is GLOBAL and a stateful `lastIndex` would skip ids). */
function receiptIdsIn(value) {
  if (typeof value !== 'string' || !value) return [];
  return [...new Set([...value.matchAll(RECEIPT_ID_RE)].map((match) => match[1]))];
}

/**
 * Whether `evidence` cites a VALID receipt id. A `T<round>-<k>` id is CTM's own
 * receipt and is trusted. For `PR-<12hex>` ids: with an injected `lookupReceipts`
 * seam every cited PR id must resolve to a stored receipt (an absent/throwing store verifies nothing);
 * WITHOUT the seam a syntactically valid id is enough. No id at all is never valid.
 * @param {string} evidence
 * @param {Function|null} lookupReceipts `(ids:string[]) => Map<string,object>` (absent → syntactic only)
 * @returns {boolean}
 */
function citesValidReceipt(evidence, lookupReceipts) {
  const ids = receiptIdsIn(evidence);
  if (!ids.length) return false;
  const prIds = ids.filter((id) => id.startsWith('PR-'));
  if (!prIds.length) return true; // only CTM T- receipts cited: trusted.
  if (typeof lookupReceipts !== 'function') return true; // no seam: a syntactically valid id is enough.
  try {
    const found = lookupReceipts(prIds);
    const map = found instanceof Map ? found : new Map(Object.entries(found || {}));
    return prIds.every((id) => map.has(id));
  } catch {
    /* expected: an unreadable/absent receipt store means no id is verifiable -> not receipted */
    return false;
  }
}

/**
 * Doubt ids the reviewer MUST row: every open_risk, plus handled doubts whose evidence names no test.
 * An id is namespaced by its source's label (`W2.D3`). A row whose id is ALREADY qualified
 * (`R<round>.D<k>`, the lead's re-disposition) is skipped: it names another source's doubt,
 * never a new one of its own.
 *
 * Receipt enforcement (`CTM_TESTED_NEEDS_RECEIPT`): with `opts.needReceipt` true, ALSO required are a
 * `tested` doubt whose evidence cites no valid receipt id, and a `handled` doubt whose evidence NAMES
 * a test ({@link TEST_EVIDENCE_RE}) but cites no receipt id — closing that gap (a test name is not proof it
 * ran). `opts.lookupReceipts` (optional) is the store seam that decides "valid" for `PR-` ids.
 *
 * A source may ALSO carry `relatedSites` (the terminal completeness block's unaddressed
 * sites); each one appends `${label}.RS${k}` after that source's doubt ids, in engine order, capped at
 * {@link RELATED_SITES_MAX}. The RS ids are emitted even when the source's ledger is missing or refused
 * — a leftover site is a required row regardless of whether the report parsed.
 *
 * @param {Array<{label:string, ok?:boolean, ledger?:object, relatedSites?:Array<object>}>} sources
 * @param {{needReceipt?:boolean, lookupReceipts?:Function}} [opts]
 * @returns {string[]}
 */
function doubtsRequiringCheck(sources, opts = {}) {
  const list = Array.isArray(sources) ? sources : [];
  const needReceipt = !!(opts && opts.needReceipt === true);
  const lookupReceipts = opts && typeof opts.lookupReceipts === 'function' ? opts.lookupReceipts : null;
  const ids = [];
  for (const source of list) {
    const label = source && source.label !== undefined && source.label !== null ? String(source.label) : '';
    if (sourcePresent(source)) {
      const doubts = Array.isArray(source.ledger.doubts) ? source.ledger.doubts : [];
      for (const doubt of doubts) {
        // An ALREADY-qualified id is the lead RE-DISPOSING another source's doubt, never a doubt of
        // its own — the reviewer-doubt source names it, so requiring `L.R1.D1` here would demand an
        // unrowable id (see QUALIFIED_DOUBT_ID_RE).
        if (QUALIFIED_DOUBT_ID_RE.test(String(doubt.id))) continue;
        const evidence = typeof doubt.evidence === 'string' ? doubt.evidence : '';
        const isOpenRisk = doubt.disposition === 'open_risk';
        const handledWithoutTest = doubt.disposition === 'handled' && !TEST_EVIDENCE_RE.test(evidence);
        // With the flag on, tested means RECEIPTED, and a handled doubt that only NAMES a test is not proof.
        const testedWithoutReceipt = needReceipt && doubt.disposition === 'tested' && !citesValidReceipt(evidence, lookupReceipts);
        const handledWithTestNoReceipt = needReceipt && doubt.disposition === 'handled'
          && TEST_EVIDENCE_RE.test(evidence) && !citesValidReceipt(evidence, lookupReceipts);
        if (isOpenRisk || handledWithoutTest || testedWithoutReceipt || handledWithTestNoReceipt) ids.push(`${label}.${doubt.id}`);
      }
    }
    // A source's leftover related sites are required rows too — AFTER its doubt ids, and
    // INDEPENDENT of the source's ledger presence (a missing/unreadable report must not hide a leftover).
    for (const id of relatedSiteIds(source, label)) ids.push(id);
  }
  return ids;
}

module.exports = {
  WORK_LEDGER_FENCE,
  DOUBT_DISPOSITIONS,
  TEST_RESULTS,
  CONFLICT_RESOLUTIONS,
  RELATED_DISPOSITIONS,
  LIMITS,
  WORK_LEDGER_CONTRACT_LINES,
  WORK_LEDGER_D7_LINES,
  WORK_LEDGER_REQUEST_LINE,
  WORK_LEDGER_EXAMPLE,
  WORK_LEDGER_D7_LINE_E,
  WORK_LEDGER_D7_LINE_F,
  TEST_EVIDENCE_RE,
  RECEIPT_ID_RE,
  parseWorkLedger,
  renderLedgerSideFile,
  doubtsRequiringCheck,
};
