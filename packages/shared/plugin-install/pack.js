'use strict';

// `plugin pack`
// turns a plugin DIRECTORY into one tarball an operator can hand to `plugin add` on another machine
// — so it refuses, BEFORE npm writes anything, every package that cannot make that trip:
//
//   * `not_a_plugin`           — package.json does not declare `memda.plugin: true`;
//   * the host's own code       — `checkManifest()` refuses (`plugin_api_version_missing`, …), the
//                                 same rule the load path and `add` run, reported unchanged;
//   * `settings_invalid`       — the `memda.settings` declaration does not validate;
//   * `file_dependency`        — a `file:`/`link:` dependency that is NOT in `bundleDependencies`
//                                 (an incident: a `file:` dependency reaching outside the package);
//   * `core_native_dependency` — a dependency on a module CORE links natively (the incident: voice
//                                 could not `require` core's `better-sqlite3`).
//
// Refusing is the whole point: the verb exists so a plugin that only works because of a path or a
// module that happens to exist on THIS machine is caught here, not on the machine that installs it.
//
// This module must NOT require ./index.js — index.js requires this file, and the dependency lint
// fails on a require cycle under packages/shared/** (packages/agent/lint/dependency-rules.json). Everything it needs
// from the engine is INJECTED by index.js: `InstallError` (the engine's error type) and
// `dependencyProblems` (the local-dependency rule, which index.js owns because `add` refuses with
// it too — one rule, two callers, no drift).

const nodeFs = require('node:fs');
const path = require('node:path');
const { checkManifest, validateSettingsSchema, HOST_FEATURES, MANIFEST_CODES } = require('../plugin-host/manifest-check');

// The modules CORE ITSELF links natively. A plugin must not depend on one: core loads a plugin
// from its own directory (a different install tree, built for a different platform/ABI), so the
// dependency resolves to nothing — or, worse, silently to core's copy, which is how a plugin ends up
// broken on every machine but the one it was written on (a plugin could not use core's
// `better-sqlite3` and had to move to `node:sqlite`).
//
// The list is DERIVED, not guessed (2026-11-11): the union of `dependencies` in packages/agent/package.json
// and packages/ctm/package.json whose installed copy carries a native build step —
//
//   better-sqlite3    memda + CTM: binding.gyp + build/Release/better_sqlite3.node
//                     (`install: prebuild-install || node-gyp rebuild --release`)
//   node-pty          CTM: binding.gyp + prebuilds/<platform>/pty.node
//                     (`install: node scripts/prebuild.js || node-gyp rebuild`)
//   tree-sitter-bash  memda + CTM: binding.gyp + prebuilds/<platform>/*.node
//                     (`install: node-gyp-build`)
//   koffi             CTM: ships lib/native sources, compiled by its install step
//                     (`install: node ./cnoke.cjs -P . -D src/koffi --prebuild --release`)
//
// `sqlite-vec`, `web-tree-sitter`, `pg` and the rest of the two dependency lists ship no build step
// (checked the same way), so they are deliberately NOT here: the rule is evidence, not caution.
const CORE_NATIVE_MODULES = Object.freeze(['better-sqlite3', 'koffi', 'node-pty', 'tree-sitter-bash']);

// The engine's error type, INJECTED by index.js (see the re-export there) so this module never
// requires it. The local class is the same name and shape and is only ever used when this file is
// required directly (its own tests, a script that wants `pack` without the rest of the engine).
class InstallError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InstallError';
  }
}

function refusal(InstallErrorClass, code, message) {
  const err = new InstallErrorClass(message);
  err.code = code;
  return err;
}

// The native half: one problem per dependency (in `dependencies`/`optionalDependencies`, the
// two fields npm installs) that names a core native module. A BUNDLED native module is still refused:
// bundling says where the files come from, not that core's ABI/platform build is the plugin's to
// reuse, and the rule forbids the dependency outright.
function coreNativeProblems(pkgJson) {
  const problems = [];
  for (const field of ['dependencies', 'optionalDependencies']) {
    const declared = pkgJson ? pkgJson[field] : null;
    if (!declared || typeof declared !== 'object') continue;
    for (const dep of Object.keys(declared)) {
      if (CORE_NATIVE_MODULES.includes(dep)) {
        problems.push({
          code: 'core_native_dependency',
          message: `${field}.${dep} is a native module of the core install; a plugin cannot load it (it would resolve to core's own build, or to nothing). Remove the dependency and use a Node built-in instead.`,
        });
      }
    }
  }
  return problems;
}

// `<dir>/package.json`, parsed. A directory that is not a package is a refusal, never a crash: pack
// is a verb an operator points at a directory they believe is a plugin.
function readPackageJson(fs, dir, InstallErrorClass) {
  const file = path.join(dir, 'package.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
      throw refusal(InstallErrorClass, 'plugin_manifest_unreadable', `${dir} has no package.json`);
    }
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw refusal(InstallErrorClass, 'plugin_manifest_unreadable', `${file} is not valid JSON`);
  }
}

