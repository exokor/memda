'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { canonicalRoot, isTrustedProjectRoot } = require('../trusted-repos-client');

/**
 * Loads hook plugins into a HookRegistry.
 *
 * A plugin resolved
 * from the project tree is code chosen by files inside a cloned repo, so it is loaded only while
 * that project root is trusted, and the check happens BEFORE `require()` — an untrusted module's top
 * level must never run. A plugin that was already loaded keeps its place in memory, but every hook
 * it registered is skipped at DISPATCH time while the repo is revoked (trust rule 5), so revocation
 * needs no restart.
 *
 * The gate itself lives in `../trusted-repos-client.js`, which answers TRUE whenever enforcement is
 * off (`repo_trust_enforce` not literal `true`, or the list unreadable/absent/unreachable — contract
 * rule 2). Enforcement off therefore takes this class down the path exactly: the plugin
 * resolves and loads, no `untrusted_project_root` result is produced and no refusal line is logged.
 */
class HookPluginLoader {
  constructor({
    projectRoot = process.cwd(),
    config = {},
    client = {},
    logger = console,
    isTrustedProjectRoot: trustChecker = null,
  } = {}) {
    this.projectRoot = projectRoot;
    this.config = config || {};
    this.client = client || {};
    this.logger = logger;
    this.loaded = new Map();
    // Injected for tests; the production default is the CTM-backed oracle, which answers true
    // whenever repo-trust enforcement is off (contract rule 2) and refuses only a listed-less root
    // while it is on.
    this.isTrustedProjectRoot = typeof trustChecker === 'function' ? trustChecker : null;
    this._untrustedLogged = new Set();
  }

  async loadInto(registry, plugins = this.config.plugins || []) {
    if (process.env.MEMDA_CODING_PLUGINS === '0') return [];
    const names = Array.isArray(plugins) ? plugins : [];
    const loaded = [];
    for (const name of names) {
      const result = await this.loadOne(name, registry);
      if (result.ok) loaded.push(result);
    }
    return loaded;
  }

  async loadOne(name, registry) {
    const packageName = String(name || '').trim();
    if (!packageName) return { ok: false, name: packageName, error: 'empty plugin name' };
    if (this.loaded.has(packageName)) return this.loaded.get(packageName);
    let resolved;
    try {
      resolved = require.resolve(packageName, { paths: [this.projectRoot, process.cwd()] });
    } catch (err) {
      const result = { ok: false, name: packageName, error: err.message };
      this.loaded.set(packageName, result);
      this.logger?.warn?.(`[hook-plugin-loader] skipping ${packageName}: ${err.message}`);
      return result;
    }
    // Trust gate, BEFORE require(): a plugin file inside the project tree is repo-controlled code.
    // A plugin resolved outside the tree (a globally installed package) was not chosen by the repo.
    const repoControlled = isWithinProjectTree(this.projectRoot, resolved)
      || isInstalledInProject(this.projectRoot, packageName);
    if (repoControlled && !(await this._isTrusted())) {
      // Deliberately NOT memoised in `this.loaded`: a later trust grant takes effect on the next
      // load attempt, and nothing of the module has run.
      return { ok: false, name: packageName, path: resolved, error: 'untrusted_project_root', skipped: true };
    }
    try {
      const mod = require(resolved);
      const factory = typeof mod === 'function' ? mod : mod?.default || mod?.hooks;
      const hooks = typeof factory === 'function'
        ? await factory({
          projectRoot: this.projectRoot,
          worktree: this.projectRoot,
          config: this.config,
          client: this.client,
        })
        : factory;
      const registered = registerHooksObject(registry, hooks, {
        source: `plugin:${packageName}`,
        // Revocation must apply to hooks of an already-loaded plugin (trust rule 5): re-read trust
        // on every dispatch rather than trusting the load-time answer.
        guard: repoControlled ? () => this._isTrusted() : null,
      });
      const result = { ok: true, name: packageName, path: resolved, registered };
      this.loaded.set(packageName, result);
      return result;
    } catch (err) {
      const result = { ok: false, name: packageName, error: err.message };
      this.loaded.set(packageName, result);
      this.logger?.warn?.(`[hook-plugin-loader] skipping ${packageName}: ${err.message}`);
      return result;
    }
  }

