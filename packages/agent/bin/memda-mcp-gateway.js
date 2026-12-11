#!/usr/bin/env node
'use strict';

// The mcp-gateway CLI block: user-facing
// `memda mcp-gateway enable|disable|status` — a standalone script under
// packages/agent/bin/ (same convention as bin/memda-mcp-stdio.js: no shared `memda`
// dispatcher exists in this repo, each user-facing command is its own
// bin/memda-*.js entry point).

const path = require('node:path');

const {
  DEFAULT_GATEWAY_PORT,
  enableGateway,
  disableGateway,
  gatewayStatus,
} = require('../lib/mcp-gateway-migrate');
const { resolvePort } = require('../lib/mcp-gateway-client');
const { resolveHomeDirectory } = require('../lib/client-config-lock');
const { ClientConfigError } = require('../lib/mcp-client-config');
const secureFs = require('@memda/shared/platform/secure-fs');

// Win32 boot roots:
// `memda mcp-gateway enable|disable` acquires the client-config lock (enableGateway /
// disableGateway -> shared `withClientConfigLock`), and on win32 the lock admits a directory by
// containment in a root THIS process verified at boot (`packages/shared/platform/secure-fs.js`
// `assertPrivate`). No root was registered here, so every win32 acquire refused with
// `ROOTS_UNVERIFIED` and the CLI could not migrate or restore anything. `packages/agent/server.js:20`,
// `packages/ctm/server.js:17` and `packages/installer/bin/mcp-inject.js` (`verifyMcpBootRoots`)
// all register their roots the same way; this third lock-taking process copies that pattern and
// resolves the home through the LOCK's own resolver, so the verified root is exactly the directory
// the lock will then resolve. On POSIX `verifyBootRoots` returns `{ skipped: 'posix' }` untouched.
//
// A failure is a TYPED refusal (the lock's own "unavailable" code, one call later), never a raw
// throw: its `step` says WHERE without carrying a path or a SID.
function verifyGatewayCliBootRoots(opts = {}) {
  const home = resolveHomeDirectory({ homeDir: opts.homeDir });
  try {
    return secureFs.verifyBootRoots({
      platform: opts.platform || process.platform,
      dataRoot: path.join(home, '.memda'),
      home,
      runSync: opts.runSync,
      fs: opts.fs,
    });
  } catch {
    // The native failure is reported as the lock's own refusal, not re-thrown: its detail names a
    // path or a SID. `lock_ancestor` is the lock phase whose admission this registration satisfies.
    throw new ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', { step: 'lock_ancestor' });
  }
}

function fetchLiveStatus({ port, timeoutMs = 800 }) {
  const http = require('http');
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/_status', timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) return resolve({ reachable: false });
          resolve({ reachable: true, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch {
          resolve({ reachable: false });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ reachable: false }); });
    req.on('error', () => resolve({ reachable: false }));
  });
}

async function runEnable() {
  verifyGatewayCliBootRoots();
  const port = resolvePort(process.env);
  const result = await enableGateway({ port });
  if (result.alreadyMigrated) {
    console.log(`[memda mcp-gateway] already enabled (${result.discovered} managed server(s) already on the gateway)`);
  } else {
    console.log(`[memda mcp-gateway] migrated ${result.migrated} server entr${result.migrated === 1 ? 'y' : 'ies'} to the gateway on port ${port}`);
  }
  // This CLI process is separate from the running gateway daemon and
  // cannot message it directly — but the gateway watches its own config file
  // (fs.watch, MEMDA_GATEWAY_CONFIG_RELOAD, default ON) and picks up this
  // rewrite on its own, so no explicit reload call is needed here.
  console.log('[memda mcp-gateway] the running gateway will hot-reload this config automatically via its file watcher (no restart needed)');
  return 0;
}

async function runDisable() {
  verifyGatewayCliBootRoots();
  const result = await disableGateway({});
  if (result.reason === 'no_manifest') {
    console.log('[memda mcp-gateway] nothing to restore — gateway was never enabled');
  } else {
    console.log(`[memda mcp-gateway] restored ${result.restored} server entr${result.restored === 1 ? 'y' : 'ies'} from ${result.snapshotDir || 'snapshot'}`);
  }
  return 0;
}

async function runStatus() {
  const port = resolvePort(process.env);
  const result = await gatewayStatus({ port, fetchStatus: fetchLiveStatus });
  console.log(`[memda mcp-gateway] port ${result.port}`);
  console.log(`[memda mcp-gateway] gateway process: ${result.live?.reachable ? 'reachable' : 'unreachable'}`);
  const migrated = result.migratedNames || [];
  console.log(`[memda mcp-gateway] configured gateway servers: ${migrated.length ? migrated.join(', ') : '(none)'}`);
  if (result.drift.length) {
    console.log(`[memda mcp-gateway] drift — managed servers still on stdio:`);
    for (const d of result.drift) {
      console.log(`  - ${d.name} (${d.client}, ${d.scope})`);
    }
  } else {
    console.log('[memda mcp-gateway] no drift — all discovered managed servers are on the gateway');
  }
  return 0;
}

async function main() {
  const cmd = process.argv[2];
  switch (cmd) {
    case 'enable':
      return runEnable();
    case 'disable':
      return runDisable();
    case 'status':
      return runStatus();
    default:
      console.error('usage: memda-mcp-gateway.js <enable|disable|status>');
      return 1;
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((err) => {
    console.error(`[memda mcp-gateway] ${err.message}`);
    process.exit(1);
  });
}

module.exports = { main, verifyGatewayCliBootRoots };
