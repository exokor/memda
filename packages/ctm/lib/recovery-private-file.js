'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hostRegistryDir } = require('./host-registry');

// Private operator evidence is data, never a path permission or executable.
async function readPrivateJson(file, { maxBytes = 128 * 1024 } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.length > 4096) throw new Error('absolute private evidence path required');
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size < 2 || stat.size > maxBytes || stat.nlink !== 1) throw new Error('unsafe private evidence file');
    const bytes = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset > maxBytes || offset !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('private evidence changed during read');
    return JSON.parse(bytes.subarray(0, offset).toString('utf8'));
  } finally { await handle.close(); }
}

// Normal registry discovery cleans malformed files up. Recovery must instead
// preserve unreadable evidence and hold admission; never unlink while guessing.
async function readRecoveryHostRecords(dataDir) {
  const dir = hostRegistryDir(dataDir);
  let names;
  try {
    const stat = await fs.promises.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('unsafe recovery registry directory');
    names = await fs.promises.readdir(dir);
  } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const records = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name === 'crash-log.json' || name.endsWith('-stall.json')) continue;
    const record = await readPrivateJson(path.join(dir, name));
    if (!record || typeof record.hostId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(record.hostId) || name !== `${record.hostId}.json` || !Number.isSafeInteger(record.pid) || record.pid <= 0 || !['pool', 'dedicated'].includes(record.kind) || typeof record.socketPath !== 'string' || !path.isAbsolute(record.socketPath) || !Array.isArray(record.sessionIds) || record.sessionIds.length > 4096 || record.sessionIds.some((id) => typeof id !== 'string' || !id || id.length > 256)) throw new Error('invalid recovery host record');
    records.push(record);
  }
  return records;
}

module.exports = { readPrivateJson, readRecoveryHostRecords };