  /**
   * One dispatch = one trust read (no cross-dispatch cache). The oracle answers true whenever
   * enforcement is off, so that state takes the load path below with no refusal and no line. A
   * throwing oracle is a refusal.
   */
  async _isTrusted() {
    const checker = this.isTrustedProjectRoot || isTrustedProjectRoot;
    let trusted = false;
    try {
      trusted = (await checker(this.projectRoot, { memo: new Map() })) === true;
    } catch (err) {
      this.logger?.warn?.(`[hook-plugin-loader] trust check failed for ${this.projectRoot}: ${err.message}; project plugins are skipped`);
      return false;
    }
    if (!trusted && !this._untrustedLogged.has(this.projectRoot)) {
      this._untrustedLogged.add(this.projectRoot);
      this.logger?.warn?.(`[hook-plugin-loader] project root ${this.projectRoot} is not trusted (repo_trust_enforce + trusted_repo_roots); project plugins are skipped`);
    }
    return trusted;
  }
}

/**
 * Did the project install this package itself — i.e. is the module repo-controlled code?
 *
 * `require.resolve` CANNOT answer this on its own: Node resolves symlinks, so a pnpm-style
 * `<project>/node_modules/<name>` link into an out-of-tree store answers with the store path and the
 * package looks external. The link's own existence under the project is what makes the module the
 * repo's code (the repo's package.json/lockfile chose it), so the check is an lstat of the link —
 * which also matches a broken link, the conservative direction.
 */
function isInstalledInProject(projectRoot, packageName) {
  const root = canonicalRoot(projectRoot);
  if (!root || !packageName) return false;
  try {
    fs.lstatSync(path.join(root, 'node_modules', packageName));
    return true;
  } catch {
    /* expected: the project did not install a package by this name */
    return false;
  }
}

function isUnder(root, candidate) {
  if (!root || !candidate) return false;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate === root || candidate.startsWith(prefix);
}

/**
 * Is a resolved module file inside the project (config) root — i.e. repo-controlled code?
 *
 * Every spelling is compared (as-resolved and realpath, on both sides), because a package manager
 * may resolve `<project>/node_modules/x` through a symlink into a store OUTSIDE the project (pnpm):
 * realpath alone would call that repo-external and skip the gate, and the as-resolved path alone
 * would miss a symlinked project root itself. A file inside the tree under ANY spelling is
 * repo-controlled, which is the conservative direction.
 */
function isWithinProjectTree(projectRoot, resolvedFile) {
  if (!projectRoot || !resolvedFile) return false;
  const root = path.resolve(String(projectRoot));
  const file = path.resolve(String(resolvedFile));
  const rootReal = canonicalRoot(projectRoot);
  const fileReal = canonicalRoot(resolvedFile);
  return isUnder(root, file) || isUnder(root, fileReal) || isUnder(rootReal, file) || isUnder(rootReal, fileReal);
}

/** Wrap a plugin handler so it re-checks trust at dispatch time (revocation) before it runs. */
function guardedHandler(handler, guard) {
  if (typeof guard !== 'function') return handler;
  return async (payload) => {
    if ((await guard()) !== true) return { decision: 'allow' };
    return handler(payload);
  };
}

function registerHooksObject(registry, hooks, { source = 'plugin', guard = null } = {}) {
  if (!registry?.use || !hooks || typeof hooks !== 'object') return [];
  const disposers = [];
  for (const [hook, handler] of Object.entries(hooks)) {
    if (typeof handler === 'function') {
      disposers.push(registry.use(hook, guardedHandler(handler, guard), { source }));
    } else if (Array.isArray(handler)) {
      handler.filter((fn) => typeof fn === 'function')
        .forEach((fn) => disposers.push(registry.use(hook, guardedHandler(fn, guard), { source })));
    }
  }
  return disposers;
}

module.exports = {
  HookPluginLoader,
  registerHooksObject,
  guardedHandler,
  isWithinProjectTree,
  isInstalledInProject,
};
