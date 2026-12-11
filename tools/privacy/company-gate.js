'use strict';

// tools/privacy/company-gate.js — `company-gate`, the "company property" check.
//
//   node tools/privacy/cli.js company-gate <surfaces...> [options]
//
// The gate answers ONE question about each PUBLIC surface it is pointed at: does this tree, this
// history, this tarball, this npm package or this saved `gh api` dump carry a term the policy says
// must not be public? It differs from `scan` in three deliberate ways:
//
//   * it does not run gitleaks and has no checks to select -- it is a terms-only pass over the
//     normalised views of ./company-normalize.js, so a term written with look-alikes, reversed,
//     split across string literals or encoded is still seen;
//   * it IGNORES waivers and review severity: `policy.allow` never silences a hit (the number of
//     hits a normal scan WOULD have waived is reported as `suppressedByWaiverInNormalScan`) and a
//     review-severity term counts exactly like an error one. The gate decides what the owner must
//     look at, never what a scan may pass;
//   * it treats anything it could not read, could not decode or could not resolve as UNMEASURED
//     (exit 2). Unmeasured is never 0: a missing people file, a missing session index, an
//     unresolved manual-review item or a view cap all take the run to exit 2.
//
// Exit codes: 0 only when every requested surface was measured and has zero findings; 1 on any
// finding; 2 on any surface/input it could not measure, a policy error, an unresolved review item,
// or a view cap. ONE explicit exception: with the opt-in
// flag `--missing-private-inputs could-not-apply`, a run whose ONLY unmeasured entries are the two
// machine-local private inputs people.txt / session-index.json AND both are absent (ENOENT, never
// unreadable or malformed) reports the verdict `could-not-apply` and exits 0 -- the hook that passes
// the flag prints a loud line naming the missing files. Findings still win: a run with any finding
// stays `found` / exit 1.
//
// Nothing here prints or writes a term VALUE. Findings carry `valueSha8` (the first
// eight hex digits of the matched text's sha256) and every path is redacted (`docs/«name»-notes.md`)
// before it reaches a report, a label or a line; private inputs are named by BASENAME only, never by
// their absolute path, and every failure names a code rather than a value.


const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadPolicy, PolicyError } = require('./policy');
const { ScanError, resolveGitleaks } = require('./scan');
const { foldTermSource, MAX_VIEWS_PER_FILE, viewsOf } = require('./company-normalize');
const { gitText } = require('./git-plumbing');

// export: optional (tools/export/** stays in tools; a destination tree has no routing to read and
// the check then reports itself unmeasured rather than silently passing). Same optional-require shape as
// policy.js, for the same reason.
let routingModule = null;
try {
  // export: optional (tools/export/** stays in tools; an exported tree carries no routing to read)
  routingModule = require('../export/lib/routing');
} catch { routingModule = null; }
let globModule = null;
try {
  // export: optional (tools/export/** stays in tools; the routing glob compiler ships with it)
  globModule = require('../export/lib/glob');
} catch { globModule = null; }

// The surface layer: the tree/tarball/npm/github-meta/site/export readers, the per-file
// scanners and the finding sink they write to. The history reader is its own module. Both are
// required STATICALLY and one way -- surfaces <- history, and only this module knows about either --
// so the graph is acyclic and there is no dynamic require anywhere.
const surfaces = require('./company-gate-surfaces');
const history = require('./company-gate-history');
const {
  sha256, gateError, foldedSource, matchesOf, makeTempRoot, httpGet, rawBoundaryOk,
  SESSION_TOKEN_RE, SESSION_CLASS, SESSION_TERM, CP6_PATH_PROVENANCE,
} = surfaces;



/**
 * Measure one requested surface, whatever its kind. The dispatch lives here, in the core, because the
 * history reader is a module of its own (it needs the surface layer's sink, not the other way round).
 */
async function measureSurface(ctx, surface) {
  switch (surface.kind) {
    case 'tree':
      return surfaces.directorySurface(ctx, { kind: 'tree', label: ctx.redact(surface.dir), root: surface.dir });
    case 'staged':
      // The index the caller is committing (`GIT_INDEX_FILE`), read through the engine's own reader.
      // `repo` defaults to the current directory (the CLI's `--staged [--repo R]`); `changedFrom`
      // scopes the selection to a base exactly as the neighbouring staged checks do.
      return surfaces.stagedSurface(ctx, { repo: surface.repo, changedFrom: surface.changedFrom });
    case 'site':
      return surfaces.directorySurface(ctx, { kind: 'site', label: ctx.redact(surface.dir), root: surface.dir });
    case 'github-meta':
      return surfaces.githubMetaSurface(ctx, surface);
    case 'history':
      return history.historySurface(ctx, surface);
    case 'tarball':
      return surfaces.tarballSurface(ctx, surface);
    case 'npm-all':
      return surfaces.npmAllSurface(ctx, surface);
    case 'export':
      return surfaces.exportSurface(ctx, surface);
    default:
      throw gateError('surface-unknown', `unknown surface kind ${JSON.stringify(surface.kind)}`);
  }
}

