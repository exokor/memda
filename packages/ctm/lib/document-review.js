'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const parse5 = require('parse5');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

const SUPPORTED_EXTENSIONS = new Set(['.md', '.markdown', '.mdown', '.txt', '.html', '.htm']);
const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

function httpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code || 'ERR_DOCUMENT_REVIEW';
  return err;
}

function normalizeLine(value, fallback = 1) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function allowedRoots(options = {}) {
  const roots = [];
  const home = options.home || homeDir();
  if (home) roots.push(home);
  if (Array.isArray(options.roots)) roots.push(...options.roots);
  return roots
    .filter(Boolean)
    .map((root) => {
      try { return fs.realpathSync.native ? fs.realpathSync.native(root) : fs.realpathSync(root); }
      catch { return path.resolve(root); }
    });
}

function isInside(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

function splitPathAndLine(input, fallbackLine = 1) {
  let raw = String(input || '').trim();
  let line = fallbackLine;
  const match = raw.match(/^(.*):(\d+)$/);
  if (match) {
    raw = match[1];
    line = normalizeLine(match[2], fallbackLine);
  }
  return { rawPath: raw, line };
}

function realpathOrResolve(value) {
  const resolved = path.resolve(value);
  try { return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved); }
  catch { return resolved; }
}

function normalizeBaseCwd(cwd) {
  if (!cwd) return '';
  const raw = String(cwd || '').trim();
  if (!raw || !path.isAbsolute(raw)) return '';
  try {
    const stat = fs.statSync(raw);
    const dir = stat.isDirectory() ? raw : path.dirname(raw);
    return realpathOrResolve(dir);
  } catch {
    return '';
  }
}

function resolveInputPath(rawPath, options = {}) {
  if (!rawPath) return '';
  if (/^~(?:\/|$)/.test(rawPath)) {
    const home = options.home || homeDir();
    if (!home) return '';
    return path.resolve(home, rawPath === '~' ? '' : rawPath.slice(2));
  }
  if (path.isAbsolute(rawPath)) return path.resolve(rawPath);
  const baseCwd = normalizeBaseCwd(options.cwd);
  if (!baseCwd) throw httpError('relative document path requires a session cwd', 400, 'EINVAL');
  return path.resolve(baseCwd, rawPath);
}

function projectRootFor(filePath) {
  const cwd = fs.statSync(filePath).isDirectory() ? filePath : path.dirname(filePath);
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function reviewRootFor(filePath, options = {}) {
  const gitRoot = projectRootFor(filePath);
  if (gitRoot) return gitRoot;

  const realPath = realpathOrResolve(filePath);
  const baseCwd = normalizeBaseCwd(options.cwd);
  if (baseCwd && isInside(baseCwd, realPath)) return baseCwd;
  return realpathOrResolve(path.dirname(realPath));
}

function normalizeRelativeDocRef(rawPath) {
  let value = String(rawPath || '').trim().replace(/\\/g, '/');
  while (value.startsWith('./')) value = value.slice(2);
  return value.replace(/^\/+/, '');
}

function trackedDocumentPaths(projectRoot, options = {}) {
  const maxPaths = Math.max(1, Number(options.maxSearchPaths) || 10000);
  let output = '';
  try {
    output = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: Math.max(1024 * 1024, Number(options.maxSearchBytes) || 8 * 1024 * 1024),
    });
  } catch {
    return [];
  }
  const paths = output.split('\0').filter(Boolean);
  const docPaths = paths.filter((entry) => SUPPORTED_EXTENSIONS.has(path.extname(entry).toLowerCase()));
  if (docPaths.length > maxPaths) return [];
  return docPaths;
}

