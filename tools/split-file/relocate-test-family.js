'use strict';

// Canonical metadata-only retiering, shared by the mover and staged admission.
// Body hashes bind CURRENT maintained files; sourceSha256 remains historical split provenance.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { planPathFor } = require('../logical-source');
const { slugFor, MANIFEST_DIR } = require('./emit-cjs');
const { sortValue } = require('../split-file');

function need(condition, message) {
  if (!condition) throw new Error(`test-family relocation: ${message}`);
}
function safe(rel) {
  need(typeof rel === 'string' && rel.length > 0 && !rel.includes('\\') && !/[\x00-\x1f\x7f]/.test(rel)
    && !path.posix.isAbsolute(rel) && !/^[A-Za-z]:/.test(rel)
    && rel.split('/').every(part => part && part !== '.' && part !== '..'), 'unsafe repository path');
  return rel;
}
function metadataPaths(entry) {
  safe(entry);
  return { plan: planPathFor(entry), manifest: `${MANIFEST_DIR}/${slugFor(entry)}.json` };
}
function hash(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function json(value) { return `${JSON.stringify(value, null, 2)}\n`; }

// One raw reader for G-6 and HEAD/index relocation inventories. Injected tuples obey
// the same object identity and mode checks as native Git; decoded equality is never proof.
function blobOid(bytes, oid) {
  need(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid), 'missing authoritative blob');
  return crypto.createHash(oid.length === 64 ? 'sha256' : 'sha1')
    .update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest('hex');
}
function metadataText(value, file) {
  need(value && value.mode === '100644' && Buffer.isBuffer(value.bytes), `non-regular metadata: ${file}`);
  const text = value.bytes.toString('utf8');
  need(Buffer.from(text).equals(value.bytes), `invalid UTF8 metadata: ${file}`);
  return text;
}
function createMetadataReader(options = {}) {
  const git = args => execFileSync('git', ['--literal-pathspecs', ...args], {
    cwd: options.cwd || process.cwd(), stdio: ['ignore', 'pipe', 'ignore'],
    // Match G-6's bounded raw Git reader: canonical origin manifests can exceed
    // Node's default 1 MiB pipe buffer. All OID, mode and schema checks still run.
    maxBuffer: 64 * 1024 * 1024,
  });
  const tuples = new Map(), blobs = new Map();
  const tuple = (ref, file) => {
    safe(file);
    const key = `${ref}:${file}`;
    if (!tuples.has(key)) {
      let value = null;
      if (typeof options.readTuple === 'function') value = options.readTuple(ref, file);
      else {
        const rows = git(ref === ':' ? ['ls-files', '--stage', '-z', '--', file]
          : ['ls-tree', '-z', ref, '--', file]).toString('utf8').split('\0').filter(Boolean);
        const pattern = ref === ':' ? /^(100644|100755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t([\s\S]+)$/
          : /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/;
        const match = rows.length === 1 && pattern.exec(rows[0]);
        if (match && match[3] === file) value = { mode: match[1], oid: match[2] };
      }
      if (value && (!['100644', '100755'].includes(value.mode)
        || (value.stage !== undefined && value.stage !== 0))) value = null;
      tuples.set(key, value);
    }
    return tuples.get(key);
  };
  const raw = value => {
    need(value && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.oid), 'missing authoritative blob');
    // Validate each injected tuple too: a cache hit cannot conceal conflicting raw bytes.
    if (typeof options.readTuple === 'function') {
      need(Buffer.isBuffer(value.bytes) && blobOid(value.bytes, value.oid) === value.oid, 'blob identity mismatch');
      return value.bytes;
    }
    if (!blobs.has(value.oid)) {
      const bytes = git(['cat-file', 'blob', value.oid]);
      need(blobOid(bytes, value.oid) === value.oid, 'blob identity mismatch');
      blobs.set(value.oid, bytes);
    }
    return blobs.get(value.oid);
  };
  const textAt = (ref, file) => {
    const value = tuple(ref, file);
    need(value && value.mode === '100644', `non-regular metadata: ${file}`);
    return metadataText({ ...value, bytes: raw(value) }, file);
  };
  const inventory = ref => {
    const paths = typeof options.listManifests === 'function' ? options.listManifests(ref)
      : git(ref === ':' ? ['ls-files', '-z', '--', `${MANIFEST_DIR}/`]
        : ['ls-tree', '-r', '--name-only', '-z', ref, '--', `${MANIFEST_DIR}/`]).toString('utf8').split('\0').filter(Boolean);
    need(Array.isArray(paths) && new Set(paths).size === paths.length
      && paths.every(file => typeof file === 'string' && /^lint\/split-manifests\/[^/]+\.json$/.test(file)), 'incomplete manifest inventory');
    return paths.map(file => {
      try { return { file, text: textAt(ref, file) }; }
      catch (error) { return { file, error: error.message }; }
    });
  };
  return { tuple, raw, textAt, inventory };
}

