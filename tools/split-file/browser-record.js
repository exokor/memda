'use strict';

// The maintained-edit recorder for the v2 browser cohort.
//
//   node tools/split-file.js record --browser [--resplit] [--verify-staged]
//
// The two v2 browser-iife owners found in lint/split-manifests/ are re-planned and re-emitted with
// the export's OWN canonical construction (tools/split-file/browser-canonical.js) from the logical
// source their CURRENT members reconstruct. Without --resplit the tree must already be canonical
// (every emitted owned member byte-identical to the tree) and only metadata is written; with
// --resplit the members may also be rewritten, but only after the logical source re-read from the
// NEWLY emitted members proves byte-identical to the one read before. Nothing is written until
// every proof has passed. Each owner whose recorded source digest changed appends one row to the
// append-only lint/split-records.jsonl ledger.
//
// --verify-staged: the proof of an ALREADY RECORDED maintained edit. The same recording
// runs in memory against the HEAD tree (git show HEAD:<path> / git ls-tree), with --resplit taken
// from the staged ledger rows, and NOTHING is written. The staged index must be byte-for-byte the
// recording's own output: every payload path's staged blob and mode, every removal deleted, the
// staged ledger exactly HEAD's bytes plus the computed rows (each equal in every field but `at`,
// which must be a valid ISO-8601 string, with `parent` = HEAD), and the staged change set exactly
// payload ∪ removals ∪ {lint/split-records.jsonl}. Exit 0 admits; anything else is exit 3.
//
// This file is part of tools/split-file/*, which is routed to the OSS repository: it must never
// require anything under the export tooling.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { MANIFEST_DIR, sha256, safePath } = require('./browser-common');
const canonical = require('./browser-canonical');

const LEDGER = 'lint/split-records.jsonl';
const FLAGS = new Set(['--browser', '--resplit', '--verify-staged']);
// The cohort the export authenticates: one desktop identity script beside one dual-mode mobile
// loader, both served from the same public/js directory.
const ROLES = new Map([['memda.js', 'browser-identity'], ['message-renderer.js', 'commonjs-loader']]);

// A refusal (exit 3) is the tree failing a proof and writes nothing; a failure (exit 2) is a usage
// error or a tree this verb cannot read at all. They are different codes so the dispatcher can
// report the second as the tool error it is.
const refuse = message => { throw Object.assign(new Error(message), { code: 'BR-RECORD-REFUSED' }); };
const failure = message => { throw Object.assign(new Error(`browser-v2 record: ${message}`), { code: 'record-error' }); };

// The tree reader the recording runs against. Every read, mode lookup and existence test goes
// through one of these, so the SAME recording code runs against the working tree (the CLI write
// path) and against a committed tree (`--verify-staged` reads HEAD, and the process never touches
// the working tree at all):
//   read(file)   -> the file's text (throws when the tree does not hold it)
//   exists(file) -> whether the tree holds that path
//   mode(file)   -> 0o644 | 0o755
//   list(dir)    -> that directory's entry names, or null when the tree holds no such directory
function fsTree(cwd) {
  return {
    read: file => fs.readFileSync(path.join(cwd, file), 'utf8'),
    exists: file => fs.existsSync(path.join(cwd, file)),
    mode: file => (fs.statSync(path.join(cwd, file)).mode & 0o111 ? 0o755 : 0o644),
    list: dir => (fs.existsSync(path.join(cwd, dir)) ? fs.readdirSync(path.join(cwd, dir)).sort() : null),
  };
}

// One git process, byte-exact stdout (a blob's text is never trimmed) and stderr silenced so a
// probe for a path the tree lacks is a plain throw.
function git(cwd, args) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function treeMode(lsTreeOutput) {
  const mode = (String(lsTreeOutput).split('\n').find(Boolean) || '').split(/\s+/)[0];
  if (mode === '100755') return 0o755;
  if (mode === '100644') return 0o644;
  failure(`unsupported file mode ${mode || '(none)'}`);
}