const SCHEMA = 'company-gate-report/1';
const GATE_VERSION = '1';
// Rule: a machine that does not CARRY the gate's
// machine-local private inputs must not refuse every commit. The opt-in flag
// `--missing-private-inputs could-not-apply` (used by the pre-commit hook, never by a sync round)
// turns the narrow case "people.txt and/or session-index.json is absent here" into this verdict
// instead of `unmeasured`: findings from the checks that DID run still count, so this can never mask
// a finding, and the value is deliberately NOT the word `clean`.
const COULD_NOT_APPLY = 'could-not-apply';
const MISSING_PRIVATE_INPUTS_FLAG = 'missing-private-inputs';
const ROUTING_REPO_PATH = 'tools/export/routing.json';
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const DEFAULT_EXPORT_TIMEOUT_MS = 1800000;
const CP_CLASSES = Object.freeze(['CP-1', 'CP-2', 'CP-3', 'CP-4', 'CP-5', 'CP-6', 'CP-7', 'CP-8']);
const CP_RE = /^CP-[1-8]$/;
const CP1_DEFAULT = 'CP-1';
const CP4_PEOPLE = 'CP-4';
const REDACT_OPEN = '«';
const REDACT_CLOSE = '»';
// A fixture-like path -- a fixture/golden/testdata directory, or a .jsonl under tests*/.
const FIXTURE_DIR_RE = /(^|\/)(fixtures?|__fixtures__|__snapshots__|goldens?|testdata)\//;
const SESSION_INDEX_SCHEMA = 'private-session-index/1';
const REVIEW_SCHEMA = 'company-gate-review/1';
const PROVENANCE_SCHEMA = 'fixture-provenance/1';
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A private input's own name, the only form of its path any message may carry. */
const baseName = (file) => path.basename(String(file));

// ---------------------------------------------------------------------------------------------
// Terms
// ---------------------------------------------------------------------------------------------

/**
 * The policy terms this run selected, as the model the matcher wants:
 * `{ termId, cp, source, mode, joinCamel, folded }`. `cp` is the term's CP class (`term.cp`, else
 * CP-1); `source` is the term's regex source (already POSIX->JS translated by policy.js); `folded`
 * is the lazily computed `joined`-view spelling (`undefined` = not computed, `null` = skip there).
 *
 * A term is selected only for a class the run asked for, so `--classes` and the policy's own `cp`
 * fields are the ONE place the selection is decided.
 */
function selectTerms(policy, classes) {
  const selected = [];
  for (const term of policy.terms || []) {
    if (term.class !== 'company') continue;
    const cp = CP_RE.test(term.cp || '') ? term.cp : CP1_DEFAULT;
    if (!classes.has(cp)) continue;
    selected.push({
      termId: term.id, cp, source: term.value, mode: term.mode, joinCamel: term.joinCamel === true, folded: undefined,
    });
  }
  return selected;
}

/** The people file's literal terms, in file order, as CP-4 substring terms (`people#<n>`, 1-based). */
function peopleTerms(text) {
  return text.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((value, index) => ({
      termId: `people#${index + 1}`,
      cp: CP4_PEOPLE,
      source: escapeRegExp(value),
      mode: 'substring',
      joinCamel: false,
      folded: undefined,
    }));
}

/**
 * The redactor: every span of a path any selected term matches becomes `«<termId>»`.
 * Overlapping spans are merged into one cluster (the first, longest span names it), so a path never
 * carries a term value into a report, a finding line, a capped entry or an unmeasured label.
 */
function redactorFor(terms) {
  return (value) => {
    const text = String(value === undefined || value === null ? '' : value);
    const spans = [];
    for (const term of terms) {
      for (const match of matchesOf(term.source, term, text)) {
        spans.push({ start: match.index, end: match.index + match.text.length, id: term.termId });
      }
    }
    if (spans.length === 0) return text;
    spans.sort((a, b) => (a.start - b.start) || (b.end - a.end));
    let out = '';
    let cursor = 0;
    let index = 0;
    while (index < spans.length) {
      if (spans[index].start < cursor) { index += 1; continue; }
      let end = spans[index].end;
      const id = spans[index].id;
      let next = index + 1;
      while (next < spans.length && spans[next].start < end) {
        end = Math.max(end, spans[next].end);
        next += 1;
      }
      out += `${text.slice(cursor, spans[index].start)}${REDACT_OPEN}${id}${REDACT_CLOSE}`;
      cursor = end;
      index = next;
    }
    return out + text.slice(cursor);
  };
}

// ---------------------------------------------------------------------------------------------
// Private inputs
// ---------------------------------------------------------------------------------------------

/** Read a file ONCE, as bytes: `{ bytes }` or `{ error: <code> }` -- an error CODE, never a message. */
function readInput(file) {
  try {
    return { bytes: fs.readFileSync(file) };
  } catch (error) {
    return { error: error.code || error.name };
  }
}

/**
 * `--people`: one literal per line, `#` comments and blanks ignored. A missing or unreadable file is
 * UNMEASURED (exit 2) -- never an empty term set; an empty-but-present file is allowed. The bytes
 * are kept, so the report is bound to the exact private input the run used.
 */
function loadPeople(file) {
  const read = readInput(file);
  if (read.error !== undefined) return { terms: [], bytes: null, error: read.error };
  return { terms: peopleTerms(read.bytes.toString('utf8')), bytes: read.bytes };
}

