'use strict';

// The ONE resolver for where Memda publishes its generic `gws` account routing: the account map, the
// setup-path hint, the token cache and the `gws` wrapper itself.
//
// The discriminator is MEMDA_INSTALL_ROOT, set ONLY by the installer (packages/installer/lib/service.js).
// MEMDA_DATA_DIR / CTM_DATA_DIR are deliberately NOT consulted: a hand-run primary whose storage was
// migrated to a custom data dir sets MEMDA_DATA_DIR, and its routing files must stay where they always were.
//
//   MEMDA_INSTALL_ROOT unset (primary, hand-run, dev):
//     state dir : <home>/.memda/data      map / setup-path / token cache inside it
//     wrapper   : <home>/.memda/bin/gws
//   MEMDA_INSTALL_ROOT set (installer-made instance):
//     state dir : <root>/gws              map / setup-path / token cache inside it
//     wrapper   : <root>/bin/gws          (plus the sidecar <root>/bin/gws.state-dir naming the state dir)
//
// The python wrapper (skills/_bundled/gws-workspace/gws-router) does not derive anything from its own
// location: it reads the sidecar next to the real path of the wrapper, and with no sidecar uses ~/.memda/data.

const os = require('node:os');
const path = require('node:path');

const SIDECAR_NAME = 'gws.state-dir';

function resolveGwsPaths({ env = process.env, homeDir } = {}) {
  const home = homeDir || (env && env.HOME) || os.homedir();
  const installRoot = env && env.MEMDA_INSTALL_ROOT ? path.resolve(env.MEMDA_INSTALL_ROOT) : null;
  // MEMDA_GWS_STATE_DIR is NOT a configuration knob: only the gws wrapper sets it, when it hands the state
  // dir it read from its sidecar to the setup script it spawns. Nothing else should set it.
  const handed = env && env.MEMDA_GWS_STATE_DIR ? path.resolve(env.MEMDA_GWS_STATE_DIR) : null;
  const stateDir = handed || (installRoot ? path.join(installRoot, 'gws') : path.join(home, '.memda', 'data'));
  const binDir = installRoot ? path.join(installRoot, 'bin') : path.join(home, '.memda', 'bin');
  return {
    installRoot,
    dataDir: stateDir,
    stateDir,
    mapFile: path.join(stateDir, 'gws-account-map.json'),
    setupPathFile: path.join(stateDir, 'gws-setup-path'),
    tokenCacheFile: path.join(stateDir, 'gws-token-cache.json'),
    binDir,
    routerBin: path.join(binDir, 'gws'),
    // Written only for an installer-made wrapper; the primary writes none.
    sidecarFile: installRoot ? path.join(binDir, SIDECAR_NAME) : null,
  };
}

module.exports = { resolveGwsPaths, SIDECAR_NAME };
