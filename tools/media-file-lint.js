#!/usr/bin/env node
'use strict';

// media-file-lint: a small, dependency-free guard that refuses image and video files in the source.
//
// Why this exists: screenshots of real sessions can be checked in under the docs tree by mistake.
// The existing privacy scan (`binary-unlisted`) needs gitleaks and a policy
// file, so a contributor's commit may never run it. This check is always runnable: it judges a
// file's NAME (its extension) and its first bytes (an image/video signature), so a screenshot
// saved under a text name is caught too.
//
// Scope: every tracked file. There is no directory scope -- a capture anywhere in the tree is a
// refusal. The only exemption is a content-hash entry in lint/media-files.allow.json (the app
// icons). A replaced icon (new hash) is refused, which catches an icon swapped for a screenshot.
//
// Usage:
//   node tools/media-file-lint.js [--staged | --tree [--rev <ref>] | <paths...>]
//                                 [--root <dir>] [--json]
//
//   --staged   judge only added/copied/renamed/modified STAGED files; bytes are read from the
//              index (`git show :path`), honouring GIT_INDEX_FILE, so a working-tree edit that is
//              not staged is invisible.
//   --tree     judge every tracked file (`git ls-files`), or every file in `<rev>`
//              (`git ls-tree -r <rev>`, bytes read with `git show <rev>:path`).
//   <paths...> judge exactly these repository-relative paths (read from disk).
//   (no mode)  default is --tree.
//
// Exit codes: 0 clean, 1 findings, 2 could not judge (git error, bad usage, malformed allowlist).
//
// Rules (each finding is a row `<path> media-file <rule>`):
//   media-extension     the path's extension is a known image/video extension.
//   media-signature     the file's first bytes carry an image/video signature, whatever the name.
//   media-hash-changed  a path in the allowlist whose content no longer matches its sha256.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

const LINT_NAME = 'media-file';
const ALLOWLIST_RELATIVE = path.join('lint', 'media-files.allow.json');
const MIN_REASON = 15;

// Known image/video extensions, matched case-insensitively on the final path segment.
const MEDIA_EXTENSIONS = Object.freeze(new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif', 'avif', 'bmp', 'tif', 'tiff',
  'mov', 'mp4', 'm4v', 'webm', 'avi', 'mkv',
]));

// ISO base media file format brands (bytes 8..12 after `ftyp`) that name a still image or a video.
const ISO_BMFF_BRANDS = Object.freeze(new Set([
  'heic', 'heix', 'mif1', 'avif', 'isom', 'mp41', 'mp42', 'qt', 'm4v',
]));

const REFUSAL_MESSAGE =
  'screenshots and recordings never go in the source; describe the state in text or keep the capture out of the repo';

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { mode: null, rev: null, root: null, json: false, paths: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--staged') opts.mode = setMode(opts.mode, 'staged');
    else if (arg === '--tree') opts.mode = setMode(opts.mode, 'tree');
    else if (arg === '--rev') { opts.rev = argv[i += 1]; opts.mode = setMode(opts.mode, 'tree'); }
    else if (arg === '--root') opts.root = argv[i += 1];
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--')) throw new UsageError(`unknown argument ${arg}`);
    else opts.paths.push(arg);
  }
  if (opts.rev !== null && opts.rev === undefined) throw new UsageError('--rev needs a value');
  if (opts.root !== null && opts.root === undefined) throw new UsageError('--root needs a value');
  if (!opts.mode) opts.mode = opts.paths.length ? 'paths' : 'tree';
  // The repo-root resolver is loaded lazily: a hook fixture copies this one file into a throwaway
  // tree that carries no packages/shared, and the hook always passes --root, so the require is
  // never reached there. (A literal specifier, so the static require walk still follows it.)
  opts.root = path.resolve(opts.root || require('../packages/shared/repo-root.js').resolveRepoRoot(__dirname));
  return opts;
}

function setMode(current, next) {
  if (current && current !== next) throw new UsageError(`conflicting modes: --${current} and --${next}`);
  return next;
}

class UsageError extends Error {}
class UnjudgeableError extends Error {}

// ---------------------------------------------------------------------------------------------
// git plumbing (all content is read as a Buffer, so binary signatures survive)
// ---------------------------------------------------------------------------------------------

function git(root, args, { buffer = false } = {}) {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: buffer ? 'buffer' : 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = (error.stderr || '').toString().trim().split('\n')[0] || error.message;
    throw new UnjudgeableError(`git ${args[0]} failed: ${detail}`);
  }
}

/** Staged paths with status A/C/R/M, repo-relative (destination path for renames/copies). */
function stagedPaths(root) {
  const out = git(root, ['diff', '--cached', '--name-status', '-z', '--diff-filter=ACMR', '-M', '-C']);
  const tokens = out.split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (!status) continue;
    const kind = status[0];
    if (kind === 'R' || kind === 'C') { i += 2; files.push(tokens[i]); } // old, new -> take new
    else { i += 1; files.push(tokens[i]); }
  }
  return files.filter(Boolean);
}

function treePaths(root, rev) {
  const out = rev
    ? git(root, ['ls-tree', '-r', '--name-only', '-z', rev])
    : git(root, ['ls-files', '-z']);
  return out.split('\0').filter(Boolean);
}

function indexContent(root, rel) {
  try {
    return git(root, ['show', `:${rel}`], { buffer: true });
  } catch {
    return null;
  }
}

