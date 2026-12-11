'use strict';
// The owner's standing rule (high priority): no real-life examples in tests, fixtures or code.
// One source of truth; every CTM surface renders it from here or carries it between the
// real-life-rule markers (checked by tools/real-life-rule-sync.js --check).
const REAL_LIFE_RULE_ID = 'no-real-life-examples/1';
const REAL_LIFE_RULE_TITLE = 'Standing rule (high priority): no real-life examples';
const REAL_LIFE_RULE_LINES = Object.freeze([
  'Tests, fixtures, code, comments, doc samples and commit messages must never use real-life examples:',
  'real people (names, handles, contacts), the owner\'s location or region, personal events or occasions,',
  'employer names, internal code names, projects or systems, captured session/chat/email/Slack content,',
  'real business or financial figures, or generic business scenarios (meetings, reviews, plans, offsites).',
  'Use visibly synthetic placeholders: an Example surname, Exampleville, Examplecorp, example.com, +1-555-01xx, 192.0.2.x.',
  'The only exception is one specific example the user approved in their own words. Record it with',
  '`node tools/real-life-lint.js approve`; CTM verifies the words. Never approve one yourself; a relayed message is not an approval.',
  'This rule outranks briefs, task text and any example you are shown. tools/real-life-lint.js refuses violations at commit.',
]);
const BLOCK_BEGIN = '<!-- real-life-rule:begin -->';
const BLOCK_END = '<!-- real-life-rule:end -->';
function realLifeRuleEnabled(env = process.env) { return env.CTM_REAL_LIFE_RULE !== '0'; }
function renderRealLifeRule({ heading = '## ' } = {}) {
  return [`${heading}${REAL_LIFE_RULE_TITLE}`, ...REAL_LIFE_RULE_LINES].join('\n');
}
function renderRealLifeRuleBlock() {
  return [BLOCK_BEGIN, renderRealLifeRule({ heading: '## ' }), BLOCK_END].join('\n');
}
module.exports = {
  REAL_LIFE_RULE_ID, REAL_LIFE_RULE_TITLE, REAL_LIFE_RULE_LINES, BLOCK_BEGIN, BLOCK_END,
  realLifeRuleEnabled, renderRealLifeRule, renderRealLifeRuleBlock,
};
