'use strict';

// The 1-in-EXPLORE_GRADE_EVERY spot-check grader
// for exploration hand-offs. A pinned grader model — the brain setting
// `helper_rules.grader_model`, seeded to the user's stated grader — reads the card (the brief the
// helper was given, the report it wrote, the tools it touched) against the rubric committed
// beside this file, and answers with one JSON object.
//
// Two properties are load-bearing:
//
//   1. NO FALLBACK. An unset pin or a failed call is a stored `{unavailable:true, error}` sample
//      that the rules exclude from the sufficient rate. A cheaper judge is never substituted,
//      because a cheaper judge's verdicts would silently move the cell's thresholds.
//   2. NEVER THROWS. The caller (lib/helper-rules/lead-call-hook.js) runs on the lead's tool-call
//      path and only ever fire-and-forgets this; every failure has to come back as a value.
//
// The reply is parsed field by field with a regex, never JSON.parse'd whole: a grader that wraps
// its answer in prose (or in a fenced block) still yields its verdict, while a reply that never
// states `sufficient` and `coverage` is `grade_unparsed` rather than a fabricated label.
//
// Three hardenings, none of which relaxes the pin.
//   * the card's report TEXT is read HERE from `report_path` / `last_message_path` (the hook has
//     no fs access, and the no-id wait never carried a report), so the grader sees the real report;
//   * a reply wrapped in one Markdown fence is unwrapped before the field regexes run;
//   * an unparsed first reply earns ONE re-ask of the same pinned model with the parse error
//     appended, and a second failure stores the raw reply so the failure is visible on the panel.
// A cheaper judge is still never substituted.
//
// The budget, and the truth of a cut-off reply.
//   * the output ceiling is the role API's own MAX_COMPLETION_TOKENS, not a hand-picked number
//     and no thinking/effort knob is configured;
//   * a `max_tokens` stop is `grade_truncated`: the text is cut off, so it is never parsed and
//     never re-asked;
//   * an empty reply is `grade_empty` and earns NO re-ask, so an empty assistant turn can never
//     reach the provider guard;
//   * every unavailable sample carries the stop reason, and the call carries the explore row's
//     worker id as `sessionId` so grader spend joins the cell.
//
// The input budget: the grader was grading its own clipping. The card kept the
// HEAD of the report only, 8,000 chars, while 51% of Claude-helper reports ran past that (avg
// 9,582, max ~17k): every "insufficient" on that cell was a 10k-17k report whose `why` said the
// report "cuts off" -- the harness's cut, counted against the worker, feeding the cell's
// sufficient rate. Four rules now hold:
//   * a report of realistic size (<= REPORT_MAX_CHARS) reaches the grader VERBATIM;
//   * a longer one keeps its head AND its tail around one explicit `[... N chars elided by the
//     harness ...]` marker, and the card says in one line that the gap is the harness's, so a
//     grader can never read it as the worker stopping mid-sentence;
//   * every grade records `report_chars`, `report_chars_shown` and `report_elided` in its
//     grade_json, so a census can separate clipped from unclipped verdicts;
//   * a tool log the harness never delivered (`toolLog` null: CTM answers `tool_counts: null`
//     once the worker's in-memory observer is gone) is named as unavailable on the card, never
//     rendered as an empty list a grader reads as "the worker used no tools".

const fs = require('node:fs');
const path = require('node:path');

const EXPLORE_GRADE_EVERY = 5; // One in five completed hand-offs per cell
const GRADE_TASK = 'explore-handoff-grade';
const GRADE_TIMEOUT_MS = 120000;
// The card's input budget. The pinned grader is a large-context model and 32k
// chars is ~8k tokens, so the whole card fits with room. The shares are fixed so no section can
// crowd out another:
//   BRIEF_MAX_CHARS   the brief's share (four short fields by contract);
//   REPORT_MAX_CHARS  the report's share -- a 20k-char report (the measured maximum is ~17k) is
//                     passed intact; only a longer one is elided, head AND tail kept;
//   the remainder (CARD_MAX_CHARS minus the two shares, 4k) holds the headers, the elision note
//   and the tool lines (one short `name count` line per tool).
const CARD_MAX_CHARS = 32000;
const BRIEF_MAX_CHARS = 4000;
const REPORT_MAX_CHARS = 24000;
// Of the report text kept when it is elided, this share is its head and the rest its tail: the
// head carries the table the coverage question is about, the tail carries the summary / "not
// found" rows and shows the grader where the report actually ended.
const REPORT_HEAD_SHARE = 0.7;
// Chars reserved inside REPORT_MAX_CHARS for the elision marker (its digits vary with N).
const ELISION_MARKER_RESERVE = 80;
const RAW_MAX_CHARS = 2048; // How much of an unparsed reply the stored sample keeps
const DEFAULT_GRADER_MODEL_KV = 'helper_rules.grader_model';

