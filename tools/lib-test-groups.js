'use strict';

// Shared test-group loader, used by both projects. A named group caps concurrency
// for files that share a resource contention profile (spawns-server, real-sqlite,
// child-process, real-timers, wall-clock); a file in no group runs at the caller's wide
// (ungrouped) concurrency. The config file (tests/test-groups.json) carries ONLY
// the caps:
// { "groups": { "<name>": { "maxConcurrent": <int> } } }
// Membership is derived from test source by tools/classify-test-groups.js, once per
// project per process (memoised), and is exposed as `config.membership`
// ({ "<project-relative path>": ["<groupName>", ...] }).

const fs = require('node:fs');
const path = require('node:path');
const { classifyProject } = require('./classify-test-groups');

const membershipByProject = new Map();

function derivedMembership(projectRoot) {
  const key = path.resolve(projectRoot);
  if (!membershipByProject.has(key)) membershipByProject.set(key, classifyProject(key));
  return membershipByProject.get(key);
}

function loadTestGroups(configPath, projectRoot, options) {
  let membership;
  if (options === undefined || (options && typeof options === 'object' && !Array.isArray(options) && !Object.hasOwn(options, 'files'))) {
    membership = derivedMembership(projectRoot);
  } else {
    membership = classifyProject(projectRoot, options);
  }
  if (!fs.existsSync(configPath)) return { groups: {}, membership };
  const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || typeof parsed.groups !== 'object') {
    throw new Error(`invalid test-groups config: ${configPath} (expected { groups })`);
  }
  return { groups: parsed.groups, membership };
}

// Reuses run-test-suite.js's glob-to-regexp shape (a project-relative glob, `*` =
// one path segment, `**` = any depth) -- duplicated here (not required from
// run-test-suite.js) so memda's runner doesn't have to import a CTM-named file.
function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { out += '.*'; i += 1; } else { out += '[^/]*'; }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

// Returns the list of group names a project-relative file path belongs to (usually
// 0 or 1, but a file can match more than one membership glob).
function groupsForFile(config, relFile) {
  const names = new Set();
  for (const [glob, groupNames] of Object.entries(config.membership || {})) {
    if (globToRegExp(glob).test(relFile)) {
      for (const name of groupNames) names.add(name);
    }
  }
  return [...names];
}

// The effective cap for a file: the MINIMUM maxConcurrent across every group it
// belongs to (conservative -- a file in two capped groups honors the tighter one),
// or `wideConcurrency` (uncapped/default) if it belongs to no group.
function effectiveConcurrencyFor(config, relFile, wideConcurrency) {
  const names = groupsForFile(config, relFile);
  if (!names.length) return wideConcurrency;
  let cap = wideConcurrency;
  for (const name of names) {
    const groupCap = config.groups?.[name]?.maxConcurrent;
    if (typeof groupCap === 'number' && groupCap < cap) cap = groupCap;
  }
  return cap;
}

// Partitions files into { grouped: Map<groupKey, files[]>, wide: files[] } where
// groupKey is the SORTED, joined set of group names a file belongs to (so files
// sharing the exact same group membership run together, capped at the tightest
// maxConcurrent among them) -- wide holds every ungrouped file.
function partitionByGroup(config, files) {
  const grouped = new Map();
  const wide = [];
  for (const file of files) {
    const names = groupsForFile(config, file);
    if (!names.length) {
      wide.push(file);
      continue;
    }
    const key = [...names].sort().join('+');
    if (!grouped.has(key)) grouped.set(key, { names, files: [] });
    grouped.get(key).files.push(file);
  }
  return { grouped, wide };
}

module.exports = {
  loadTestGroups,
  globToRegExp,
  groupsForFile,
  effectiveConcurrencyFor,
  partitionByGroup,
};
