'use strict';

/**
 * coding/agents-md-bootstrap.js — the verification ladder's AGENTS.md bootstrap.
 *
 * Derives AGENTS.md bootstrap CANDIDATES for a package the agent actually
 * worked in, when R0 resolved no verification declaration for that package
 * (see coding/verification-ladder.js). This module produces candidates
 * only — it writes nothing, and proves nothing.
 *
 * READ-ONLY. This module launches no subprocess of any kind: no API
 * that starts a child OS process, and no reference to the command-running
 * helper used elsewhere in this codebase, may appear anywhere in this file.
 * A test greps this file for that, not just by inspection. Proving a
 * candidate is left to later work.
 *
 * Candidates target AGENTS.md only. This module reads CLAUDE.md,
 * CONTEXT.md, and other instruction-like files as SOURCES to learn from and
 * cite, but never proposes writing to them.
 *
 * Every candidate carries a `class` field: 'observed' (this repo's
 * own run journal saw the command exit 0), 'declared' (an existing
 * instruction-like file states it), 'inferred' (a manifest/lint config
 * implies it — "a manifest script is only a claim"), 'recalled' (free-text
 * memory prose that names a command but does not itself prove it ran), or
 * 'external' (CI/README — observed in some OTHER environment, or otherwise
 * unclassified). Only 'observed' and 'declared' may resolve a verification
 * rung; 'recalled' must still be proven separately. `classMayResolveRung`
 * below is the single source of truth for that permission — never inline
 * the `class === 'observed' || class === 'declared'` check elsewhere.
 *
 * Naming note — this module used to name that field `provenance`,
 * colliding with coding/verification-ladder.js's *different* meaning of
 * `provenance` (an execution-proof object: {exitCode, durationMs, at,
 * workspaceRevision}). Renamed to `class` here so `provenance` means exactly
 * one thing repo-wide: "proof this actually ran", matching
 * coding/agents-md-writer.js's `entry.provenance`. The taxonomy value
 * itself now lives at `candidate.class`; `candidate.source` remains the
 * plain citation string it always was (e.g. "CLAUDE.md:41"). Code that
 * turns a candidate into a writer `entry` maps `candidate.class` ->
 * `entry.source.class` and `candidate.source` -> `entry.source.cite`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { extractVerificationEntries } = require('./instruction-service');

// --- Read order. First file that ANSWERS "how do I verify this?" wins.
// AGENTS.md is included here even though it is also the write target: an
// EXISTING AGENTS.md that already declares verification means "never
// overwrite" applies and this module must produce zero candidates.
const INSTRUCTION_LEARN_ORDER = [
  { kind: 'agents-md', names: ['AGENTS.md'] },
  { kind: 'claude-md', names: ['CLAUDE.md'] },
  { kind: 'context-md', names: ['CONTEXT.md'] },
  { kind: 'copilot', names: [path.join('.github', 'copilot-instructions.md')] },
  { kind: 'cursor', names: ['.cursorrules', path.join('.cursor', 'rules')] },
  { kind: 'contributing', names: ['CONTRIBUTING.md'] },
  { kind: 'readme', names: ['README.md'] },
];

// --- Descending evidence of having run green, when NOTHING exists ----
const CI_FILE_GLOBS = [
  { dir: path.join('.github', 'workflows'), match: (name) => /\.ya?ml$/i.test(name) },
];
const CI_SINGLE_FILES = ['.gitlab-ci.yml', 'Jenkinsfile'];
const MANIFEST_TEST_TARGETS = ['verify', 'test', 'lint'];

// Allowlist of leading runner tokens for the laxer heuristics (CI/README
// scans). Deliberately a small, independent copy — see the identical
// convention/rationale documented at coding/verification-ladder.js:26-36 and
// coding/instruction-service.js:697-705 for why this repo duplicates small
// safety/plausibility filters locally rather than importing an unexported
// helper from a sibling module.
const RUNNER_TOKENS = new Set([
  'npm', 'npx', 'yarn', 'pnpm', 'node', 'bash', 'sh', 'make', 'just', 'cargo',
  'go', 'pytest', 'python', 'python3', 'ruby', 'rake', 'mvn', 'gradle',
  'dotnet', 'swift', 'deno', 'bun',
]);
const LEADING_TOKEN_RE = /^([A-Za-z][A-Za-z0-9_-]*)/;
const CD_PREFIX_RE = /^cd\s+\S+\s*&&\s*\S/;
// A truncation/garble marker used throughout this codebase's own text
// compaction (see coding/project-memory.js compactText). A command carrying
// this marker is not the string that was actually executed and must never
// become a recorded candidate.
const TRUNCATION_MARKER_RE = /[…]|\.\.\.$/;

// --- Provenance CLASS (not the proof object — see naming note
// in the file header). A class is a REQUIRED field; anything missing or
// unrecognised is treated as the most restrictive class, 'external', never
// the most permissive — the same absence-resolution rule: absence never becomes an assertion.
const PROVENANCE_CLASSES = new Set(['observed', 'declared', 'inferred', 'recalled', 'external']);

function normalizeProvenanceClass(value) {
  return PROVENANCE_CLASSES.has(value) ? value : 'external';
}

// Only 'observed' and 'declared' may resolve a verification rung
// ('declared' only after re-proof, which this read-only module cannot do
// itself). 'inferred', 'recalled', and 'external' never may.
function classMayResolveRung(cls) {
  const normalized = normalizeProvenanceClass(cls);
  return normalized === 'observed' || normalized === 'declared';
}

function isPlausibleCommand(candidate) {
  const trimmed = String(candidate || '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('-') || trimmed.startsWith('/*') || trimmed.startsWith('//')) return false;
  if (CD_PREFIX_RE.test(trimmed)) return true;
  const match = trimmed.match(LEADING_TOKEN_RE);
  return Boolean(match && RUNNER_TOKENS.has(match[1]));
}

function isUsableCommandString(value) {
  const trimmed = String(value == null ? '' : value).trim();
  if (!trimmed) return false;
  if (TRUNCATION_MARKER_RE.test(trimmed)) return false;
  // Control characters (other than plain whitespace) indicate a garbled
  // read, not a real command line.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(trimmed)) return false;
  return true;
}

// --- path safety -------------------------------------------------------------
// A fourth local copy of the same contained-path check duplicated at
// coding/verification-ladder.js:26-40, coding/project-verification.js:189,
// and coding/goal/verification-planner.js:149 — this module's own net-new
// path resolutions (nearest instruction-like file, manifest/CI/lint/README
// reads under packageRoot/root) get the same treatment, per that documented
// repo convention.

function isWithinRoot(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

function containedPath(root, candidate, isDirectory) {
  const lexical = path.resolve(candidate);
  if (!isWithinRoot(root, lexical)) return null;
  let stat;
  try {
    stat = fs.lstatSync(lexical);
  } catch {
    return null;
  }
  let physical;
  try {
    physical = fs.realpathSync(lexical);
  } catch {
    return null;
  }
  if (!isWithinRoot(root, physical)) return null;
  let resolvedStat;
  try {
    resolvedStat = fs.statSync(physical);
  } catch {
    return null;
  }
  if (isDirectory ? !resolvedStat.isDirectory() : !resolvedStat.isFile()) return null;
  void stat;
  return physical;
}

function containedFile(root, candidate) {
  return containedPath(root, candidate, false);
}

function containedDir(root, candidate) {
  return containedPath(root, candidate, true);
}

function readFileBounded(filePath, maxBytes = 512 * 1024) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const fd = fs.openSync(filePath, 'r');
    try {
      const size = Math.min(stat.size, maxBytes);
      const buffer = Buffer.allocUnsafe(size);
      fs.readSync(fd, buffer, 0, size, 0);
      return buffer.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

// --- shared plumbing -----------------------------------------------------

function ancestorsNearestFirst(root, packageRoot) {
  const dirs = [];
  let dir = packageRoot;
  while (isWithinRoot(root, dir) || dir === root) {
    dirs.push(dir);
    if (dir === root) break;
    dir = path.dirname(dir);
  }
  return dirs;
}

function relDisplay(root, target) {
  const rel = path.relative(root, target);
  return rel === '' ? '.' : rel;
}

function defaultWhen(root, packageRoot) {
  return `Any change under ${relDisplay(root, packageRoot)}/`;
}

function makeCandidate({
  when, command, cwd, proves = null, expectedSeconds = null,
  knownFailures = null, class: cls, source,
}) {
  // A candidate without a class is treated as 'external' — never the
  // most permissive class — and therefore cannot resolve a rung.
  return { when, command, cwd, proves, expectedSeconds, knownFailures, class: normalizeProvenanceClass(cls), source };
}

// --- Learn from existing instruction-like files, cite, don't paraphrase

function candidatesFromEntries(entries, root, packageRoot, fileDir, cls) {
  const out = [];
  for (const entry of entries) {
    let cwd = fileDir;
    if (entry.cwd) {
      const resolved = containedDir(root, path.join(fileDir, entry.cwd));
      if (resolved) cwd = resolved;
    }
    out.push(makeCandidate({
      when: entry.when || defaultWhen(root, packageRoot),
      command: entry.command,
      cwd,
      proves: entry.proves || null,
      knownFailures: parseKnownFailures(entry.knownFailures),
      class: cls,
      source: entry.source,
    }));
  }
  return out;
}

function parseKnownFailures(raw) {
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const match = text.match(/^(\d+)\s*(.*)$/);
  if (match) return { count: Number(match[1]), note: match[2] || text };
  return { count: 0, note: text };
}

function readCursorRules(root, dir) {
  const single = containedFile(root, path.join(dir, '.cursorrules'));
  if (single) {
    const content = readFileBounded(single);
    if (content != null) return { path: single, content };
  }
  const rulesDir = containedDir(root, path.join(dir, '.cursor', 'rules'));
  if (!rulesDir) return null;
  let entries;
  try {
    entries = fs.readdirSync(rulesDir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort()
      .slice(0, 20);
  } catch {
    return null;
  }
  const parts = [];
  for (const name of entries) {
    const filePath = containedFile(root, path.join(rulesDir, name));
    if (!filePath) continue;
    const content = readFileBounded(filePath);
    if (content != null) parts.push(content);
  }
  if (!parts.length) return null;
  return { path: rulesDir, content: parts.join('\n\n') };
}

function learnFromExisting(root, packageRoot) {
  const dirs = ancestorsNearestFirst(root, packageRoot);

  for (const kind of INSTRUCTION_LEARN_ORDER) {
    for (const dir of dirs) {
      let instruction = null;

      if (kind.kind === 'cursor') {
        instruction = readCursorRules(root, dir);
      } else {
        for (const name of kind.names) {
          const filePath = containedFile(root, path.join(dir, name));
          if (!filePath) continue;
          const content = readFileBounded(filePath);
          if (content == null) continue;
          instruction = { path: filePath, content };
          break;
        }
      }

      if (!instruction) continue;

      const entries = extractVerificationEntries(instruction, { logger: null });
      if (kind.kind === 'agents-md') {
        if (entries.length > 0) {
          // Already declares verification: never overwrite.
          return { stop: true, reason: 'agents-md-declares', candidates: [] };
        }
        // Exists but silent on verification — keep walking the read order.
        continue;
      }
      if (entries.length === 0) continue;

      return {
        stop: true,
        reason: `learned-from-${kind.kind}`,
        candidates: candidatesFromEntries(entries, root, packageRoot, path.dirname(instruction.path), 'declared'),
      };
    }
  }
  return { stop: false, reason: 'nothing-existing-answered', candidates: [] };
}

// --- Rank 1: Memda's own project memory --------------------------------
// The API this calls is the same one coding/project-memory.js:158
// (`loadProjectMemory`) uses to reach the brain: `client.getProjectJournalMemories`.
// We call it directly (not through loadProjectMemory) because that function's
// job is to render a redacted PROSE block for the prompt; we need the raw
// rows' structured `metadata.testEvidence` (`{command, pass}`) to tell a
// PROVEN-green command apart from mere narrative.
async function rankMemoryObserved(root, packageRoot, {
  projectMemoryClient, repoKey, recentLimit = 5, readTimeoutMs = 750,
} = {}) {
  if (!projectMemoryClient || typeof projectMemoryClient.getProjectJournalMemories !== 'function' || !repoKey) {
    return [];
  }
  let rows;
  try {
    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('project-memory read timed out')), readTimeoutMs);
    });
    const result = await Promise.race([
      Promise.resolve(projectMemoryClient.getProjectJournalMemories(repoKey, { recentLimit }, { timeoutMs: readTimeoutMs })),
      timeout,
    ]);
    rows = Array.isArray(result) ? result : result?.rows;
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];

  const out = [];
  for (const row of rows) {
    if (!row || row.memory_type !== 'coding_journal' || row.archived_at != null) continue;
    if (String(row.source_channel || '') !== repoKey) continue;
    let metadata;
    try {
      metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
    } catch {
      continue; // An unparseable metadata row is a garbled row — drop it, don't guess.
    }
    const testEvidence = Array.isArray(metadata.testEvidence) ? metadata.testEvidence : [];
    for (const evidence of testEvidence) {
      if (!evidence || typeof evidence !== 'object') continue;
      if (evidence.pass !== true) continue; // only proven-green entries qualify for rank 1
      // The recorded string must be the one actually executed, not the
      // remembered text — reject anything that looks truncated or garbled.
      if (!isUsableCommandString(evidence.command)) continue;
      out.push(makeCandidate({
        when: defaultWhen(root, packageRoot),
        command: String(evidence.command).trim(),
        cwd: packageRoot,
        proves: evidence.summary || evidence.detail || null,
        class: 'observed',
        source: `memory:${metadata.sessionId || row.subject || 'unknown'}:${metadata.runId || row.source_id || 'unknown'}`,
      }));
    }
  }
  return out;
}

// --- Rank 2: CI workflow files -----------------------------------------

function extractRunLines(content) {
  const commands = [];
  for (const line of content.split('\n')) {
    const match = line.match(/^\s*(?:-\s*)?run:\s*(.+?)\s*$/);
    if (!match) continue;
    let command = match[1].trim();
    command = command.replace(/^["']|["']$/g, '');
    if (isPlausibleCommand(command)) commands.push(command);
  }
  return commands;
}

function rankCiObserved(root, packageRoot) {
  const out = [];
  const dirs = ancestorsNearestFirst(root, packageRoot);
  const seenFiles = new Set();

  for (const dir of dirs) {
    for (const glob of CI_FILE_GLOBS) {
      const workflowDir = containedDir(root, path.join(dir, glob.dir));
      if (!workflowDir) continue;
      let entries;
      try {
        entries = fs.readdirSync(workflowDir, { withFileTypes: true })
          .filter((e) => e.isFile() && glob.match(e.name))
          .map((e) => e.name)
          .sort();
      } catch {
        continue;
      }
      for (const name of entries) {
        const filePath = containedFile(root, path.join(workflowDir, name));
        if (!filePath || seenFiles.has(filePath)) continue;
        seenFiles.add(filePath);
        const content = readFileBounded(filePath);
        if (content == null) continue;
        for (const command of extractRunLines(content)) {
          out.push(makeCandidate({
            when: defaultWhen(root, packageRoot),
            command,
            cwd: packageRoot,
            class: 'external',
            source: relDisplay(root, filePath),
          }));
        }
      }
    }
    for (const name of CI_SINGLE_FILES) {
      const filePath = containedFile(root, path.join(dir, name));
      if (!filePath || seenFiles.has(filePath)) continue;
      seenFiles.add(filePath);
      const content = readFileBounded(filePath);
      if (content == null) continue;
      for (const command of extractRunLines(content)) {
        out.push(makeCandidate({
          when: defaultWhen(root, packageRoot),
          command,
          cwd: packageRoot,
          class: 'external',
          source: relDisplay(root, filePath),
        }));
      }
    }
  }
  return out;
}

// --- Rank 3: manifests — "a manifest script is only a claim" -----------

function findMakeLikeTargets(content) {
  const found = new Set();
  for (const line of content.split('\n')) {
    const match = line.match(/^([A-Za-z_][\w.-]*)\s*:(?!=)/);
    if (match && MANIFEST_TEST_TARGETS.includes(match[1])) found.add(match[1]);
  }
  return found;
}

function rankManifestClaimed(root, packageRoot) {
  const dir = packageRoot;
  const out = [];

  const packagePath = containedFile(root, path.join(dir, 'package.json'));
  if (packagePath) {
    const content = readFileBounded(packagePath);
    let scripts = {};
    try {
      scripts = JSON.parse(content || '{}')?.scripts || {};
    } catch { scripts = {}; }
    const useful = (v) => Boolean(String(v || '').trim()) && !/no test specified/i.test(String(v));
    const targets = useful(scripts.verify) ? ['verify'] : MANIFEST_TEST_TARGETS.filter((n) => n !== 'verify' && useful(scripts[n]));
    for (const name of targets) {
      out.push(makeCandidate({
        when: defaultWhen(root, packageRoot),
        command: `npm run --silent ${name}`,
        cwd: dir,
        class: 'inferred',
        source: relDisplay(root, packagePath),
      }));
    }
    if (out.length) return out;
  }

  const makefilePath = containedFile(root, path.join(dir, 'Makefile'));
  if (makefilePath) {
    const content = readFileBounded(makefilePath) || '';
    const targets = findMakeLikeTargets(content);
    const chosen = targets.has('verify') ? ['verify'] : MANIFEST_TEST_TARGETS.filter((n) => n !== 'verify' && targets.has(n));
    for (const name of chosen) {
      out.push(makeCandidate({
        when: defaultWhen(root, packageRoot),
        command: `make ${name}`,
        cwd: dir,
        class: 'inferred',
        source: relDisplay(root, makefilePath),
      }));
    }
    if (out.length) return out;
  }

  const justfilePath = containedFile(root, path.join(dir, 'justfile'));
  if (justfilePath) {
    const content = readFileBounded(justfilePath) || '';
    const targets = findMakeLikeTargets(content);
    const chosen = targets.has('verify') ? ['verify'] : MANIFEST_TEST_TARGETS.filter((n) => n !== 'verify' && targets.has(n));
    for (const name of chosen) {
      out.push(makeCandidate({
        when: defaultWhen(root, packageRoot),
        command: `just ${name}`,
        cwd: dir,
        class: 'inferred',
        source: relDisplay(root, justfilePath),
      }));
    }
    if (out.length) return out;
  }

  if (containedFile(root, path.join(dir, 'pyproject.toml'))) {
    out.push(makeCandidate({
      when: defaultWhen(root, packageRoot), command: 'pytest', cwd: dir,
      class: 'inferred', source: relDisplay(root, path.join(dir, 'pyproject.toml')),
    }));
    return out;
  }
  if (containedFile(root, path.join(dir, 'Cargo.toml'))) {
    out.push(makeCandidate({
      when: defaultWhen(root, packageRoot), command: 'cargo test', cwd: dir,
      class: 'inferred', source: relDisplay(root, path.join(dir, 'Cargo.toml')),
    }));
    return out;
  }
  if (containedFile(root, path.join(dir, 'go.mod'))) {
    out.push(makeCandidate({
      when: defaultWhen(root, packageRoot), command: 'go test ./...', cwd: dir,
      class: 'inferred', source: relDisplay(root, path.join(dir, 'go.mod')),
    }));
    return out;
  }

  return out;
}

// --- Rank 4: lint/format configs ----------------------------------------

const LINT_CONFIGS = [
  { names: ['.eslintrc', '.eslintrc.json', '.eslintrc.js', '.eslintrc.cjs', 'eslint.config.js'], command: 'npx eslint .' },
  { names: ['.prettierrc', '.prettierrc.json', '.prettierrc.js', 'prettier.config.js'], command: 'npx prettier --check .' },
  { names: ['ruff.toml', '.ruff.toml'], command: 'ruff check .' },
  { names: ['.flake8'], command: 'flake8' },
];

function rankLintConfigured(root, packageRoot) {
  const out = [];
  for (const config of LINT_CONFIGS) {
    for (const name of config.names) {
      const filePath = containedFile(root, path.join(packageRoot, name));
      if (!filePath) continue;
      out.push(makeCandidate({
        when: defaultWhen(root, packageRoot),
        command: config.command,
        cwd: packageRoot,
        class: 'inferred',
        source: relDisplay(root, filePath),
      }));
      break;
    }
  }
  return out;
}

// --- Rank 5: README.md, laxer than the "Testing" heading scan ------

function rankReadmeMentioned(root, packageRoot) {
  const readmePath = containedFile(root, path.join(packageRoot, 'README.md'));
  if (!readmePath) return [];
  const content = readFileBounded(readmePath);
  if (content == null) return [];
  const out = [];
  const lines = content.split('\n');
  let inFence = false;
  let fenceStartLine = 0;
  let fenceLines = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {
      if (!inFence) {
        inFence = true;
        fenceStartLine = i + 1;
        fenceLines = [];
      } else {
        inFence = false;
        const command = fenceLines.join('\n').trim();
        if (command && isPlausibleCommand(command)) {
          out.push(makeCandidate({
            when: defaultWhen(root, packageRoot),
            command,
            cwd: packageRoot,
            class: 'external',
            source: `${relDisplay(root, readmePath)}:${fenceStartLine}`,
          }));
        }
      }
      continue;
    }
    if (inFence) fenceLines.push(line);
  }
  return out;
}

async function deriveByEvidence(root, packageRoot, memoryOptions) {
  const ranked = await rankMemoryObserved(root, packageRoot, memoryOptions);
  if (ranked.length) return ranked;

  const ci = rankCiObserved(root, packageRoot);
  if (ci.length) return ci;

  const manifest = rankManifestClaimed(root, packageRoot);
  if (manifest.length) return manifest;

  const lint = rankLintConfigured(root, packageRoot);
  if (lint.length) return lint;

  return rankReadmeMentioned(root, packageRoot);
}

// --- The trigger guard (defensive; the caller decides "actually worked
// in", this module only refuses to fire when the root rung is already resolved) ------

function packageAlreadyDeclared(rungs, packageRoot) {
  return (Array.isArray(rungs) ? rungs : []).some((r) => r?.rung === 'R0' && r?.cwd === packageRoot);
}

/**
 * @param {object} o
 * @param {string} o.root         absolute project root
 * @param {string} o.packageRoot  absolute path to the package the run touched
 * @param {Array}  [o.rungs=[]]   rungs already resolved by resolveVerificationLadder
 * @param {boolean} [o.ownedByRun=true] whether this run actually changed files
 *   under packageRoot (the first clause; the real trigger lives in the
 *   caller's finalisation loop — this flag lets this module be tested and
 *   defended against misuse in isolation)
 * @param {object} [o.projectMemoryClient] duck-typed { getProjectJournalMemories }
 * @param {string} [o.repoKey]
 * @param {number} [o.recentLimit]
 * @param {number} [o.readTimeoutMs]
 * @returns {Promise<{
 *   packageRoot: string,
 *   targetFile: string,
 *   trigger: 'fired'|'skipped-not-owned'|'skipped-declared'|'skipped-agents-md-declares',
 *   resolvedFrom: 'declared-doc'|'derived-evidence'|'none',
 *   candidates: Array<object>,
 * }>}
 */