// The pilot's rubric, verbatim, committed next to this module.
const RUBRIC = fs.readFileSync(path.join(__dirname, 'explore-rubric.md'), 'utf8');

// --- the DELEGATE calibration card ---
//
// The DELEGATE calibration card. Same mechanism as the explore card above (a pinned judge, no
// fallback, never throws, one re-ask on an unparsed reply), one different question: did the
// worker's report and diff complete the brief as specified, without the lead having to redo it?
// The verdict is CALIBRATION ONLY: it is stored on the row and reported as agreement with the
// observable label — no cell state and no router input ever reads it.
const DELEGATE_GRADE_TASK = 'delegate-outcome-grade';
const DELEGATE_RUBRIC = fs.readFileSync(path.join(__dirname, 'delegate-rubric.md'), 'utf8');
// The cross-family pin. Seeded '' by brain/helper-rules-schema.js; an empty alt for a
// same-family worker is a SKIP, recorded as `grade_skipped_same_family`, never a cheaper judge.
const DELEGATE_MODEL_ALT_KV = 'helper_rules.grader_model_alt';
const GRADE_SKIPPED_SAME_FAMILY = 'grade_skipped_same_family';
// The delegate card's own report fitting: over the budget the head keeps two thirds and the tail
// the rest, around one marker — a long report's closing rows still reach the judge even though the
// explore-era card kept only a head.
const DELEGATE_REPORT_HEAD_SHARE = 2 / 3;
const DELEGATE_ELISION_MARKER_RESERVE = 32;

// The delegate reply's three fields. `sufficient` is required (a verdict without it is not a
// verdict); `why` and `confidence` are the calibration's own vocabulary and read as absent when
// the judge does not state them.
const DELEGATE_FIELD_PATTERNS = Object.freeze({
  sufficient: /"sufficient"\s*:\s*(true|false)/,
  why: /"why"\s*:\s*"([^"]{0,200})"/,
  confidence: /"confidence"\s*:\s*"(low|medium|high)"/,
});
const DELEGATE_REQUIRED_FIELDS = Object.freeze(['sufficient']);

const FIELD_PATTERNS = Object.freeze({
  sufficient: /"sufficient"\s*:\s*(true|false)/,
  coverage: /"coverage"\s*:\s*"(all|most|little)"/,
  inaccuracies: /"inaccuracies"\s*:\s*(\d+)/,
  why: /"why"\s*:\s*"([^"]{0,300})"/,
});

// A verdict without these two is not a verdict: the parse error names the missing ones.
const REQUIRED_FIELDS = Object.freeze(['sufficient', 'coverage']);

// One opening Markdown fence — ``` optionally followed by a language word (`json`) — plus its
// line break; and the matching closing fence at the end of the text. The language word is a word,
// never free text, so a single-line ```json {...}``` reply is left to the field regexes untouched.
const OPEN_FENCE = /^\s*```[ \t]*[A-Za-z0-9_+-]*[ \t]*(?:\r?\n|$)/;
const CLOSE_FENCE = /\r?\n[ \t]*```[ \t]*\s*$/;

function _str(value) {
  return typeof value === 'string' ? value : '';
}

function _errorCode(err) {
  return String((err && (err.code || err.message)) || 'grade_failed');
}

/**
 * The card as one text block: the brief, the report, then one `tool count` line per tool. The
 * brief keeps its head (BRIEF_MAX_CHARS); the report is passed intact up to REPORT_MAX_CHARS and
 * otherwise keeps head and tail around an explicit elision marker; the whole is
 * clipped to CARD_MAX_CHARS as a last guard.
 */
// Lead review: the hook (lib/helper-rules/lead-call-hook.js) has no fs access, so it
// parks the delegation's rendered_brief_path; the brief TEXT is read here, bounded, and a missing or
// unreadable file is an empty brief -- the grader then judges the report against nothing and says so.
function _briefText(source) {
  const direct = _str(source.brief);
  if (direct) return direct;
  const briefPath = _str(source.brief_path);
  if (!briefPath) return '';
  try {
    return fs.readFileSync(briefPath, 'utf8').slice(0, BRIEF_MAX_CHARS);
  } catch {
    // expected: the rendered brief was purged or never written -- the card carries no brief
    return '';
  }
}

