#!/usr/bin/env node
'use strict';

// Classifies every *.test.js file under a project's unit-tier root into
// unit | integration | e2e, using static signals only (no execution). Deterministic: same input tree always produces the same JSON.
//
// Usage:
//   node tools/classify-test-tier.js --project packages/ctm [--root tests] [--json out.json]
//   node tools/classify-test-tier.js --project memda --root tests --root test [--json out.json]
//
// Output JSON: { generatedAt, project, files: [{file, tier, signals[], flags[]}], counts }

const fs = require('node:fs');
const path = require('node:path');
// NOTE: tools/lib/lint-mask.js's maskNonCode(source) takes NO options -- it always masks
// comments+regex+strings+templates. This classifier needs STRING CONTENT intact
// (require('./db'), 'server.js', 'child_process' are literals the signals below
// match against), so it uses stripComments (comments only) instead.
const { stripComments } = require('./lib/lint-mask');

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function optionAll(args, name) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && args[i + 1] !== undefined) out.push(args[i + 1]);
  }
  return out;
}

function walk(dir, files = []) {
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && entry.name.endsWith('.test.js')) files.push(full);
  }
  return files;
}

// Directories that are shared fixtures/helpers, never test files themselves, even
// though they sit inside the unit-tier root. Kept in place regardless of classification.
const SHARED_SUBDIR_NAMES = new Set(['helpers', 'fixtures', 'baselines']);

// Only the immediate top-level child of a tier root is a "shared" dir (tests/helpers,
// tests/fixtures, tests/baselines) — a nested `helpers/` dir belonging to one test
// family (e.g. tests/rendering/helpers/) is NOT shared and must still be classified.
function isSharedPath(relPathFromRoot) {
  const first = relPathFromRoot.split('/')[0];
  return SHARED_SUBDIR_NAMES.has(first);
}

const E2E_NAME_RE = /(^|[-_.])e2e([-_.]|$)|(^|[-_.])soak([-_.]|$)/i;

