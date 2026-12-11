'use strict';

// The FRESH-BRIEF BUILDER. When a deepseek-led lane is rejected twice by the final reviewer, CTM starts
// a fresh strong-model worker from a brief that is DERIVED from stored data — no model call writes it.
// This module is that builder: a PURE function (no fs, no child_process, no database, no clock) so
// its output is a table, not an integration, and its bytes are reproducible. It reads exactly TWO
// environment switches, both through their registered readers: CTM_WORK_LEDGER contract lines and
// CTM_NOTE_TEST_PRECEDENCE fixer sentences. With both flags off the output is byte-for-byte the
// earlier brief.
//
// ORDERING: the rendered prompt is tiered static < task < turn so the cacheable prefix is
// stable and only the tail moves per round. `layered` below is the shared helper.

// ---------------------------------------------------------------------------------------------
// The shared `layered`, re-exported below so this module's tier-order
// test keeps its import path. Tiers, in the only order a prompt may present them:
//   'static' — identical for every launch of the role (rules, templates)
//   'task'   — identical for every turn of one worker/lane (scope, criteria, paths)
//   'turn'   — changes per round/generation (head, diff, findings)
const { layered } = require('../prompt-layout');
// The four
// canonical lines go in the static job-rules tier, the ledger request + example in the static
// report tier. CTM_WORK_LEDGER off renders the pre-change brief byte-for-byte. The flag is read at
// CALL time through the one registered reader in ../lane-review/final-review-flag (a raw environment
// read is refused by tools/flag-lint.js).
const { WORK_LEDGER_D7_LINES, WORK_LEDGER_D7_LINE_E, WORK_LEDGER_D7_LINE_F, WORK_LEDGER_REQUEST_LINE, WORK_LEDGER_EXAMPLE } = require('@memda/shared/work-ledger');
const { workLedgerEnabled, testedNeedsReceiptEnabled, relatedSitesEnabled, noteTestPrecedenceEnabled } = require('../lane-review/final-review-flag');
// Line (f) asks the worker to call the
// related_sites tool, so it is rendered only when that tool will be mounted — the probe door's flag,
// read through its one registered reader (lib/lane-probe/flags.js; a raw env read is refused by
// tools/flag-lint.js). This module stays pure: the reader, not this file, owns the environment.
const { probeDoorEnabled } = require('../lane-probe/flags');
// The two
// FIXER sentences, ONE literal shared with final-review.js's correctionText/renderTakeoverHandoff.
const { NOTE_TEST_PRECEDENCE_LINES } = require('../lane-review/constants');

// ---------------------------------------------------------------------------------------------
// The brief is capped so a runaway ledger can never build an unbounded prompt.

/** The biggest fresh brief CTM will build; over this, look-out lines and nits are dropped. */
const FRESH_BRIEF_MAX_BYTES = 16000;
/** Per-finding text cap; a longer `text` is truncated and marked with an ellipsis. */
const FINDING_TEXT_MAX = 400;
/** The most open findings rendered at once (blocking first, then nits). */
const MAX_FINDINGS = 30;
/** The most commit subjects listed in the "attempts so far" look-out line. */
const MAX_COMMITS = 20;

/** A `fresh_brief_input` refusal, the one error this module raises. */
function badInput(message) {
  const error = new TypeError(message);
  error.code = 'fresh_brief_input';
  return error;
}

/** Truncate a finding's text to FINDING_TEXT_MAX characters, marking the cut with an ellipsis. */
function truncateText(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return text.length > FINDING_TEXT_MAX ? `${text.slice(0, FINDING_TEXT_MAX)}…` : text;
}

/**
 * The non-empty-string test used to decide whether a required field is present.
 * @param {*} value
 * @returns {boolean}
 */
function present(value) {
  return value !== null && value !== undefined && String(value).length > 0;
}

/**
 * Map ONE stored finding row to the builder's internal shape.
 *
 * FIELD MAPPING (the store's `laneReviewStore.findingsLedger` / `takeoverFields` row shape):
 *   id       <- row.id ?? row.findingId       (the ledger uses findingId; takeoverFields renames it id)
 *   severity <- row.severity                  ('blocking' | 'nit')
 *   status   <- row.status                    ('new'|'persisting'|'fixed'|'introduced_by_fix')
 *   round    <- row.round ?? row.roundFirstSeen (the ledger exposes roundFirstSeen)
 *   file     <- row.file ?? null
 *   line     <- row.line ?? null
 *   text     <- row.text ?? ''
 *   history  <- row.history (optional Array<{round:number,status:string}>; ABSENT on the real ledger)
 *
 * @param {object} row
 * @returns {{id:string, severity:string, status:string, round:(number|null), file:(string|null),
 *   line:(number|null), text:string, history:(Array<{round:number,status:string}>|undefined)}}
 */
