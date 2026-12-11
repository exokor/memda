'use strict';

// macOS permission grant-identity ledger — remembers WHICH binary identity a TCC grant was made to,
// so a permission loss can be told apart from a fresh install, a code-signing identity change, or a
// revoked/reset grant.
//
// macOS keys a TCC grant to the SIGNED identity of the responsible process (its designated
// requirement, or the bare path when unsigned). When the identity changes — a new build, a moved
// install, an unsigned-to-signed cutover — the SAME permission silently stops applying even though
// the user granted it. The ledger records a short fingerprint per grant; diffLedger names the cause
// so the UI can explain it, and dismissKey lets the owner silence a warning that is stable for a
// given (permission, identity).
//
// Pure + dependency-injectable, and it never touches TCC.db or tccutil (only `codesign`/`plutil`
// read-only probes through the injected execFileSync).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const child_process = require('child_process');

const LEDGER_SCHEMA = 1;
const LEDGER_FILE = 'permissions-ledger.json';
const MAX_CODESIGN_BUFFER = 1 << 20;
// The owner's per-Mac DECLINE map is bounded like every other
// ledger field — a corrupt/hostile file cannot grow it without limit.
const MAX_DECLINED_ROWS = 200;
const MAX_DECLINED_NEED_KINDS = 20;
// The HUB-SYNCED decline register — ONE CTM setting holding every machine's decline
// map, so a hub that recorded the owner's "not on this Mac" reaches the target through the pool-config
// sweep with no per-decision call to it. Same value shape per row as `withDecline`, keyed by machine id:
//   { "<machineId>": { rows: { "fda": { at: ISO, needKinds: [...], reason?: "..." } } } }
const DECLINED_SETTING_KEY = 'permissions.declined';
const MAX_DECLINED_MACHINES = 200;
// The owner's free-text reason rides each row; bounded like every other copy field on this path.
const MAX_DECLINED_REASON = 300;

function ledgerPath(dataHome) {
  return path.join(dataHome, LEDGER_FILE);
}

// A short, stable identity of a signed client: 16 hex chars of sha256(clientId + '\n' + DR).
function fingerprintOf(clientId, designatedRequirement) {
  const id = clientId == null ? '' : String(clientId);
  const dr = designatedRequirement || '';
  return crypto.createHash('sha256').update(`${id}\n${dr}`).digest('hex').slice(0, 16);
}

// `codesign -d -r- X` prints `designated => <req>` (usually to stderr, sometimes alongside other
// lines). Return the single-line requirement, or null when there is none.
function parseDesignatedRequirement(stdoutText, stderrText) {
  for (const text of [stdoutText, stderrText]) {
    if (typeof text !== 'string' || text === '') continue;
    const match = /(?:^|\n)\s*designated\s*=>\s*([^\n\r]*)/.exec(text);
    if (match) {
      const req = match[1].trim();
      if (req) return req;
    }
  }
  return null;
}

function parseTeamId(text) {
  const match = /(?:^|\n)\s*TeamIdentifier=([^\n\r]*)/.exec(text);
  if (!match) return null;
  const value = match[1].trim();
  if (!value || value === 'not set') return null;
  return value;
}

// Capture the output of an execFileSync call, whether it exits 0 (stdout) or throws with captured
// pipes. READ the whole buffer then parse — never pipe codesign into grep (an earlier SIGPIPE bug).
function captureSync(execFileSync, cmd, args) {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: MAX_CODESIGN_BUFFER,
    });
    return { stdout: stdout == null ? '' : String(stdout), stderr: '' };
  } catch (err) {
    return {
      stdout: err && err.stdout != null ? String(err.stdout) : '',
      stderr: err && err.stderr != null ? String(err.stderr) : '',
    };
  }
}

function designateRequirementFor(target, execFileSync) {
  const captured = captureSync(execFileSync, 'codesign', ['-d', '-r-', target]);
  return parseDesignatedRequirement(captured.stdout, captured.stderr);
}

function teamIdFor(target, execFileSync) {
  const captured = captureSync(execFileSync, 'codesign', ['-dv', '--verbose=2', target]);
  return parseTeamId(`${captured.stdout}\n${captured.stderr}`);
}

