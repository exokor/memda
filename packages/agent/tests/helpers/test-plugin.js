'use strict';

// Load a throwaway plugin (fictional, e.g. "acme") into the shared plugin host for one
// test file. Call from before(); call the returned reset() from after().
//
//   const plugin = loadTestPlugin(`api.mcp.registerManagedServer({ name: 'acme-helpers' });`);
//   ...
//   plugin.reset();

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pluginHost = require('@memda/shared/plugin-host');

const SILENT = { log() {}, warn() {}, error() {} };

function loadTestPlugin(activateBody, { id = 'acme-test' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-test-plugin-'));
  const file = path.join(dir, 'plugin.js');
  fs.writeFileSync(file, `module.exports = { id: ${JSON.stringify(id)}, apiVersion: 1, activate(api) {\n${activateBody}\n} };\n`);
  const status = pluginHost.loadPlugins({ host: 'test', force: true, env: { MEMDA_PLUGINS: file }, home: dir, logger: SILENT });
  const failed = status.plugins.filter((plugin) => plugin.status !== 'active');
  if (failed.length) throw new Error(`test plugin failed: ${failed.map((plugin) => plugin.error).join('; ')}`);
  return {
    file,
    status,
    reset() {
      pluginHost.resetPluginHost();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

module.exports = { loadTestPlugin };
