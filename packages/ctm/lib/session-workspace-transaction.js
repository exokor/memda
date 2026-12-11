'use strict';

const path = require('path');

const VALID_WORKSPACE_MODES = new Set(['link_existing', 'create_worktree', 'switch_worktree']);
const VALID_RESTART_POLICIES = new Set(['metadata_only', 'restart_now', 'next_turn']);
const WORKTREE_NAME_RE = /^[a-zA-Z0-9_-]+$/;

function normalizeWorkspaceMode(value, opts = {}) {
  if (opts.createWorktree === true) return 'create_worktree';
  const mode = String(value || '').trim().toLowerCase();
  return VALID_WORKSPACE_MODES.has(mode) ? mode : 'link_existing';
}

function normalizeRestartPolicy(value) {
  const policy = String(value || '').trim().toLowerCase();
  return VALID_RESTART_POLICIES.has(policy) ? policy : 'metadata_only';
}

function normalizeWorkspaceNamespace(value, fallback = 'memda') {
  const clean = String(value || fallback || '').trim().toLowerCase();
  return clean === 'claude' ? 'claude' : 'memda';
}

function slugifyWorktreeName(value, fallback = 'worktree') {
  const raw = String(value || '').trim();
  const slug = raw
    .replace(/^refs\/heads\//, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 56)
    .replace(/^-+|-+$/g, '');
  return slug || fallback;
}

function validWorktreeName(value) {
  return WORKTREE_NAME_RE.test(String(value || ''));
}

function defaultWorktreeName({ requestedName, branchName, title, targetPath, sessionId } = {}) {
  const direct = String(requestedName || branchName || '').trim();
  if (direct) return slugifyWorktreeName(direct, 'worktree');
  const titleSlug = slugifyWorktreeName(title || '', '');
  if (titleSlug) return titleSlug;
  const base = path.basename(String(targetPath || '').replace(/[\/\\]+$/, ''));
  const baseSlug = slugifyWorktreeName(base || '', '');
  if (baseSlug) return baseSlug;
  return slugifyWorktreeName(String(sessionId || '').slice(0, 12), 'worktree');
}

function isAgentWorktreePath(value) {
  return /\/\.(?:claude|memda)\/worktrees\//.test(String(value || ''));
}

function workspaceKind({ cwd, worktreePath, gitTracked } = {}) {
  if (isAgentWorktreePath(cwd) || isAgentWorktreePath(worktreePath)) return 'git_worktree';
  if (worktreePath) return 'git_worktree';
  if (gitTracked) return 'git_directory';
  return 'plain_directory';
}

module.exports = {
  defaultWorktreeName,
  isAgentWorktreePath,
  normalizeRestartPolicy,
  normalizeWorkspaceMode,
  normalizeWorkspaceNamespace,
  slugifyWorktreeName,
  validWorktreeName,
  workspaceKind,
  WORKTREE_NAME_RE,
};
