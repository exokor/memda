'use strict';

// The review
// brief's ONLY renderer — a PURE string builder, no I/O, no clock, no DB. `checkpoint.js` writes its
// return value to `<cwd>/.ctm-checkpoint/<tree>.md` and hands the path to the review worker; nothing
// else in CTM composes this text, so the checklist the reviewer is held to has exactly one home.
//
// Where this brief's checklist differs from the standard template, this brief wins: the reviewer must check the numbered
// CHECKLIST below EXPLICITLY, and a miss is a `request_changes` finding. The standard template names the
// three questions only in prose; here they are numbered items a/b/c, each with what "checked" means.
//
// The verdict block is REQUIRED to carry `confidence` (0-100) and `findings` — the parser
// (checkpoint.js#parseCheckpointVerdict) refuses a block missing either, so the instruction and the
// refusal agree.
//
// EMBEDDED TEXT LIVES IN SIDE FILES, NEVER IN THE BRIEF. The staged diff, the plan,
// the lane scope and the lead note are all caller-supplied text, and the launch path
// (lib/session-create/worker-brief.js) parses the brief it is handed: a raw diff line such as
// ` node tests/deleted.test.js` reads as a runnable command whose argument is a DELETED path -> refused
// `brief_references_missing_paths`; a `{{name}}` token inside the diff, the plan or the lane scope reads
// as an unknown placeholder -> refused `brief_placeholder_unknown`; embedded prose can even trip
// `brief_report_path_conflict`. So `checkpoint.js` writes that text to the side files NEXT TO the brief
// (`<tree>.diff`, `<tree>.context.md`, `plan-<id>.plan.md`, `plan-<id>.context.md`) and these renderers
// only NAME those paths — in prose, with inline backticks — for the reviewer to read first. The brief
// itself is then CTM's own fixed text plus the `tree:`/`head:`/`round:` lines, and NO fence in it ever
// carries caller-supplied text.
//
// A `kind:'plan'` brief judges the PLAN against the lane's scope and asks the same three questions
// about the plan itself; it carries NO tree and NO diff (a plan settles `done` and writes no
// receipt). A `kind:'diff'` brief judges the staged change, names the tree/head, and points at the
// side files.

// The
// per-work-type checklist lines the FINAL brief appends. The list of valid work types is OWNED by
// lib/lane-review/review-level.js — imported here, never re-spelled, so the two cannot drift. A work
// type ABSENT from the table below (facts, design_doc, docs, ops, transform — "no lines of their
// own", they are L0 unless raised) renders no section. `renderDiffBrief`/`renderPlanBrief` are
// untouched: only `renderFinalBrief` reads this (the arm-B brief stays byte-for-byte — see the header).
const { WORK_TYPES } = require('../lane-review/review-level.js');
// The
// reviewer-facing conflict rule — the ONE literal, shared with nothing else here (the fixer sentences
// live in final-review.js/fresh-brief.js). Read at CALL time through the flag reader, never memoized.
const { REVIEW_CONFLICT_RULE_LINE } = require('../lane-review/constants');
const { noteTestPrecedenceEnabled } = require('../lane-review/final-review-flag');

/** "bugfix / feature": the SAME four lines, shared by reference so they cannot drift apart. */
const CODE_LINES = Object.freeze([
  'Each done criterion is shown met.',
  'Sibling sites of the same pattern are covered.',
  'Callers of every changed export still pass.',
  'No case is partially covered.',
]);

/** The table: work type → one bullet per line, wording fixed by the plan. */
const WORK_TYPE_LINES = Object.freeze({
  burndown: Object.freeze([
    'For each migrated site, name the runtime behaviour the recipe adds or removes (rate limits, ordering, error disposition).',
    'The baseline only shrinks, in an isolated commit.',
  ]),
  test_fix: Object.freeze([
    'No assertion weakened, no skip and no timeout raise without a stated cause.',
    'Show the failing run before and the passing run after.',
  ]),
  bugfix: CODE_LINES,
  feature: CODE_LINES,
  tooling: Object.freeze([
    'Run the merge-base matcher and the head matcher over every tracked file they scan; list each changed result.',
    'A lost result the scope does not ask to drop is blocking.',
  ]),
  owner_text: Object.freeze([
    'A dev-instance screenshot at phone and desktop width is attached.',
    'memda_writing_check passes on the new copy.',
  ]),
});

/** At most this many changed paths are named in the raise line. */
const RAISED_BY_CAP = 20;
/** The bugfix/feature lines a RAISED lane gets when its work type has none of its own. */
const RAISED_FALLBACK_LINES = CODE_LINES;

