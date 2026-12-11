'use strict';
// Seed a render-harness run's ownership record WITHOUT booting a CTM + fake Memda pair.
//
// `withRealHarness()` in tests-integration/render-dev-server-identity.test.js drives the real
// harness once per case, and its first act used to be `devServer.globalSetup()`: that boots a full
// real pair (dev-server.js globalSetup -> _startReservedPair -> startFake/startCtm) which the very
// next `devServer.freshServerForFile(fileKey)` stops again on its cold path (dev-server.js:2038-2073
// -- _stopPairAndWaitPorts + _bootFreshPair). The boot was paid for and thrown away, six times per
// file run.
//
// Measured on a loaded host: globalSetup's cold pair boot and the freshServerForFile stop that
// undoes it each cost several seconds, so a large share of the file run is spent booting a pair that
// is immediately thrown away -- proportionally more under host saturation, which is what pushed the
// file past its integration budget.
//
// The record written here has exactly the shape globalSetup() writes before any pair exists
// (dev-server.js:1134/1147: port, memdaPort, dataDir, serverRoot, server:null, fakeMemda:null,
// fileKey:null, fileSeq:0) and is validated with the harness's own `_validateServerInfo`, so
// globalTeardown() and every later freshServerForFile() see an ordinary "run started, no pair
// booted yet" state -- the stale pair-vs-null stop, the reap, and the spare path all behave as they
// did after a real globalSetup. Nothing else changes.
//
// No child is spawned. The two port numbers come from the harness's own allocator and are released
// immediately, so they are valid-but-free (the record must still pass _validateServerInfo) and the
// next freshServerForFile reserves its own pair exactly as it did after globalSetup.

const fs = require('node:fs');
const devServer = require('./dev-server.js');

async function seedRunWithoutPair() {
  devServer.resolveRunId();
  const portFile = devServer.PORT_FILE;
  process.env.CTM_RENDER_PORT_FILE = portFile;
  process.env.CTM_RENDER_LOG_FILE = devServer.LOG_FILE;

  // Defense-in-depth sweep, exactly as globalSetup does before it starts a pair.
  await devServer.reapOrphanedFakeMemdaHelpers();

  const dataDir = devServer.DATA_DIR;
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* expected: a leftover dir from an earlier case is best-effort removed; the mkdir below is the real precondition */ }
  fs.mkdirSync(dataDir, { recursive: true });

  const reserved = await devServer._reserveFreePortPair();
  const { port, memdaPort } = reserved;
  await reserved.closeAll();

  const info = {
    port,
    memdaPort,
    dataDir,
    serverRoot: devServer.resolveServerRoot().root,
    server: null,
    fakeMemda: null,
    fileKey: null,
    fileSeq: 0,
  };
  devServer._validateServerInfo(info);
  fs.writeFileSync(portFile, JSON.stringify(info));
  return info;
}

module.exports = { seedRunWithoutPair };