// A record is typed by a unique canonical v2 owner, never by its filename suffix.
// Keep claims even on invalid records so G-6 still attempts the identifiable owner's proof.
function metadataCatalog(inventory, readText) {
  need(Array.isArray(inventory), 'complete manifest inventory required');
  const rows = new Map(), owners = [], records = new Map(), claims = new Map(), errors = [];
  for (const row of inventory) {
    try {
      need(typeof row.file === 'string' && /^lint\/split-manifests\/[^/]+\.json$/.test(row.file), 'invalid metadata namespace');
      safe(row.file);
      need(!rows.has(row.file), `duplicate metadata row: ${row.file}`);
      need(!row.error, row.error);
      const value = JSON.parse(row.text);
      need(value && typeof value === 'object' && !Array.isArray(value), `invalid metadata: ${row.file}`);
      rows.set(row.file, { ...row, value });
      if (typeof value.entry === 'string') { safe(value.entry); owners.push(rows.get(row.file)); }
    } catch (error) { errors.push(`${row.file}: ${error.message}`); }
  }
  const ambiguousEntries = new Set(owners.filter(owner =>
    owners.filter(row => row.value.entry === owner.value.entry).length > 1).map(owner => owner.value.entry));
  for (const owner of owners) {
    const m = owner.value;
    if (m.version === 3 || m.kind === 'browser-classic') {
      try {
        require('./classic-metadata').validateClassicOwner(owner, owners, readText);
        if (!claims.has(owner.file)) claims.set(owner.file, []);
        claims.get(owner.file).push(owner);
      } catch (error) { errors.push(error.message); }
      continue;
    }
    if (m.version !== 2 && m.logical === undefined && m.metadataFiles === undefined) continue;
    try {
      const paths = metadataPaths(m.entry), recordPath = `${MANIFEST_DIR}/${slugFor(m.entry)}.logical.json`;
      need(m.version === 2 && m.kind === 'browser-iife' && owner.file === paths.manifest, `invalid v2 owner: ${owner.file}`);
      need(owners.filter(row => row.value.entry === m.entry).length === 1, `duplicate browser owner: ${m.entry}`);
      need(Array.isArray(m.metadataFiles) && m.metadataFiles.length === 1 && m.metadataFiles[0] === recordPath
        && m.logical?.version === 1 && m.logical.recordPath === recordPath, `invalid record ownership: ${owner.file}`);
      safe(recordPath);
      if (!claims.has(recordPath)) claims.set(recordPath, []);
      claims.get(recordPath).push(owner);
      const planText = readText(paths.plan), plan = JSON.parse(planText);
      need(plan.version === 2 && plan.kind === m.kind && plan.entry === m.entry
        && /^[a-f0-9]{64}$/.test(plan.sourceSha256), `invalid browser plan: ${paths.plan}`);
      need(m.planSha256 === hash(planText) && m.logical.planSha256 === m.planSha256, `stale plan binding: ${owner.file}`);
      const record = rows.get(recordPath)?.value;
      need(record && record.version === 1 && record.entry === undefined && record.files === undefined
        && record.owner === m.entry && record.sourceSha256 === plan.sourceSha256
        && record.planSha256 === m.planSha256 && record.planContentSha256 === hash(JSON.stringify(plan)), `missing/invalid browser record: ${recordPath}`);
      records.set(recordPath, owner);
    } catch (error) { errors.push(error.message); }
  }
  for (const row of rows.values()) {
    if (owners.includes(row)) continue;
    if (!records.has(row.file)) errors.push(`unclaimed or invalid metadata record: ${row.file}`);
  }
  for (const [file, list] of claims) if (list.length !== 1) {
    records.delete(file); errors.push(`ambiguous browser record: ${file}`);
  }
  return { owners, records, claims, errors, ambiguousEntries };
}
function readMetadataCatalog(reader, ref) {
  return metadataCatalog(reader.inventory(ref), file => reader.textAt(ref, file));
}

function tierMapping(from, to) {
  safe(from); safe(to);
  const pattern = /^(.*?)\/(tests|tests-integration|tests-e2e)\/(.+\.test\.[cm]?js)$/;
  const a = pattern.exec(from), b = pattern.exec(to);
  need(a && b && a[1] && a[1] === b[1] && a[3] === b[3] && a[2] !== b[2], 'entries must differ only by sibling test tier');
  const fromDir = from.replace(/\.[^.]+$/, ''), toDir = to.replace(/\.[^.]+$/, '');
  const move = file => {
    safe(file);
    need(file === from || file.startsWith(`${fromDir}/`), `outside family: ${file}`);
    return file === from ? to : `${toDir}${file.slice(fromDir.length)}`;
  };
  return { fromDir, toDir, move };
}