/**
 * The report the grader judges. The hook has no fs access and the no-id wait never carried a
 * report, so the grader reads the card's paths itself: `report` (back-compat, an inline string),
 * else the file at `report_path`, else the worker's `last_message_path`. Missing, unreadable or
 * empty falls through to the next source; nothing readable is ''. The FULL text is returned here;
 * `_fitReport` applies the report's share of the card.
 */
function _fileText(filePath) {
  if (!filePath) return '';
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    // expected: the report (or last message) was purged or never written -- the card carries no report
    return '';
  }
}

function _reportText(source) {
  const direct = _str(source.report);
  if (direct) return direct;
  const fromReportPath = _fileText(_str(source.report_path));
  if (fromReportPath) return fromReportPath;
  return _fileText(_str(source.last_message_path));
}

/**
 * Fit the report to its share of the card. At or under REPORT_MAX_CHARS it is
 * returned verbatim. Over it, the head (REPORT_HEAD_SHARE of the kept text) and the tail are kept
 * around one `[... N chars elided by the harness ...]` marker, and the result is never longer than
 * REPORT_MAX_CHARS. The facts name what was shown so a census can tell clipped grades apart.
 * @returns {{ text:string, report_chars:number, report_chars_shown:number, report_elided:boolean }}
 */
function _fitReport(full) {
  const text = _str(full);
  if (text.length <= REPORT_MAX_CHARS) {
    return { text, report_chars: text.length, report_chars_shown: text.length, report_elided: false };
  }
  const kept = REPORT_MAX_CHARS - ELISION_MARKER_RESERVE;
  const headChars = Math.ceil(kept * REPORT_HEAD_SHARE);
  const tailChars = kept - headChars;
  const elided = text.length - headChars - tailChars;
  const marker = `\n[... ${elided} chars elided by the harness ...]\n`;
  return {
    text: `${text.slice(0, headChars)}${marker}${text.slice(text.length - tailChars)}`,
    report_chars: text.length,
    report_chars_shown: headChars + tailChars,
    report_elided: true,
  };
}

// The one line that tells the grader an elision is the harness's cut, not the worker's report
// ending early -- the misreading the 8k head-only card produced on every long report.
function _elisionNote(fit) {
  if (!fit.report_elided) return null;
  return `(Harness note: this report is ${fit.report_chars} chars and ${fit.report_chars_shown} are shown; the middle `
    + 'was elided by the harness at the "[... N chars elided by the harness ...]" marker. The worker\'s report '
    + 'was NOT truncated or cut off: do not count the gap against coverage or sufficiency.)';
}

// The tool section. `toolLog` null (or not an array) is a log the harness never delivered -- CTM
// answers `tool_counts: null` once the worker's in-memory observer is gone (a restart, a retired
// session) -- and is named as such, so a grader cannot read it as "no tools used". An empty
// array is a log that was delivered and is empty.
const TOOLS_HEADER = '## Tools used (tool name and call count; the harness records no paths)';
const TOOLS_UNAVAILABLE_LINE = '(tool log unavailable for this hand-off: the harness delivered no per-tool counts. '
  + 'Do not read this as the worker using no tools, and do not count its citations as unsupported for that reason.)';
const TOOLS_NONE_LINE = '(no tool calls recorded)';

function _toolLines(toolLog) {
  if (!Array.isArray(toolLog)) return TOOLS_UNAVAILABLE_LINE;
  const lines = toolLog
    .map((entry) => `${_str(entry && entry.tool)} ${_str(entry && entry.path)}`.trim())
    .filter(Boolean);
  return lines.length ? lines.join('\n') : TOOLS_NONE_LINE;
}

/**
 * @returns {{ text:string, facts:{ report_chars:number, report_chars_shown:number, report_elided:boolean } }}
 */
function _buildCard(card) {
  const source = card && typeof card === 'object' ? card : {};
  const fit = _fitReport(_reportText(source));
  const note = _elisionNote(fit);
  // Each section keeps its own share, so a long brief can never push the report off the card.
  const text = [
    '## Brief',
    _briefText(source).slice(0, BRIEF_MAX_CHARS),
    '',
    '## Report',
    ...(note ? [note] : []),
    fit.text,
    '',
    TOOLS_HEADER,
    _toolLines(source.toolLog),
  ].join('\n');
  return {
    text: text.slice(0, CARD_MAX_CHARS),
    facts: { report_chars: fit.report_chars, report_chars_shown: fit.report_chars_shown, report_elided: fit.report_elided },
  };
}