// The tree reader over a commit's tree (`git show <ref>:<path>` / `git ls-tree <ref>`): the HEAD
// tree is the tree the recorder's own output is proved against in --verify-staged mode.
function gitTree(cwd, ref = 'HEAD') {
  const show = file => git(cwd, ['show', `${ref}:${file}`]);
  return {
    read: file => { safePath(file); return show(file); },
    exists: file => {
      try { show(file); return true; } catch { return false; } /* expected: a path this tree lacks */
    },
    mode: file => treeMode(git(cwd, ['ls-tree', '--full-tree', ref, '--', file])),
    list: dir => {
      try {
        return git(cwd, ['ls-tree', '--name-only', `${ref}:${dir}`]).split('\n').filter(Boolean).sort();
      } catch {
        return null; /* expected: a directory this tree lacks */
      }
    },
  };
}

function gitHead(cwd) {
  try {
    return git(cwd, ['rev-parse', 'HEAD']).trim();
  } catch (error) {
    failure(`--parent is required outside a git work tree (${error.message})`);
  }
}

// Discover and authenticate the cohort exactly as the export does: two v2 browser-iife owners with
// distinct role-bound basenames in one served directory, each with a plan of record that binds the
// manifest's planSha256.
function discoverCohort(tree, read) {
  const names = tree.list(MANIFEST_DIR);
  if (names === null) failure(`no browser cohort: ${MANIFEST_DIR} is missing`);
  const owners = [];
  for (const name of [...names].sort()) {
    if (!name.endsWith('.json') || name.endsWith('.logical.json')) continue;
    const manifestPath = `${MANIFEST_DIR}/${name}`;
    const bytes = read(manifestPath);
    let manifest;
    try { manifest = JSON.parse(bytes); } catch (error) { failure(`invalid JSON ${manifestPath}: ${error.message}`); }
    if (manifest?.version !== 2 || manifest.kind !== 'browser-iife') continue;
    owners.push({ manifest, manifestPath });
  }
  if (owners.length !== 2 || new Set(owners.map(row => path.posix.dirname(row.manifest.entry))).size !== 1
    || owners.some(row => !row.manifest.entry.includes('/public/js/'))
    || new Set(owners.map(row => path.posix.basename(row.manifest.entry))).size !== 2) {
    failure('unsupported browser cohort');
  }
  for (const owner of owners) {
    const manifest = owner.manifest, entry = manifest.entry;
    safePath(entry);
    if (!ROLES.has(path.posix.basename(entry)) || manifest.entryRole !== ROLES.get(path.posix.basename(entry))
      || Boolean(manifest.dualMode) !== (manifest.entryRole === 'commonjs-loader')) failure(`unsupported entry role ${entry}`);
    owner.planPath = canonical.planPath(entry);
    owner.planBytes = read(owner.planPath);
    try { owner.plan = JSON.parse(owner.planBytes); } catch (error) { failure(`invalid JSON ${owner.planPath}: ${error.message}`); }
    const planned = owner.plan;
    if (planned.version !== 2 || planned.kind !== 'browser-iife' || planned.entry !== entry
      || planned.entryRole !== manifest.entryRole || sha256(owner.planBytes) !== manifest.planSha256
      || !Array.isArray(manifest.files) || !Array.isArray(manifest.companions) || !Array.isArray(manifest.metadataFiles)
      || !manifest.logical || JSON.stringify(manifest.metadataFiles) !== JSON.stringify([manifest.logical.recordPath])) {
      failure(`stale owner/plan ${entry}`);
    }
  }
  return owners.sort((a, b) => a.manifest.entry.localeCompare(b.manifest.entry));
}

// The owned members the owners' current manifests claim: every claimed file except the metadata
// records (the logical record the recorder rewrites) and the shared companion files (which are not
// owned members and are never deleted here).
function manifestOwned(owners) {
  const out = new Set();
  for (const { manifest } of owners) {
    const companions = new Set((manifest.companions || []).map(row => row.file));
    const metadata = new Set(manifest.metadataFiles || []);
    for (const file of manifest.files || []) if (!companions.has(file) && !metadata.has(file)) out.add(file);
  }
  return out;
}

