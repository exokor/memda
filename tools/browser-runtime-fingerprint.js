'use strict';

// The installed-package CONTENT fingerprint utility.
//
// tools/browser-retry-qualification.js binds the tracked source tree, the config hash, the
// lockfile bytes, the runner/toolchain runtime record and the Playwright/Node version strings. Those
// are all metadata: the CLI path, the version string and the lockfile digest are unchanged by an
// in-place edit of an installed dependency, by a hoisting/layout change, or by a partly-installed
// tree. This module supplies the missing CONTENT proof -- the SHA256 of every regular file inside the
// three installed packages that decide how a browser case is discovered and run:
//
//   playwright, playwright-core, @playwright/test
//
// Design constraints (all deliberate):
//   * `fingerprintInstalledPlaywright({projectRoot, hashFile, resolvePackage, limits})` is a
//     SYNCHRONOUS, pure orchestration over the filesystem: it reads, it never writes, mutates or
//     caches, and it returns one portable JSON-compatible identity.
//   * `hashFile` is REQUIRED and caller-supplied -- the caller's `sha256FileBounded` already provides
//     bounded 64 KiB chunked reads plus descriptor/path drift checks, so this module never
//     re-implements (or weakens) that. It also never imports browser-retry-qualification.js, so no
//     circular dependency can form between the two modules.
//   * `resolvePackage` is optional; the default resolves the installed manifest through
//     `require.resolve(name + '/package.json', {paths: [projectRoot]})`, so the utility follows the
//     same installation the runner actually loads. Tests inject a resolver over a throwaway root.
//   * Every entry is traversed (not just package.json or the CLI) in sorted relative-path order.
//     Only regular files and real directories inside the canonical package root are accepted; a
//     nested symlink or any other entry type is REFUSED, never guessed around. Contents are hashed
//     through `hashFile`; this module never allocates from a file size and never reads a package
//     file's contents itself.
//   * Working-set the bounds are fixed fail-closed contracts: 20000 files, 20000 directories and
//     depth 64 per package. They are never time thresholds, and a caller may only SHRINK them (a
//     test override), never raise them.
//   * Each directory's identity (dev/ino/mode/mtimeMs/ctimeMs) and sorted entry list are captured
//     before it is traversed and rechecked after, so an insertion, removal or replacement underneath
//     the walk is refused instead of producing a fingerprint of a tree that never existed.
//   * Missing content is never an absent/empty success: an unreadable root, a malformed manifest, a
//     non-hex digest or a package with no regular files throws.

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = 1;

// The exact package set, in the exact order the returned identity must use.
const INSTALLED_PLAYWRIGHT_PACKAGES = Object.freeze(['playwright', 'playwright-core', '@playwright/test']);

// Fixed working-set contracts. Shrink-only for callers; never a wall-clock threshold.
const FINGERPRINT_LIMITS = Object.freeze({ maxFiles: 20000, maxDirs: 20000, maxDepth: 64 });

const SHA256_HEX = /^[a-f0-9]{64}$/;
const MANIFEST_CHUNK_BYTES = 64 * 1024;
// The manifest is the one file this module reads itself (to prove the root is well-formed). The read
// is chunked from a fixed buffer -- never sized from the file -- and capped, so an oversized or
// spoofed manifest fails closed instead of allocating.
const MAX_MANIFEST_BYTES = 1024 * 1024;

function fail(message) { throw new Error(`installed-package fingerprint: ${message}`); }

