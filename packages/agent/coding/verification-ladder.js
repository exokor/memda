'use strict';

/**
 * coding/verification-ladder.js — the verification ladder.
 *
 * Resolves what CAN verify a change, as a ladder of rungs (declared,
 * inferred, environment, user). Returns data only.
 *
 * THE HARNESS NEVER EXECUTES. This module is pure: it resolves and
 * returns, and runs no subprocess of any kind. No API that launches a
 * subprocess, and no reference to the command-running helper used
 * elsewhere in this codebase, may appear anywhere in this file.
 * A test greps this file for that, not just by inspection.
 *
 * Every rung also carries a `class`: one of 'observed',
 * 'declared', 'inferred', 'recalled', 'external' (see classifyRungClass()
 * below). `provenance` on a rung is, and always was, the PROOF object
 * ({exitCode, durationMs, at, workspaceRevision} | null) — the already-
 * ran-green evidence, not the class. coding/agents-md-bootstrap.js used
 * to name its class field `provenance` too, colliding with this
 * module's meaning; that fix renamed the bootstrap module's field to
 * `class`, so `provenance` now means exactly one thing repo-wide: proof of
 * execution, matching coding/agents-md-writer.js's `entry.provenance`.
 * `classMayResolveRung` is the single source of truth for permission —
 * only 'observed' and 'declared' may resolve a rung.
 */

const fs = require('node:fs');
const path = require('node:path');
const { detectVerificationHooks } = require('./project-verification');
const { extractVerificationEntries } = require('./instruction-service');

const MANIFEST_NAMES = ['package.json', 'Makefile', 'justfile'];
const SCRIPT_TARGET_NAMES = ['verify', 'test', 'lint'];
// Environment vs declared: a command that STARTS A LONG-RUNNING
// SYSTEM does not adjudicate a change — it produces something to test against.
// Misclassifying one as declared lets "bring up the dev server" satisfy the ladder
// and mask the fact that the project declares no actual verification.
//
// This is deliberately behaviour-shaped, not name-shaped. It previously read
// /\bbin\/dev\.sh\b/ — this repository's own dev script — which meant every
// other project's equivalent (`npm run dev`, `yarn serve`, `docker compose up`,
// `make serve`) was silently misfiled as a verification command. A rule that
// only works in the repo it was written in is not a rule.
//
// Residual heuristic, stated plainly: a `test:watch`-style script matches
// `--watch` and lands on the environment rung. That is the conservative direction — a watcher
// never terminates, so it cannot adjudicate a turn either way.
const ENVIRONMENT_COMMAND_RE = new RegExp([
  '(?:^|[\\s/:])dev(?:[\\s.:-]|$)',          // tools/dev.sh, npm run dev, dev:server
  '(?:^|[\\s/:])(?:serve|server|preview)\\b', // yarn serve, make server, vite preview
  '(?:^|[\\s/:])watch\\b|--watch\\b',         // watchers never terminate
  '\\bdocker\\s+compose\\s+up\\b',
  '\\bdocker-compose\\s+up\\b',
].join('|'), 'i');

// --- path safety -----------------------------------------------------------
// No exported "containedRegularFile"/"containedDirectory" helper exists
// elsewhere in the repo to import: the same check is duplicated, unexported,
// in coding/project-verification.js:189 and coding/goal/verification-planner.js:149.
// This module adds a third local copy for its OWN net-new path resolutions
// (manifests, declared cwd, config extensions), matching that
// repo convention rather than reaching into another module's private
// function. Where this module needs *filesystem-declared* commands
// (.memda/hooks/verify, .memda/config.json, config.verifyHooks, …) it reuses
// the existing, already-safety-checked `detectVerificationHooks` outright
// ("Keep as the explicit/root tier").