function projectDocumentCandidates(rawPath, baseCwd, options = {}) {
  const normalized = normalizeRelativeDocRef(rawPath);
  if (!normalized || path.isAbsolute(rawPath) || /^~(?:\/|$)/.test(rawPath)) return [];
  if (!SUPPORTED_EXTENSIONS.has(path.extname(normalized).toLowerCase())) return [];
  const projectRoot = projectRootFor(baseCwd);
  if (!projectRoot) return [];
  let realProjectRoot = '';
  try {
    realProjectRoot = fs.realpathSync.native ? fs.realpathSync.native(projectRoot) : fs.realpathSync(projectRoot);
  } catch {
    realProjectRoot = path.resolve(projectRoot);
  }
  const roots = allowedRoots(options);
  const seen = new Set();
  return trackedDocumentPaths(projectRoot, options)
    .filter((entry) => entry === normalized || entry.endsWith('/' + normalized))
    .filter((entry) => {
      if (seen.has(entry)) return false;
      seen.add(entry);
      return true;
    })
    .map((entry) => {
      const candidatePath = path.join(projectRoot, entry);
      try {
        const stat = fs.statSync(candidatePath);
        if (!stat.isFile()) return null;
        const realPath = fs.realpathSync.native ? fs.realpathSync.native(candidatePath) : fs.realpathSync(candidatePath);
        if (!isInside(realProjectRoot, realPath)) return null;
        if (!roots.some((root) => isInside(root, realPath))) return null;
        return {
          path: realPath,
          relativePath: path.relative(realProjectRoot, realPath),
          projectRoot: realProjectRoot,
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// All git worktrees of the repo containing `projectRoot`, ordered with main-style
// checkouts first (work usually lands there) and ad-hoc worktrees after, capped so a
// fallback search can't fan out across dozens of checkouts.
function worktreeRootsFor(projectRoot, cap = 20) {
  let out = '';
  try {
    out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch { return []; }
  const roots = [];
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) roots.push(line.slice('worktree '.length).trim());
  }
  const isWorktreeSubdir = (p) => /\/\.(?:claude|memda)\/worktrees\/|\/\.worktrees\//.test(p);
  roots.sort((a, b) => (isWorktreeSubdir(a) ? 1 : 0) - (isWorktreeSubdir(b) ? 1 : 0));
  return roots.slice(0, Math.max(1, cap));
}

// Candidates for `normalized` within a single worktree `root` (tracked + untracked,
// security-checked against the allowed roots).
function candidatesInRoot(normalized, root, roots, options = {}) {
  let realRoot = '';
  try { realRoot = fs.realpathSync.native ? fs.realpathSync.native(root) : fs.realpathSync(root); }
  catch { realRoot = path.resolve(root); }
  const out = [];
  for (const entry of trackedDocumentPaths(root, options)) {
    if (entry !== normalized && !entry.endsWith('/' + normalized)) continue;
    const candidatePath = path.join(root, entry);
    try {
      const stat = fs.statSync(candidatePath);
      if (!stat.isFile()) continue;
      const realPath = fs.realpathSync.native ? fs.realpathSync.native(candidatePath) : fs.realpathSync(candidatePath);
      if (!isInside(realRoot, realPath)) continue;
      if (!roots.some((r) => isInside(r, realPath))) continue;
      out.push({ path: realPath, relativePath: path.relative(realRoot, realPath), projectRoot: realRoot });
    } catch { /* skip unreadable */ }
  }
  return out;
}

// Fallback when a relative doc isn't in the session's own checkout: the file may live in
// a SIBLING worktree of the same repo (common when work lands on main while a session runs
// in a feature worktree). Search the other worktrees, deduped by real path.
function siblingWorktreeCandidates(rawPath, baseCwd, options = {}) {
  const normalized = normalizeRelativeDocRef(rawPath);
  if (!normalized || path.isAbsolute(rawPath) || /^~(?:\/|$)/.test(rawPath)) return [];
  if (!SUPPORTED_EXTENSIONS.has(path.extname(normalized).toLowerCase())) return [];
  const ownRoot = projectRootFor(baseCwd);
  if (!ownRoot) return [];
  let realOwn = '';
  try { realOwn = fs.realpathSync.native ? fs.realpathSync.native(ownRoot) : fs.realpathSync(ownRoot); }
  catch { realOwn = path.resolve(ownRoot); }
  const roots = allowedRoots(options);
  const seen = new Set();
  const result = [];
  for (const wt of worktreeRootsFor(ownRoot)) {
    let realWt = '';
    try { realWt = fs.realpathSync.native ? fs.realpathSync.native(wt) : fs.realpathSync(wt); }
    catch { realWt = path.resolve(wt); }
    if (realWt === realOwn) continue; // own worktree already searched by the caller
    for (const c of candidatesInRoot(normalized, wt, roots, options)) {
      if (seen.has(c.path)) continue;
      seen.add(c.path);
      result.push(c);
    }
  }
  return result;
}

function resolveUniqueProjectDocument(rawPath, baseCwd, options = {}) {
  let candidates = projectDocumentCandidates(rawPath, baseCwd, options);
  if (candidates.length === 0) {
    // Not in the session's own checkout — look in the repo's other worktrees.
    candidates = siblingWorktreeCandidates(rawPath, baseCwd, options);
  }
  if (candidates.length === 1) return candidates[0].path;
  if (candidates.length > 1) {
    const err = httpError(
      `multiple documents match ${String(rawPath || '').trim()}`,
      409,
      'EAMBIGUOUS'
    );
    err.candidates = candidates.slice(0, 50);
    throw err;
  }
  return '';
}

function resolveDocumentTarget(input, options = {}) {
  const { rawPath, line } = splitPathAndLine(input, options.line || 1);
  if (!rawPath) throw httpError('path required', 400, 'EINVAL');

  let resolved = resolveInputPath(rawPath, options);
  let realPath = '';
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) throw httpError('document path must be a file', 400, 'EINVAL');
    if (stat.size > (options.maxBytes || DEFAULT_MAX_BYTES)) {
      throw httpError('document too large for review', 413, 'ETOOLARGE');
    }
    realPath = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch (err) {
    if (err.statusCode) throw err;
    const baseCwd = normalizeBaseCwd(options.cwd);
    const found = baseCwd ? resolveUniqueProjectDocument(rawPath, baseCwd, options) : '';
    if (found) {
      resolved = found;
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) throw httpError('document path must be a file', 400, 'EINVAL');
      if (stat.size > (options.maxBytes || DEFAULT_MAX_BYTES)) {
        throw httpError('document too large for review', 413, 'ETOOLARGE');
      }
      realPath = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    } else {
      throw httpError('document not found', 404, 'ENOENT');
    }
  }

  const roots = allowedRoots(options);
  if (!roots.some((root) => isInside(root, realPath))) {
    throw httpError('document must be under an allowed root', 403, 'EACCES');
  }

  const ext = path.extname(realPath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    throw httpError('unsupported document type', 400, 'EINVAL');
  }

  const projectRoot = reviewRootFor(realPath, options);
  const realProjectRoot = fs.realpathSync.native ? fs.realpathSync.native(projectRoot) : fs.realpathSync(projectRoot);
  if (!isInside(realProjectRoot, realPath)) {
    throw httpError('document is outside the review root', 403, 'EACCES');
  }

  return {
    path: realPath,
    line,
    projectRoot: realProjectRoot,
    relativePath: path.relative(realProjectRoot, realPath),
  };
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || 'section';
}

function uniqueSlug(base, seen) {
  const root = slugify(base);
  const count = seen.get(root) || 0;
  seen.set(root, count + 1);
  return count ? `${root}-${count + 1}` : root;
}

function blockId(type, start, end, text) {
  const hash = crypto.createHash('sha1').update(`${type}:${start}:${end}:${text}`).digest('hex').slice(0, 8);
  return `b-${start}-${end}-${hash}`;
}

function parseDocument(content) {
  const lines = content.split(/\r?\n/);
  const headings = [];
  const blocks = [];
  const headingSlugs = new Map();
  let i = 0;

  const pushBlock = (type, start, end) => {
    const text = lines.slice(start - 1, end).join('\n').trim();
    if (!text) return;
    blocks.push({
      id: blockId(type, start, end, text),
      type,
      lineStart: start,
      lineEnd: end,
      text,
    });
  };

  while (i < lines.length) {
    const line = lines[i];
    const lineNo = i + 1;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const text = heading[2].trim();
      const slug = uniqueSlug(text, headingSlugs);
      headings.push({ level: heading[1].length, text, line: lineNo, slug });
      blocks.push({
        id: `h-${lineNo}-${slug}`,
        type: 'heading',
        level: heading[1].length,
        lineStart: lineNo,
        lineEnd: lineNo,
        text,
        slug,
      });
      i += 1;
      continue;
    }

    if (/^```/.test(line.trim())) {
      const start = lineNo;
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i].trim())) i += 1;
      if (i < lines.length) i += 1;
      pushBlock('code', start, i);
      continue;
    }

    if (/^\s*(?:[-*+]\s+|\d+\.\s+)/.test(line)) {
      const start = lineNo;
      i += 1;
      while (i < lines.length && (/^\s*(?:[-*+]\s+|\d+\.\s+)/.test(lines[i]) || /^\s{2,}\S/.test(lines[i]))) i += 1;
      pushBlock('list', start, i);
      continue;
    }

    const start = lineNo;
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !/^```/.test(lines[i].trim()) &&
      !/^\s*(?:[-*+]\s+|\d+\.\s+)/.test(lines[i])
    ) {
      i += 1;
    }
    pushBlock('paragraph', start, i);
  }

  return {
    lines: lines.map((text, index) => ({ number: index + 1, text })),
    headings,
    blocks,
  };
}

// HTML block extraction: block granularity = block-level elements, so the extraction
// descends through structural wrapper elements. Same block shape as parseDocument's
// Markdown blocks — {id, type, lineStart, lineEnd, text} via the SAME blockId() hash, so a
// block-anchored comment behaves identically whether the document is Markdown or HTML, and
// one comment store (crState.comments) can render either. parse5 is an existing direct
// dependency (package.json) used elsewhere for HTML — no new npm dependency. A tolerant
// full-document parse (not a fragment) since documents are complete <html> files;
// sourceCodeLocationInfo gives per-node line numbers.
//
// A first cut emitted only direct <body> children, so a doc structured as body > main (this
// repo's own review docs) yielded zero blocks, and body > div.wrap yielded one giant
// div per top-level wrapper. Two different rules
// for two different kinds of wrapper —
//  - SEMANTIC_WRAPPER_TAGS (main/article/section/header/footer/nav/aside) are never a comment
//    target themselves, so they ALWAYS descend into their children, regardless of what those
//    children are. `<main><h1>T</h1><h2>A</h2><p>x</p></main>` must yield 3 blocks, not one
//    giant <main> block — "descend only if it has a wrapper child" fails exactly this shape.
//    If a semantic wrapper's subtree collects ZERO blocks (e.g. a wrapper
//    holding only bare text with no block-level element children at all), it is emitted as a
//    leaf itself so that text is not silently dropped.
//  - `div` is different: a div is routinely used as a leaf styling hook (`div.card` wrapping
//    a single `<p>`), so a div only descends when it has a further WRAPPER_TAGS child of its
//    own; otherwise it is captured whole as one leaf block.
const HTML_BLOCK_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'pre', 'table', 'ul', 'ol', 'blockquote', 'div']);
const SEMANTIC_WRAPPER_TAGS = new Set(['main', 'article', 'section', 'header', 'footer', 'nav', 'aside']);
const WRAPPER_TAGS = new Set([...SEMANTIC_WRAPPER_TAGS, 'div']);
// Leaf-eligible = the original leaf block tags plus every wrapper tag (a wrapper becomes a
// leaf block itself when it has no further structural child to descend into, or — for a
// semantic wrapper — when descending collected nothing at all).
const LEAF_ELIGIBLE_TAGS = new Set([...HTML_BLOCK_TAGS, ...WRAPPER_TAGS]);

