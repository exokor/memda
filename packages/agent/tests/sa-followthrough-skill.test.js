'use strict';

// The sa skill teaches program
// follow-through — a follow-up is a ROW (not a promise in prose), a design lane closed completed must
// name its next step or a waiver, the successor starts with `follows_up`, a `ruling_open_items` push is
// acted on in that turn, an owner offer is a `needs_owner` follow-up, reminders run until the owner
// answers or dismisses, and a `ready` report carrying a push files a push follow-up.
//
// The skill ships as two templates (claude with `/` sigils, codex with `$` sigils); the follow-through
// text carries no sigil, so this pins the SAME passages, verbatim, in BOTH. Multi-line pins compare on
// whitespace-normalized text (the repo's rule), so a markdown re-wrap is presentation, not text.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Relative to this test file (the repo's layout-literal convention for the agent tree).
const TEMPLATES = path.join(__dirname, '..', 'skills', '_templates', 'super-agent', 'templates');

const AGENTS = ['claude', 'codex'];

/** Whitespace-normalized: a markdown re-wrap inside a sentence or bullet is presentation, not text. */
function flatten(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function templateText(agent) {
  return fs.readFileSync(path.join(TEMPLATES, agent, 'SKILL.md'), 'utf8');
}

// The seven passages, each verbatim (id -> text as it appears on disk).
const PASSAGES = [
  ['(5) an offer is a needs_owner follow-up, never prose',
    "An offer to the owner — \"shall I implement / push / restart?\" — is not prose. File it as a follow-up with `memda_program_followup {action: 'add', kind, text, needs_owner: true}`: that opens the reminding owner question for you, and CTM keeps it in front of the owner until they answer."],
  ['(6) reminders run until the owner answers or dismisses',
    "Reminders continue until the owner answers, withdraws or dismisses — there is no cap to wait out. When the owner says stop, close the question with `state: 'dismissed'` and their own words."],
  ['(7) the board followups are part of the loop',
    "It also lists the program's open `followups`: they are part of the loop, not a side list."],
  ['(1) the Follow-ups bullet (a row, with the tool and its actions)',
    "**Follow-ups**: anything that must happen after a lane ends, or after the owner says go, is a row, not a promise — file it with `memda_program_followup {action: 'add', kind, text, needs_owner?}`. Read the open ones with `action: 'list'`, and settle one with `action: 'settle'` (`started` needs a `successor_ticket_id`; `done` and `waived` need a `note`; `dismissed` needs the owner's words). A follow-up outlives the lane that filed it."],
  ['(4) a ruling_open_items push is acted on in that turn',
    "**Ruling sweep**: a `ruling_open_items` push lists every open follow-up, owner question and escalated lane question the ruling may settle. CTM does not guess which; act on every listed item in that turn: start it (a lane with `follows_up`), settle it (`memda_program_followup`), answer it, or leave it open on purpose."],
  ['(3) the successor starts with follows_up',
    "Start the successor of a follow-up with `follows_up: <followup id>`, which settles it `started`."],
  ['(2) ending a design lane names next_step or next_step_waiver',
    "**Ending a design lane**: a `design` lane closed `completed` or `adopted_closed` must name what happens next — either `next_step: {kind, text, needs_owner?}` (which files a follow-up) or `next_step_waiver` saying why there is none. CTM refuses the end otherwise."],
  ['a ready push report files a push follow-up by itself',
    "A `ready` report carrying a `push` target files a `push` follow-up with `needs_owner` by itself, so the owner is reminded through its owner question until they answer — you do not file it again by hand."],
];

// These tool and field names are pinned exactly.
const VOCABULARY = [
  'memda_program_followup',
  "action: 'add'",
  "action: 'settle'",
  "action: 'list'",
  'next_step: {kind, text, needs_owner?}',
  'next_step_waiver',
  'follows_up: <followup id>',
  'ruling_open_items',
  "state: 'dismissed'",
];

// The settle states.
const SETTLE_STATES = ['`started`', '`done`', '`waived`', '`dismissed`'];

for (const agent of AGENTS) {
  test(`${agent}: the follow-through passages are present verbatim`, () => {
    const flat = flatten(templateText(agent));
    for (const [id, passage] of PASSAGES) {
      assert.ok(flat.includes(passage), `${agent}: the skill must carry the follow-through passage ${id}`);
    }
  });

  test(`${agent}: the pinned tool and field names are present`, () => {
    const flat = flatten(templateText(agent));
    for (const token of VOCABULARY) {
      assert.ok(flat.includes(token), `${agent}: missing the pinned tool/field name ${token}`);
    }
  });

  test(`${agent}: the four settle states are named`, () => {
    const flat = flatten(templateText(agent));
    for (const state of SETTLE_STATES) {
      assert.ok(flat.includes(state), `${agent}: missing the settle state ${state}`);
    }
  });
}

// The pin is not vacuous: a template with one passage deleted must be reported. The real file is
// never written; the mutation is in memory only.
test('meta: the passage pin rejects a template missing the Follow-ups bullet', () => {
  const text = templateText('claude');
  const mutated = text.replace('**Follow-ups**: anything that must happen', '**Follow-ups** (dropped): nothing');
  assert.notEqual(mutated, text, 'the mutation point exists in the claude template');
  const flat = flatten(mutated);
  const followUps = PASSAGES.find(([id]) => id.startsWith('(1)'));
  assert.ok(followUps, 'the Follow-ups passage is in the pin list');
  assert.ok(flat.includes(followUps[1]) === false,
    'the check must reject a template missing the Follow-ups bullet');
});
