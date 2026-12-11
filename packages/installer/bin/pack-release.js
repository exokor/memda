#!/usr/bin/env node
'use strict';

// Producer of the thin installer's release handoff (WP: the immutable baked-archive producer).
//
// It PACKS the package into an immutable tarball and writes a handoff record beside it; it never
// publishes. The release owner consumes the handoff -- the candidate package directory, the tarball
// path, its SHA-256 and SHA-512, and the baked source identity -- verifies the digests and publishes
// exactly those bytes. There is no publisher here, and none may be added.
//
//   node bin/pack-release.js --tag v1.0.0 --commit <40-hex> --sha256 <64-hex> \
//     --repo <https://host/owner/repo> --out <dir> [--package-dir <dir>] [--npm <path>]
//
// The source package directory is never written: the identity is baked into a private staging copy,
// and `npm pack` runs there. The staging copy also carries the package's RUNTIME CLOSURE: any file a
// shipped file statically requires from outside the package (a sibling checkout via `..`, or the
// export's `@memda/<name>/<subpath>` workspace specifiers) is copied to `vendor/<checkout-relative>`
// and the specifier rewritten to reach it, so the installed tarball loads with no checkout and no
// dependency (lib/package-closure.js). Exit codes: 0 packed, 1 refused (reason on stderr), 2 usage.

const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { bake } = require('./bake-release-identity');
const { validateIdentity, readBakedIdentity } = require('../lib/release-identity');
const { analyze, findCheckoutRoot, refusalMessage, VENDOR_DIR } = require('../lib/package-closure');

// The name the SOURCE spells. The export's brand rename rewrites this literal to 'create-memda' in
// memda-oss (`packages/installer`), so the check means "this is the thin installer" on both sides.
const PACKAGE_NAME = 'create-memda';
// Exactly what the package ships; a different list would pack or leave out files the thin installer
// needs at run time, so it is refused rather than packed as-is.
const FILES = ['bin/', 'lib/', 'README.md'];
// The entries copied into staging (directories recursively): exactly package.json + the `files` list.
const COPIED = ['package.json', 'README.md', 'bin', 'lib'];
const IDENTITY_REL = path.join('lib', 'release-identity.json');
const HANDOFF_SCHEMA = 'thin-installer-handoff/2';
const PRODUCED_BY = 'bin/pack-release.js';

const USAGE = 'usage: node bin/pack-release.js --tag <tag> --commit <40-hex> --sha256 <64-hex> --repo <https://host/owner/repo> --out <dir> [--package-dir <dir>] [--npm <path>]';

const FLAGS = {
  '--tag': 'tag',
  '--commit': 'commit',
  '--sha256': 'tarballSha256',
  '--repo': 'repoUrl',
  '--out': 'out',
  '--package-dir': 'packageDir',
  '--npm': 'npm',
};

class UsageError extends Error {}

// Same flag grammar as bin/bake-release-identity.js (`--x v` and `--x=v`), plus the pack-only flags.
function parsePackArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--help' || arg === '-h') return { help: true };
    const eq = arg.indexOf('=');
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const key = FLAGS[name];
    if (!key) throw new UsageError(`unknown option: ${name}`);
    let value = eq > 0 ? arg.slice(eq + 1) : argv[i + 1];
    if (eq <= 0) i += 1;
    if (value === undefined || value === '') throw new UsageError(`${name} needs a value`);
    flags[key] = String(value);
  }
  return { flags };
}

// The real runner: `npm pack …` with stdin from /dev/null, so a prompt can never block the pack.
function spawnNpm({ npm, args, cwd, env }) {
  const result = spawnSync(npm, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) return { status: null, stdout: '', stderr: `could not run ${npm}: ${result.error.message}` };
  return { status: result.status, stdout: String(result.stdout == null ? '' : result.stdout), stderr: String(result.stderr == null ? '' : result.stderr) };
}

