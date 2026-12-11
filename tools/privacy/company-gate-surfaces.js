'use strict';

// tools/privacy/company-gate-surfaces.js — the SURFACE LAYER of the company gate.
//
// The gate is two modules. THIS one turns a requested surface into findings: it walks a tree (with
// its `treeDigest`/`gitTreeOid`), reads a git history, unpacks a tarball, fetches an npm package's
// registry document and tarballs, reads a saved `gh api` dump, and runs the export -- and
// it owns the per-file scanners and the finding sink they write to (ONE entry per location, with
// `alsoViews` naming the other views that hit it).
//
// ./company-gate.js is the other half (policy and terms, the private inputs, the run context, the
// report, the exit code, the CLI's argv). It requires this module ONE WAY, so the helpers both
// halves need (`sha256`, `gateError`, `matchesOf`, `foldedSource`, `makeTempRoot`) and the report's
// class vocabulary live here. Nothing here prints or writes a term VALUE.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { viewsOf, foldTermSource } = require('./company-normalize');
const { matchTerms, coreSpan, isAlnum, camelStep } = require('./match');
const { isBinaryFile } = require('./binary');
// The engine's error type: cli.js catches ScanError (and PolicyError) and reports exit 2.
const { ScanError } = require('./scan');
const { lsTree, catBlobs, gitText, resolveIndexFile, revParse, sanitizedGitEnv } = require('./git-plumbing');
// The scan ENGINE's own staged-index reader (`stagedEntries`, tools/privacy/scan/parts/02-run-gitleaks/
// parts/02-staged-public.js). tools/privacy/scan.js re-exports only its own VERB surface, so the reader
// is reached through the engine's entry module; requiring it runs the engine's init, which binds the
// helpers `stagedEntries` calls. The gate reads the caller's index through THIS and never grows a
// second reader (one engine, no copies) -- so its delta scoping can never disagree with the scan's.
const scanEngine = require('./scan/parts/02-run-gitleaks');
// For the gate's staged surface: the SAME added-lines primitives `scan --staged` masks with
// (`addedLinesAcrossParents`, `stagedParents`), so the two can never disagree about which lines are
// new. The diff reader itself is the engine's own `scanEngine.addedLinesDiff` (above), never a
// second diff parser.
const { addedLinesAcrossParents, stagedParents } = require('./added-lines');


