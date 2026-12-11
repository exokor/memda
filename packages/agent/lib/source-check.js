'use strict';

// The
// PURE half of the source-fidelity check. It builds the judge prompt, reads the judge's JSON back,
// verifies every quote with CODE, and composes the `evidence` block plus its
// one-paragraph notice.
//
// No I/O, no clock, no state: every function here is a pure transformation of its arguments, which
// is what lets the whole classification contract be tested with literal passages and literal judge
// output (tests/source-check.test.js). The I/O (the corpus fetch and the one model call) lives in
// memory/source-check-run.js.
//
// Anti-goals honoured here: no word list, no topic or document-type special case, and no
// regular-expression negation detection -- the judge classifies the claim type in whatever language
// the draft is written; this module only counts, matches and quotes.

const { GAP_CODES, buildCoverage } = require('./linked-coverage');
// The ONE pure label policy — a remote-session gap names its machine through this,
// never by its id.
const { baseOwnerName, looksLikeMachineId, UNNAMED, ANOTHER } = require('@memda/shared/machine-owner-label');

// ~2x the slowest measured judge call (23 s), enforced by memory/source-check-run.js.
const JUDGE_DEADLINE_MS = 45000;
// The shortest phase worth starting. Declared here,
// beside JUDGE_DEADLINE_MS, because BOTH modules that enforce a caller's phase budget need it and may
// not require each other: memory/writing-check-run.js (the scorer and the whole evidence phase) and
// memory/source-check-run.js (the corpus read and the judge). One definition, so the two can never
// disagree about how little is too little.
const PHASE_MIN_MS = 250;
const MAX_UNUSED_FACTS = 8;
const COVERAGE_SHAPE = 'composite';
const CORPUS_ANCHOR_KIND = 'source_corpus';
const GAP_CODE_SET = new Set(GAP_CODES);
const GENERIC_GAP_DETAIL = 'the corpus scan reported an incomplete result';

// VERBATIM. The probes used exactly this text (without the number rule, which lives
// in code instead). Not one word of it may be paraphrased: the probes measured it.
const JUDGE_INSTRUCTION = `You check a DRAFT against the SOURCES the writer read. Report only problems; do not list supported claims.
Return ONLY a JSON object, no prose, with this shape:
{"claims":[{"text":"<the draft sentence or clause, verbatim>","type":"contradicted"|"absence","sources_say":"states_absence"|"silent"|"has_evidence"|"n/a","quote":"<verbatim source quote, at most 200 characters, or empty>"}],
 "omitted":[{"quote":"<verbatim source line, at most 200 characters>"}]}
Rules:
- "contradicted": the sources state something that conflicts with the draft claim. Give the conflicting source quote.
- "absence": the draft says something does not exist, has no record, has not happened, or that nobody did something. Set sources_say to "states_absence" if a source affirmatively says so, "has_evidence" if the sources contain evidence that the thing does exist or did happen (give the quote), or "silent" if the sources do not address it.
- A source that is merely silent, or that says a document does not cover a topic, does NOT state an absence: use "silent".
- "omitted": up to 8 quantitative facts in the SOURCES about the draft's subject that the draft does not use, most significant first.`;