/**
 * `--session-index`: `{ schema, prefixLength, hashes, fullHashes? }`, each `hashes` entry the sha256
 * of a lower-cased 8-hex prefix and each optional `fullHashes` entry the sha256 of a lower-cased
 * full 36-char UUID (the v7 ids the prefix rule deliberately skips). A missing file, an unparseable
 * file or a wrong schema is UNMEASURED (exit 2) -- never an empty index, because an empty
 * index reads as "no private session id here".
 *
 * `fullHashes` is ADDITIVE: an index written before the field existed loads fine, with `fullHashes`
 * null, and the report then says v7 is unmeasured rather than failing (a v7 id in that case is
 * simply invisible, which is exactly the gap this field closes). A PRESENT but malformed
 * `fullHashes` is a schema error like any other -- a document that cannot be trusted is unmeasured.
 */
function loadSessionIndex(file) {
  const read = readInput(file);
  if (read.error !== undefined) return { hashes: null, fullHashes: null, digest: null, error: read.error };
  const digest = sha256(read.bytes);
  let doc = null;
  try {
    doc = JSON.parse(read.bytes.toString('utf8'));
  } catch {
    return { hashes: null, fullHashes: null, digest, error: 'unparseable' };
  }
  const ok = doc !== null && typeof doc === 'object' && !Array.isArray(doc) && doc.schema === SESSION_INDEX_SCHEMA
    && Array.isArray(doc.hashes) && doc.hashes.every((entry) => typeof entry === 'string');
  if (!ok) return { hashes: null, fullHashes: null, digest, error: 'schema' };
  const fullOk = doc.fullHashes === undefined
    || (Array.isArray(doc.fullHashes) && doc.fullHashes.every((entry) => typeof entry === 'string'));
  if (!fullOk) return { hashes: null, fullHashes: null, digest, error: 'schema' };
  return {
    hashes: new Set(doc.hashes.map((entry) => entry.toLowerCase())),
    fullHashes: doc.fullHashes === undefined ? null : new Set(doc.fullHashes.map((entry) => entry.toLowerCase())),
    digest,
  };
}

/**
 * Every finding one piece of TEXT yields, as value-free `[{ class, termId }]` rows -- no matched
 * text, no path and no line, so a caller can act on the result without a term value ever reaching a
 * report.
 *
 * It is the engine's per-text matcher, lifted out of a gate RUN so that a caller which is NOT a
 * surface scan -- the export ledger-kept-copy guard, which measures a destination copy the sync is
 * about to keep -- measures with THIS matcher instead of a second one (one engine, no
 * copies). It applies exactly the rules `scanSurfaceFile` applies to one file:
 *
 *   * every selected term over every normalisation VIEW of the text (`viewsOf` + `matchesOf`), a hit
 *     in a joined view counted only when it starts and ends on a token boundary of the RAW text;
 *   * the private session-id index (`loadSessionIndex`) over the raw and decoded views only;
 *   * the caller's PATH string, which is an input like any other.
 *
 * `terms` are the objects `selectTerms`/`peopleTerms` built, and `sessionIndex` the `{ hashes, fullHashes }`
 * `loadSessionIndex` read. This function never reports "clean" for an input it was not given: a
 * caller with no session index passes `null` (nothing to measure) and owns saying so, because `null`
 * here is not evidence that no session id is present.
 *
 * A text that generates more views than the cap allows is UNMEASURED and THROWS -- the gate's own
 * rule is exit 2, never a silent pass -- so a cap can never arrive as "no findings".
 */
function matchText({ terms = [], sessionIndex = null, text = '', path: filePath = '', decodeDepth = 2, maxViewsPerFile } = {}) {
  const raw = text === undefined || text === null ? '' : String(text);
  const rows = [];
  const generated = viewsOf(raw, {
    decodeDepth, maxViewsPerFile: maxViewsPerFile === undefined ? MAX_VIEWS_PER_FILE : maxViewsPerFile,
  });
  if (generated.capped) throw gateError('view-cap', 'the text generates more normalisation views than the cap allows');
  for (const view of generated.views) {
    for (const term of terms) {
      // Token boundaries survive neither joined transformation, so a token-mode term is not asked
      // about those two views (scanViewInto's own rule).
      if (term.mode === 'token' && (view.view === 'joined' || view.view === 'reversed')) continue;
      const source = view.view === 'joined' ? foldedSource(term) : term.source;
      if (source === null) continue;
      for (const match of matchesOf(source, term, view.text)) {
        if (view.map !== undefined) {
          const start = view.map.starts[match.index];
          const end = view.map.ends[match.index + match.text.length - 1];
          if (!rawBoundaryOk(raw, start, end)) continue;
        }
        rows.push({ class: term.cp, termId: term.termId });
      }
    }
  }
  if (sessionIndex !== null && sessionIndex.hashes instanceof Set) {
    for (const view of generated.views) {
      if (view.view !== 'raw' && !view.view.startsWith('decoded')) continue;
      for (const match of view.text.matchAll(SESSION_TOKEN_RE)) {
        // The surface scan's own rule (prefix index, and the v7 full-id index when present).
        if (!surfaces.isIndexedSessionToken(match[0], sessionIndex)) continue;
        rows.push({ class: SESSION_CLASS, termId: SESSION_TERM });
      }
    }
  }
  for (const term of terms) {
    if (matchesOf(term.source, term, String(filePath)).length > 0) rows.push({ class: term.cp, termId: term.termId });
  }
  return rows;
}