const CP6_PATH_PROVENANCE = 'CP-6';
const CP7_BINARY = 'CP-7';
const CP8_IDENTITY = 'CP-8';
const SESSION_CLASS = 'PRIV-SESSION';
const SESSION_TERM = 'session-index';
const PROVENANCE_TERM = 'path-provenance';
// The image extensions CP-7 reports as `where: 'metadata'` (every other binary is 'content').
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'tif', 'tiff', 'heic']);
// The engine's ONE tree-walk exclusion list (tools/privacy/scan/parts/02-run-gitleaks.js#walkTree).
const NODE_MODULES_DIR = 'node_modules';
const EXCLUDED_DIR_NAMES = new Set(['.git', NODE_MODULES_DIR]);
// tools/privacy/scan/parts/01-gitleaks-binary.js: a printable ASCII run shorter than this is not text.
const MIN_STRING_RUN = 6;
// The private session-id token a raw or decoded view can carry.
const SESSION_TOKEN_RE = /(?<![0-9a-f])[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?(?![0-9a-f])/gi;

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
/** A gate input that could not be measured. Every one of these is exit 2. */
const gateError = (code, message) => new ScanError(code, message);

/**
 * A fresh temp directory under `os.tmpdir()`.
 *
 * A runtime may name a temp directory that does not exist yet (a per-session `TMPDIR` handed to a
 * worker is exactly that): `os.tmpdir()` is then a path nothing has created, and every `mkdtempSync`
 * under it fails ENOENT before a single surface is measured. The gate needs a temp directory for its
 * run root, its exports and every extraction, so it creates the base once rather than reporting a
 * whole run unmeasured over the shape of the host's temp directory.
 */
function makeTempRoot(prefix) {
  const base = os.tmpdir();
  try {
    return fs.mkdtempSync(path.join(base, prefix));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(base, { recursive: true });
    return fs.mkdtempSync(path.join(base, prefix));
  }
}

/** The term's `joined`-view source, computed once (`null` = the fold is unusable, skip the term). */
function foldedSource(term) {
  if (term.folded === undefined) term.folded = foldTermSource(term.source);
  return term.folded;
}

/**
 * Every match of one term's source in `text`, as `[{ index, text }]` in match order.
 *
 * A `token`-mode term is judged by the engine's ONE boundary matcher (`matchTerms`); a `substring`
 * term is a hit on every global match, trimmed to its alphanumeric core (`coreSpan`) with no
 * boundary test -- exactly the two modes policy.js compiles. An uncompilable source matches nothing
 * (policy.js already refused such a term, so this is a defence, never a silent rewrite).
 */
function matchesOf(source, term, text) {
  let re = null;
  try {
    re = new RegExp(source, 'gi');
  } catch {
    return [];
  }
  if (term.mode === 'token') return matchTerms(text, re, { joinCamel: term.joinCamel });
  const out = [];
  let match = re.exec(text);
  while (match !== null) {
    if (match[0] === '') { re.lastIndex += 1; match = re.exec(text); continue; }
    const core = coreSpan(text, match.index, match[0].length);
    if (core.len > 0) out.push({ index: core.start, text: text.slice(core.start, core.start + core.len) });
    match = re.exec(text);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Filesystem surfaces
// ---------------------------------------------------------------------------------------------

/**
 * Every file under `root`, as repo-relative POSIX paths, `.git` and `node_modules` pruned exactly
 * like the engine's walkTree. `hasGitDir` records whether a `.git` DIRECTORY was pruned anywhere
 * under `root`: such a tree is not the one `git write-tree` describes, so the `gitTreeOid` half
 * reports itself unmeasured rather than answering with a different tree's id.
 */
function walkDir(root, rel = '', state = { files: [], hasGitDir: false, hasNodeModules: false }) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch (error) {
    throw gateError('tree-unreadable', `cannot read a directory (${error.code || error.name})`);
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (EXCLUDED_DIR_NAMES.has(entry.name)) {
      if (entry.name === '.git' && entry.isDirectory()) state.hasGitDir = true;
      // A node_modules entry is pruned from the walk whatever it is. Its PRESENCE still matters: an
      // export leaves one behind as a symlink into the maintainer's checkout, and gitTreeOid
      // (add -A --force) would then describe a tree this scan never read.
      if (entry.name === NODE_MODULES_DIR) state.hasNodeModules = true;
      continue;
    }
    const repoPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) walkDir(root, repoPath, state);
    else state.files.push(repoPath);
  }
  return state;
}

/** One file of a directory surface: its path, its git mode and its bytes (a symlink's target text). */
function readSurfaceFile(root, repoPath) {
  const abs = path.join(root, repoPath);
  const stat = fs.lstatSync(abs);
  if (stat.isSymbolicLink()) {
    return { path: repoPath, mode: '120000', data: Buffer.from(fs.readlinkSync(abs), 'utf8') };
  }
  return { path: repoPath, mode: stat.mode & 0o111 ? '100755' : '100644', data: fs.readFileSync(abs) };
}

/** `treeDigest`: sha256 over the sorted `path\0mode\0sha256(bytes)\n` lines of a file set. */
function treeDigestOf(files) {
  const lines = files.map((file) => `${file.path}\0${file.mode}\0${sha256(file.data)}\n`).sort();
  return sha256(lines.join(''));
}

/** Run one git command with the engine's sanitized environment; a failure is a gate error. */
function runGit(args, { cwd, env, input }) {
  const result = cp.spawnSync('git', args, { cwd, env, input, maxBuffer: 2 ** 31 - 1 });
  if (result.error) throw gateError('git-unavailable', 'git could not be executed');
  if (result.status !== 0) throw gateError('git-failed', `git exited ${result.status}`);
  return result.stdout;
}

/**
 * Remove every node_modules entry under `root` that is a SYMLINK (top level and any depth).
 *
 * `the export command --node-modules-from <toolsRoot>` points an export at the maintainer's own module
 * tree by leaving symlinks behind rather than copying it. Those symlinks are not part of what a
 * PUBLIC tree may contain: `gitTreeOid`'s `add -A --force` records each one as a link, so the oid
 * would describe a tree this scan never read, and a fresh-root commit of it would publish a path
 * into the maintainer's home directory. A REAL directory of that name is never removed here -- it
 * makes the surface unmeasured (`node-modules-present`) instead, because removing it would silently
 * drop files from the thing being gated. Symlinks are never followed, so a link is only unlinked.
 *
 * Returns the number of links removed.
 */
function stripNodeModuleSymlinks(root) {
  let removed = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      throw gateError('tree-unreadable', `cannot read a directory (${error.code || error.name})`);
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.name === NODE_MODULES_DIR && entry.isSymbolicLink()) {
        fs.unlinkSync(abs);
        removed += 1;
        continue;
      }
      if (entry.isDirectory()) walk(abs);
    }
  };
  walk(root);
  return removed;
}
/**
 * `gitTreeOid`: the object id `git write-tree` gives for the EXACT directory tree -- a fresh bare
 * object store, `add -A --force .` over the whole work tree, then `write-tree`. Modes and symlinks
 * are included, so an executable bit or a retargeted link moves the id; nothing is excluded, because
 * this is the tree the surface IS, not the subset the walk reads.
 */