// The recording itself: every proof, and the payload/removals/ledger rows this tree WOULD produce.
// Nothing here writes; record() below is the only writer, and --verify-staged never reaches it.
// The installer's runtime closure policy pins a SHA-256 of every bound source (`sourceBindings`), and
// the memda.js members are bound there. A recording that rewrites a bound member therefore owns the
// policy's new digest for it: the pre-commit `closure-policy-rebind --check` refuses the commit
// without it, and the staged-path check below refuses any path outside the recording, so the two could never both
// pass unless the rebound policy is part of the recording itself. Only the digests of members this
// recording rewrites change (the same value tools/closure-policy-rebind.js computes: sha256 of the
// bytes); key order and the file's own indentation are kept. A tree without the policy (an export
// layout, a fixture) records exactly as before. Removing a bound member is refused: the rebind tool
// treats a missing bound source as a broken tree, never a digest to drop.
const CLOSURE_POLICY = 'packages/installer/lib/runtime-closure-policy.json';

function rebindClosurePolicy(tree, read, payload, removals) {
  if (!tree.exists(CLOSURE_POLICY)) return;
  const raw = read(CLOSURE_POLICY);
  let policy;
  try { policy = JSON.parse(raw); } catch (error) { failure(`${CLOSURE_POLICY} is not valid JSON: ${error.message}`); }
  const bindings = policy && typeof policy.sourceBindings === 'object' && !Array.isArray(policy.sourceBindings)
    ? policy.sourceBindings : null;
  if (!bindings) return;
  for (const file of removals) {
    if (Object.hasOwn(bindings, file)) refuse(`resplit would remove ${file}, a source bound in ${CLOSURE_POLICY}`);
  }
  let changed = false;
  for (const [file, row] of payload) {
    if (!Object.hasOwn(bindings, file)) continue;
    const digest = sha256(row.text);
    if (bindings[file] === digest) continue;
    bindings[file] = digest;
    changed = true;
  }
  if (!changed) return;
  const indent = (raw.match(/^([ \t]+)\S/m) || [null, '  '])[1];
  payload.set(CLOSURE_POLICY, { text: `${JSON.stringify(policy, null, indent)}${raw.endsWith('\n') ? '\n' : ''}`, mode: tree.mode(CLOSURE_POLICY) });
}