/**
 * The report text UNCLIPPED, so the delegate card can fit head and tail itself. Same three
 * sources and the same silent-empty contract as `_reportText`; only the head-only
 * `REPORT_MAX_CHARS` slice is left off (that slice belongs to `gradeHandoff` and is untouched).
 */
function _fullFileText(filePath) {
  if (!filePath) return '';
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    // expected: the report (or last message) was purged or never written -- the card carries no report
    return '';
  }
}

function _fullReportText(source) {
  const direct = _str(source.report);
  if (direct) return direct;
  const fromReportPath = _fullFileText(_str(source.report_path));
  if (fromReportPath) return fromReportPath;
  return _fullFileText(_str(source.last_message_path));
}

/**
 * Fit the delegate card's report to `max`. At or under the budget
 * the text is returned verbatim; over it the head keeps DELEGATE_REPORT_HEAD_SHARE (two thirds) and
 * the tail the rest, around one `…[elided N chars]…` marker, so the report's closing rows (the
 * "what I did not do / unresolved concerns" lines the rubric asks about) still reach the judge
 * instead of being cut off the end. Used ONLY by the delegate card; `gradeHandoff`'s own clipping
 * lines are deliberately untouched so a head/tail `_fitReport` merge stays mechanical.
 */
function _fitDelegateReport(text, max) {
  const source = _str(text);
  const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : 0;
  if (cap <= 0 || source.length <= cap) return source;
  const kept = Math.max(0, cap - DELEGATE_ELISION_MARKER_RESERVE);
  const headChars = Math.ceil(kept * DELEGATE_REPORT_HEAD_SHARE);
  const tailChars = kept - headChars;
  const elided = source.length - headChars - tailChars;
  return `${source.slice(0, headChars)}\n…[elided ${elided} chars]…\n${source.slice(source.length - tailChars)}`;
}

/**
 * The delegate card — the brief the worker was handed, its report (head AND tail within the
 * card budget), how many paths it touched, the observable label the grade is calibrated against,
 * the facts behind that label, and the tools it used. Built inside CARD_MAX_CHARS by construction:
 * the report gets whatever the fixed sections leave.
 */
function _delegateCardText(card) {
  const source = card && typeof card === 'object' ? card : {};
  const facts = source.facts && typeof source.facts === 'object' ? source.facts : {};
  // `toolLog` is the card's name here (the explore card's); `tool_log` is accepted too. A log
  // that is not an array was never delivered (CTM answers `tool_counts: null` once the worker's
  // in-memory observer is gone) and is named unavailable — the same line the explore card renders —
  // instead of looking like a worker that used no tools.
  const toolLog = Array.isArray(source.toolLog) ? source.toolLog : (Array.isArray(source.tool_log) ? source.tool_log : null);
  const toolLines = toolLog === null
    ? TOOLS_UNAVAILABLE_LINE
    : (toolLog
      .map((entry) => `${_str(entry && entry.tool)} ${_str(entry && entry.path)}`.trim())
      .filter(Boolean)
      .join('\n') || TOOLS_NONE_LINE);
  const show = (value, empty) => (value == null || value === '' ? empty : String(value));
  const tail = [
    '## Worker outcome (the label this grade is calibrated against)',
    `label: ${_str(source.label) || 'unmeasured'}`,
    `touched_paths_n: ${show(source.touched_paths_n, 'unknown')}`,
    `terminal_status: ${show(facts.terminal_status, 'unknown')}`,
    `generation: ${show(facts.generation, 'unknown')}`,
    `lead_edits_overlap_n: ${show(facts.lead_edits_overlap_n, 'unknown')}`,
    `landing: ${facts.landing == null ? 'none' : JSON.stringify(facts.landing)}`,
    '',
    '## Tools used',
    toolLines,
  ].join('\n');
  const head = '## Brief\n';
  const brief = _briefText(source).slice(0, BRIEF_MAX_CHARS);
  const reportHeader = '\n\n## Report\n';
  const reportBudget = Math.max(0, CARD_MAX_CHARS - head.length - brief.length - reportHeader.length - tail.length - 4);
  return `${head}${brief}${reportHeader}${_fitDelegateReport(_fullReportText(source), reportBudget)}\n\n${tail}`;
}

