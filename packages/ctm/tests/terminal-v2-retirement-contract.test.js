'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');

function productionFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['bin', 'docs', 'node_modules', 'tests', 'tests-integration', 'tests-e2e'].includes(entry.name)) return [];
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return productionFiles(file);
    return /\.(?:html|js)$/.test(entry.name) ? [file] : [];
  });
}

test('production has no terminal activation/history state machine or worker delivery API', () => {
  // Geometry V2 remains a deliberate wire-compatibility name until its independent
  // protocol migration. This contract bans only the retired activation/history stack.
  const forbidden = /_terminalActivationV2|TerminalActivationController|terminalActivationV2|CTM_TERMINAL_ACTIVATION_V2|terminal-activate-v2|terminal-activation-v2|terminal-activation-(?:history|live)|terminal-history-(?:seed|pending|unchanged|unavailable|nack)|seed-part-ack|activation-delivery-|beginActivationDelivery|grantActivationFrame|pauseActivationDelivery|resumeActivationDelivery|commitActivationPresentation|cancelActivationDelivery|onActivationTimeout/;
  for (const file of productionFiles(ROOT)) {
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, forbidden, path.relative(ROOT, file));
  }
});