// `npm pack --json` prints an ARRAY (it can list several packages); the one we packed is the first.
// The same parse as index.js's `packInfo`, kept here so this module needs nothing from index.js.
function packedPackage(stdout, InstallErrorClass) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || ''));
  } catch {
    throw refusal(InstallErrorClass, 'plugin_pack_failed', 'npm pack --json did not print JSON');
  }
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!first || typeof first !== 'object' || typeof first.name !== 'string' || !first.name) {
    throw refusal(InstallErrorClass, 'plugin_pack_failed', 'npm pack --json reported no package');
  }
  return first;
}

/**
 * Check the plugin directory, then package it. Returns
 * `{ tarball, name, version, integrity, bundled }` — `bundled` is npm's own list of the dependencies
 * that were copied into the tarball, which is what makes a packed `file:` dependency acceptable.
 *
 * Throws an InstallError-style error carrying `code` for every refusal (`not_a_plugin`, the host's
 * manifest code, `settings_invalid`, `file_dependency`, `core_native_dependency`) and
 * `plugin_pack_failed` / `plugin_manifest_unreadable` when npm or the directory itself cannot be
 * read. Nothing is written outside `outDir`.
 *
 * `InstallError` and `dependencyProblems` are INJECTED by index.js (see the module comment).
 */
function pack(deps, { dir, outDir, InstallError: InjectedError, dependencyProblems } = {}) {
  if (typeof dependencyProblems !== 'function') {
    throw new TypeError('pack() needs the engine\'s dependencyProblems (index.js injects it)');
  }
  const ErrorClass = InjectedError || InstallError;
  const fs = deps.fs || nodeFs;
  const cwd = deps.cwd || process.cwd();
  const sourceDir = path.resolve(cwd, dir);
  const dest = path.resolve(cwd, outDir || cwd);
  const pkgJson = readPackageJson(fs, sourceDir, ErrorClass);

  const memda = pkgJson && typeof pkgJson.memda === 'object' && pkgJson.memda && !Array.isArray(pkgJson.memda) ? pkgJson.memda : {};
  if (memda.plugin !== true) {
    throw refusal(
      ErrorClass,
      'not_a_plugin',
      `${path.join(sourceDir, 'package.json')} does not declare "memda": { "plugin": true }, so it is not a plugin`,
    );
  }
  // The host's own rule, with no `exported` (pack time never requires the plugin's code): the same
  // code and message the load path and `add` report.
  const compat = checkManifest(pkgJson, { features: HOST_FEATURES });
  if (!compat.ok) throw refusal(ErrorClass, compat.code, compat.message);
  const settingsProblems = validateSettingsSchema(memda.settings);
  if (settingsProblems.length) {
    throw refusal(ErrorClass, MANIFEST_CODES.SETTINGS_INVALID, settingsProblems.map((p) => p.message).join('; '));
  }
  const problems = [...dependencyProblems(pkgJson), ...coreNativeProblems(pkgJson)];
  if (problems.length) throw refusal(ErrorClass, problems[0].code, problems.map((p) => p.message).join('; '));

  fs.mkdirSync(dest, { recursive: true });
  // The directory is passed as the spec (absolute, so npm never has to guess at the cwd) and the cwd
  // is the plugin itself: the same spec-first shape `inspect()` uses for every other npm call, which
  // is what keeps one fake `npm` able to stand in for both.
  const r = deps.run('npm', ['pack', sourceDir, '--json', '--pack-destination', dest], { cwd: sourceDir });
  if (!r || r.status !== 0) {
    const detail = r && typeof r.stderr === 'string' && r.stderr.trim() ? `: ${r.stderr.trim().split('\n').filter(Boolean).pop()}` : '';
    throw refusal(ErrorClass, 'plugin_pack_failed', `npm pack in ${sourceDir} exited with ${r ? r.status : 'no status'}${detail}`);
  }
  const info = packedPackage(r.stdout, ErrorClass);
  const tarball = path.join(dest, String(info.filename || `${info.name}-${info.version}.tgz`));
  if (!fs.existsSync(tarball)) {
    throw refusal(ErrorClass, 'plugin_pack_failed', `npm pack reported ${path.basename(tarball)}, which is not in ${dest}`);
  }
  return {
    tarball,
    name: info.name,
    version: info.version === undefined ? null : info.version,
    integrity: info.integrity || info.shasum || null,
    bundled: Array.isArray(info.bundled) ? info.bundled : [],
  };
}

module.exports = { pack, CORE_NATIVE_MODULES, coreNativeProblems };
