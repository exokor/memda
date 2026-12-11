'use strict';

// One small JSON file per session holding the hook-declared background set and the agent PTY pid it belongs to, so a CTM
// restart that adopts the live PTY can rebuild the ledger's background set. Calls for one session run strictly in order.

const nodePath = require('path');

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function createStore({ dir, fsp = require('fs').promises } = {}) {
  const chains = new Map();
  let seq = 0;
  const fileOf = (id) => nodePath.join(dir, `${id}.json`);

  // Runs `job` after every earlier call for the same session settled; the chain entry is dropped once it is the last.
  function enqueue(id, job) {
    const prev = chains.get(id) || Promise.resolve();
    const run = prev.then(job);
    const tail = run.then(() => {}, () => {});
    chains.set(id, tail);
    tail.then(() => { if (chains.get(id) === tail) chains.delete(id); });
    return run;
  }

  const failure = (err) => ({ ok: false, error: err && err.message ? err.message : String(err || '') });

  function write(sessionId, record) {
    if (!ID_RE.test(String(sessionId))) return Promise.resolve({ ok: false, error: 'invalid-session-id' });
    return enqueue(sessionId, async () => {
      const file = fileOf(sessionId);
      const tmp = `${file}.${process.pid}.${++seq}.tmp`;
      try {
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(tmp, JSON.stringify(record));
        await fsp.rename(tmp, file);
        return { ok: true };
      } catch (err) {
        await fsp.unlink(tmp).catch(() => { /* expected: the temp file may never have been created */ });
        return failure(err);
      }
    });
  }

  function read(sessionId) {
    if (!ID_RE.test(String(sessionId))) return Promise.resolve(null);
    return enqueue(sessionId, async () => {
      let text;
      try {
        text = await fsp.readFile(fileOf(sessionId), 'utf8');
      } catch (err) {
        if (err && err.code === 'ENOENT') return null;
        throw err;
      }
      try {
        const parsed = JSON.parse(text);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch { return null; /* expected: a torn or hand-edited file reads as absent */ }
    });
  }

  function remove(sessionId) {
    if (!ID_RE.test(String(sessionId))) return Promise.resolve({ ok: false, error: 'invalid-session-id' });
    return enqueue(sessionId, async () => {
      try {
        await fsp.unlink(fileOf(sessionId));
        return { ok: true };
      } catch (err) {
        if (err && err.code === 'ENOENT') return { ok: true };
        return failure(err);
      }
    });
  }

  return { write, read, remove };
}

module.exports = { createStore };