/**
 * `--review`: `{ schema, items: [{ sha256, kind, resolved, reviewer, note }] }`. A manual-review item
 * is resolved iff its file's sha256 is listed with `resolved: true`. A missing file resolves nothing
 * -- fine when the run found no binaries at all -- and a malformed one resolves nothing either, so
 * every item it should have covered stays UNRESOLVED (exit 2). Never a silent "resolved".
 */
function loadReview(file) {
  const read = readInput(file);
  if (read.error !== undefined) return { resolved: new Map(), present: false };
  let doc = null;
  try {
    doc = JSON.parse(read.bytes.toString('utf8'));
  } catch {
    return { resolved: new Map(), present: true, error: 'unparseable' };
  }
  if (doc === null || typeof doc !== 'object' || doc.schema !== REVIEW_SCHEMA || !Array.isArray(doc.items)) {
    return { resolved: new Map(), present: true, error: 'schema' };
  }
  const resolved = new Map();
  for (const item of doc.items) {
    if (!item || typeof item !== 'object' || typeof item.sha256 !== 'string') continue;
    resolved.set(item.sha256.toLowerCase(), item.resolved === true);
  }
  return { resolved, present: true };
}

/** True when a surface path is fixture-like: a fixture/golden/testdata dir, or a .jsonl under tests. */
function isFixtureLike(repoPath) {
  if (FIXTURE_DIR_RE.test(repoPath)) return true;
  return /\.jsonl$/.test(repoPath) && /(^|\/)tests[a-z0-9-]*\//.test(repoPath);
}

/** The `unlisted:<dir>` family for a fixture-like path matching no family: up to its fixture directory. */
function unlistedFamily(repoPath) {
  const match = FIXTURE_DIR_RE.exec(repoPath);
  if (match !== null) return `unlisted:${repoPath.slice(0, match.index + match[0].length - 1)}`;
  return `unlisted:${path.posix.dirname(repoPath)}`;
}

/**
 * `--fixture-provenance`: `{ schema, families: [{ family, match: [globs], disposition, evidence }] }`.
 * Each fixture-like path is assigned to the FIRST family whose glob matches it (the routing glob
 * matcher); a path matching none forms an `unlisted:<dir>` family whose disposition is `unresolved`,
 * which is exit 2. A malformed file is UNMEASURED.
 */
function loadProvenance(file) {
  const read = readInput(file);
  if (read.error !== undefined) return { families: null, error: read.error };
  let doc = null;
  try {
    doc = JSON.parse(read.bytes.toString('utf8'));
  } catch {
    return { families: null, error: 'unparseable' };
  }
  if (doc === null || typeof doc !== 'object' || doc.schema !== PROVENANCE_SCHEMA || !Array.isArray(doc.families)) {
    return { families: null, error: 'schema' };
  }
  const families = [];
  for (const family of doc.families) {
    const ok = family !== null && typeof family === 'object' && typeof family.family === 'string'
      && Array.isArray(family.match) && family.match.every((glob) => typeof glob === 'string');
    if (!ok) return { families: null, error: 'schema' };
    families.push({
      family: family.family,
      match: family.match,
      disposition: typeof family.disposition === 'string' ? family.disposition : 'unresolved',
    });
  }
  return { families };
}

/** The `[family, disposition]` one fixture-like path gets: first matching family, else `unlisted:`. */
function provenanceOf(families, repoPath) {
  for (const family of families) {
    if (family.match.length === 0) continue;
    // The routing glob matcher when this tree has one, else an exact-name test: a tree with no glob
    // module cannot attribute a glob family, so a glob family simply never claims a path.
    const test = globModule === null ? (value) => family.match.includes(value) : globModule.compileGlobs(family.match);
    if (test(repoPath)) return [family.family, family.disposition];
  }
  return [unlistedFamily(repoPath), 'unresolved'];
}

// ---------------------------------------------------------------------------------------------
// The run: one context, one surface per requested flag, one report
// ---------------------------------------------------------------------------------------------

/**
 * The CP-6 matcher: the globs of every ROUTING RULE whose `dest` is `company`, compiled with the
 * routing module's own glob compiler. Read through the optional requires above, exactly like
 * policy.js: a tree without them has no routing to read, so CP-6 reports itself unmeasured (exit 2)
 * rather than passing for lack of evidence. A routing.json declaring no `company` destination is not
 * an absence -- it is a policy that says nothing is company-bound, and then nothing matches.
 */
function companyProvenanceMatcher(toolsRoot) {
  if (routingModule === null || globModule === null) return null;
  let cfg = null;
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(toolsRoot, ROUTING_REPO_PATH), 'utf8'));
  } catch {
    return null;
  }
  let rules = null;
  try {
    rules = routingModule.compile(cfg).rules;
  } catch {
    return null;
  }
  const globs = rules.filter((rule) => rule.dest === 'company').flatMap((rule) => rule.match || []);
  if (globs.length === 0) return () => false;
  return globModule.compileGlobs(globs);
}

