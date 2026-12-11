'use strict';

const fs = require('node:fs');
const path = require('node:path');
const resolver = require('./file-reference-resolver');
const { resolveWorktreeRepoRoot } = require('./worktree-cwd');
const { grantForAbsolutePath, refusal } = require('./session-path-grant');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

function createFileReferenceService({ runGitRead, getSessionIdentity, isValidProjectPath, resolveSpecial, grantDeps }) {
  async function ownRoots(project) {
    const canonicalProject = await fs.promises.realpath(path.resolve(project));
    const repo = await resolveWorktreeRepoRoot(canonicalProject);
    const projectRoot = repo?.ok ? repo.worktreeRoot : canonicalProject;
    return {
      canonicalProject,
      projectRoot,
      commonRoot: repo?.ok ? repo.cwd : '',
      isGit: Boolean(repo?.ok),
      roots: [projectRoot],
    };
  }

  async function isAuthorizedReviewProject(project, sessionId = '') {
    if (await isValidProjectPath(project)) return true;
    if (!sessionId) return false;
    let realProject;
    try { realProject = await fs.promises.realpath(path.resolve(project)); }
    catch (error) { return false; }
    let identity;
    try { identity = await getSessionIdentity(String(sessionId)); }
    catch (error) { return false; }
    const rows = [identity?.ctm, identity?.primaryAgent, ...(identity?.agents || [])].filter(Boolean);
    const values = [
      identity?.ctmCwd, identity?.ctmProjectPath, identity?.scrollbackCwd, identity?.primaryProjectPath,
      ...(identity?.agentWorkspaces || []).map(workspace => workspace.projectPath),
      ...rows.flatMap(row => [row.cwd, row.project_path]),
    ];
    for (const value of values) {
      if (!value || !path.isAbsolute(value)) continue;
      try {
        if (await fs.promises.realpath(value) === realProject) return true;
      } catch (error) {
        if (error?.code === 'EACCES') return false;
      }
    }
    return false;
  }

  function expandHome(requestedPath) {
    const value = String(requestedPath || '');
    return value.startsWith('~/') ? path.join(homeDir() || '', value.slice(2)) : value;
  }

  async function resolveReviewFileInner(project, requestedPath, options = {}) {
    const special = resolveSpecial ? await resolveSpecial(requestedPath) : null;
    if (special) return special;
    requestedPath = expandHome(requestedPath);
    const own = await ownRoots(project);
    const originallyAbsolute = path.isAbsolute(requestedPath);
    let local = await resolver.resolveFileReference({
      project: own.projectRoot,
      requestedPath: originallyAbsolute ? requestedPath : path.resolve(own.canonicalProject, requestedPath),
      roots: own.roots,
      ownRoots: own.roots,
    });
    if (['resolved', 'invalid'].includes(local.status)) return local;
    if (local.status === 'denied' && (!originallyAbsolute || !own.isGit)) return local;
    if (!originallyAbsolute) {
      local = await resolver.resolveFileReference({
        project: own.projectRoot, requestedPath, roots: own.roots, ownRoots: own.roots,
      });
      if (['resolved', 'denied', 'invalid'].includes(local.status)) return local;
    }
    if (!own.isGit) return local;
    const worker = await runGitRead('resolveFileReference', {
      cwd: own.canonicalProject, requestedPath, maxRoots: 20, maxCandidates: 100,
    });
    const searchedScopes = Array.isArray(worker?.searchedScopes) ? worker.searchedScopes : own.roots;
    const authorizedRoots = [];
    for (const scope of Array.isArray(worker?.authorizedScopes) ? worker.authorizedScopes : []) {
      const facts = await resolveWorktreeRepoRoot(String(scope), { fresh: true, strictRegistration: true });
      if (facts.ok && facts.cwd === own.commonRoot) authorizedRoots.push(facts.worktreeRoot);
    }
    const result = await resolver.resolveFileReference({
      project: own.projectRoot, requestedPath,
      roots: [...new Set([...own.roots, ...authorizedRoots])],
      ownRoots: own.roots,
      inventory: Array.isArray(worker?.candidates) ? worker.candidates : [],
      complete: worker?.complete !== false,
      searchedScopes,
      autoResolveBare: options.autoResolveBare !== false,
    });
    if (Array.isArray(worker?.degraded) && worker.degraded.length) {
      result.degraded = [...(result.degraded || []), ...worker.degraded];
      result.complete = false;
      if (result.status === 'not-found') {
        result.status = 'incomplete';
        result.retryable = true;
        result.reason = worker.degraded[0].reason || 'search degraded';
      }
    }
    return result;
  }

  // The
  // grant stage is a thin wrapper around the resolver above — the one choke point behind
  // file-resolve, file-preview, file-raw, document, source and reveal. It runs only for a
  // `denied` ABSOLUTE path with a session id and grant deps; every other outcome (resolved,
  // ambiguous, incomplete, invalid, relative-path denials — including the early return for a
  // non-git session cwd inside the inner function) is returned byte-for-byte as before.
  let homeRealpath = null;
  async function grantHome() {
    if (homeRealpath === null) {
      homeRealpath = '';
      try { homeRealpath = await fs.promises.realpath(homeDir() || ''); }
      catch (error) { homeRealpath = ''; } // HANDLE: an unresolvable HOME only drops the ~/… needle
    }
    return homeRealpath;
  }

  async function resolveReviewFile(project, requestedPath, options = {}) {
    const local = await resolveReviewFileInner(project, requestedPath, options);
    if (local.status !== 'denied') return local;
    // A resolveSpecial (scratchpad) result is never re-judged.
    if (local.matchKind === 'scratchpad' || local.provenance === 'session-scratchpad') return local;
    const expanded = expandHome(requestedPath);
    if (!path.isAbsolute(expanded)) return local; // relative-path denials are unchanged
    const sessionId = String(options.sessionId || '');
    if (!sessionId || !grantDeps || typeof grantDeps.admittedRootFor !== 'function'
      || typeof grantDeps.candidateTexts !== 'function') {
      // An absolute denial with no session evidence to consult still owes the
      // user the sentence instead of the resolver's internal wording.
      return { ...local, ...refusal('not-printed') };
    }
    const grant = await grantForAbsolutePath({ requested: requestedPath, expanded, sessionId }, {
      realpath: value => fs.promises.realpath(value),
      stat: value => fs.promises.stat(value),
      admittedRootFor: value => grantDeps.admittedRootFor(value),
      candidateTexts: (id, needles) => grantDeps.candidateTexts(id, needles),
      home: await grantHome(),
    });
    if (!grant.ok) {
      const denied = { ...local, ...refusal(grant.code) };
      // An absolute path outside every root that does not exist is missing, not forbidden.
      if (grant.code === 'not-found') denied.status = 'not-found';
      return denied;
    }
    // The grant is (root, file) through safeFile, so a symlink that escapes the granted
    // root is still refused (TOCTOU between realpath and this check included).
    const checked = await resolver.safeFile(grant.root, grant.real);
    if (!checked.path) {
      const status = checked.denied ? 'denied' : checked.incomplete ? 'incomplete' : 'not-found';
      return { ...local, status, reason: checked.reason };
    }
    return {
      status: 'resolved',
      canonicalPath: checked.path,
      root: grant.root,
      relPath: path.relative(grant.root, checked.path) || path.basename(checked.path),
      matchKind: grant.kind === 'repo' ? 'granted-repo' : 'granted-printed',
      worktree: grant.root,
      branch: '',
      searchedScopes: local.searchedScopes || [],
      complete: true,
      grant: { kind: grant.kind },
    };
  }

  async function resolveSourceReference(project, requestedPath, options = {}) {
    return resolveReviewFile(project, requestedPath, { autoResolveBare: false, ...options });
  }

  return { isAuthorizedReviewProject, resolveReviewFile, resolveSourceReference };
}

module.exports = { createFileReferenceService };