function planRecord(argv, options = {}) {
  const cwd = options.cwd || process.cwd();
  for (const arg of argv) if (arg.startsWith('--') && !FLAGS.has(arg)) failure(`unknown option ${arg}`);
  if (!argv.includes('--browser')) failure('record needs --browser (the whole v2 browser cohort)');
  // --verify-staged derives --resplit from the staged ledger rows instead of the command line, so
  // an injected value wins over the flag.
  const resplit = typeof options.resplit === 'boolean' ? options.resplit : argv.includes('--resplit');
  const api = options.api || canonical.producer();
  const tree = options.tree || fsTree(cwd);
  const read = file => { safePath(file); return tree.read(file); };
  const mode = file => tree.mode(file);
  // A member the tree does not hold reads as null (a canonical emission may need one part more);
  // everything else about the read is the reader's own business.
  const mayRead = file => (tree.exists(file) ? read(file) : null);

  const owners = discoverCohort(tree, read);
  for (const owner of owners) {
    owner.source = api.readLogical(owner.manifest.entry, { plan: owner.plan, manifest: owner.manifest, read });
    owner.model = api.analyze(owner.source, { entry: owner.manifest.entry, kind: 'browser-iife' });
    if (owner.model.refusals.length) failure(`source analyzer refusal ${owner.manifest.entry}`);
  }
  // The recovered companion input is the inverse of the CURRENT companion file: an edit outside the
  // owner's delivery group is invisible to every proof below, an edit inside it refuses. The region
  // pin alone authenticates a companion here (a companion row records its delivery group's digest,
  // never a whole-file one), so there is no legacy whole-file digest to consult or migrate away from.
  const companions = api.recoverBrowserCompanions({ manifests: owners.map(row => row.manifest), read, mode });
  const families = owners.map(owner => canonical.canonicalFamily(owner, owner.source, companions, null, api));
  const emitted = canonical.emitWithPlans(families, companions, api);

  const plans = new Set(families.map(family => family.planPath));
  const emittedPaths = new Set(emitted.files.keys());
  const payload = new Map();
  const removals = new Set();
  // The refusal names an owned member when there is one: a companion's delivery group only diverges
  // because the member set changed, and the member is what the lane edited.
  let staleMember = null;
  let staleCompanion = null;
  for (const [file, text] of emitted.files) {
    const current = mayRead(file);
    if (plans.has(file) || file.startsWith(`${MANIFEST_DIR}/`)) {
      if (current !== text) payload.set(file, { text, mode: emitted.modes.get(file) ?? 0o644 });
    } else if (companions.has(file) || /\.html?$|\/sw\.js$/.test(file)) {
      // A companion output is the CURRENT file with its delivery group re-emitted canonically, so it
      // differs only when the canonical member set changed the group (an in-group edit never reaches
      // here: the group proof above refuses it). Everything outside the group is carried verbatim.
      if (current !== text) {
        if (!staleCompanion) staleCompanion = file;
        if (resplit) payload.set(file, { text, mode: emitted.modes.get(file) ?? 0o644 });
      }
    } else if (current === null || current !== text) {
      // An owned member the tree lacks (a canonical emission that needs one part more) or holds
      // noncanonically: --resplit writes it in the write phase, otherwise it is the refusal.
      if (!staleMember) staleMember = file;
      if (resplit) payload.set(file, { text, mode: emitted.modes.get(file) ?? 0o644 });
    }
  }
  // Members the owners' CURRENT manifests claim but the canonical emission no longer produces (a
  // maintained edit that needs one part fewer): the export refuses them as `extra member`, so an
  // unrecorded removal is a noncanonical maintained edit, and --resplit deletes them in the write
  // phase. Nothing is deleted before every proof has passed.
  let staleRemoved = null;
  for (const file of manifestOwned(owners)) {
    if (emittedPaths.has(file)) continue;
    if (!staleRemoved) staleRemoved = file;
    if (resplit) removals.add(file);
  }
  const stale = staleMember ?? staleRemoved ?? staleCompanion;
  if (stale && !resplit) refuse(`noncanonical maintained edit ${stale}`);

  // Every proof runs before the first write: with --resplit the logical source read back from the
  // newly emitted members must be byte-identical to the source read from the tree's members.
  for (const family of families) {
    const manifest = emitted.manifests.get(family.plan.entry);
    const readEmitted = file => {
      const text = emitted.files.get(file);
      if (typeof text !== 'string') failure(`missing canonical member ${file}`);
      return text;
    };
    let after;
    try { after = api.readLogical(family.plan.entry, { plan: family.plan, manifest, read: readEmitted }); }
    catch (error) { refuse(`resplit would change the logical source ${family.plan.entry}: ${error.message}`); }
    if (after !== family.source) refuse(`resplit would change the logical source ${family.plan.entry}`);
  }
  rebindClosurePolicy(tree, read, payload, removals);

  const parent = options.parent || gitHead(cwd);
  const at = options.at || new Date().toISOString();
  const lines = [];
  const rows = [];
  for (const [index, family] of families.entries()) {
    const before = owners[index].plan.sourceSha256;
    if (before === family.plan.sourceSha256) { lines.push(`record: ${family.plan.entry} sourceSha256 unchanged`); continue; }
    lines.push(`record: ${family.plan.entry} sourceSha256 ${before} -> ${family.plan.sourceSha256}`);
    // Sorted keys, one JSON object per line: the ledger is append-only and never rewritten.
    rows.push({ at, entry: family.plan.entry, fromSourceSha256: before, parent, resplit, toSourceSha256: family.plan.sourceSha256 });
  }
  return { cwd, lines, rows, payload, removals, parent, at, resplit };
}