/** The `--classes` selection: all CP-1..CP-8 by default, else the named ones only. */
function parseClasses(value) {
  const raw = value === undefined || value === null ? CP_CLASSES
    : (Array.isArray(value) ? value : String(value).split(',')).map((entry) => String(entry).trim()).filter(Boolean);
  for (const cls of raw) {
    if (!CP_RE.test(cls)) throw gateError('classes-invalid', `--classes takes CP-1..CP-8 (got "${cls}")`);
  }
  if (raw.length === 0) throw gateError('classes-invalid', '--classes needs at least one CP class');
  return new Set(raw);
}

/** `--decode-depth`: 0..2, default 2 (2 is the fixed maximum). */
function parseDecodeDepth(value) {
  if (value === undefined || value === null) return 2;
  const depth = Number(value);
  if (!Number.isInteger(depth) || depth < 0 || depth > 2) {
    throw gateError('decode-depth-invalid', '--decode-depth takes 0, 1 or 2');
  }
  return depth;
}

/** The pinned gitleaks' version for the report, or null when this host has no cache (never fatal). */
function gitleaksVersion(env) {
  try {
    const resolved = resolveGitleaks({ env });
    return typeof resolved.version === 'string' ? resolved.version : null;
  } catch {
    return null;
  }
}

/** The `XDG_CONFIG_HOME` base the private inputs default under. */
function configHome(env, homeDir) {
  return env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== '' ? env.XDG_CONFIG_HOME : path.join(homeDir, '.config');
}

/** The tools revision the report names: the export REV when there is one, else `git rev-parse HEAD`. */
function toolsRevisionOf(ctx) {
  if (ctx.exportSha !== null) return ctx.exportSha;
  try {
    return gitText(ctx.toolsRoot, ['rev-parse', 'HEAD']).trim();
  } catch {
    return null;
  }
}

/** The private-input digest: sha256 over the sorted `termId\0source` lines plus the people bytes. */
function termDigest(terms, peopleBytes) {
  const hash = crypto.createHash('sha256');
  hash.update(terms.map((term) => `${term.termId}\0${term.source}`).sort().join('\n'));
  if (peopleBytes !== null) {
    hash.update(Buffer.from('\n'));
    hash.update(peopleBytes);
  }
  return hash.digest('hex');
}

/** Run the gate: `companyGate(opts)` -> the `company-gate-report/1` report. */
async function companyGate(opts = {}) {
  const toolsRoot = path.resolve(opts.toolsRoot ? String(opts.toolsRoot) : path.resolve(__dirname, '..', '..'));
  const env = { ...process.env, ...(opts.env || {}) };
  const homeDir = opts.homeDir ? String(opts.homeDir) : os.homedir();
  const classes = parseClasses(opts.classes);
  const decodeDepth = parseDecodeDepth(opts.decodeDepth);
  const surfaces = Array.isArray(opts.surfaces) ? opts.surfaces : [];
  if (surfaces.length === 0) throw gateError('source-missing', 'company-gate needs at least one surface');
  const policy = loadPolicy({ toolsRoot, dest: 'oss', homeDir });
  const base = configHome(env, homeDir);
  const peoplePath = opts.people || path.join(base, 'ctm-memda', 'company-gate', 'people.txt');
  const sessionIndexPath = opts.sessionIndex || path.join(base, 'ctm-memda', 'company-gate', 'session-index.json');
  const people = loadPeople(peoplePath);
  const session = loadSessionIndex(sessionIndexPath);
  const review = loadReview(opts.review || path.join(toolsRoot, 'bin', 'audit', 'company-gate-review.json'));
  const provenance = loadProvenance(opts.fixtureProvenance || path.join(toolsRoot, 'bin', 'audit', 'fixture-provenance.json'));
  const terms = [...selectTerms(policy, classes), ...(classes.has(CP4_PEOPLE) ? people.terms : [])];
  const ctx = {
    toolsRoot,
    env,
    homeDir,
    classes,
    decodeDepth,
    maxViewsPerFile: opts.maxViewsPerFile,
    policy,
    terms,
    redact: redactorFor(terms),
    session,
    review,
    peopleBytes: people.bytes,
    // Only the could-not-apply decision reads these: a missing file gives ENOENT, which is the ONE
    // error code the flag treats as "the machine does not carry this input"; an unreadable or
    // malformed input is a different code and stays unmeasured (exit 2).
    peopleError: people.error,
    sessionError: session.error,
    peoplePath,
    sessionIndexPath,
    missingPrivateInputsCouldNotApply: opts.missingPrivateInputs === COULD_NOT_APPLY,
    provenance,
    manualReview: [],
    fixturePaths: new Set(),
    skipped: [],
    tempRoot: makeTempRoot('company-gate-run-'),
    exportCommand: Array.isArray(opts.exportCommand) && opts.exportCommand.length > 0
      ? [...opts.exportCommand] : [process.execPath, path.join(toolsRoot, 'bin', 'export.js')],
    exportTimeoutMs: opts.exportTimeoutMs === undefined ? DEFAULT_EXPORT_TIMEOUT_MS : Number(opts.exportTimeoutMs),
    httpTimeoutMs: opts.httpTimeoutMs === undefined ? 300000 : Number(opts.httpTimeoutMs),
    exportSha: null,
    pathIsCompanyProvenance: classes.has(CP6_PATH_PROVENANCE) ? companyProvenanceMatcher(toolsRoot) : null,
    surfaces: [],
  };
  ctx.provenanceError = provenance.error;
  ctx.httpGet = typeof opts.httpGet === 'function' ? opts.httpGet : (url) => httpGet(ctx, url);
  ctx.maxViewsPerFile = opts.maxViewsPerFile === undefined ? MAX_VIEWS_PER_FILE : Number(opts.maxViewsPerFile);
  try {
    for (const surface of surfaces) {
      if (surface.kind === 'export') {
        try {
          ctx.exportSha = gitText(toolsRoot, ['rev-parse', '--verify', `${surface.rev}^{commit}`]).trim();
        } catch {
          ctx.exportSha = null;
        }
      }
    }
    for (const surface of surfaces) ctx.surfaces.push(await measureSurface(ctx, surface));
    const report = finalizeReport(ctx);
    // The loud operator line (the explicit exception): printed only for the
    // ruled case, ONLY to stderr, and it names the missing files by their full path and nothing else
    // (never a term value, never file contents). Its marker is what the pre-commit hook greps for.
    if (report.verdict === COULD_NOT_APPLY) {
      const stderr = opts.stderr && typeof opts.stderr.write === 'function' ? opts.stderr : process.stderr;
      stderr.write(`${couldNotApplyLine(ctx)}\n`);
    }
    return report;
  } finally {
    fs.rmSync(ctx.tempRoot, { recursive: true, force: true });
  }
}