function revContent(root, rev, rel) {
  try {
    return git(root, ['show', `${rev}:${rel}`], { buffer: true });
  } catch {
    return null;
  }
}

function readDisk(root, rel) {
  try {
    return fs.readFileSync(path.join(root, rel));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new UnjudgeableError(`could not read ${rel}: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Media detection
// ---------------------------------------------------------------------------------------------

function extOf(rel) {
  return path.extname(rel).replace(/^\./, '').toLowerCase();
}

/**
 * An image/video signature in the first bytes. `ext` is passed because the BMP `BM` magic is too
 * weak to trust on its own and only counts together with a `.bmp` extension.
 */
function signatureMatch(bytes, ext) {
  if (!Buffer.isBuffer(bytes)) return false;
  const b = bytes;
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 6) {
    const magic = b.toString('latin1', 0, 6);
    if (magic === 'GIF87a' || magic === 'GIF89a') return 'gif';
  }
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'matroska';
  if (b.length >= 4 && b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) return 'tiff';
  if (b.length >= 4 && b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a) return 'tiff';
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d && ext === 'bmp') return 'bmp';
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') {
    const brand = b.toString('latin1', 8, 12).replace(/[\s\0]/g, '').toLowerCase();
    if (ISO_BMFF_BRANDS.has(brand)) return 'iso-bmff';
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Allowlist
// ---------------------------------------------------------------------------------------------

/** Load and validate lint/media-files.allow.json. Any malformed shape is a could-not-judge error. */
function loadAllowlist(root) {
  const file = path.join(root, ALLOWLIST_RELATIVE);
  if (!fs.existsSync(file)) return { entries: [], file };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UnjudgeableError(`could not read ${ALLOWLIST_RELATIVE}: ${error.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.files)) {
    throw new UnjudgeableError(`${ALLOWLIST_RELATIVE} must be an object with a "files" array`);
  }
  const entries = raw.files.map((entry, index) => {
    const where = `${ALLOWLIST_RELATIVE} files[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new UnjudgeableError(`${where} must be an object`);
    if (typeof entry.path !== 'string' || entry.path.length === 0) throw new UnjudgeableError(`${where} needs a "path"`);
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.sha256)) throw new UnjudgeableError(`${where} needs a 64-hex "sha256"`);
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < MIN_REASON) {
      throw new UnjudgeableError(`${where} needs a "reason" of at least ${MIN_REASON} characters`);
    }
    return { path: entry.path, sha256: entry.sha256.toLowerCase() };
  });
  return { entries, file };
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// ---------------------------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------------------------

function collectFiles(root, opts) {
  if (opts.mode === 'staged') return { files: stagedPaths(root), read: (rel) => indexContent(root, rel) };
  if (opts.mode === 'paths') return { files: opts.paths.slice(), read: (rel) => readDisk(root, rel) };
  const files = treePaths(root, opts.rev);
  const read = opts.rev ? (rel) => revContent(root, opts.rev, rel) : (rel) => readDisk(root, rel);
  return { files, read };
}

function run() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[${LINT_NAME}] ${error.message}\n`);
    process.stderr.write(`usage: node tools/${LINT_NAME}-lint.js [--staged | --tree [--rev <ref>] | <paths...>] [--root <dir>] [--json]\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`usage: node tools/${LINT_NAME}-lint.js [--staged | --tree [--rev <ref>] | <paths...>] [--root <dir>] [--json]\n`);
    return 0;
  }

  let listing;
  let allow;
  try {
    listing = collectFiles(opts.root, opts);
    allow = loadAllowlist(opts.root);
  } catch (error) {
    process.stderr.write(`[${LINT_NAME}] could not judge: ${error.message}\n`);
    return 2;
  }

  const byPath = new Map();
  for (const entry of allow.entries) byPath.set(entry.path, entry);

  const findings = [];
  for (const rel of listing.files) {
    const bytes = listing.read(rel);
    if (bytes === null) continue; // not present in this mode (e.g. a deletion) -> not judged

    const entry = byPath.get(rel);
    if (entry) {
      // A path with an allowlist entry is judged by content hash alone: same bytes -> allowed,
      // any change -> refused, whichever way the new bytes look.
      if (sha256(bytes) !== entry.sha256) findings.push({ path: rel, rule: 'media-hash-changed' });
      continue;
    }

    const ext = extOf(rel);
    if (MEDIA_EXTENSIONS.has(ext)) findings.push({ path: rel, rule: 'media-extension' });
    else if (signatureMatch(bytes, ext)) findings.push({ path: rel, rule: 'media-signature' });
  }

  findings.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.rule < b.rule ? -1 : 1));
  const byRule = {};
  for (const f of findings) byRule[f.rule] = (byRule[f.rule] || 0) + 1;
  const verdict = findings.length ? 'findings' : 'clean';

  for (const f of findings) process.stdout.write(`${f.path} ${LINT_NAME} ${f.rule}\n`);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ verdict, findings, counts: { files: listing.files.length, findings: findings.length, byRule } })}\n`);
  } else if (!findings.length) {
    process.stdout.write(`[${LINT_NAME}] clean: ${listing.files.length} file(s)\n`);
  }
  if (findings.length) process.stderr.write(`[${LINT_NAME}] refused: ${REFUSAL_MESSAGE}\n`);

  return findings.length ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exitCode = run();
  } catch (error) {
    process.stderr.write(`[${LINT_NAME}] could not judge: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 2;
  }
}

module.exports = { signatureMatch, extOf, MEDIA_EXTENSIONS };