function codeUnitCompare(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

// resolveLimits(requested) -> the effective bounds. Absent = the fixed contract. A provided object
// may only lower a bound; unknown keys, non-integers and values above the contract are refused so the
// working-set contract can never be widened from a call site.
function resolveLimits(requested) {
  if (requested === undefined || requested === null) return FINGERPRINT_LIMITS;
  if (typeof requested !== 'object' || Array.isArray(requested)) fail('limits must be an object');
  const resolved = { ...FINGERPRINT_LIMITS };
  for (const key of Object.keys(requested)) {
    if (!Object.prototype.hasOwnProperty.call(FINGERPRINT_LIMITS, key)) fail(`unknown limit: ${key}`);
    const value = requested[key];
    if (!Number.isInteger(value) || value < 1) fail(`limit ${key} must be a positive integer`);
    if (value > FINGERPRINT_LIMITS[key]) fail(`limit ${key} may only shrink (<= ${FINGERPRINT_LIMITS[key]})`);
    resolved[key] = value;
  }
  return resolved;
}

// The default resolver: the same installed manifest the runner's own require() would load from
// projectRoot. Each name is a LITERAL require.resolve specifier -- the planner's static walk can
// follow a literal, but a computed `require.resolve(name + '/package.json')` is an undeclared
// dynamic site (tools/dynamic-require-lint.js) that would ratchet the repo baseline. The three names
// resolve identically to the template form. A lookup failure is a refusal, never an empty
// fingerprint.
function defaultResolvePackage(name, projectRoot) {
  const options = { paths: [projectRoot] };
  try {
    if (name === 'playwright') return require.resolve('playwright/package.json', options);
    if (name === 'playwright-core') return require.resolve('playwright-core/package.json', options);
    if (name === '@playwright/test') return require.resolve('@playwright/test/package.json', options);
  } catch (error) {
    fail(`package ${name} could not be resolved (${error.code || error.message})`);
  }
  fail(`unknown playwright package: ${name}`);
}

// Read the manifest from a fixed-size buffer, refusing anything above MAX_MANIFEST_BYTES. The
// identity is pinned four ways so a PATH SUBSTITUTION is refused rather than hashed: the pre-open
// lstat must match the opened descriptor's fstat (dev/ino/mode), the post-read fstat must match the
// pre-read fstat, the pathname must still lstat to that same (dev/ino/mode), and the realpath must
// not have moved. No extra data is captured -- the same fixed buffer and the same identity fields.
function readManifestBounded(file, name) {
  let initial;
  try { initial = fs.lstatSync(file); } catch (error) { fail(`package ${name} manifest is unreadable: ${file} (${error.code || error.message})`); }
  if (initial.isSymbolicLink() || !initial.isFile()) fail(`package ${name} manifest is not a regular file: ${file}`);
  let resolved;
  try { resolved = fs.realpathSync(file); } catch { fail(`package ${name} manifest path is unreadable: ${file}`); }
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (error) { fail(`package ${name} manifest is unreadable: ${file} (${error.code || error.message})`); }
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) fail(`package ${name} manifest is not a regular file: ${file}`);
    // The path must still name the very inode the lstat saw: no substitution between lstat and open.
    if (before.dev !== initial.dev || before.ino !== initial.ino || before.mode !== initial.mode) {
      fail(`package ${name} manifest path no longer names the inspected file: ${file}`);
    }
    const chunks = [];
    const buffer = Buffer.alloc(MANIFEST_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, total);
      if (read <= 0) break;
      total += read;
      if (total > MAX_MANIFEST_BYTES) fail(`package ${name} manifest is oversized: ${file}`);
      chunks.push(Buffer.from(buffer.subarray(0, read)));
    }
    const after = fs.fstatSync(fd);
    if (after.dev !== before.dev || after.ino !== before.ino || after.mode !== before.mode || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      fail(`package ${name} manifest changed during read: ${file}`);
    }
    // The pathname must still name the opened inode: an atomic rename of a replacement onto this
    // path keeps the fd's content but changes what the name resolves to.
    let named;
    try { named = fs.lstatSync(file); } catch { fail(`package ${name} manifest path vanished during read: ${file}`); }
    if (named.dev !== after.dev || named.ino !== after.ino || named.mode !== after.mode) {
      fail(`package ${name} manifest path no longer names the read file: ${file}`);
    }
    let resolvedAfter;
    try { resolvedAfter = fs.realpathSync(file); } catch { fail(`package ${name} manifest path vanished during read: ${file}`); }
    if (resolvedAfter !== resolved) fail(`package ${name} manifest path changed during read: ${file}`);
    return Buffer.concat(chunks).toString('utf8');
  } finally { fs.closeSync(fd); }
}

