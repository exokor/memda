'use strict';

// Family resolution: given one
// CTM session id, the sessions whose provider transcripts hold what it read, and the local files that
// hold them. Read-only: it opens no transcript and writes nothing.
//
// Walk parent links (worker_sessions.parent_ctm_session_id) up to the root; if any session on the
// path is a program member (getMember), add every member of that program (listMembers) and its lanes
// (listLanes); then add every delegated worker below any member, transitively. For each member: the
// files from resolveSessionFiles, its native sub-agent transcripts (listClaudeSubagentFiles), and every
// regular file in <session>/tool-results/ as kind 'spill'.

const fs = require('node:fs');
const path = require('node:path');

const storeRead = require('../program/store-read');
const defaultResolver = require('../session-file-resolver');
const transcriptSource = require('../transcript-source');

function hasTable(db, name) {
  try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name); } catch { return false; }
}

function safeGet(fn, ...args) {
  try { return fn(...args); } catch { return undefined; }
}

function parentOf(db, ctmSessionId) {
  if (!db || !hasTable(db, 'worker_sessions')) return '';
  const row = safeGet(() => db.prepare('SELECT parent_ctm_session_id FROM worker_sessions WHERE ctm_session_id = ?').get(String(ctmSessionId)));
  return row ? String(row.parent_ctm_session_id || '') : '';
}

function childrenOf(db, ctmSessionId) {
  if (!db || !hasTable(db, 'worker_sessions')) return [];
  const rows = safeGet(() => db.prepare('SELECT ctm_session_id FROM worker_sessions WHERE parent_ctm_session_id = ?').all(String(ctmSessionId))) || [];
  return rows.map((row) => String(row.ctm_session_id));
}

// The machine a session row was created on: agent_sessions.origin_instance_id is the machine the CTM
// recorded for that provider session. null when nothing names a machine (the honest "unknown").
function memberMachineId(db, ctmSessionId) {
  if (!db || !hasTable(db, 'agent_sessions')) return null;
  const row = safeGet(() => db.prepare(
    "SELECT origin_instance_id FROM agent_sessions WHERE ctm_session_id = ? AND COALESCE(origin_instance_id, '') <> '' LIMIT 1"
  ).get(String(ctmSessionId)));
  return row ? String(row.origin_instance_id || '') || null : null;
}

function memberProvider(db, ctmSessionId) {
  if (db && hasTable(db, 'ctm_sessions')) {
    const row = safeGet(() => db.prepare('SELECT provider FROM ctm_sessions WHERE id = ?').get(String(ctmSessionId)));
    if (row && row.provider) return String(row.provider).toLowerCase();
  }
  if (db && hasTable(db, 'agent_sessions')) {
    const row = safeGet(() => db.prepare(
      "SELECT provider FROM agent_sessions WHERE ctm_session_id = ? AND COALESCE(provider, '') <> '' LIMIT 1"
    ).get(String(ctmSessionId)));
    if (row && row.provider) return String(row.provider).toLowerCase();
  }
  return 'claude';
}