function gitTreeOid(dir, env) {
  const tmp = makeTempRoot('company-gate-tree-');
  try {
    const gitEnv = { ...sanitizedGitEnv(env), GIT_INDEX_FILE: path.join(tmp, 'index') };
    runGit(['init', '--bare', '-q', tmp], { cwd: dir, env });
    runGit(['--git-dir', tmp, '--work-tree', dir, 'add', '-A', '--force', '.'], { cwd: dir, env: gitEnv });
    return runGit(['--git-dir', tmp, 'write-tree'], { cwd: dir, env: gitEnv }).toString().trim();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Surface state and the finding sink
// ---------------------------------------------------------------------------------------------

/** A surface's report entry, plus the private finding index that never reaches the JSON. */
function newSurface(kind, label) {
  return {
    report: {
      kind,
      label,
      measured: true,
      scanned: { files: 0, bytesScanned: 0, viewsGenerated: 0 },
      capped: [],
      skippedTokenViews: 0,
      findings: [],
      suppressedByWaiverInNormalScan: 0,
      // For the staged surface: a hit the surface WOULD have reported but that sits on a line the
      // commit did not add (see `stagedJudgeFor`). A value-free COUNT, so a narrowed run is never
      // mistaken for a file that read clean. Always 0 for every whole-tree surface.
      suppressedAsPreExisting: 0,
    },
    index: new Map(),
    // The LOCATIONS the staged filter dropped (so `suppressedAsPreExisting` counts findings, not push
    // attempts). Never read by any other surface.
    suppressed: new Set(),
  };
}

/**
 * The preference order for the ONE finding a location gets, best first: `raw`, `skeleton`, the
 * decoded views, `literal-joined`, `joined`, `reversed`. A hit seen in several views keeps its most
 * direct spelling and names the rest in `alsoViews`.
 */
function viewRank(view) {
  if (view === 'raw') return 0;
  if (view === 'skeleton') return 1;
  if (view === 'decoded:2') return 3;
  if (view.startsWith('decoded:')) return 2;
  if (view === 'literal-joined') return 4;
  if (view === 'joined') return 5;
  if (view === 'reversed') return 6;
  return 9;
}

/**
 * True when a hit in a JOINED view starts and ends on a token boundary of the ORIGINAL text.
 *
 * Joining deletes the separators a term may be spelled with, and it deletes the boundaries around it
 * too: ordinary prose ("skips the toggle and nothing") becomes one run-on string in which a short
 * term matches ACROSS a word gap the raw text separates. So a match in these views has to clear the
 * same boundary question `tools/privacy/match.js#onTokenBoundary` asks of a token-mode term -- the raw
 * character just before the match's raw start and just after its raw end must be a boundary (a
 * non-alphanumeric character, a text edge, or a camelCase step) -- while the separators INSIDE the
 * span stay allowed.
 */
function rawBoundaryOk(raw, start, end) {
  const prev = start > 0 ? raw[start - 1] : '';
  const next = end < raw.length ? raw[end] : '';
  const startOk = prev === '' || !isAlnum(prev) || camelStep(prev, raw[start]);
  const endOk = next === '' || !isAlnum(next) || camelStep(raw[end - 1], next);
  return startOk && endOk;
}

/** The 1-based line number of `index` in `text`. */
function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

/** How many `policy.allow` entries would have waived this finding (computed here, never applied). */
function waiverCount(policy, termId, valueSha256, repoPath) {
  const stripped = repoPath.startsWith('package/') ? repoPath.slice('package/'.length) : repoPath;
  return (policy.allow || []).filter((entry) => entry.rule === `term:${termId}`
    && entry.valueSha256 === valueSha256
    && (entry.path === repoPath || entry.path === stripped)).length;
}

/**
 * Add ONE finding per LOCATION: (where, path, line, termId, commit) is the identity, so the same hit
 * seen in `raw`, `joined` and `literal-joined` is one report entry, not three. The entry keeps the
 * view that ranks best (see viewRank) and names every other view that hit the same place in
 * `alsoViews`. `value` is the matched core text: its sha256 is what the waiver count is computed
 * from, and only its first eight hex digits reach the report -- and because the entry is emitted
 * once, `suppressedByWaiverInNormalScan` counts deduplicated findings too.
 *
 * The staged surface narrows this sink to what the commit ADDS (`stagedJudgeFor`): a push the
 * filter refuses is counted ONCE per location in `suppressedAsPreExisting` and never becomes an
 * entry. Every other surface leaves `findingFilter` undefined and reports exactly what it found.
 */
function pushFinding(ctx, state, { cls, termId, where, view, filePath, line, commit, inTip, value }) {
  const realPath = filePath === undefined ? '' : filePath;
  const key = [where, realPath, line === undefined ? '' : line, termId, commit === undefined ? '' : commit].join('\0');
  if (state.findingFilter !== undefined && !state.findingFilter({ where, view, line })) {
    if (!state.suppressed.has(key)) {
      state.suppressed.add(key);
      state.report.suppressedAsPreExisting += 1;
    }
    return;
  }
  const existing = state.index.get(key);
  if (existing !== undefined) {
    if (viewRank(view) < existing.rank) {
      const previous = existing.finding.view;
      existing.finding.view = view;
      existing.rank = viewRank(view);
      if (!existing.finding.alsoViews.includes(previous)) existing.finding.alsoViews.push(previous);
    } else if (view !== existing.finding.view && !existing.finding.alsoViews.includes(view)) {
      existing.finding.alsoViews.push(view);
    }
    return;
  }
  const valueSha256 = sha256(value);
  state.report.suppressedByWaiverInNormalScan += waiverCount(ctx.policy, termId, valueSha256, realPath);
  const finding = { class: cls, termId, where, view, path: ctx.redact(realPath) };
  if (line !== undefined) finding.line = line;
  if (commit !== undefined) finding.commit = commit;
  if (inTip !== undefined) finding.inTip = inTip;
  finding.valueSha8 = valueSha256.slice(0, 8);
  finding.alsoViews = [];
  state.index.set(key, { finding, rank: viewRank(view) });
  state.report.findings.push(finding);
}

/**
 * Match every selected term against a single VIEW of the text, and record what it finds. `classOf`
 * decides the finding's CP class (the term's own, or CP-7/CP-8 for the binary and identity passes).
 *
 * A `token`-mode term is skipped on the `joined` and `reversed` views -- token boundaries survive
 * neither transformation -- and every skip is counted in `skippedTokenViews`, so a report says how
 * much of the term set that view could even ask about.
 *
 * `map` is the view's source map (joined/literal-joined only) and `raw` the text it was derived from:
 * a hit in those views counts only when it starts and ends on a token boundary of the RAW text, and
 * its `line` is the raw line, not a line of the joined run-on text.
 */
function scanViewInto(ctx, state, { text, view, map, raw, filePath, where, commit, inTip, classOf }) {
  for (const term of ctx.terms) {
    if (term.mode === 'token' && (view === 'joined' || view === 'reversed')) {
      state.report.skippedTokenViews += 1;
      continue;
    }
    let source = term.source;
    if (view === 'joined') {
      source = foldedSource(term);
      if (source === null) continue;
    }
    for (const match of matchesOf(source, term, text)) {
      let line = lineAt(text, match.index);
      if (map !== undefined && raw !== undefined) {
        const start = map.starts[match.index];
        const end = map.ends[match.index + match.text.length - 1];
        if (!rawBoundaryOk(raw, start, end)) continue;
        line = lineAt(raw, start);
      }
      pushFinding(ctx, state, {
        cls: classOf(term), termId: term.termId, where, view, filePath, line, commit, inTip, value: match.text,
      });
    }
  }
}

/** A path is an input. Every term is matched against the file's path string, `where: 'path'`. */
function scanPathInto(ctx, state, { filePath, commit, inTip }) {
  for (const term of ctx.terms) {
    for (const match of matchesOf(term.source, term, filePath)) {
      pushFinding(ctx, state, {
        cls: term.cp, termId: term.termId, where: 'path', view: 'raw', filePath, commit, inTip, value: match.text,
      });
    }
  }
}

/** A path matching a `dest: 'company'` routing glob is a provenance finding. */
function scanPathProvenance(ctx, state, { filePath, commit, inTip }) {
  if (!ctx.classes.has(CP6_PATH_PROVENANCE) || ctx.pathIsCompanyProvenance === null) return;
  const stripped = filePath.startsWith('package/') ? filePath.slice('package/'.length) : filePath;
  if (!ctx.pathIsCompanyProvenance(filePath) && !ctx.pathIsCompanyProvenance(stripped)) return;
  pushFinding(ctx, state, {
    cls: CP6_PATH_PROVENANCE, termId: PROVENANCE_TERM, where: 'path', view: 'raw', filePath, commit, inTip,
    value: filePath,
  });
}

/** The printable ASCII runs of at least MIN_STRING_RUN characters in a binary blob. */
function printableRuns(buf) {
  const runs = [];
  let start = -1;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] >= 0x20 && buf[i] <= 0x7e) {
      if (start < 0) start = i;
      continue;
    }
    if (start >= 0 && i - start >= MIN_STRING_RUN) runs.push(buf.toString('latin1', start, i));
    start = -1;
  }
  if (start >= 0 && buf.length - start >= MIN_STRING_RUN) runs.push(buf.toString('latin1', start));
  return runs;
}