function record(argv, options = {}) {
  const result = planRecord(argv, options);
  const { cwd, lines, rows, payload, removals } = result;
  let removed = 0;
  for (const file of removals) {
    const absolute = path.join(cwd, file);
    if (!fs.existsSync(absolute)) continue;
    fs.rmSync(absolute, { force: true });
    removed += 1;
  }
  for (const [file, row] of payload) {
    const absolute = path.join(cwd, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, row.text);
    if ((fs.statSync(absolute).mode & 0o111 ? 0o755 : 0o644) !== row.mode) fs.chmodSync(absolute, row.mode);
  }
  lines.push(`record: wrote ${payload.size} file(s)`);
  if (removed) lines.push(`record: removed ${removed} file(s)`);
  if (rows.length) {
    fs.appendFileSync(path.join(cwd, LEDGER), rows.map(row => `${JSON.stringify(row)}\n`).join(''));
    lines.push(`record: ledger ${LEDGER} +${rows.length} row(s)`);
  }
  return { code: 0, lines, rows, writes: [...payload.keys()], removals: [...removals] };
}

// ---- The staged proof ---------------------------------------------------------------------

const INDEX_MISSING = Symbol('index-missing');

// The index side of the proof: the staged blob, its mode, whether the index still holds a path, and
// the staged change set. A path the index does not hold is `null`/INDEX_MISSING, never a crash.
function indexText(cwd, file) {
  try {
    return git(cwd, ['show', `:${file}`]);
  } catch (error) {
    return error && error.status !== undefined ? null : INDEX_MISSING; /* expected: a path the index lacks */
  }
}

function indexMode(cwd, file) {
  try {
    const mode = (git(cwd, ['ls-files', '--stage', '--', file]).split('\n').find(Boolean) || '').split(/\s+/)[0];
    if (mode === '100755') return 0o755;
    if (mode === '100644') return 0o644;
    return null;
  } catch {
    return null; /* expected: no repository or no index -- the caller refuses on the missing bytes */
  }
}

function isIsoTimestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value)
    && !Number.isNaN(Date.parse(value));
}

// The `resplit` flag of a staged record ledger: every row's field must agree, and the ledger must
// hold at least one row (the recorder only ever appends the ledger when it wrote rows).
function stagedResplit(ledgerText) {
  const rows = String(ledgerText).split('\n').filter(Boolean).map((line, index) => {
    try { return JSON.parse(line); } catch (error) { refuse(`staged ${LEDGER} row ${index + 1} is not JSON: ${error.message}`); }
  });
  if (!rows.length) refuse(`staged ${LEDGER} holds no record row`);
  if (rows.some(row => typeof row?.resplit !== 'boolean')) refuse(`staged ${LEDGER} row has no boolean resplit`);
  if (new Set(rows.map(row => row.resplit)).size !== 1) refuse(`staged ${LEDGER} rows disagree on resplit`);
  return rows[0].resplit;
}

