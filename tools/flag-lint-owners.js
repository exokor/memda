'use strict';

// Canonical logical-owner resolution for tools/flag-lint.js.
//
// After the mechanical split a logical file is no longer one physical file: it is a generated loader
// plus a generated state file plus the parts/init members that hold its authored statements
// (lint/split-manifests/<slug>.json next to the plan of record in lint/split-plans/). The flag
// ratchet's unit is the LOGICAL owner — one original file that may read one set of flag names.
//
// What is claimed, and where the authority comes from:
//
//   * A manifest is eligible by the ORIGINAL LOGICAL ENTRY's own configured eligibility. The move
//     renames the directory a root used to match (CTM's `api-*.js` glob matches `api-prompts.js` but
//     not `api-prompts/parts/**`), so a member must never have to satisfy the config's roots again:
//     once the entry is eligible, the owner's complete member model is covered through the owner's
//     row. Without this, 50 legitimate `api-prompts.js` flags silently leave the scan.
//   * The owner's row comes from the canonical reader `tools/logical-source.js#readLogicalSource`, i.e.
//     the maintained AUTHORED program: the emitted statements put back in their original positions
//     with the surface rewrites undone, and the two files the emitter writes end to end (the
//     loader and the state file) left out. The original logical allowance covers moved authored
//     source; it does not cover arbitrary current scaffold, so a flag read that exists only in the
//     generated loader or state is REFUSED rather than folded into the owner's set.
//   * Raw `{normalized:false}` concatenation is NOT used: it needs no plan, validates nothing, and
//     would authorize an already-allowed flag at a brand-new generated read owner.
//
// Authority is a proof, never a path prefix or a scan key:
//   manifest + plan of record (same entry/kind, sha256 == manifest.planSha256) + the exact complete
//   member model the plan implies + unique physical ownership + every proof file and every path
//   segment reached through real (unlinked) directories and files.
//
// Fail closed (throw) — an unprovable or ambiguous family must never become a smaller clean count:
// unparsable/invalid manifest, two manifests for one entry, missing/mismatched plan, unsupported
// kind, missing/extra/duplicate member, a member escaping the project root, a member the config
// EXCLUDES (a partially excluded family is ambiguous), a missing or linked proof file/ancestor, a
// scaffold file or discarded generated header that reads a flag. Unclaimed ordinary inputs keep their previous physical semantics.
//
// Node builtins plus tools/logical-source.js and packages/shared/repo-root.js only; nothing here writes.

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { planPathFor, readLogicalSource, generatedHeaderText } = require('./logical-source');
const { resolveRepoRoot } = require('../packages/shared/repo-root');

const MANIFEST_DIR = ['lint', 'split-manifests'];
const PLAN_DIR = ['lint', 'split-plans'];
const OWNER_EXTENSIONS = ['.js', '.cjs', '.mjs'];
const SHA256_HEX = /^[a-f0-9]{64}$/;
// camelCase / snake_case kinds the canonical splitter emits; anything else proves nothing.
const SUPPORTED_KINDS = ['cjs', 'node-test', 'node-test-shared', 'browser-iife'];

function relativePath(value) {
  return typeof value === 'string' && value !== '' && !value.includes('\\') && !value.includes('\0')
    && !path.posix.isAbsolute(value) && !/^[A-Za-z]:/.test(value)
    && path.posix.normalize(value) === value && value !== '..' && !value.startsWith('../');
}

function projectRelative(projectRoot, absolute) {
  return path.relative(projectRoot, absolute).split(path.sep).join('/');
}

function insideRoot(relative) {
  return relative !== '' && relative !== '..' && !relative.startsWith('../') && !path.posix.isAbsolute(relative);
}

