'use strict';

// LAN discovery for pool join.
//
// WHAT THIS IS. A joiner (an unpooled box showing a 12-symbol join code) advertises a
// `_ctm-join._tcp` DNS-SD service for exactly as long as its LAN pairing window is open
// (lib/lan-pairing-window.js). A hub's `POST /api/machines/pair { joinCode }` with NO typed url
// either BROWSEs that advertisement (the system mDNS daemon — `dns-sd` on macOS, avahi on Linux:
// both own UDP 5353, so coexistence is by construction) or, when nothing was browsed, SWEEPs its own
// private IPv4 /24 for the box's open LAN listener. A typed url never enters this module.
//
// THE RULE THAT NEVER BENDS. Every host, port and TXT field this module returns is only a
// CANDIDATE. Nothing here dials, fetches, trusts or pins: the caller
// (lib/api/machine-directory-pairing.js) runs the existing `_tagCheck(url, code8, tag4)` — a bare TLS
// handshake with the presented SPKI hashed and the join tag compared under `crypto.timingSafeEqual`,
// the socket destroyed before a byte is written — and only a MATCH sets the pin. No HTTP request goes
// to any candidate before its tag matches. Only private-LAN IPv4 addresses ever become candidates
// (`isPrivateLanIPv4`): a browsed IPv6 ULA/link-local row is parsed and then DROPPED, because the dial
// side (`_lanHttpsDial` → `peerTransport.isPrivateLanHost`) is IPv4-only — see nearbyFromRecords.
//
// NO NEW DEPENDENCY. `multicast-dns` was dropped: a hand-rolled responder could not share
// UDP 5353 with a running daemon, and the bounded sweep covers a daemon-less network. Both browse and
// advertise take the launcher as an injectable PARAMETER (`execFile`, defaulting to the brokered
// launcher below), so unit tests drive fake processes and never fork.
//
// THE FLAG. `CTM_POOL_MDNS` (default ON) is read through lib/env-flags.js `boolFlag` — this file holds
// no raw `process.env.CTM_*` read (tools/flag-lint.js), and 'off'/'unavailable' both mean "no socket,
// no browse, no advertisement".

// (main-thread-lint): EVERY launcher in this file is the BROKERED one (lib/process-launch.js —
// node's own execFile signature, but on the spawn broker, so neither a 1.5 s browse child nor a
// long-lived advertiser makes the multi-GB CTM server fork itself). There is no raw `node:child_process`
// require, and no literal launcher call token, left in this file: the launcher is a PARAMETER of
// `_exec(runChild, …)` / `_launchAdvertiser(runChild, …)`, so bin/main-thread-lint.js needs no
// exemption row here. An absent/0 `timeout` is "run until stopped", which is what the advertiser needs.
const { execFile: launchThroughBroker } = require('./process-launch');
const fs = require('node:fs');
const path = require('node:path');

// The advertiser supervisor (workers/pool-advertiser-supervisor.js) — a parent-death wrapper
// that keeps a hard-killed CTM's long-lived dns-sd/avahi advertiser from outliving it. See that
// file for the mechanism; the wrapper is applied ONLY to the default launcher below, so an injected
// launcher (every unit test) still sees the exact daemon argv.
const ADVERTISER_SUPERVISOR = path.join(__dirname, '..', 'workers', 'pool-advertiser-supervisor.js');

const flags = require('./env-flags');
const { LAN_PORT_OFFSET } = require('./lan-direct-flag');
// The ONE LAN-address classifier, and the lister the listener itself binds from (shared policy: this
// module must never disagree with lib/lan-listener.js about what "this machine's LAN address" means).
const { isPrivateLanIPv4, listLanAddresses } = require('./lan-listener');