function realpathOrSelf(execPath) {
  try { return fs.realpathSync(execPath); }
  catch { return execPath; /* expected: a broken symlink / unreadable parent still names the exec path */ }
}

function readBundleIdentifier(bundlePath, execFileSync) {
  const infoPlist = path.join(bundlePath, 'Contents', 'Info.plist');
  const captured = captureSync(execFileSync, 'plutil', ['-extract', 'CFBundleIdentifier', 'raw', infoPlist]);
  const value = captured.stdout.trim();
  return value || null;
}

// tier 1: an Apple-anchored requirement PLUS a team id (Team-ID-signed). tier 3: an ad-hoc/unsigned
// binary (cdhash, or no requirement at all). Anything else is tier 2.
function computeTier(designatedRequirement, teamId) {
  if (designatedRequirement && designatedRequirement.includes('anchor apple generic') && teamId) return 1;
  if (!designatedRequirement || designatedRequirement.includes('cdhash')) return 3;
  return 2;
}

/**
 * The signed identity of the running client. A `.app` bundle identity is its CFBundleIdentifier; a
 * bare executable's identity is its realpath. Non-darwin hosts have no codesign identity at all.
 */
function currentIdentity({ execPath = process.execPath, bundlePath = null, execFileSync = child_process.execFileSync, platform = process.platform } = {}) {
  if (platform !== 'darwin') {
    const clientId = realpathOrSelf(execPath);
    return { kind: 'path', clientId, path: clientId, teamId: null, tier: null, designatedRequirement: null, fingerprint: fingerprintOf(clientId, '') };
  }
  let kind;
  let clientId;
  let target;
  if (bundlePath) {
    kind = 'bundle';
    target = bundlePath;
    clientId = readBundleIdentifier(bundlePath, execFileSync) || bundlePath;
  } else {
    kind = 'path';
    clientId = realpathOrSelf(execPath);
    target = clientId;
  }
  const designatedRequirement = designateRequirementFor(target, execFileSync);
  const teamId = teamIdFor(target, execFileSync);
  const tier = computeTier(designatedRequirement, teamId);
  return { kind, clientId, path: target, teamId, tier, designatedRequirement, fingerprint: fingerprintOf(clientId, designatedRequirement) };
}

// The parsed ledger, or null when it is missing or corrupt. Never throws on bad input.
function readLedger(file, { fs: fsImpl = fs } = {}) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    return null;
  } catch {
    return null; /* expected: a missing or corrupt ledger is "no prior grant history", never a crash */
  }
}

function grantedStatus(grants, id) {
  const grant = grants ? grants[id] : null;
  return !!(grant && grant.status === 'granted');
}

// ---- the per-Mac DECLINE map ---------------------------------------------------------
//
// `declined: { [rowId]: { at, needKinds: [...] } }` — the owner can decline an ask on this
// Mac. It lives ON THE MAC (this ledger file), so the refusal sticks for that machine alone and a
// different Mac is untouched. `needKinds` is the evidence the decline was made against: when the row
// later grows a NEW need kind (new evidence), the producer raises the ask again.

/**
 * The `declined` map, normalised: object only, string row ids, `{ at:string, needKinds:string[] }`
 * entries, bounded. A missing/corrupt field reads as `{}` — never a throw, never a coerced value.
 */
function declinedMap(ledger) {
  const raw = ledger && typeof ledger === 'object' && !Array.isArray(ledger) ? ledger.declined : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const rowId of Object.keys(raw).slice(0, MAX_DECLINED_ROWS)) {
    if (!rowId) continue;
    const entry = raw[rowId];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const at = typeof entry.at === 'string' ? entry.at : '';
    const kinds = Array.isArray(entry.needKinds)
      ? [...new Set(entry.needKinds.filter((kind) => typeof kind === 'string' && kind))].slice(0, MAX_DECLINED_NEED_KINDS)
      : [];
    out[rowId] = { at, needKinds: kinds };
  }
  return out;
}

/** The recorded decline for `rowId`, or null. */
function declinedFor(ledger, rowId) {
  const id = rowId == null ? '' : String(rowId).trim();
  if (!id) return null;
  return declinedMap(ledger)[id] || null;
}