/** The printable ASCII runs of a binary, at `where: 'metadata'` for an image and 'content' else. */
function scanBinaryRuns(ctx, state, { filePath, data, commit, inTip }) {
  const where = IMAGE_EXTENSIONS.has(path.extname(filePath).replace(/^\./, '').toLowerCase()) ? 'metadata' : 'content';
  for (const run of printableRuns(data)) {
    scanViewInto(ctx, state, { text: run, view: 'raw', filePath, where, commit, inTip, classOf: () => CP7_BINARY });
  }
}

/** Every manual-review item a binary produced, resolved against the review file. */
function manualReviewFor(ctx, filePath, data, kindOverride) {
  const kind = kindOverride
    || (IMAGE_EXTENSIONS.has(path.extname(filePath).replace(/^\./, '').toLowerCase()) ? 'image' : 'binary');
  return { path: ctx.redact(filePath), kind, resolved: ctx.review.resolved.get(sha256(data)) === true };
}

/**
 * A recorded coding-CLI session transcript (a live capture): it carries the attachment records the
 * CLI writes about the machine it ran on -- the installed-skill listing, the account organisation,
 * the session context, hook bodies other tools injected, the environment snapshot -- and the tool
 * results it recorded. No term list can
 * say a capture is clean, so such a file is a manual-review item like an image: its exact bytes must
 * be listed as reviewed (`kind: 'capture'`) after it was neutralised, and any later change to it
 * reopens the review.
 */
const CAPTURE_RECORD_RE = /"type"\s*:\s*"(?:skill_listing|credential_org|session_context|hook_additional_context|environment|mcp_instructions_delta|agent_listing_delta)"/;
// A recorded transcript line that carries a tool's RESULT (a real tool output -- a status dump, a key,
// a path -- is as machine-specific as an attachment): a session id on the same line as a
// `toolUseResult` field or a `tool_result` block.
const TOOL_RESULT_LINE_RE = /^(?=.*"session_?[iI]d"\s*:)(?=.*(?:"toolUseResult"\s*:|"type"\s*:\s*"tool_result")).*$/m;
const isSessionCapture = (raw) => CAPTURE_RECORD_RE.test(raw) || TOOL_RESULT_LINE_RE.test(raw);

/**
 * Gate ONE file of a directory-like surface: its bytes as a text (views) or a binary (printable
 * runs), then its path, then CP-6. A file whose views hit the cap makes the whole surface unmeasured
 * (exit 2) -- the cap is REPORTED, never silently dropped. Bytes are counted whether or not they are
 * text, so `bytesScanned` is the tree's exact total.
 */
function scanSurfaceFile(ctx, state, { filePath, data, commit, inTip, manualReview }) {
  state.report.scanned.files += 1;
  state.report.scanned.bytesScanned += data.length;
  ctx.fixturePaths.add(filePath);
  if (isBinaryFile(filePath, data)) {
    scanBinaryRuns(ctx, state, { filePath, data, commit, inTip });
    manualReview.push(manualReviewFor(ctx, filePath, data));
  } else {
    const raw = data.toString('utf8');
    if (isSessionCapture(raw)) manualReview.push(manualReviewFor(ctx, filePath, data, 'capture'));
    const generated = viewsOf(raw, {
      decodeDepth: ctx.decodeDepth, maxViewsPerFile: ctx.maxViewsPerFile,
    });
    if (generated.capped) {
      state.report.measured = false;
      state.report.error = state.report.error || 'view-cap';
      state.report.capped.push(ctx.redact(filePath));
    } else {
      state.report.scanned.viewsGenerated += generated.views.length;
      for (const view of generated.views) {
        scanViewInto(ctx, state, {
          text: view.text, view: view.view, map: view.map, raw, filePath, where: 'content', commit, inTip,
          classOf: (term) => term.cp,
        });
      }
      scanSessionTokens(ctx, state, generated.views, { filePath, where: 'content', commit, inTip });
    }
  }
  scanPathInto(ctx, state, { filePath, commit, inTip });
  scanPathProvenance(ctx, state, { filePath, commit, inTip });
}

/**
 * The ONE session-index rule, shared by the surface scan below and by `company-gate.js#matchText`
 * (the export kept-copy guard's matcher), so the two can never disagree about what is a real id.
 *
 * Two rules, one per index the builder writes. A full UUIDv7 (a 36-char token whose version nibble
 * at index 14 is `7`) is decided by `fullHashes` -- the sha256 of the lowercased FULL id -- because
 * its 8-hex prefix is a timestamp that would flag every unrelated v7 id. Everything else keeps the
 * prefix rule byte for byte. An index with no `fullHashes` judges v7 not at all; the report says so
 * (`sessionIndex.v7: 'unmeasured'`), and a v7 id is then simply invisible rather than misreported.
 * `session` is the `{ hashes, fullHashes }` `loadSessionIndex` read (`hashes` a Set).
 */