// The service type both backends advertise/browse. The label is fixed: a rename is a protocol
// change, not a config knob.
const SERVICE_TYPE = '_ctm-join._tcp';
// The DNS-SD instance name bound shared by the advertise argv and the TXT `n=` field.
const MAX_NAME_BYTES = 63;
// A browse is bounded so a daemon that keeps a socket open for ever can never hold a pair request
// open; the children are killed at the end of the window regardless of what they printed.
const DEFAULT_BROWSE_TIMEOUT_MS = 1500;
// The advertiser is a long-lived child whose daemon prints only a line or two, so a 64 KiB buffer is
// ample (process-launch's own default is 1 MiB) and the cap keeps a chatty daemon bounded.
const ADVERTISE_MAX_BUFFER = 64 * 1024;
// The TXT `spki` is the 64-hex sha256 of the LAN leaf's SPKI DER — the same value the tag check
// hashes, so a record without it can never be paired.
const SPKI_RE = /^[0-9a-f]{64}$/;
// The default primary port, matching lib/server-config.js's own default — read through env-flags so no
// raw `process.env.CTM_*` read lives here.
const DEFAULT_PRIMARY_PORT = 3456;

/** True unless `CTM_POOL_MDNS` is a falsy token (default ON). */
function mdnsEnabled() {
  return flags.boolFlag('CTM_POOL_MDNS', true);
}

/** A `which`-style PATH probe: the executable's path, or '' when it is not on PATH. */
function _defaultWhich(cmd) {
  const name = String(cmd || '');
  if (!name) return '';
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      // expected: this PATH entry does not hold an executable of that name — keep scanning.
    }
  }
  return '';
}

/**
 * Which discovery backend this host has: the system daemon when present, else 'none'.
 * `multicast-dns` is deliberately NOT an option — see the file header. `which`/`exists` are injectable
 * so a platform case never depends on this host's PATH.
 *
 * @param {{platform?:string, which?:Function, exists?:Function}} [input]
 * @returns {'dns-sd'|'avahi'|'none'}
 */
function detectBackend({ platform = process.platform, which = _defaultWhich, exists = fs.existsSync } = {}) {
  const os = String(platform || '');
  if (os === 'darwin' && exists('/usr/bin/dns-sd')) return 'dns-sd';
  if (os === 'linux' && which('avahi-publish-service') && which('avahi-browse')) return 'avahi';
  return 'none';
}

/**
 * The discovery state a caller reports: 'off' when the flag is off (no backend is even
 * probed, so no socket can be bound), 'unavailable' when the flag is on but no daemon exists, else
 * 'on'.
 *
 * @returns {'on'|'off'|'unavailable'}
 */
function discoveryState(input = {}) {
  if (!mdnsEnabled()) return 'off';
  return detectBackend(input) === 'none' ? 'unavailable' : 'on';
}

/** A print-safe, ASCII, ≤63-byte service instance name (the `n=` field, and the argv's own name). */
function sanitizeName(name) {
  const printable = String(name === undefined || name === null ? '' : name).replace(/[^\x20-\x7e]/g, '-').trim();
  // All survivors are ASCII, so a byte slice and a character slice agree.
  const bounded = Buffer.from(printable, 'utf8').subarray(0, MAX_NAME_BYTES).toString('utf8').trim();
  return bounded.replace(/-+$/, '') || 'ctm';
}

/** One warn line (never a throw) — the caller's sink, defaulting to console. */
function _warn(logger, ...args) {
  const sink = logger && typeof logger.warn === 'function' ? logger : console;
  try { sink.warn(...args); } catch { /* expected: an injected warn sink that throws must never fail discovery itself. */ }
}

/**
 * The exact argv per backend. Never a shell string: argv is passed as an array, so a display
 * name with spaces, quotes or a `;` is one argument, never a command.
 *
 * @returns {string[]|null}
 */
function _advertiseArgv(backend, { name, port, id, spki }) {
  const txt = [`id=${id}`, `n=${name}`, `spki=${spki}`];
  if (backend === 'avahi') return ['avahi-publish-service', name, SERVICE_TYPE, String(port), ...txt];
  if (backend === 'dns-sd') return ['dns-sd', '-R', name, SERVICE_TYPE, 'local', String(port), ...txt];
  return null;
}

/**
 * The DEFAULT launcher for the advertiser: still the brokered launcher, but the argv it
 * carries is the parent-death supervisor, not the daemon itself. The broker detaches the supervisor
 * (its own process group) and the supervisor runs the real daemon as its non-detached child, so a
 * group stop still reaches both, and a group SIGKILL of CTM leaves a supervisor that notices its
 * owner is gone and reaps the daemon. Only the default is wrapped: an injected launcher (every unit
 * test) still sees the exact daemon argv. Same signature as node's own `execFile`.
 */