function normaliseFinding(row) {
  const source = row || {};
  const round = source.round !== null && source.round !== undefined ? source.round : source.roundFirstSeen;
  const history = Array.isArray(source.history)
    ? source.history.map((entry) => ({
      round: entry && entry.round !== undefined ? Number(entry.round) : null,
      status: entry && entry.status !== undefined ? String(entry.status) : '',
    }))
    : undefined;
  return {
    id: present(source.id) ? String(source.id) : (present(source.findingId) ? String(source.findingId) : ''),
    severity: present(source.severity) ? String(source.severity) : '',
    status: present(source.status) ? String(source.status) : '',
    round: round === null || round === undefined || Number.isNaN(Number(round)) ? null : Number(round),
    file: source.file === null || source.file === undefined ? null : String(source.file),
    line: source.line === null || source.line === undefined ? null : Number(source.line),
    text: source.text === null || source.text === undefined ? '' : String(source.text),
    history,
  };
}

/** The round a finding was raised in: its first history entry, else its round/roundFirstSeen. */
function raisedRound(finding) {
  if (Array.isArray(finding.history) && finding.history.length) {
    const first = finding.history[0];
    if (first && first.round !== null && first.round !== undefined) return Number(first.round);
  }
  return finding.round;
}

/**
 * How many rounds a finding stayed open AFTER the round it was raised in.
 *
 * WITH `history`: the count of distinct rounds `> raisedRound` whose status is not 'fixed'.
 * WITHOUT `history` (the real `findingsLedger` collapses each id to its newest status and its
 * first-seen round — it carries no per-round history): a finding whose status is 'persisting' survived
 * exactly the one fix attempt that failed to clear it, so k = 1; every other status gives 0.
 *
 * @param {ReturnType<typeof normaliseFinding>} finding
 * @returns {number}
 */
function survivedRounds(finding) {
  const raised = raisedRound(finding);
  if (Array.isArray(finding.history) && finding.history.length) {
    const seen = new Set();
    for (const entry of finding.history) {
      if (entry.round === null || entry.round === undefined) continue;
      if (Number(entry.round) <= Number(raised)) continue;
      if (entry.status === 'fixed') continue;
      seen.add(Number(entry.round));
    }
    return seen.size;
  }
  return finding.status === 'persisting' ? 1 : 0;
}

/** Whether a finding's history shows it was still open in at least one round after it was raised. */
function survivedWithHistory(finding) {
  if (!Array.isArray(finding.history) || !finding.history.length) return false;
  return survivedRounds(finding) >= 1;
}

/**
 * The look-out points — what was already tried and what must not regress. Order:
 * survived-fix, introduced_by_fix, fixed-keep-fixed, commits, landing reds.
 *
 * @param {object} [a]
 * @param {Array<object>} [a.findings]   stored finding rows (see {@link normaliseFinding})
 * @param {string[]} [a.commitSubjects]  `git log --format=%s mergeBase..head`, oldest first
 * @param {string[]} [a.landingReds]     terminal-red landing job ids
 * @returns {string[]}
 */
function lookOutPoints(a) {
  const input = a || {};
  const findings = (Array.isArray(input.findings) ? input.findings : []).map(normaliseFinding);
  const commits = Array.isArray(input.commitSubjects) ? input.commitSubjects.filter((s) => s !== null && s !== undefined && String(s).length > 0) : [];
  const reds = Array.isArray(input.landingReds) ? input.landingReds.filter((s) => s !== null && s !== undefined && String(s).length > 0) : [];
  const lines = [];

  for (const finding of findings) {
    // First match wins: a finding fixed now is reported once, under "already fixed".
    if (finding.status !== 'fixed' && (survivedWithHistory(finding) || finding.status === 'persisting')) {
      lines.push(`${finding.id} survived ${survivedRounds(finding)} fix attempt(s): ${truncateText(finding.text)}`);
    }
  }
  for (const finding of findings) {
    if (finding.status === 'introduced_by_fix') {
      lines.push(`the round-${finding.round === null ? '' : finding.round} fix introduced ${finding.id}: ${truncateText(finding.text)}`);
    }
  }
  for (const finding of findings) {
    if (finding.status === 'fixed') {
      lines.push(`already fixed — keep it fixed: ${finding.id} ${truncateText(finding.text)}`);
    }
  }
  if (commits.length) {
    lines.push(`attempts so far (commits, oldest first): ${commits.slice(-MAX_COMMITS).join('; ')}`);
  }
  if (reds.length) {
    lines.push(`landing reds on this lane: ${reds.join(', ')}`);
  }
  return lines;
}

