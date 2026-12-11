'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PNG = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]),
  Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]),
]);

function legacyCancellationWorld(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-legacy-cancel-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'journal-cancel.jsonl');
  fs.writeFileSync(file, JSON.stringify({ journalId: 'cancel-1', kind: 'terminal-draft-request-cancel',
    sessionId: 'session', clientRequestId: 'request', tsMs: 1 }) + '\n');
  let context = {};
  const callbacks = { getDirectory: () => dir, getContext: () => context };
  return { dir, file, callbacks, changeContext: () => { context = {}; } };
}

module.exports = { PNG, legacyCancellationWorld };
