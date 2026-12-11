#!/usr/bin/env node
'use strict';

// node-sqlite-in-process ratchet lint.
//
// WHY. SQLite's unix VFS takes POSIX advisory locks, and POSIX releases EVERY lock a process holds on
// a file when the process closes ANY fd on that file. SQLite keeps those locks safe only while every
// connection on a file shares ONE SQLite library instance — its in-process unix-inode table. Node ships
// a SECOND, bundled SQLite as `node:sqlite` (`DatabaseSync`). Code loaded into the long-running CTM
// server (or the Memda daemon) that opens a live DB — or its `-wal`/`-shm` — through `node:sqlite`
// therefore drops the process's own better-sqlite3 locks; the next process to open and close the file
// believes it is the last connection, checkpoints, and unlinks the WAL/SHM. The server keeps writing
// into the now-unlinked files and serves `SQLITE_IOERR_SHORT_READ` / "no such table" until restarted.
//
// WHAT IT REFUSES. A `require('node:sqlite')` (or `import … from 'node:sqlite'`) anywhere in the
// scanned roots, UNLESS the file is named in the allowlist with a per-entry reason. The scanned roots
// default to CTM's SERVER-LOADED trees (`server.js`, `server/`, `lib/`, `db/`, `workers/`); `bin/`
// CLIs and `tests*` are out of scope — a short-lived CLI process that never also holds a
// better-sqlite3 connection on the same file is not the incident. Pass `--root` to scan another tree
// (the Memda daemon's roots, when it is affected).
//
// The allowlist is JSON: `{ "entries": [ { "file": "<repo-relative path>", "reason": "<why>" } ] }`.
// An entry that no longer matches a scanned `node:sqlite` use is reported as stale and FAILS the lint,
// so the list cannot accumulate dead exemptions (the ratchet convention this repo's other lints use).
//
// Usage:
//   node tools/node-sqlite-in-process-lint.js [--allow <json>] [--root <dir-or-file>]... [--report]
// Exit 0 clean, 1 a violation (or a stale allowlist entry), 2 usage.