// The checkout-root-relative POSIX paths git tracks, or null when `checkoutRoot` is not a work tree.
// `git ls-files` is the "ship only approved public inputs" gate: a vendored file that is untracked
// (or ignored) is refused by lib/package-closure.js, never silently shipped.
function trackedFiles(checkoutRoot) {
  // maxBuffer: the tools checkout's listing passed Node's 1 MiB default (ENOBUFS read as "no tracked set").
  const result = spawnSync('git', ['-C', checkoutRoot, 'ls-files', '-z'], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error || result.status !== 0) return null;
  return new Set(String(result.stdout == null ? '' : result.stdout).split('\0').filter((p) => p.length > 0));
}

// Copy every vendored file into the staging tree at its `vendor/...` path and rewrite, in each staged
// requiring file, the specifier that reaches it. The analysis ran on the SOURCE; a staged file whose
// bytes no longer hold the analyzed literal is a refusal, never a silent half-rewrite. The handoff's
// `vendored` digests are taken from the STAGED bytes afterwards, since a vendored file is rewritten too.
function vendorIntoStaging({ fs, staging, closure }) {
  for (const item of closure.vendored) {
    const dest = path.join(staging, ...item.path.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(item.source, dest);
  }
  const byFile = new Map();
  for (const rewrite of closure.rewrites) {
    if (!byFile.has(rewrite.file)) byFile.set(rewrite.file, []);
    byFile.get(rewrite.file).push(rewrite);
  }
  for (const [rel, list] of byFile) {
    const abs = path.join(staging, ...rel.split('/'));
    let text;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch (error) {
      return { ok: false, message: `could not read the staged ${rel}: ${error && error.message}` };
    }
    for (const rewrite of [...list].sort((a, b) => b.start - a.start)) {
      const slice = text.slice(rewrite.start, rewrite.end);
      const expected = `${slice[0]}${rewrite.from}${slice[0]}`;
      if (slice !== expected) return { ok: false, message: `refusing: ${rel} changed between analysis and rewrite (${JSON.stringify(slice)} is not ${JSON.stringify(expected)})` };
      text = `${text.slice(0, rewrite.start)}${slice[0]}${rewrite.to}${slice[0]}${text.slice(rewrite.end)}`;
    }
    fs.writeFileSync(abs, text);
  }
  return {
    ok: true,
    vendored: closure.vendored.map((item) => ({
      source: item.source,
      path: item.path,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(staging, ...item.path.split('/')))).digest('hex'),
    })),
  };
}

/**
 * Pack the thin installer and write its handoff. Returns { code, message? } on a refusal/usage and
 * { code: 0, handoff, handoffPath, tarballPath, sha256 } on success. `runNpm` is injected so tests can
 * stand in for the npm process; its shape is { npm, args, cwd, env } -> { status, stdout, stderr }.
 */