/** Every whitespace run collapses to one space, then the ends are trimmed (both sides). */
function normaliseWhitespace(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

/** The gate's claim comparison: lower-case, whitespace collapsed, trimmed. */
function normaliseClaim(value) {
  return normaliseWhitespace(value).toLowerCase();
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * The owner-facing name of one remote member — `ownerLabel` (CTM
 * ships labels) first, then the name field an older build spells, then the shared ladder over the
 * member's own id. The bare id is never the answer; it is read only as ladder input, so
 * `ctm-<host>-<port>` renders its host. "unknown" only when the row carries no id either.
 *
 * This is a REFERENCE to a machine by id (a remote member leg, not a Machines-page row), so a
 * name the ladder cannot derive reads "another machine" (ANOTHER) — never "Unnamed machine" (UNNAMED),
 * which is the word a ROW listed on the Machines page carries.
 */
function _remoteMachineName(member) {
  // An id-shaped value is skipped: a `machine_name` an older producer filled with the id must not
  // become the label — the ladder over the id names the machine instead.
  for (const candidate of [member?.ownerLabel, member?.machine_name, member?.machineName]) {
    const label = normaliseWhitespace(candidate);
    if (label && !looksLikeMachineId(label)) return label;
  }
  const id = normaliseWhitespace(member?.machine_id ?? member?.machineId);
  if (!id) return 'unknown';
  const named = baseOwnerName({ instanceId: id });
  return named === UNNAMED ? ANOTHER : named;
}

/** The label a finding cites: the passage id plus its tool label, or '' when nothing matched. */
function sourceLabel(passage) {
  const id = String(passage?.id == null ? '' : passage.id);
  const tool = normaliseWhitespace(passage?.tool);
  if (id && tool) return `${id} (${tool})`;
  return id || tool || '';
}

/**
 * The one user message the judge receives. The instruction first, then the fetched
 * passages inside <SOURCES>, then the draft inside <DRAFT> (this order is pinned so a passage cannot
 * be read as an instruction).
 */
function buildJudgePrompt({ passages, draft } = {}) {
  const sources = asArray(passages).map((passage) => {
    const label = sourceLabel(passage) || 'source';
    const text = String(passage?.text == null ? '' : passage.text);
    return `[${label}]\n${text}`;
  }).join('\n\n');
  return `${JUDGE_INSTRUCTION}\n\n<SOURCES>\n${sources}\n</SOURCES>\n\n<DRAFT>\n${String(draft == null ? '' : draft)}\n</DRAFT>`;
}

/**
 * The first "{" to the last "}" is the JSON object; anything else about the reply is ignored.
 * Returns null when there is no object to read or it is not valid JSON -- the caller maps that to
 * `judge_unavailable` rather than guessing claims out of prose.
 */
function parseJudgeResult(text) {
  const body = typeof text === 'string' ? text : '';
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return null; // HANDLE: an unparseable reply is "the judge could not be read", never a throw.
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return { claims: asArray(parsed.claims), omitted: asArray(parsed.omitted) };
}

/**
 * A quote counts only when CODE finds it in the passages sent. Both sides are whitespace-
 * normalised; an empty quote is never verified.
 *
 * @returns {{verified: boolean, source: string}} the passage label that contains the quote, or ''
 */
function verifyQuote(quote, passages) {
  const needle = normaliseWhitespace(quote);
  if (!needle) return { verified: false, source: '' };
  for (const passage of asArray(passages)) {
    const haystack = normaliseWhitespace(passage?.text);
    if (haystack && haystack.includes(needle)) return { verified: true, source: sourceLabel(passage) };
  }
  return { verified: false, source: '' };
}

/** The closed code/severity a classified claim maps to. */
function codeForClaim(type, sourcesSay, quoteVerified) {
  if (type === 'contradicted') {
    // An unverified contradiction is its own advisory code: the judge named a conflict, but code did
    // not find the quote it cited, so the failure must not be reported as an absence problem.
    return quoteVerified
      ? { code: 'contradicted_by_source', severity: 'blocking' }
      : { code: 'contradiction_unverified', severity: 'advisory' };
  }
  if (type === 'absence') {
    if (sourcesSay === 'states_absence') return null; // a source that says so raises no finding
    if (sourcesSay === 'has_evidence' && quoteVerified) return { code: 'absence_contradicted', severity: 'blocking' };
    return { code: 'absence_unsupported', severity: 'advisory' };
  }
  return null; // REPORT: a claim type outside the two the instruction defines raises no finding.
}

/** One advisory finding per draft number that appears in no fetched passage. */
function quantityFindings(corpus, disputedClaims) {
  const notInSources = asArray(corpus?.quantities?.not_in_sources);
  return notInSources.map((number) => {
    const claim = String(number == null ? '' : number).trim();
    return {
      code: 'quantity_not_in_sources',
      severity: 'advisory',
      claim,
      quote: '',
      quote_verified: false,
      source: '',
      disputed: disputedClaims.has(normaliseClaim(claim)),
    };
  }).filter((finding) => finding.claim !== '');
}

/**
 * Map the judge's classification onto the four finding codes and two severities, turn the
 * corpus's own number check into advisory findings, map the caller's `disputed` list onto findings by
 * EXACT normalised claim text, and build the coverage envelope. `judge` may be null (the judge did
 * not run or could not be read) -- the number findings are still returned.
 *
 * The returned `status` is `ran`; memory/source-check-run.js replaces it when the pipeline stopped
 * for a reason the judge never saw.
 */
function composeEvidence({ judge, corpus, disputed } = {}) {
  const passages = asArray(corpus?.passages);
  const disputedClaims = new Set(
    asArray(disputed).map((entry) => normaliseClaim(entry?.claim)).filter((claim) => claim !== ''),
  );

  const findings = [];
  for (const raw of asArray(judge?.claims)) {
    const claim = normaliseWhitespace(raw?.text);
    // A finding with no claim text can never be matched at the gate (the substring test would
    // match everything), so it is dropped rather than emitted.
    if (!claim) continue;
    const type = String(raw?.type == null ? '' : raw.type);
    const sourcesSay = String(raw?.sources_say == null ? '' : raw.sources_say);
    const { verified, source } = verifyQuote(raw?.quote, passages);
    const mapped = codeForClaim(type, sourcesSay, verified);
    if (!mapped) continue;
    findings.push({
      code: mapped.code,
      severity: mapped.severity,
      claim,
      quote: String(raw?.quote == null ? '' : raw.quote),
      quote_verified: verified,
      source,
      disputed: disputedClaims.has(normaliseClaim(claim)),
    });
  }
  findings.push(...quantityFindings(corpus, disputedClaims));

  // The unused-facts list is advisory and never blocks; an entry code cannot confirm is dropped.
  const unused = [];
  for (const raw of asArray(judge?.omitted)) {
    if (unused.length >= MAX_UNUSED_FACTS) break;
    const { verified, source } = verifyQuote(raw?.quote, passages);
    if (!verified) continue;
    unused.push({ quote: String(raw?.quote == null ? '' : raw.quote), source });
  }

  const stats = corpus?.stats && typeof corpus.stats === 'object' ? corpus.stats : {};
  const gapCodes = [];
  for (const gap of asArray(corpus?.gaps)) {
    const code = gap && typeof gap === 'object' ? gap.code : null;
    // The gap vocabulary is closed (lib/linked-coverage.js GAP_CODES): an unknown code is not
    // representable in the envelope, and adding one here would be a second vocabulary.
    if (typeof code !== 'string' || !GAP_CODE_SET.has(code)) continue;
    gapCodes.push({
      code,
      detail: typeof gap.detail === 'string' && gap.detail ? gap.detail : GENERIC_GAP_DETAIL,
      next: null,
    });
  }
  for (const member of asArray(corpus?.remote)) {
    // The route spells these camelCase (`ctmSessionId`/`machineId`); a client or an older build
    // may hand them over snake_case. Accept both, so a remote gap is never reported as "unknown".
    const id = normaliseWhitespace(member?.ctm_session_id ?? member?.ctmSessionId) || 'unknown';
    // The machine is named by its label, never by its bare id.
    const machine = _remoteMachineName(member);
    gapCodes.push({
      code: 'machine_not_searched',
      detail: `session ${id} runs on ${machine}; its transcripts were not read`,
      next: null,
    });
  }

  const evidence = {
    status: 'ran',
    // `reason` names the branch a non-`ran` status came from; a compared pass carries ''.
    reason: '',
    ok: !findings.some((finding) => finding.severity === 'blocking' && !finding.disputed),
    findings,
    unused_source_facts: unused,
    sources: {
      passages: passages.length,
      chars: passages.reduce((total, passage) => total + String(passage?.text == null ? '' : passage.text).length, 0),
      authored_excluded: Number.isSafeInteger(stats.authored_excluded) ? stats.authored_excluded : 0,
      files: Number.isSafeInteger(stats.files) ? stats.files : 0,
      bytes: Number.isSafeInteger(stats.bytes) ? stats.bytes : 0,
    },
    coverage: buildCoverage({
      anchor: {
        kind: CORPUS_ANCHOR_KIND,
        id: normaliseWhitespace(corpus?.session_id) || 'session',
      },
      shape: COVERAGE_SHAPE,
      fetched: { count: passages.length },
      gaps: gapCodes,
    }),
  };
  return evidence;
}

// The statuses that are their own disclosure: nothing (or nothing readable) was compared, and the
// notice must say so even though there is no finding and no gap to carry it.
const SELF_REPORTING_STATUS = Object.freeze([
  'no_sources', 'corpus_unavailable', 'judge_unavailable', 'judge_timeout', 'skipped_budget',
]);

const STATUS_SENTENCE = Object.freeze({
  no_sources: 'The sources this session read share no terms with this draft, so the draft was compared with nothing.',
  corpus_unavailable: 'The sources this session read could not be fetched, so the draft was not compared with them.',
  judge_unavailable: 'The comparison pass did not run or could not be read, so only the deterministic number check ran.',
  judge_timeout: 'The comparison pass ran out of time, so only the deterministic number check ran.',
  // The caller's own deadline left too little for the comparison, so it was not started rather
  // than abandoned mid-read.
  skipped_budget: "The caller's deadline left no room for the source comparison, so it was not run.",
});

/**
 * What a blocking finding asks the caller to do. Appended to the notice ONLY when a
 * blocking finding is not disputed -- a disputed one is already answered by its `reason`.
 */
const BLOCKING_SENTENCE = 'A blocking finding names a sentence a source this session read contradicts: '
  + 'change the sentence, or re-run the check with `disputed` naming the claim and why the source '
  + 'does not contradict it. Publishing that sentence as the owner is held until then.';

/**
 * The one-paragraph notice. Non-empty when there is a finding, a coverage gap, or a status that
 * is itself the disclosure. It never quotes the draft, a claim or a source: it reports counts and
 * closed-vocabulary gap codes only (anti-goal: no source or draft text in a notice is fine to the
 * model, but keeping it text-free is what makes it safe to mirror into a log line).
 */
function evidenceNotice(evidence) {
  if (!evidence || typeof evidence !== 'object') return '';
  const findings = asArray(evidence.findings);
  const gaps = asArray(evidence.coverage?.gaps);
  const status = String(evidence.status == null ? '' : evidence.status);
  if (findings.length === 0 && gaps.length === 0 && !SELF_REPORTING_STATUS.includes(status)) return '';
  const blocking = findings.filter((finding) => finding.severity === 'blocking' && !finding.disputed).length;
  const parts = [];
  if (STATUS_SENTENCE[status]) parts.push(STATUS_SENTENCE[status]);
  parts.push(`Source check: ${findings.length} finding(s) (${blocking} blocking), ${gaps.length} coverage gap(s)`
    + `${gaps.length ? `: ${gaps.map((gap) => gap.code).join(', ')}` : ''}.`);
  // A blocking finding that is NOT disputed holds the sentence, so the notice says what to
  // do about it -- change it, or dispute it with a reason. Appears only in that case (a dispute, or
  // no blocking finding at all, leaves it out).
  if (blocking > 0) parts.push(BLOCKING_SENTENCE);
  parts.push('It compares the draft with what this session read and never proves the draft true; '
    + 'a source-stated fact you could not confirm stays attributed to its source.');
  return parts.join(' ');
}

module.exports = {
  JUDGE_DEADLINE_MS,
  PHASE_MIN_MS,
  JUDGE_INSTRUCTION,
  MAX_UNUSED_FACTS,
  buildJudgePrompt,
  parseJudgeResult,
  verifyQuote,
  composeEvidence,
  evidenceNotice,
  normaliseClaim,
};
