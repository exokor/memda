#!/usr/bin/env node
'use strict';

// Source-pin lint. Companion to tools/env-mutation-lint.js /
// tools/tier-placement-lint.js -- same CLI shape, but NO baseline: a pin either holds
// or it doesn't, there is no "pre-existing exception" concept here (pins are a contract, not a
// ratchet).
//
// A "pin" asserts that a target file's (optionally masked) text must/must-not
// match a regex -- the mechanism used to replace ad-hoc `readFileSync` +
// string-contains assertions scattered across integration tests with one
// declarative, fast-failing manifest per project.
//
// A pin target may also be `<logical:<entryRelPath>>`, resolved through tools/logical-source.js
// (the manifest-declared parts of an already-split file, in load order) instead of the file on
// disk. A `<logical:…>` target whose manifest is missing is a `missing-target` (exit 2), exactly
// like a target file that does not exist -- a pin may not silently pass just because its file
// was split. `<dashboard-client>` keeps working exactly as today (a later alias of
// `<logical:packages/ctm/public/index.html>` needs the index.html manifest).
//
// Usage:
//   node tools/source-pin-lint.js --config <pinsPath> [--report] [--only <id>] [--routing <routingPath>]

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { maskNonCode } = require('./lib/lint-mask');

const DASHBOARD_CLIENT_TARGET = '<dashboard-client>';
// A4 virtual sources: the logical pre-split text of an entry file the A4 splitter split into
// sections (`<ctm-server>` is the ctm project's server.js; `<a4:REL>` is any such entry, REL
// relative to the pins' project root). The destination's pins spell these targets, so the lint
// resolves them the same way here -- the alias layer used to live ONLY in the destination's copy of
// this lint, which made that copy unreproducible from tools (the export ledger entry
// `source-pin-lint-ctm-server-target`). Tools' own manifests name no such target, so resolving them
// is a no-op here. `<dashboard-client>` above is the same idea for the dashboard entry.
const CTM_SERVER_TARGET = '<ctm-server>';
const A4_TARGET_RE = /^<a4:(.+)>$/;
const LOGICAL_TARGET_RE = /^<logical:(.+)>$/;

// The absolute entry file an A4 alias names, or null for every other target form.
function virtualEntryPath(target, projectRoot) {
  if (target === CTM_SERVER_TARGET) return path.join(projectRoot, 'server.js');
  const match = A4_TARGET_RE.exec(target);
  return match ? path.resolve(projectRoot, match[1]) : null;
}