function _replyText(reply) {
  if (typeof reply === 'string') return reply;
  return _str(reply && reply.content);
}

/** `completeForRole` carries the provider's stop reason; a reply without one has none. */
function _stopReasonOf(reply) {
  return _str(reply && reply.stopReason) || null;
}

/**
 * A grader that wraps its JSON in one Markdown fence still yields its verdict. Only a fence
 * the reply STARTS with is stripped, and only its matching close — prose around the block is left
 * to the field regexes exactly as before.
 */
function _stripFence(text) {
  const open = OPEN_FENCE.exec(text);
  if (!open) return text;
  return text.slice(open[0].length).replace(CLOSE_FENCE, '');
}

/** Parse one reply. `sufficient` and `coverage` are required; an unstated count/why reads as 0/' '. */
function _parseReply(reply) {
  const text = _stripFence(_replyText(reply));
  const matched = {};
  for (const name of REQUIRED_FIELDS) matched[name] = FIELD_PATTERNS[name].exec(text);
  const missing = REQUIRED_FIELDS.filter((name) => !matched[name]);
  if (missing.length) return { ok: false, error: 'grade_unparsed', missing };
  const inaccuracies = FIELD_PATTERNS.inaccuracies.exec(text);
  const why = FIELD_PATTERNS.why.exec(text);
  return {
    ok: true,
    sufficient: matched.sufficient[1] === 'true',
    coverage: matched.coverage[1],
    // A field the grader did not state: 0 wrong claims, no reason given.
    inaccuracies: inaccuracies ? Number.parseInt(inaccuracies[1], 10) : 0,
    why: why ? why[1].trim() : '',
  };
}

/**
 * The delegate reply's verdict. Same one-fence strip and same field-regex style as
 * `_parseReply`; `sufficient` is the required field (the delegate rubric asks one question), and an
 * unstated `why`/`confidence` reads as absent rather than fabricated.
 */
function _parseDelegateReply(reply) {
  const text = _stripFence(_replyText(reply));
  const matched = {};
  for (const name of DELEGATE_REQUIRED_FIELDS) matched[name] = DELEGATE_FIELD_PATTERNS[name].exec(text);
  const missing = DELEGATE_REQUIRED_FIELDS.filter((name) => !matched[name]);
  if (missing.length) return { ok: false, error: 'grade_unparsed', missing };
  const why = DELEGATE_FIELD_PATTERNS.why.exec(text);
  const confidence = DELEGATE_FIELD_PATTERNS.confidence.exec(text);
  return {
    ok: true,
    sufficient: matched.sufficient[1] === 'true',
    why: why ? why[1].trim() : '',
    confidence: confidence ? confidence[1] : null,
  };
}

/**
 * The shared grader call behind `gradeHandoff` and `gradeDelegate`: one pinned model, one rubric,
 * one card, the stop-reason / empty / single-re-ask rules. `spec` names the task, the
 * rubric and the card/parse pair, so the two cards differ only in their question. Never throws;
 * returns { ok:false, error } on any failure.
 * @param {string} cardText   the already-built card (`_buildCard(...).text` or `_delegateCardText(card)`)
 * @param {{ completeForRole: Function, graderModel: string, brain?: object, sessionId?: string|null, escalated?: boolean }} deps
 * @param {{ task: string, rubric: string, parse: Function }} spec
 */