/** The `## Open review findings` body: one line per open finding, blocking first then nits, or '(none)'. */
function renderFindings(blocking, nits) {
  const line = (finding) => {
    const where = finding.file
      ? `${finding.file}${finding.line === null || finding.line === undefined ? '' : `:${finding.line}`}`
      : '';
    const head = where ? `- ${finding.id} [${finding.severity}] ${where}` : `- ${finding.id} [${finding.severity}]`;
    return `${head} — ${truncateText(finding.text)}`;
  };
  const rows = [...blocking, ...nits];
  return rows.length ? rows.map(line).join('\n') : '(none)';
}

const JOB_INTRO = 'You are taking over a lane\'s fix with a fresh context. A cheaper model wrote the '
  + 'change on this branch; the final reviewer requested changes twice. Fix the code yourself so the '
  + 'change is correct and meets the done criteria.';
const JOB_RULES = [
  'read the task, the diff and the findings',
  'check each finding against the code',
  'fix every blocking finding that is real',
  'fix a nit when it is cheap and clearly right',
  'if you judge a finding wrong, leave the code and say why',
  'make every done criterion hold',
  'add or update regression tests where a finding or a criterion calls for one',
  'regenerate checked-in generated output with the repo\'s own command, never by hand',
  'run the focused tests (`node --test <file>`) for every test file you or the draft touched and every lint the done criteria name',
  'leave your changes uncommitted (the lead commits)',
  'stay inside the files you own',
  'never start services, never use ports 3456 or 3457, never write to a database outside a test\'s temp dir',
];
const REPORT_TEXT = 'each finding with FIXED / NOT FIXED and why; each done criterion with how it is '
  + 'met; files changed; every test/lint command with its result.';
/** The job rule the two fixer sentences sit right after (`JOB_RULES` index above). */
const BLOCKING_RULE = 'fix every blocking finding that is real';

/**
 * The job-rules array, with the two fixer sentences inserted right
 * after the "fix every blocking finding" rule when CTM_NOTE_TEST_PRECEDENCE is on — the SAME bytes the
 * correction text and the takeover handoff carry (constants.js). Off, the array is exactly `rules`.
 * @param {string[]} rules the base rules (JOB_RULES, plus the lines when CTM_WORK_LEDGER is on)
 * @returns {string[]}
 */
function withNoteTestRules(rules) {
  if (!noteTestPrecedenceEnabled()) return rules;
  const at = rules.indexOf(BLOCKING_RULE) + 1;
  return [...rules.slice(0, at), ...NOTE_TEST_PRECEDENCE_LINES, ...rules.slice(at)];
}

/**
 * Build the fresh-takeover brief. Pure — no model call, no I/O.
 *
 * @param {object} a
 * @param {string} a.laneTitle
 * @param {string} a.contextMd        renderContext({scopeMd, doneCriteriaMd, note}) output (task tier)
 * @param {string[]} a.ownedPaths     cwd-relative files the worker may edit (task tier)
 * @param {{branch:string, mergeBase:string, head:string, diffPath:string}} a.state      (turn tier)
 * @param {Array<object>} a.findings  stored finding rows (see {@link normaliseFinding}) (turn tier)
 * @param {string[]} [a.commitSubjects]  `git log --format=%s mergeBase..head`, oldest first
 * @param {string[]} [a.landingReds]     terminal-red landing job ids
 * @param {string} a.trigger          'T4' | 'T7'
 * @returns {{text:string, bytes:number, truncated:boolean, lookOut:string[], openFindings:number}}
 * @throws {TypeError} code 'fresh_brief_input' when contextMd, state.head, state.diffPath or
 *   ownedPaths (a non-empty array) is missing.
 */
