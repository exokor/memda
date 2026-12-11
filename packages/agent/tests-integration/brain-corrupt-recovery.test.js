const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

test('brain init archives corrupt DB and restores newest healthy backup', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-recovery-'));
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const script = `
    const assert = require('assert');
    const fs = require('fs');
    const path = require('path');
    process.env.MEMDA_DATA_DIR = ${JSON.stringify(dataDir)};
    process.env.MEMDA_SQLITE_STORAGE_POLICY = 'warn';
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    const brain = require(${JSON.stringify(path.join(repoRoot, 'packages', 'agent', 'brain.js'))});
    const telemetry = require(${JSON.stringify(path.join(repoRoot, 'packages', 'agent', 'telemetry.js'))});
    const recoveryEvents = [];
    telemetry.track = (event, meta) => {
      if (event === 'brain_recovery') recoveryEvents.push(meta);
    };
    (async () => {
      brain.initDb();
      brain.setKv('recovery_sentinel', 'from-backup');
      const backup = await brain.createBackup('healthy');
      assert.ok(fs.existsSync(backup.backupPath), 'backup exists');
      brain.closeDb(true);
      const dbPath = path.join(${JSON.stringify(dataDir)}, 'memda-brain.db');
      fs.writeFileSync(dbPath, 'not a sqlite database');
      fs.writeFileSync(dbPath + '-wal', 'stale wal');
      fs.writeFileSync(dbPath + '-shm', 'stale shm');
      brain.initDb();
      assert.equal(brain.getKv('recovery_sentinel'), 'from-backup');
      assert.ok(fs.readdirSync(${JSON.stringify(dataDir)}).some((name) => name.includes('.corrupt-')), 'corrupt family archived');
      assert.equal(recoveryEvents.length, 1);
      assert.equal(recoveryEvents[0].action, 'restored_backup');
      assert.equal(recoveryEvents[0].classification, 'sqlite_structural_corruption');
      assert.equal(recoveryEvents[0].db_name, 'memda-brain.db');
      assert.ok(recoveryEvents[0].restored_from.startsWith('memda-brain-'));
      brain.closeDb(true);
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      MEMDA_DATA_DIR: dataDir,
      MEMDA_SQLITE_STORAGE_POLICY: 'warn',
      MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1',
    },
    timeout: 60000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