// The two
// final-only sections the doubt-ledger flag adds. Both are PURE text with no caller-supplied bytes (the
// side-file note above), and both are absent — the brief byte-for-byte unchanged — when the door handed
// no ledger path, which is exactly the flag-off case (the arm-B brief stays out of this entirely:
// `renderDiffBrief`/`renderPlanBrief` never read these).
const RETHINK_SECTION = Object.freeze([
  '## Your job: find defects',
  'Your job is to find DEFECTS, not to confirm the change: edge cases, failure modes, gaps, and the',
  'doubts the ledger says were raised and dismissed. A confirmation is not a review — for every claim the',
  'change makes, name the input or state you tried to break it with and what happened.',
]);
const RAISED_DOUBTS_SECTION = Object.freeze([
  '## Raised doubts',
  'The ledger side file lists, under "Doubts you must row", every doubt you must rule on. Your verdict',
  'JSON must carry ONE `doubts[]` row per id in that list, each with `check` (`handled_ok` | `real_gap` |',
  '`not_a_gap`) and the `evidence` you checked yourself: a `file:line`, a test command with its result, or',
  'a probe. A `real_gap` row must ALSO appear as a `blocking` finding whose `text` cites its id. A missing',
  'row refuses the whole verdict as `doubt_unchecked`; a `real_gap` row with no citing blocking finding is',
  'refused as `real_gap_without_finding`. Re-run each probe in `probes[]` at the merge-base and at head and',
  'compare the two results; a probe\'s examples are a sample, never the spec.',
]);

// The ONE static contract line the final brief's "Done criteria — evidence required" section
// carries in place of the unexecutable "run the lane's own tests" sentence. It is deliberately NOT
// behind `CTM_UNCHECKED_DECISIVE_REFUSAL`: that flag has one off-meaning only ("no `unchecked_decisive`
// refusal; rows still labelled"), and THIS line is pinned as the static tier — "the same bytes for every model
// (cache-stable)". So `renderFinalBrief` emits it in both arms (receipt flag on and off); a test pins its
// bytes. `renderDiffBrief`/`renderPlanBrief` (the trial arm-B briefs) never read it.
const D_T9_LINE = 'If a belief decides your verdict and you have not checked it, check it with `probe_run`: an existing test at head, or the same probe at merge_base and head. Cite the receipt id. If nothing can settle it, say why in `unsettleable`. An unchecked belief is a doubt, never a verdict.';

/**
 * The `## Work-type checks` section, or `''` when the lane has neither a work
 * type with lines nor a raise — an empty answer keeps a plain brief BYTE-IDENTICAL to the brief
 * from before this package. A raise makes the section present whatever the work
 * type; its first line names the declaration and the changed paths (each through `text()`, capped at
 * 20), then the work type's OWN lines, or the bugfix/feature lines when it has none.
 * @param {{workType?:string, raisedBy?:string[], raisedFrom?:string}} input
 * @returns {string}
 */
function workTypeChecksSection(input = {}) {
  const workType = text(input.workType);
  const known = WORK_TYPES.includes(workType);
  const raisedBy = (Array.isArray(input.raisedBy) ? input.raisedBy : [])
    .map(text)
    .filter((path) => path.trim() !== '')
    .slice(0, RAISED_BY_CAP);
  const ownLines = known && Object.hasOwn(WORK_TYPE_LINES, workType) ? WORK_TYPE_LINES[workType] : null;
  if (!ownLines && raisedBy.length === 0) return '';
  const lines = ['## Work-type checks'];
  if (raisedBy.length > 0) {
    lines.push(`This lane was declared ${workType || 'undeclared'} at ${text(input.raisedFrom) || 'L0'} and raised by the paths it changed: ${raisedBy.join(', ')}.`);
  }
  for (const line of ownLines || RAISED_FALLBACK_LINES) lines.push(`- ${line}`);
  return lines.join('\n');
}

/** The three checklist items, shared verbatim by both kinds so they cannot drift. */
const CHECKLIST = Object.freeze([
  "(a) every interface, symbol, function or field the lane's scope or issue names exists and has the stated signature;",
  '(b) error and exception contracts: what is thrown, returned or refused on failure, matching callers;',
  '(c) unstated edge values: null/None/undefined, empty string or collection, zero, naive vs timezone-aware times, missing files.',
]);