// Pure reproduction: only enumerated owned path fields change. No recursive string replace.
function deriveRelocation(spec, planText, manifestText) {
  need(spec?.version === 1 && Array.isArray(spec.members), 'version 1 complete member map required');
  const { from, to } = spec, { fromDir, toDir, move } = tierMapping(from, to);
  const plan = JSON.parse(planText), manifest = JSON.parse(manifestText);
  need(plan.version === 1 && manifest.version === 1, 'unsupported metadata version');
  need(plan.kind === 'node-test-shared' && manifest.kind === plan.kind, 'only node-test-shared families are supported');
  need(plan.entry === from && manifest.entry === from && plan.layout?.dir === fromDir, 'entry/layout binding mismatch');
  need(manifest.planSha256 === hash(planText) && /^[a-f0-9]{64}$/.test(plan.sourceSha256), 'plan hash binding mismatch');
  const layout = plan.layout;
  need(Array.isArray(plan.parts) && Array.isArray(plan.init) && Array.isArray(manifest.files), 'incomplete metadata');
  const expected = [from, `${fromDir}/${layout.state || 'state.js'}`,
    ...plan.parts.map(row => `${fromDir}/${layout.parts || 'parts'}/${safe(row.id)}.js`),
    ...plan.init.map(row => `${fromDir}/${layout.init || 'init'}/${safe(row.id)}.js`)];
  expected.forEach(move);
  need(new Set(expected).size === expected.length && manifest.files.length === expected.length
    && new Set(manifest.files).size === expected.length && expected.every(file => manifest.files.includes(file)), 'incomplete or duplicate family membership');
  need(manifest.state === expected[1], 'state binding mismatch');
  const rows = new Map();
  for (const row of spec.members) {
    need(row && expected.includes(row.from) && row.to === move(row.from) && !rows.has(row.from), 'invalid or duplicate member mapping');
    need(/^[a-f0-9]{64}$/.test(row.sha256) && ['100644', '100755'].includes(row.mode), 'member hash/mode required');
    rows.set(row.from, row);
  }
  need(rows.size === expected.length, 'incomplete member map');
  const plannedNames = Object.fromEntries(plan.parts.flatMap(row => {
    need(Array.isArray(row.names), 'part names required');
    return row.names.map(name => [name, `${fromDir}/${layout.parts || 'parts'}/${row.id}.js`]);
  }));
  need(Object.keys(plannedNames).length === plan.parts.reduce((total, row) => total + row.names.length, 0), 'duplicate planned name');
  need(manifest.names && Object.keys(manifest.names).length === Object.keys(plannedNames).length
    && Object.keys(plannedNames).every(name => manifest.names[name] === plannedNames[name]), 'name ownership mismatch');
  need(Array.isArray(manifest.splices) && Array.isArray(manifest.oversize), 'splice/oversize arrays required');
  const owned = file => { need(rows.has(file), `unowned metadata path: ${file}`); return move(file); };
  const splices = manifest.splices.map(row => {
    need(row && manifest.names[row.name] === row.file && Number.isInteger(row.originalLine) && row.originalLine > 0, 'invalid splice ownership');
    return { ...row, file: owned(row.file) };
  });
  const nextPlan = { ...plan, entry: to, layout: { ...layout, dir: toDir } };
  const nextPlanText = json(sortValue(nextPlan));
  const nextManifest = { ...manifest, entry: to, state: owned(manifest.state),
    files: manifest.files.map(owned), names: Object.fromEntries(Object.entries(manifest.names).map(([name, file]) => [name, owned(file)])),
    splices, oversize: manifest.oversize.map(row => ({ ...row, file: owned(row.file) })), planSha256: hash(nextPlanText) };
  const old = metadataPaths(from), next = metadataPaths(to);
  return { old, next, writes: { [next.plan]: nextPlanText, [next.manifest]: json(nextManifest) },
    deletes: [old.plan, old.manifest], members: [...rows.values()] };
}

// Every existing ancestor must be a real directory; every owned leaf a regular file.
function inspected(root, rel) {
  safe(rel);
  let cursor = root;
  const parts = rel.split('/');
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]);
    let stat;
    try { stat = fs.lstatSync(cursor); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    need(!stat.isSymbolicLink(), `symlink ambiguity: ${rel}`);
    need(i === parts.length - 1 ? stat.isFile() : stat.isDirectory(), `unsupported filesystem member: ${rel}`);
    if (i === parts.length - 1) return { bytes: fs.readFileSync(cursor), mode: stat.mode & 0o111 ? '100755' : '100644' };
  }
  return null;
}
function sameMember(value, row) { return value && hash(value.bytes) === row.sha256 && value.mode === row.mode; }

