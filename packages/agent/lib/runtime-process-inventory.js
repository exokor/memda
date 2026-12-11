'use strict';

const { execFile } = require('node:child_process');
const { processInventoryEnabled } = require('./diagnostics-flags');

function _runPgrep(pattern, timeoutMs = 1000, execFn = execFile) {
  return new Promise((resolve) => {
    execFn('pgrep', ['-fl', pattern], { timeout: timeoutMs }, (err, stdout) => {
      if (err && err.code !== 1) {
        resolve({ ok: false, error: err.message, processes: [] });
        return;
      }
      const processes = String(stdout || '')
        .split(/\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const match = line.match(/^(\d+)\s+(.*)$/);
          return match ? { pid: Number(match[1]), command: match[2].slice(0, 500) } : { pid: 0, command: line.slice(0, 500) };
        });
      resolve({ ok: true, processes });
    });
  });
}

// The `mcp_scan` pattern group and its bespoke `ps`-based
// `mcp-scan/run.js` collector went with the bundled mcp-scan skill and the
// legacy MCP tab. The two remaining groups (the daemon and the runtime worker)
// are the only Memda-spawned process families left to inventory.
async function getRuntimeProcessInventory(options = {}) {
  if (!processInventoryEnabled(options.env || process.env)) {
    return { enabled: false, processes: [] };
  }
  const timeoutMs = Math.max(250, Math.min(5000, Number(options.timeoutMs) || 1000));
  const execFn = options.execFile || execFile;
  const patterns = [
    { key: 'daemon', pattern: 'Memda memda' },
    { key: 'runtime_worker', pattern: 'memda-runtime-worker' },
  ];
  const groups = {};
  for (const item of patterns) {
    groups[item.key] = await _runPgrep(item.pattern, timeoutMs, execFn);
  }
  return {
    enabled: true,
    generated_at: new Date().toISOString(),
    groups,
  };
}

module.exports = {
  getRuntimeProcessInventory,
};