function isWithinRoot(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

/**
 * Resolves `candidate` to a physical path, throwing if a symlink (or the
 * lexical path itself) escapes `root`. Returns null (not an error) when the
 * path simply does not exist. Throws if it exists but is not the expected
 * kind (`isDirectory`).
 */
function containedPath(root, candidate, description, isDirectory) {
  const lexical = path.resolve(candidate);
  if (!isWithinRoot(root, lexical)) {
    throw new TypeError(`${description} escapes verification root: ${candidate}`);
  }
  try {
    fs.lstatSync(lexical);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  let physical;
  try {
    physical = fs.realpathSync(lexical);
  } catch {
    throw new TypeError(`${description} could not resolve to a ${isDirectory ? 'directory' : 'regular file'}`);
  }
  if (!isWithinRoot(root, physical)) {
    throw new TypeError(`${description} escapes verification root via symlink: ${candidate}`);
  }
  const stat = fs.statSync(physical);
  if (isDirectory ? !stat.isDirectory() : !stat.isFile()) {
    throw new TypeError(`${description} must be a ${isDirectory ? 'directory' : 'regular file'}`);
  }
  return physical;
}

function containedRegularFile(root, candidate, description) {
  return containedPath(root, candidate, description, false);
}

function containedDirectory(root, candidate, description) {
  return containedPath(root, candidate, description, true);
}

// --- small parsing helpers --------------------------------------------------

function usefulScript(value) {
  const script = String(value || '').trim();
  return Boolean(script) && !/no test specified/i.test(script);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * "known failures" comes from the free-text `**known failures**` field,
 * e.g. "13 (pre-existing baseline, see memda-test-suite-failure-baseline)" or
 * "none". We never invent a count: a leading integer is used verbatim; text
 * with no leading integer (including "none") is reported as count:0 with the
 * full original text preserved in `note`, so no information is dropped.
 */
function parseKnownFailures(raw) {
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const match = text.match(/^(\d+)\s*(.*)$/);
  if (match) {
    return { count: Number(match[1]), note: match[2] || text };
  }
  return { count: 0, note: text };
}

/**
 * The `**proven**` field is parsed into { provenExit, provenAt, rev }.
 * provenExit is raw text like "exit 0"; rev is raw text like "41" or a git
 * rev. We only fill exitCode/workspaceRevision when they parse as plain
 * integers — anything else (a git hash) stays null rather than being
 * fabricated into a number.
 */
function buildProvenance(entry) {
  if (entry.provenExit == null || !entry.provenAt) return null;
  const exitMatch = String(entry.provenExit).trim().match(/(\d+)\s*$/);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  const revText = entry.rev == null ? '' : String(entry.rev).trim();
  const workspaceRevision = /^\d+$/.test(revText) ? Number(revText) : null;
  return {
    exitCode,
    durationMs: null, // Never invented: the `takes` is an approximate ("~180s") free-text field
    at: entry.provenAt,
    workspaceRevision,
  };
}

// --- Provenance CLASS (see file header for the `class` vs `provenance`
// naming note). A class is a REQUIRED field; anything missing or
// unrecognised is treated as the most restrictive class, 'external', never
// the most permissive — the same absence-resolution rule: absence never becomes an assertion.
const PROVENANCE_CLASSES = new Set(['observed', 'declared', 'inferred', 'recalled', 'external']);

function normalizeProvenanceClass(value) {
  return PROVENANCE_CLASSES.has(value) ? value : 'external';
}

// Only 'observed' and 'declared' may resolve a verification rung
// ('declared' only after re-proof). 'inferred', 'recalled', and 'external'
// never may.
function classMayResolveRung(cls) {
  const normalized = normalizeProvenanceClass(cls);
  return normalized === 'observed' || normalized === 'declared';
}

/**
 * Derives a rung's class from its tier and (proof) provenance. A rung
 * carrying non-null `provenance` (the "proven" line: this harness — or a
 * prior one, recorded in the instruction file — saw it run) is 'observed'.
 * Otherwise the class follows from where the rung's command came from:
 * explicit/declared instruction text or repo config is 'declared'
 * (asserted, not yet re-proven this run); a manifest-inferred script is
 * 'inferred'. An unrecognised tier defaults to 'external' — never silently
 * upgraded to something permissive.
 */
function classifyRungClass(tier, provenance) {
  if (provenance) return 'observed';
  if (tier === 'R0' || tier === 'declared' || tier === 'explicit') return 'declared';
  if (tier === 'R1' || tier === 'inferred') return 'inferred';
  if (tier === 'R2' || tier === 'R3' || tier === 'environment' || tier === 'user') return 'declared';
  return normalizeProvenanceClass(undefined);
}

function makeRung({
  rung, tier, command, cwd, proves = null, expectedSeconds = null,
  knownFailures = null, source, provenance = null, stale = null,
}) {
  return {
    rung, tier, command, cwd, proves, expectedSeconds, knownFailures, source, provenance, stale,
    class: classifyRungClass(tier, provenance),
  };
}

// --- A declared command that CANNOT run is stale, not authoritative ----
//
// "Recorded commands are re-proven on use, and demoted on failure. A stale
// entry is never silently obeyed and never silently deleted."
//
// Measured gap this closes: an AGENTS.md declaring `npm run nonexistent-script`
// was promoted to the declared rung and ranked FIRST, above working commands — a stale file
// actively displacing working inference, which is the "a stale cache is worse
// than an empty one" failure exists to prevent. And a declaration naming a
// directory that does not exist was dropped in TOTAL SILENCE, making a broken
// instruction file indistinguishable from no instruction file at all — the
// absence-rendered-as-assertion, inside this module.
//
// These checks are STATIC ONLY. The purity rule above forbids the harness from executing an
// inferred or declared command on the model's behalf, so staleness is decided
// by reading the manifest, never by running anything.
const NPM_RUN_RE = /^npm\s+run\s+(?:--silent\s+)?([\w:@./-]+)/;
const NPM_LIFECYCLE_RE = /^npm\s+(test|start|build)\b/;

function declaredCommandStaleness(cwd, command) {
  const text = String(command || '').trim();
  // Strip a leading `cd <dir> &&` — the ladder has already resolved that dir
  // into `cwd`, so what matters here is the command that actually runs there.
  const effective = text.replace(/^cd\s+[^&]+&&\s*/, '').trim();

  let script = null;
  // `.match()`, never the other RegExp call form — this module's purity
  // gate greps its own source for execution-capable references, and that
  // form's literal text trips it. Same convention as the rest of the file.
  const runMatch = effective.match(NPM_RUN_RE);
  if (runMatch) script = runMatch[1];
  else {
    const lifecycle = effective.match(NPM_LIFECYCLE_RE);
    if (lifecycle) script = lifecycle[1];
  }
  if (!script) return null; // not an npm script form — nothing statically checkable

  const manifestPath = path.join(cwd, 'package.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch { /* expected: no readable manifest here. `npm test` may still be
      valid via a workspace root or a non-npm runner, so absence of a manifest
      is NOT proof of staleness — only a manifest that exists and lacks the
      script is. Stay silent rather than invent a failure. */
    return null;
  }
  const scripts = manifest && typeof manifest.scripts === 'object' ? manifest.scripts : {};
  if (Object.prototype.hasOwnProperty.call(scripts, script)) return null;
  // `npm test` is still meaningful without a `test` script only in the sense
  // that npm errors out — that is not verification.
  return { at: null, error: `package.json at ${manifestPath} declares no "${script}" script` };
}

// --- declared (instruction extraction + filesystem/config explicit) ---

function resolveDeclaredRungs(root, changedFiles, instructionService, logger) {
  const rungs = [];
  const dropped = []; // broken declarations, reported — never silently discarded
  const seen = new Set(); // dedupe by command\0cwd, nearest-first wins

  for (const changedFile of changedFiles) {
    let discovered;
    try {
      discovered = instructionService.discoverForFile(changedFile, root, {});
    } catch {
      continue;
    }
    for (const instruction of discovered.instructions || []) {
      const entries = extractVerificationEntries(instruction, { logger });
      const instructionDir = path.dirname(instruction.path);
      for (const entry of entries) {
        let cwd;
        try {
          if (entry.cwd) {
            cwd = containedDirectory(root, path.join(root, entry.cwd), `verification cwd from ${entry.source}`);
          } else {
            cwd = containedDirectory(root, instructionDir, `verification cwd from ${entry.source}`);
          }
        } catch (err) {
          // Escaping root is a containment violation, not mere breakage — drop
          // it, but SAY SO. Silence here made a malicious or broken path look
          // identical to a repo that simply declares nothing.
          dropped.push({ source: entry.source, command: entry.command, why: `cwd escapes the project root (${err?.message || 'unresolved'})` });
          continue;
        }
        if (!cwd) {
          // The declaration names a directory that is not on disk. The
          // instruction file is broken and the user needs to know; reporting it
          // is the whole point, because inference will otherwise silently take
          // over and the stale declaration will never be noticed or repaired.
          dropped.push({ source: entry.source, command: entry.command, why: `declared cwd "${entry.cwd || path.relative(root, instructionDir) || '.'}" does not exist` });
          continue;
        }

        const key = `${entry.command}\0${cwd}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const isDevInstance = ENVIRONMENT_COMMAND_RE.test(entry.command);
        rungs.push(makeRung({
          rung: isDevInstance ? 'R2' : 'R0',
          tier: isDevInstance ? 'environment' : 'declared',
          command: entry.command,
          cwd,
          proves: entry.proves || null,
          expectedSeconds: null, // The `takes` is approximate free text; never parsed into a number
          knownFailures: parseKnownFailures(entry.knownFailures),
          source: entry.source,
          provenance: buildProvenance(entry),
          // Statically demoted when the manifest proves the command
          // cannot run. Never executed to find out.
          stale: declaredCommandStaleness(cwd, entry.command),
        }));
      }
    }
  }
  if (logger?.warn) {
    for (const d of dropped) {
      logger.warn(`[verification-ladder] ignoring a declared verification command from ${d.source}: ${d.why} — \`${d.command}\``);
    }
    // The demotion must be visible too: "marked stale with the observed
    // error". A silently demoted command is still a broken instruction file
    // nobody will ever fix.
    for (const r of rungs) {
      if (r.stale) {
        logger.warn(`[verification-ladder] declared verification command from ${r.source} is stale: ${r.stale.error} — \`${r.command}\``);
      }
    }
  }
  // A stale declaration must never outrank a command that can actually run.
  // Order is the contract here: consumers read rungs[0] as "the one to use".
  rungs.sort((a, b) => Number(Boolean(a.stale)) - Number(Boolean(b.stale)));
  return rungs;
}

function normalizeExplicitCommand(entry) {
  if (typeof entry === 'string') return { command: entry, cwd: null };
  if (entry && typeof entry === 'object') {
    const command = entry.command;
    const cwd = entry.cwd || entry.cwdHint || null;
    if (typeof command === 'string' && command) return { command, cwd };
  }
  return null;
}

function resolveExplicitRungs(root, config) {
  const rungs = [];
  const seen = new Set();

  const push = (rung, tier, normalized, source) => {
    if (!normalized) return;
    let cwd = root;
    if (normalized.cwd) {
      try {
        cwd = containedDirectory(root, path.resolve(root, normalized.cwd), `${source} cwd`) || root;
      } catch {
        return; // escaping/unresolvable cwd — drop this declared command rather than crash
      }
    }
    const key = `${normalized.command}\0${cwd}`;
    if (seen.has(key)) return;
    seen.add(key);
    rungs.push(makeRung({ rung, tier, command: normalized.command, cwd, source }));
  };

  for (const raw of config.explicitVerificationCommands || []) {
    push('R0', 'explicit', normalizeExplicitCommand(raw), 'config:explicitVerificationCommands');
  }
  for (const raw of config.environmentVerificationCommands || []) {
    push('R2', 'environment', normalizeExplicitCommand(raw), 'config:environmentVerificationCommands');
  }
  for (const raw of config.userVerificationCommands || []) {
    push('R3', 'user', normalizeExplicitCommand(raw), 'config:userVerificationCommands');
  }

  // Reuse the existing, already safety-checked filesystem declarations
  // (.memda/hooks/verify[.sh], .memda/config.json, config.verifyHooks/…).
  // This is the "R0-explicit/root tier"; the package.json-inferred
  // arm of detectVerificationHooks is deliberately excluded here — the inferred tier below
  // supplies inference, and this filter is the exact one repositoryPolicyHooks
  // pins at coding/goal/verification-planner.js:512-516.
  let filesystemHooks = [];
  try {
    filesystemHooks = detectVerificationHooks(root, config).filter((hook) => hook.source !== 'package.json');
  } catch {
    filesystemHooks = [];
  }
  for (const hook of filesystemHooks) {
    push('R0', 'explicit', { command: hook.command, cwd: null }, hook.source);
  }

  // .memda/config.json may additionally declare environment / user
  // steps — keys detectVerificationHooks does not read.
  for (const relative of ['.memda/config.json']) {
    let sourcePath;
    try {
      sourcePath = containedRegularFile(root, path.join(root, relative), `verification config ${relative}`);
    } catch {
      continue;
    }
    if (!sourcePath) continue;
    const projectConfig = readJson(sourcePath);
    const environment = projectConfig?.verification?.environment;
    const user = projectConfig?.verification?.user;
    if (Array.isArray(environment)) {
      for (const raw of environment) push('R2', 'environment', normalizeExplicitCommand(raw), relative);
    }
    if (Array.isArray(user)) {
      for (const raw of user) push('R3', 'user', normalizeExplicitCommand(raw), relative);
    }
  }

  return rungs;
}

// --- inferred (nearest package.json/Makefile/justfile, root-bounded) ---

function findMakeLikeTargets(content) {
  const found = new Set();
  for (const line of content.split('\n')) {
    const match = line.match(/^([A-Za-z_][\w.-]*)\s*:(?!=)/);
    if (match && SCRIPT_TARGET_NAMES.includes(match[1])) found.add(match[1]);
  }
  return found;
}

function manifestHooksAt(root, dir) {
  const packagePath = containedRegularFile(root, path.join(dir, 'package.json'), `manifest ${path.join(dir, 'package.json')}`);
  if (packagePath) {
    const packageJson = readJson(packagePath);
    const scripts = packageJson?.scripts || {};
    if (usefulScript(scripts.verify)) {
      return [{ command: 'npm run --silent verify', source: 'package.json' }];
    }
    return SCRIPT_TARGET_NAMES
      .filter((name) => name !== 'verify' && usefulScript(scripts[name]))
      .map((name) => ({ command: `npm run --silent ${name}`, source: 'package.json' }));
  }

  const makefilePath = containedRegularFile(root, path.join(dir, 'Makefile'), `manifest ${path.join(dir, 'Makefile')}`);
  if (makefilePath) {
    const targets = findMakeLikeTargets(fs.readFileSync(makefilePath, 'utf8'));
    if (targets.has('verify')) return [{ command: 'make verify', source: 'Makefile' }];
    return SCRIPT_TARGET_NAMES.filter((name) => name !== 'verify' && targets.has(name))
      .map((name) => ({ command: `make ${name}`, source: 'Makefile' }));
  }

  const justfilePath = containedRegularFile(root, path.join(dir, 'justfile'), `manifest ${path.join(dir, 'justfile')}`);
  if (justfilePath) {
    const recipes = findMakeLikeTargets(fs.readFileSync(justfilePath, 'utf8'));
    if (recipes.has('verify')) return [{ command: 'just verify', source: 'justfile' }];
    return SCRIPT_TARGET_NAMES.filter((name) => name !== 'verify' && recipes.has(name))
      .map((name) => ({ command: `just ${name}`, source: 'justfile' }));
  }

  return null; // no manifest at all in this directory — caller should keep walking up
}

/**
 * Walks changedFile's directory up to (and including) root, never above,
 * and stops at the FIRST directory containing package.json, Makefile, or
 * justfile (in that preference order). Does not keep walking past a
 * manifest that exists but has no useful test/lint/verify target — the
 * nearest manifest wins, whether or not it is actionable.
 */
function realpathBestEffort(candidate) {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return null; // does not exist yet — caller falls back to the lexical path
  }
}

/**
 * Resolves changedFile to an absolute, symlink-resolved path so it can be
 * compared against `root` (itself already realpath'd by the caller) without
 * false containment mismatches from e.g. macOS's /var -> /private/var.
 * Walks up to the nearest existing ancestor when the file itself doesn't
 * exist on disk yet.
 */
function physicalChangedFile(root, changedFile) {
  const lexical = path.isAbsolute(changedFile) ? changedFile : path.resolve(root, changedFile);
  let cursor = lexical;
  const missing = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return lexical; // nothing on disk at all — best effort, lexical
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
  const physicalAncestor = realpathBestEffort(cursor);
  if (!physicalAncestor) return lexical;
  return missing.length ? path.join(physicalAncestor, ...missing) : physicalAncestor;
}

function nearestManifestDir(root, changedFile) {
  const absolute = physicalChangedFile(root, changedFile);
  if (!isWithinRoot(root, absolute) && absolute !== root) return null;
  let dir = fs.existsSync(absolute) && fs.statSync(absolute).isDirectory() ? absolute : path.dirname(absolute);
  while (isWithinRoot(root, dir) || dir === root) {
    for (const name of MANIFEST_NAMES) {
      const candidate = path.join(dir, name);
      // Deliberately NOT try/caught here: a manifest that resolves outside
      // root via a symlink must THROW, not be silently treated as
      // absent. Plain absence (ENOENT) already returns null from
      // containedRegularFile without throwing.
      const resolved = containedRegularFile(root, candidate, `manifest ${candidate}`);
      if (resolved) return dir;
    }
    if (dir === root) break;
    dir = path.dirname(dir);
  }
  return null;
}

function resolveInferredRungs(root, changedFiles) {
  const rungs = [];
  const seenDirs = new Set();
  const dirsByDepth = [];

  for (const changedFile of changedFiles) {
    const dir = nearestManifestDir(root, changedFile);
    if (!dir || seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    dirsByDepth.push(dir);
  }

  // Narrowest first: deeper (more specific) directories before
  // shallower ones; stable alphabetical order within the same depth.
  dirsByDepth.sort((left, right) => {
    const depthDiff = right.split(path.sep).length - left.split(path.sep).length;
    return depthDiff !== 0 ? depthDiff : left.localeCompare(right);
  });

  for (const dir of dirsByDepth) {
    const hooks = manifestHooksAt(root, dir);
    if (!hooks || hooks.length === 0) continue;
    for (const hook of hooks) {
      rungs.push(makeRung({
        rung: 'R1',
        tier: 'inferred',
        command: hook.command,
        cwd: dir,
        source: hook.source,
      }));
    }
  }
  return rungs;
}

// --- entry point -------------------------------------------------------------

/**
 * @param {object} o
 * @param {string} o.root               absolute project root; NOTHING is resolved above it
 * @param {string[]} o.changedFiles     repo-relative or absolute
 * @param {object} o.instructionService the existing InstructionService instance
 * @param {object} [o.config={}]
 * @returns {{
 *   rungs: Array<object>,
 *   resolvedFrom: 'declared'|'inferred'|'none',
 *   packageRoots: string[]
 * }}
 */
function resolveVerificationLadder({ root, changedFiles, instructionService, config = {} } = {}) {
  if (typeof root !== 'string' || !root) throw new TypeError('resolveVerificationLadder requires an absolute root');
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  if (!fs.statSync(resolvedRoot).isDirectory()) throw new TypeError('resolveVerificationLadder root must be a directory');
  if (!instructionService || typeof instructionService.discoverForFile !== 'function') {
    throw new TypeError('resolveVerificationLadder requires an instructionService');
  }
  // Resolve every changed file against `root` BEFORE anything consumes it.
  // The doc says changedFiles may be "repo-relative or absolute", and a
  // relative path handed to instructionService.discoverForFile() resolves
  // against process.cwd() — which in production is the Memda server's own
  // directory, never the session's workspace. The declared tier therefore found no
  // instruction file at all in a live run, and the harness reported "no
  // verification command was found" while the model was simultaneously
  // quoting the commands out of the very CLAUDE.md the ladder had missed.
  // It only looked correct in ad-hoc testing, where cwd happened to line up.
  const files = (Array.isArray(changedFiles) ? changedFiles : [])
    .filter(Boolean)
    .map((file) => (path.isAbsolute(file) ? file : path.resolve(resolvedRoot, file)))
    .sort();
  const logger = config.logger || null;

  const explicitRungs = resolveExplicitRungs(resolvedRoot, config);
  const declaredRungs = resolveDeclaredRungs(resolvedRoot, files, instructionService, logger);
  const inferredRungs = resolveInferredRungs(resolvedRoot, files);

  const r0 = [...explicitRungs.filter((r) => r.rung === 'R0'), ...declaredRungs.filter((r) => r.rung === 'R0')];
  const r1 = inferredRungs;
  const r2 = [...explicitRungs.filter((r) => r.rung === 'R2'), ...declaredRungs.filter((r) => r.rung === 'R2')];
  const r3 = explicitRungs.filter((r) => r.rung === 'R3');

  // A stale declared rung sorts after working rungs and must not displace inference in
  // the overall ordering either — otherwise a broken AGENTS.md still presents
  // itself as the thing to run.
  const r0Usable = r0.filter((r) => !r.stale);
  const r0Stale = r0.filter((r) => r.stale);
  const rungs = [...r0Usable, ...r1, ...r2, ...r3, ...r0Stale];

  // "declared" is a claim that a declaration RESOLVED. A declaration that
  // cannot run has not resolved anything, so it must not be reported as the
  // source — that would be the stale-cache lie one level up.
  const resolvedFrom = r0Usable.length > 0 ? 'declared' : (r1.length > 0 ? 'inferred' : (r0Stale.length > 0 ? 'stale' : 'none'));
  const packageRoots = [...new Set(rungs.map((r) => r.cwd))].sort();

  return { rungs, resolvedFrom, packageRoots };
}

module.exports = {
  resolveVerificationLadder,
  PROVENANCE_CLASSES,
  normalizeProvenanceClass,
  classMayResolveRung,
};
