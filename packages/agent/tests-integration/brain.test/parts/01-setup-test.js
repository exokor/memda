const S = require('../state');
const path = require('path');
const fs = require('fs');
const os = require('os');



function setupTestDb() {
  S.testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-test-'));
  S.testDbPath = path.join(S.testDir, 'test-brain.db');
  S.brain.initDb(S.testDbPath);
}

function teardownTestDb() {
  try { S.brain.closeDb(); } catch (_) {}
  if (S.testDir && fs.existsSync(S.testDir)) {
    fs.rmSync(S.testDir, { recursive: true, force: true });
  }
}
exports.setupTestDb = setupTestDb;
exports.teardownTestDb = teardownTestDb;