function collectText(node) {
  if (!node) return '';
  if (node.nodeName === '#text') return node.value || '';
  if (!Array.isArray(node.childNodes)) return '';
  return node.childNodes.map(collectText).join('');
}

function findBodyNode(document) {
  const htmlNode = (document.childNodes || []).find((n) => n.tagName === 'html');
  const body = htmlNode && (htmlNode.childNodes || []).find((n) => n.tagName === 'body');
  return body || null;
}

// Depth-first: for each element child of `container`, either descend or collect it as a leaf
// block-level node. A SEMANTIC_WRAPPER_TAGS node always descends (falling back to a leaf only
// if descending collected nothing); a `div` descends only when it has a further WRAPPER_TAGS
// child of its own, else it is a leaf.
function collectHtmlBlockNodes(container, out) {
  for (const node of (container && container.childNodes) || []) {
    const tag = node.tagName;
    if (!tag) continue;
    if (SEMANTIC_WRAPPER_TAGS.has(tag)) {
      const before = out.length;
      collectHtmlBlockNodes(node, out);
      if (out.length > before) continue; // descended and found something — this node is not a block itself
      // fall through: an empty semantic wrapper is captured whole so its text isn't dropped
    } else if (tag === 'div') {
      const hasStructuralChild = (node.childNodes || []).some((c) => c.tagName && WRAPPER_TAGS.has(c.tagName));
      if (hasStructuralChild) {
        collectHtmlBlockNodes(node, out);
        continue;
      }
    }
    if (LEAF_ELIGIBLE_TAGS.has(tag) && node.sourceCodeLocation) out.push(node);
  }
}