function _launchAdvertiserThroughSupervisor(cmd, args, options, callback) {
  return launchThroughBroker(process.execPath, [ADVERTISER_SUPERVISOR, cmd, ...args], options, callback);
}

/**
 * One launch of the long-lived advertiser through the injected launcher. The launcher arrives as a
 * PARAMETER — the same shape as `_exec(runChild, …)` below — so this module owns no raw launcher
 * call of its own (a main-thread rule): the default is the brokered launcher under
 * the parent-death supervisor (`_launchAdvertiserThroughSupervisor`), and a unit test injects a fake
 * that sees the raw daemon argv. Only broker-supported options are passed
 * (`stdio`/`detached` are in lib/process-launch.js's UNSUPPORTED_OPTIONS and would force the
 * native fallback); no `timeout` means "run until stopped".
 *
 * @returns {{pid?:number, kill:Function}} whatever the launcher returned
 */
function _launchAdvertiser(runChild, argv, onExit) {
  return runChild(argv[0], argv.slice(1), { env: process.env, cwd: process.cwd(), maxBuffer: ADVERTISE_MAX_BUFFER }, onExit);
}

/**
 * Advertise this machine's join listener while its pairing window is open. A no-op handle (no
 * process, `stop()` a no-op) whenever the flag is off, no backend exists, or the identity is
 * incomplete — so the caller never has to branch on any of it.
 *
 * The advertiser is a LONG-LIVED child, so it goes through the same brokered launcher as the browse
 * exec: an absent/0 `timeout` means "run until stopped", the handle's `kill(signal)` works
 * both brokered (`client.cancel`) and on the native fallback (`child.kill`), and the callback fires
 * only when the child finally exits. No `stdio`/`detached` is passed — both are in
 * lib/process-launch.js's UNSUPPORTED_OPTIONS and would silently force the native path.
 *
 * @param {object} input
 * @param {string} input.instanceId the TXT `id=` (this box's own minted instance id)
 * @param {string} [input.displayName] the TXT `n=` / instance name (sanitised, ≤63 bytes)
 * @param {string} input.spki the TXT `spki=` (64-hex sha256 of the LAN leaf SPKI DER)
 * @param {number} input.port the SRV port (the LAN listener's own port)
 * @param {'dns-sd'|'avahi'|'none'} [input.backend] defaults to `detectBackend()`
 * @param {Function} [input.execFile] injectable launcher (tests drive fake processes)
 * @param {object} [input.logger] `{warn}` sink; defaults to console
 * @returns {{backend:string, pid:number|null, stop:Function}} `pid` is read lazily: the broker reports
 *   it once the child has spawned, so it can still be null right after this call.
 */
function startAdvertising({
  instanceId,
  displayName,
  spki,
  port,
  backend,
  execFile = _launchAdvertiserThroughSupervisor,
  logger,
} = {}) {
  const chosen = backend || detectBackend();
  const noop = { backend: chosen, pid: null, stop() {} };
  if (!mdnsEnabled() || chosen === 'none') return noop;
  const id = String(instanceId || '').trim();
  const key = String(spki || '').trim().toLowerCase();
  const portNumber = Number(port);
  if (!id || !SPKI_RE.test(key) || !Number.isInteger(portNumber) || portNumber <= 0 || portNumber > 65535) return noop;
  const argv = _advertiseArgv(chosen, { name: sanitizeName(displayName || id), port: portNumber, id, spki: key });
  if (!argv) return noop;
  let handle = null;
  let stopped = false;
  try {
    handle = _launchAdvertiser(execFile, argv, (error) => {
      // The callback fires on EXIT, which for `avahi-publish-service` / `dns-sd -R` is meant to happen
      // only after stop()'s kill.
      if (stopped) return;
      // REPORT: the daemon exited on its own before the window closed — a missing or refusing
      // advertiser advertises nothing, and the caller keeps the no-op handle it already holds.
      _warn(logger, '[pool-discovery] advertise exited early:', (error && error.message) || 'the daemon stopped before the pairing window closed');
    });
  } catch (error) {
    // REPORT: a launcher that throws synchronously advertises nothing and is logged once; the caller
    // still holds a valid no-op handle.
    _warn(logger, '[pool-discovery] advertise failed:', (error && error.message) || 'unknown error');
    return noop;
  }
  return {
    backend: chosen,
    /** Read lazily: under the broker the pid arrives with the spawn, after this call returns. */
    get pid() {
      return handle && Number.isInteger(handle.pid) ? handle.pid : null;
    },
    /** Idempotent: kills the child once; a second call is a no-op. */
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        if (handle && typeof handle.kill === 'function') handle.kill();
      } catch {
        // expected: a child that has already exited needs no second kill.
      }
    },
  };
}

