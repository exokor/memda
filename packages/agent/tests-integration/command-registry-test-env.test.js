'use strict';

// (live-data migration guard): the /test command spawns `sh -c <runner>`
// with the daemon's own env (role memda-daemon, MEMDA_DATA_DIR = the served
// brain). A test runner can start node against that brain, so the child must
// carry MEMDA_BRAIN_OPEN=readonly like every other daemon child spawner.
// Integration-tier: it runs the real handler against a temp Makefile.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CommandRegistry } = require('../tools/command-registry');

describe('/test child env', () => {
  it('runs the test command with MEMDA_BRAIN_OPEN=readonly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cmd-registry-'));
    fs.writeFileSync(path.join(dir, 'Makefile'), 'test:\n\t@echo BRAIN_OPEN=$${MEMDA_BRAIN_OPEN:-unset}\n');
    const saved = process.env.MEMDA_BRAIN_OPEN;
    delete process.env.MEMDA_BRAIN_OPEN;
    try {
      const registry = new CommandRegistry();
      registry.registerBuiltins();
      const result = await registry.execute('/test make test', { cwd: dir });
      assert.match(String(result.reply), /BRAIN_OPEN=readonly/);
    } finally {
      if (saved === undefined) delete process.env.MEMDA_BRAIN_OPEN; else process.env.MEMDA_BRAIN_OPEN = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