// lstat every segment from `root` down to `rel`: an ancestor must be a real directory and the last
// segment a real file. A symlink anywhere on the path (including a dangling one) is refused, and so
// is any other kind (fifo, socket, device).
function assertRealPath(root, rel, { directory = false, optional = false } = {}) {
  if (!relativePath(rel)) throw new Error(`flag-lint: unsafe split owner path ${JSON.stringify(rel)}`);
  const segments = rel.split('/');
  let current = root;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const last = index === segments.length - 1;
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      if (optional) return null; // ancestors reached so far were lstat-checked; no following links
      throw new Error(`flag-lint: missing split owner ${last ? 'file' : 'directory'} ${path.relative(root, current)}`);
    }
    if (stat.isSymbolicLink()) throw new Error(`flag-lint: linked split owner path ${path.relative(root, current)}`);
    const wantDirectory = last ? directory : true;
    if (wantDirectory && !stat.isDirectory()) throw new Error(`flag-lint: split owner directory is not a directory ${path.relative(root, current)}`);
    if (!wantDirectory && !stat.isFile()) throw new Error(`flag-lint: split owner file is not a regular file ${path.relative(root, current)}`);
  }
  return current;
}

// The exact member model a plan of record implies — the same rule tools/repo-root-join-lint.js and
// tools/split-file/relocate-test-family.js apply.
function plannedMembers(plan) {
  if (plan.kind === 'node-test') return (plan.fragments || []).map((fragment) => fragment.path);
  const layout = plan.layout;
  const members = [path.posix.join(layout.dir, layout.state)];
  for (const group of ['parts', 'init']) {
    for (const item of plan[group] || []) {
      members.push(path.posix.join(layout.dir, layout[group] || group, `${item.id}.js`));
    }
  }
  return plan.kind === 'browser-iife' ? members : [plan.entry, ...members];
}

// The files the emitter writes end to end (tools/logical-source.js `normalizationContext.generated`).
// They exist only for the plan layouts that emit a generated loader/state pair.
function generatedScaffold(plan) {
  if (plan.kind === 'browser-iife' || !plan.layout || typeof plan.layout.dir !== 'string'
    || typeof plan.layout.state !== 'string') return [];
  const scaffold = [path.posix.join(plan.layout.dir, plan.layout.state)];
  if (plan.kind !== 'node-test') scaffold.push(plan.entry);
  return scaffold;
}

// The relocation destinations the plan's layout implies, in THIS config's own coordinate space — the
// same spelling tools/split-file/ledgers-count.js#relocationSpecFor builds, so a recorded relocation
// row can be matched to its owner EXACTLY (never by string prefix).
function ownerDestinations(root, projectRoot, plan) {
  if (!plan.layout || typeof plan.layout.dir !== 'string') return null;
  const dir = projectRelative(projectRoot, path.resolve(root, plan.layout.dir));
  if (!insideRoot(dir)) return null;
  return [path.posix.join(dir, plan.layout.parts || 'parts'),
    path.posix.join(dir, plan.layout.init || 'init')];
}

// resolveOwners runs twice per lint invocation over an unchanged tree: once to build the model and
// once more to prove the model did not change during the scan. readManifestNames (which parses every
// manifest and re-emits each browser-classic owner from source) and the per-owner readLogicalSource
// view are pure functions of the files on disk, so both are memoized here. Each memo is keyed by the
// mtime+size of the exact inputs it read, so an added, removed, replaced or edited input is never
// served a stale answer -- the same freshness contract the logical-source reader already applies to
// its own view cache. The caller's byte-level re-read of every proof file (stabilization-owned-flag-
// accessors.js `snapshots`) still runs and still refuses a changed family.
const manifestNamesCache = new Map(); // root -> { stamp, names }; one row per root, capped below.
const MANIFEST_NAMES_CACHE_MAX = 8;