function isIndexedSessionToken(token, session) {
  const lower = token.toLowerCase();
  if (lower.length === 36 && lower[14] === '7') {
    return session.fullHashes instanceof Set && session.fullHashes.has(sha256(lower));
  }
  // A standalone 8-digit number (a date, a seed) is hex-shaped but never evidence of a session.
  if (token.length === 8 && /^[0-9]{8}$/.test(token)) return false;
  return session.hashes.has(sha256(token.slice(0, 8).toLowerCase()));
}

/** The private session-id index, over the raw and decoded views of a text only. */
function scanSessionTokens(ctx, state, views, { filePath, where, commit, inTip }) {
  if (ctx.session.hashes === null) return;
  for (const entry of views) {
    if (entry.view !== 'raw' && !entry.view.startsWith('decoded')) continue;
    for (const match of entry.text.matchAll(SESSION_TOKEN_RE)) {
      const token = match[0];
      if (!isIndexedSessionToken(token, ctx.session)) continue;
      pushFinding(ctx, state, {
        cls: SESSION_CLASS, termId: SESSION_TERM, where, view: entry.view, filePath,
        line: lineAt(entry.text, match.index), commit, inTip, value: token,
      });
    }
  }
}

/** Read and gate a directory-like surface. `prefix` namespaces the paths of an aggregate surface. */
function scanDirectory(ctx, state, { root, env, prefix = '' }) {
  const walked = walkDir(root);
  if (walked.hasGitDir) {
    state.report.measured = false;
    state.report.error = state.report.error || 'nested-git-dir';
  }
  if (walked.hasNodeModules) {
    state.report.measured = false;
    state.report.error = state.report.error || 'node-modules-present';
  }
  const files = [];
  for (const repoPath of walked.files) {
    let file;
    try {
      file = readSurfaceFile(root, repoPath);
    } catch (error) {
      state.report.measured = false;
      state.report.error = state.report.error || `unreadable:${error.code || error.name}`;
      continue;
    }
    files.push({ path: `${prefix}${file.path}`, mode: file.mode, data: file.data });
    scanSurfaceFile(ctx, state, {
      filePath: `${prefix}${file.path}`, data: file.data, commit: undefined, manualReview: ctx.manualReview,
    });
  }
  state.report.treeDigest = treeDigestOf(files);
  try {
    state.report.gitTreeOid = gitTreeOid(root, env);
  } catch (error) {
    state.report.measured = false;
    state.report.error = state.report.error || error.code || 'git-tree-oid';
  }
  return state;
}

/** Match every term against one identity string, recorded against the commit it came from. */
function scanIdentity(ctx, state, { value, commit }) {
  if (value === undefined || value === null || value === '') return;
  for (const term of ctx.terms) {
    for (const match of matchesOf(term.source, term, value)) {
      pushFinding(ctx, state, {
        cls: CP8_IDENTITY, termId: term.termId, where: 'identity', view: 'raw', filePath: '', commit, value: match.text,
      });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Archives and remote surfaces
// ---------------------------------------------------------------------------------------------

/**
 * The member names of a tarball (nothing is extracted yet), via the system `tar -tzf`.
 * The archive is always named by its absolute path: GNU tar reads `host:path` as a remote
 * archive only when no `/` precedes the first `:`, so an absolute path is local on GNU tar
 * and bsdtar alike (bsdtar rejects GNU's `--force-local`, which made every tarball unmeasured
 * on macOS).
 */
function tarMembers(file) {
  const out = cp.execFileSync('tar', ['-tzf', path.resolve(file)], { encoding: 'utf8', maxBuffer: 2 ** 31 - 1 });
  return out.split('\n').filter((line) => line !== '');
}

/** An absolute member path, or one carrying `..`, escapes the extract directory: refused (exit 2). */
function unsafeMember(member) {
  if (path.isAbsolute(member)) return true;
  return member.split('/').includes('..');
}

/** Extract a tarball into a fresh temp dir with `--no-same-owner --no-same-permissions`, no shell. */
function extractTarball(file, dir) {
  cp.execFileSync('tar', ['-xzf', path.resolve(file), '-C', dir, '--no-same-owner', '--no-same-permissions'], {
    stdio: 'ignore', maxBuffer: 2 ** 31 - 1,
  });
}

/** Gate a tarball surface: list, refuse an unsafe member, extract, then gate the extracted tree. */
function scanTarball(ctx, state, { file, env, tempRoot, prefix = '' }) {
  let members;
  try {
    members = tarMembers(file);
  } catch (error) {
    state.report.measured = false;
    state.report.error = state.report.error || `tar-list:${error.code || error.name}`;
    return state;
  }
  if (members.some(unsafeMember)) {
    state.report.measured = false;
    state.report.error = state.report.error || 'unsafe-member';
    return state;
  }
  const dir = fs.mkdtempSync(path.join(tempRoot, 'tarball-'));
  try {
    extractTarball(file, dir);
  } catch (error) {
    state.report.measured = false;
    state.report.error = state.report.error || `tar-extract:${error.code || error.name}`;
    return state;
  }
  return scanDirectory(ctx, state, { root: dir, env, prefix });
}

/** The `sha512-<base64>` SRI digest of a buffer: the npm tarball integrity check. */
const sriOf = (data) => `sha512-${crypto.createHash('sha512').update(data).digest('base64')}`;

/** A registry URL must be https, or http on a loopback host (the local registry the tests use). */
function assertRegistryUrl(url) {
  const parsed = new URL(url);
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw gateError('registry-insecure', 'a registry must be https, or http on a loopback host');
  }
  return parsed;
}

/** GET one URL into a Buffer, following redirects; a non-200 or a network failure rejects. */
function httpGet(ctx, url, { redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = assertRegistryUrl(url);
    } catch (error) {
      reject(error);
      return;
    }
    const lib = parsed.protocol === 'https:' ? require('node:https') : require('node:http');
    const request = lib.get(url, { headers: { accept: 'application/json, application/octet-stream' } }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location && redirects > 0) {
        response.resume();
        resolve(httpGet(ctx, new URL(response.headers.location, url).toString(), { redirects: redirects - 1 }));
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(gateError('http-status', `HTTP ${response.statusCode}`));
        return;
      }
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve(Buffer.concat(chunks)));
    });
    request.on('error', (error) => reject(gateError('http-error', `request failed (${error.code || error.name})`)));
    request.setTimeout(ctx.httpTimeoutMs, () => request.destroy(gateError('http-timeout', 'request timed out')));
  });
}