/** The report, assembled from the surface states and the run's own inputs. */
function finalizeReport(ctx) {
  const unmeasured = [];
  for (const surface of ctx.surfaces) if (surface.measured === false) unmeasured.push(surface.label);
  if (ctx.peopleBytes === null) unmeasured.push('people');
  if (ctx.session.hashes === null) unmeasured.push('session-index');
  if (ctx.review.error !== undefined) unmeasured.push('review');
  if (ctx.pathIsCompanyProvenance === null && ctx.classes.has(CP6_PATH_PROVENANCE)) unmeasured.push(CP6_PATH_PROVENANCE);
  // A MISSING disposition file is not unmeasured by itself -- it has nothing to attribute. A file
  // that is present but malformed is (its families cannot be trusted), and a missing one decides the
  // run once a fixture-like path exists (below: every such path is then `unlisted:` -> unresolved).
  if (ctx.provenanceError !== undefined && ctx.provenanceError !== 'ENOENT') unmeasured.push('fixture-provenance');
  const fixturePaths = [...ctx.fixturePaths].filter(isFixtureLike).sort();
  const families = [];
  const seenFamilies = new Set();
  if (fixturePaths.length > 0 && ctx.provenance.families === null) {
    unmeasured.push('fixture-provenance');
  }
  for (const repoPath of fixturePaths) {
    const [family, disposition] = provenanceOf(ctx.provenance.families || [], repoPath);
    const redacted = ctx.redact(family);
    if (seenFamilies.has(redacted)) continue;
    seenFamilies.add(redacted);
    families.push({ family: redacted, disposition });
  }
  const manualReview = ctx.manualReview.filter((item, index, all) => all.findIndex((other) => other.path === item.path) === index);
  if (manualReview.some((item) => !item.resolved)) unmeasured.push('review');
  if (families.some((family) => family.disposition === 'unresolved')) unmeasured.push('fixture-provenance');
  for (const surface of ctx.surfaces) {
    for (const cappedPath of surface.capped) unmeasured.push(`capped:${cappedPath}`);
  }
  const findings = ctx.surfaces.reduce((total, surface) => total + surface.findings.length, 0);
  const uniqueUnmeasured = [...new Set(unmeasured)].sort();
  let verdict = uniqueUnmeasured.length > 0 ? 'unmeasured' : (findings > 0 ? 'found' : 'clean');
  // The ONE explicit exception, and it is narrow by construction: it
  // applies only when the caller opted in AND every unmeasured entry is `people`/`session-index` AND
  // each of those is genuinely ABSENT (ENOENT) -- a present-but-unreadable or malformed input keeps
  // its own error code and stays `unmeasured`. A finding from a check that DID run still wins, so
  // this can never turn a real hit into a pass; the verdict is `could-not-apply`, never `clean`.
  const missingPrivateInputs = [];
  const couldNotApply = ctx.missingPrivateInputsCouldNotApply === true
    && uniqueUnmeasured.length > 0
    && uniqueUnmeasured.every((label) => (label === 'people' && ctx.peopleError === 'ENOENT')
      || (label === 'session-index' && ctx.sessionError === 'ENOENT'));
  if (couldNotApply) {
    if (ctx.peopleError === 'ENOENT') missingPrivateInputs.push('people');
    if (ctx.sessionError === 'ENOENT') missingPrivateInputs.push('session-index');
    verdict = findings > 0 ? 'found' : COULD_NOT_APPLY;
  }
  return {
    schema: SCHEMA,
    policySha256: ctx.policy.sha256,
    toolsRevision: toolsRevisionOf(ctx),
    toolVersions: { gitleaks: gitleaksVersion(ctx.env), node: process.version, gate: GATE_VERSION },
    unmeasured: uniqueUnmeasured,
    // Value-free (labels only, never a path or a term): which of the two machine-local inputs the
    // could-not-apply verdict is standing in for. Empty for every other run.
    missingPrivateInputs,
    skipped: [...ctx.skipped].sort(),
    privateInputDigest: { terms: termDigest(ctx.terms, ctx.peopleBytes), sessionIndex: ctx.session.digest },
    // A value-free note on COVERAGE, never on the exit code: an index carrying no `fullHashes` (one
    // written before UUIDv7 support) cannot judge a v7 id, so the report says so instead of reading
    // as "no v7 session id here". An index the CURRENT builder wrote always has the field, empty or
    // not, and is 'measured'.
    sessionIndex: { v7: ctx.session.fullHashes === null ? 'unmeasured' : 'measured' },
    fixtureProvenance: families,
    manualReview,
    verdict,
    surfaces: ctx.surfaces,
  };
}