// --- Deny-term refs (design rule; name refs + rename transition) -----
// A pin asserting "this file must never name a partner company" used to spell the terms out
// as a literal `mustNot` alternation. This manifest is exported, so the terms CANNOT appear
// in it: a pin names a deny term instead, resolved against the export routing registry. Two
// spellings are accepted, both of them exact (no widening to the whole class, no reorder
// fragility):
//
//   `<class>:<term name>`              -- the term's own neutral `name` field (`company-1`,
//                                        `widget-0`; `[a-z0-9][a-z0-9-]*`), and
//   `<class>:<sha256(term name)[:8]>`  -- the hash form, which keeps a pin readable when the
//                                        name itself is still sensitive.
//
// The tail is read as a NAME unless it is exactly 8 lowercase hex, which is ALWAYS the hash
// form -- an 8-hex-looking name is therefore reachable by hash only (never by name), so the
// ambiguity is resolved identically in every direction and never by lookup order.
//
// Two transitions keep a pin resolvable across a routing.json edit rather than through a
// commit order:
//   * a `<class>:<hex8>` ref also resolves when a term in that class carries
//     `formerNameSha8: ["<hex8>", ...]` -- the term was RENAMED, its old hash still names it;
//   * a term MOVED from `denyTerms.<class>` to `privacy.reviewTerms` (entries `{ class, name,
//     re, ... }`) is looked up there too, by class + name or class + hash.
//
// `formerNameSha8` is a TRANSITION, not a permanent alias (design rule: scheduled,
// not open-ended): once no pin in a manifest names that hash it has earned its keep and must go.
// After a run resolves every pin, each alias no pin in THIS MANIFEST referenced is reported as a
// stderr warning -- a warning only, never a failure and never an exit-code change.
//
// In a tree that HAS routing.json, an unresolvable or malformed ref is a hard failure (exit 2, like
// a missing target), so a pin can never silently lose its term because routing.json renamed, moved
// or dropped one.
//
// BIN/OSS-SYNC IS TOOLS-ONLY. The manifest is exported, the config beside this lint is not, so the
// table is built LAZILY -- only when a manifest actually declares a `mustNotDenyTerms` ref -- and a
// tree without routing.json is a normal state, not an error. Building the table unconditionally made
// every pin in the export fail on an ENOENT for a file the export is defined to route away (L2 row 9).
//
// A PIN WHOSE SUPPORT DATA DOES NOT SHIP IS SKIPPED, NOT FAILED (the same rule for the other half of
// the manifest, `<logical:…>` targets). Two things a pin asserts with are tools-side artefacts the
// export routes away or prunes, and NEITHER of them is a claim about the destination's code:
//
//   * the deny-term REGISTRY (the export routing registry): a tree that does not carry it cannot resolve
//     a single ref. That is not "the registry renamed a term" -- the fail-closed case above -- it is a
//     tree where no pin can be evaluated against a term list at all. Failing the whole chain there
//     reddens the destination on the export's own shape (`b4-models-portkey-no-company-leak-*`), so
//     the pin is SKIPPED and NAMED (`logical-unsplit` / `deny-term-registry-absent`) and every other
//     pin in the manifest is judged as usual.
//   * a plain file a pin marks `exportRoutedAway: true` (the repo-root `.ctm.json`): the export routes
//     it away, so in a tree without it the pin is SKIPPED (`export-routed-away`). Without the flag a
//     missing plain target is still a `missing-target` (exit 2).
//   * a `<logical:X>` target's split MANIFEST (lint/split-manifests/<slug>.json): tools' split of an
//     entry whose bodies route to a personal bucket arrives as a ledger the sync PRUNES
//     (sync/parts/07-dest-artifacts.js), so the destination holds X as an ordinary, unsplit file. The
//     pin describes a split this tree never received (the `hotkey-…` pin names
//     `packages/installer/bin/create-memda.js`, whose destination path collides with an unsplit file), so
//     reading X as a logical source would pin a file that is not the one the pin describes.
//
// The skip is judged STRUCTURALLY, so tools keeps failing closed: a `<logical:X>` target with no
// manifest is skipped only while X is NOT a split entry in this tree -- i.e. its own file carries none
// of the split-entry headers the emitter writes (tools/split-file/emit-cjs.js, emit-browser-iife.js, the
// classic V3 marker). An entry file that IS a split loader without its manifest is a LOST split, which
// stays a `missing-target` (exit 2), exactly as before; an entry file the tree does not carry at all
// is not skipped either.
const TERM_NAME_SOURCE = '[a-z0-9][a-z0-9-]*';
const DENY_TERM_REF_RE = new RegExp(`^([A-Za-z][A-Za-z0-9_-]*):(${TERM_NAME_SOURCE})$`);
const TERM_NAME_RE = new RegExp(`^${TERM_NAME_SOURCE}$`);
const HASH_REF_RE = /^[0-9a-f]{8}$/;

function termHash(name) {
  return crypto.createHash('sha256').update(name).digest('hex').slice(0, 8);
}