const fs = require('node:fs');
const path = require('node:path');
// Comments are blanked (line structure preserved) before the scan, so prose that MENTIONS
// `require('node:sqlite')` — like this file's own header — is not a violation, while strings and
// regex literals stay intact (so a real `require('node:sqlite')` still matches).
const { stripComments } = require('./lib/lint-mask.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
// The require of the bundled SQLite. `require.resolve` is included so `require.resolve('node:sqlite')`
// (a dynamic-loader pattern) is caught too; the `import … from 'node:sqlite'` form is caught below.
const REQUIRE_RE = /require\s*\(\s*['"]node:sqlite['"]\s*\)/;
const RESOLVE_RE = /require\.resolve\s*\(\s*['"]node:sqlite['"]\s*\)/;
const IMPORT_RE = /(?:^|[^\w.])import\s+[^;]*?from\s*['"]node:sqlite['"]/;
const DYNAMIC_IMPORT_RE = /import\s*\(\s*['"]node:sqlite['"]\s*\)/;

// CTM's SERVER-LOADED trees. A `bin/` CLI or a test is deliberately NOT here (see the header).
const DEFAULT_ROOTS = Object.freeze([
  'packages/ctm/server.js',
  'packages/ctm/server',
  'packages/ctm/lib',
  'packages/ctm/db',
  'packages/ctm/workers',
]);

function parseArgs(argv) {
  const opts = { allow: null, roots: [], report: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow') { opts.allow = argv[i + 1]; i += 1; continue; }
    if (arg === '--root') { opts.roots.push(argv[i + 1]); i += 1; continue; }
    if (arg === '--report') { opts.report = true; continue; }
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

/** Absolute path for a CLI path argument (resolved against the caller's cwd, like the other lints). */
function resolveCliPath(p) {
  return path.resolve(process.cwd(), p);
}

/** Absolute path for a DEFAULT root, which is written repo-relative in this file. */
function resolveRepoPath(p) {
  return path.resolve(REPO_ROOT, p);
}

/** Every source file under a root, a root that is a directory walked recursively (node_modules skipped). */
function collectFiles(root) {
  const out = [];
  let stat;
  try { stat = fs.statSync(root); } catch { return out; }
  if (stat.isFile()) { out.push(root); return out; }
  if (!stat.isDirectory()) return out;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

/** One violation per line of `source` that requires/imports node:sqlite (comments are ignored). */
function scanFileForNodeSqlite(source) {
  const hits = [];
  const lines = stripComments(String(source)).split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (REQUIRE_RE.test(line) || RESOLVE_RE.test(line) || IMPORT_RE.test(line) || DYNAMIC_IMPORT_RE.test(line)) {
      hits.push({ line: i + 1, text: line.trim() });
    }
  }
  return hits;
}

function loadAllowlist(allowPath) {
  if (!allowPath) return [];
  let raw;
  try {
    raw = fs.readFileSync(resolveCliPath(allowPath), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error(`allowlist not found: ${allowPath}`);
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`allowlist is not valid JSON (${allowPath}): ${error.message}`);
  }
  const entries = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.entries) ? parsed.entries : null);
  if (!entries) throw new Error(`allowlist must be an array or { entries: [...] }: ${allowPath}`);
  for (const entry of entries) {
    if (!entry || typeof entry.file !== 'string' || !entry.file) {
      throw new Error(`every allowlist entry needs a "file": ${allowPath}`);
    }
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
      throw new Error(`allowlist entry ${entry.file} needs a non-empty "reason": ${allowPath}`);
    }
  }
  return entries;
}

function main(argv = process.argv.slice(2), io = process) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    io.stderr.write(`[node-sqlite-in-process] ${error.message}\n`);
    return 2;
  }
  if (opts.help) {
    io.stdout.write('usage: node tools/node-sqlite-in-process-lint.js [--allow <json>] [--root <path>]... [--report]\n');
    return 0;
  }

  let allowEntries;
  try {
    allowEntries = loadAllowlist(opts.allow);
  } catch (error) {
    io.stderr.write(`[node-sqlite-in-process] ${error.message}\n`);
    return 2;
  }
  const allowed = new Map(allowEntries.map((entry) => [path.resolve(REPO_ROOT, entry.file), entry]));
  const matchedAllowed = new Set();

  const roots = (opts.roots.length ? opts.roots.map(resolveCliPath) : DEFAULT_ROOTS.map(resolveRepoPath));
  const files = [...new Set(roots.flatMap(collectFiles))].sort();

  const violations = [];
  let scannedHits = 0;
  for (const file of files) {
    let source;
    try {
      source = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // expected: an unreadable file is skipped by a source lint
    }
    const hits = scanFileForNodeSqlite(source);
    if (hits.length === 0) continue;
    scannedHits += hits.length;
    const rel = path.relative(REPO_ROOT, file);
    if (allowed.has(file)) {
      matchedAllowed.add(file);
      if (opts.report) io.stdout.write(`[node-sqlite-in-process] allowed ${rel}\n`);
      continue;
    }
    for (const hit of hits) violations.push({ rel, line: hit.line, text: hit.text });
  }

  const stale = [...allowed.keys()].filter((file) => !matchedAllowed.has(file));

  for (const v of violations) {
    io.stderr.write(`[node-sqlite-in-process] ${v.rel}:${v.line} requires node:sqlite — open live SQLite through better-sqlite3 (or a child), not a second SQLite copy\n`);
  }
  for (const file of stale) {
    io.stderr.write(`[node-sqlite-in-process] stale allowlist entry ${path.relative(REPO_ROOT, file)} — no node:sqlite use here anymore; drop it\n`);
  }

  if (violations.length === 0 && stale.length === 0) {
    io.stdout.write(`[node-sqlite-in-process] ok — ${files.length} files scanned, ${scannedHits} node:sqlite use(s), ${allowEntries.length} allowlisted\n`);
    return 0;
  }
  io.stderr.write(`[node-sqlite-in-process] ${violations.length} violation(s), ${stale.length} stale allowlist entry/entries\n`);
  return 1;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = { main, scanFileForNodeSqlite, loadAllowlist, collectFiles, DEFAULT_ROOTS };