function providerForPath(filePath, fallback) {
  const s = String(filePath || '').replace(/\\/g, '/');
  if (/(^|\/)\.codex\/sessions\//.test(s) || /(^|\/)rollout-/.test(s) || /\.zst$/i.test(s)) return 'codex';
  if (/\.jsonl(\.bak)?$/i.test(s)) return 'claude';
  return fallback === 'codex' ? 'codex' : 'claude';
}

function kindForPath(filePath) {
  const s = String(filePath || '').replace(/\\/g, '/');
  if (/\/tool-results\//.test(s)) return 'spill';
  if (/\/subagents\//.test(s)) return 'subagent';
  return 'transcript';
}

function thisMachineIdOf(db) {
  if (!db) return '';
  const row = safeGet(() => db.prepare('SELECT instance_id FROM instance_identity LIMIT 1').get());
  return row ? String(row.instance_id || '') : '';
}

async function statOf(filePath, { db, statFile }) {
  if (statFile) return statFile(filePath);
  const view = await transcriptSource.statTranscript(filePath, { db });
  return { mtimeMs: Number(view.mtimeMs) || 0, size: Number(view.size) || 0 };
}

// `mainPath` is the session's main transcript; its spill directory is the sibling `<main>/tool-results/`.
// The path pieces are taken through path.parse (never a `.jsonl` literal) so this reader stays a plain
// directory scan of a name the resolver already returned.
function spillDirOf(mainPath) {
  const parsed = path.parse(String(mainPath));
  return path.join(parsed.dir, parsed.name, 'tool-results');
}

async function readSpillFiles(spillDir, readdir) {
  let entries = [];
  try { entries = await readdir(spillDir, { withFileTypes: true }); } catch { return []; } // expected: no spill dir
  return entries.filter((entry) => entry.isFile()).map((entry) => path.join(spillDir, entry.name));
}

async function resolveFamily(db, ctmSessionId, deps = {}) {
  const resolveSessionFiles = deps.resolveSessionFiles || defaultResolver.resolveSessionFiles;
  const listClaudeSubagentFiles = deps.listClaudeSubagentFiles || defaultResolver.listClaudeSubagentFiles;
  const readdir = deps.readdir || fs.promises.readdir;
  const started = String(ctmSessionId || '').trim();
  const thisMachineId = deps.thisMachineId != null ? String(deps.thisMachineId) : thisMachineIdOf(db);

  // 1. parent chain up to the root. `chain` is started-first, so its last entry is the family root
  // (returns it as `root`, so a caller that needs "the session the owner actually typed into"
  // does not have to walk the parent links a second time).
  const chain = [];
  const seen = new Set();
  let cursor = started;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    chain.push(cursor);
    cursor = parentOf(db, cursor);
  }
  const root = chain[chain.length - 1] || started;

  // 2. program membership (member or lane), then every transitive delegated worker below
  const memberIds = new Set(chain);
  for (const id of chain) {
    const member = safeGet(storeRead.getMember, db, id);
    if (!member || !member.programId) continue;
    for (const other of safeGet(storeRead.listMembers, db, member.programId) || []) memberIds.add(other.ctmSessionId);
    for (const lane of safeGet(storeRead.listLanes, db, member.programId) || []) {
      if (lane && lane.ctmSessionId) memberIds.add(String(lane.ctmSessionId));
    }
  }
  const queue = [...memberIds];
  while (queue.length) {
    const id = queue.pop();
    for (const child of childrenOf(db, id)) {
      if (memberIds.has(child)) continue;
      memberIds.add(child);
      queue.push(child);
    }
  }

  const members = [];
  const files = [];
  const remote = [];
  const seenPaths = new Set();
  for (const id of memberIds) {
    const provider = memberProvider(db, id);
    const machineId = memberMachineId(db, id);
    members.push({ ctmSessionId: id, provider, machineId });

    let resolved = null;
    try {
      resolved = await resolveSessionFiles({
        db, sessionId: id, projectEntry: '', sessionHint: {},
        // A caller that pins HOME (tests, an off-machine read) keeps the resolver's Claude/Codex
        // fallback scans inside that root instead of the real home directory.
        ...(deps.homeDir ? { homeDir: String(deps.homeDir) } : {}),
      });
    } catch { resolved = null; }
    const localPaths = new Set(Array.isArray(resolved && resolved.files) ? resolved.files.map(String) : []);
    for (const mainPath of [...localPaths]) {
      for (const sub of await listSubagents(listClaudeSubagentFiles, mainPath, db)) localPaths.add(String(sub.path));
    }

    let contributed = 0;
    for (const localPath of localPaths) {
      const kind = kindForPath(localPath);
      const entryProvider = providerForPath(localPath, provider);
      if (!seenPaths.has(localPath)) {
        seenPaths.add(localPath);
        const stat = await statOf(localPath, { db, statFile: deps.statFile });
        files.push({ path: localPath, provider: entryProvider, kind, ctmSessionId: id, mtimeMs: stat.mtimeMs, size: stat.size });
        contributed += 1;
      }
      if (kind !== 'transcript') continue;
      for (const spillPath of await readSpillFiles(spillDirOf(localPath), readdir)) {
        if (seenPaths.has(spillPath)) continue;
        seenPaths.add(spillPath);
        const stat = await statOf(spillPath, { db, statFile: deps.statFile });
        files.push({ path: spillPath, provider: entryProvider, kind: 'spill', ctmSessionId: id, mtimeMs: stat.mtimeMs, size: stat.size });
        contributed += 1;
      }
    }

    if (contributed === 0 && machineId && machineId !== thisMachineId) remote.push({ ctmSessionId: id, machineId });
  }

  return { members, files, remote, root };
}

async function listSubagents(listClaudeSubagentFiles, mainPath, db) {
  try { return (await listClaudeSubagentFiles(mainPath, db)) || []; } catch { return []; }
}

module.exports = { resolveFamily, thisMachineIdOf };
