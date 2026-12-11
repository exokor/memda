'use strict';

// The ONE renderer of a surface's writing-rule LINES. It was moved out of
// `memory/writing-pack.js` (which sat at the 1,500-line cap) into a module nothing requires back, so
// the pack, the check result, the pushed voice block AND the eval all render the same lines from one
// definition.
//
// CYCLE-FREE BY CONSTRUCTION: it requires only `context/agent-memory-briefing.js` — the order
// itself, whose own brain require is lazy and therefore no top-level edge of ours — never
// writing-pack / writing-pairs / writing-profile / writing-eval.

const { WRITING_RULES_LINE, writingRuleEntries } = require('../context/agent-memory-briefing');

// The pack's render budget (was `writing-pack.js` `DEFAULT_BUDGET`). The pack renders its rules into
// the room LEFT after the exemplars, which a caller outside the pack cannot reproduce, so a caller
// that renders on its own uses this full cap as its room.
const DEFAULT_BUDGET = 4000;

// The one header every rules section in the product is rendered under.
const RULES_HEADER = '### Rules';

/** The one line that says how many rules the order cut off the end of the list. */
function omittedRulesLine(count) {
  return `(${count} more rule${count === 1 ? '' : 's'} not shown for space.)`;
}

/**
 * The LINES of one surface's writing rules, in the one order (`agent-memory-briefing.js`
 * `writingRuleEntries`: stated first, then measure rules, then wording rules by support) and with one
 * `WRITING_RULES_LINE` above them. This is the ONE renderer of the pack's, the check's `rules` key,
 * the pushed voice block and the eval's P+rules arm, so the four can never drift apart.
 *
 * WHOLE RULES ONLY, CUT FROM THE TAIL. `budget` is the room the caller has; a rule either
 * fits whole or is left out, and because the list is RANKED the left-out rules are its tail — so a
 * stated rule is never dropped while a learned rule is kept. The count of left-out rules is stated on
 * a trailing line, which is itself inside `budget`. Nothing renders (an empty list) when not even the
 * first rule fits: a section with no rule in it would only spend budget to say nothing.
 *
 * @param {object[]} notes  writing-note views (the note store's own `listWritingNotes` shape)
 * @param {{budget?:number}} [options]
 * @returns {string[]} the rule lines, or [] when nothing fits
 */
function renderedWritingRules(notes, { budget } = {}) {
  const entries = writingRuleEntries(notes);
  if (!entries.length) return [];
  const cap = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : Infinity;
  const line = WRITING_RULES_LINE;
  let best = null;
  for (let keep = 1; keep <= entries.length; keep += 1) {
    const lines = [line, ...entries.slice(0, keep).flatMap((entry) => entry.lines)];
    const omitted = entries.length - keep;
    if (omitted) lines.push(omittedRulesLine(omitted));
    if (lines.join('\n').length > cap) continue;
    best = lines;
  }
  return best || [];
}

module.exports = {
  DEFAULT_BUDGET,
  RULES_HEADER,
  omittedRulesLine,
  renderedWritingRules,
};
