'use strict';

// "CTM's data dir", computed the way CTM computes it for itself
// (packages/ctm/lib/data-dir.js:17-21) but from a GIVEN env object.
//
// Call it in the Memda DAEMON (the process that serves POST /api/memda/sync/v2/join/import),
// NEVER in the brain-owner worker: the owner's env is a deliberate whitelist
// (lib/brain-owner-env.js) that sets MEMDA_DATA_DIR to the brain's own directory and drops
// CTM_DATA_DIR, so resolving the inbox root there names the wrong directory — which is
// exactly the fault this guards against (every join import refused JOIN_PATH_INVALID while CTM wrote its
// snapshots to the CTM inbox). The daemon resolves the root and passes it down as `dataDir`
// (http/sync-api.js _handleV2JoinImport → brain/brain-join.js isInsideJoinInbox).

const os = require('node:os');
const path = require('node:path');
const { strFlag } = require('./env-flags');

// CTM_DATA_DIR, then MEMDA_DATA_DIR (memda's own override, honoured by CTM's resolver too so a
// single value works for both processes), then <HOME>/.memda/data. An empty — or
// whitespace-only — value counts as unset, matching CTM's truthiness test on the raw value.
function resolveCtmDataDir(env = process.env) {
  const override = String(env.CTM_DATA_DIR || env.MEMDA_DATA_DIR || '').trim();
  if (override) return path.resolve(override);
  return path.resolve(env.HOME || os.homedir(), '.memda', 'data');
}

// THIS process's data dir, the same formula and the same flag reader (tools/lib-env-flags-core.js) as
// packages/ctm/lib/data-dir.js's getDataDir/getDefaultDataDir. Memda's runtime requires these
// instead of CTM's copy: Memda must load with no packages/ctm on disk
// (tests-integration/no-ctm-require.test.js; the create-memda install ships without it).
function getDataDir() {
  const override = strFlag('CTM_DATA_DIR', '') || strFlag('MEMDA_DATA_DIR', '');
  if (override) return path.resolve(override);
  return path.resolve(os.homedir(), '.memda', 'data');
}

function getDefaultDataDir(homeDir) {
  return path.resolve(homeDir || os.homedir(), '.memda', 'data');
}

module.exports = { resolveCtmDataDir, getDataDir, getDefaultDataDir };
