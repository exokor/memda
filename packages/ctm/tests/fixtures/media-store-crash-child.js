'use strict';

const fs = require('node:fs');
const { createMediaStore } = require('../../lib/media-store');

const PNG = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]),
  Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]),
]);

(async () => {
  const store = await createMediaStore({
    dataDir: process.argv[2],
    projectEntry: async () => { throw new Error('projection must not run before crash'); },
    scheduleReconcile: () => {},
  });
  const result = await store.saveImage({
    buffer: PNG,
    filename: 'crash.png',
    mimeType: 'image/png',
    requestId: 'crash-request-1',
  });
  fs.writeFileSync(process.argv[3], JSON.stringify({ ready: true, result }));
  setInterval(() => {}, 60_000);
})().catch(error => {
  fs.writeFileSync(process.argv[3], JSON.stringify({ ready: false, error: error?.message || String(error) }));
  process.exitCode = 1;
});
