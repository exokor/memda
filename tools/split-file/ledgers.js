'use strict';

// Every path-keyed ledger a split moves is REGENERATED or RELOCATED by the
// tool, never typed by hand. `apply --ledgers` calls applyLedgers() after the emitted tree exists;
// `split-file.js verify` re-derives the same edits from the parent tree + plan and byte-compares
// them with what the commit staged, so the isolated-commit check can admit a split commit whose ledger diff the
// tool wrote.
//
//   applyLedgers({ plan, manifest, repoRoot, dryRunDir })
//     -> { edits: [{ path, action }], manual: [string] }
//
// Every edit lands on the real repo-relative path, or on the mirrored path under `dryRunDir` when
// one is given (in which case the ledger is first copied from repoRoot into the mirror, so the lints
// run against the emitted tree). `manual` names the two hand edits (the `dynamicSites`
// records) that stay with the lead.
//
// No new dependency: node builtins only.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { countLines } = require('./rewrite-ops');
const { maskNonCode } = require('../lib/lint-mask');
const { applyRafSiteBaseline } = require('./ledgers-raf-site');
const { applyOwnershipRegistry } = require('./ledgers-ownership');
const { applyOssCrossRequireBaseline, applyOssTermBaseline, relocateTermAllowance } = require('./ledgers-oss');
const { applyCountBaselines, relocationSpecFor, countBaselineLints, COUNT_BASELINE_LINTS } = require('./ledgers-count');
const { createExemptionHandlers, splitExemptionKey } = require('./ledgers-exemptions');
const { applyMemoryGuardConfig, applyLintOwnerCompanions } = require('./ledgers-lint-owners');

// The two project directory names every repo-root-relative path below is built from, derived from a
// STATIC `__dirname` walk rather than spelled bare -- the same shape tools/deps-doctor.js's TREE_SUBS
// uses. The oss export's path map rewrites `path.join|resolve(__dirname, ...)` literals alongside
// the trees they name, so a bare literal directory name ships stale and the exported tool then looks
// for a path the destination does not carry. In tools the walk resolves to exactly the literal it
// replaced:
//   node -e "console.log(path.relative(path.resolve('tools/split-file','..','..'), path.resolve('tools/split-file','..','..','packages','ctm')))"
//   -> packages/ctm
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CTM = path.relative(REPO_ROOT, path.resolve(__dirname, '..', '..', 'packages', 'ctm'));
const MEMDA = 'packages/agent';

// ---------------------------------------------------------------------------------------------
// Small filesystem + JSON helpers
// ---------------------------------------------------------------------------------------------

function detectIndent(raw) {
  const match = typeof raw === 'string' ? raw.match(/^([ \t]+)\S/m) : null;
  return match ? match[1] : '  ';
}

// The same formatting contract tools/closure-policy-rebind.js `serializeLike` uses: the file's own
// indentation and a trailing newline preserved, so `git diff` shows only the intended lines.
function serializeLike(document, raw) {
  const newline = typeof raw === 'string' && !raw.endsWith('\n') ? '' : '\n';
  return `${JSON.stringify(document, null, detectIndent(raw))}${newline}`;
}