/** The registry document URL of one package, scoped name included (`@scope/name` -> `@scope%2Fname`). */
const registryUrl = (registry, pkg) => `${String(registry).replace(/\/+$/, '')}/${String(pkg).replace('/', '%2F')}`;

/** The registry document's own prose, gated as ONE metadata surface. */
function registryMetadataText(doc) {
  return JSON.stringify({
    readme: doc.readme === undefined ? null : doc.readme,
    description: doc.description === undefined ? null : doc.description,
    maintainers: doc.maintainers === undefined ? null : doc.maintainers,
    author: doc.author === undefined ? null : doc.author,
    repository: doc.repository === undefined ? null : doc.repository,
  }, null, 2);
}

/**
 * `--npm-all`: the registry document's prose as one metadata surface, then EVERY published version's
 * tarball as a tarball surface (`scanned.versions` counts them and each version's paths carry a
 * `pkg@version/` prefix, so two versions of one file never collapse into one finding). The tarball's
 * `dist.integrity` (sha512 SRI) is verified BEFORE the bytes are used: a mismatch makes that version
 * unmeasured (exit 2). A 404 or a network failure makes the whole surface unmeasured.
 */
async function scanNpmAll(ctx, state, { pkg, registry }) {
  let doc;
  try {
    doc = JSON.parse((await ctx.httpGet(registryUrl(registry, pkg))).toString('utf8'));
  } catch (error) {
    state.report.measured = false;
    state.report.error = state.report.error || error.code || 'registry-unreadable';
    return state;
  }
  const versions = Object.keys(doc.versions || {}).sort();
  state.report.scanned.versions = versions.length;
  for (const version of versions) {
    const meta = (doc.versions || {})[version] || {};
    const dist = meta.dist || {};
    const label = `${pkg}@${version}`;
    if (typeof dist.tarball !== 'string') {
      state.report.measured = false;
      state.report.error = state.report.error || 'tarball-missing';
      ctx.skipped.push(label);
      continue;
    }
    let data;
    try {
      data = await ctx.httpGet(dist.tarball);
    } catch (error) {
      state.report.measured = false;
      state.report.error = state.report.error || `tarball-fetch:${error.code || 'error'}`;
      ctx.skipped.push(label);
      continue;
    }
    if (typeof dist.integrity === 'string' && dist.integrity !== sriOf(data)) {
      state.report.measured = false;
      state.report.error = state.report.error || 'integrity-mismatch';
      ctx.skipped.push(label);
      continue;
    }
    const file = path.join(ctx.tempRoot, `${pkg.replace(/[^A-Za-z0-9.-]/g, '_')}-${version.replace(/[^A-Za-z0-9.-]/g, '_')}.tgz`);
    fs.writeFileSync(file, data);
    scanTarball(ctx, state, { file, env: ctx.env, tempRoot: ctx.tempRoot, prefix: `${label}/` });
  }
  const meta = newSurface('metadata', `${pkg} metadata`);
  const text = registryMetadataText(doc);
  const filePath = `${pkg}/registry-metadata.json`;
  ctx.surfaces.push(meta.report);
  scanTextSurface(ctx, meta, { filePath, text, manualReview: ctx.manualReview });
  return state;
}

/** Gate one in-memory text as a surface file: views, session tokens, path. */
function scanTextSurface(ctx, state, { filePath, text, commit, inTip }) {
  state.report.scanned.files += 1;
  state.report.scanned.bytesScanned += Buffer.byteLength(text);
  ctx.fixturePaths.add(filePath);
  const generated = viewsOf(text, { decodeDepth: ctx.decodeDepth, maxViewsPerFile: ctx.maxViewsPerFile });
  if (generated.capped) {
    state.report.measured = false;
    state.report.error = state.report.error || 'view-cap';
    state.report.capped.push(ctx.redact(filePath));
  } else {
    state.report.scanned.viewsGenerated += generated.views.length;
    for (const view of generated.views) {
      scanViewInto(ctx, state, {
        text: view.text, view: view.view, map: view.map, raw: text, filePath, where: 'content', commit, inTip,
        classOf: (term) => term.cp,
      });
    }
    scanSessionTokens(ctx, state, generated.views, { filePath, where: 'content', commit, inTip });
  }
  scanPathInto(ctx, state, { filePath, commit, inTip });
  scanPathProvenance(ctx, state, { filePath, commit, inTip });
}

