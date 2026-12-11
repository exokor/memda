'use strict';

// @test-inputs: ../lib/program/lane-create.js ../lib/program/lane-dialog-owner.js ../lib/program/events-render.js ../lib/program/push-guard.js ../lib/program/report.js ../lib/program/stage.js ../lib/lead-work-policy.js ../public/m/delivery-status-copy.js ../public/js/core/remote-outcome-codes.js ../../agent/mcp-protocol-contract.js ../../agent/lib/program-tools.js ../../agent/lib/program-grant-tools.js ../../agent/lib/owner-question-tools.js ../../agent/skills/_templates/super-agent/templates/claude/SKILL.md ../../agent/skills/_templates/super-agent/templates/codex/SKILL.md

// The prompts state the outcome of an owner go.
//
// The received wisdom is that the human names or clicks the exact target; this program
// binds the owner's everyday "yes, push" to the READY targets CTM recorded before they spoke. The
// prompt half of that is a NEGATIVE invariant, and it is the grep test: no sa skill or lane
// brief may ever direct the owner to type or confirm somewhere else — another session, another tab.
// A lane acts only on a grant `memda_program_grant_check` (or the push guard) accepts.
//
// A "directive" is a sentence matching one of the TO-THE-ELSEWHERE regexes below. The only
// legitimate place for such a phrase is a NEGATED sentence — one that opens with Never/never, or
// that negates the phrase before it ("…; never ask the owner to confirm in this session"), which is
// how the repo states the rule mid-bullet. A match anywhere else is the failure this file exists to
// catch.
//
// The change moved the lane's
// owner-wait OFF the bogus `waiting_on: owner_grant` shape (stage.js's WAITING_ON_SHAPES and
// report.js both REFUSE it) and onto an owner-tier question, and gave the TL a
// "## Decision rights" block in its brief plus the EM an "## Answering lanes" duty in both skill
// templates. The assertions below pin the new text; the old `owner_grant` pins are gone with it.
//
// This widens
// the grep to the wider "answer it in the lane session" shape and to every program text source, so
// the rule — approval belongs on the EM / SA session, never the owner's own trip into a
// lane — is enforced wherever the text lives.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { resolveAgentDir } = require('@memda/shared/repo-root.js');

// layout-literal lint: resolve the agent tree by marker (packages/shared/repo-root.js), never by spelling its
// directory name here — the tools -> memda-oss export renames it.
const AGENT_DIR = resolveAgentDir(__dirname);
// The MCP instruction leaf, resolved through the agent tree (never a layout literal).
const MCP_CONTRACT_FILE = path.join(AGENT_DIR, 'mcp-protocol-contract.js');

// The REAL renderer and the REAL validator. "Verbatim" is only checkable against the string the
// lane actually receives, and a `waiting_on` example is only checkable against the function report.js
// calls — so the pins read the renderer, never a second copy of its text.
const { renderLaneBrief } = require('../lib/program/lane-create.js');
const { validateWaitingOn } = require('../lib/program/stage.js');

const DOC = 'the lane rule';
const DOC_ASK = 'the ask rule';

