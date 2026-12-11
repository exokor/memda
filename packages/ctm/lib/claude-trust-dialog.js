'use strict';

// WHY THIS MODULE EXISTS. CTM writes `projects["<dir>"].hasTrustDialogAccepted=true` into the
// vendor config before a Claude launch so the CLI never opens on "Accessing workspace:" (the
// fail-open pre-write). When that write races a concurrent vendor writer and loses, the CLI sits on
// the folder-trust dialog with the caret on CANCEL first (`focus:"cancel", cancelFirst:!0` in the
// 2.1.332 bundle) -- a blind Enter EXITS Claude Code, and printable keys are disabled
// (`disablePrintableKeybindings:!0`) so digits do nothing. The observed screen is
//   ❯ No, exit
//     Yes, I trust this folder
//   Enter to confirm · Esc to cancel
//
// This module is the PURE decision: what the screen says, and what (if anything) CTM may type. The
// caller (`server/parts/13-remote-terminal.js` `_maybeAnswerClaudeFolderTrust`) owns the generation
// fence, the fresh 700 ms re-reads and the one checked write. `trustedDirsForSession` is the only
// function that touches the filesystem, and its two effects (realpath, `git rev-parse
// --git-common-dir`) are injectable so it stays testable.
//
// ASYNC I/O on purpose: this runs on CTM's main thread, so bin/main-thread-lint.js must never see a
// sync fs/child_process call here. The git probe goes through child_process's execFile, promisified
// to a local alias (lib/fleet-resolver-tick.js:12-14 and lib/codesign-identity.js use the same
// shape) -- never spawnSync, which would fork libuv on the calling thread.
//
// Answering "Yes, I trust this folder" is the SAME decision the failed pre-write encoded
// (lib/claude-folder-trust.js: the folder the user picked for this session, or a worktree CTM itself
// created) -- never a wider one. The settings-trust dialog ("Yes, I trust these settings") is a
// DIFFERENT question with no policy answer, so it must NOT match here.

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

// execFile promisified to a local alias: the main-thread-lint-clean way to run one short child
// (lib/fleet-resolver-tick.js:32, lib/codesign-identity.js:19-20).
const execFileAsync = promisify(execFile);

const CONFIRM_LABEL = 'Yes, I trust this folder';
const CANCEL_LABELS = Object.freeze(['No, exit', 'No, continue without these permissions']);
const TITLE = 'Accessing workspace:';
// The dialog's own footer, the one string that distinguishes it from any other TUI block that
// happens to name a folder. Case-insensitive and separator-agnostic (Ink paints `·` or `|`).
const FOOTER_RE = /enter to confirm/i;
// `❯` — the Ink selection caret. The row whose first non-space character is this glyph is focused.
const CARET = '❯';
// CSI/OSC/other escape sequences, stripped before any structural read (the caller may hand over a
// raw viewport, though CTM's own reader already strips ANSI).
// eslint-disable-next-line no-control-regex
const ANSI_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

/** Whitespace run folded away entirely — the comparison normal form for a path (wrapped rows join). */
function _squash(value) {
  return String(value == null ? '' : value).replace(/\s+/g, '');
}

/**
 * The folder-trust dialog, or null.
 * @param {string} screenText  the (already ANSI-stripped) viewport
 * @returns {null | { variant: 'folder'|'folder_with_permissions', caret: 'confirm'|'cancel'|null,
 *   path: string, fingerprint: string }}
 *   null unless TITLE, CONFIRM_LABEL, exactly one CANCEL_LABEL and the "Enter to confirm" footer are
 *   all present. The settings-trust dialog ("Yes, I trust these settings") never matches.
 */
function detectClaudeFolderTrustDialog(screenText) {
  const text = String(screenText == null ? '' : screenText).replace(ANSI_RE, '');
  if (!text.includes(TITLE) || !text.includes(CONFIRM_LABEL) || !FOOTER_RE.test(text)) return null;
  const lines = text.split('\n');
  // The cancel label decides the variant. Accept EITHER spelling; require at least one.
  const cancelLabel = CANCEL_LABELS.find((label) => text.includes(label));
  if (!cancelLabel) return null;
  const variant = cancelLabel === CANCEL_LABELS[0] ? 'folder' : 'folder_with_permissions';
  // The bold path sits under the title: skip the blank line(s) after TITLE, then take the run of
  // non-blank rows (a path longer than the viewport wraps across rows — join them).
  const titleIdx = lines.findIndex((line) => line.includes(TITLE));
  let i = titleIdx + 1;
  while (i < lines.length && lines[i].trim() === '') i += 1;
  const pathRows = [];
  while (i < lines.length && lines[i].trim() !== '') { pathRows.push(lines[i]); i += 1; }
  const dialogPath = _squash(pathRows.join(''));
  // The focus caret: the row whose first non-space char is ❯. Only the two menu rows can carry it.
  let caret = null;
  for (const line of lines) {
    if (!line.trimStart().startsWith(CARET)) continue;
    if (line.includes(CONFIRM_LABEL)) { caret = 'confirm'; break; }
    if (CANCEL_LABELS.some((label) => line.includes(label))) { caret = 'cancel'; break; }
  }
  const fingerprint = crypto.createHash('sha256').update(`${variant}\n${dialogPath}`).digest('hex').slice(0, 16);
  return { variant, caret, path: dialogPath, fingerprint };
}