// The two exemption ledgers spell non-ASCII differently: main-thread-lint-exemptions.json holds
// literal UTF-8, client-write-path-lint-exemptions.json is written with `\u` escapes and carries no
// byte above 0x7f. `JSON.stringify` only ever emits the literal form, so re-serialising an ASCII-only
// ledger would rewrite rows the split never touched (e.g. a reviewed `›|❯` key on a
// terminal/runtime file). Same value, same key -- but an unrelated diff inside a security-reviewed
// ledger is not something a reviewer should have to reason about, so the file's own style is kept.
function serializeExemptionLike(document, raw) {
  const text = serializeLike(document, raw);
  if (typeof raw === 'string' && /[^\x00-\x7e]/.test(raw)) return text;
  return text.replace(/[^\x00-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// The two exemption handlers (their own module so this file keeps its headroom). The
// formatter is passed IN: requiring it back out of this file would be a cycle, and copying it would let
// the two spellings drift.
const scalarExemptions = createExemptionHandlers({ serializeExemptionLike, spawnSync });

function exemptionHandlers(context) {
  return context.ledgerTarget ? createExemptionHandlers({ serializeExemptionLike,
    spawnSync: (command, args, options) => context.ledgerTarget.run(context, command, args, options),
  }) : scalarExemptions;
}

function applyMainThreadExemptions(context) {
  return exemptionHandlers(context).applyMainThreadExemptions(context);
}

function applyClientWritePathExemptions(context) {
  return exemptionHandlers(context).applyClientWritePathExemptions(context);
}

function readText(root, rel) {
  try {
    return fs.readFileSync(path.join(root, rel), 'utf8');
  } catch {
    return null; /* expected: an absent ledger is not an edit site */
  }
}

function readJson(root, rel) {
  const text = readText(root, rel);
  if (text === null) return null;
  try {
    return { value: JSON.parse(text), raw: text };
  } catch {
    return null; /* expected: an unparsable ledger is reported by its own lint, not patched blind */
  }
}

function posix(value) {
  return value.split(path.sep).join('/');
}

function lineOf(text, index) {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) if (text.charCodeAt(cursor) === 10) line += 1;
  return line;
}

// ---------------------------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------------------------

function buildContext({ plan, manifest, repoRoot, dryRunDir, verifyMode }) {
  const root = path.resolve(repoRoot || process.cwd());
  const writeRoot = dryRunDir ? path.resolve(root, dryRunDir) : root;
  const entry = plan.entry;
  const layoutDir = plan.layout && plan.layout.dir ? plan.layout.dir : posix(path.posix.dirname(entry));
  const files = (manifest && manifest.files) || [];
  const names = (manifest && manifest.names) || {};
  const edits = [];
  const manual = [];
  const failures = [];
  const emittedCache = new Map();

  // The emitted files, read from the tree the split was written into.
  const emitted = (rel) => {
    if (!emittedCache.has(rel)) emittedCache.set(rel, readText(writeRoot, rel) ?? readText(root, rel) ?? '');
    return emittedCache.get(rel);
  };

  const context = {
    root,
    writeRoot,
    entry,
    layoutDir,
    // The plan decides where a count cohort's ceiling follows the code. A node-test split emits
    // its files as SIBLINGS of the entry and deletes it, so its destinations are the plan's own
    // emitted fragment files rather than `<layout>/parts`+`<layout>/init`
    // (tools/split-file/ledgers-count.js#relocationSpecFor).
    plan,
    files,
    names,
    edits,
    manual,
    failures,
    emitted,
    dryRun: Boolean(dryRunDir),
    // `verify` re-derives the ledgers inside a materialised copy of the TARGET tree that has
    // no git plumbing. A ledger it cannot recompute there is a FAILURE line, never a silent skip --
    // otherwise a hand-edited ledger the plan does not imply would be admitted unverified.
    verifyMode: Boolean(verifyMode),
    // A ledger is read from the mirror first (a previous action may have written it there), then
    // from the real tree; the mirror copy is materialized before the first write so a lint run
    // under dryRunDir sees a complete ledger.
    readJson(rel) {
      return readJson(writeRoot, rel) || readJson(root, rel);
    },
    write(rel, text, action) {
      if (context.ledgerTarget) {
        context.ledgerTarget.write(context, rel, text, action);
        edits.push({ path: rel, action });
        return;
      }
      const target = path.join(writeRoot, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
      edits.push({ path: rel, action });
    },
    writeJson(rel, document, raw, action) {
      context.write(rel, serializeLike(document, raw), action);
    },
    // Copy the real ledger into the mirror once, so a lint invoked against the mirror finds it.
    mirror(rel) {
      if (!context.dryRun) return;
      const target = path.join(writeRoot, rel);
      if (fs.existsSync(target)) return;
      const text = readText(root, rel);
      if (text === null) return;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    },
    run(command, args, options = {}) {
      const runOptions = {
        cwd: options.cwd || writeRoot,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      };
      return context.ledgerTarget
        ? context.ledgerTarget.run(context, command, args, runOptions)
        : spawnSync(command, args, runOptions);
    },
  };
  return context;
}

// ---------------------------------------------------------------------------------------------
// Which emitted file holds a given snippet
// ---------------------------------------------------------------------------------------------

// The emitted files carry a generated header (state require, alias requires, `//` commentary);
// a match that lives entirely in those leading comment lines is a header coincidence, not the
// moved declaration the ledger names.
function matchIsHeaderOnly(text, match) {
  const start = text.lastIndexOf('\n', match.index) + 1;
  const end = text.indexOf('\n', match.index + match[0].length);
  const line = text.slice(start, end === -1 ? text.length : end).trim();
  return line.startsWith('//');
}

function findEmittedWithPattern(context, pattern, { raw = false, masked = true } = {}) {
  for (const rel of context.files) {
    const text = context.emitted(rel);
    const haystack = masked && !raw ? maskNonCode(text) : text;
    const match = pattern.exec(haystack);
    pattern.lastIndex = 0;
    if (!match) continue;
    if (matchIsHeaderOnly(haystack, match)) continue;
    return { rel, match: { ...match, index: match.index, text: match[0] } };
  }
  return null;
}

// One pin pattern, matched the way tools/source-pin-lint.js matches it (`pin.flags`, default 'm'),
// ignoring a hit that lives entirely in an emitted file's generated header.
function patternHits(haystack, pattern) {
  pattern.lastIndex = 0;
  const match = pattern.exec(haystack);
  pattern.lastIndex = 0;
  if (!match) return false;
  return !matchIsHeaderOnly(haystack, match);
}

// A pin may only be retargeted onto a single emitted file when EVERY one of its `must` patterns
// matches inside that ONE file. A pin whose patterns are spread across fragments (e.g.
// `approval-delivery-route-registered`, whose require lives in one part and whose registration call
// lives in another) has no single owning file and must keep the `<logical:<entry>>` target --
// source-pin-lint then reads the logical source, which concatenates every fragment.
function findEmittedWithAllPatterns(context, patterns, { raw = false } = {}) {
  if (!patterns.length) return null;
  for (const rel of context.files) {
    const text = context.emitted(rel);
    const haystack = raw ? text : maskNonCode(text);
    if (patterns.every((pattern) => patternHits(haystack, pattern))) return { rel };
  }
  return null;
}

// The pin's `must` patterns as RegExp objects, with tools/source-pin-lint.js's flag default.
function pinPatterns(pin) {
  const flags = pin.flags === undefined ? 'm' : pin.flags;
  return (Array.isArray(pin.must) ? pin.must : []).map((source) => new RegExp(source, flags));
}

// `rel` relative to the project directory that owns the pins/config file.
function entryRelInProject(context, projectDir) {
  return posix(path.posix.relative(projectDir, context.entry));
}

// ---------------------------------------------------------------------------------------------
// Source pins
// ---------------------------------------------------------------------------------------------

const PIN_FILES = [
  { rel: `${CTM}/lint/source-pins.json`, projectDir: CTM },
  { rel: `${MEMDA}/lint/source-pins.json`, projectDir: MEMDA },
];

function applySourcePins(context) {
  for (const { rel, projectDir } of PIN_FILES) {
    const parsed = context.readJson(rel);
    if (!parsed) continue;
    const entryRel = entryRelInProject(context, projectDir);
    const document = parsed.value;
    if (!document || !Array.isArray(document.pins)) continue;
    let changed = require('./ledgers-browser-pins').relocateBrowserCompanionPins(context, document, projectDir);
    for (const pin of document.pins) {
      if (!pin || pin.target !== entryRel) continue;
      const hit = findEmittedWithAllPatterns(context, pinPatterns(pin), { raw: Boolean(pin.raw) });
      const next = context.kind !== 'browser-classic' && hit ? posix(path.posix.relative(projectDir, hit.rel)) : `<logical:${context.entry}>`;
      if (next === pin.target) continue;
      pin.target = next;
      changed += 1;
    }
    if (changed) context.writeJson(rel, document, parsed.raw, `L-1 retarget ${changed} pin(s) to the emitted file`);
  }
}

// ---------------------------------------------------------------------------------------------
// Frozen functions + file-size baseline/freeze rows
// ---------------------------------------------------------------------------------------------

function owningPart(context, name, project = CTM) {
  const owner = context.names[name];
  return owner ? relInProject(project, owner) : null;
}

function applyFileSizeLedgers(context) {
  const project = projectOf(context.entry);
  const configRel = projectLedger(project, 'file-size.config.json');
  const entryRel = relInProject(project, context.entry);

  const config = context.readJson(configRel);
  if (config && Array.isArray(config.value.frozenFunctions)) {
    let changed = 0;
    for (const frozen of config.value.frozenFunctions) {
      if (!frozen || frozen.file !== entryRel) continue;
      const owner = owningPart(context, frozen.name, project);
      if (!owner || owner === frozen.file) continue;
      frozen.file = owner;
      changed += 1;
    }
    if (changed) context.writeJson(configRel, config.value, config.raw, `L-3 retarget ${changed} frozen function(s)`);
  }

  const baselineRel = projectLedger(project, 'file-size-baseline.json');
  const baseline = context.readJson(baselineRel);
  if (baseline && baseline.value) {
    let changed = 0;
    const functions = { ...(baseline.value.functions || {}) };
    for (const [key, count] of Object.entries(functions)) {
      const separator = key.indexOf('::');
      if (separator === -1 || key.slice(0, separator) !== entryRel) continue;
      const name = key.slice(separator + 2);
      const owner = owningPart(context, name, project);
      if (!owner) continue; // a function the split did not move keeps its key
      delete functions[key];
      functions[`${owner}::${name}`] = count;
      changed += 1;
    }
    const files = { ...(baseline.value.files || {}) };
    if (Object.prototype.hasOwnProperty.call(files, entryRel)) {
      delete files[entryRel];
      changed += 1;
    }
    if (changed) {
      context.writeJson(
        baselineRel,
        { ...baseline.value, functions, files },
        baseline.raw,
        `L-3 retarget ${changed} file-size baseline row(s)`,
      );
    }
  }

  // As amended: frozen lines MOVE, they are never added. The entry's own key goes when the
  // rewritten entry is under the cap (server.js -> 82 lines) and is lowered to the new size when the
  // container stays over it (index.html keeps its markup); a part the emitter marked `oversize` --
  // exactly one function longer than the cap -- is frozen at its emitted size. The ledger total
  // therefore only moves down, which is what tools/check-isolated-commit.js and tools/file-size-lint.js
  // admit for a split commit.
  const freezeRel = projectLedger(project, 'file-size-freeze.json');
  const freeze = context.readJson(freezeRel);
  if (freeze && freeze.value && freeze.value.files && Object.prototype.hasOwnProperty.call(freeze.value.files, entryRel)) {
    const files = { ...freeze.value.files };
    const cap = Number(config && config.value && config.value.maxFileLines) || 1500;
    const entryLines = countLines(context.emitted(context.entry));
    const actions = [];
    if (entryLines > cap) {
      files[entryRel] = entryLines;
      actions.push(`container ${entryRel} stays frozen at ${entryLines}`);
    } else {
      delete files[entryRel];
      actions.push(`drop ${entryRel}`);
    }
    const oversize = context.manifest && Array.isArray(context.manifest.oversize) ? context.manifest.oversize : [];
    for (const row of oversize) {
      const rel = relInProject(project, String(row.file || ''));
      if (!rel || rel.startsWith('..')) continue;
      files[rel] = Number(row.lines);
      actions.push(`oversize ${rel} frozen at ${row.lines} (${row.name || 'one function over the cap'})`);
    }
    const sorted = Object.fromEntries(Object.keys(files).sort((a, b) => a.localeCompare(b)).map((key) => [key, files[key]]));
    context.writeJson(freezeRel, { ...freeze.value, files: sorted }, freeze.raw, `L-3 freeze ledger: ${actions.join('; ')}`);
  }
}

// ---------------------------------------------------------------------------------------------
// raf-site baseline
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// read-pool + memory-decision-inputs baselines
// ---------------------------------------------------------------------------------------------

function applyReadPoolBaseline(context) {
  const rel = `${CTM}/lint/read-pool-caller-baseline.json`;
  const parsed = context.readJson(rel);
  if (!parsed || !parsed.value) return;
  const entryRel = entryRelInProject(context, CTM);
  const rows = Array.isArray(parsed.value) ? parsed.value : parsed.value.rows;
  if (!Array.isArray(rows)) return;
  let changed = 0;
  for (const row of rows) {
    const locator = typeof row === 'string' ? row : row && row.locator;
    if (typeof locator !== 'string' || !locator.startsWith(`${entryRel}:`)) continue;
    const op = locator.split(':').slice(2).join(':');
    const hit = findEmittedWithPattern(context, new RegExp(op.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    if (!hit) continue;
    const line = lineOf(context.emitted(hit.rel), hit.match.index);
    const next = `${posix(path.posix.relative(CTM, hit.rel))}:${line}:${op}`;
    if (next === locator) continue;
    if (typeof row === 'string') rows[rows.indexOf(row)] = next; else row.locator = next;
    changed += 1;
  }
  if (changed) context.writeJson(rel, parsed.value, parsed.raw, `L-6 retarget ${changed} read-pool caller row(s)`);
}

function applyMemoryDecisionInputs(context) {
  const entryRel = entryRelInProject(context, CTM);
  for (const rel of [`${CTM}/lint/memory-decision-inputs-baseline.json`, `${CTM}/lint/memory-decision-inputs.config.json`]) {
    const parsed = context.readJson(rel);
    if (!parsed || !parsed.value) continue;
    const document = parsed.value;
    let changed = 0;
    const retarget = (holder, key) => {
      const value = holder[key];
      if (typeof value !== 'string') return;
      const name = value.includes('#') ? value.slice(value.indexOf('#') + 1) : null;
      const filePart = value.includes('#') ? value.slice(0, value.indexOf('#')) : value;
      if (filePart !== entryRel && !filePart.startsWith(`${entryRel}`)) return;
      const owner = name ? owningPart(context, name) : null;
      if (!owner) return;
      holder[key] = `${owner}#${name}`;
      changed += 1;
    };
    if (Array.isArray(document.targets)) {
      for (const target of document.targets) if (target && typeof target === 'object') retarget(target, 'file');
    }
    if (document.functions && typeof document.functions === 'object') {
      for (const key of Object.keys(document.functions)) {
        const separator = key.indexOf('#');
        if (separator === -1 || key.slice(0, separator) !== entryRel) continue;
        const name = key.slice(separator + 1);
        const owner = owningPart(context, name);
        if (!owner) continue;
        document.functions[`${owner}#${name}`] = document.functions[key];
        delete document.functions[key];
        changed += 1;
      }
    }
    if (changed) context.writeJson(rel, document, parsed.raw, `L-6 retarget ${changed} memory-decision-inputs row(s)`);
  }
}

// ---------------------------------------------------------------------------------------------
// Delivery contract config
// ---------------------------------------------------------------------------------------------

function applyDeliveryContract(context) {
  // `frameFanoutFile` (the file holding the `if (msg.type === 'frame') {` fan-out) is a bare
  // project-relative path, not a {file, fn} row: retarget it to the emitted file that holds the anchor.
  {
    const rel = `${CTM}/lint/delivery-contract.config.json`;
    const parsed = context.readJson(rel);
    const entryRel = entryRelInProject(context, CTM);
    if (parsed && parsed.value && parsed.value.frameFanoutFile === entryRel) {
      const hit = findEmittedWithPattern(context, /if \(msg\.type === 'frame'\) \{/, { raw: true });
      if (hit) {
        parsed.value.frameFanoutFile = posix(path.posix.relative(CTM, hit.rel));
        context.writeJson(rel, parsed.value, parsed.raw, 'L-7b retarget frameFanoutFile to the emitted file holding the fan-out anchor');
      } else {
        context.manual.push(`L-7b frameFanoutFile: no emitted file holds the frame fan-out anchor; retarget ${rel} by hand`);
      }
    }
  }
  const rel = `${CTM}/lint/delivery-contract.config.json`;
  const parsed = context.readJson(rel);
  if (!parsed || !parsed.value) return;
  const entryRel = entryRelInProject(context, CTM);
  let changed = 0;
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'file' && typeof value === 'string' && value === entryRel) {
        const name = node.fn || node.name || node.symbol;
        const owner = name ? owningPart(context, name) : null;
        if (owner) { node.file = owner; changed += 1; continue; }
      }
      walk(value);
    }
  };
  walk(parsed.value);
  if (changed) context.writeJson(rel, parsed.value, parsed.raw, `L-7 retarget ${changed} delivery-contract file field(s)`);
}

// ---------------------------------------------------------------------------------------------
// Closure policy (regenerate) — the dynamicSites record stays manual
// ---------------------------------------------------------------------------------------------

function applyClosurePolicy(context) {
  // Browser-v2 literal-to-alias moves must be proven atomically before legacy code mutates or
  // rebinds anything. Keep this dependency lazy for CJS and public-subset ledger callers.
  if (context.plan?.kind === 'browser-iife' && context.plan.version === 2
      && (context.plan.entryRole === 'commonjs-loader' || context.manifest?.entryRole === 'commonjs-loader' || context.manifest?.dualMode === true)) {
    try {
      if (require('./closure-browser-requires').applyBrowserRequires(context)) return;
    } catch (error) {
      if (error.code === 'ERR_LEDGER_TARGET_UNUSABLE') throw error;
      context.failures.push({ path: 'packages/installer/lib/runtime-closure-policy.json', verdict: `BR-L8: ${error.message}` });
      return;
    }
  }
  const policyRel = 'packages/installer/lib/runtime-closure-policy.json';
  if (!fs.existsSync(path.join(context.writeRoot, policyRel))) return;
  // A reviewed source binding on the entry (its bytes are sha-pinned so any edit needs a
  // lead-reviewed rebind) follows the code: every emitted file gets a binding of its own, at the
  // same granularity the entry had, and the loader keeps its row. The rebind below fills the digests.
  // Without this, a dynamicSites record re-keyed to a part is refused: "binding <part> has no
  // sourceBindings entry" (first run).
  const before = context.readJson(policyRel);
  if (before && before.value && before.value.sourceBindings && typeof before.value.sourceBindings === 'object'
      && Object.prototype.hasOwnProperty.call(before.value.sourceBindings, context.entry)) {
    const bindings = { ...before.value.sourceBindings };
    let added = 0;
    for (const rel of context.files) {
      if (Object.prototype.hasOwnProperty.call(bindings, rel)) continue;
      if (!fs.existsSync(path.join(context.writeRoot, rel)) && !fs.existsSync(path.join(context.root, rel))) continue;
      bindings[rel] = '';
      added += 1;
    }
    if (added) {
      const sorted = Object.fromEntries(Object.keys(bindings).sort((a, b) => a.localeCompare(b)).map((key) => [key, bindings[key]]));
      context.mirror(policyRel);
      context.writeJson(policyRel, { ...before.value, sourceBindings: sorted }, before.raw, `L-8b ${added} source binding(s) for the emitted files`);
    }
  }
  const rebind = context.ledgerTarget
    ? require('../closure-policy-rebind').rebindPolicy({ root: context.writeRoot }, context.ledgerTarget)
    : context.run(process.execPath, [path.join(context.writeRoot, 'tools/closure-policy-rebind.js')], {
    cwd: context.writeRoot,
  });
  if (rebind.status !== 0) {
    // A rebind that refuses (a bound source missing, a policy that does not parse) is reported, never
    // silently left as a half-written ledger.
    const first = `${rebind.stderr || ''}${rebind.stdout || ''}`.trim().split('\n')[0] || `exit ${rebind.status}`;
    context.manual.push(`L-8 closure-policy-rebind failed: ${first}`);
  }
  context.edits.push({ path: policyRel, action: 'L-8 regenerated the closure policy digests (tools/closure-policy-rebind.js)' });

  const parsed = context.readJson(policyRel);
  const sites = parsed && parsed.value && parsed.value.dynamicSites;
  if (Array.isArray(sites)) {
    for (const site of sites) {
      if (!site || site.file !== context.entry) continue;
      context.manual.push(
        `dynamicSites: ${context.entry} occurrence ${site.occurrence} `
        + `(expressionAstSha256 ${site.expressionAstSha256}) must be re-keyed by hand to the emitted file that now holds it`,
      );
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Test contracts
// ---------------------------------------------------------------------------------------------

function applyTestContracts(context) {
  const rel = 'tests/test-contracts.json';
  const parsed = context.readJson(rel);
  if (!parsed || !parsed.value) return;
  let changed = 0;
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.inputs) && node.inputs.includes(context.entry)) {
      const glob = `${posix(path.posix.relative('.', context.layoutDir))}/**/*.js`;
      if (!node.inputs.includes(glob)) { node.inputs.push(glob); changed += 1; }
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(parsed.value);
  if (changed) context.writeJson(rel, parsed.value, parsed.raw, `L-10 add ${changed} layout glob(s) to test contracts`);
}

// ---------------------------------------------------------------------------------------------
// Goldens
// ---------------------------------------------------------------------------------------------

// tools/regen-golden.sh's TARGETS map, as (target -> generator script). Kept here so verify's third
// stage can run the generator directly: regen-golden.sh's own dirty-check and `git add` are git
// plumbing that a materialised tree copy does not have, while the generated bytes are the
// same either way -- both paths run exactly this script.
const GOLDEN_GENERATORS = {
  'route-golden': 'tools/generate-route-golden.js',
  'ws-golden': 'tools/generate-ws-golden.js',
  'ws-client-live-golden': `${CTM}/bin/generate-ws-client-live-golden.js`,
  'ws-client-wake-golden': `${CTM}/bin/generate-ws-client-wake-golden.js`,
};

function applyGoldens(context) {
  const indexHtml = `${CTM}/public/index.html`;
  if (context.entry !== indexHtml && context.entry !== `${CTM}/server.js`) return;
  const targets = context.entry === indexHtml
    ? ['ws-client-live-golden', 'ws-client-wake-golden']
    : ['route-golden'];
  const result = context.verifyMode
    ? runGoldenGenerators(context, targets)
    : context.run('bash', [path.join(context.writeRoot, 'tools/regen-golden.sh'), ...targets], {
      cwd: context.writeRoot,
    });
  if (result.status !== 0) {
    context.manual.push(`L-12 tools/regen-golden.sh ${targets.join(' ')}: ${(result.stderr || result.stdout || '').trim().split('\n')[0]}`);
    return;
  }
  for (const target of targets) {
    const rel = `${CTM}/lint/${target}.json`;
    if (fs.existsSync(path.join(context.writeRoot, rel))) {
      context.edits.push({ path: rel, action: `L-12 regenerated golden (${target})` });
    }
  }
}

// Verify-mode goldens: run each target's generator in the materialised copy, without git.
function runGoldenGenerators(context, targets) {
  let status = 0;
  let output = '';
  for (const target of targets) {
    const script = GOLDEN_GENERATORS[target];
    if (!script) {
      return { status: 2, stdout: '', stderr: `L-12 unknown golden target ${target}` };
    }
    const result = context.run(process.execPath, [path.join(context.writeRoot, script)], { cwd: context.writeRoot });
    if (result.status !== 0) {
      status = result.status;
      output = `${result.stderr || ''}${result.stdout || ''}`;
      break;
    }
  }
  return { status, stdout: output, stderr: '' };
}

// ---------------------------------------------------------------------------------------------
// Test ledgers (node-test kind)
// ---------------------------------------------------------------------------------------------

// The fragments a test split produced, repo-relative and in plan order. ALWAYS this explicit list,
// never a directory prefix: test fragments are siblings (`<dir>/<base>.NN.test.js`) that live in the
// same directory as every other test of the tier, so `startsWith(context.layoutDir)` would match the
// whole tier. The manifest carries the emitted list; the plan carries `{path}` rows.
function testFragments(context) {
  const fromManifest = context.manifest && context.manifest.fragments;
  if (Array.isArray(fromManifest) && fromManifest.every((entry) => typeof entry === 'string')) {
    return fromManifest;
  }
  const fromPlan = context.plan && context.plan.fragments;
  if (Array.isArray(fromPlan) && fromPlan.every((entry) => entry && typeof entry.path === 'string')) {
    return fromPlan.map((entry) => entry.path);
  }
  return [];
}

// The project a repo-relative entry belongs to; '' means the repo root, whose ledgers live at `lint/…`.
function projectOf(entry) {
  const rel = String(entry || '');
  for (const project of [CTM, MEMDA]) if (rel.startsWith(`${project}/`)) return project;
  return '';
}

function projectLedger(project, name) {
  return project ? `${project}/lint/${name}` : `lint/${name}`;
}

// A repo-relative path seen from the project that owns it (and back): the ledgers of both projects are
// keyed project-relative, while a plan and a manifest name repo-relative paths.
function relInProject(project, rel) {
  return project ? posix(path.posix.relative(project, rel)) : posix(rel);
}

function applyTestLedgers(context) {
  // A SHARED-layout split (kind `node-test-shared`: entry + state + parts + init) keeps the entry's
  // path and has no fragment rows at all, so the dynamic-require retarget is the ONLY ledger that
  // applies to it. The fragment layout keeps every ledger it had.
  if (context.kind === 'node-test-shared') {
    applyDynamicRequireSites(context);
    return;
  }
  if (context.kind !== 'node-test') return;
  applyQuarantine(context);
  applyTestFileCountBaseline(context);
  applyTestHygieneBaseline(context);
  applyDynamicRequireSites(context);
  applyCapabilityContractCommands(context);
}

// A shared-layout split's emitted files: the manifest's own `files` list (the layout's child
// directory), NEVER `testFragments()` -- that list is the fragment layout's sibling list, and
// a shared split carries no `fragments` rows at all.
function sharedLayoutFiles(context) {
  const files = context.manifest && context.manifest.files;
  if (Array.isArray(files) && files.every((entry) => typeof entry === 'string')) return files;
  const planned = context.plan && context.plan.files;
  return Array.isArray(planned) && planned.every((entry) => typeof entry === 'string') ? planned : [];
}

// The holder list for ONE split: `node-test` keeps its raw-bytes regex over the fragment list, and a
// shared layout derives holders from the emitted bytes with a real parse -- the forwarded
// `X.__require(<non-literal>)` the splitter generates (proved by tools/forwarded-require-sites.js,
// which re-reads the entry/state/manifest bindings) or the pre-existing plain non-literal
// `require(x)`. A comment, a string, a `.call`, a shadowed binding or an unrelated alias is never a
// holder. Required lazily so a checkout without the prover only reports (below) instead of crashing.
function sharedDynamicRequireHolders(context) {
  const { forwardedHolders } = require('../forwarded-require-sites.js');
  return forwardedHolders({
    entry: context.entry,
    manifest: { ...(context.manifest || {}), files: sharedLayoutFiles(context) },
    readText: (rel) => readText(context.writeRoot, rel) ?? readText(context.root, rel),
  });
}

// tests/dynamic-requires.json declares every non-literal require() site by file (tools/test-impact-graph.js
// validateDeclaredSitesAgainstTree fails closed on a site whose file is gone). A split entry's site moves to
// every holder that still presents a non-literal require; none presenting one is a manual step, never a guess.
const DYNAMIC_REQUIRE = /\brequire\(\s*(?!['"`][^'"`]*['"`]\s*\))/;
function applyDynamicRequireSites(context) {
  const rel = 'tests/dynamic-requires.json';
  const parsed = context.readJson(rel);
  if (!parsed || !parsed.value || !Array.isArray(parsed.value.sites)) return;
  const shared = context.kind === 'node-test-shared';
  let holders = null;
  let changed = 0;
  const sites = [];
  for (const site of parsed.value.sites) {
    if (!site || site.file !== context.entry) { sites.push(site); continue; }
    if (holders === null) holders = shared ? sharedDynamicRequireHolders(context) : testFragments(context).filter((file) => DYNAMIC_REQUIRE.test(context.emitted(file)));
    if (holders.length === 0) {
      context.manual.push(`L-13 ${rel}: no fragment of ${context.entry} holds a non-literal require(); site left unchanged`);
      sites.push(site);
      continue;
    }
    for (const file of holders) sites.push({ ...site, file });
    changed += 1;
  }
  if (changed) context.writeJson(rel, { ...parsed.value, sites }, parsed.raw, `L-13 retarget ${changed} dynamic-require site(s)`);
}

// release/capability-contracts.json scenarios run literal test paths (`cd <project> && node bin/run-test-suite.js
// tests/x.test.js …`). The entry's token becomes the fragment list, in order, spelled the way the command spelled it.
function applyCapabilityContractCommands(context) {
  const rel = 'release/capability-contracts.json';
  const parsed = context.readJson(rel);
  if (!parsed || !parsed.value || typeof parsed.value !== 'object') return;
  const fragments = testFragments(context);
  if (fragments.length === 0) return;
  const project = projectOf(context.entry);
  const spellings = [[context.entry, fragments]];
  if (project) spellings.push([relInProject(project, context.entry), fragments.map((file) => relInProject(project, file))]);
  let changed = 0;
  const rewrite = (command) => command.split(/(\s+)/).map((token) => {
    for (const [from, to] of spellings) if (token === from) { changed += 1; return to.join(' '); }
    return token;
  }).join('');
  for (const key of ['lanes', 'scenarios']) {
    const rows = parsed.value[key];
    const list = Array.isArray(rows) ? rows : (rows && typeof rows === 'object' ? Object.values(rows) : []);
    for (const row of list) if (row && typeof row.command === 'string') row.command = rewrite(row.command);
  }
  if (changed) context.writeJson(rel, parsed.value, parsed.raw, `L-13 retarget ${changed} capability-contract command token(s)`);
}

function applyQuarantine(context) {
  const rel = `${CTM}/tests/quarantine.json`;
  const parsed = context.readJson(rel);
  if (!parsed || !parsed.value || !Array.isArray(parsed.value.entries)) return;
  const entryRel = posix(path.posix.relative(CTM, context.entry));
  const fragments = testFragments(context);
  let changed = 0;
  for (const row of parsed.value.entries) {
    if (!row || row.file !== entryRel) continue;
    const title = String(row.test || '');
    const fragment = fragments.find((file) => context.emitted(file).includes(title));
    if (!fragment) continue;
    row.file = posix(path.posix.relative(CTM, fragment));
    changed += 1;
  }
  if (changed) context.writeJson(rel, parsed.value, parsed.raw, `L-13 retarget ${changed} quarantine row(s)`);
}

// The real ledger is `<project>/lint/test-file-count-baseline.json` -- `{ ceilings: {<tier>: N}, glob,
// headroom, "reason-…": "…" }`, read by tools/test-file-count-lint.js:52-148, which counts `*.test.js`
// recursively under `<project>/<tier>`. One split adds `fragments - 1` files to the entry's own tier.
function applyTestFileCountBaseline(context) {
  const project = projectOf(context.entry);
  const rel = projectLedger(project, 'test-file-count-baseline.json');
  const parsed = context.readJson(rel);
  if (!parsed || !parsed.value || typeof parsed.value !== 'object') return;
  const fragments = testFragments(context);
  const added = fragments.length - 1;
  if (added <= 0) return;
  const ceilings = parsed.value.ceilings;
  if (!ceilings || typeof ceilings !== 'object') return;
  const entryRel = relInProject(project, context.entry);
  const tier = entryRel.split('/')[0];
  if (!Object.prototype.hasOwnProperty.call(ceilings, tier) || typeof ceilings[tier] !== 'number') return;
  ceilings[tier] += added;
  // Deterministic: the split's own date when the plan carries one, else today's.
  const date = (context.plan && context.plan.date) || new Date().toISOString().slice(0, 10);
  const base = posix(path.posix.basename(context.entry)).replace(/\.test\.js$/, '');
  // Appended, so the document keeps every other key in its own order (serializeLike preserves the rest).
  parsed.value[`reason-${date}-split-${base}`] =
    `split ${entryRel} into ${fragments.length} fragments (+${added})`;
  context.writeJson(rel, parsed.value, parsed.raw, `L-13 raise the ${tier} file-count ceiling by ${added}`);
}

// The real ledger is `<project>/lint/test-hygiene-baseline.json`, one array of `<file>#<hash>` keys per
// rule. `keyOf()` (tools/test-hygiene-lint.js:436-445) is `sha1(trimmed line text).slice(0, 10)`, so the
// hash is unchanged by the move and only the file half is rewritten -- onto the fragment that still
// holds a line with that hash.
function applyTestHygieneBaseline(context) {
  const project = projectOf(context.entry);
  const rel = projectLedger(project, 'test-hygiene-baseline.json');
  const parsed = context.readJson(rel);
  if (!parsed || !parsed.value || typeof parsed.value !== 'object') return;
  const fragments = testFragments(context);
  const entryRel = relInProject(project, context.entry);
  const hashCache = new Map();
  const lineHashes = (file) => {
    if (!hashCache.has(file)) {
      hashCache.set(file, new Set(context.emitted(file).split('\n')
        .map((line) => crypto.createHash('sha1').update(line.trim()).digest('hex').slice(0, 10))));
    }
    return hashCache.get(file);
  };
  let changed = 0;
  for (const [rule, rows] of Object.entries(parsed.value)) {
    if (!Array.isArray(rows)) continue;
    parsed.value[rule] = rows.map((row) => {
      if (typeof row !== 'string') return row;
      const separator = row.lastIndexOf('#');
      if (separator === -1 || row.slice(0, separator) !== entryRel) return row;
      const hash = row.slice(separator + 1);
      const fragment = fragments.find((file) => lineHashes(file).has(hash));
      if (!fragment) {
        context.manual.push(`L-13 ${rel}: no fragment line matches ${row}; the row was left unchanged`);
        return row;
      }
      changed += 1;
      return `${relInProject(project, fragment)}#${hash}`;
    });
  }
  if (changed) context.writeJson(rel, parsed.value, parsed.raw, `L-13 retarget ${changed} test-hygiene row(s)`);
}

// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// `// @test-inputs:` headers
// ---------------------------------------------------------------------------------------------

// tools/test-input-digest.js parseDeclaredInputsFromText: a header's tokens resolve relative to the
// declaring file, a trailing `/` declares a directory, and the impact graph refuses a glob that
// matches nothing. A token that resolves to the split entry therefore gains the layout directory
// beside it (`<rel>/`), in the SAME commit as the split, so the graph keeps selecting the file's
// tests for the moved code. Only the header line is spliced; the entry token stays (the loader
// still exists). Scanned: every tracked-looking .js under the test and tooling roots.
const HEADER_SCAN_ROOTS = [
  'bin', 'tests', 'tests-integration', 'tests-e2e', 'tests-slow', 'shared', 'create-memda',
  `${CTM}/bin`, `${CTM}/tests`, `${CTM}/tests-integration`, `${CTM}/tests-e2e`,
  `${MEMDA}/bin`, `${MEMDA}/tests`, `${MEMDA}/tests-integration`,
];
const HEADER_SKIP_DIRS = new Set(['node_modules', '.results', '.deflake', '.git']);

function isTestInputHeaderPath(rel) {
  return HEADER_SCAN_ROOTS.some(root => rel.startsWith(root + '/')) && /\.[cm]?js$/.test(rel)
    && !rel.split('/').slice(0, -1).some(segment => HEADER_SKIP_DIRS.has(segment));
}

function walkJs(root, relDir, out) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(root, relDir), { withFileTypes: true });
  } catch {
    return out; /* expected: a scan root the project does not have */
  }
  for (const entry of names) {
    if (HEADER_SKIP_DIRS.has(entry.name)) continue;
    const rel = posix(path.posix.join(relDir, entry.name));
    if (entry.isDirectory()) walkJs(root, rel, out);
    else if (/\.(?:[cm]?js)$/.test(entry.name)) out.push(rel);
  }
  return out;
}

function applyTestInputHeaders(context) {
  const entryAbs = path.resolve(context.root, context.entry);
  const layoutAbs = path.resolve(context.root, context.layoutDir);
  let changed = 0;
  const files = [];
  for (const scanRoot of HEADER_SCAN_ROOTS) walkJs(context.root, scanRoot, files);
  for (const rel of files) {
    const text = readText(context.writeRoot, rel) ?? readText(context.root, rel);
    if (text === null || !text.includes('@test-inputs:')) continue;
    let logicalCoverage;
    const lines = text.split('\n');
    const dir = path.dirname(path.resolve(context.root, rel));
    let touched = false;
    for (let index = 0; index < Math.min(lines.length, 40); index += 1) {
      const match = /^(\/\/\s*@test-inputs:\s*)(.+?)(\s*)$/.exec(lines[index]);
      if (!match) continue;
      const tokens = match[2].trim().split(/\s+/);
      if (!tokens.some((token) => path.resolve(dir, token) === entryAbs)) continue;
      if (logicalCoverage === undefined) logicalCoverage = require('./ledgers-browser-pins').browserHeaderHasLogicalCoverage(context, rel, text);
      if (logicalCoverage) {
        const exact = tokens.filter(token => path.resolve(dir, token.replace(/\/$/, '')) !== layoutAbs);
        if (exact.length !== tokens.length) { lines[index] = `${match[1]}${exact.join(' ')}${match[3]}`; touched = true; }
        continue;
      }
      if (tokens.some((token) => path.resolve(dir, token.replace(/\/$/, '')) === layoutAbs)) continue;
      let relDir = path.relative(dir, layoutAbs).split(path.sep).join('/');
      if (!relDir.startsWith('.')) relDir = `./${relDir}`;
      lines[index] = `${match[1]}${match[2].trim()} ${relDir}/${match[3]}`;
      touched = true;
    }
    if (!touched) continue;
    context.write(rel, lines.join('\n'), `L-13b @test-inputs: ${context.layoutDir}/ declared beside ${context.entry}`);
    changed += 1;
  }
  return changed;
}

// ---------------------------------------------------------------------------------------------
// tests/dynamic-requires.json (declared dynamic require sites, keyed file + line)
// ---------------------------------------------------------------------------------------------

// tools/dynamic-require-lint.js refuses a declared file that has no dynamic site left. A declaration
// on the entry follows its site into the emitted file: the emitted files' sites are enumerated with
// the lint's own AST helper (seam-aware: `S.__require(expr)`), ordered by manifest file then line,
// and paired with the entry's declarations in line order. More declarations than sites collapse
// onto the last site (and are reported); more sites than declarations leave the extra sites
// undeclared, which the lint then reports against its baseline -- never guessed into a declaration.
function applyDynamicRequires(context) {
  // The node-test kind pairs a declaration with the fragment that still holds the non-literal require
  // (applyDynamicRequireSites); this pass is the cjs/browser line-order pairing against the emitted
  // files, and running both reported one unplaceable site twice. The shared-layout test kind
  // (node-test-shared) is paired by applyDynamicRequireSites too.
  if (context.kind === 'node-test' || context.kind === 'node-test-shared') return;
  const rel = 'tests/dynamic-requires.json';
  const parsed = context.readJson(rel);
  if (!parsed || !parsed.value || !Array.isArray(parsed.value.sites)) return;
  const mine = parsed.value.sites.filter((site) => site && site.file === context.entry).sort((a, b) => Number(a.line) - Number(b.line));
  if (!mine.length) return;
  // eslint-disable-next-line global-require
  const { dynamicSiteLines } = require('../dynamic-require-lint.js');
  const found = [];
  for (const file of context.files) {
    if (!/\.[cm]?js$/.test(file)) continue;
    for (const line of dynamicSiteLines(context.emitted(file))) found.push({ file, line });
  }
  if (!found.length) {
    context.manual.push(`L-16 ${mine.length} dynamic-require declaration(s) for ${context.entry} but the emitted files present no dynamic site; remove or re-declare by hand`);
    return;
  }
  mine.forEach((site, index) => {
    const target = found[Math.min(index, found.length - 1)];
    site.file = target.file;
    site.line = target.line;
  });
  if (mine.length > found.length) {
    context.manual.push(`L-16 ${mine.length} declarations for ${context.entry} collapsed onto ${found.length} emitted site(s) (${found.map((f) => `${f.file}:${f.line}`).join(', ')}); drop the duplicates if the lint reports them`);
  }
  context.writeJson(rel, parsed.value, parsed.raw, `L-16 retarget ${mine.length} dynamic-require declaration(s) to the emitted site(s)`);
}

// ---------------------------------------------------------------------------------------------
// packages/ctm/lint/memory-guard-default.config.json (guards[name].file)
// ---------------------------------------------------------------------------------------------

// memory-guard-default-lint checks each declared guard's env name inside the file the config names
// and refuses a declaration whose file no longer reads it. A guard declared on the entry follows
// the read into the emitted file that now holds the env name (first match in manifest order).

// ---------------------------------------------------------------------------------------------
// packages/ctm/lint/test-hygiene-baseline.json (H-5 rows for retargeted tests)
// ---------------------------------------------------------------------------------------------

// `--retarget-tests` turns `fs.readFileSync(<entry>)` into `require('<helpers>/source-slice').readLogicalSource(...)`,
// which tools/test-hygiene-lint.js's H-5 (pure-source-lint) recognises by that helper import; a test
// that never imported or executed the source becomes a visible H-5 violator. The lint's own checkH5
// decides, and the row key is the lint's own `<file>#sha1(line text)[0:10]`, so verify re-derives it.
// This runs AFTER the retarget pass (tools/split-file.js orders apply: emit, retarget, ledgers).
function applyTestHygieneH5(context) {
  const rel = `${CTM}/lint/test-hygiene-baseline.json`;
  const parsed = context.readJson(rel);
  if (!parsed || !parsed.value || !Array.isArray(parsed.value['H-5'])) return;
  // eslint-disable-next-line global-require
  const hygiene = require('../test-hygiene-lint.js');
  const projectRoot = path.join(context.writeRoot, CTM);
  const rows = new Set(parsed.value['H-5']);
  let added = 0;
  const files = [];
  for (const scanRoot of ['tests', 'tests-integration', 'tests-e2e', 'tests-slow']) walkJs(path.join(context.writeRoot, CTM), scanRoot, files);
  for (const testRel of files) {
    const text = readText(context.writeRoot, `${CTM}/${testRel}`) ?? readText(context.root, `${CTM}/${testRel}`);
    if (text === null || !text.includes('readLogicalSource(')) continue;
    // A companion of THIS split, never an unrelated H-5 baseline sweep.
    // Reuse the planner's actual filename resolution; unresolved readers remain lint failures.
    const readProof = require('../test-impact-graph').parseFile(`${CTM}/${testRel}`, text);
    if (readProof.scanError || !readProof.logicalReads.includes(context.entry)) continue;
    for (const violation of hygiene.checkH5(text, projectRoot, testRel)) {
      const lineText = (text.split('\n')[Math.max(0, (violation.line || 1) - 1)] || '').trim();
      const key = `${testRel}#${require('node:crypto').createHash('sha1').update(lineText).digest('hex').slice(0, 10)}`;
      if (rows.has(key)) continue;
      rows.add(key);
      added += 1;
    }
  }
  if (!added) return;
  parsed.value['H-5'] = [...rows].sort((a, b) => a.localeCompare(b));
  context.writeJson(rel, parsed.value, parsed.raw, `L-14b ${added} H-5 row(s) for tests the retarget pass turned into pure-source lints`);
}

function applyBrowserFunctionLedger(context) {
  if (context.manifest?.version === 3 && context.kind === 'browser-classic') return require('./classic-ledgers').applyFunctionLedger(context);
  if (context.manifest?.version === 2 && context.kind === 'browser-iife') {
    require('./function-origins').applyFunctionLedger(context);
  }
}

const HANDLERS = [
  applyTranscriptOpenSites,
  applyOssCrossRequireBaseline,
  applyOssTermBaseline,
  applySourcePins,
  applyMainThreadExemptions,
  applyClientWritePathExemptions,
  applyFileSizeLedgers,
  applyBrowserFunctionLedger,
  applyRafSiteBaseline,
  applyCountBaselines,
  applyReadPoolBaseline,
  applyMemoryDecisionInputs,
  applyDeliveryContract,
  applyClosurePolicy,
  applyOwnershipRegistry,
  applyTestContracts,
  applyGoldens,
  applyTestLedgers,
  applyTestInputHeaders,
  applyDynamicRequires,
  applyMemoryGuardConfig,
  applyLintOwnerCompanions,
  applyTestHygieneH5,
];

// Every ledger path a split can edit. `verify` seeds a temp tree with the PARENT revision of each
// (plus the emitted files) and re-runs applyLedgers there, so the commit's ledger diff is compared
// against what the tool derives rather than against what it wrote.
const STATIC_LEDGER_PATHS = [
  'lint/function-size-baseline.json',
  `${CTM}/lint/transcript-open-baseline.json`,
  `${CTM}/lint/transcript-open.config.json`,
  'lint/oss-isolation-baseline.json',
  'lint/repo-root-join-baseline.json',
  `${CTM}/lint/baseline-owner.config.json`,
  `${CTM}/lint/ddl-outside-runner.config.json`,
  `${CTM}/lint/dependency-rules.json`,
  'lint/file-size.config.json',
  'lint/file-size-baseline.json',
  'lint/file-size-freeze.json',
  `${MEMDA}/lint/file-size.config.json`,
  `${MEMDA}/lint/file-size-baseline.json`,
  `${MEMDA}/lint/file-size-freeze.json`,
  `${CTM}/lint/source-pins.json`,
  `${MEMDA}/lint/source-pins.json`,
  `${CTM}/lib/main-thread-lint-exemptions.json`,
  // The client-write-path-lint exemption ledger (terminal-write/terminal-scan sites), same
  // path-keyed shape as the main-thread exemptions -- its rows are re-keyed onto the emitted files by the same bijection.
  `${CTM}/lib/client-write-path-lint-exemptions.json`,
  `${CTM}/lint/file-size.config.json`,
  `${CTM}/lint/file-size-baseline.json`,
  `${CTM}/lint/file-size-freeze.json`,
  `${CTM}/lint/raf-site-baseline.json`,
  `${CTM}/lint/read-pool-caller-baseline.json`,
  `${CTM}/lint/memory-decision-inputs-baseline.json`,
  `${CTM}/lint/memory-decision-inputs.config.json`,
  `${CTM}/lint/delivery-contract.config.json`,
  'packages/installer/lib/runtime-closure-policy.json',
  'release/ownership-registry.json',
  'tests/test-contracts.json',
  'tests/dynamic-requires.json',
  `${CTM}/lint/memory-guard-default.config.json`,
  `${CTM}/lint/test-hygiene-baseline.json`,
  `${CTM}/lint/delivery-contract.config.json`,
  `${CTM}/tests/quarantine.json`,
  // The project ledgers the test pass
  // writes; verify's UNEXPLAINED check only sees a ledger listed here.
  `${CTM}/lint/test-hygiene-baseline.json`,
  `${CTM}/lint/test-file-count-baseline.json`,
  `${MEMDA}/lint/test-hygiene-baseline.json`,
  `${MEMDA}/lint/test-file-count-baseline.json`,
  'tests/dynamic-requires.json',
  'release/capability-contracts.json',
];

function candidateLedgers(repoRoot = process.cwd()) {
  const paths = new Set(STATIC_LEDGER_PATHS);
  for (const entry of COUNT_BASELINE_LINTS) {
    if (entry.baseline) {
      paths.add(entry.baseline);
      // An explicit ledger is the lint's real path; its config's `baselinePath` may be spelled for a
      // different root (toast-key's is project-relative), so deriving a second path from it would put
      // a ledger that cannot exist in front of verify's byte comparison.
      continue;
    }
    if (!entry.config) continue;
    const parsed = readJson(repoRoot, entry.config);
    const baseline = parsed && parsed.value && parsed.value.baselinePath;
    if (baseline) paths.add(posix(path.posix.join(path.posix.dirname(entry.config), baseline)));
  }
  return [...paths];
}

function applyLedgers(options = {}) {
  const context = buildContext(options);
  context.plan = options.plan || {};
  context.originalSource = options.originalSource;
  context.manifest = options.manifest || null;
  context.kind = (options.manifest && options.manifest.kind) || (options.plan && options.plan.kind) || 'cjs';
  context.countBaselineLints = options.countBaselineLints || null;
  // The independently proven plans of one split batch. Only the count adapters that declare
  // `batchRelocation` consume it, and only when more than one plan is in flight; every other handler
  // and every single-plan caller sees exactly what it saw before.
  context.batchPlans = options.batchPlans || null;
  if (options.ledgerTarget) {
    context.ledgerTarget = require('./ledger-source-view').bindLedgerTarget(options.ledgerTarget, context, options.ledgerItem);
  }
  for (const handler of HANDLERS) {
    try {
      handler(context);
    } catch (error) {
      if (error.code === 'ERR_LEDGER_TARGET_UNUSABLE') throw error;
      // HANDLE: one ledger that cannot be recomputed is reported to the lead, never silently skipped.
      context.manual.push(`${handler.name}: ${error.message}`);
    }
  }
  if (context.ledgerTarget) context.ledgerTarget.leave(context);
  return { edits: context.edits, manual: context.manual, failures: context.failures };
}

// Bounded re-derivation of owner companions without re-emitting code or replaying count lints.
function applyLintOwnerLedgers(options = {}) {
  const context = buildContext(options);
  context.plan = options.plan || {};
  context.originalSource = options.originalSource;
  for (const handler of [applyMainThreadExemptions, applyMemoryGuardConfig, applyLintOwnerCompanions]) {
    handler(context);
  }
  return { edits: context.edits, manual: context.manual, failures: context.failures };
}

module.exports = {
  applyLintOwnerLedgers,
  applyLedgers,
  candidateLedgers,
  relocateTermAllowance,
  serializeLike,
  detectIndent,
  splitExemptionKey,
  findEmittedWithPattern,
  relocationSpecFor,
  countBaselineLints,
  isTestInputHeaderPath,
};

// These ledgers use repository-relative file names, unlike the file-size ledger.
function applyTranscriptOpenSites(context) {
  for (const [rel, key] of [
    [`${CTM}/lint/transcript-open-baseline.json`, 'sites'],
    [`${CTM}/lint/transcript-open.config.json`, 'notTranscript'],
  ]) {
    const parsed = context.readJson(rel);
    if (!parsed || !Array.isArray(parsed.value[key])) continue;
    let changed = 0;
    for (const row of parsed.value[key]) {
      if (!row || row.file !== context.entry) continue;
      const owner = context.names[row.scope];
      if (typeof owner !== 'string' || owner === context.entry || !context.files.includes(owner)) {
        const message = `L-15 ${rel}: no emitted owner for ${context.entry}::${row.scope}`;
        context.manual.push(message); context.failures.push(message);
        continue;
      }
      row.file = owner;
      changed += 1;
    }
    if (changed) context.writeJson(rel, parsed.value, parsed.raw, `L-15 relocate ${changed} transcript-open site(s)`);
  }
}