// Every ownership field participates, even if a sibling omitted the path from files[].
function assertNoSiblingOwnership(inventory, excluded, ownedPaths) {
  const catalog = inventory;
  need(catalog && Array.isArray(catalog.owners) && catalog.errors.length === 0,
    `invalid manifest catalog: ${catalog?.errors?.join('; ') || 'complete inventory required'}`);
  for (const { file, text } of catalog.owners) {
    if (excluded.has(file)) continue;
    const sibling = JSON.parse(text);
    need(sibling && typeof sibling.entry === 'string', `invalid sibling owner: ${file}`);
    const paths = [sibling.entry];
    if (sibling.state !== undefined && sibling.state !== null) paths.push(sibling.state);
    for (const key of ['files', 'splices', 'oversize']) if (sibling[key] !== undefined) {
      need(Array.isArray(sibling[key]), `invalid sibling ${key}: ${file}`);
      paths.push(...sibling[key].map(row => key === 'files' ? row : row.file));
    }
    if (sibling.names !== undefined) {
      need(sibling.names && typeof sibling.names === 'object' && !Array.isArray(sibling.names), `invalid sibling names: ${file}`);
      paths.push(...Object.values(sibling.names));
    }
    need(paths.every(value => typeof value === 'string' && !ownedPaths.has(safe(value))), `conflicting family owner: ${file}`);
  }
}

function prepareRelocation(spec, { root = process.cwd() } = {}) {
  root = fs.realpathSync(root);
  const old = metadataPaths(spec.from), next = metadataPaths(spec.to);
  const plan = inspected(root, old.plan), manifest = inspected(root, old.manifest);
  need(plan && manifest && plan.mode === '100644' && manifest.mode === '100644', 'regular source metadata required');
  for (const value of [plan, manifest]) need(Buffer.from(value.bytes.toString('utf8')).equals(value.bytes), 'invalid UTF8 metadata');
  const result = deriveRelocation(spec, plan.bytes.toString('utf8'), manifest.bytes.toString('utf8'));
  for (const rel of Object.keys(result.writes)) need(!inspected(root, rel), `target metadata already exists: ${rel}`);
  const ownedPaths = new Set(result.members.flatMap(row => [row.from, row.to]));
  const inventory = fs.readdirSync(path.join(root, MANIFEST_DIR)).filter(name => name.endsWith('.json')).map(name => {
    const file = `${MANIFEST_DIR}/${name}`;
    return { file, text: metadataText(inspected(root, file), file) };
  });
  const catalog = metadataCatalog(inventory, file => metadataText(inspected(root, file), file));
  assertNoSiblingOwnership(catalog, new Set([old.manifest]), ownedPaths);
  for (const entry of [spec.from, spec.to]) {
    const sidecar = `lint/split-positions/${slugFor(entry)}.json`;
    need(!inspected(root, sidecar), 'positions sidecar requires a separately supported relocation');
  }
  const placements = result.members.map(row => {
    const from = inspected(root, row.from), to = inspected(root, row.to);
    need(Boolean(from) !== Boolean(to), `missing/ambiguous member: ${row.from}`);
    need(sameMember(from || to, row), `member hash/mode mismatch: ${row.from}`);
    return from ? 'fresh' : 'already-moved';
  });
  need(new Set(placements).size === 1, 'partially moved family');
  return { ...result, root, placement: placements[0] };
}

function relocateTestFamily(spec, options = {}) {
  const result = prepareRelocation(spec, options);
  if (options.dryRun) return result;
  // Repeat all guards immediately before the first write; no validation follows a speculative move.
  const checked = prepareRelocation(spec, options);
  need(JSON.stringify(checked) === JSON.stringify(result), 'source changed during preparation');
  for (const row of result.members) if (result.placement === 'fresh') {
    const target = path.join(result.root, row.to);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(path.join(result.root, row.from), target);
  }
  for (const [rel, text] of Object.entries(result.writes)) {
    const target = path.join(result.root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, { flag: 'wx', mode: 0o644 });
  }
  for (const rel of result.deletes) fs.unlinkSync(path.join(result.root, rel));
  return result;
}

module.exports = { blobOid, createMetadataReader, metadataCatalog, readMetadataCatalog, metadataPaths, tierMapping, deriveRelocation, prepareRelocation, relocateTestFamily, assertNoSiblingOwnership, hash };