/**
 * The single next keystroke, or a refusal. Never returns a key that is not on the allowlist
 * (`\x1b[B` = Down, `\r` = Enter); the caller sends it and then re-reads.
 * @param {{ hit: ReturnType<typeof detectClaudeFolderTrustDialog>, trustedDirs: string[], homeDir: string }} a
 * @returns {{ action: 'down'|'confirm'|'refuse', reason: string }}
 *   refuse reasons: 'no_dialog' | 'home_dir' | 'path_not_trusted' | 'caret_unknown'
 */
function trustDialogNextStep(a) {
  const hit = a && a.hit ? a.hit : null;
  if (!hit) return { action: 'refuse', reason: 'no_dialog' };
  const dialogPath = _squash(hit.path);
  // The home directory is never trusted by policy, whatever else says so.
  if (a.homeDir != null && dialogPath && dialogPath === _squash(a.homeDir)) {
    return { action: 'refuse', reason: 'home_dir' };
  }
  // The path must equal one of the session's trust-covered dirs (whitespace removed).
  const dirs = (Array.isArray(a.trustedDirs) ? a.trustedDirs : []).map(_squash).filter(Boolean);
  if (!dirs.includes(dialogPath)) return { action: 'refuse', reason: 'path_not_trusted' };
  // The caret decides the key. No caret on either menu row is a refusal, never a guess.
  if (hit.caret === 'cancel') return { action: 'down', reason: 'caret_on_cancel' };
  if (hit.caret === 'confirm') return { action: 'confirm', reason: 'caret_on_confirm' };
  return { action: 'refuse', reason: 'caret_unknown' };
}

/** `--add-dir` values of an argv (VARIADIC: every following non-option token). Mirrors
 * lib/launch-plan-worker.js#addDirsOf, kept local so this module stays dependency-light. */
function _addDirsOf(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const dirs = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = String(args[i]);
    if (token === '--add-dir') {
      for (let j = i + 1; j < args.length && !String(args[j]).startsWith('-'); j += 1) dirs.push(String(args[j]));
    } else if (token.startsWith('--add-dir=')) {
      dirs.push(token.slice('--add-dir='.length));
    }
  }
  return dirs;
}

function _realpath(p) {
  return fsp.realpath(p).catch(() => p); // expected: a not-yet-existing path keeps its literal form
}

/**
 * The git main-checkout root of `dir` = the parent of `git rev-parse --git-common-dir`. Async: the
 * default `run` (execFileAsync) resolves `{ stdout, stderr }` and REJECTS on a non-zero exit, while
 * an injected sync stub returns `{ status, stdout }` — both shapes are accepted here.
 * @param {string} dir
 * @param {(file:string, args:string[], opts:object)=>({status?:number,stdout?:string}|Promise<{stdout?:string}>)} run
 * @returns {Promise<string|null>}
 */
async function _gitCommonDirRoot(dir, run) {
  try {
    const result = await run('git', ['rev-parse', '--git-common-dir'], { cwd: dir, encoding: 'utf8' });
    if (!result) return null; // execFileAsync rejects on non-zero exit, so a resolved result is a success
    if (typeof result.status === 'number' && result.status !== 0) return null;
    const out = String(result.stdout || '').trim();
    if (!out) return null;
    return path.dirname(path.resolve(dir, out));
  } catch { /* expected: git absent, `dir` is not a repo, or a non-zero exit — cwd alone is the trusted dir */ return null; }
}

/**
 * The directories this session is allowed to auto-trust: `session.cwd`, its git main-checkout root,
 * and every `--add-dir` argument — realpath'd and deduped. The same set `runClaudeTrustStep` plans
 * (lib/launch-plan-worker.js:505).
 * @param {object} session  a CTM session (`cwd`, `args`)
 * @param {{ realpath?: (p:string)=>string|Promise<string>, run?: Function }} [deps]  injectable for tests
 * @returns {Promise<string[]>}
 */
async function trustedDirsForSession(session, deps = {}) {
  const realpath = typeof deps.realpath === 'function' ? deps.realpath : _realpath;
  const run = typeof deps.run === 'function' ? deps.run : execFileAsync;
  const cwd = session && session.cwd ? String(session.cwd) : '';
  const candidates = [];
  if (cwd) {
    candidates.push(cwd);
    const root = await _gitCommonDirRoot(cwd, run);
    if (root) candidates.push(root);
  }
  for (const dir of _addDirsOf(session && session.args)) candidates.push(dir);
  const out = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = (await realpath(candidate)) || candidate;
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

// keystroke-allowlist registry: moved to lib/blocking-screen-policy.js#POLICY_ANSWERERS,
// which now owns the ONE policy table and
// every registered policy answerer. Nothing here types at a screen but the caller.

module.exports = {
  CONFIRM_LABEL,
  CANCEL_LABELS,
  TITLE,
  detectClaudeFolderTrustDialog,
  trustDialogNextStep,
  trustedDirsForSession,
};