// --- avahi (-rpt) parsing ----------------------------------------------------------------------

/**
 * Split one avahi-browse `-p` line into its 10 fields, leaving the TXT field intact (a TXT value may
 * itself contain ';', which avahi escapes — so the split is bounded to the 9 real separators).
 *
 * @returns {string[]|null} 10 fields, or null when the line is not a full resolved record
 */
function _splitAvahiLine(line) {
  const parts = [];
  let rest = String(line || '');
  for (let index = 0; index < 9; index += 1) {
    const at = rest.indexOf(';');
    if (at === -1) return null;
    parts.push(rest.slice(0, at));
    rest = rest.slice(at + 1);
  }
  parts.push(rest);
  return parts;
}

/**
 * The TXT tail of an avahi `-p` record, as a plain object. avahi prints it as space-separated quoted
 * pairs (`"id=…" "n=…" "spki=…"`), so the quoted tokens are what is read; a bare or `;`-separated
 * spelling is accepted too, since a fixture or a different daemon build may not quote.
 */
function parseAvahiTxt(field) {
  const out = {};
  const raw = String(field === undefined || field === null ? '' : field).trim();
  if (!raw) return out;
  const tokens = raw.includes('"') ? (raw.match(/"[^"]*"/g) || []).map((token) => token.slice(1, -1)) : raw.split(/[;\s]+/);
  for (const token of tokens) {
    const eq = token.indexOf('=');
    if (eq <= 0) continue;
    out[token.slice(0, eq)] = token.slice(eq + 1);
  }
  return out;
}

/**
 * Parse `avahi-browse -rpt _ctm-join._tcp` output into raw records. Only resolved (`=`) lines with an
 * address and a port survive; every other line (the `+`/`-` lifecycle rows, the header, garbage) is
 * ignored. No filtering or de-duplication happens here — `nearbyFromRecords` owns that.
 *
 * @param {string} text
 * @returns {Array<{instanceId:string, displayName:string, address:string, port:number, spki:string}>}
 */
function parseAvahiBrowse(text) {
  const records = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('=')) continue; // '+'/'-'/garbage: not a resolved record
    const parts = _splitAvahiLine(line);
    if (!parts) continue;
    const address = String(parts[7] || '').trim();
    const port = Number(parts[8]);
    if (!address || !Number.isInteger(port) || port <= 0 || port > 65535) continue;
    const txt = parseAvahiTxt(parts[9]);
    records.push({
      instanceId: String(txt.id || '').trim(),
      displayName: String(txt.n || parts[3] || '').trim(),
      address,
      port,
      spki: String(txt.spki || '').trim().toLowerCase(),
    });
  }
  return records;
}

// --- dns-sd parsing ---------------------------------------------------------------------------

/**
 * The instance names in `dns-sd -B _ctm-join._tcp local` output. The name is the whole tail after the
 * service-type column (a DNS-SD instance name may contain spaces).
 *
 * @param {string} text
 * @returns {string[]}
 */
function parseDnsSdBrowseInstances(text) {
  const names = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/(^|\s)(Add|Rmv|Remove)\s+\d+\s+\d+\s+/.test(line)) continue;
    const match = line.match(/(?:Add|Rmv|Remove)\s+\d+\s+\d+\s+(\S+)\s+(\S+)\s+(.+)$/);
    if (!match) continue;
    const name = match[3].trim();
    if (name) names.push(name);
  }
  return names;
}

