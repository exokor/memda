'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function useTempMemdaSessionsDir(prefix = 'memda-test-sessions-') {
  const previous = process.env.MEMDA_SESSIONS_DIR;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  process.env.MEMDA_SESSIONS_DIR = dir;

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    if (previous == null) delete process.env.MEMDA_SESSIONS_DIR;
    else process.env.MEMDA_SESSIONS_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  process.once('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  return { dir, cleanup };
}

module.exports = { useTempMemdaSessionsDir };