// packageRootFor(name, resolvePackage) -> the canonical package root directory. An installation's
// ROOT symlink (an npm/pnpm-style link for the package directory itself) is canonicalized and
// accepted; a missing, unreadable, non-package.json or malformed manifest throws.
function packageRootFor(name, resolvePackage) {
  let manifest;
  try { manifest = resolvePackage(name); }
  catch (error) { fail(`package ${name} could not be resolved (${error.code || error.message})`); }
  if (typeof manifest !== 'string' || !manifest) fail(`resolver for ${name} must return an absolute package.json path`);
  if (!path.isAbsolute(manifest)) fail(`resolver for ${name} returned a non-absolute path`);
  if (path.basename(manifest) !== 'package.json') fail(`resolver for ${name} did not return a package.json path`);
  let manifestReal;
  try { manifestReal = fs.realpathSync(manifest); }
  catch (error) { fail(`package ${name} manifest is missing or unreadable: ${manifest} (${error.code || error.message})`); }
  const root = path.dirname(manifestReal);
  let rootStat;
  try { rootStat = fs.statSync(root); }
  catch (error) { fail(`package ${name} root is unreadable: ${root} (${error.code || error.message})`); }
  if (!rootStat.isDirectory()) fail(`package ${name} root is not a directory: ${root}`);
  const text = readManifestBounded(manifestReal, name);
  let parsed;
  try { parsed = JSON.parse(text); } catch { fail(`package ${name} manifest is malformed JSON: ${manifestReal}`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail(`package ${name} manifest is not a JSON object: ${manifestReal}`);
  if (parsed.name !== name) fail(`package ${name} manifest declares name ${JSON.stringify(parsed.name)}`);
  return root;
}

// fingerprintPackage(name, root, hashFile, limits) -> {name, files:[{path, sha256}]}.
//
// Every directory identity + sorted entry list is captured BEFORE that directory is traversed, and
// every regular file's identity is captured BEFORE it is hashed. All of those records are then
// revalidated ONCE, after the ENTIRE package walk. This is deliberate: a hashFile
// callback running for a later sibling can replace a directory (or rewrite a file) that an earlier
// subtree already "verified" at the end of its own traversal, and a per-subtree check at that moment
// cannot see it -- so the final pass is what refuses an already-verified member's drift. Timestamps
// are carried but never relied on alone: inode identity (dev/ino) is the robust pathname-replacement
// signal, so a coalesced mtime/ctime cannot hide a swap.
function fingerprintPackage(name, root, hashFile, limits, finalChecks) {
  const collected = [];
  const counts = { files: 0, dirs: 0 };
  const dirRecords = [];
  const fileRecords = [];

  function lstatEntry(abs, rel) {
    try { return fs.lstatSync(abs); }
    catch (error) { fail(`package ${name} entry is unreadable: ${rel} (${error.code || error.message})`); }
  }

  function assertDirectory(absDir, relDir) {
    const stat = lstatEntry(absDir, relDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`package ${name} contains a non-directory where a directory was expected: ${relDir}`);
    return stat;
  }

  function readSortedNames(absDir, relDir) {
    let names;
    try { names = fs.readdirSync(absDir); }
    catch (error) { fail(`package ${name} directory is unreadable: ${relDir} (${error.code || error.message})`); }
    return names.slice().sort(codeUnitCompare);
  }

  function hashEntry(abs, rel) {
    let digest;
    try { digest = hashFile(abs); }
    catch (error) { fail(`package ${name} file could not be hashed: ${rel} (${error.message})`); }
    if (typeof digest !== 'string' || !SHA256_HEX.test(digest)) fail(`package ${name} file digest is not 64 lowercase hex: ${rel}`);
    collected.push({ path: rel, sha256: digest });
  }

  function walk(absDir, relDir, depth) {
    if (depth > limits.maxDepth) fail(`package ${name} exceeds the depth limit (${limits.maxDepth}) at ${relDir || '.'}`);
    counts.dirs += 1;
    if (counts.dirs > limits.maxDirs) fail(`package ${name} exceeds the directory limit (${limits.maxDirs}) at ${relDir || '.'}`);
    const before = assertDirectory(absDir, relDir || '.');
    const names = readSortedNames(absDir, relDir || '.');
    dirRecords.push({ abs: absDir, rel: relDir, dev: before.dev, ino: before.ino, mode: before.mode, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, names });
    for (const entryName of names) {
      const abs = path.join(absDir, entryName);
      const rel = relDir ? `${relDir}/${entryName}` : entryName;
      const stat = lstatEntry(abs, rel);
      if (stat.isSymbolicLink()) fail(`package ${name} contains a symlink entry: ${rel}`);
      if (stat.isDirectory()) { walk(abs, rel, depth + 1); continue; }
      if (!stat.isFile()) fail(`package ${name} contains an unsupported entry type: ${rel}`);
      counts.files += 1;
      if (counts.files > limits.maxFiles) fail(`package ${name} exceeds the file limit (${limits.maxFiles}) at ${rel}`);
      fileRecords.push({ abs, rel, dev: stat.dev, ino: stat.ino, mode: stat.mode, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
      hashEntry(abs, rel);
    }
  }

  walk(root, '', 0);

  // Revalidate the WHOLE package after every hashFile callback has run. A directory's membership or
  // identity drift, and any already-hashed member's own drift, is refused before a fingerprint is
  // produced -- a later sibling's callback cannot silently invalidate an earlier verified subtree.
  function revalidate() {
    for (const record of dirRecords) {
      const after = assertDirectory(record.abs, record.rel || '.');
      for (const key of ['dev', 'ino', 'mode', 'mtimeMs', 'ctimeMs']) {
        if (after[key] !== record[key]) fail(`package ${name} directory changed during traversal: ${record.rel || '.'} (${key})`);
      }
      const afterNames = readSortedNames(record.abs, record.rel || '.');
      if (afterNames.length !== record.names.length || afterNames.some((value, index) => value !== record.names[index])) {
        fail(`package ${name} directory entries changed during traversal: ${record.rel || '.'}`);
      }
    }
    for (const record of fileRecords) {
      const after = lstatEntry(record.abs, record.rel);
      if (after.isSymbolicLink() || !after.isFile()) fail(`package ${name} file is no longer a regular file: ${record.rel}`);
      for (const key of ['dev', 'ino', 'mode', 'size', 'mtimeMs', 'ctimeMs']) {
        if (after[key] !== record[key]) fail(`package ${name} file changed during traversal: ${record.rel} (${key})`);
      }
    }
  }
  revalidate();
  finalChecks.push(revalidate);

  if (!collected.length) fail(`package ${name} contains no regular files`);
  collected.sort((a, b) => codeUnitCompare(a.path, b.path));
  return { name, files: collected };
}

// fingerprintInstalledPlaywright({projectRoot, hashFile, resolvePackage, limits}) -> the portable
// identity {schema: 1, packages: [{name, files: [{path, sha256}]}]}. Synchronous; every package, in
// the fixed order above; every refusal above throws instead of returning a partial identity.
function fingerprintInstalledPlaywright(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) fail('an options object is required');
  const { projectRoot, hashFile } = options;
  if (typeof projectRoot !== 'string' || !projectRoot) fail('projectRoot is required');
  if (typeof hashFile !== 'function') fail('hashFile callback is required');
  if (options.resolvePackage !== undefined && options.resolvePackage !== null && typeof options.resolvePackage !== 'function') {
    fail('resolvePackage must be a function when provided');
  }
  const limits = resolveLimits(options.limits);
  const resolvedProjectRoot = path.resolve(projectRoot);
  const resolvePackage = options.resolvePackage || ((name) => defaultResolvePackage(name, resolvedProjectRoot));
  const finalChecks = [];
  const packages = INSTALLED_PLAYWRIGHT_PACKAGES.map((name) => {
    const root = packageRootFor(name, resolvePackage);
    return fingerprintPackage(name, root, hashFile, limits, finalChecks);
  });
  // A later package's hash callback can rewrite an earlier package after its
  // individual walk has finished. Validate the entire captured installation
  // after every callback, before returning any portable identity.
  for (const check of finalChecks) check();
  return { schema: SCHEMA, packages };
}

module.exports = {
  fingerprintInstalledPlaywright,
  INSTALLED_PLAYWRIGHT_PACKAGES,
  FINGERPRINT_LIMITS,
};