/**
 * A copy of `ledger` with `rowId` declined for `needKinds` at `now`. Pure — the caller writes it with
 * `writeLedger`. An empty `rowId` is a no-op (a copy), so a malformed call can never move the ledger.
 */
function withDecline(ledger, rowId, needKinds, now = new Date()) {
  const id = rowId == null ? '' : String(rowId).trim();
  const base = ledger && typeof ledger === 'object' && !Array.isArray(ledger) ? { ...ledger } : { schema: LEDGER_SCHEMA };
  const declined = declinedMap(ledger);
  if (!id) return { ...base, declined };
  declined[id] = {
    at: coerceStamp(now),
    needKinds: [...new Set((Array.isArray(needKinds) ? needKinds : []).filter((kind) => typeof kind === 'string' && kind))].slice(0, MAX_DECLINED_NEED_KINDS),
  };
  return { ...base, schema: base.schema || LEDGER_SCHEMA, declined };
}

/** A copy of `ledger` with `rowId`'s decline removed (the owner changed their mind). Pure. */
function withoutDecline(ledger, rowId) {
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) return ledger;
  const declined = declinedMap(ledger);
  const id = rowId == null ? '' : String(rowId).trim();
  if (!id || !declined[id]) return { ...ledger, declined };
  delete declined[id];
  return { ...ledger, declined };
}

/**
 * True when `row`'s CURRENT need kinds are all covered by a recorded decline — new evidence (a need
 * kind the decline never saw) reads false, so the producer asks again.
 */
function declineCovers(declinedEntry, needKinds) {
  const covered = declinedEntry && Array.isArray(declinedEntry.needKinds) ? declinedEntry.needKinds : null;
  if (!covered) return false;
  const kinds = Array.isArray(needKinds) ? needKinds.filter((kind) => typeof kind === 'string' && kind) : [];
  return kinds.every((kind) => covered.includes(kind));
}

// ---- the HUB-SYNCED decline register ----------------------------------------------------
//
// A per-row map KEYED BY MACHINE ID, held in the ONE CTM setting `permissions.declined` and carried to
// every member by the pool-config sweep (lib/pool-config-registry.js). A hub records the owner's "not on
// this Mac" here for a machine it cannot reach; each Mac reads its OWN slice back and unions it with its
// local ledger (`declinedMap`). The value shape per row is the same `{ at, needKinds, reason? }` the
// ledger's own `withDecline` writes, so the two sources are interchangeable to the reader.

/** The register shape normalised: object of `{ [machineId]: { rows: { [rowId]: {at, needKinds, reason?} } } }`, bounded. */
function normalizeDeclinedRows(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const rowId of Object.keys(raw).slice(0, MAX_DECLINED_ROWS)) {
    const id = rowId == null ? '' : String(rowId);
    if (!id) continue;
    const entry = raw[rowId];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const at = typeof entry.at === 'string' ? entry.at : '';
    const kinds = Array.isArray(entry.needKinds)
      ? [...new Set(entry.needKinds.filter((kind) => typeof kind === 'string' && kind))].slice(0, MAX_DECLINED_NEED_KINDS)
      : [];
    const row = { at, needKinds: kinds };
    if (typeof entry.reason === 'string' && entry.reason) row.reason = entry.reason.slice(0, MAX_DECLINED_REASON);
    out[id] = row;
  }
  return out;
}

/** The whole register normalised: `{ [machineId]: { rows } }`, machines bounded, empty rows dropped. */
function normalizeDeclinedRegister(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const machineId of Object.keys(raw).slice(0, MAX_DECLINED_MACHINES)) {
    const id = machineId == null ? '' : String(machineId);
    if (!id) continue;
    const entry = raw[machineId];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rows = normalizeDeclinedRows(entry.rows);
    if (!Object.keys(rows).length) continue;
    out[id] = { rows };
  }
  return out;
}

/** ONE machine's declined rows out of the register — the slice a box reads for its own id. `{}` when absent. */
function declinedRowsFor(register, machineId) {
  const id = machineId == null ? '' : String(machineId).trim();
  if (!id) return {};
  const entry = normalizeDeclinedRegister(register)[id];
  return entry ? entry.rows : {};
}

