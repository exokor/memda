'use strict';

// A minimal real LSP stdio server. It records receipt of initialize, then waits
// for the test's release sentinel before replying. This creates a deterministic
// window where LSPManager has spawned the process but has not published a client.

const fs = require('node:fs');
const { waitFor } = require('../../../../tools/wait-for');
const {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} = require('vscode-jsonrpc/node');

const [readyPath, releasePath, exitedPath, rejectPath] = process.argv.slice(2);

function writeMarker(markerPath, contents = `${process.pid}\n`) {
  const temporaryPath = `${markerPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, contents);
  fs.renameSync(temporaryPath, markerPath);
}

process.on('exit', () => {
  try { writeMarker(exitedPath); } catch { /* expected: fixture temp directory may already be gone during forced harness cleanup */ }
});

process.once('SIGTERM', () => {
  writeMarker(exitedPath);
  process.exit(0);
});

const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);

connection.onRequest('initialize', async (params) => {
  writeMarker(readyPath, `${JSON.stringify({ serverPid: process.pid, clientProcessId: params.processId, initializationOptions: params.initializationOptions })}\n`);
  await waitFor(() => fs.existsSync(releasePath), { label: 'fixture initialize release' });
  if (rejectPath && fs.existsSync(rejectPath)) throw new Error('fixture initialization rejected');
  return { capabilities: {} };
});

connection.listen();