// The ref keys a routing config resolves, in two maps: `names` is `<class>:<term name>` and
// `hashes` is `<class>:<sha8>`. Two maps, not one, because an 8-hex tail is always read as the
// hash form -- a term whose own name looks like 8 hex is registered under its hash only. Each
// `formerNameSha8` alias is also recorded in `transitions`, with the term it belongs to, so the
// run can report the ones no pin referenced (see unreferencedTransitionWarnings).
function buildDenyTermTable(routing) {
  const names = new Map();
  const hashes = new Map();
  const transitions = [];
  const add = (kind, term, where) => {
    if (typeof kind !== 'string' || !kind) throw new Error(`routing.json ${where}: term has no class`);
    if (!term || typeof term.name !== 'string' || !term.name) throw new Error(`routing.json ${where}: term has no name`);
    if (typeof term.re !== 'string') throw new Error(`routing.json ${where} ${term.name}: term has no re`);
    // A term whose name is not a ref-legal label (e.g. `example.internal`) has no name key; its hash key below
    // is the only way a pin can name it.
    if (TERM_NAME_RE.test(term.name)) names.set(`${kind}:${term.name}`, term.re);
    hashes.set(`${kind}:${termHash(term.name)}`, term.re);
    const former = term.formerNameSha8;
    if (former === undefined) return;
    if (!Array.isArray(former) || former.some((sha) => typeof sha !== 'string' || !HASH_REF_RE.test(sha))) {
      throw new Error(`routing.json ${where} ${term.name}: formerNameSha8 must be an array of 8-lowercase-hex sha256 prefixes`);
    }
    for (const sha of former) {
      hashes.set(`${kind}:${sha}`, term.re);
      transitions.push({ class: kind, name: term.name, hash: sha });
    }
  };
  for (const [kind, list] of Object.entries(routing.denyTerms || {})) {
    if (kind.startsWith('_') || !Array.isArray(list)) continue;
    for (const term of list) add(kind, term, `denyTerms.${kind}`);
  }
  // A term moved out of denyTerms keeps its pins: privacy.reviewTerms entries carry their own
  // `class`, so the same `<class>:<name|sha8>` keys are built from them.
  const reviewTerms = (routing.privacy && routing.privacy.reviewTerms) || [];
  if (!Array.isArray(reviewTerms)) throw new Error('routing.json privacy.reviewTerms must be an array');
  for (const term of reviewTerms) add(term && term.class, term, 'privacy.reviewTerms');
  return { names, hashes, transitions };
}

const ROUTING_RELPATH = path.join('export', 'routing.json');
// undefined = not read yet; null = this tree has no routing.json; an object = the built table.
let denyTermTableCache;