// Prove the staged index IS the recording this tree would produce. Runs the recorder in memory
// against the HEAD tree, then compares byte for byte. Never writes, in any mode or on any failure.
function verifyStaged(argv, options = {}) {
  const cwd = options.cwd || process.cwd();
  try {
    if (argv.includes('--resplit')) refuse('--verify-staged takes --resplit from the staged ledger, not the command line');
    const parent = gitHead(cwd);
    const staged = git(cwd, ['diff', '--cached', '--no-renames', '--name-only']).split('\n').filter(Boolean);
    if (!staged.includes(LEDGER)) refuse(`no ${LEDGER} staged: nothing recorded to prove`);
    const ledgerText = indexText(cwd, LEDGER);
    if (typeof ledgerText !== 'string') refuse(`staged ${LEDGER} cannot be read`);
    const resplit = stagedResplit(ledgerText);
    const plan = planRecord(['--browser'], { ...options, cwd, tree: gitTree(cwd, 'HEAD'), parent, resplit });

    // The staged change set is EXACTLY the recording's output: payload ∪ removals ∪ the ledger.
    const expected = new Set([...plan.payload.keys(), ...plan.removals, LEDGER]);
    if (expected.size !== plan.payload.size + plan.removals.size + 1) refuse('recording claims one path twice');
    for (const file of staged) if (!expected.has(file)) refuse(`staged path outside the recorded change set: ${file}`);
    for (const file of expected) if (!staged.includes(file)) refuse(`recorded path not staged: ${file}`);

    // Every payload path: the staged blob and mode are the recording's, byte for byte.
    for (const [file, row] of plan.payload) {
      const text = indexText(cwd, file);
      if (typeof text !== 'string') refuse(`payload path absent from the index: ${file}`);
      if (text !== row.text) refuse(`staged bytes differ from the recording: ${file}`);
      if (indexMode(cwd, file) !== row.mode) refuse(`staged mode differs from the recording: ${file}`);
    }
    // Every removal: gone from the index.
    for (const file of plan.removals) {
      if (typeof indexText(cwd, file) === 'string') refuse(`removed member is still in the index: ${file}`);
    }

    // The ledger: HEAD's bytes (or nothing) plus exactly the computed rows, one per line. Each row
    // equals the computed row in every field but `at` (a valid ISO-8601 timestamp).
    const headLedger = (() => {
      try { return git(cwd, ['show', `HEAD:${LEDGER}`]); } catch { return ''; } /* expected: no ledger yet */
    })();
    if (!ledgerText.startsWith(headLedger)) refuse(`staged ${LEDGER} rewrites an existing row`);
    const appended = ledgerText.slice(headLedger.length).split('\n').filter(line => line !== '');
    if (appended.length !== plan.rows.length) {
      refuse(`staged ${LEDGER} holds ${appended.length} row(s), the recording produces ${plan.rows.length}`);
    }
    const FIELDS = ['entry', 'fromSourceSha256', 'parent', 'resplit', 'toSourceSha256'];
    for (const [index, line] of appended.entries()) {
      let row;
      try { row = JSON.parse(line); } catch (error) { refuse(`staged ${LEDGER} row ${index + 1} is not JSON: ${error.message}`); }
      const computed = plan.rows[index];
      if (!row || typeof row !== 'object' || JSON.stringify(Object.keys(row).sort()) !== JSON.stringify(['at', ...FIELDS].sort())) {
        refuse(`staged ${LEDGER} row ${index + 1} has unexpected fields`);
      }
      if (!isIsoTimestamp(row.at)) refuse(`staged ${LEDGER} row ${index + 1} at is not an ISO-8601 timestamp`);
      for (const field of FIELDS) {
        if (JSON.stringify(row[field]) !== JSON.stringify(computed[field])) {
          refuse(`staged ${LEDGER} row ${index + 1} ${field} differs from the recording`);
        }
      }
      if (row.parent !== parent) refuse(`staged ${LEDGER} row ${index + 1} parent is not HEAD`);
    }
    return { code: 0, lines: [`split record admitted: ${LEDGER} +${plan.rows.length} row(s), ${plan.payload.size} file(s) proven`] };
  } catch (error) {
    // Fails closed: a refusal, a proof error or an unreadable tree is exit 3 with one line, and
    // nothing has been written (planRecord never writes).
    return { code: 3, lines: [`${String(error?.message || error)}`] };
  }
}

function runRecord(argv, options = {}) {
  try {
    return argv.includes('--verify-staged') ? verifyStaged(argv, options) : record(argv, options);
  } catch (error) {
    // A refusal is the documented exit 3 and has written nothing: no payload is written
    // before every proof passes, and a refusal is raised before the write loop.
    if (String(error?.code || '').startsWith('BR-')) return { code: 3, lines: [error.message] };
    throw error;
  }
}

module.exports = { runRecord, record, planRecord, verifyStaged, discoverCohort, fsTree, gitTree, LEDGER };