/** Trim a value to a string; `undefined`/`null` become ''. */
function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** One fenced block. The ONLY body CTM ever puts in a fence is its own fixed template text (the
 *  verdict example), never caller-supplied text — see the side-file note above. */
function fenced(language, body) {
  return `\`\`\`${language}\n${text(body)}\n\`\`\``;
}

/** The numbered checklist + the "a miss is a request_changes finding" instruction. */
function checklistSection(subject) {
  const lines = [
    '## Required checklist (EM ruling)',
    `Check each numbered item below EXPLICITLY for the ${subject}. A miss is NOT a note — report it as a`,
    '`request_changes` finding that names the file and line.',
    '',
  ];
  for (const item of CHECKLIST) lines.push(`- ${item}`);
  return lines.join('\n');
}

/** The required ending both kinds emit — the shape parseCheckpointVerdict reads back. */
function verdictSection(tree) {
  const example = tree
    ? `{"tree":"${tree}","verdict":"approve|request_changes","confidence":<0-100>,"findings":["<file>:<line> — <what is wrong>", ...]}`
    : '{"verdict":"approve|request_changes","confidence":<0-100>,"findings":["<file>:<line> — <what is wrong>", ...]}';
  return [
    '## Verdict (REQUIRED)',
    'End your report with exactly one block, fenced with the language `checkpoint-verdict`, containing',
    'ONLY the JSON object below. `confidence` is an integer 0-100 and `findings` is an array (empty on',
    '`approve`); a block missing either is refused as invalid.',
    '',
    fenced('checkpoint-verdict', example),
  ].join('\n');
}

/**
 * The FREE TEXT side file both kinds write beside the brief: the lane's scope, its done criteria (if
 * recorded) and the lead's note. Caller-supplied, so it is NEVER placed in the brief — the brief only
 * names this file's absolute path. Kept here so all review text still has one home.
 *
 * @param {{scopeMd?:string, doneCriteriaMd?:string, note?:string}} input
 * @returns {string}
 */
function renderContext(input = {}) {
  const note = text(input.note);
  return [
    '## Lane scope',
    text(input.scopeMd) || '(none recorded)',
    '',
    '## Done criteria',
    text(input.doneCriteriaMd) || '(none recorded)',
    ...(note ? ['', '## Lead note', note] : []),
    '',
  ].join('\n');
}

/**
 * The `kind:'diff'` brief: the read-only instruction, the side-file paths the reviewer reads
 * first (the exact staged diff and the free-text context), the tree/head/round, the checklist, then
 * the required verdict block. Carries NO caller-supplied text.
 *
 * @param {{tree:string, head:string, round:number, diffPath:string, contextPath:string}} input
 * @returns {string}
 */
function renderDiffBrief(input = {}) {
  const tree = text(input.tree);
  return [
    '# Checkpoint review — staged diff',
    '',
    'You are a READ-ONLY reviewer. Judge whether this staged change is correct, complete for what it',
    "claims, safe, and inside the lane's scope. Read any file in this worktree for context; the working",
    'tree equals the staged tree.',
    '',
    '## Read these files first',
    `- \`${text(input.diffPath)}\` is the EXACT staged diff, byte-for-byte — the same bytes as`,
    '  `git diff --cached -U25 --no-color` for this worktree.',
    `- \`${text(input.contextPath)}\` carries the lane's scope, done criteria, and any lead note.`,
    '',
    `tree: ${tree}`,
    `head: ${text(input.head)}`,
    `round: ${Number(input.round) || 1}`,
    '',
    checklistSection('staged change'),
    '',
    verdictSection(tree),
    '',
  ].join('\n');
}

/**
 * The `kind:'plan'` brief: judge the PLAN against the lane's scope and ask the
 * same three checklist questions about the plan. No tree, no diff, no receipt on settle. The plan and
 * the free-text context live in the side files this brief names — never embedded here.
 *
 * @param {{round:number, planPath:string, contextPath:string}} input
 * @returns {string}
 */
function renderPlanBrief(input = {}) {
  return [
    '# Checkpoint review — plan',
    '',
    'You are a READ-ONLY reviewer. Judge whether this PLAN is correct, complete for what it claims,',
    "safe, and inside the lane's scope. You cannot see code yet; judge the plan on its own terms.",
    '',
    '## Read these files first',
    `- \`${text(input.planPath)}\` is the plan under review.`,
    `- \`${text(input.contextPath)}\` carries the lane's scope, done criteria, and any lead note.`,
    '',
    `round: ${Number(input.round) || 1}`,
    '',
    checklistSection('plan'),
    '',
    verdictSection(null),
    '',
  ].join('\n');
}