// The routing config beside this lint, read lazily and at most once per process. The export tooling is
// tools-only -- the OSS export routes the whole directory away -- so a tree without it is a normal
// state, not an error: the caller (`evaluatePins`) reports a named finding for the pins that need a
// term and evaluates every other pin normally. A file that is present but unparseable still throws.
function loadDenyTermTable() {
  if (denyTermTableCache === undefined) {
    const routingPath = path.join(__dirname, ROUTING_RELPATH);
    let config = null;
    try {
      config = JSON.parse(fs.readFileSync(routingPath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    denyTermTableCache = config === null ? null : buildDenyTermTable(config);
  }
  return denyTermTableCache;
}

// An injected `routing` config is never cached (the tests hand in a synthetic one); production
// reads the config beside this lint, exactly once per process. Returns null in a tree that has no
// routing.json (see loadDenyTermTable) -- the caller decides what a pin that needs a term reports.
function denyTermTable(routing) {
  return routing ? buildDenyTermTable(routing) : loadDenyTermTable();
}

// Resolves `refs` against an already-built table. Throws on an unknown or malformed ref.
function resolveRefsWithTable(refs, table) {
  return (refs || []).map((ref) => {
    const match = typeof ref === 'string' ? DENY_TERM_REF_RE.exec(ref) : null;
    if (!match) {
      throw new Error(`malformed deny-term ref ${JSON.stringify(ref)} (want <class>:<sha256(term name)[:8]> or <class>:<term name>)`);
    }
    const [, kind, tail] = match;
    const source = (HASH_REF_RE.test(tail) ? table.hashes : table.names).get(`${kind}:${tail}`);
    if (!source) throw new Error(`deny-term ref ${ref} resolves to no term in tools/export/routing.json`);
    return { ref, source };
  });
}

// The reason a pin that needs a deny term reports in a tree without routing.json. Named finding,
// exit 2 for that pin: a pin must never silently lose the term it is guarding (see the header).
// Kept for `resolveDenyTermRefs` (the throwing entry point the tests drive); `evaluatePins` skips
// such a pin instead of failing it (the reason below says why).
function missingRoutingReason(refs) {
  return `deny-term ref ${refs.join(', ')} cannot be resolved: tools/export/routing.json is not in this tree `
    + '(tools/export is tools-only and not exported)';
}

// The reason a pin is SKIPPED in a tree whose deny-term registry does not ship: no ref can be
// resolved here, so there is nothing to judge (see the header). A skip is reported and named, never
// silent, and never changes the run's exit code.
function absentRegistryReason(refs) {
  return `deny-term ref ${refs.join(', ')} is not evaluated here: the deny-term registry tools/export/routing.json `
    + 'is not in this tree (tools/export is tools-only and not exported)';
}

// The reason a `<logical:X>` pin is SKIPPED in a tree that does not split X: the manifest the target
// needs was pruned with the split bodies it named (see the header), so this tree holds X as an
// ordinary file. A skip is reported and named, never silent.
// The reason an opted-in plain-file pin is SKIPPED in a tree that does not carry its target.
function exportRoutedAwayReason(target) {
  return `this tree does not carry ${target}: the pin is marked exportRoutedAway (the public export routes it away)`;
}

function unsplitEntryReason(entry) {
  return `this tree does not split ${entry}: it carries no lint/split-manifests manifest for it `
    + '(the split bodies route to a bucket this tree does not carry)';
}

// The split-entry headers the emitters write (tools/split-file/emit-cjs.js, emit-browser-iife.js) and
// the classic V3 marker tools/repo-root-join-lint.js reads: a file carrying one of them HAS been split
// by this tree, so its missing manifest is a lost split rather than an unsplit file.
const SPLIT_ENTRY_HEADERS = Object.freeze([
  '// Split entry loader for ',
  '// @split-browser-entry v2',
  '// @split-classic-entry v3',
]);

// Does the tree this pin runs in split `entry`? False when `entry`'s own file is an ordinary file
// (no split-entry header) -- the export pruned the manifest and kept the unsplit file. True when the
// file carries a split-entry header, and true when the file is not there at all: an entry this tree
// does not carry is the reader's own missing-target, never a skip.
function splitsEntry(entry, projectRoot) {
  let text;
  try {
    text = fs.readFileSync(path.resolve(logicalRoot(projectRoot), entry), 'utf8');
  } catch {
    return true; // HANDLE: no file to judge -- let targetExists/targetRecord report the missing target
  }
  return SPLIT_ENTRY_HEADERS.some((header) => text.startsWith(header));
}

// Resolves a pin's `mustNotDenyTerms` into regex sources. The optional second argument is the
// routing config to resolve against (default: the one beside this lint) -- the seam the tests
// inject a synthetic config through. Throws when this tree has no routing.json at all.
function resolveDenyTermRefs(refs, routing) {
  const table = denyTermTable(routing);
  if (!table) throw new Error(missingRoutingReason(refs || []));
  return resolveRefsWithTable(refs, table);
}

// One message per `formerNameSha8` alias `refs` never names: the alias resolves (so the pins it
// was kept for can still be written), but nothing in this manifest needs it any more. Judged by
// the ref string alone -- `<class>:<hash>` -- so it is the same answer whatever the table holds
// and in whatever order the pins ran. Callers print these; they are warnings, not failures.
function unreferencedTransitionWarnings(table, refs) {
  const named = new Set((refs || []).filter((ref) => typeof ref === 'string'));
  return table.transitions
    .filter((alias) => !named.has(`${alias.class}:${alias.hash}`))
    .map((alias) => `[source-pin] warning: routing.json ${alias.class} ${alias.name}: formerNameSha8 `
      + `${alias.hash} is no longer referenced by any pin in this manifest -- remove it (transition cleanup)`);
}

// '<logical:X>' -> 'X'; null for every other target form.
function logicalTargetEntry(target) {
  if (typeof target !== 'string') return null;
  const match = LOGICAL_TARGET_RE.exec(target);
  return match ? match[1] : null;
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function loadPins(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: source-pin-lint.js --config <pinsPath> [--report] [--only <id>] [--routing <routingPath>]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, '..');
  const pins = Array.isArray(config.pins) ? config.pins : [];
  return { projectRoot, pins };
}

// The routing config to resolve deny-term refs against: the one beside this lint unless
// `--routing <path>` names another (the seam the tests point at a synthetic config).
function loadRouting(args) {
  const requested = option(args, '--routing');
  return requested ? JSON.parse(fs.readFileSync(path.resolve(requested), 'utf8')) : null;
}

// A `<logical:<entryRelPath>>` target is REPO-root-relative (the manifest lives at
// <repoRoot>/lint/split-manifests, tools/logical-source.js MANIFEST_DIR_SEGMENTS), whereas `projectRoot`
// is the config's project (packages/ctm/ or packages/agent/ -- or the repo root itself for a config at
// <root>/lint/). Resolving the logical target against the project root made every
// `<logical:packages/ctm/server.js>` pin fail with "no split manifest". The repo
// root is found the way tools/logical-source.js repoRoot() finds it -- the nearest ancestor holding
// `.git` or `.gitattributes` -- but walking up from the CONFIG's project, so a sandbox or a temp
// fixture repo resolves to itself rather than to the checkout that holds this lint.
function logicalRoot(projectRoot) {
  const start = path.resolve(projectRoot);
  const ancestors = [];
  for (let current = start; ; current = path.dirname(current)) {
    ancestors.push(current);
    if (path.dirname(current) === current) break;
  }
  // The manifest directory itself wins (a tree that already holds splits); then the repository
  // (`.git`); then a `.gitattributes`-marked fixture root. packages/ctm/ carries its own
  // .gitattributes, so that marker alone would stop one level too early for a subproject config.
  for (const marker of [path.join('lint', 'split-manifests'), '.git', '.gitattributes']) {
    const hit = ancestors.find((dir) => fs.existsSync(path.join(dir, marker)));
    if (hit) return hit;
  }
  return start;
}

function readTargetText(target, projectRoot, { masked = false } = {}) {
  if (target === DASHBOARD_CLIENT_TARGET) {
    // eslint-disable-next-line global-require
    const { readDashboardClientSource } = require('../packages/ctm/bin/dashboard-client-source');
    return readDashboardClientSource(projectRoot);
  }
  const virtualEntry = virtualEntryPath(target, projectRoot);
  if (virtualEntry) {
    // eslint-disable-next-line global-require
    const { readVirtualSource } = require('./lib/a4-virtual');
    return readVirtualSource(virtualEntry);
  }
  const logicalEntry = logicalTargetEntry(target);
  if (logicalEntry) {
    // eslint-disable-next-line global-require
    const logical = require('./logical-source.js');
    return masked
      ? logical.readLogicalSourceMasked(logicalEntry, { root: logicalRoot(projectRoot) })
      : logical.readLogicalSource(logicalEntry, { root: logicalRoot(projectRoot) });
  }
  const abs = path.resolve(projectRoot, target);
  return fs.readFileSync(abs, 'utf8');
}

function targetExists(target, projectRoot) {
  if (target === DASHBOARD_CLIENT_TARGET) return true;
  const virtualEntry = virtualEntryPath(target, projectRoot);
  if (virtualEntry) return fs.existsSync(virtualEntry);
  const logicalEntry = logicalTargetEntry(target);
  if (logicalEntry) {
    // eslint-disable-next-line global-require
    const { manifestFor } = require('./logical-source.js');
    return manifestFor(logicalEntry, { root: logicalRoot(projectRoot) }) !== null;
  }
  return fs.existsSync(path.resolve(projectRoot, target));
}

function missingTargetReason(target) {
  const logicalEntry = logicalTargetEntry(target);
  return logicalEntry ? `no split manifest for ${logicalEntry}` : 'target file does not exist';
}

function targetRecord(target, projectRoot) {
  const raw = readTargetText(target, projectRoot);
  // A logical target is masked through readLogicalSourceMasked; a file
  // target keeps its single read + local mask, so one target is still read exactly once.
  const masked = logicalTargetEntry(target) ? readTargetText(target, projectRoot, { masked: true }) : maskNonCode(raw);
  return { raw, masked };
}

function evaluatePins(pins, projectRoot, { only, routing } = {}) {
  const selected = only ? pins.filter((p) => p.id === only) : pins;
  // The deny-term table is built only when the MANIFEST declares a ref (judged on all pins, so a
  // `--only` run keeps the whole-manifest warning contract below). A manifest that names no term --
  // memda's, and every fixture -- never reads routing.json at all, which is what lets this lint run
  // in the OSS export, where the export tooling does not exist.
  const table = pins.some((pin) => (pin.mustNotDenyTerms || []).length) ? denyTermTable(routing) : null;
  const targets = new Map(); // target -> { raw, masked } | { missing: true }
  const failures = [];
  // REPORT: pins this tree cannot evaluate at all, because the support the pin asserts with is not
  // exported (a deny-term registry, a split manifest). Skipped, named, and never a failure -- the
  // manifest is exported and the two support files are not (see the header).
  const skipped = [];
  const skip = (pin, target, kind, reason) => { skipped.push({ pin, target, kind, reason }); };

  for (const pin of selected) {
    const target = pin.target;
    const refs = pin.mustNotDenyTerms || [];
    let denyTermRefs = [];
    if (refs.length) {
      // A tree without routing.json cannot resolve a single ref, so this pin is SKIPPED (named) and
      // every other pin is still evaluated: the manifest is exported, the term list is not.
      if (!table) {
        skip(pin, target, 'deny-term-registry-absent', absentRegistryReason(refs));
        continue;
      }
      // The table IS here, so an unresolvable or malformed ref is a real finding (exit 2): a pin may
      // not silently lose the term it guards because the registry renamed, moved or dropped one.
      try {
        denyTermRefs = resolveRefsWithTable(refs, table);
      } catch (err) {
        failures.push({ pin, target, kind: 'deny-term-unresolved', reason: err.message });
        continue;
      }
    }
    if (!targets.has(target)) {
      targets.set(target, targetExists(target, projectRoot) ? targetRecord(target, projectRoot) : { missing: true });
    }
    const entry = targets.get(target);
    if (entry.missing) {
      // A logical target whose manifest this tree does not carry is a split this tree never received
      // (its bodies route away, so the sync pruned the ledger): SKIPPED, named. A logical target in a
      // tree that DOES split the entry -- its file still carries a split-entry header -- keeps the
      // fail-closed finding, and so does a plain file target (see the header).
      const logical = logicalTargetEntry(target);
      if (logical && !splitsEntry(logical, projectRoot)) {
        skip(pin, target, 'logical-unsplit', unsplitEntryReason(logical));
        continue;
      }
      // A plain-file pin that OPTS IN with `exportRoutedAway: true` asserts on a file the public export
      // routes away by design (e.g. the repo-root `.ctm.json`, landing and box config): SKIPPED, named.
      // Opt-in per pin, so every other missing plain target still fails closed.
      if (!logical && pin.exportRoutedAway === true) {
        skip(pin, target, 'export-routed-away', exportRoutedAwayReason(target));
        continue;
      }
      failures.push({ pin, target, kind: 'missing-target', reason: missingTargetReason(target) });
      continue;
    }
    const text = pin.raw ? entry.raw : entry.masked;
    for (const mustStr of pin.must || []) {
      const re = new RegExp(mustStr, pin.flags === undefined ? 'm' : pin.flags);
      if (!re.test(text)) failures.push({ pin, target, kind: 'must-missing', pattern: mustStr });
    }
    for (const mustNotStr of pin.mustNot || []) {
      const re = new RegExp(mustNotStr, pin.flags === undefined ? 'm' : pin.flags);
      if (re.test(text)) failures.push({ pin, target, kind: 'mustnot-found', pattern: mustNotStr });
    }
    // A deny-term ref reports the REF, never the resolved term: the same reason the term is
    // not in the manifest applies to anything this lint prints or logs.
    for (const { ref, source } of denyTermRefs) {
      if (new RegExp(source, pin.flags === undefined ? 'm' : pin.flags).test(text)) {
        failures.push({ pin, target, kind: 'mustnot-found', pattern: ref });
      }
    }
  }

  // Judged against the whole MANIFEST, not the `--only` subset: a run checks one manifest, and a
  // targeted run must not invent a warning for every alias the other pins happen to name. A tree
  // without the table (no refs, or no routing.json) has no aliases to judge: no warnings.
  const warnings = table
    ? unreferencedTransitionWarnings(table, pins.flatMap((pin) => pin.mustNotDenyTerms || []))
    : [];
  return { failures, warnings, skipped, targetCount: targets.size, pinCount: selected.length };
}

function main() {
  const start = Date.now();
  const args = process.argv.slice(2);
  const { projectRoot, pins } = loadPins(args);
  const only = option(args, '--only');
  const { failures, warnings, skipped, targetCount, pinCount } = evaluatePins(pins, projectRoot, { only, routing: loadRouting(args) });

  // Advisory only: a spent formerNameSha8 alias never changes the verdict (exit code) below.
  for (const warning of warnings) console.error(warning);
  // A skipped pin is NAMED, never silent -- and never changes the verdict (the support it asserts
  // with is not exported; see the header).
  for (const s of skipped) console.error(`[source-pin] SKIP ${s.pin.id} ${s.target}: ${s.reason}`);

  if (args.includes('--report')) {
    const ms = Date.now() - start;
    console.log(`[source-pin] ${pinCount} pins over ${targetCount} targets, ${ms}ms`
      + (skipped.length ? `, ${skipped.length} skipped` : ''));
    return;
  }

  let hardExit = 0;
  for (const failure of failures) {
    const { pin, target } = failure;
    if (failure.kind === 'deny-term-unresolved') {
      console.error(`[source-pin] FAIL ${pin.id} ${target}: ${failure.reason}`);
      hardExit = 2;
      continue;
    }
    if (failure.kind === 'missing-target') {
      console.error(`[source-pin] FAIL ${pin.id} ${target}: ${failure.reason || 'target file does not exist'}`);
      hardExit = 2;
      continue;
    }
    const label = failure.kind === 'must-missing'
      ? `must /${failure.pattern}/ not found`
      : `mustNot /${failure.pattern}/ found`;
    console.error(`[source-pin] FAIL ${pin.id} ${target}: ${label} (why: ${pin.why || ''}; from: ${pin.from || ''})`);
  }

  if (failures.length) {
    process.exitCode = hardExit || 1;
    return;
  }
  console.log(`[source-pin] ok (${pinCount} pins over ${targetCount} targets`
    + (skipped.length ? `, ${skipped.length} skipped` : '') + ')');
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[source-pin] ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  loadPins, evaluatePins, readTargetText, targetExists, missingTargetReason, logicalTargetEntry, DASHBOARD_CLIENT_TARGET,
  resolveDenyTermRefs, termHash, splitsEntry, SPLIT_ENTRY_HEADERS, CTM_SERVER_TARGET, virtualEntryPath,
};