async function _askGrader(cardText, deps, spec) {
  // The grader's output budget IS the role API's ceiling. The pinned judge always
  // thinks, and thinking counts inside max_tokens, so the old 400 was consumed before the verdict
  // was written (14/19 live calls stopped on `max_tokens`). Billing is per token used, so the
  // higher ceiling costs only what the judge actually thinks. Required here, not at module top:
  // lib/ holds no load-time reference into llm/ (lead-call-hook.js's lazy-seam rule).
  const { MAX_COMPLETION_TOKENS } = require('../../llm/model-roles');
  const graderModel = _str(deps && deps.graderModel).trim();
  // An unset pin is not a reason to grade with something else: the sample is unavailable.
  if (!graderModel) return { ok: false, error: 'grader_model_unset' };
  const ask = {
    brain: deps.brain,
    task: spec.task,
    model: graderModel,
    system: spec.rubric,
    maxTokens: MAX_COMPLETION_TOKENS,
    timeoutMs: GRADE_TIMEOUT_MS,
    temperature: 0,
    // The graded row's worker id, so the grader's ledger row joins to the same cell the
    // watcher spend is keyed by. A caller with no identity keeps today's NULL.
    sessionId: deps.sessionId || null,
    // `escalated` rides the ledger row's metadata so the next tick's
    // `escalationsToday` counter can separate a capped abstain escalation from the 1-in-5 sample.
    metadata: { escalated: deps.escalated ? 1 : 0 },
  };
  const userMessage = { role: 'user', content: cardText };
  let reply;
  try {
    reply = await deps.completeForRole({ ...ask, messages: [userMessage] });
  } catch (err) {
    // REPORT: the caller stores this as an unavailable sample -- it is a value, never a throw.
    // A call that never answered has no reply to re-ask about, so this is not retried.
    return { ok: false, error: _errorCode(err) };
  }
  const firstStop = _stopReasonOf(reply);
  // A `max_tokens` stop is a cut-off reply, not a verdict -- the text ends mid-object, so
  // parsing it would fabricate a label and a re-ask at the same ceiling only truncates again.
  if (firstStop === 'max_tokens') {
    return { ok: false, error: 'grade_truncated', stop_reason: 'max_tokens', raw: _replyText(reply).slice(0, RAW_MAX_CHARS) };
  }
  const first = spec.parse(reply);
  if (first.ok) return first;
  const firstRaw = _replyText(reply);
  // An empty first reply earns NO re-ask. The retry re-sends the raw reply as the
  // assistant turn, and an empty one is rejected locally (MEMDA_EMPTY_PROVIDER_MESSAGES) before
  // any network call -- so the sample is stored as empty, with the stop reason that explains it.
  if (!firstRaw.trim()) return { ok: false, error: 'grade_empty', stop_reason: firstStop };
  let raw = firstRaw;
  let stopReason = firstStop;
  try {
    // ONE bounded retry, the SAME pinned model and parameters, with the raw reply and the
    // parse error on the wire (the MLflow "single retry with a tightened prompt" form).
    const retried = await deps.completeForRole({
      ...ask,
      messages: [
        userMessage,
        { role: 'assistant', content: firstRaw },
        { role: 'user', content: `Reply with the JSON object only. Parse error: missing ${first.missing.join(', ')}` },
      ],
    });
    const retryStop = _stopReasonOf(retried);
    if (retryStop === 'max_tokens') {
      return { ok: false, error: 'grade_truncated', stop_reason: 'max_tokens', raw: _replyText(retried).slice(0, RAW_MAX_CHARS) };
    }
    const parsed = spec.parse(retried);
    if (parsed.ok) return parsed;
    raw = _replyText(retried);
    stopReason = retryStop;
  } catch {
    // REPORT: the retry itself failed -- the sample is still stored as an unparsed grade, carrying
    // the first raw reply, so the failure is visible rather than a silent hole in the rate.
    raw = firstRaw;
    stopReason = firstStop;
  }
  return { ok: false, error: 'grade_unparsed', stop_reason: stopReason, raw: raw.slice(0, RAW_MAX_CHARS) };
}

/**
 * Grade one exploration hand-off. Never throws; returns { ok:false, error } on any failure, and
 * re-asks the same pinned model once when the first reply does not parse. A truncated reply
 * is its own outcome and is never parsed or re-asked.
 * Every result built from a card (every outcome but `grader_model_unset`) carries
 * the card's report facts -- `report_chars`, `report_chars_shown`, `report_elided` -- and
 * `gradeToJson` persists them, so a census can tell a verdict on an elided report from one on the
 * whole report.
 * @param {{ brief?:string, brief_path?:string, report?:string, report_path?:string, last_message_path?:string, toolLog:[{tool:string, path:string}]|null }} card   brief text (or read from brief_path) kept to BRIEF_MAX_CHARS; report text (or read from report_path/last_message_path) passed intact up to REPORT_MAX_CHARS, else head+tail elided; toolLog null = the harness delivered no tool log
 * @param {{ completeForRole: Function, graderModel: string, brain?: object, sessionId?: string|null, escalated?: boolean }} deps
 * @returns {Promise<({ ok:true, sufficient:boolean, coverage:'all'|'most'|'little', inaccuracies:number, why:string } | { ok:false, error:'grader_model_unset'|'grade_truncated'|'grade_empty'|'grade_unparsed'|string, stop_reason?:string|null, raw?:string }) & { report_chars?:number, report_chars_shown?:number, report_elided?:boolean }>}
 */