/**
 * Resolve one `dns-sd -L <name> _ctm-join._tcp local` transcript: the host and port from the
 * "can be reached at <host>:<port>" line, and the identity from the TXT line.
 *
 * @param {string} text
 * @returns {{host:string, port:number, instanceId:string, displayName:string, spki:string}}
 */
function parseDnsSdLookup(text) {
  const src = String(text || '');
  const reach = src.match(/can be reached at\s+(\S+?):(\d+)/i);
  const host = reach ? reach[1] : '';
  const port = reach ? Number(reach[2]) : 0;
  const txt = {};
  const txtLine = src.split(/\r?\n/).find((line) => /(^|\s)id=/.test(line));
  if (txtLine) {
    for (const pair of txtLine.trim().split(/\s+/)) {
      const eq = pair.indexOf('=');
      if (eq > 0) txt[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  return {
    host,
    port: Number.isInteger(port) && port > 0 ? port : 0,
    instanceId: String(txt.id || '').trim(),
    displayName: String(txt.n || '').trim(),
    spki: String(txt.spki || '').trim().toLowerCase(),
  };
}

/** The address token in `dns-sd -G v4 <host>` output (the first dotted quad printed). */
function parseDnsSdAddress(text) {
  const match = String(text || '').match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
  return match ? match[1] : '';
}

// --- candidate shaping ------------------------------------------------------------------------

/** True for an IPv6 address in fc00::/7 (ULA) or fe80::/10 (link-local) — a non-global address. */
function _isPrivateLanIPv6(value) {
  const host = String(value || '').split('%')[0].trim().toLowerCase();
  if (!host.includes(':') || !/^[0-9a-f:]+$/.test(host)) return false;
  const first = host.split(':')[0];
  const group = first === '' ? 0 : parseInt(first, 16);
  if (!Number.isFinite(group)) return false;
  return (group & 0xfe00) === 0xfc00 || (group & 0xffc0) === 0xfe80;
}

/** A private-LAN IPv4/IPv6 address (IPv6 bracketed in a url by `urlFor`). */
function isPrivateLanAddress(value) {
  const address = String(value || '').trim();
  if (!address) return false;
  return address.includes(':') ? _isPrivateLanIPv6(address) : isPrivateLanIPv4(address);
}

/** `https://addr:port`, bracketing an IPv6 literal. */
function urlFor(address, port) {
  const host = String(address || '').trim();
  return host.includes(':') ? `https://[${host}]:${port}` : `https://${host}:${port}`;
}

/**
 * Raw records → the candidate DTO: private-LAN IPv4 addresses only, de-duplicated by instanceId
 * (first wins), url = `https://<addr>:<port>`. Every returned field is a HINT — the caller tag-checks
 * it before anything else happens.
 *
 * IPv6: one instance is commonly published on several addresses — avahi resolves BOTH the A and
 * the AAAA record and prints one row per address carrying the same TXT. The DIAL side is IPv4-only
 * (`peerTransport.isPrivateLanHost`), so an IPv6 row is never a candidate: skipping it here means an
 * instance is emitted with its IPv4 url whichever order the daemon printed the rows in, and an instance
 * whose ONLY address is IPv6 yields nothing at all (no per-record log — the caller's sweep is the
 * documented fallback).
 *
 * @returns {Array<{instanceId:string, displayName:string, url:string, spki:string}>}
 */
function nearbyFromRecords(records) {
  const byId = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (!record) continue;
    const address = String(record.address || '').trim();
    const port = Number(record.port);
    if (!isPrivateLanAddress(address) || !Number.isInteger(port) || port <= 0 || port > 65535) continue;
    if (address.includes(':')) continue; // IPv6 ULA/link-local: parsed, never dialled — see above
    const instanceId = String(record.instanceId || '').trim();
    if (!instanceId || byId.has(instanceId)) continue; // dedup by instanceId: the first IPv4 row wins
    byId.set(instanceId, {
      instanceId,
      displayName: String(record.displayName || ''),
      url: urlFor(address, port),
      spki: String(record.spki || '').toLowerCase(),
    });
  }
  return [...byId.values()];
}

// --- browsing ---------------------------------------------------------------------------------

/**
 * Run one child to completion (or to its bounded window) and hand back whatever it printed. A
 * timeout/non-zero exit still resolves — the caller's parser decides whether the output was usable.
 *
 * @returns {Promise<{stdout:string, error:Error|null}>}
 */
function _exec(runChild, cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    try {
      runChild(cmd, args, { timeout: timeoutMs, killSignal: 'SIGTERM', maxBuffer: 1 << 20, encoding: 'utf8' }, (error, stdout) => {
        settle(resolve, { stdout: String(stdout || ''), error: error || null });
      });
    } catch (error) {
      settle(reject, error); // a synchronous spawn throw: browse() reports [] once, with one line
    }
  });
}