// A phrase that sends the owner off to type/confirm/approve elsewhere. `[^.]` (not `.*`) keeps each
// match inside one sentence, so the negation check below is about the sentence the verb sits in.
const TO_THE_ELSEWHERE = Object.freeze([
  /type[^.]{0,40}\b(in|into)\b[^.]{0,30}\b(session|tab)\b/i,
  /confirm[^.]{0,40}\b(in|into)\b[^.]{0,30}\b(session|tab)\b/i,
  /\bin that tab\b/i,
  // The wider verb -> preposition -> "the lane/TL/this session" shape.
  /(type|confirm|approve|press|answer|allow|open|go)[^.]{0,50}\b(in|into|to|at)\b[^.]{0,40}\b(lane|TL|that|this|its own|the session's)\b[^.]{0,20}\b(session|tab|terminal|toolbar)\b/i,
  // A preposition between the verb and its object is required, so the direct form in the
  // fixture here — "open the TL session" — slips through it. This narrow twin carries that shape
  // (a "go/open … <lane|TL> … session" instruction, with or without a preposition); it is deliberately
  // narrower than the pattern above so it cannot catch code such as `open_session', 'server', 'This`.
  /\b(open|go|switch|move)\b[^.]{0,30}\b(lane|TL)\b[^.]{0,20}\bsession\b/i,
]);

// The ctm package root, resolved from this test's own directory (never a spelled-out repository path).
const CTM_DIR = path.join(__dirname, '..');

/** One source file of the "where does the owner answer?" text: `pkg` is 'ctm' or 'agent'. */
function source(label, pkg, ...rel) {
  return { label, text: fs.readFileSync(path.join(pkg === 'agent' ? AGENT_DIR : CTM_DIR, ...rel), 'utf8') };
}

// Every program text source is scanned, so a new file (or a stray one) cannot escape the grep. The two
// sa templates stay first — the later tests read them as SOURCES[0] / SOURCES[1].
const SOURCES = Object.freeze([
  source('claude SKILL.md', 'agent', 'skills', '_templates', 'super-agent', 'templates', 'claude', 'SKILL.md'),
  source('codex SKILL.md', 'agent', 'skills', '_templates', 'super-agent', 'templates', 'codex', 'SKILL.md'),
  source('lane-create.js brief', 'ctm', 'lib', 'program', 'lane-create.js'),
  source('lane-dialog-owner.js', 'ctm', 'lib', 'program', 'lane-dialog-owner.js'),
  source('lead-work-policy.js', 'ctm', 'lib', 'lead-work-policy.js'),
  source('events-render.js', 'ctm', 'lib', 'program', 'events-render.js'),
  source('push-guard.js', 'ctm', 'lib', 'program', 'push-guard.js'),
  source('report.js', 'ctm', 'lib', 'program', 'report.js'),
  source('program-tools.js', 'agent', 'lib', 'program-tools.js'),
  source('program-grant-tools.js', 'agent', 'lib', 'program-grant-tools.js'),
  source('owner-question-tools.js', 'agent', 'lib', 'owner-question-tools.js'),
  // The EM's answer door — every string it
  // shows the owner (the ask, the how_to_answer) lives here, so it is scanned like the rest.
  source('lane-denial-door.js', 'ctm', 'lib', 'program', 'lane-denial-door.js'),
  source('delivery-status-copy.js', 'ctm', 'public', 'm', 'delivery-status-copy.js'),
  source('remote-outcome-codes.js', 'ctm', 'public', 'js', 'core', 'remote-outcome-codes.js'),
]);

// The PROMPT-text sources only (the two skills and the brief renderer). The pins below read
// prompt prose for hand-written `waiting_on` examples, so they must not walk implementation files, whose
// `waiting_on` tokens are code (`{payload.waiting_on.id}`) rather than an example the lane would copy.
const PROMPT_SOURCES = Object.freeze(SOURCES.slice(0, 3));

/**
 * Sentences of `text` on ONE line: a markdown wrap inside a sentence is not a boundary, so the
 * Never/never test reads the sentence the reader sees, not the wrapped source line.
 */
function sentencesOf(text) {
  return text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/);
}