async function gradeHandoff(card, deps = {}) {
  const graderModel = _str(deps && deps.graderModel).trim();
  // An unset pin is not a reason to grade with something else: the sample is unavailable.
  if (!graderModel) return { ok: false, error: 'grader_model_unset' };
  const built = _buildCard(card);
  const result = await _askGrader(built.text, deps, { task: GRADE_TASK, rubric: RUBRIC, parse: _parseReply });
  return { ...result, ...built.facts };
}

/**
 * Grade one DELEGATE row against the delegate rubric — "did the
 * worker's report and diff complete the brief as specified, without needing the lead to redo it?".
 * Same pinned-model/no-fallback/never-throws contract as `gradeHandoff`; the caller stores the
 * verdict with `delegateGradeToJson`, where it is calibration data ONLY. Nothing reads it back
 * into a cell state or a routing decision.
 * @param {{ brief?:string, brief_path?:string, report?:string, report_path?:string, last_message_path?:string, touched_paths_n?:number|null, toolLog?:Array<{tool:string,path:string}>, label?:string, facts?:object }} card
 * @param {{ completeForRole: Function, graderModel: string, brain?: object, sessionId?: string|null, escalated?: boolean }} deps
 * @returns {Promise<{ ok:true, sufficient:boolean, why:string, confidence:'low'|'medium'|'high'|null } | { ok:false, error:string, stop_reason?:string|null, raw?:string }>}
 */
async function gradeDelegate(card, deps = {}) {
  return _askGrader(_delegateCardText(card), deps, { task: DELEGATE_GRADE_TASK, rubric: DELEGATE_RUBRIC, parse: _parseDelegateReply });
}

/** Every EXPLORE_GRADE_EVERY-th completed hand-off of a cell (its `helper_outcomes.seq`). */
function shouldGrade(seq) {
  return Number.isInteger(seq) && seq > 0 && seq % EXPLORE_GRADE_EVERY === 0;
}

/**
 * The persisted `helper_outcomes.grade_json` value: the four verdict fields, or `unavailable`.
 * An unparsed sample keeps the raw reply (≤ RAW_MAX_CHARS) so the panel can show WHY it
 * failed instead of an empty cell. The stop reason is kept too (`max_tokens` reads as
 * "budget", `end_turn` with no text as "the judge said nothing"), when the reply had one.
 * The card's report facts (`report_chars`, `report_chars_shown`, `report_elided`)
 * ride along on every sample that carries them, verdict or not, so a census can separate grades
 * on an elided report from grades on the whole report. A result without them (a bare failure
 * built before any card) stores none.
 */
function _reportFacts(result) {
  if (!result || !Number.isInteger(result.report_chars)) return {};
  return {
    report_chars: result.report_chars,
    report_chars_shown: Number.isInteger(result.report_chars_shown) ? result.report_chars_shown : result.report_chars,
    report_elided: result.report_elided === true,
  };
}

function gradeToJson(result) {
  if (!result || result.ok !== true) {
    const json = { unavailable: true, error: _str(result && result.error) || 'grade_failed' };
    const stopReason = _str(result && result.stop_reason);
    if (stopReason) json.stop_reason = stopReason;
    const raw = _str(result && result.raw);
    if (raw) json.raw = raw.slice(0, RAW_MAX_CHARS);
    return { ...json, ..._reportFacts(result) };
  }
  return {
    sufficient: result.sufficient === true,
    coverage: result.coverage,
    inaccuracies: Number.isInteger(result.inaccuracies) ? result.inaccuracies : 0,
    why: _str(result.why),
    ..._reportFacts(result),
  };
}

/** The pinned grader model from kv_store; missing (or unreadable) is '' -> `grader_model_unset`. */
function readGraderModel(db) {
  if (!db || typeof db.prepare !== 'function') return '';
  try {
    const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(DEFAULT_GRADER_MODEL_KV);
    return _str(row && row.value).trim();
  } catch {
    // expected: kv_store is absent on a bare handle -- an unreadable pin reads as unset
    return '';
  }
}

/** The cross-family pin, same kv read and the same silent-empty contract as the primary. */
function readGraderModelAlt(db) {
  if (!db || typeof db.prepare !== 'function') return '';
  try {
    const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(DELEGATE_MODEL_ALT_KV);
    return _str(row && row.value).trim();
  } catch {
    // expected: kv_store is absent on a bare handle -- an unreadable pin reads as unset
    return '';
  }
}

