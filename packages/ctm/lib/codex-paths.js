'use strict';

// Single source of truth for resolving Codex on-disk paths.
//
// Codex's documented convention is the CODEX_HOME environment variable
// (defaults to ~/.codex); config, credentials, history.jsonl, the state DB,
// and sessions/ all live under it.
//   https://developers.openai.com/codex/config-basic
//
// CTM additionally honors CTM_CODEX_SESSIONS_DIR so the (large, append-heavy)
// rollout transcripts can be relocated off slow/synced storage and read
// directly, without depending on a $CODEX_HOME/sessions symlink. Codex itself
// has no sessions-only override, so it still writes via $CODEX_HOME/sessions —
// but CTM's reads can point straight at the relocated directory.
//
// NOTE on the transcript DB: the ingest cursor lives in transcript_files keyed by
// absolute jsonl_path, so changing this var (or CODEX_HOME) on a populated DB
// changes the discovered path string for already-ingested rollouts. The
// transcript-store rekeys the cursor by (agent_session_id, dev, ino) on a path
// miss (see rekeyTranscriptCursorToNewPath), so when the new path resolves to the
// SAME inode as before, ingestion resumes with no re-read and no orphan row. Only
// a genuine physical relocation (different inode) re-reads once — never duplicates
// (transcript_events is deduped by UNIQUE(agent_session_id, event_hash)).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isWritableOnlyByOwner } = require('@memda/shared/owner-write-safety');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

function homeBase(homeDir) {
  return homeDir || homeDirectory() || '';
}

// Canonical Codex home, honoring CODEX_HOME, falling back to ~/.codex.
function codexHome(homeDir) {
  return process.env.CODEX_HOME || path.join(homeBase(homeDir), '.codex');
}

// Rollout/session transcripts dir. CTM_CODEX_SESSIONS_DIR wins when set.
function codexSessionsDir(homeDir) {
  return process.env.CTM_CODEX_SESSIONS_DIR || path.join(codexHome(homeDir), 'sessions');
}

function resolveCodexSessionsRoot(options = {}) {
  const configuredPath = options.configuredPath || codexSessionsDir(options.homeDir);
  const out = {
    configuredPath,
    canonicalPath: '',
    dev: 0,
    ino: 0,
    layout: 'dated',
    enrolled: true,
    allowRootSymlink: true,
    validationStatus: 'missing',
    refusalCode: '',
  };
  let canonicalPath;
  let stat;
  try {
    // ctm-disable ctm/no-main-sync ledger:MT-JSONL-WATCHER-ROOT-CANONICALIZATION
    canonicalPath = fs.realpathSync(configuredPath);
    // ctm-disable ctm/no-main-sync ledger:MT-JSONL-WATCHER-ROOT-CANONICALIZATION
    stat = fs.statSync(canonicalPath);
  } catch {
    return out;
  }
  out.canonicalPath = canonicalPath;
  out.dev = Number(stat.dev) || 0;
  out.ino = Number(stat.ino) || 0;
  if (!stat.isDirectory()) {
    out.validationStatus = 'refused';
    out.refusalCode = 'not-directory';
    return out;
  }
  if (typeof process.getuid === 'function' && Number(stat.uid) !== Number(process.getuid())) {
    out.validationStatus = 'refused';
    out.refusalCode = 'wrong-owner';
    return out;
  }
  if (!isWritableOnlyByOwner(stat)) {
    out.validationStatus = 'refused';
    out.refusalCode = 'unsafe-permissions';
    return out;
  }
  out.validationStatus = 'validated';
  return out;
}

function codexSessionsRootReceipt({ homeDir, codexHomePath, sessionsDir } = {}) {
  const actualCodexHome = codexHomePath || codexHome(homeDir);
  const configuredPath = path.resolve(sessionsDir || path.join(actualCodexHome, 'sessions'));
  const resolved = resolveCodexSessionsRoot({ configuredPath });
  const writerPath = path.resolve(path.join(actualCodexHome, 'sessions'));
  const writerRoot = resolveCodexSessionsRoot({ configuredPath: writerPath });
  if (resolved.validationStatus !== 'validated' || !resolved.canonicalPath
      || writerRoot.validationStatus !== 'validated' || writerRoot.canonicalPath !== resolved.canonicalPath
      || Number(writerRoot.dev) !== Number(resolved.dev) || Number(writerRoot.ino) !== Number(resolved.ino)
      || !Number.isSafeInteger(Number(resolved.dev)) || !Number.isSafeInteger(Number(resolved.ino))) return null;
  const canonicalPath = path.resolve(resolved.canonicalPath);
  const dev = Number(resolved.dev), ino = Number(resolved.ino);
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ configuredPath, writerPath, canonicalPath, dev, ino })).digest('hex');
  return Object.freeze({ configuredPath, writerPath, canonicalPath, dev, ino, fingerprint });
}

function validateCodexSessionsRootReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)
      || Object.keys(receipt).some((key) => !['configuredPath', 'writerPath', 'canonicalPath', 'dev', 'ino', 'fingerprint'].includes(key))
      || typeof receipt.configuredPath !== 'string' || !path.isAbsolute(receipt.configuredPath)
      || typeof receipt.writerPath !== 'string' || !path.isAbsolute(receipt.writerPath)
      || typeof receipt.canonicalPath !== 'string' || !path.isAbsolute(receipt.canonicalPath)
      || !Number.isSafeInteger(receipt.dev) || !Number.isSafeInteger(receipt.ino)
      || !/^[a-f0-9]{64}$/.test(String(receipt.fingerprint || ''))) return null;
  const current = resolveCodexSessionsRoot({ configuredPath: receipt.configuredPath });
  const writer = resolveCodexSessionsRoot({ configuredPath: receipt.writerPath });
  if (current.validationStatus !== 'validated' || current.canonicalPath !== receipt.canonicalPath
      || Number(current.dev) !== receipt.dev || Number(current.ino) !== receipt.ino
      || writer.validationStatus !== 'validated' || writer.canonicalPath !== receipt.canonicalPath
      || Number(writer.dev) !== receipt.dev || Number(writer.ino) !== receipt.ino) return null;
  const expected = crypto.createHash('sha256').update(JSON.stringify({
    configuredPath: receipt.configuredPath, writerPath: receipt.writerPath,
    canonicalPath: receipt.canonicalPath, dev: receipt.dev, ino: receipt.ino,
  })).digest('hex');
  return expected === receipt.fingerprint ? receipt : null;
}

function codexArchivedSessionsDir(homeDir) {
  return process.env.CTM_CODEX_ARCHIVED_SESSIONS_DIR
    || path.join(codexHome(homeDir), 'archived_sessions');
}

// [sessions, archived_sessions]. Pass { existingOnly: true } to keep only
// directories that currently exist on disk.
function codexSessionSearchRoots(homeDir, options = {}) {
  const roots = [codexSessionsDir(homeDir), codexArchivedSessionsDir(homeDir)];
  if (!options.existingOnly) return roots;
  return roots.filter((root) => {
    try { return fs.existsSync(root); } catch { return false; }
  });
}

function codexStateDbPath(homeDir) {
  return path.join(codexHome(homeDir), 'state_5.sqlite');
}

function codexAuthPath(homeDir) {
  return path.join(codexHome(homeDir), 'auth.json');
}

module.exports = {
  codexHome,
  codexSessionsDir,
  resolveCodexSessionsRoot,
  codexSessionsRootReceipt,
  validateCodexSessionsRootReceipt,
  codexArchivedSessionsDir,
  codexSessionSearchRoots,
  codexStateDbPath,
  codexAuthPath,
};