/** A sentence that opens with the negation, allowing markdown/bullet punctuation before it. */
const NEGATED = /^(?:\s|[*_`"'([>-])*never\b/i;

/** A negation that lands BEFORE the phrase, as the repo writes it mid-sentence ("…; never ask the owner to confirm in this session"). */
const NEGATION_BEFORE = /\b(?:never|not|cannot|can't|don't|won't|avoid|without)\b/i;

/** Every sentence of `text` that sends the owner elsewhere WITHOUT being negated. */
function unnegatedDirectives(text) {
  const out = [];
  for (const sentence of sentencesOf(text)) {
    let match = null;
    for (const re of TO_THE_ELSEWHERE) {
      match = re.exec(sentence);
      if (match) break;
    }
    if (!match) continue;
    if (NEGATED.test(sentence)) continue;
    // The negation may sit before the phrase inside the sentence rather than open it; the phrase is
    // then the thing being forbidden, not a directive.
    if (NEGATION_BEFORE.test(sentence.slice(0, match.index))) continue;
    out.push(sentence);
  }
  return out;
}

test('no sa prompt tells the owner to type or confirm in another session or tab', () => {
  let negated = 0;
  for (const { label, text } of SOURCES) {
    const offenders = unnegatedDirectives(text);
    assert.deepEqual(offenders, [], `${label}: ${DOC} forbids this outside a negated sentence`);
    negated += sentencesOf(text).filter((s) => TO_THE_ELSEWHERE.some((re) => re.test(s))).length;
  }
  assert.ok(negated > 0, `sanity: the negation itself must be stated (the rule is present, not merely unviolated) — ${DOC}`);
});

// The check above is only worth its green if it actually bites. A non-negated directive — the exact
// shape the rule exists to catch — must be reported, and the legitimate negated one must not.
test('negative fixture: a directive to type in another tab is flagged; the negated form is not', () => {
  assert.deepEqual(
    unnegatedDirectives('Lane: ask the owner to type "yes" in that tab, then push.'),
    ['Lane: ask the owner to type "yes" in that tab, then push.'],
  );
  assert.deepEqual(unnegatedDirectives('Never tell the owner to type anything in another session or tab — point them at the card.'), []);
});

// The widened phrase list must bite on each of the three shapes the owner ruling forbids — the owner sent
// into a lane tab, a lane's terminal, or a TL session — and must spare the negated form of the same.
test('fixture: the widened phrase list flags each "answer it in a lane session" shape, and spares the negated form', () => {
  const FIXTURES = Object.freeze([
    'press it in the lane tab yourself',
    "approve the writes at this session's own terminal",
    'open the TL session and allow the calls there',
  ]);
  for (const fixture of FIXTURES) {
    assert.deepEqual(unnegatedDirectives(fixture), [fixture],
      `the widened pin must flag this directive — ${fixture}`);
  }
  assert.deepEqual(
    unnegatedDirectives("Never tell the owner to press the key in the lane tab, or to approve the writes at this session's own terminal."),
    [],
    'a sentence that negates the directive before naming it must stay green',
  );
  assert.deepEqual(
    unnegatedDirectives("Do not open the TL session to answer it; the EM sends the key."),
    [],
    'a "do not" opening must stay green too',
  );
});

test('both sa templates name the standing grant and the owner go', () => {
  for (const { label, text } of SOURCES.slice(0, 2)) {
    assert.match(text, /\bstanding\b/, `${label}: must name the standing grant`);
    // The outcome of an owner go is a grant, never a `waiting_on` kind (stage.js refuses the
    // latter) — the wait itself is an owner-tier question, per the Lane rule below.
    assert.match(text, /Lane rule:[\s\S]{0,400}?`memda_program_grant_check`/, `${label}: the Lane rule must name the grant that releases the push`);
    assert.match(text, /Lane rule:[\s\S]{0,400}?blocking_reason: "owner_tier"/, `${label}: the Lane rule must state the owner wait as an owner-tier question`);
  }
});

// Verbatim (whitespace-normalized, so a re-wrap is not a drift): the five Decision-rights bullets.
const DECISION_RIGHTS_BULLETS = Object.freeze([
  '- You decide: everything below not listed for the EM or the owner. Record a decision with `program_report` { state: "progress", decision: { choice, why } } and keep going. Do not ask.',
  "- Your envelope: the paths this brief owns, plus what a change to them mechanically requires — their tests, generated outputs and split ledgers regenerated by the repo's own command, docs index entries, and fixes to tests your change breaks.",
  '- The EM decides: work outside the envelope; which lane owns a shared file, test or failure; landing order and intake; stopping, merging or splitting lanes.',
  "- The owner decides (only through the EM): push, publish, primary restart, anything contradicting the owner source text or a ruling, deleting another session's branch or worktree.",
  '- To ask the EM: `program_report` { question, default } — `default` is what you will do if nobody answers. Keep working on it. Set blocking: true only with blocking_reason irreversible | cross_lane_conflict | outside_envelope | owner_tier. Never ask the owner directly.',
]);

/** One line per sentence-run: a markdown wrap inside a bullet is presentation, not text. */
function flatten(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

// The brief as the lane receives it, rendered by the real function.
const BRIEF = renderLaneBrief({
  program: { label: 'prog-prompt-text', title: 'prog-prompt-text' },
  laneSlug: 'lane-prompt-text',
  ticketId: 'lane_0123456789abcdef',
  laneClass: 'implementation',
  whySession: 'multi_wp',
  scopeMd: 'do the thing end to end',
  sourceMd: 'the owner said so',
  rulings: [],
  modelChoice: { model: 'claude-sonnet', tier: 'default' },
  harness: 'claude-code',
  machine: 'hub',
});

test('the lane brief carries the five Decision-rights bullets verbatim', () => {
  const flat = flatten(BRIEF);
  for (const bullet of DECISION_RIGHTS_BULLETS) {
    assert.ok(flat.includes(flatten(bullet)),
      `lane-create.js brief: this bullet must appear verbatim — ${flatten(bullet).slice(0, 70)}…`);
  }
  // The block is read BEFORE the operating rules: a TL that reads only the top of its brief still
  // learns that it decides and that it never takes a question to the owner.
  const rights = BRIEF.indexOf('## Decision rights');
  const rules = BRIEF.indexOf('## Operating rules');
  assert.ok(rights !== -1 && rules !== -1 && rights < rules,
    'the Decision rights block must sit above the operating rules');
  assert.match(BRIEF, /`default`/, 'the brief must name the question `default`');
  assert.match(BRIEF, /Never ask the owner directly\./, 'the brief must close the question bullet');
});

test('no owner_grant string remains in the brief or the two skills', () => {
  for (const { label, text } of [{ label: 'lane-create.js rendered brief', text: BRIEF }, ...PROMPT_SOURCES]) {
    assert.equal(/\bowner_grant\b/.test(text), false,
      `${label}: a \`waiting_on: owner_grant\` wait is REFUSED by stage.js's WAITING_ON_SHAPES and by report.js — `
      + 'state the owner wait as { question, default: "wait", blocking: true, blocking_reason: "owner_tier" }');
  }
});

