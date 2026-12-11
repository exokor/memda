'use strict';

// The sa skill makes the EM decide lane-or-here for EVERY item, in one visible line before its first
// worker-class act, and re-decide when the item grows — and no sentence forbids the EM from
// implementing (an EM may implement; doing so is strongly discouraged).
//
// The skill ships as two templates (claude with `/` sigils, codex with `$` sigils). This pins the
// Origin list, the line formats and reasons, the checkpoints, and the absence of a
// "must not implement" sentence, in BOTH.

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

// The origin list, exactly these words in this order.
const ORIGIN_LIST = 'owner prompt, work skill, machine wake, queue escalation, sweep finding';

// The two literal line formats, one per decision.
const LANE_LINE_FORMAT = 'Lane: <slug> — <item>';
const HERE_LINE_FORMAT = 'Here: <item> — <reason>';

// Every valid "Here" reason must be stated.
const HERE_REASONS = [
  'owner said so in words',
  'refused and the owner chose',
  'a single edit of a few lines with nothing waiting on you',
  'a reflection on your own work',
];

// The three growth checkpoints, verbatim.
const CHECKPOINTS = [
  'a second implementation worker on the same item',
  'your first commit, merge or landing submit for the item',
  'fixing a hook, lint or test failure the item caused',
];

// A sentence forbidding the EM from implementing. An EM MAY implement (it is strongly
// discouraged) — so "strongly discouraged" is fine; these are not.
const FORBIDS_IMPLEMENTING = [
  /must not implement/i,
  /must never implement/i,
  /never implement/i,
  /(?:cannot|can't|may not|do not|don't) implement/i,
];

for (const agent of AGENTS) {
  test(`${agent}: the origin list is verbatim`, () => {
    assert.ok(flatten(templateText(agent)).includes(ORIGIN_LIST),
      `${agent}: the skill must name the origin list "${ORIGIN_LIST}"`);
  });

  test(`${agent}: the line formats are verbatim`, () => {
    const flat = flatten(templateText(agent));
    assert.ok(flat.includes(LANE_LINE_FORMAT), `${agent}: must contain the lane line "${LANE_LINE_FORMAT}"`);
    assert.ok(flat.includes(HERE_LINE_FORMAT), `${agent}: must contain the here line "${HERE_LINE_FORMAT}"`);
  });

  test(`${agent}: the four "Here" reasons are stated`, () => {
    const flat = flatten(templateText(agent));
    for (const reason of HERE_REASONS) {
      assert.ok(flat.includes(reason), `${agent}: must state the "Here" reason "${reason}"`);
    }
  });

  test(`${agent}: the three checkpoints are verbatim`, () => {
    const flat = flatten(templateText(agent));
    for (const checkpoint of CHECKPOINTS) {
      assert.ok(flat.includes(checkpoint), `${agent}: must contain the checkpoint "${checkpoint}"`);
    }
  });

  test(`${agent}: no sentence forbids the EM from implementing`, () => {
    const flat = flatten(templateText(agent));
    for (const re of FORBIDS_IMPLEMENTING) {
      assert.equal(re.test(flat), false,
        `${agent}: an EM may implement (strongly discouraged at most); `
        + `nothing may say the EM must not implement (${re})`);
    }
  });
}