function extractHtmlBlocks(html) {
  const lines = String(html || '').split(/\r?\n/);
  const headings = [];
  const blocks = [];
  const headingSlugs = new Map();
  const document = parse5.parse(String(html || ''), { sourceCodeLocationInfo: true });
  const body = findBodyNode(document);
  const nodes = [];
  collectHtmlBlockNodes(body, nodes);
  for (const node of nodes) {
    const start = node.sourceCodeLocation.startLine;
    const end = node.sourceCodeLocation.endLine;
    const text = collectText(node).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const type = node.tagName;
    const block = { id: blockId(type, start, end, text), type, lineStart: start, lineEnd: end, text };
    if (/^h[1-6]$/.test(type)) {
      const level = Number(type.slice(1));
      const slug = uniqueSlug(text, headingSlugs);
      block.level = level;
      block.slug = slug;
      headings.push({ level, text, line: start, slug });
    }
    blocks.push(block);
  }
  return {
    lines: lines.map((text, index) => ({ number: index + 1, text })),
    headings,
    blocks,
  };
}

function readDocument(input, options = {}) {
  const target = resolveDocumentTarget(input, options);
  const content = fs.readFileSync(target.path, 'utf8');
  const isHtml = HTML_EXTENSIONS.has(path.extname(target.path).toLowerCase());
  const parsed = isHtml ? extractHtmlBlocks(content) : parseDocument(content);
  const hash = crypto.createHash('sha256').update(content).digest('hex');
  return {
    path: target.path,
    projectRoot: target.projectRoot,
    relativePath: target.relativePath,
    line: Math.min(target.line, Math.max(parsed.lines.length, 1)),
    language: path.extname(target.path).toLowerCase().replace(/^\./, '') || 'text',
    hash,
    size: Buffer.byteLength(content),
    content,
    ...parsed,
  };
}

function parseDocumentPathname(pathname, options = {}) {
  let decoded = '';
  try { decoded = decodeURIComponent(String(pathname || '')); } catch { return null; }
  const match = decoded.match(/^(\/.*\.(?:md|markdown|mdown|txt|html|htm))(?::(\d+))?$/i);
  if (!match) return null;
  try {
    const target = resolveDocumentTarget(match[1], { ...options, line: normalizeLine(match[2], 1) });
    return { path: target.path, line: target.line };
  } catch {
    return null;
  }
}

module.exports = {
  readDocument,
  parseDocument,
  extractHtmlBlocks,
  parseDocumentPathname,
  resolveDocumentTarget,
  splitPathAndLine,
  projectDocumentCandidates,
  resolveUniqueProjectDocument,
  blockId,
};