/**
 * A copy of `register` with `rowId` declined for `machineId` at `now` (the write side, a pure
 * read-modify-write the caller persists). An empty machine id or row id is a no-op copy, so a malformed
 * call can never move the register. The `reason` is optional and bounded.
 */
function withDeclinedRow(register, machineId, rowId, { reason = '', needKinds = [], now = new Date() } = {}) {
  const id = machineId == null ? '' : String(machineId).trim();
  const row = rowId == null ? '' : String(rowId).trim();
  const out = normalizeDeclinedRegister(register);
  if (!id || !row) return out;
  const kinds = [...new Set((Array.isArray(needKinds) ? needKinds : []).filter((kind) => typeof kind === 'string' && kind))].slice(0, MAX_DECLINED_NEED_KINDS);
  const entry = { at: coerceStamp(now), needKinds: kinds };
  const text = typeof reason === 'string' ? reason.trim().slice(0, MAX_DECLINED_REASON) : '';
  if (text) entry.reason = text;
  out[id] = { rows: { ...(out[id] ? out[id].rows : {}), [row]: entry } };
  return out;
}

/**
 * Union several declined-row maps (a box's local ledger map and its register slice) into one: a row
 * declined in EITHER is declined, its `needKinds` the union, its `reason` the first one seen. Pure.
 */
function mergeDeclinedRows(...maps) {
  const out = {};
  for (const map of maps) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const rowId of Object.keys(map)) {
      const id = rowId == null ? '' : String(rowId);
      if (!id) continue;
      const entry = map[rowId];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const kinds = Array.isArray(entry.needKinds) ? entry.needKinds : [];
      const prev = out[id];
      if (!prev) {
        out[id] = { at: typeof entry.at === 'string' ? entry.at : '', needKinds: [...kinds] };
      } else {
        out[id] = { at: prev.at || (typeof entry.at === 'string' ? entry.at : ''), needKinds: [...new Set([...prev.needKinds, ...kinds])].slice(0, MAX_DECLINED_NEED_KINDS) };
      }
      const reason = (prev && prev.reason) || (typeof entry.reason === 'string' ? entry.reason : '');
      if (reason) out[id].reason = reason;
    }
  }
  return out;
}

/**
 * Name every permission loss the current probe rows imply, with its cause. Pure.
 *
 * A row that is `unknown`/`unavailable` never produces a loss (we cannot tell). A granted row never
 * does. Everything else is attributed to one of: revoked_or_reset, identity_changed, cutover,
 * never_granted.
 */
function diffLedger(prev, identity, probeRows) {
  const out = [];
  const current = identity || {};
  const prevFingerprint = prev && prev.identity ? prev.identity.fingerprint : null;
  const prevGrants = prev && prev.grants ? prev.grants : null;
  for (const row of (Array.isArray(probeRows) ? probeRows : [])) {
    if (!row) continue;
    const status = row.status;
    if (status === 'granted') continue;
    if (status !== 'denied' && status !== 'not_determined') continue;
    const wasGranted = grantedStatus(prevGrants, row.id);
    const sameIdentity = prevFingerprint === current.fingerprint;
    let cause;
    if (wasGranted && sameIdentity) cause = 'revoked_or_reset'; // a TCC reset reads not_determined, a revoke reads denied
    else if (wasGranted && !sameIdentity) cause = 'identity_changed';
    else if (!prev && current.kind === 'bundle') cause = 'cutover';
    else cause = 'never_granted';
    const loss = {
      permissionId: row.id,
      cause,
      fromFingerprint: prevFingerprint,
      toFingerprint: current.fingerprint,
    };
    if (cause === 'identity_changed') {
      const legacy = [];
      if (prev && prev.identity && prev.identity.path) legacy.push(prev.identity.path);
      if (prev && Array.isArray(prev.legacyClients)) legacy.push(...prev.legacyClients);
      const unique = [...new Set(legacy.filter(Boolean))];
      if (unique.length) loss.legacyPaths = unique;
    }
    out.push(loss);
  }
  return out;
}