/**
 * The `kind:'final'` brief:
 * the read-only instruction, the side-file paths the reviewer reads first (the exact `merge-base..head`
 * diff and the free-text context), the head/merge-base/round, the findings LEDGER when round ≥ 2 (a
 * finding identity survives a cache lapse — every id, status, severity, file:line and text), the
 * four-status rule and the required `final-review-verdict` block. Carries NO caller-supplied text: the
 * diff and the lane context live in the side files this brief NAMES (see the module note above).
 *
 * `renderDiffBrief` is deliberately untouched — the trial arm-B brief must stay byte-for-byte what it
 * was (the trial's report must stay comparable — an anti-goal note).
 *
 * @param {{head:string, mergeBase:string, round:number, diffPath:string, contextPath:string,
 *   findings?:Array<{findingId:string, status:string, severity:string, file:string|null,
 *   line:number|null, text:string, roundFirstSeen?:number}>, conflicts?:Array<object>}} input
 * @returns {string}
 */
function renderFinalBrief(input = {}) {
  const head = text(input.head);
  const mergeBase = text(input.mergeBase);
  const round = Number(input.round) || 1;
  const findings = Array.isArray(input.findings) ? input.findings : [];
  const workTypeSection = workTypeChecksSection(input);
  // The
  // doubt-ledger flag is ON exactly when the door wrote a ledger side file and handed its path in, so
  // the flag-off brief — and every arm-B brief — stays byte-for-byte what it was.
  const ledgerPath = text(input.ledgerPath);
  // The CTM-run
  // importer receipt's side file (`<head12>[.s2].tests.md`). Present exactly when the receipt flag is on,
  // so a brief with no `testsPath` — the flag-off brief, and the pinned no-receipt bytes — is
  // byte-for-byte unchanged.
  const testsPath = text(input.testsPath);
  // The flag read at CALL time, and the conflicts the door
  // threaded in from the SAME ledger sources. Every addition below sits inside a `ledgerPath` block,
  // so a brief with no ledger — and the pinned no-ledger brief — is byte-for-byte unchanged.
  const noteTest = noteTestPrecedenceEnabled();
  const conflicts = Array.isArray(input.conflicts) ? input.conflicts : [];
  const conflictLines = !ledgerPath || !noteTest ? [] : [
    ...(conflicts.length
      ? ['', 'Conflicts the ledgers record (rule on each):',
        ...conflicts.map((c) => `- ${text(c.label)} ${text(c.findingId)} on \`${text(c.test)}\` → ${text(c.resolution)} — ${text(c.why)}`)]
      : []),
    REVIEW_CONFLICT_RULE_LINE,
  ];
  // The verdict example's three optional finding fields, present only when the flag is on and
  // a ledger was handed in (so the no-ledger brief keeps its bytes). The example states the
  // `basis` cap the parser enforces, so a reviewer never loses a verdict to an undocumented 200-char limit.
  const noteTestFields = ledgerPath && noteTest
    ? ',"changes_test":true|false,"test":"<file>::<test name>","basis":"<the task or done-criterion line that makes the old expectation wrong (at most 200 characters)>"'
    : '';
  const ledger = round >= 2 && findings.length
    ? [
      '',
      '## Findings ledger',
      'Every finding any earlier round raised, with its id and its LATEST status. For each id you have',
      'seen before, give status `fixed` or `persisting` — never a new id. A finding you raise for the',
      'first time this round gets a FRESH id `F' + round + '-<n>` and status `new` or `introduced_by_fix`.',
      ...findings.map((f) => `- ${text(f.findingId)} [${text(f.severity)}] ${text(f.status)} — `
        + `${text(f.file) || '(no file)'}${f.line === null || f.line === undefined ? '' : ':' + Number(f.line)} — ${text(f.text)}`),
      '',
    ].join('\n')
    : '';
  return [
    '# Final review — merge-base..HEAD',
    '',
    'You are a READ-ONLY reviewer. Judge whether the WHOLE change on this branch is correct, complete for',
    "what it claims, safe, and inside the lane's scope. Read any file in this worktree for context. The",
    'working tree is clean: `merge-base(target, HEAD)..HEAD` is exactly the change under review.',
    '',
    '## Read these files first',
    `- \`${text(input.diffPath)}\` is the EXACT reviewed diff, byte-for-byte — the same bytes as`,
    '  `git diff <merge-base> HEAD --no-color`.',
    `- \`${text(input.contextPath)}\` carries the lane's scope, done criteria, and any lead note.`,
    ...(ledgerPath ? [`- \`${ledgerPath}\` carries the lane's WORK LEDGER: every doubt the lead and the`,
      '  workers raised, and the "Doubts you must row" list your verdict has to rule on.'] : []),
    // The CTM-run importer receipt. It is WRITTEN AT SETTLE, so it does not
    // exist while the reviewer works — the reviewer is told where the answer will appear, never to produce
    // it. `testsPath` is empty when the receipt flag is off, and the spread then adds nothing.
    ...(testsPath ? [`- \`${testsPath}\` is the CTM-run importer-test receipt for this change. CTM runs`,
      '  those tests, not you; the file is written when your review settles, so it is not there yet.'] : []),
    '',
    // The defect-finding framing — the FIRST section after the read-list.
    ...(ledgerPath ? [...RETHINK_SECTION, ''] : []),
    `head: ${head}`,
    `merge-base: ${mergeBase}`,
    `round: ${round}`,
    ledger,
    checklistSection('change'),
    '',
    // The final brief ONLY. The reviewer must show EVIDENCE per done
    // criterion, must compare the base and head on real inputs, and may not file a behaviour regression
    // as a nit. `renderDiffBrief`/`renderPlanBrief` are untouched (the trial arm-B brief stays
    // byte-for-byte — see the header note).
    '## Done criteria — evidence required',
    'The context file lists the lane\'s done criteria. For EACH criterion, your report must state whether it',
    'is met and the evidence you checked yourself: a test you ran and its result line, a command and its',
    // With the receipt flag on, CTM runs the importer tests and the reviewer
    // is told where the results appear; with `testsPath` empty the reviewer is left with the one sentence
    // that names the evidence kinds. Either way the section ENDS with the static contract line and the
    // done-criteria evidence rule (below), so those two lines are emitted in BOTH arms — an array element is
    // one LINE, so they are their own elements rather than a shared prefix, which would move a newline.
    ...(testsPath
      ? ['output, or a file:line you read. CTM runs this lane\'s importer tests — every existing test file',
        `that requires or spawns a file this change touches — and their results land in \`${testsPath}\` at`,
        'settle, with each test red at head and green at merge-base already filed as a `blocking` finding.',
        'You do not run them.']
      : ['output, or a file:line you read.']),
    // static-tier pin: the unexecutable "run the lane's own tests" sentence is REPLACED
    // by this static line — the same bytes in every model and flag state. See `D_T9_LINE`.
    D_T9_LINE,
    'A criterion you cannot show is met is a `blocking` finding.',
    '',
    '## Behaviour the base had',
    'For each matcher, filter, parser, classifier or generator this change touches, run the merge-base',
    `version (\`git show ${mergeBase}:<path>\`) and the head version on the same real inputs from this`,
    'repository, and list every input whose result changed. A lost result that the scope does not ask to',
    'drop is a `blocking` finding.',
    '',
    // The work type's own checklist lines sit AFTER "Behaviour the base had"
    // and BEFORE "Severity". `workTypeChecksSection` answers '' when the lane has no work type with
    // lines and no raise, and the spread then adds nothing (a plain brief is byte-identical).
    ...(workTypeSection ? [workTypeSection, ''] : []),
    '## Severity',
    '`nit` is only for a comment, a name, style, or test hygiene that changes no behaviour. A finding is',
    '`blocking` when it makes a done criterion false, drops behaviour the base had, breaks a caller, or',
    'contradicts what the change claims in a comment, a test name or a report. Never approve with a',
    'blocking finding: the verdict is `request_changes` when any finding is `blocking`.',
    '',
    '## Finding statuses',
    'A finding carries one of four statuses. Use them exactly: `new` (first raised this round),',
    '`persisting` (an id from an earlier round, still unfixed), `fixed` (an earlier id now resolved),',
    '`introduced_by_fix` (a NEW problem the fix created). Counts and statuses are recorded, never used as',
    'a trigger. A `persisting`/`fixed` finding MUST reuse an id from the ledger; a `new`/`introduced_by_fix`',
    'finding MUST carry a fresh id.',
    '',
    // The doubt rows the verdict must carry — the same predicate the
    // parser enforces (`doubt_unchecked`, `real_gap_without_finding`), stated where the reviewer decides.
    // The same section lists each conflict the ledger records, then the
    // reviewer-facing rule (`conflictLines`, empty unless the flag is on and a ledger was handed in).
    ...(ledgerPath ? [...RAISED_DOUBTS_SECTION, ...conflictLines, ''] : []),
    '## Verdict (REQUIRED)',
    'End your report with exactly one block, fenced with the language `final-review-verdict`, containing',
    'ONLY the JSON object below. `confidence` is an integer 0-100 and `findings` is an array;',
    'on `approve` it may hold only `nit` findings. Each finding needs `id`, `status`, `severity`',
    '(`blocking`|`nit`), `file`, `line` and',
    // The verdict JSON gains the optional `doubts[]` array with the flag on.
    // With the flag on it also gains the three test-change fields.
    `\`text\`${ledgerPath ? ', and a `doubts` array (one row per id the ledger lists)' : ''}${ledgerPath && noteTest ? ', plus `changes_test`, `test` and `basis` (at most 200 characters) on a finding whose fix would change an existing test\'s expectation' : ''}; a block missing any is refused as invalid.`,
    '',
    fenced('final-review-verdict',
      `{"head":"${head}","verdict":"approve|request_changes","confidence":<0-100>,"findings":[{"id":"F${round}-1","status":"new|persisting|fixed|introduced_by_fix","severity":"blocking|nit","file":"<path>","line":<n>,"text":"<what is wrong>"}${noteTestFields}]${ledgerPath ? ',"doubts":[{"id":"W1.D2","check":"handled_ok|real_gap|not_a_gap","evidence":"<file:line, test command with its result, or probe>"}]' : ''}}`),
    '',
  ].filter((line) => line !== undefined).join('\n');
}