async function deriveAgentsMdBootstrapCandidates({
  root,
  packageRoot,
  rungs = [],
  ownedByRun = true,
  projectMemoryClient = null,
  repoKey = '',
  recentLimit = 5,
  readTimeoutMs = 750,
} = {}) {
  if (typeof root !== 'string' || !root) throw new TypeError('deriveAgentsMdBootstrapCandidates requires an absolute root');
  if (typeof packageRoot !== 'string' || !packageRoot) throw new TypeError('deriveAgentsMdBootstrapCandidates requires an absolute packageRoot');

  const resolvedRoot = fs.realpathSync(path.resolve(root));
  // packageRoot is a trusted, caller-provided path (the same convention
  // resolveVerificationLadder uses for `root` itself — realpath'd directly,
  // not routed through the escape-guarding containedDir helper, which is
  // reserved for candidate paths discovered while walking the filesystem
  // below). Without this, macOS's /tmp -> /private/tmp symlink makes a
  // perfectly legitimate packageRoot fail the lexical containment check.
  let resolvedPackageRoot;
  try {
    resolvedPackageRoot = fs.realpathSync(path.resolve(packageRoot));
  } catch {
    resolvedPackageRoot = path.resolve(packageRoot);
  }
  if (!isWithinRoot(resolvedRoot, resolvedPackageRoot) && resolvedPackageRoot !== resolvedRoot) {
    throw new TypeError('packageRoot escapes root');
  }
  const targetFile = path.join(resolvedPackageRoot, 'AGENTS.md');

  if (!ownedByRun) {
    return { packageRoot: resolvedPackageRoot, targetFile, trigger: 'skipped-not-owned', resolvedFrom: 'none', candidates: [] };
  }
  if (packageAlreadyDeclared(rungs, resolvedPackageRoot)) {
    return { packageRoot: resolvedPackageRoot, targetFile, trigger: 'skipped-declared', resolvedFrom: 'none', candidates: [] };
  }

  const learned = learnFromExisting(resolvedRoot, resolvedPackageRoot);
  if (learned.reason === 'agents-md-declares') {
    return { packageRoot: resolvedPackageRoot, targetFile, trigger: 'skipped-agents-md-declares', resolvedFrom: 'none', candidates: [] };
  }
  if (learned.candidates.length) {
    return { packageRoot: resolvedPackageRoot, targetFile, trigger: 'fired', resolvedFrom: 'declared-doc', candidates: learned.candidates };
  }

  const derived = await deriveByEvidence(resolvedRoot, resolvedPackageRoot, {
    projectMemoryClient, repoKey, recentLimit, readTimeoutMs,
  });
  return {
    packageRoot: resolvedPackageRoot,
    targetFile,
    trigger: 'fired',
    resolvedFrom: derived.length ? 'derived-evidence' : 'none',
    candidates: derived,
  };
}

module.exports = {
  deriveAgentsMdBootstrapCandidates,
  packageAlreadyDeclared,
  INSTRUCTION_LEARN_ORDER,
  PROVENANCE_CLASSES,
  normalizeProvenanceClass,
  classMayResolveRung,
};
