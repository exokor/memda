'use strict';

// The switch's whole-tree quiet check (no separate quiesced rehearsal, so
// the switch's own apply is the quiesced proof). The database fingerprints (index.js
// sourceChangedRefusals) cover only the source DBs, and they are compared before the file step copies
// everything else. Quiesce stops only the legacy services; another writer (a still-running agent
// session's hook spooling into the data dir, a plugin CLI, a user's shell) can change a file during
// or after the copy, and that write would be lost. So the apply walks the WHOLE source right after the
// down-check and again after verify-files, and any difference refuses.
//
// The signature is cheap on purpose (no content hash, which would add minutes of downtime on a large
// home): a file by size and mtime (every write moves the mtime), a link by its target, a directory by
// presence, a socket/fifo/device by type. A SQLite `-shm` file is excluded, as in the rehearsal check
// (a read-only reader updates its read marks; it never holds data).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function specialType(st) {
  if (st.isSocket()) return 'socket';
  if (st.isFIFO()) return 'fifo';
  return 'device';
}

/** rel path -> signature, for every entry under `root` (never opens a file). */
function lightTree(root, fsImpl = fs) {
  const out = new Map();
  const walk = (dir, rel) => {
    let names;
    try {
      names = fsImpl.readdirSync(dir).sort();
    } catch {
      out.set(rel || '.', 'unreadable'); // REPORT: the plan stage already refused an unreadable source path
      return;
    }
    for (const name of names) {
      if (name.endsWith('-shm')) continue;
      const abs = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      let st;
      try {
        st = fsImpl.lstatSync(abs);
      } catch {
        continue; // expected: vanished between readdir and lstat; the second walk shows it as gone
      }
      if (st.isSymbolicLink()) {
        let target = '';
        try { target = fsImpl.readlinkSync(abs); } catch { target = '?'; /* expected: an unreadable link is still a link */ }
        out.set(relPath, `link\u0000${target}`);
      } else if (st.isDirectory()) {
        out.set(relPath, 'dir');
        walk(abs, relPath);
      } else if (st.isFile()) {
        out.set(relPath, `file\u0000${st.size}\u0000${st.mtimeMs}`);
      } else {
        out.set(relPath, `special\u0000${specialType(st)}`);
      }
    }
  };
  walk(root, '');
  return out;
}

/** A digest of a tree (count + sha256 of the sorted entries): what a RESUMED run can still compare. */
function treeDigest(tree) {
  const hash = crypto.createHash('sha256');
  for (const key of [...tree.keys()].sort()) hash.update(`${key}\u0001${tree.get(key)}\n`);
  return { entries: tree.size, sha256: hash.digest('hex') };
}

/** Every path added, removed or changed between two trees, sorted. */
function treeChanges(before, after) {
  const out = [];
  for (const [rel, sig] of before) if (after.get(rel) !== sig) out.push(rel);
  for (const rel of after.keys()) if (!before.has(rel)) out.push(rel);
  return out.sort();
}

// After the file step: did ANY source path change since the down-check? A write that landed after the
// snapshot is not in the copy, so it refuses (the services are down; no live-write class is exempt).
function sourceTreeRefusals(fingerprints, sourceRoot, fsImpl) {
  if (!fingerprints || !sourceRoot) return [];
  const after = lightTree(sourceRoot, fsImpl);
  const hint = 'those writes are not in the copy: stop every writer (agent sessions and their hooks, plugin CLIs) and run --apply again';
  if (fingerprints.tree) {
    const changed = treeChanges(fingerprints.tree, after);
    return changed.length ? [`the source changed after the services were stopped (${changed.length} path(s)): ${changed.slice(0, 20).join(', ')}; ${hint}`] : [];
  }
  if (fingerprints.treeDigest) {
    const now = treeDigest(after);
    return now.sha256 === fingerprints.treeDigest.sha256 ? [] : [`the source changed after the services were stopped (resumed run: ${now.entries} entries now, ${fingerprints.treeDigest.entries} at the snapshot; names are not kept across a resume); ${hint}`];
  }
  return [];
}

module.exports = { lightTree, treeDigest, treeChanges, sourceTreeRefusals };