/**
 * The RE-REVIEW continuation
 * text a WARM reviewer gets when it is resumed for the next round of the SAME final review. It
 * replaces the ordinary `Apply this correction: <message>` element of `worker-continuation.js`'s
 * resume prompt — a reviewer is not being told to apply a correction, it is being asked to review the
 * NEW diff and to name, per prior finding id, whether it is `fixed` or `persisting`.
 *
 * PURE, like the other renderers: no I/O, no clock. The diff and the delta live in the side files this
 * text NAMES (never embedded — see the module note above), so caller-supplied diff bytes never enter a
 * prompt verbatim.
 *
 * @param {{round:number, diffPath:string, mergeBase:string, head:string, deltaPath:string}} input
 * @returns {string}
 */
function renderReReviewContinuation(input = {}) {
  const round = Number(input.round) || 1;
  const head = text(input.head);
  // The new round's ledger side file, named the same way the first brief names it — and
  // nothing at all when the doubt-ledger flag is off (the continuation stays byte-identical to today).
  const ledgerPath = text(input.ledgerPath);
  // This round's CTM-run importer receipt (`<head12>[.s2].tests.md`),
  // named the same way. Empty when the receipt flag is off — the continuation is then byte-identical.
  const testsPath = text(input.testsPath);
  // With the flag on, the resumed reviewer is told to rule on each
  // conflict the ledger lists (the rule, the same literal the final brief's section uses). Off,
  // the continuation is byte-identical to the previous output.
  const noteTest = noteTestPrecedenceEnabled();
  return [
    `Round ${round} of the same review. The lead committed a fix. Review the NEW diff at ${text(input.diffPath)}`,
    `(merge-base ${text(input.mergeBase)} .. head ${head}; delta since your last round: ${text(input.deltaPath)}).`,
    ...(ledgerPath ? [`This round's work ledger is at ${ledgerPath}; add one \`doubts[]\` row to your verdict for every id under its "Doubts you must row" list.`] : []),
    // CTM runs the importer tests for this round; the resumed reviewer is
    // pointed at the receipt rather than asked to run them. Absent when the receipt flag is off.
    ...(testsPath ? [`CTM runs this round's importer tests; the receipt is at ${testsPath} once this review settles — you do not run them.`] : []),
    ...(ledgerPath && noteTest ? [REVIEW_CONFLICT_RULE_LINE] : []),
    'For every finding id you raised before, give status fixed or persisting.',
    `Give each new finding a fresh id F${round}-<k> and status new or introduced_by_fix.`,
    `End with the final-review-verdict block for head ${head}.`,
    'Re-check every done criterion with evidence; the Severity and "Behaviour the base had" rules of your first brief still apply.',
  ].join('\n');
}

module.exports = { renderDiffBrief, renderPlanBrief, renderFinalBrief, renderReReviewContinuation, renderContext, CHECKLIST, D_T9_LINE };