// node/CLI spawn of a server or dev entrypoint, or of an agent binary.
const SPAWN_CALL_RE = /\b(?:spawn|execFile|execFileSync|execSync|spawnSync)\s*\(/;
const CHILD_PROCESS_MODULE_RE = /(?:require\(\s*['"](?:node:)?child_process['"]\s*\)|from\s*['"](?:node:)?child_process['"])/;
const DIRECT_CHILD_PROCESS_FORK_RE = /(?:require\(\s*['"](?:node:)?child_process['"]\s*\)|\bchild_process)\s*\.\s*fork\s*\(/;
const SERVER_ENTRYPOINT_RE = /(server\.js|dev\.sh|bin[\\/][\w.-]+)['"]/;
const AGENT_BIN_RE = /['"`](claude|codex|gemini)['"`]/;
const LISTEN_REAL_PORT_RE = /\.listen\s*\(/;
// Real browser automation (Puppeteer/Playwright launches an actual Chromium
// process) is e2e regardless of what else the file does.
const BROWSER_AUTOMATION_RE = /require\(\s*['"](?:puppeteer(?:-core)?|playwright(?:-core)?|@playwright\/test)['"]\s*\)/;

// integration signals
const HEAVY_REQUIRE_RE = /require\(\s*['"](?:\.\.?\/)*(?:server(?:-state)?|db|brain|chat|agent)(?:\.js)?['"]\s*\)/;
const HEAVY_REQUIRE_API_RE = /require\(\s*['"](?:\.\.?\/)*(?:[\w./-]*\/)?api-[\w-]+(?:\.js)?['"]\s*\)/;
const SQLITE_FILE_RE = /new\s+Database\s*\(\s*(?!['"`]:memory:['"`])['"`][^'"`)]+['"`]/;
const SQLITE_REQUIRE_RE = /require\(\s*['"]better-sqlite3['"]\s*\)/;
const CHILD_PROCESS_RE = /require\(\s*['"](?:node:)?child_process['"]\s*\)/;
// A temp fixture rooted in os.tmpdir() is unit-safe (the hermetic env redirects
// tmpdir per child); only a mkdtemp() aimed anywhere else is an integration signal.
const MKDTEMP_CALL_RE = /\bmkdtemp(?:Sync)?\s*\(\s*([^)\n]*)/g;
// The captured argument text stops at the first ')' -- i.e. right after `tmpdir(`.
const TMPDIR_ROOTED_RE = /^(?:path\.join\(\s*)?(?:os\.)?tmpdir\($/;
function hasNonTmpdirMkdtemp(masked) {
  let match;
  MKDTEMP_CALL_RE.lastIndex = 0;
  while ((match = MKDTEMP_CALL_RE.exec(masked))) {
    if (!TMPDIR_ROOTED_RE.test(String(match[1] || '').trim())) return true;
  }
  return false;
}

function hasChildProcessFork(masked) {
  if (!CHILD_PROCESS_MODULE_RE.test(masked)) return false;
  if (DIRECT_CHILD_PROCESS_FORK_RE.test(masked)) return true;

  // Recognize namespace receivers that are directly bound to child_process.
  const receivers = new Set();
  const requireAlias = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"](?:node:)?child_process['"]\s*\)/g;
  const namespaceImport = /\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"](?:node:)?child_process['"]/g;
  const defaultImport = /\bimport\s+([A-Za-z_$][\w$]*)\s+from\s+['"](?:node:)?child_process['"]/g;
  for (const re of [requireAlias, namespaceImport, defaultImport]) {
    let match;
    while ((match = re.exec(masked))) receivers.add(match[1]);
  }

  // Follow simple identifier aliases conservatively. Repeating to a fixed point
  // handles any finite `const next = previous` chain without evaluating source.
  const receiverAlias = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)(?![\w$])/g;
  let receiverCount = -1;
  while (receiverCount !== receivers.size) {
    receiverCount = receivers.size;
    receiverAlias.lastIndex = 0;
    let match;
    while ((match = receiverAlias.exec(masked))) {
      if (receivers.has(match[2])) receivers.add(match[1]);
    }
  }

  const escapedIdentifier = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const identifierCall = (name) => new RegExp(`(?<![\\w$])${escapedIdentifier(name)}(?![\\w$])\\s*\\(`);
  const identifierMemberCall = (name, member) => new RegExp(`(?<![\\w$])${escapedIdentifier(name)}(?![\\w$])\\s*\\.\\s*${member}\\s*\\(`);
  if ([...receivers].some((name) => identifierMemberCall(name, 'fork').test(masked))) return true;

  // A bare fork call is a process launch only when its binding is explicitly
  // imported/destructured from child_process; a neighboring helper.fork is not.
  const importedForkNames = new Set();
  const destructuredRequire = /\b(?:const|let|var)\s*\{([^}]+)\}\s*=\s*require\(\s*['"](?:node:)?child_process['"]\s*\)/g;
  const destructuredImport = /\bimport\s*\{([^}]+)\}\s*from\s*['"](?:node:)?child_process['"]/g;
  for (const re of [destructuredRequire, destructuredImport]) {
    let match;
    while ((match = re.exec(masked))) {
      for (const item of match[1].split(',')) {
        const binding = item.trim().match(/^fork(?:\s*:\s*([A-Za-z_$][\w$]*)|\s+as\s+([A-Za-z_$][\w$]*))?$/);
        if (binding) importedForkNames.add(binding[1] || binding[2] || 'fork');
      }
    }
  }
  const destructuredReceiver = /\b(?:const|let|var)\s*\{([^}]+)\}\s*=\s*([A-Za-z_$][\w$]*)(?![\w$])/g;
  let receiverMatch;
  while ((receiverMatch = destructuredReceiver.exec(masked))) {
    if (!receivers.has(receiverMatch[2])) continue;
    for (const item of receiverMatch[1].split(',')) {
      const binding = item.trim().match(/^fork(?:\s*:\s*([A-Za-z_$][\w$]*))?$/);
      if (binding) importedForkNames.add(binding[1] || 'fork');
    }
  }
  return [...importedForkNames].some((name) => identifierCall(name).test(masked));
}

const DIRNAME_RE = /__dirname\b/;
const TOP_LEVEL_ENV_MUTATION_RE = /^\s*(?:process\.env\.[A-Za-z0-9_]+\s*=|delete\s+process\.env\.[A-Za-z0-9_]+)/m;

function classifyFile(absPath, relPath) {
  const raw = fs.readFileSync(absPath, 'utf8');
  const masked = stripComments(raw);
  const signals = [];
  const flags = [];

  let tier = 'unit';

  const isNamedE2e = E2E_NAME_RE.test(path.basename(relPath));
  if (isNamedE2e) signals.push('name-e2e-or-soak');

  const hasSpawn = SPAWN_CALL_RE.test(masked) || hasChildProcessFork(masked);
  const spawnsServerEntry = hasSpawn && SERVER_ENTRYPOINT_RE.test(masked);
  const spawnsAgentBin = hasSpawn && AGENT_BIN_RE.test(masked);
  const referencesAgentBin = AGENT_BIN_RE.test(masked);
  const bindsRealPort = LISTEN_REAL_PORT_RE.test(masked);
  const usesBrowserAutomation = BROWSER_AUTOMATION_RE.test(masked);

  if (spawnsServerEntry) signals.push('spawn-server-entrypoint');
  if (spawnsAgentBin) signals.push('spawn-agent-binary');
  if (referencesAgentBin && !spawnsAgentBin) signals.push('references-agent-binary');
  if (bindsRealPort) signals.push('binds-real-port-listen');
  if (usesBrowserAutomation) signals.push('browser-automation');

  const isE2e = isNamedE2e || spawnsServerEntry || spawnsAgentBin || bindsRealPort || usesBrowserAutomation;

  const hasHeavyRequire = HEAVY_REQUIRE_RE.test(masked) || HEAVY_REQUIRE_API_RE.test(masked);
  const hasFileSqlite = SQLITE_FILE_RE.test(masked);
  const requiresSqliteModule = SQLITE_REQUIRE_RE.test(masked);
  const hasChildProcess = CHILD_PROCESS_RE.test(masked) || hasSpawn;
  const hasMkdtemp = hasNonTmpdirMkdtemp(masked);

  if (hasHeavyRequire) signals.push('requires-heavy-module');
  if (hasFileSqlite) signals.push('file-backed-sqlite');
  if (requiresSqliteModule && !hasFileSqlite) signals.push('requires-sqlite-module');
  if (hasChildProcess) signals.push('uses-child-process');
  if (hasMkdtemp) signals.push('mkdtemp-fs-fixture');

  const isIntegration = hasHeavyRequire || hasFileSqlite || hasChildProcess || hasMkdtemp;

  if (isE2e) tier = 'e2e';
  else if (isIntegration) tier = 'integration';
  else tier = 'unit';

  if (DIRNAME_RE.test(masked)) flags.push('has-dirname');
  if (TOP_LEVEL_ENV_MUTATION_RE.test(masked)) flags.push('top-level-env-mutation');

  return { file: relPath, tier, signals, flags };
}

function classifyProject({ projectRoot, roots }) {
  const results = [];
  for (const rootRel of roots) {
    const rootAbs = path.join(projectRoot, rootRel);
    for (const abs of walk(rootAbs)) {
      const rel = path.relative(projectRoot, abs).split(path.sep).join('/');
      if (isSharedPath(path.relative(rootAbs, abs).split(path.sep).join('/'))) continue;
      results.push(classifyFile(abs, rel));
    }
  }
  results.sort((a, b) => a.file.localeCompare(b.file));
  return results;
}

function summarize(files) {
  const counts = { unit: 0, integration: 0, e2e: 0 };
  for (const f of files) counts[f.tier] += 1;
  return counts;
}

function main() {
  const args = process.argv.slice(2);
  const project = option(args, '--project');
  if (!project) throw new Error('usage: classify-test-tier.js --project <dir> [--root tests] [--json out.json]');
  const projectRoot = path.resolve(project);
  let roots = optionAll(args, '--root');
  if (!roots.length) roots = ['tests'];
  const jsonOut = option(args, '--json');

  const files = classifyProject({ projectRoot, roots });
  const counts = summarize(files);
  const flaggedDirname = files.filter((f) => f.flags.includes('has-dirname'));
  const flaggedEnvMutation = files.filter((f) => f.flags.includes('top-level-env-mutation'));

  const report = {
    generatedAt: new Date().toISOString(),
    project: path.basename(projectRoot),
    roots,
    counts,
    total: files.length,
    files,
  };

  console.log(`[classify-test-tier] ${report.project}: ${files.length} file(s) — unit=${counts.unit} integration=${counts.integration} e2e=${counts.e2e}`);
  console.log(`[classify-test-tier] flagged has-dirname: ${flaggedDirname.length}`);
  console.log(`[classify-test-tier] flagged top-level-env-mutation: ${flaggedEnvMutation.length}`);

  if (jsonOut) {
    fs.writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2));
    console.log(`[classify-test-tier] wrote ${jsonOut}`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[classify-test-tier] ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { classifyFile, classifyProject, summarize, walk, isSharedPath, SHARED_SUBDIR_NAMES };
