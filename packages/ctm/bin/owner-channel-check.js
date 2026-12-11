#!/usr/bin/env node
'use strict';

// READ-ONLY owner-channel row checker.
//
// WHY. The `direct` owner channel (lib/owner-machine-channel.js `resolveOwnerMachineChannel` /
// `ownerChannelRequest`) carries the pool bearer, so a parallel change stops it from dialling a
// plaintext (`http:`) row unless the row's host is a tailnet ADDRESS (`100.64.0.0/10`,
// `fd7a:115c:a1e0::/48`); `https:` rows stay allowed and `<name>.localhost` rows are the untouched
// `forward` kind. That refusal takes effect at the next CTM restart, so the security owner runs
// THIS checker on each of the owner's machines BEFORE the restart: it answers, per registry row,
// whether that row survives the rule — the pool's own membership is never cut by surprise.
//
// WHAT IT READS. This machine's own `machines` rows (db/parts/08-migrate-to-2.js carries the
// column list) — exactly the rows `lib/api/hub-role.js` hands the resolver, and exactly the URL the
// resolver dials (`row.url`; `urls_json` is NOT consulted, because the resolver does not consult
// it). The rule applied is the resolver's own rule, expressed with the resolver's own predicates
// (lib/lan-shared.js `isPrivateLanIPv4`, lib/transport-security.js `isTailscaleIPv4` /
// `isTailscaleIPv6` / `isLoopbackHostName`), so this checker cannot disagree with the dial path.
//
// WHAT IT NEVER DOES. It never opens the live database in place: it copies `<db>` (plus its `-wal`,
// the file an uncheckpointed write lives in) into a PRIVATE temp dir and opens the COPY read-only
// (`readonly: true`, no `-wal`/`-shm` side file is created beside the source, nothing is written to
// the source directory), then deletes the temp dir. The source directory's file list, file bytes and
// mtimes are byte-for-byte unchanged — tests/owner-channel-check.test.js proves exactly that against
// a WAL-mode source with an uncheckpointed write.
//
// USAGE
//   node bin/owner-channel-check.js [--db <path>] [--json]
//
//   --db <path>   the CTM database file (default: <data dir>/task-manager.db, then its flipped
//                 core sibling `<data dir>/core.db`, which is where `machines` lives once the
//                 core/telemetry domain split has flipped — lib/domain-db-paths.js).
//   --json        the same fields as one JSON object instead of the table.
//
// OUTPUT (one line per row, no host, no instance id, no display name, no token, no path):
//   row  scheme  class        verdict
//   1    http    tailnet      kept
//   `class` is one of: tailnet, private-lan, loopback, public, name, forward (or `invalid` for a row
//   the resolver would not even build a channel from today).
//   `verdict` is one of: kept, kept (needs pin), refused today, would be refused, skipped (self row),
//   skipped (disabled row).
//
// EXIT CODES: 0 always, unless the registry could not be read at all — then 2, with a message that
// never carries the home part of the path.
//
// LIMITS (deliberate, and stated rather than guessed): pool MEMBERSHIP (`rosterHasMember`, which
// decides whether a row is a channel at all) is read from the pool file, not this database, so this
// checker reports the ADDRESS-CLASS rule only; and a row's `urls_json` alternatives are not checked,
// because the resolver dials `url` alone.

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { getDataDir } = require('../lib/data-dir');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { isPrivateLanIPv4 } = require('../lib/lan-shared');
// The tailnet/loopback predicates are the SAME functions the dial guard uses — never a re-derived
// `100.64/10` here, which is how a checker drifts from the rule it reports on.
const { isTailscaleIPv4, isTailscaleIPv6, isLoopbackHostName } = require('../lib/transport-security');

const EXIT_OK = 0;
const EXIT_UNREADABLE = 2;
// The copy this file may create is a throwaway `<db>` + `-wal` pair; nothing else is ever read.
const COPY_SUFFIXES = Object.freeze(['', '-wal']);
const PIN_RE = /^[0-9a-f]{64}$/;
const FORWARD_HOST_RE = /^[a-z0-9][a-z0-9-]*\.localhost$/; // the resolver's own `forward` shape

const VERDICT = Object.freeze({
  KEPT: 'kept',
  NEEDS_PIN: 'kept (needs pin)',
  REFUSED_TODAY: 'refused today',
  WOULD_REFUSE: 'would be refused',
  SELF: 'skipped (self row)',
  DISABLED: 'skipped (disabled row)',
});
const CLASS = Object.freeze({
  TAILNET: 'tailnet',
  PRIVATE_LAN: 'private-lan',
  LOOPBACK: 'loopback',
  PUBLIC: 'public',
  NAME: 'name',
  FORWARD: 'forward',
  INVALID: 'invalid',
});