function manifestDirectoryStamp(root) {
  const dir = path.join(root, ...MANIFEST_DIR);
  let dirStat = null;
  try {
    dirStat = fs.lstatSync(dir);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (!dirStat) return null;
  const rows = fs.readdirSync(dir, { withFileTypes: true }).map((entry) => {
    let stat = null;
    try {
      stat = fs.statSync(path.join(dir, entry.name));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const kind = entry.isSymbolicLink() ? 'link' : entry.isFile() ? 'file' : entry.isDirectory() ? 'dir' : 'other';
    return `${entry.name}\u0000${kind}\u0000${stat ? `${stat.mtimeMs}:${stat.size}` : '-'}`;
  });
  rows.sort();
  return `${dirStat.mtimeMs}:${dirStat.size}\n${rows.join('\n')}`;
}

function readManifestNames(root) {
  const manifestStamp = manifestDirectoryStamp(root);
  const memo = manifestNamesCache.get(root);
  if (memo && memo.stamp === manifestStamp) return memo.names;
  const dir = path.join(root, ...MANIFEST_DIR);
  assertRealPath(root, MANIFEST_DIR.join('/'), { directory: true });
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.name.endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name));
  const inventory = entries.map((entry) => {
    if (entry.isSymbolicLink() || !entry.isFile()) throw new Error(`flag-lint: split owner manifest is not a regular file ${entry.name}`);
    const file = path.join(dir, entry.name);
    const bytes = fs.readFileSync(file);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes)) throw new Error(`flag-lint: invalid UTF8 split owner manifest ${entry.name}`);
    return { file: `${MANIFEST_DIR.join('/')}/${entry.name}`, text };
  });
  // The existing canonical catalog distinguishes owner manifests from a v2 browser's
  // source/plan-bound logical record. Never classify by a `.logical.json` suffix.
  const { metadataCatalog } = require('./split-file/relocate-test-family');
  const catalog = metadataCatalog(inventory, rel => {
    const file = assertRealPath(root, rel), bytes = fs.readFileSync(file), text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes)) throw new Error(`invalid UTF8 split owner proof ${rel}`);
    return text;
  });
  if (catalog.errors.length) throw new Error(`flag-lint: invalid split owner metadata: ${catalog.errors.join('; ')}`);
  const names = catalog.owners.map(({ file, value: parsed }) => {
    if (!relativePath(parsed.entry) || !Array.isArray(parsed.files)
      || parsed.files.some(member => !relativePath(member))) {
      throw new Error(`flag-lint: invalid split owner manifest ${path.basename(file)}`);
    }
    return { name: path.basename(file), manifest: parsed };
  });
  manifestNamesCache.set(root, { stamp: manifestStamp, names });
  while (manifestNamesCache.size > MANIFEST_NAMES_CACHE_MAX) {
    manifestNamesCache.delete(manifestNamesCache.keys().next().value);
  }
  return names;
}

// The canonical AUTHORED view of one logical entry. readLogicalSource is asked for a fresh read
// (it drops its own stat-based memo on purpose, so a same-size same-mtime edit cannot be laundered
// through it); this memo sits ABOVE that call and re-reads only the mtime+size of the exact inputs,
// so the second resolve pass over an unchanged tree is a hit and a genuinely edited file is a miss.
const ownerViewCache = new Map(); // `${root}\0${entry}` -> { stamp, view }
// A view is a whole authored program, so the memo is capped (oldest-first) rather than left
// unbounded: a long-lived process that resolves many roots must not retain every view it ever saw.
// The working set is one root's owners (well under the cap), and the second resolve pass re-reads
// that same set in the same order, so a rebuild fits without evicting itself.
const OWNER_VIEW_CACHE_MAX = 512;