/**
 * The process exit code a report asks for: 0 clean OR could-not-apply (the ruled exception: the
 * check could not run on this machine, so it does not block -- the very rule the sibling session-id
 * check already follows), 1 found, 2 unmeasured.
 */
const exitCodeFor = (report) => (report.verdict === 'clean' || report.verdict === COULD_NOT_APPLY
  ? 0 : report.verdict === 'found' ? 1 : 2);

/**
 * The loud stderr line for a could-not-apply run (the explicit exception): it
 * names each missing input's FULL path and which check therefore did not run, says how to install
 * them, and carries the stable `could-not-apply` marker the pre-commit hook greps for. It is
 * value-free: a path, never a term value and never file contents.
 */
function couldNotApplyLine(ctx) {
  const what = [];
  if (ctx.peopleError === 'ENOENT') what.push('the company/people check');
  if (ctx.sessionError === 'ENOENT') what.push('the session-id check');
  const paths = [];
  if (ctx.peopleError === 'ENOENT') paths.push(ctx.peoplePath);
  if (ctx.sessionError === 'ENOENT') paths.push(ctx.sessionIndexPath);
  return `company-gate: could-not-apply: ${what.join(' and ')} ${what.length > 1 ? 'were' : 'was'} NOT `
    + `applied on this machine -- missing private input file${paths.length > 1 ? 's' : ''}: ${paths.join(', ')}. `
    + 'Findings from the checks that did run still count. Install them under '
    + '$XDG_CONFIG_HOME/ctm-memda/company-gate/ (people.txt, session-index.json) to enable the check '
    + '(an explicit, narrow exception).';
}

/**
 * The value-free stdout lines of a report: one per finding, then one line per UNMEASURED label (so
 * an operator can see WHY a run exits 2 -- the labels are redacted and id-shaped, never a value),
 * then the summary line.
 */
function renderFindingLines(report) {
  const lines = [];
  for (const surface of report.surfaces) {
    for (const finding of surface.findings) {
      let line = `company-gate: ${finding.class} ${finding.termId} where=${finding.where} view=${finding.view} path=${finding.path}`;
      if (finding.line !== undefined) line += ` line=${finding.line}`;
      if (finding.commit !== undefined) line += ` commit=${finding.commit}`;
      if (finding.alsoViews !== undefined && finding.alsoViews.length > 0) line += ` alsoViews=${finding.alsoViews.join(',')}`;
      lines.push(`${line} valueSha8=${finding.valueSha8}`);
    }
  }
  for (const label of report.unmeasured) lines.push(`company-gate: unmeasured ${label}`);
  const findings = report.surfaces.reduce((total, surface) => total + surface.findings.length, 0);
  lines.push(`company-gate: verdict=${report.verdict} findings=${findings} `
    + `surfaces=${report.surfaces.length} unmeasured=${report.unmeasured.length}`);
  return lines;
}

/** Split `--flag value` / `--flag=value` tokens the way cli.js#parseArgs does, keeping repeats. */
function tokenizeFlags(tokens) {
  const list = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (typeof token !== 'string' || !token.startsWith('--')) {
      throw gateError('args-invalid', `unexpected argument ${JSON.stringify(String(token))}`);
    }
    const eq = token.indexOf('=');
    if (eq !== -1) {
      list.push({ name: token.slice(2, eq), value: token.slice(eq + 1) });
      continue;
    }
    const next = tokens[index + 1];
    if (next === undefined || next.startsWith('--')) list.push({ name: token.slice(2), value: undefined });
    else { list.push({ name: token.slice(2), value: next }); index += 1; }
  }
  return list;
}

/** The value of a flag that needs one, or a usage error naming the flag (never a value). */
function flagValue(flag) {
  if (flag.value === undefined) throw gateError('args-missing', `--${flag.name} needs a value`);
  return flag.value;
}

/** Fold one tokenized flag into the run options; `--ref`/`--all-refs` bind to the last `--history`,
 *  and `--repo`/`--changed-from` to the last `--staged`. */