// Every `waiting_on` example object literal written in the prompt text is fed through the function
// report.js calls, so the next drift of the kind fails here instead of in a lane. Today the brief
// states the owner wait as a question, so the scanner finds nothing — the meta test below proves it
// still bites when an example is written.
const WAITING_ON_EXAMPLE = /\bwaiting_on\b[^\n{}]{0,24}(\{[^{}]*\})/g;

/** Every `waiting_on` example object literal in `text`, as source text. */
function waitingOnExamples(text) {
  return [...String(text).matchAll(WAITING_ON_EXAMPLE)].map((match) => match[1]);
}

test('every waiting_on example in the brief and the skills passes validateWaitingOn', () => {
  for (const { label, text } of [{ label: 'lane-create.js rendered brief', text: BRIEF }, ...PROMPT_SOURCES]) {
    for (const example of waitingOnExamples(text)) {
      // The examples are JS object literals (single-quoted keys/values are the repo's own style).
      const value = new Function(`return (${example});`)();
      assert.ok(validateWaitingOn(value),
        `${label}: the example ${example} is refused by lib/program/stage.js#validateWaitingOn — a lane reporting it would be refused too`);
    }
  }
});

test('meta: the waiting_on check bites — a valid example is accepted, the drifted forms are not', () => {
  assert.ok(validateWaitingOn({ kind: 'owner', question: 'ready to push?' }), 'a valid owner wait must be accepted');
  // The drift, both spellings: a bare string, and an object naming a kind the stage table lacks.
  assert.equal(validateWaitingOn('owner_grant'), false, 'the bare-string form is refused');
  assert.equal(validateWaitingOn({ kind: 'owner_grant' }), false, 'an unknown kind is refused');
  assert.deepEqual(
    waitingOnExamples("report `waiting` with `waiting_on: { kind: 'owner', question: 'ready to push?' }` and stop."),
    ["{ kind: 'owner', question: 'ready to push?' }"],
    'the scanner must see an example when one is written',
  );
});