function ownerViewStamp(root, manifest) {
  const inputs = [...(manifest.files || []), planPathFor(manifest.entry)];
  return inputs.map((rel) => {
    let stat = null;
    try {
      stat = fs.statSync(path.resolve(root, rel));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return `${rel}:${stat ? `${stat.mtimeMs}:${stat.size}` : '-'}`;
  }).join('|');
}

function readOwnerView(root, manifest) {
  const key = `${root}\0${manifest.entry}`;
  const stamp = ownerViewStamp(root, manifest);
  const memo = ownerViewCache.get(key);
  if (memo && memo.stamp === stamp) {
    ownerViewCache.delete(key); // move to most-recently-used
    ownerViewCache.set(key, memo);
    return memo.view;
  }
  const view = readLogicalSource(manifest.entry, { root, fresh: true });
  ownerViewCache.set(key, { stamp, view });
  while (ownerViewCache.size > OWNER_VIEW_CACHE_MAX) {
    ownerViewCache.delete(ownerViewCache.keys().next().value);
  }
  return view;
}

// resolveOwners({ projectRoot, isSelected, isExcluded, scanText }) -> Map<logical key, owner>
//
//   owner = { key, entry, planPath, manifestPath, destinations, view, scaffold: [{ rel, names }] }
//
// `view` is the canonical AUTHORED source of the owner; `scaffold` lists the generated files that
// the reader drops, with the flag names each of them reads (empty means the scaffold is clean).
// `isSelected(rel)`/`isExcluded(rel)` are the CALLER's own roots + excludes decisions, so the proof
// can never claim a file the configured scan would have treated differently.
function resolveOwners({ projectRoot, isSelected, isExcluded, scanText }) {
  let root;
  try {
    root = resolveRepoRoot(projectRoot);
  } catch (error) {
    if (error?.message?.startsWith('REPO_ROOT_NOT_FOUND')) return new Map(); // ordinary non-repo tree
    throw error;
  }
  if (!fs.lstatSync(root).isDirectory() || fs.realpathSync(root) !== path.resolve(root)) {
    throw new Error(`flag-lint: linked split owner root ${root}`);
  }
  const planDir = path.join(root, ...PLAN_DIR);
  // lstat, not stat: a MANIFEST DIRECTORY that is a symlink (dangling or not) is not this tree's
  // ownership record, and silently treating it as absent would fall back to physical scanning.
  let manifestDir = null;
  try {
    manifestDir = fs.lstatSync(path.join(root, ...MANIFEST_DIR));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (!manifestDir) {
    let planDirStat = null;
    try {
      planDirStat = fs.lstatSync(planDir);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (planDirStat) {
      // A plans directory with no manifests is a half-written split: never silently physical.
      throw new Error(`flag-lint: ${PLAN_DIR.join('/')} exists without ${MANIFEST_DIR.join('/')} in ${root}`);
    }
    return new Map();
  }
  assertRealPath(root, PLAN_DIR.join('/'), { directory: true });

  const owners = new Map();
  const claims = new Map();
  for (const { name, manifest } of readManifestNames(root)) {
    if (!OWNER_EXTENSIONS.includes(path.posix.extname(manifest.entry))) continue;
    const key = projectRelative(projectRoot, path.resolve(root, manifest.entry));
    const entrySelected = insideRoot(key) && isSelected(key);
    const entryExcluded = isExcluded(key);
    if (!entrySelected && !entryExcluded) continue; // another project / not this config's scope

    const planRel = planPathFor(manifest.entry);
    assertRealPath(root, planRel);
    const planBytes = fs.readFileSync(path.resolve(root, planRel));
    let plan;
    try {
      plan = JSON.parse(planBytes.toString('utf8'));
    } catch (error) {
      throw new Error(`flag-lint: unreadable split owner plan ${planRel}: ${error.message}`);
    }
    if (plan.version !== 1 || manifest.version !== 1 || !SHA256_HEX.test(String(plan.sourceSha256 || ''))) {
      throw new Error(`flag-lint: invalid split owner schema/source binding for ${manifest.entry}`);
    }
    if (plan.entry !== manifest.entry || plan.kind !== manifest.kind) {
      throw new Error(`flag-lint: split owner plan mismatch for ${manifest.entry} (${planRel})`);
    }
    if (!SUPPORTED_KINDS.includes(plan.kind)) throw new Error(`flag-lint: unsupported split owner kind ${plan.kind} (${planRel})`);
    if (!SHA256_HEX.test(String(manifest.planSha256 || ''))
      || createHash('sha256').update(planBytes).digest('hex') !== manifest.planSha256) {
      throw new Error(`flag-lint: split owner plan digest does not bind for ${manifest.entry} (${planRel})`);
    }
    let expected;
    try {
      expected = plannedMembers(plan);
    } catch (error) {
      throw new Error(`flag-lint: split owner plan unusable for ${manifest.entry}: ${error.message}`);
    }
    const members = manifest.files;
    if (new Set(members).size !== members.length || new Set(expected).size !== expected.length
      || JSON.stringify([...members].sort()) !== JSON.stringify([...expected].sort())) {
      throw new Error(`flag-lint: split owner member mismatch for ${manifest.entry} (${name})`);
    }
    if (plan.kind !== 'node-test' && manifest.state !== path.posix.join(plan.layout.dir, plan.layout.state)) {
      throw new Error(`flag-lint: split owner state mismatch for ${manifest.entry} (${name})`);
    }
    if (owners.has(key)) throw new Error(`flag-lint: ambiguous split owner entry ${manifest.entry} (${name})`);

    const memberRels = members.map((member) => projectRelative(projectRoot, path.resolve(root, member)));
    if (memberRels.some((rel) => !insideRoot(rel))) {
      throw new Error(`flag-lint: split owner member escapes the project root: ${manifest.entry} (${name})`);
    }
    // Every declared member is proved to exist as a real, unlinked file before scope is consulted:
    // a vanished or linked member is a broken proof, never a reason to fall back to a smaller count.
    for (const member of [...new Set(members)]) assertRealPath(root, member);

    const excludedMembers = memberRels.filter((rel) => isExcluded(rel));
    if (entryExcluded) {
      // The entry is deliberately outside this config's scope. That is only unambiguous when none
      // of its moved members is inside the scan; otherwise the family is partially excluded.
      if (memberRels.some((rel) => isSelected(rel))) {
        throw new Error(`flag-lint: partially excluded split owner ${manifest.entry} (${name}): its entry is excluded but its members are scanned`);
      }
      continue;
    }
    if (excludedMembers.length) {
      throw new Error(`flag-lint: partially excluded split owner ${manifest.entry} (${name}): excluded member(s) ${excludedMembers.join(', ')}`);
    }
    for (const rel of memberRels) {
      const prior = claims.get(rel);
      if (prior !== undefined && prior !== key) throw new Error(`flag-lint: ambiguous split owner for ${rel} (${prior} and ${key})`);
      claims.set(rel, key);
    }

    assertRealPath(root, path.posix.join('lint', 'split-positions', name), { optional: true });
    const view = readOwnerView(root, manifest);
    const generated = new Set(generatedScaffold(plan).filter((rel) => members.includes(rel)));
    const scaffold = [...generated]
      .map((rel) => ({ rel, names: scanText(fs.readFileSync(path.resolve(root, rel), 'utf8')) }));
    if (plan.kind === 'cjs' || plan.kind === 'node-test-shared') {
      for (const rel of members) {
        if (generated.has(rel)) continue;
        const header = generatedHeaderText(fs.readFileSync(path.resolve(root, rel), 'utf8'));
        scaffold.push({ rel, kind: 'discarded-generated-header', names: scanText(header) });
      }
    }
    owners.set(key, {
      key,
      entry: manifest.entry,
      planPath: planRel,
      manifestPath: path.posix.join(...MANIFEST_DIR, name),
      destinations: ownerDestinations(root, projectRoot, plan),
      view,
      scaffold,
    });
  }
  const index = new Map();
  for (const [key, owner] of owners) index.set(key, { ...owner, members: [...claims].filter(([, value]) => value === key).map(([rel]) => rel) });
  return index;
}

module.exports = { resolveOwners, plannedMembers, generatedScaffold, ownerDestinations };