/**
 * `--staged [--repo R]` (default repo: the current directory): the index this process is committing,
 * read through the scan ENGINE's own staged reader (`stagedEntries`), so the gate never grows a second
 * index reader and its file selection can never disagree with `scan --staged`'s.
 *
 * Only the paths this commit ADDS, MODIFIES or COPIES are selected (`--changed-from BASE` scopes them
 * to a base, exactly as the neighbouring staged checks do); a deletion has no content, and a gitlink
 * is a POINTER with no blob of its own, so neither is an entry. Each file's bytes come from THAT index
 * -- never the working tree, so a `git add -p`-style divergence is measured as committed -- and every
 * one travels the SAME per-file path a tree surface uses (`scanSurfaceFile`), so a finding renders
 * identically (same `where=`/`view=`/`valueSha8=` shape) and never carries a matched value.
 *
 * Fail closed, never a silent pass (exit 2): an index git cannot read, an index the caller NAMED that
 * is not there (git reads a missing GIT_INDEX_FILE as an empty index and would report clean for a
 * check that never ran), or a `--changed-from` base this repository cannot resolve. An EMPTY delta is
 * a different thing -- a MEASURED, clean answer (0 files read is a real answer here), not unmeasured.
 *
 * What the surface JUDGES is what the commit ADDS, the same rule `scan --staged` masks by: a
 * path this commit ADDS is judged WHOLE; a path it only MODIFIES is narrowed to its added lines by
 * `stagedJudgeFor`, so editing a file that already carried a hit no longer refuses the commit for
 * lines the edit never touched. Nothing is narrowed on a guess -- a binary change, a diff that cannot
 * be read, or no parent at all is judged whole, and a hit whose source line is not known is kept.
 */
function stagedSurface(ctx, { repo, changedFrom }) {
  const state = newSurface('staged', `staged ${ctx.redact(repo)}`);
  const namedIndex = resolveIndexFile(repo, ctx.env.GIT_INDEX_FILE);
  if (namedIndex !== null && !fs.existsSync(namedIndex)) {
    state.report.measured = false;
    state.report.error = state.report.error || 'index-missing';
    return state.report;
  }
  let base = changedFrom;
  if (changedFrom !== undefined && changedFrom !== '') {
    try {
      base = revParse(repo, String(changedFrom));
    } catch {
      state.report.measured = false;
      state.report.error = state.report.error || 'changed-base';
      return state.report;
    }
  }
  let entries;
  try {
    entries = scanEngine.stagedEntries(repo, { indexFile: ctx.env.GIT_INDEX_FILE, changedFrom: base });
  } catch (error) {
    state.report.measured = false;
    state.report.error = state.report.error || error.code || 'staged-unreadable';
    return state.report;
  }
  let added = null;
  if (entries.length > 0) {
    try {
      added = stagedAddedLines(ctx, { repo, base });
    } catch (error) {
      // The added-lines ruler decides HOW MUCH of a file is judged, so a diff that will not run is
      // unmeasured (exit 2), never a silent fall-back to the whole file or to nothing.
      state.report.measured = false;
      state.report.error = state.report.error || error.code || 'added-lines-unreadable';
      return state.report;
    }
  }
  for (const entry of entries) {
    if (entry.data === null || entry.data === undefined) {
      // A gitlink (a submodule pointer) has no blob of its own: nothing to measure, exactly as for a
      // `--rev` source's gitlink. Every OTHER null blob is a read the index could not answer, which is
      // unmeasured -- a check that cannot run is never a pass.
      if (entry.unreadable === undefined) continue;
      state.report.measured = false;
      state.report.error = state.report.error || `unreadable:${entry.unreadable || 'index'}`;
      continue;
    }
    state.findingFilter = added === null ? undefined : stagedJudgeFor(added, entry.path);
    scanSurfaceFile(ctx, state, { filePath: entry.path, data: entry.data, manualReview: ctx.manualReview });
  }
  return state.report;
}

/**
 * For the GATE's staged surface: the lines each staged path ADDS, against the SAME base the
 * surface already selects its files from (`--changed-from BASE` when given, else `HEAD` plus every
 * `MERGE_HEAD` in a merge -- the engine's `stagedParents`). Both the diff and the listing read the
 * CALLER'S INDEX (`GIT_INDEX_FILE`), never the working tree, so a staged/working-tree divergence is
 * judged as committed.
 *
 * `diffs` is one parsed added-lines map per parent (through the engine's OWN `addedLinesDiff`, so
 * there is no second diff parser); `newPaths` is the set of paths each parent's diff reports as
 * ADDED, which is what `--diff-filter=A --name-only` says -- a path whose diff would be a rename is
 * reported here as an add, because every diff runs with `--no-renames`.
 */
function stagedAddedLines(ctx, { repo, base }) {
  const indexOpts = { indexFile: ctx.env.GIT_INDEX_FILE };
  const parents = base === undefined || base === '' ? stagedParents(repo, indexOpts) : [String(base)];
  return {
    diffs: parents.map((parent) => scanEngine.addedLinesDiff(repo, ['--cached', parent], indexOpts)),
    newPaths: parents.map((parent) => new Set(
      gitText(repo, ['-c', 'core.quotePath=false', 'diff', '--cached', '--no-renames', '--name-only',
        '--diff-filter=A', '-z', parent, '--'], indexOpts).split('\0').filter(Boolean),
    )),
  };
}

/**
 * The judge for ONE staged path, or `undefined` when the path is judged WHOLE (no narrowing).
 *
 * Whole (no filter), exactly as the surface behaved before this narrowing:
 *   * a path this commit ADDS against every parent (a new file, a copy, or a rename the staged reader
 *     reports as an add) -- the commit is responsible for all of it;
 *   * a path whose added lines cannot be computed (`added === null`: a binary change, a diff
 *     `added-lines.js` refuses to trust, or no parent at all) -- never narrow on a guess.
 *
 * Narrowed, for a path the commit only MODIFIES:
 *   * a finding WITH a line counts exactly when the commit added that line. `raw`, `joined` and
 *     `literal-joined` are the views whose line is a SOURCE line (the joined views map their hits back
 *     through `map`); the other views carry a line in the TRANSFORMED text, so they are not mapped and
 *     the finding is KEPT -- fail closed, never dropped on a guess;
 *   * a finding with NO line is a PATH-level check (`scanPathInto`, CP-6 provenance). An edit to a
 *     file's CONTENT never moves its path, so on a modified path that finding is pre-existing and is
 *     not counted. (A whole-file property that an edit could have created is not line-less: it is a
 *     content finding, and it counts through the line rule above.)
 */
