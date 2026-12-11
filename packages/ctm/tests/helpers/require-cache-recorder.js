'use strict';
// Preloaded (node -r) into a real session host by tests/host-closure-frozen.test.js. Records
// Object.keys(require.cache).length when the host sends 'ready' and again on SIGTERM so the test
// can prove nothing is lazily loaded after startup (the closure hash would otherwise be stale).
const fs = require('node:fs');

const out = process.env.TEST_CACHE_RECORD_FILE;
const records = [];
function record(label) {
  records.push({ label, size: Object.keys(require.cache).length });
  fs.writeFileSync(out, JSON.stringify(records));
}
const origSend = process.send;
if (typeof origSend === 'function') {
  process.send = function patched(msg, ...rest) {
    if (msg && msg.type === 'ready') record('ready');
    return origSend.call(this, msg, ...rest);
  };
}
// A SIGTERM listener suppresses the default exit; the host installs none of its own.
process.on('SIGTERM', () => { record('sigterm'); process.exit(0); });