function buildFreshBrief(a) {
  const input = a || {};
  const state = input.state || {};
  if (!present(input.contextMd)) throw badInput('contextMd is required');
  if (!present(state.head)) throw badInput('state.head is required');
  if (!present(state.diffPath)) throw badInput('state.diffPath is required');
  if (!Array.isArray(input.ownedPaths) || input.ownedPaths.length === 0) throw badInput('ownedPaths must be a non-empty array');

  const laneTitle = input.laneTitle === null || input.laneTitle === undefined ? '' : String(input.laneTitle);
  const contextMd = String(input.contextMd);
  const ownedPaths = input.ownedPaths.map((p) => String(p));
  const findings = (Array.isArray(input.findings) ? input.findings : []).map(normaliseFinding);

  const open = findings.filter((finding) => finding.status !== 'fixed');
  const blocking = open.filter((finding) => finding.severity === 'blocking').slice(0, MAX_FINDINGS);
  let nits = open.filter((finding) => finding.severity !== 'blocking');
  nits = nits.slice(0, Math.max(0, MAX_FINDINGS - blocking.length));
  let lookOut = lookOutPoints({
    findings,
    commitSubjects: input.commitSubjects,
    landingReds: input.landingReds,
  });

  const ownedText = ownedPaths.map((p) => `- \`${p}\``).join('\n');
  const stateText = `Branch ${state.branch === null || state.branch === undefined ? '' : String(state.branch)}, `
    + `merge-base ${state.mergeBase === null || state.mergeBase === undefined ? '' : String(state.mergeBase)}, `
    + `head ${String(state.head)}. HEAD of this worktree is that head. `
    + `The full diff under review is at ${String(state.diffPath)}. `
    + `Trigger: ${input.trigger === null || input.trigger === undefined ? '' : String(input.trigger)}.`;

  // The flag is read once per call. On, the static tiers gain the four contract lines
  // (job rules) and the ledger request + example (report). Off, both render exactly as before.
  // With CTM_TESTED_NEEDS_RECEIPT also on, line (e) follows the four lines in JOB_RULES.
  // Line (f) rides right after line (e) (or right after line (d) when (e) is off) only when
  // the related_sites tool will be mounted (the related-sites flag AND the probe door).
  const workLedger = workLedgerEnabled();
  const lineF = relatedSitesEnabled() && probeDoorEnabled() ? [WORK_LEDGER_D7_LINE_F] : [];
  const jobRules = withNoteTestRules(workLedger ? [...JOB_RULES, ...WORK_LEDGER_D7_LINES, ...(testedNeedsReceiptEnabled() ? [WORK_LEDGER_D7_LINE_E] : []), ...lineF] : JOB_RULES);
  const reportText = workLedger ? `${REPORT_TEXT}\n\n${WORK_LEDGER_REQUEST_LINE}\n\n${WORK_LEDGER_EXAMPLE}` : REPORT_TEXT;

  const render = () => {
    const sections = [
      { tier: 'static', text: `# Fresh takeover — ${laneTitle}` },
      { tier: 'static', title: 'Your job', text: `${JOB_INTRO}\n\n${jobRules.map((rule) => `- ${rule}`).join('\n')}` },
      { tier: 'static', title: 'Report', text: reportText },
      { tier: 'task', title: 'Task and done criteria', text: contextMd },
      { tier: 'task', title: 'Files owned', text: ownedText },
      { tier: 'turn', title: 'Current state', text: stateText },
      { tier: 'turn', title: 'Open review findings', text: renderFindings(blocking, nits) },
    ];
    if (lookOut.length) {
      sections.push({ tier: 'turn', title: 'Look-out points', text: lookOut.map((line) => `- ${line}`).join('\n') });
    }
    return layered(sections);
  };

  let rendered = render();
  let truncated = Buffer.byteLength(rendered.text, 'utf8') > FRESH_BRIEF_MAX_BYTES;
  // Cap: drop look-out lines from the end, then nit findings from the end, re-rendering after
  // each drop. Blocking findings and the task tier are never dropped; with only blocking findings left
  // the brief renders anyway (each text is already capped at FINDING_TEXT_MAX).
  while (Buffer.byteLength(rendered.text, 'utf8') > FRESH_BRIEF_MAX_BYTES && (lookOut.length || nits.length)) {
    if (lookOut.length) lookOut = lookOut.slice(0, -1);
    else nits = nits.slice(0, -1);
    rendered = render();
  }

  return {
    text: rendered.text,
    bytes: Buffer.byteLength(rendered.text, 'utf8'),
    truncated,
    lookOut,
    openFindings: blocking.length + nits.length,
  };
}

// `layered` is re-exported for the tier-order assertions only (it is a shared
// module, lib/prompt-layout.js); callers of the brief itself need only buildFreshBrief.
module.exports = { buildFreshBrief, lookOutPoints, FRESH_BRIEF_MAX_BYTES, layered };
