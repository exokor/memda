'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_CANDIDATES = 20;
function normalizeReference(value) { return String(value || "").trim().replace(/^\.\//, ""); }
function inRoot(file, root) { return file === root || file.startsWith(root + path.sep); }
async function canonicalRoot(value) {
  const real = await fs.promises.realpath(path.resolve(String(value || "")));
  const stat = await fs.promises.stat(real);
  if (!stat.isDirectory()) throw Object.assign(new Error("authorized root is not a directory"), { code: "ENOTDIR" });
  return real;
}
async function canonicalRoots(values) {
  const roots = [];
  const degraded = [];
  const seen = new Set();
  for (const value of values || []) {
    try {
      const real = await canonicalRoot(value);
      if (!seen.has(real)) { seen.add(real); roots.push(real); }
    } catch (error) {
      degraded.push({ root: path.resolve(String(value || "")), reason: error?.code || "root-check-failed" });
    }
  }
  return { roots, degraded };
}
async function existingAncestor(value) {
  let current = value;
  while (true) {
    try { return { real: await fs.promises.realpath(current), lexical: current }; }
    catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}
async function safeFile(root, relPath) {
  let realRoot;
  try { realRoot = await canonicalRoot(root); }
  catch (error) { return { incomplete: true, reason: error?.code || "root-check-failed" }; }
  const raw = path.isAbsolute(relPath) ? path.resolve(relPath) : path.resolve(realRoot, relPath);
  let lexical = raw;
  try {
    lexical = await fs.promises.realpath(raw);
  } catch (error) {
    if (error?.code !== "ENOENT") return { incomplete: true, reason: error?.code || "file-check-failed" };
    try {
      const ancestor = await existingAncestor(raw);
      lexical = path.resolve(ancestor.real, path.relative(ancestor.lexical, raw));
    } catch (ancestorError) {
      return { incomplete: true, reason: ancestorError?.code || "ancestor-check-failed" };
    }
  }
  if (!inRoot(lexical, realRoot)) return { denied: true, reason: "path escapes authorized root" };
  try {
    const realFile = await fs.promises.realpath(lexical);
    if (!inRoot(realFile, realRoot)) return { denied: true, reason: "symlink escapes authorized root" };
    const stat = await fs.promises.stat(realFile);
    return stat.isFile() ? { path: realFile } : { missing: true };
  } catch (error) {
    if (error?.code === "ENOENT") return { missing: true };
    return { incomplete: true, reason: error?.code || "file check failed" };
  }
}
function candidate(pathname, root, matchKind, worktree = null, branch = "") {
  return { canonicalPath: pathname, root, relPath: path.relative(root, pathname) || path.basename(pathname), matchKind, worktree: worktree || root, branch };
}
function dedupeCandidates(values) {
  const seen = new Set();
  return values.filter(value => value?.canonicalPath && !seen.has(value.canonicalPath) && (seen.add(value.canonicalPath), true)).slice(0, MAX_CANDIDATES);
}
async function resolveFileReference({ project, requestedPath, roots, ownRoots, inventory = [], complete = true, searchedScopes, autoResolveBare = true }) {
  const requested = normalizeReference(requestedPath);
  if (!requested) return { status: "invalid", reason: "empty path" };
  const canonical = await canonicalRoots(roots);
  const rootList = canonical.roots;
  const scopes = searchedScopes || rootList;
  if (!rootList.length) {
    return {
      status: "incomplete", searchedScopes: scopes, degraded: canonical.degraded,
      retryable: true, reason: canonical.degraded[0]?.reason || "no authorized search roots",
    };
  }
  let projectRoot;
  try { projectRoot = await canonicalRoot(project); }
  catch (error) {
    return {
      status: "incomplete", searchedScopes: scopes,
      degraded: [...canonical.degraded, { root: path.resolve(String(project || "")), reason: error?.code || "project-check-failed" }],
      retryable: true, reason: error?.code || "project-check-failed",
    };
  }
  const rootSet = new Set(rootList);
  if (!rootSet.has(projectRoot)) {
    return { status: "denied", reason: "project is not authorized" };
  }
  const canonicalOwn = await canonicalRoots(ownRoots || [project]);
  const ownSet = new Set(canonicalOwn.roots.filter(root => rootSet.has(root)));
  ownSet.add(projectRoot);
  if (path.isAbsolute(requestedPath)) {
    let incomplete = null;
    for (const root of rootList) {
      const checked = await safeFile(root, requestedPath);
      if (checked.path) return { status: "resolved", ...candidate(checked.path, root, "absolute"), searchedScopes: scopes, complete: true };
      if (checked.missing) return { status: "not-found", searchedScopes: scopes, suggestions: [], complete: true };
      if (checked.incomplete && !incomplete) incomplete = checked;
    }
    if (incomplete) {
      return { status: "incomplete", searchedScopes: scopes, retryable: true, reason: incomplete.reason };
    }
    return { status: "denied", reason: "absolute path is outside authorized roots" };
  }
  const degraded = canonical.degraded.slice();
  // The requested checkout and its repository root win immediately. Sibling exact
  // matches are collected because selecting one silently would hide identity errors.
  const siblingExact = [];
  for (const root of rootList) {
    const checked = await safeFile(root, requested);
    if (checked.path) {
      if (ownSet.has(root)) {
        return { status: "resolved", ...candidate(checked.path, root, "exact"), searchedScopes: scopes, complete };
      }
      siblingExact.push(candidate(checked.path, root, "exact"));
    }
    if (checked.denied && ownSet.has(root)) {
      return { status: "denied", reason: checked.reason };
    }
    if (checked.incomplete) degraded.push({ root, reason: checked.reason });
  }
  const exact = dedupeCandidates(siblingExact);
  const exactTruncated = siblingExact.length > exact.length;
  if (exact.length === 1 && complete && !degraded.length) {
    return { status: "resolved", ...exact[0], searchedScopes: scopes, complete: true, provenance: "sibling-worktree" };
  }
  if (exact.length) {
    return { status: "ambiguous", candidates: exact, searchedScopes: scopes, complete: complete && !exactTruncated, truncated: exactTruncated };
  }
  const qualified = requested.includes("/") || requested.includes("\\");
  const found = [];
  for (const entry of inventory) {
    const rel = String(entry?.path || "");
    if (!rel) continue;
    let root;
    try { root = await canonicalRoot(entry?.root); }
    catch (error) {
      degraded.push({ root: path.resolve(String(entry?.root || "")), reason: error?.code || "inventory-root-check-failed" });
      continue;
    }
    if (!rootSet.has(root)) continue;
    const kind = rel.endsWith("/" + requested) ? "suffix" : path.basename(rel) === path.basename(requested) ? "basename" : "";
    if (!kind) continue;
    const checked = await safeFile(root, rel);
    if (checked.path) found.push(candidate(checked.path, root, kind, entry.worktree, entry.branch));
    else if (checked.incomplete) degraded.push({ root, reason: checked.reason });
  }
  const candidates = dedupeCandidates(found);
  const truncated = found.length > candidates.length;
  if (autoResolveBare && !qualified && candidates.length === 1 && complete && !degraded.length) {
    return { status: "resolved", ...candidates[0], searchedScopes: scopes, complete: true };
  }
  if (candidates.length) return { status: "ambiguous", candidates, searchedScopes: scopes, complete: complete && !truncated, truncated, degraded };
  if (!complete || degraded.length) {
    return {
      status: "incomplete", searchedScopes: scopes, degraded, retryable: true,
      reason: degraded[0]?.reason || "search budget exhausted",
    };
  }
  return { status: "not-found", searchedScopes: scopes, suggestions: [], complete: true };
}
module.exports = { normalizeReference, resolveFileReference, safeFile, _dedupeCandidates: dedupeCandidates };