function pack({ argv = [], fs = nodeFs, log = () => {}, runNpm = spawnNpm } = {}) {
  let parsed;
  try {
    parsed = parsePackArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) return { code: 2, message: `${error.message}\n${USAGE}` };
    throw error;
  }
  if (parsed.help) return { code: 0, message: USAGE };
  const flags = parsed.flags;
  if (!flags.out) return { code: 2, message: `--out is required\n${USAGE}` };

  // The identity is all-or-nothing, validated with the same rules the bake helper uses.
  const check = validateIdentity({ tag: flags.tag, commit: flags.commit, tarballSha256: flags.tarballSha256, repoUrl: flags.repoUrl });
  if (!check.ok) return { code: 1, message: check.reason };
  const identity = check.identity;

  const packageDir = path.resolve(flags.packageDir || path.resolve(__dirname, '..'));
  const manifestPath = path.join(packageDir, 'package.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return { code: 1, message: `cannot read ${manifestPath}: ${error && error.message}` };
  }
  if (manifest.name !== PACKAGE_NAME) {
    return { code: 1, message: `refusing: ${manifestPath} names ${JSON.stringify(manifest.name)}, expected ${JSON.stringify(PACKAGE_NAME)} (the thin installer)` };
  }
  const files = manifest.files;
  if (!Array.isArray(files) || files.length !== FILES.length || !FILES.every((entry, index) => files[index] === entry)) {
    return { code: 1, message: `refusing: ${manifestPath} "files" must be exactly ${JSON.stringify(FILES)}, got ${JSON.stringify(files)}` };
  }
  const { name, version } = manifest;

  const out = path.resolve(flags.out);
  let outStat = null;
  try {
    outStat = fs.statSync(out);
  } catch {
    outStat = null; // expected: reported as "not an existing directory" just below
  }
  if (!outStat || !outStat.isDirectory()) return { code: 1, message: `--out must be an existing directory: ${out}` };

  const tarballName = `${name}-${version}.tgz`;
  const handoffName = `${name}-${version}.handoff.json`;
  const tarballPath = path.join(out, tarballName);
  const handoffPath = path.join(out, handoffName);
  // Checked before anything is produced: an archive and a handoff are immutable once written.
  if (fs.existsSync(tarballPath)) return { code: 1, message: `refusing: ${tarballPath} already exists (an archive is immutable once produced; never overwrite)` };
  if (fs.existsSync(handoffPath)) return { code: 1, message: `refusing: ${handoffPath} already exists (never overwrite a handoff)` };

  const npm = flags.npm || 'npm';

  // The runtime closure: the package's shipped files statically require modules OUTSIDE it (a sibling
  // checkout through `..`, or the export's `@memda/<name>/<subpath>` workspace specifiers). Those do
  // not exist in an installed tarball, so each is VENDORED into the staged copy and its specifier
  // rewritten -- the fix for `create-memda --help` dying with MODULE_NOT_FOUND. The analysis reads the
  // SOURCE only; the checkout is never written.
  const checkoutRoot = findCheckoutRoot(packageDir, fs);
  const closure = analyze({ packageDir, fs, checkoutRoot, tracked: checkoutRoot ? trackedFiles(checkoutRoot) : null });
  if (!closure.ok) return { code: 1, message: refusalMessage(packageDir, closure.refusals) };

  // mkdtempSync creates the staging directory 0700 (owner-only); no explicit mode call is needed.
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-pack-`));
  let packed = false;
  try {
    for (const entry of COPIED) {
      const from = path.join(packageDir, entry);
      if (!fs.existsSync(from)) return { code: 1, message: `refusing: ${manifestPath} ships no ${entry}` };
      fs.cpSync(from, path.join(staging, entry), { recursive: true });
    }
    // Vendor the outside-package files and point every staged requiring file at its copy.
    const vendored = vendorIntoStaging({ fs, staging, closure });
    if (!vendored.ok) return { code: 1, message: vendored.message };
    const vendoredFiles = vendored.vendored;
    // The STAGED manifest gains `vendor/` so npm packs it; the SOURCE manifest is untouched (and its
    // `files` was checked to be exactly FILES above).
    const stagedManifestPath = path.join(staging, 'package.json');
    const stagedManifest = JSON.parse(fs.readFileSync(stagedManifestPath, 'utf8'));
    stagedManifest.files = [...FILES, `${VENDOR_DIR}/`];
    fs.writeFileSync(stagedManifestPath, `${JSON.stringify(stagedManifest, null, 2)}\n`);
    // Bake into the STAGING copy: the source package dir keeps its unbaked file, so packing it can
    // never rewrite the checkout it was run from.
    const baked = bake({ argv: ['--tag', identity.tag, '--commit', identity.commit, '--sha256', identity.tarballSha256, '--repo', identity.repoUrl], fs, file: path.join(staging, IDENTITY_REL), log });
    if (baked.code !== 0) return { code: 1, message: baked.message };

    // npm packs into a FRESH directory inside staging; its bytes are then written to --out by this
    // process, with a creation mode, so nothing here ever calls a mode primitive on --out.
    const packDest = fs.mkdtempSync(path.join(staging, 'pack-dest-'));
    const run = runNpm({ npm, args: ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', packDest], cwd: staging, env: { ...process.env, npm_config_offline: 'true' } });
    if (!run || run.status !== 0) {
      return { code: 1, message: `npm pack failed (exit ${run && run.status}): ${String((run && run.stderr) || '').trim()}` };
    }
    let reported;
    try {
      reported = JSON.parse(run.stdout);
    } catch (error) {
      return { code: 1, message: `could not parse npm pack --json output: ${error && error.message}` };
    }
    const entry = Array.isArray(reported) ? reported[0] : reported;
    if (!entry || typeof entry !== 'object') return { code: 1, message: 'npm pack reported no archive entry' };
    if (entry.filename !== tarballName) {
      return { code: 1, message: `npm pack reported filename ${JSON.stringify(entry.filename)}, expected ${JSON.stringify(tarballName)}` };
    }

    // The bytes npm wrote into the staging pack destination, cross-checked against npm's own integrity:
    // a mismatch means the bytes are not the bytes npm accounted for, so nothing is handed off.
    const stagedTarball = path.join(packDest, tarballName);
    let stagedBytes;
    try {
      stagedBytes = fs.readFileSync(stagedTarball);
    } catch (error) {
      return { code: 1, message: `npm pack wrote no ${stagedTarball}: ${error && error.message}` };
    }
    const stagedIntegrity = `sha512-${crypto.createHash('sha512').update(stagedBytes).digest('base64')}`;
    if (entry.integrity !== stagedIntegrity) {
      return { code: 1, message: `integrity mismatch: npm reported ${JSON.stringify(entry.integrity)}, computed ${stagedIntegrity}` };
    }

    // Write those exact bytes to --out, created 0444 (immutable) and never overwriting an existing
    // file. The handoff's digests are then computed over the bytes READ BACK from the out file, so
    // they describe what is actually on disk; the read-back is also compared to npm's bytes.
    try {
      fs.writeFileSync(tarballPath, stagedBytes, { flag: 'wx', mode: 0o444 });
    } catch (error) {
      if (error && error.code === 'EEXIST') return { code: 1, message: `refusing: ${tarballPath} already exists (an archive is immutable once produced; never overwrite)` };
      return { code: 1, message: `could not write ${tarballPath}: ${error && error.message}` };
    }
    let bytes;
    try {
      bytes = fs.readFileSync(tarballPath);
    } catch (error) {
      return { code: 1, message: `could not read back ${tarballPath}: ${error && error.message}` };
    }
    if (!bytes.equals(stagedBytes)) {
      return { code: 1, message: `wrote ${tarballPath} but its bytes differ from npm's archive` };
    }
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const sha512 = crypto.createHash('sha512').update(bytes).digest('hex');
    const integrity = `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`;

    const entries = (Array.isArray(entry.files) ? entry.files : [])
      .map((file) => (file && file.path != null ? String(file.path) : ''))
      .filter((entryPath) => entryPath.length > 0)
      .sort();
    const entryCount = typeof entry.entryCount === 'number' ? entry.entryCount : entries.length;
    const identityReadBack = readBakedIdentity(fs, path.join(staging, IDENTITY_REL));

    const handoff = {
      schema: HANDOFF_SCHEMA,
      package: { name, version },
      packageDir: staging,
      tarball: tarballPath,
      sha256,
      sha512,
      integrity,
      entryCount,
      entries,
      identity: identityReadBack,
      vendored: vendoredFiles,
      producedBy: PRODUCED_BY,
    };
    try {
      fs.writeFileSync(handoffPath, `${JSON.stringify(handoff, null, 2)}\n`, { flag: 'wx', mode: 0o444 });
    } catch (error) {
      if (error && error.code === 'EEXIST') return { code: 1, message: `refusing: ${handoffPath} already exists (never overwrite a handoff)` };
      return { code: 1, message: `could not write ${handoffPath}: ${error && error.message}` };
    }

    packed = true;
    log(`handoff: ${handoffPath}`);
    log(`sha256: ${sha256}`);
    return { code: 0, handoff, handoffPath, tarballPath, sha256 };
  } finally {
    // The staging dir is the handoff's packageDir and is kept on success; a refusal leaves no copy.
    if (!packed) fs.rmSync(staging, { recursive: true, force: true });
  }
}

module.exports = { pack, parsePackArgs, spawnNpm, trackedFiles, vendorIntoStaging, USAGE, PACKAGE_NAME, FILES, HANDOFF_SCHEMA };

if (require.main === module) {
  const result = pack({ argv: process.argv.slice(2), log: (line) => process.stdout.write(`${line}\n`) });
  if (result.message) (result.code === 0 ? process.stdout : process.stderr).write(`${result.message}\n`);
  process.exitCode = result.code;
}
