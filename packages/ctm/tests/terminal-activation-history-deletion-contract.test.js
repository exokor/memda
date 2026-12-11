'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const retiredWire = [
  'terminal-activation-history-applied',
  'terminal-history-nack',
  'terminal-history-seed',
  'seed-part-ack',
  'attach-delta',
  'attach-delta-result',
  'ring-seq-query',
  'ring-seq-result',
];
const retiredClientIdentifiers = [
  'historySeedId',
  'historySeedLineage',
  'historySeedRowHwm',
  'historySeedPrefixFp',
  'terminal-activation-history',
  'seedAppendDecision',
  'createSeedSingleFlight',
  'ResumeL0Cache',
  'ResumeDeltaReattach',
  '_applyL0CacheFrame',
  '_tryDeltaReattach',
  '_restoreTerminalHistoryCredential',
  '_onTerminalActivationLiveFrameRendered',
];
const retiredFiles = [
  'lib/terminal-activation-v2.js',
  'lib/activation-payload-plan.js',
  'lib/terminal-history-recovery.js',
  'lib/activation-retarget.js',
  'lib/session-runtime/baseline-server-adapter.js',
  'lib/output-ring-buffer.js',
  'public/js/resume-l0-cache.js',
  'public/js/resume-delta-reattach.js',
];

function productionFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['bin', 'docs', 'node_modules', 'tests', 'tests-integration', 'tests-e2e'].includes(entry.name)) return [];
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return productionFiles(file);
    return /\.(?:html|js|json)$/.test(entry.name) ? [file] : [];
  });
}

test('V2 history transaction is retired; bootstrap and StateSync are the only terminal handoff', () => {
  for (const relative of retiredFiles) {
    assert.equal(fs.existsSync(path.join(ROOT, relative)), false, `${relative} must be deleted`);
  }
  for (const file of productionFiles(ROOT)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const wire of retiredWire) {
      assert.equal(text.includes(wire), false, `${path.relative(ROOT, file)} retains ${wire}`);
    }
    if (/[/\\]public[/\\]/.test(file)) {
      for (const identifier of retiredClientIdentifiers) {
        assert.equal(text.includes(identifier), false, `${path.relative(ROOT, file)} retains ${identifier}`);
      }
    }
  }
});