async function _browseAvahi({ timeoutMs, execFile }) {
  const result = await _exec(execFile, 'avahi-browse', ['-rpt', SERVICE_TYPE], timeoutMs);
  if (result.error && !result.stdout) {
    const error = result.error;
    // REPORT via the caller: hand back an empty, flagged result rather than throwing.
    return { records: [], error };
  }
  return { records: nearbyFromRecords(parseAvahiBrowse(result.stdout)), error: null };
}

async function _browseDnsSd({ timeoutMs, execFile }) {
  const browse = await _exec(execFile, 'dns-sd', ['-B', SERVICE_TYPE, 'local'], timeoutMs);
  const names = parseDnsSdBrowseInstances(browse.stdout);
  const records = [];
  for (const name of names) {
    const lookup = await _exec(execFile, 'dns-sd', ['-L', name, SERVICE_TYPE, 'local'], timeoutMs);
    const parsed = parseDnsSdLookup(lookup.stdout);
    if (!parsed.host || !parsed.port) continue;
    const address = await _exec(execFile, 'dns-sd', ['-G', 'v4', parsed.host], timeoutMs);
    const ip = parseDnsSdAddress(address.stdout);
    if (!ip) continue;
    records.push({
      instanceId: parsed.instanceId,
      displayName: parsed.displayName || name,
      address: ip,
      port: parsed.port,
      spki: parsed.spki,
    });
  }
  return { records: nearbyFromRecords(records), error: browse.error };
}

/**
 * Browse for advertised joiners. Bounded by `timeoutMs`; every child is killed at the end of
 * its own window. Any parse or spawn failure yields `[]` plus ONE REPORT line — never a throw, so a
 * pair request can always fall through to the sweep.
 *
 * @param {{timeoutMs?:number, backend?:string, execFile?:Function, logger?:object}} [input]
 * @returns {Promise<Array<{instanceId:string, displayName:string, url:string, spki:string}>>}
 */
async function browse({ timeoutMs = DEFAULT_BROWSE_TIMEOUT_MS, backend, execFile = launchThroughBroker, logger } = {}) {
  if (!mdnsEnabled()) return [];
  const chosen = backend || detectBackend();
  if (chosen === 'none') return [];
  const bound = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : DEFAULT_BROWSE_TIMEOUT_MS;
  try {
    const result = chosen === 'avahi'
      ? await _browseAvahi({ timeoutMs: bound, execFile })
      : await _browseDnsSd({ timeoutMs: bound, execFile });
    if (result.error) {
      // REPORT: one line names the failed browse; the caller's [] is the honest "found nothing".
      _warn(logger, '[pool-discovery] browse failed:', (result.error && result.error.message) || 'unknown error');
    }
    return result.records;
  } catch (error) {
    // REPORT: a backend that throws (a synchronous spawn throw) is a no-op browse, never a refusal —
    // the pair request still runs its sweep.
    _warn(logger, '[pool-discovery] browse failed:', (error && error.message) || 'unknown error');
    return [];
  }
}

// --- the bounded tag sweep --------------------------------------------------------------------

/** The hub's own LAN address rows, or the injected list (the lister the listener binds from). */
function _ownAddresses(ownAddresses, lister) {
  if (Array.isArray(ownAddresses)) return ownAddresses;
  try {
    const rows = typeof lister === 'function' ? lister() : [];
    return Array.isArray(rows) ? rows : [];
  } catch {
    return []; // expected: a host with no readable interface list has no /24 to sweep
  }
}