function coerceStamp(now) {
  const value = now instanceof Date ? now : new Date(now);
  return value.toISOString();
}

function mergeLegacyClients(prev, legacyClients, fpChanged) {
  const merged = [];
  if (prev && Array.isArray(prev.legacyClients)) merged.push(...prev.legacyClients);
  if (Array.isArray(legacyClients)) merged.push(...legacyClients);
  if (fpChanged && prev && prev.identity && prev.identity.clientId) merged.push(prev.identity.clientId);
  return [...new Set(merged.filter((value) => typeof value === 'string' && value))];
}

/**
 * The next ledger. A grant is recorded only for a row verified `granted`; when the identity is
 * unchanged a previously granted row that is now lost KEEPS its record and gains `lostAt` (history,
 * and diffLedger still reports it). When the identity changed the old grants move to `previous`.
 */
function nextLedger(prev, identity, probeRows, { legacyClients = [], now = new Date() } = {}) {
  const current = identity || {};
  const prevFingerprint = prev && prev.identity ? prev.identity.fingerprint : null;
  const fpChanged = !!(prev && prev.identity && prevFingerprint !== current.fingerprint);
  const stamp = coerceStamp(now);
  const prevGrants = prev && prev.grants ? prev.grants : null;
  const grants = {};
  for (const row of (Array.isArray(probeRows) ? probeRows : [])) {
    if (!row) continue;
    const priorGrant = prevGrants ? prevGrants[row.id] : null;
    if (row.status === 'granted') {
      grants[row.id] = { status: 'granted', verifiedAt: stamp };
    } else if (!fpChanged && priorGrant && priorGrant.status === 'granted') {
      if (row.status === 'denied' || row.status === 'not_determined') {
        grants[row.id] = { ...priorGrant, lostAt: stamp };
      } else {
        grants[row.id] = { ...priorGrant };
      }
    }
  }
  const next = {
    schema: LEDGER_SCHEMA,
    identity: current,
    grants,
    // The owner's per-Mac decline map is preserved across every rewrite (a grant
    // verification pass must never silently un-decline a row the owner refused).
    declined: declinedMap(prev),
    legacyClients: mergeLegacyClients(prev, legacyClients, fpChanged),
    updatedAt: stamp,
  };
  if (fpChanged && prev) {
    next.previous = { identity: prev.identity, grants: prev.grants || {} };
  }
  return next;
}

// Atomic write: a 0600 tmp sibling, fsync, rename over the target, then a final 0600 chmod. A crash
// between the tmp write and the rename leaves the previous file untouched and parseable.
function writeLedger(file, obj, { fs: fsImpl } = {}) {
  const io = Object.assign({}, fs, fsImpl || {});
  try { io.mkdirSync(path.dirname(file), { recursive: true }); }
  catch { /* expected: the parent usually exists; a real failure surfaces on the write below */ }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = io.openSync(tmp, 'w', 0o600);
  try {
    io.writeFileSync(fd, `${JSON.stringify(obj, null, 2)}\n`);
    if (typeof io.fsyncSync === 'function') io.fsyncSync(fd);
  } finally {
    io.closeSync(fd);
  }
  io.renameSync(tmp, file);
  io.chmodSync(file, 0o600);
  return file;
}

// The dismissal key for a loss. Includes the identity fingerprint, so a new identity shows the
// warning again even if the owner dismissed the old one.
function dismissKey(loss) {
  const value = loss || {};
  const fingerprint = value.toFingerprint || value.fromFingerprint || 'none';
  return `perm-loss:${value.permissionId}:${fingerprint}`;
}

module.exports = {
  LEDGER_SCHEMA,
  ledgerPath,
  parseDesignatedRequirement,
  currentIdentity,
  fingerprintOf,
  readLedger,
  diffLedger,
  nextLedger,
  writeLedger,
  dismissKey,
  declinedMap,
  declinedFor,
  withDecline,
  withoutDecline,
  declineCovers,
  DECLINED_SETTING_KEY,
  MAX_DECLINED_REASON,
  normalizeDeclinedRows,
  normalizeDeclinedRegister,
  declinedRowsFor,
  withDeclinedRow,
  mergeDeclinedRows,
};