function stagedJudgeFor({ diffs, newPaths }, repoPath) {
  const added = addedLinesAcrossParents(diffs, repoPath);
  const isNewPath = newPaths.every((paths) => paths.has(repoPath));
  if (isNewPath || added === null) return undefined;
  return ({ where, view, line }) => {
    if (line === undefined) return where !== 'path';
    if (view === 'raw' || view === 'joined' || view === 'literal-joined') return added.has(line);
    return true;
  };
}

/** One directory-like surface: the same walk and the same checks, whatever the label says. */
function directorySurface(ctx, { kind, label, root }) {
  const state = newSurface(kind, label);
  try {
    scanDirectory(ctx, state, { root, env: ctx.env });
  } catch (error) {
    state.report.measured = false;
    state.report.error = state.report.error || error.code || 'unreadable';
  }
  return state.report;
}

/** `--github-meta`: saved `gh api` JSON and log text, gated as text. Never a network call. */
function githubMetaSurface(ctx, { dir }) {
  const state = newSurface('github-meta', ctx.redact(dir));
  let walked = null;
  try {
    walked = walkDir(dir);
  } catch (error) {
    state.report.measured = false;
    state.report.error = error.code || 'unreadable';
    return state.report;
  }
  if (walked.files.length === 0) {
    state.report.measured = false;
    state.report.error = 'empty';
    return state.report;
  }
  for (const repoPath of walked.files) {
    let data = null;
    try {
      data = readSurfaceFile(dir, repoPath).data;
    } catch (error) {
      state.report.measured = false;
      state.report.error = state.report.error || `unreadable:${error.code || error.name}`;
      continue;
    }
    scanTextSurface(ctx, state, { filePath: repoPath, text: data.toString('utf8') });
  }
  return state.report;
}

/** `--tarball`: list, refuse an unsafe member, extract, then gate the extracted tree. */
function tarballSurface(ctx, { file }) {
  const state = newSurface('tarball', path.basename(file));
  try {
    scanTarball(ctx, state, { file, env: ctx.env, tempRoot: ctx.tempRoot });
  } catch (error) {
    state.report.measured = false;
    state.report.error = state.report.error || error.code || 'tarball-unreadable';
  }
  return state.report;
}

/**
 * `--export REV`: the export command, then the out directory gated as a tree surface
 * labelled `export@<12-char sha of REV>`. The command is the export CLI
 * --dest oss --out <new temp dir> --rev REV --node-modules-from <toolsRoot> --json`, spawned without
 * a shell under `--export-timeout-ms`; a non-zero exit is unmeasured. A test may pass its own
 * `exportCommand` argv prefix (the interpreter and script); the standard flags are always appended.
 */
function exportSurface(ctx, { rev }) {
  const label = `export@${String(ctx.exportSha === null ? rev : ctx.exportSha).slice(0, 12)}`;
  const state = newSurface('tree', label);
  const out = fs.mkdtempSync(path.join(ctx.tempRoot, 'export-'));
  const argv = ctx.exportCommand;
  const args = [...argv.slice(1), 'export', '--dest', 'oss', '--out', out, '--rev', String(rev),
    '--node-modules-from', ctx.toolsRoot, '--json'];
  const result = cp.spawnSync(argv[0], args, {
    env: ctx.env, timeout: ctx.exportTimeoutMs, encoding: 'utf8', maxBuffer: 2 ** 31 - 1,
  });
  if (result.error || result.status !== 0) {
    state.report.measured = false;
    state.report.error = state.report.error || `export:${result.error ? (result.error.code || 'error') : result.status}`;
    return state.report;
  }
  try {
    // The export command leaves the module tree behind as symlinks (--node-modules-from); they are
    // removed BEFORE the walk and the tree id, so both describe the same public tree.
    stripNodeModuleSymlinks(out);
  } catch (error) {
    state.report.measured = false;
    state.report.error = state.report.error || error.code || 'export-node-modules';
    return state.report;
  }
  try {
    scanDirectory(ctx, state, { root: out, env: ctx.env });
  } catch (error) {
    state.report.measured = false;
    state.report.error = state.report.error || error.code || 'export-unreadable';
  }
  return state.report;
}

/**
 * `--npm-all PACKAGE`: the registry document's prose (one `metadata` surface) plus every published
 * version's tarball, aggregated into one `npm-all` surface whose findings carry a `pkg@version/`
 * path prefix (so two versions of one file never collapse into one finding).
 */
async function npmAllSurface(ctx, { pkg, registry }) {
  const state = newSurface('npm-all', String(pkg));
  await scanNpmAll(ctx, state, { pkg: String(pkg), registry: registry || DEFAULT_REGISTRY });
  return state.report;
}
module.exports = {
  sha256, gateError, foldedSource, matchesOf, makeTempRoot,
  walkDir, readSurfaceFile, treeDigestOf, runGit, gitTreeOid,
  stripNodeModuleSymlinks, NODE_MODULES_DIR, newSurface, viewRank, rawBoundaryOk,
  lineAt, waiverCount, pushFinding, scanViewInto, scanPathInto,
  scanPathProvenance, printableRuns, scanBinaryRuns, manualReviewFor, isSessionCapture, scanSurfaceFile,
  scanSessionTokens, isIndexedSessionToken, scanDirectory, scanTextSurface, tarMembers, unsafeMember,
  extractTarball, scanTarball, sriOf, assertRegistryUrl, httpGet,
  registryUrl, registryMetadataText, scanNpmAll, directorySurface, githubMetaSurface,
  stagedSurface, tarballSurface, exportSurface, npmAllSurface, IMAGE_EXTENSIONS, EXCLUDED_DIR_NAMES,
  MIN_STRING_RUN, SESSION_TOKEN_RE, CP6_PATH_PROVENANCE, CP7_BINARY, CP8_IDENTITY,
  SESSION_CLASS, SESSION_TERM, PROVENANCE_TERM,
};