/** A dotted-quad, as its four numeric octets — or null. */
function _ipv4Octets(value) {
  const parts = String(value || '').trim().split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? octets : null;
}

function _isLoopbackV4(value) {
  const octets = _ipv4Octets(value);
  return !!octets && octets[0] === 127;
}

/** The ports to sweep: an explicit list wins, else `CTM_POOL_SWEEP_PORTS`, else the LAN default. */
function _portList(ports) {
  const source = ports === undefined || ports === null ? sweepPorts() : (Array.isArray(ports) ? ports : [ports]);
  const out = [];
  for (const value of source) {
    const port = Number(value);
    if (Number.isInteger(port) && port > 0 && port <= 65535 && !out.includes(port)) out.push(port);
  }
  return out;
}

/** The default LAN port: the primary port (`CTM_PORT`, lib/server-config.js's own default) + offset. */
function defaultLanPort() {
  const primary = flags.intFlag('CTM_PORT', DEFAULT_PRIMARY_PORT);
  const base = Number.isInteger(primary) && primary > 0 ? primary : DEFAULT_PRIMARY_PORT;
  return base + LAN_PORT_OFFSET;
}

/**
 * The LAN ports a sweep dials: `CTM_POOL_SWEEP_PORTS` (a comma list, read through
 * env-flags) when it names any, else the single default LAN port. The env var is the test seam the
 * two-server integration case uses to aim the sweep at a leased fixture port.
 *
 * @returns {number[]}
 */
function sweepPorts() {
  const parsed = [];
  for (const token of String(flags.strFlag('CTM_POOL_SWEEP_PORTS', '') || '').split(',')) {
    const port = Number(token.trim());
    if (Number.isInteger(port) && port > 0 && port <= 65535 && !parsed.includes(port)) parsed.push(port);
  }
  return parsed.length ? parsed : [defaultLanPort()];
}

/**
 * Every candidate url the bounded sweep dials: each host of each own private IPv4 /24 — the
 * hub's own address, `.0` and `.255` excluded — on each port. The result is a list of HINTS: the
 * caller tag-checks every one, and no HTTP byte is written to any that does not match.
 *
 * @param {{ownAddresses?:Array, ports?:number[]|number, lister?:Function}} [input]
 * @returns {string[]}
 */
function sweepCandidates({ ownAddresses, ports, lister = listLanAddresses } = {}) {
  const portList = _portList(ports);
  const urls = [];
  const seen = new Set();
  for (const entry of _ownAddresses(ownAddresses, lister)) {
    const address = String((entry && entry.address) || entry || '').trim();
    // Only an RFC1918 /24 — or a loopback /24, which a test fixture must bind on — is swept: a public
    // or otherwise non-LAN address never becomes a candidate here.
    const loopback = _isLoopbackV4(address);
    if (!isPrivateLanIPv4(address) && !loopback) continue;
    const [a, b, c, self] = _ipv4Octets(address);
    for (let host = 1; host <= 254; host += 1) {
      // The hub's own address is not a candidate — EXCEPT a loopback own-address, which is shared
      // with every other process on the machine (the two-server fixture has the hub and the joiner on
      // 127.0.0.1 at different LAN ports). Loopback is never a production LAN address.
      if (!loopback && host === self) continue;
      const candidate = `${a}.${b}.${c}.${host}`;
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      for (const port of portList) urls.push(`https://${candidate}:${port}`);
    }
  }
  return urls;
}

module.exports = {
  SERVICE_TYPE,
  DEFAULT_BROWSE_TIMEOUT_MS,
  mdnsEnabled,
  detectBackend,
  discoveryState,
  sanitizeName,
  startAdvertising,
  parseAvahiTxt,
  parseAvahiBrowse,
  parseDnsSdBrowseInstances,
  parseDnsSdLookup,
  parseDnsSdAddress,
  isPrivateLanAddress,
  urlFor,
  nearbyFromRecords,
  browse,
  sweepCandidates,
  sweepPorts,
  defaultLanPort,
};