/**
 * Fallback only: the maker prefix before the first '-' (a `<maker>-<tier>-<n>` id reads
 * as `<maker>`). The real comparison is the repo's model-identity grammar (llm/model-id-grammar.js
 * `parseModelId`, whose `identity.family` the identity map itself is built from); callers inject it
 * as `identityFamilyOf`, and this is used only when they do not.
 */
function _makerPrefixFamily(modelId) {
  const id = _str(modelId).trim().toLowerCase();
  if (!id) return '';
  return id.split('-')[0];
}

/**
 * Which judge grades this worker's row.
 *
 * A same-family judge grading its own family's work is the thing the calibration must not do, so
 * the ALT pin takes over; with no alt pin the row is SKIPPED and recorded as
 * `grade_skipped_same_family` -- never silently graded by the same family, never graded by an
 * unpinned fallback.
 * @param {{ db: object, workerModel?: string|null, identityFamilyOf?: Function }} args
 * @returns {{ model: string|null, skipped: string|null }}
 */
function graderForWorker({ db, workerModel, identityFamilyOf } = {}) {
  const primary = readGraderModel(db);
  const familyOf = typeof identityFamilyOf === 'function' ? identityFamilyOf : _makerPrefixFamily;
  const workerFamily = _str(familyOf(workerModel)).trim().toLowerCase();
  const primaryFamily = primary ? _str(familyOf(primary)).trim().toLowerCase() : '';
  if (!workerFamily || !primaryFamily || workerFamily !== primaryFamily) {
    return { model: primary || null, skipped: null };
  }
  const alt = readGraderModelAlt(db);
  if (!alt) return { model: null, skipped: GRADE_SKIPPED_SAME_FAMILY };
  return { model: alt, skipped: null };
}

/**
 * The persisted `helper_outcomes.grade_json` value for a DELEGATE row -- the verdict, plus
 * the calibration's own bookkeeping: the observable label it was taken against, whether the two
 * AGREE (`sufficient === (label is accepted; landed === 1 counts as accepted)`), which judge
 * answered, and the skip reason when the sample was skipped. `agrees: null` means "no verdict, so
 * no agreement to compute" and is excluded from the rate; an unavailable sample is never agreeing
 * by accident.
 */
function delegateGradeToJson(result, meta = {}) {
  const label = _str(meta.label) || null;
  const landed = meta.landed == null || meta.landed === '' ? null : Number(meta.landed);
  const graderModel = _str(meta.graderModel).trim() || null;
  const skipped = _str(meta.skipped) || null;
  const base = { kind: 'delegate', label_at_grade: label, grader_model: graderModel, skipped };
  // 0 = the 1-in-5 sample, 1 = an abstain escalation. Omitted entirely when the
  // caller did not say (a legacy stored sample), so the field is never fabricated.
  if (meta.escalated === 0 || meta.escalated === 1) base.escalated = meta.escalated;
  if (!result || result.ok !== true) {
    const json = { unavailable: true, error: _str(result && result.error) || 'grade_failed', ...base, agrees: null };
    const stopReason = _str(result && result.stop_reason);
    if (stopReason) json.stop_reason = stopReason;
    const raw = _str(result && result.raw);
    if (raw) json.raw = raw.slice(0, RAW_MAX_CHARS);
    return json;
  }
  // `label ∈ {accepted}`, with a landed row counting as accepted whatever its late label says.
  const accepted = label === 'accepted' || landed === 1;
  return {
    sufficient: result.sufficient === true,
    why: _str(result.why),
    confidence: _str(result.confidence) || null,
    ...base,
    agrees: (result.sufficient === true) === accepted,
  };
}

module.exports = {
  BRIEF_MAX_CHARS,
  CARD_MAX_CHARS,
  DEFAULT_GRADER_MODEL_KV,
  DELEGATE_GRADE_TASK,
  DELEGATE_MODEL_ALT_KV,
  DELEGATE_RUBRIC,
  EXPLORE_GRADE_EVERY,
  GRADE_SKIPPED_SAME_FAMILY,
  GRADE_TASK,
  GRADE_TIMEOUT_MS,
  RAW_MAX_CHARS,
  REPORT_MAX_CHARS,
  RUBRIC,
  TOOLS_NONE_LINE,
  TOOLS_UNAVAILABLE_LINE,
  _fitDelegateReport,
  delegateGradeToJson,
  gradeDelegate,
  gradeHandoff,
  gradeToJson,
  graderForWorker,
  readGraderModel,
  readGraderModelAlt,
  shouldGrade,
};