/** The address class of a host, in the ONE order that makes the classes disjoint. */
function addressClassOf(host) {
  if (FORWARD_HOST_RE.test(host)) return CLASS.FORWARD;
  if (isTailscaleIPv4(host) || isTailscaleIPv6(host)) return CLASS.TAILNET;
  if (isLoopbackHostName(host)) return CLASS.LOOPBACK;
  // lib/peer-transport.js's `isPrivateLanHost` IS `isPrivateLanIPv4` today; the RFC1918 predicate
  // lives in lib/lan-shared.js, so that is what is required here.
  if (isPrivateLanIPv4(host)) return CLASS.PRIVATE_LAN;
  if (net.isIP(host) !== 0) return CLASS.PUBLIC;
  return CLASS.NAME;
}

/**
 * The channel shape the resolver builds from a row URL — `{scheme, host, port, addressClass}`, or
 * `null` for a URL it turns into no channel at all (the same six preconditions, in the same order:
 * http(s), no userinfo/query/fragment, root path, an integer port, and a hostname).
 */
function channelShapeOf(rawUrl) {
  const url = String(rawUrl || '');
  if (!url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null; // expected: a malformed row URL is no channel, exactly as in the resolver
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const host = parsed.hostname.toLowerCase();
  if (!host) return null;
  return { scheme: parsed.protocol, host, port, addressClass: addressClassOf(host) };
}

/**
 * The row's published pin for THIS row URL, or '' — the rule is lib/peer-transport.js `pinFor`:
 * a 64-hex lowercase fingerprint counts only when the dial origin is one of the origins the
 * advertisement named. A pin is evidence about ONE address, never about a machine.
 */
function pinForShape(shape, lanTlsJson) {
  if (!shape) return '';
  let block = null;
  try {
    block = JSON.parse(String(lanTlsJson || '{}'));
  } catch {
    return ''; // expected: an unreadable advertisement pins nothing
  }
  if (!block || typeof block !== 'object') return '';
  const pin = String(block.fingerprint === undefined || block.fingerprint === null ? '' : block.fingerprint).trim().toLowerCase();
  if (!PIN_RE.test(pin)) return '';
  const wanted = `https://${shape.host}:${shape.port}`;
  for (const advertised of Array.isArray(block.urls) ? block.urls : []) {
    try {
      if (new URL(String(advertised)).origin === new URL(wanted).origin) return pin;
    } catch {
      continue; // expected: an unparsable advertised url pins nothing
    }
  }
  return '';
}

/** The guard's verdict for one row: forward -> kept; https -> kept (private LAN: needs its pin). */
function verdictForShape(shape, lanTlsJson) {
  if (!shape) return VERDICT.REFUSED_TODAY; // no channel is built from this row today either
  if (shape.addressClass === CLASS.FORWARD) return VERDICT.KEPT; // loopback dial, no credential
  if (shape.scheme === 'https:') {
    return shape.addressClass === CLASS.PRIVATE_LAN && !pinForShape(shape, lanTlsJson)
      ? VERDICT.NEEDS_PIN
      : VERDICT.KEPT;
  }
  // http: plaintext carries the pool bearer, so only a tailnet ADDRESS keeps it; RFC1918 is already
  // refused today, and every other class (public, name — including `*.ts.net` — and loopback) is
  // refused by the rule taking effect at the next restart.
  if (shape.addressClass === CLASS.TAILNET) return VERDICT.KEPT;
  if (shape.addressClass === CLASS.PRIVATE_LAN) return VERDICT.REFUSED_TODAY;
  return VERDICT.WOULD_REFUSE;
}

/**
 * One output row: the row number, the scheme, the address class and the verdict — and NOTHING else
 * (no host, no instance id, no display name, no path).
 */
function describeRow(row, index, selfInstanceId) {
  const shape = channelShapeOf(row && row.url);
  const base = {
    row: index,
    scheme: shape ? shape.scheme : '-',
    addressClass: shape ? shape.addressClass : CLASS.INVALID,
  };
  const id = String((row && row.instance_id) || '');
  if (selfInstanceId && id && id === selfInstanceId) return { ...base, verdict: VERDICT.SELF };
  if (!(Number(row && row.enabled) === 1)) return { ...base, verdict: VERDICT.DISABLED };
  return { ...base, verdict: verdictForShape(shape, row && row.lan_tls_json) };
}

// ── reading the registry (read-only, on a private copy) ──────────────────────────────────────────

/** Copy `<db>` (+ its uncheckpointed `-wal`) into `dir`; returns the copy's path. */
function copyForRead(dbPath, dir) {
  const target = path.join(dir, path.basename(dbPath));
  for (const suffix of COPY_SUFFIXES) {
    const source = `${dbPath}${suffix}`;
    if (!fs.existsSync(source)) continue;
    fs.copyFileSync(source, `${target}${suffix}`);
  }
  return target;
}

function tableExists(handle, table) {
  try {
    return !!handle.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', table);
  } catch {
    return false; // expected: an unreadable/foreign copy is "no such table", never a crash
  }
}

function machineRowsFrom(handle) {
  const columns = 'instance_id, url, enabled, lan_tls_json';
  return handle.prepare(`SELECT ${columns} FROM machines ORDER BY instance_id`).all();
}

/** The self instance id, read from the SAME copy (`instance_identity` may be absent). */
function selfInstanceIdFrom(handle) {
  try {
    return String((handle.prepare('SELECT instance_id FROM instance_identity LIMIT 1').get() || {}).instance_id || '');
  } catch {
    return ''; // expected: no identity table (or no row) means no row is known to be self
  }
}

/**
 * The candidate database files, in the order CTM itself resolves them: the base file, then its
 * flipped core sibling (`machines` is a `core`-domain table — lib/db-domain-tables.js). An explicit
 * `--db` names exactly one file: no sibling is probed for it.
 */
function candidateDbPaths(dbArg) {
  const base = path.resolve(String(dbArg || '').trim() || path.join(getDataDir(), 'task-manager.db'));
  const candidates = [base];
  if (!String(dbArg || '').trim()) {
    try {
      const core = resolveDomainDbPath('core', base, { flipped: true });
      if (core && core !== base) candidates.push(core);
    } catch {
      // expected: a domain resolver that cannot answer leaves the base file as the only candidate
    }
  }
  return candidates;
}

/**
 * Read every row of the first candidate that actually carries a `machines` table. Returns
 * `{ok: true, rows, selfInstanceId}`, or `{ok: false, reason}` for the caller to report (exit 2).
 */
function readRegistry({ dbArg } = {}) {
  const candidates = candidateDbPaths(dbArg);
  const missing = candidates.filter((candidate) => !fs.existsSync(candidate));
  if (missing.length === candidates.length) return { ok: false, reason: 'not found', path: candidates[0] };
  const Database = loadSqliteDriver({ source: 'owner-channel-check' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-channel-check-'));
  try {
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      const copy = copyForRead(candidate, dir);
      let handle = null;
      try {
        handle = new Database(copy, { readonly: true, fileMustExist: true });
      } catch (error) {
        return { ok: false, reason: `sqlite ${String((error && error.code) || 'open_failed')}`, path: candidate };
      }
      try {
        if (!tableExists(handle, 'machines')) continue;
        return { ok: true, rows: machineRowsFrom(handle), selfInstanceId: selfInstanceIdFrom(handle), path: candidate };
      } catch (error) {
        return { ok: false, reason: `sqlite ${String((error && error.code) || 'read_failed')}`, path: candidate };
      } finally {
        try { handle.close(); } catch { /* expected: a copy that will not close is deleted with the dir */ }
      }
    }
    return { ok: false, reason: 'no machines table', path: candidates[0] };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── output ──────────────────────────────────────────────────────────────────────────────────────

/** A path with its home part removed — the only form a refusal message may carry. */
function hideHome(value) {
  const home = os.homedir();
  const text = String(value === undefined || value === null ? '' : value);
  return home && text.startsWith(home) ? `~${text.slice(home.length)}` : text;
}

function renderTable(rows) {
  const header = ['row', 'scheme', 'class', 'verdict'];
  const body = rows.map((row) => [String(row.row), row.scheme, row.addressClass, row.verdict]);
  const widths = header.map((title, index) => Math.max(title.length, ...body.map((cells) => cells[index].length)));
  return [header, ...body]
    .map((cells) => cells.map((cell, index) => (index === 0 ? cell.padStart(widths[index]) : cell.padEnd(widths[index]))).join('  ').trimEnd())
    .join('\n');
}

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const out = { db: '', json: false, help: false };
  for (let i = 0; i < args.length; i += 1) {
    const item = String(args[i]);
    if (item === '--json') { out.json = true; continue; }
    if (item === '--help' || item === '-h') { out.help = true; continue; }
    if (item === '--db') { out.db = String(args[i + 1] || ''); i += 1; continue; }
    if (item.startsWith('--db=')) { out.db = item.slice('--db='.length); continue; }
  }
  return out;
}

/** Exit code + the two streams this bin writes. Returns 0/2 — never throws. */
function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write('usage: node bin/owner-channel-check.js [--db <path>] [--json]\n');
    return EXIT_OK;
  }
  let read = null;
  try {
    read = readRegistry({ dbArg: options.db });
  } catch (error) {
    process.stderr.write(`owner-channel-check: cannot read the machines registry (${hideHome(String((error && error.message) || error))})\n`);
    return EXIT_UNREADABLE;
  }
  if (!read.ok) {
    process.stderr.write(`owner-channel-check: cannot read the machines registry (${read.reason}; ${hideHome(read.path)})\n`);
    return EXIT_UNREADABLE;
  }
  const rows = read.rows.map((row, index) => describeRow(row, index + 1, read.selfInstanceId));
  process.stdout.write(options.json ? `${JSON.stringify({ rows }, null, 2)}\n` : `${renderTable(rows)}\n`);
  return EXIT_OK;
}

if (require.main === module) process.exitCode = main();

module.exports = { main, describeRow, channelShapeOf, addressClassOf, verdictForShape, pinForShape, renderTable };