function applyFlag(out, flag) {
  const push = (surface) => out.surfaces.push(surface);
  const lastHistory = () => {
    const last = out.surfaces[out.surfaces.length - 1];
    if (!last || last.kind !== 'history') throw gateError('args-invalid', `--${flag.name} needs a --history REPO`);
    return last;
  };
  const lastStaged = () => {
    const last = out.surfaces[out.surfaces.length - 1];
    if (!last || last.kind !== 'staged') throw gateError('args-invalid', `--${flag.name} needs a --staged surface`);
    return last;
  };
  switch (flag.name) {
    case 'tree': push({ kind: 'tree', dir: path.resolve(flagValue(flag)) }); return;
    // `--staged` reads the repo the caller is committing (default: the current directory). Its index
    // is the one the process inherits as GIT_INDEX_FILE, read at the surface (never here), exactly as
    // `cli.js scan --staged` reads it.
    case 'staged': push({ kind: 'staged', repo: path.resolve('.') }); return;
    case 'repo': lastStaged().repo = path.resolve(flagValue(flag)); return;
    case 'changed-from': lastStaged().changedFrom = flagValue(flag); return;
    case 'site': push({ kind: 'site', dir: path.resolve(flagValue(flag)) }); return;
    case 'github-meta': push({ kind: 'github-meta', dir: path.resolve(flagValue(flag)) }); return;
    case 'tarball': push({ kind: 'tarball', file: path.resolve(flagValue(flag)) }); return;
    case 'npm-all': push({ kind: 'npm-all', pkg: flagValue(flag) }); return;
    case 'history': push({ kind: 'history', repo: path.resolve(flagValue(flag)), ref: 'HEAD', allRefs: false }); return;
    case 'ref': lastHistory().ref = flagValue(flag); return;
    case 'all-refs': lastHistory().allRefs = true; return;
    case 'export': push({ kind: 'export', rev: flagValue(flag) }); return;
    case 'registry': out.registry = flagValue(flag); return;
    case 'toolsRoot': out.toolsRoot = path.resolve(flagValue(flag)); return;
    case 'classes': out.classes = flagValue(flag); return;
    case 'decode-depth': out.decodeDepth = flagValue(flag); return;
    case 'json': out.json = path.resolve(flagValue(flag)); return;
    case 'people': out.people = path.resolve(flagValue(flag)); return;
    case 'session-index': out.sessionIndex = path.resolve(flagValue(flag)); return;
    case 'review': out.review = path.resolve(flagValue(flag)); return;
    case 'fixture-provenance': out.fixtureProvenance = path.resolve(flagValue(flag)); return;
    // The one opt-in flag of the explicit exception. It takes a single
    // accepted value and is used by the pre-commit hook alone; nothing here ever SKIPS a check, it
    // only re-labels "this machine does not carry the input" when that input is genuinely ABSENT.
    case MISSING_PRIVATE_INPUTS_FLAG: out.missingPrivateInputs = flagValue(flag); return;
    case 'export-timeout-ms': out.exportTimeoutMs = Number(flagValue(flag)); return;
    default: throw gateError('args-invalid', `unknown option --${flag.name}`);
  }
}

/** The `company-gate` verb's own argv: repeatable surface flags, so cli.js#parseArgs cannot do it. */
function parseCompanyGateArgs(tokens) {
  const out = { surfaces: [] };
  for (const flag of tokenizeFlags(tokens)) applyFlag(out, flag);
  if (out.surfaces.length === 0) throw gateError('source-missing', 'company-gate needs at least one surface');
  // Validate the two value options HERE as well, so a mistyped `--classes`/`--decode-depth` fails at
  // parse time with the flag's own message rather than partway through a run.
  parseClasses(out.classes);
  parseDecodeDepth(out.decodeDepth);
  // Same for the could-not-apply flag: its ONLY accepted value is the verdict it selects, so a typo
  // fails loudly instead of silently leaving the run unmeasured.
  if (out.missingPrivateInputs !== undefined && out.missingPrivateInputs !== COULD_NOT_APPLY) {
    throw gateError('args-invalid', `--${MISSING_PRIVATE_INPUTS_FLAG} takes ${COULD_NOT_APPLY}`);
  }
  return out;
}

module.exports = {
  ...surfaces,
  ...history,
  measureSurface,
  SCHEMA, GATE_VERSION, CP_CLASSES, CP_RE, DEFAULT_REGISTRY, DEFAULT_EXPORT_TIMEOUT_MS, ROUTING_REPO_PATH,
  companyGate, parseCompanyGateArgs, renderFindingLines, exitCodeFor, tokenizeFlags, applyFlag,
  COULD_NOT_APPLY, MISSING_PRIVATE_INPUTS_FLAG, couldNotApplyLine,
  companyProvenanceMatcher, parseClasses, parseDecodeDepth, finalizeReport, termDigest, configHome,
  selectTerms, peopleTerms, foldTermSource, redactorFor, escapeRegExp, baseName,
  loadPeople, loadSessionIndex, loadReview, loadProvenance, provenanceOf, isFixtureLike, unlistedFamily, matchText,
  readInput, gitleaksVersion, toolsRevisionOf, PolicyError, ScanError,
};
