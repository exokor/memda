'use strict';

const fs = require('fs');
const path = require('path');

const WAL_MAX_SIZE = 10 * 1024 * 1024;
const WAL_MAX_FILES = 5;
// Retained as an exported compatibility symbol. Durable audit records no longer
// accept any of these fields (or hashes of them).
const WAL_REDACT_KEYS = new Set(['content', 'text', 'body', 'message', 'answer', 'meta', 'payload']);

function createWriteAuditLog({ dataDir, getDataDir = null, maxSize = WAL_MAX_SIZE, maxFiles = WAL_MAX_FILES } = {}) {
  let walStream = null;
  let currentBytes = 0;
  let rotating = false;
  let pending = [];

  function getWalPath() {
    const resolvedDir = typeof getDataDir === 'function' ? getDataDir() : dataDir;
    return path.join(resolvedDir || process.env.MEMDA_DATA_DIR, 'brain-wal.jsonl');
  }

  function safeLabel(value, fallback) {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[a-z0-9_.:-]{1,64}$/.test(normalized) ? normalized : fallback;
  }

  function payloadFreeRecord(operation, table, data) {
    const numeric = (name, aliases = []) => {
      for (const key of [name, ...aliases]) {
        if (Number.isFinite(Number(data?.[key]))) return Math.max(0, Math.trunc(Number(data[key])));
      }
      return 0;
    };
    return {
      ts: new Date().toISOString(),
      op: safeLabel(operation, 'write'),
      table: safeLabel(table, 'unknown'),
      result: safeLabel(data?.result || data?.status, 'ok'),
      rows: numeric('rows', ['count', 'inserted', 'updated', 'deleted']),
      duration_ms: numeric('duration_ms', ['durationMs']),
    };
  }

  function pruneRotated(walPath) {
    const dir = path.dirname(walPath);
    const prefix = `${path.basename(walPath, '.jsonl')}.`;
    const files = fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith('.jsonl'))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const name of files.slice(Math.max(0, Number(maxFiles) || 0))) {
      fs.unlinkSync(path.join(dir, name));
    }
  }

  function openStream(walPath) {
    fs.mkdirSync(path.dirname(walPath), { recursive: true, mode: 0o700 });
    try { currentBytes = fs.statSync(walPath).size; } catch { currentBytes = 0; }
    walStream = fs.createWriteStream(walPath, { flags: 'a', mode: 0o600 });
    walStream.on('error', (err) => {
      console.error('[write-audit] stream error:', err.message);
      walStream = null;
      currentBytes = 0;
    });
  }

  function appendLine(line) {
    const walPath = getWalPath();
    const bytes = Buffer.byteLength(line);
    if (rotating) { pending.push(line); return; }
    if (!walStream) openStream(walPath);
    if (currentBytes > 0 && currentBytes + bytes > maxSize) {
      rotating = true;
      pending.push(line);
      const closing = walStream;
      walStream = null;
      closing.end(() => {
        try {
          const rotated = walPath.replace('.jsonl', `.${Date.now()}.jsonl`);
          fs.renameSync(walPath, rotated);
          pruneRotated(walPath);
        } catch (err) {
          if (err?.code !== 'ENOENT') console.error('[write-audit] rotation failed:', err.message);
        }
        currentBytes = 0;
        rotating = false;
        const queued = pending;
        pending = [];
        for (const queuedLine of queued) appendLine(queuedLine);
      });
      return;
    }
    currentBytes += bytes;
    walStream.write(line);
  }

  function logWrite(operation, table, data) {
    try {
      appendLine(`${JSON.stringify(payloadFreeRecord(operation, table, data))}\n`);
    } catch (err) {
      console.error('[write-audit] logWrite failed:', err.message);
    }
  }

  function close() {
    return new Promise((resolve) => {
      const finish = () => {
        if (rotating) { setTimeout(finish, 5); return; }
        if (!walStream) { resolve(); return; }
        const closing = walStream;
        walStream = null;
        closing.end(resolve);
      };
      finish();
    });
  }

  return { close, logWrite };
}

module.exports = { WAL_MAX_FILES, WAL_MAX_SIZE, WAL_REDACT_KEYS, createWriteAuditLog };