test('both sa templates carry the "Answering lanes" EM duty', () => {
  for (const { label, text } of SOURCES.slice(0, 2)) {
    assert.match(text, /^## Answering lanes$/m, `${label}: must carry the EM section`);
    assert.match(text, /within 10 minutes/, `${label}: the answer SLA must be stated`);
    assert.match(text, /memda_program_lane_answer/, `${label}: the answer tool must be named`);
    assert.match(text, /memda_program_lane_message/, `${label}: the interim answer path must be named`);
    assert.match(text, /memda_program_ruling_add/, `${label}: a standing owner answer becomes a ruling`);
    assert.match(text, /owner-tier/, `${label}: the only reason to ask the owner must be named`);
    assert.match(text, /never ask[s]? the owner directly/i, `${label}: the lane's rule must be repeated`);
  }
});

test('the codex template names no Claude-only tool', () => {
  const codex = SOURCES[1].text;
  for (const name of ['AskUserQuestion', 'TodoWrite', 'SlashCommand', 'NotebookEdit']) {
    assert.equal(codex.includes(name), false,
      `codex SKILL.md must not name the Claude-only tool ${name} — say "ask the owner one structured question in your own session"`);
  }
});

// A lane
// need not be a git checkout. The EM is told which folder to pass, so it never invents a repository to
// satisfy a rule a review, report or document lane does not need. Whitespace-normalized, so a re-wrap of
// the sentence in either template is not a drift.
const LANE_FOLDER_SENTENCE = 'Pass the git checkout for code work; pass a plain folder, or omit repo_root,'
  + ' for work with nothing to commit — never create a repository to launch a lane.';

test('both sa templates say which folder a lane gets, and never to create a repository', () => {
  for (const { label, text } of SOURCES.slice(0, 2)) {
    assert.ok(flatten(text).includes(flatten(LANE_FOLDER_SENTENCE)),
      `${label}: must carry the folder guidance for memda_program_lane_create — ${LANE_FOLDER_SENTENCE}`);
  }
});

// The sa prompts name the
// watch list and the session-ask tools, and route an owner question read-before-ask.
test('both sa templates name the watch list and the session-ask tools', () => {
  for (const { label, text } of SOURCES.slice(0, 2)) {
    for (const name of ['memda_program_watch', 'memda_session_ask', 'memda_session_reply']) {
      assert.match(text, new RegExp(`\\b${name}\\b`), `${label}: must name ${name} — ${DOC_ASK}`);
    }
    // Routing order: the session is READ before it is ASKED (an ask interrupts the target).
    const read = text.indexOf('memda_get_session');
    const ask = text.indexOf('memda_session_ask');
    assert.ok(read !== -1 && ask !== -1 && read < ask,
      `${label}: memda_get_session is read before memda_session_ask is asked`);
    // An ask (or a reply) is never the owner's approval.
    assert.match(text, /ask is never approval/i, `${label}: must state an ask is never approval`);
  }
});

// The managed MCP instruction block every session receives names the ask/reply doors, so a
// session that is asked knows how to answer and how to ask back.
//
// The contract leaf is READ as source text (never `require`d — a computed specifier would be an
// undeclared dynamic-require site) and sliced to just the SERVER_INSTRUCTIONS array, so a match proves
// the INSTRUCTION block names the tools and not some unrelated comment.
function serverInstructionsSource(source) {
  const start = source.indexOf('const SERVER_INSTRUCTIONS');
  const end = source.indexOf(".join('\\n')", start);
  assert.ok(start !== -1 && end > start, 'mcp-protocol-contract.js must declare SERVER_INSTRUCTIONS');
  return source.slice(start, end);
}

test('the managed MCP instructions name memda_session_ask and memda_session_reply', () => {
  const block = serverInstructionsSource(fs.readFileSync(MCP_CONTRACT_FILE, 'utf8'));
  assert.match(block, /memda_session_ask/, `SERVER_INSTRUCTIONS must name memda_session_ask — ${DOC_ASK}`);
  assert.match(block, /memda_session_reply/, `SERVER_INSTRUCTIONS must name memda_session_reply — ${DOC_ASK}`);
});
