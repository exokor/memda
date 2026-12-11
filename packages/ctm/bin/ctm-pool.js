#!/usr/bin/env node
'use strict';

// `ctm-pool` — the ONE pool CLI.
//
//   ctm-pool status [--json]                                 GET  /api/pool/status
//   ctm-pool create                                          POST /api/pool/create
//   ctm-pool invite [--json]                                 POST /api/machine-pairing/offers
//   ctm-pool join '<ctmpair1:…>'                             POST /api/machines/pair
//   ctm-pool adopt [--all | <instanceId>...] [--dry-run]     POST /api/pool/adopt-legacy
//   ctm-pool trust [pool|always|ask|never] [--machine <id>]  PUT  /api/hub-bridge/trust
// (no value -> 'pool': "trust every current member of my pool", the default)
//   ctm-pool remove <instanceId>                             POST /api/machines/<id>/remove
// ctm-pool route add <instanceId> --ssh <target> [--lan <ipv4>] install a pool forward
//   ctm-pool route rm <instanceId>                           uninstall it and forget the entry
//   ctm-pool rotate                                          POST /api/pool/rotate-start
//   ctm-pool leave                                           POST /api/pool/leave
//   ctm-pool reset-local                                     POST /api/pool/reset-local
//
//   --port <n>  CTM port (default: CTM_PORT, else 3456). Inside `route`, `--port <n>` is instead the
// LOCAL loopback port of the forward being installed (`route add … [--port]`);
//               `--ctm-port <n>` names the CTM API port for that one verb.
//   --dev       refuse 3456/3457 (the primary workbench) — use your dev-instance port instead
//   --json      print the response as JSON instead of a human report
//
// EXIT CODES: 0 ok · 2 usage · 3 refused (the stable code is printed) · 4 unreachable.
//
// IT TALKS TO THE LOCAL CTM ONLY. `127.0.0.1` is hard-coded (the same method
// bin/ctm-machine-pair.js used, which is why `offer` can now be a thin alias of `invite` — see
// bin/ctm-machine-pair.js): every verb here is an owner act on THIS machine, and a CLI that could
// aim a pool command at another host would be a remote-control surface nobody asked for.
//
// `route add` IS ONE LOCAL ACT: it refuses unless a `ssh -o BatchMode=yes`
// probe of the target already succeeds, and when it does not, it PRINTS the exact authorized_keys
// line for this machine's public key so the owner can add it by hand — this CLI never writes to
// ~/.ssh/authorized_keys on this machine or on any other, and an ssh failure writes nothing at all.
//
// NO VERB IS A LOCAL REFUSAL ANY MORE. Shipped `rotate` as a deliberate exit-3 stub because the
// owner route it needs did not exist yet; adds it (`POST /api/pool/rotate-start` —), so
// `NOT_YET` below is now empty and every verb goes through to its real route. The map stays as the seam
// a future change would use instead of dialling a route that does not exist and printing a 404.
//
// IT NEVER PRINTS A SECRET. The pool secret lives in the CTM process (lib/machine-pool.js) and no
// route echoes it (lib/pool-status.js reads only the public half); `invite` re-projects the offer
// field by field instead of echoing the response, so a future response field cannot leak here.

const childProcess = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
// CTM_PORT goes through lib/env-flags.js (the one parser) rather than a raw `process.env` read:
// tools/flag-lint.js fails a new raw CTM_* read outside that module.
const { intFlag } = require('../lib/env-flags');
// the routes file, and the ONE supervisor that installs a forward on either
// platform. lib/pool-routes.js is the same module lib/pool-status.js resolves routes with, so the
// thing `route add` writes is exactly what the status reads back.
const poolRoutes = require('../lib/pool-routes');
// the pairing CONTAINER's own
// module, for `PAIRING_STRING_PREFIX` alone — the `join` body keys on it, and a second hard-coded
// `'ctmpair1:'` here would be free to drift from the module that mints the container. It is a LEAF
// (node built-ins only), so requiring it costs nothing at load.
const machinePairing = require('../lib/machine-pairing');
const boxForward = require('./box-forward');

const DEFAULT_PORT = 3456;
/** The primary workbench ports. `--dev` exists so a dev-shell typo can never mint pool state on them. */
const DEV_PORTS = Object.freeze([3456, 3457]);
/** the trust file's values, `pool` first because it is the no-argument default. */
const TRUST_VALUES = Object.freeze(['pool', 'always', 'ask', 'never']);

// --- `route` -------------------------------------------------------------
/** The free-port window reserved for pool forwards (never 3456/3457 — see DEV_PORTS). */
const ROUTE_PORT_MIN = 3600;
const ROUTE_PORT_MAX = 3699;
/** the pool CLI's own label namespace, on BOTH platforms (bin/box-forward.js LABEL_RE). */
const ROUTE_LABEL_PREFIX = 'ctm-pool-forward-';
/** The member's OWN CTM port, on ITS loopback — what the forward's remote end points at. */
const DEFAULT_REMOTE_PORT = 3456;
/** bin/box-forward.js accepts 2201|2202 for the away path; the first is the default. */
const DEFAULT_AWAY_PORT = 2201;
const SSH_BIN = 'ssh';
/** The keys `route add` will print an authorized_keys line for, in order. */
const PUBLIC_KEY_FILES = Object.freeze(['id_ed25519.pub', 'id_rsa.pub']);

function parseArgs(argv) {
  const envPort = intFlag('CTM_PORT', DEFAULT_PORT);
  const out = {
    command: '',
    args: [],
    port: envPort > 0 ? envPort : DEFAULT_PORT,
    json: false,
    dev: false,
    all: false,
    dryRun: false,
    machine: '',
    help: false,
    // `route`
    ssh: '',
    lan: '',
    slug: '',
    forwardPort: 0,
    remotePort: DEFAULT_REMOTE_PORT,
  };
  // `--port` is verb-scoped (see the header): the CTM API port for every verb, the forward's LOCAL
  // loopback port inside `route`. Resolved after the loop, when the command is known.
  let port = null;
  let ctmPort = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' || arg === '-p') {
      const value = Number(argv[++i]);
      if (Number.isInteger(value) && value > 0) port = value;
    } else if (arg === '--ctm-port') {
      const value = Number(argv[++i]);
      if (Number.isInteger(value) && value > 0) ctmPort = value;
    } else if (arg === '--ssh') {
      out.ssh = String(argv[++i] || '');
    } else if (arg === '--lan') {
      out.lan = String(argv[++i] || '');
    } else if (arg === '--slug') {
      out.slug = String(argv[++i] || '');
    } else if (arg === '--forward-port') {
      const value = Number(argv[++i]);
      if (Number.isInteger(value) && value > 0) out.forwardPort = value;
    } else if (arg === '--remote-port') {
      const value = Number(argv[++i]);
      if (Number.isInteger(value) && value > 0) out.remotePort = value;
    } else if (arg === '--json') {
      out.json = true;
    } else if (arg === '--dev') {
      out.dev = true;
    } else if (arg === '--all') {
      out.all = true;
    } else if (arg === '--dry-run') {
      out.dryRun = true;
    } else if (arg === '--machine') {
      out.machine = String(argv[++i] || '');
    } else if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else if (!out.command) {
      out.command = arg;
    } else {
      out.args.push(arg);
    }
  }
  if (ctmPort !== null) out.port = ctmPort;
  if (port !== null) {
    if (out.command === 'route') out.forwardPort = port;
    else out.port = port;
  }
  return out;
}

function usage(out) {
  out.write('usage: ctm-pool <command> [args] [--port <n>] [--json]\n');
  out.write('\n');
  out.write('  status [--json]                              show this machine\'s pool state\n');
  out.write('  create                                       create the pool on this machine (idempotent)\n');
  out.write('  invite                                       mint a pairing code and print the pairing string\n');
  out.write('  join \'<ctmpair1:…>\'                           join a pool with a pairing string\n');
  out.write('  adopt [--all | <instanceId>...] [--dry-run]   add legacy machines to this pool\n');
  out.write('  trust [pool|always|ask|never] [--machine <id>]  set the hub-bridge trust policy\n');
  out.write('                                               (no value: pool — trust my current members)\n');
  out.write('  remove <instanceId>                          remove a member from this pool\n');
  out.write('  route add <instanceId> --ssh <target> [--lan <ipv4>] [--port <n>]\n');
  out.write('                                               install a pool forward to that member\n');
  out.write('  route rm <instanceId>                        uninstall it and forget the entry\n');
  out.write('  rotate                                       rotate the pool secret (nobody is removed)\n');
  out.write('  leave                                        leave the pool, keeping legacy machines\n');
  out.write('  reset-local                                  drop local pool state; print the re-join command\n');
  out.write('\n');
  out.write('  --port <n>  CTM port (default: CTM_PORT, else 3456)\n');
  out.write('              inside `route`: the forward\'s LOCAL loopback port (default: the first free\n');
  out.write('              port in 3600-3699); `--ctm-port <n>` names the CTM port for that verb\n');
  out.write('  --ssh <t>   ssh target for `route add` (e.g. my-laptop, or user@192.0.2.10)\n');
  out.write('  --lan <ip>  the target\'s LAN IPv4 the supervisor probes first; defaults to --ssh when\n');
  out.write('              that is already an IP literal (an away-path-only forward is not built)\n');
  out.write('  --remote-port <n>  the member\'s own CTM port (default 3456)\n');
  out.write('  --slug <s>  override the registry URL host: http://<slug>.localhost:<port>\n');
  out.write('  --dev       refuse 3456/3457 — use your dev port\n');
  out.write('  --json      print the response as JSON\n');
}

/**
 * One loopback request. `127.0.0.1` is hard-coded on purpose (see the header). `body === null` sends
 * no payload at all, which is what the GET verb needs; everything else is JSON.
 *
 * This is the method bin/ctm-machine-pair.js used, kept here as the single copy — that file is now a
 * thin alias of `ctm-pool invite` and imports this function rather than keeping a second dialer.
 */
function requestLoopback(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const headers = { Accept: 'application/json' };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = null; // expected: a non-JSON error page is reported by its status alone
        }
        resolve({ status: Number(res.statusCode) || 0, body: parsed, raw });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

function formatExpiry(expiresAt) {
  const at = Number(expiresAt);
  if (!Number.isFinite(at) || at <= 0) return 'unknown';
  const seconds = Math.max(0, Math.round((at - Date.now()) / 1000));
  return `${new Date(at).toISOString()} (in ${seconds}s)`;
}

/** Every subcommand maps to exactly ONE route. Empty until `rotate` got its route. */
const COMMANDS = Object.freeze({
  status: { method: 'GET', path: () => '/api/pool/status' },
  create: { method: 'POST', path: () => '/api/pool/create', body: () => ({}) },
  invite: { method: 'POST', path: () => '/api/machine-pairing/offers', body: () => ({}) },
  // the handler (lib/api/machine-directory-pairing.js:385-386) reads
  // `pairingString` then `code`:
  // A full `ctmpair1:` container goes under `pairingString`, so the handler decodes its code AND
  // the urls it advertises; anything else is a bare hand-typed code and goes under `code`, where
  // the handler's own `normalizeCode`/validation runs.
  join: {
    method: 'POST',
    path: () => '/api/machines/pair',
    body: (args) => {
      const value = String(args.args[0] || '');
      return value.startsWith(machinePairing.PAIRING_STRING_PREFIX)
        ? { pairingString: value }
        : { code: value };
    },
  },
  adopt: {
    method: 'POST',
    path: () => '/api/pool/adopt-legacy',
    body: (args) => ({ ids: args.args.slice(), all: args.all, dryRun: args.dryRun }),
  },
  trust: {
    method: 'PUT',
    path: () => '/api/hub-bridge/trust',
    // the value defaults to `pool` — "trust my pool" — for `trust` with no argument and
    // for `trust [--machine <id>]` with no value; an explicit value still wins. `--machine <id>` scopes
    // the write to that one machine, bare `trust <value>` sets the file default.
    body: (args) => {
      const value = args.args[0] || 'pool';
      return args.machine ? { machines: { [args.machine]: value } } : { default: value };
    },
  },
  remove: {
    method: 'POST',
    path: (args) => `/api/machines/${encodeURIComponent(args.args[0] || '')}/remove`,
    body: () => ({}),
  },
  // the owner's rotation, without removing anybody. The route rotates THIS machine's
  // secret and pushes it to every member it can reach; a member that is asleep still catches up on its
  // own through GET /api/pool/rotation, so `unreachable` here is "not told yet", not "must re-pair".
  rotate: { method: 'POST', path: () => '/api/pool/rotate-start', body: () => ({}) },
  leave: { method: 'POST', path: () => '/api/pool/leave', body: () => ({}) },
  'reset-local': { method: 'POST', path: () => '/api/pool/reset-local', body: () => ({}) },
});

/** Verbs the CLI knows about but that need a later change; each answers exit 3 with the change that adds it.
 * EMPTY since `rotate` was the last one, and it now dials `POST /api/pool/rotate-start`.
 */
const NOT_YET = Object.freeze({});

/** 2 usage, 3 refused — the two local refusal classes, kept apart so the exit code stays meaningful. */
function _refuse(err, message) {
  err.write(`ctm-pool: ${message}\n`);
  return 3;
}

function _usageRefuse(err, message) {
  err.write(`ctm-pool: ${message}\n`);
  usage(err);
  return 2;
}

/** `route`: two sub-verbs, each needing a member id; `add` additionally needs an ssh target. */
function _validateRoute(args, err) {
  const sub = args.args[0] || '';
  if (sub !== 'add' && sub !== 'rm') {
    return _usageRefuse(err, `route needs 'add <instanceId>' or 'rm <instanceId>' (got '${sub || ''}')`);
  }
  if (!args.args[1]) return _usageRefuse(err, `route ${sub} needs an instanceId`);
  if (sub === 'add' && !args.ssh) return _usageRefuse(err, 'route add needs --ssh <target>');
  return 0;
}

/** The per-verb argument rules that are NOT expressible as "one route and a body". */
function _validate(args, err) {
  if (args.command === 'join' && !args.args[0]) return _usageRefuse(err, 'join needs a pairing string');
  if (args.command === 'remove' && !args.args[0]) return _usageRefuse(err, 'remove needs an instanceId');
  if (args.command === 'trust') {
    const value = args.args[0] || 'pool';
    if (!TRUST_VALUES.includes(value)) {
      return _usageRefuse(err, `trust value '${value}' is not one of ${TRUST_VALUES.join('|')}`);
    }
  }
  if (args.command === 'adopt' && !args.all && args.args.length === 0) {
    return _usageRefuse(err, 'adopt needs --all or at least one instanceId');
  }
  return 0;
}

function _printJson(out, payload) {
  out.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function _renderStatus(out, payload) {
  const pool = payload || {};
  out.write(`pool:    ${pool.hasPool ? `yes (${pool.poolId})` : 'no'}\n`);
  out.write(`this:    ${(pool.self && pool.self.instanceId) || '(unknown)'}${pool.self && pool.self.name ? ` (${pool.self.name})` : ''}\n`);
  const members = Array.isArray(pool.members) ? pool.members : [];
  out.write(`members: ${members.length}\n`);
  for (const member of members) {
    const name = String((member && member.name) || '');
    const problems = Array.isArray(member && member.problems) && member.problems.length
      ? `  [${member.problems.join(', ')}]`
      : '';
    out.write(`  ${(member && member.instanceId) || '(unknown)'}${name ? ` (${name})` : ''} ${(member && member.health) || ''}${problems}\n`);
  }
  const problems = Array.isArray(pool.problems) ? pool.problems : [];
  if (problems.length) out.write(`problems: ${problems.join(', ')}\n`);
}

function _renderInvite(out, args, payload) {
  // Field-by-field projection: the response is NOT echoed, so a token added to it later cannot leak —
  // and this holds in --json mode too, which is why the projection runs before the JSON branch.
  const offer = {
    code: String((payload && payload.code) || ''),
    expiresAt: Number(payload && payload.expiresAt) || 0,
    pairingString: String((payload && payload.pairingString) || ''),
    candidates: Array.isArray(payload && payload.candidates) ? payload.candidates.map((url) => String(url || '')) : [],
  };
  if (args.json) return _printJson(out, offer);
  out.write(`Pairing code:   ${offer.code}\n`);
  out.write(`Expires:        ${formatExpiry(offer.expiresAt)}\n`);
  if (offer.candidates.length) out.write(`Reachable at:   ${offer.candidates.join(', ')}\n`);
  out.write(`Pairing string: ${offer.pairingString}\n`);
}

function _renderAdopt(out, payload) {
  // the two modes are two DIFFERENT response shapes — a dry run answers `candidates`
  // (lib/api/machine-pool.js `handleAdoptLegacy`), a real run answers `results`.
  const results = Array.isArray(payload && payload.results) ? payload.results : [];
  if (payload && payload.dryRun) {
    const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
    out.write(`pool:       ${payload.poolId || '(none yet)'}\n`);
    out.write(`candidates: ${candidates.length}\n`);
    for (const entry of candidates) {
      out.write(`  ${entry.id}${entry.name ? ` (${entry.name})` : ''}${entry.url ? ` ${entry.url}` : ''}\n`);
    }
    return;
  }
  out.write(`pool:    ${(payload && payload.poolId) || '(none)'}\n`);
  out.write(`adopted: ${results.filter((entry) => entry && entry.adopted).length}/${results.length}\n`);
  for (const entry of results) {
    out.write(`  ${entry && entry.id} ${entry && entry.adopted ? 'adopted' : `skipped (${(entry && entry.code) || 'unknown'})`}\n`);
  }
  if (payload && Array.isArray(payload.unreachable) && payload.unreachable.length) {
    out.write(`roster push unreachable: ${payload.unreachable.join(', ')}\n`);
  }
}

function _render(out, args, payload) {
  // `invite` decides for itself in BOTH modes (its projection is the rule that matters most), so it
  // is handled before the generic JSON branch.
  if (args.command === 'invite') return _renderInvite(out, args, payload);
  if (args.json) return _printJson(out, payload);
  if (args.command === 'status') return _renderStatus(out, payload);
  if (args.command === 'adopt') return _renderAdopt(out, payload);
  if (args.command === 'create') {
    out.write(`pool: ${(payload && payload.poolId) || '(unknown)'}${payload && payload.created ? ' (created)' : ' (already existed)'}\n`);
    return undefined;
  }
  if (args.command === 'trust') {
    out.write(`trust: ${JSON.stringify((payload && payload.trust) || payload || {})}\n`);
    return undefined;
  }
  if (args.command === 'rotate') {
    // `unreachable` is no longer a "must re-pair" warning — the member still holds the
    // previous secret and picks the new one up on its next sweep (GET /api/pool/rotation).
    const rotated = Array.isArray(payload && payload.rotated) ? payload.rotated : [];
    const unreachable = Array.isArray(payload && payload.unreachable) ? payload.unreachable : [];
    out.write(`rotated:     ${rotated.length ? rotated.join(', ') : '(no other member)'}\n`);
    out.write(`generation:  ${Number((payload && payload.generation) || 0)}\n`);
    if (unreachable.length) {
      out.write(`not told yet: ${unreachable.join(', ')} — still on the previous secret; they catch up on their next sweep\n`);
    }
    return undefined;
  }
  if (args.command === 'reset-local') {
    // the route deletes no row — the pool-member rows go back to legacy — so say exactly that.
    const kept = Array.isArray(payload && payload.kept) ? payload.kept : [];
    out.write(`reset:  ${payload && payload.reset ? 'yes' : 'no'}\n`);
    out.write(`kept:   ${kept.length
      ? `${kept.length} machine row(s) back to legacy (${kept.join(', ')}) — none deleted`
      : 'no machine rows — nothing was deleted'}\n`);
    out.write(`re-join: ${(payload && payload.rejoin) || ''}\n`);
    return undefined;
  }
  out.write(`${args.command}: ok\n`);
  return undefined;
}

// --- `route add` / `route rm` ------------------------------------

function isIpv4(value) {
  const parts = String(value == null ? '' : value).split('.');
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/** `My Laptop Home` -> `my-laptop-home`; a label fragment only, never a path segment. '' when nothing is left. */
function slugify(value, max = 40) {
  return String(value == null ? '' : value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
}

/** The launchd/systemd label for one member. Always matches box-forward's LABEL_RE/UNIT_LABEL_RE. */
function forwardLabel(slug) {
  return `${ROUTE_LABEL_PREFIX}${slugify(slug) || 'box'}`;
}

/**
 * This machine's public key, as the EXACT line an `authorized_keys` file may carry. The two files ssh
 * itself would offer, in ssh's own order. `null` when neither exists (the CLI then says so and stops).
 */
function readPublicKey(homeDir, readFile) {
  for (const name of PUBLIC_KEY_FILES) {
    const file = path.join(homeDir, '.ssh', name);
    try {
      const line = String(readFile(file, 'utf8')).split('\n')[0].trim();
      if (line) return { file, line };
    } catch {
      // expected: this key does not exist — try the next one (and report "no key" if neither does)
    }
  }
  return null;
}

/**
 * `ssh -o BatchMode=yes <target> true`. `deps.spawn` is the seam (a spawnSync-shaped call, or an
 * async one — both are awaited); the real one never prompts, so an unattended owner act cannot hang.
 */
async function sshProbe(target, spawn) {
  const argv = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'StrictHostKeyChecking=yes',
    String(target), 'true',
  ];
  let result = null;
  try {
    result = await spawn(SSH_BIN, argv);
  } catch (err) {
    return { ok: false, reason: (err && err.message) || 'spawn failed', detail: '' };
  }
  if (!result) return { ok: false, reason: 'spawn failed', detail: '' };
  if (result.error) return { ok: false, reason: result.error.message || 'spawn failed', detail: '' };
  const detail = String(result.stderr || '').trim().split('\n').filter(Boolean).slice(-2).join('\n');
  return { ok: result.status === 0, reason: `exit ${result.status}`, detail };
}

/** Can this machine bind 127.0.0.1:<port> right now? The server is closed again in the same tick. */
function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

/**
 * (b) A free loopback port, never 3456/3457 and never one this file already claims. An explicit
 * `--port` is honoured or refused — never silently moved, because the owner may already have written
 * it down. `deps.isPortFree` is the seam (a test never binds a real socket).
 */
async function pickRoutePort(args, deps, taken) {
  const probeFree = deps.isPortFree || isPortFree;
  if (args.forwardPort) {
    if (DEV_PORTS.includes(args.forwardPort)) return { ok: false, code: 'port_reserved', port: args.forwardPort };
    if (taken.has(args.forwardPort) || !(await probeFree(args.forwardPort))) {
      return { ok: false, code: 'port_in_use', port: args.forwardPort };
    }
    return { ok: true, port: args.forwardPort };
  }
  for (let port = ROUTE_PORT_MIN; port <= ROUTE_PORT_MAX; port += 1) {
    if (DEV_PORTS.includes(port) || taken.has(port)) continue;
    if (await probeFree(port)) return { ok: true, port };
  }
  return { ok: false, code: 'no_free_port', port: 0 };
}

/** The member's display name, for the URL host (`http://<slug>.localhost:<port>`). A CTM that
 * cannot be read is NOT fatal here — the slug then falls back to the instance id — but it is reported,
 * because the row registration at the end will fail for the same reason.
 */
async function memberName(memberId, args, request) {
  try {
    const res = await request(args.port, 'GET', '/api/machines', null);
    const machines = Array.isArray(res && res.body && res.body.machines) ? res.body.machines : [];
    const row = machines.find((machine) => machine && String(machine.instanceId) === memberId);
    return { ok: true, name: row ? String(row.displayName || row.hostname || '') : '' };
  } catch (err) {
    // expected: CTM is not answering — the caller reports it and falls back to the id
    return { ok: false, name: '', error: (err && err.message) || 'unreachable' };
  }
}

/**
 * The bin/box-forward.js opts for one pool forward — the SAME run args on both platforms. `dirs` only
 * ever moves WHERE the plist/unit is written (a test's temp dir); it never relaxes a safety rail.
 */
function forwardOpts(args, port, label, lan, dirs = {}) {
  return {
    label,
    target: args.ssh,
    lan,
    awayPort: DEFAULT_AWAY_PORT,
    forwards: [`${port}:127.0.0.1:${args.remotePort}`],
    user: null,
    hostKeyAlias: args.ssh,
    awayPathHome: boxForward.DEFAULT_AWAY_PATH_HOME,
    stateDir: boxForward.DEFAULT_STATE_DIR,
    launchAgentsDir: dirs.launchAgentsDir || boxForward.DEFAULT_LAUNCH_AGENTS_DIR,
    unitDir: dirs.unitDir || boxForward.DEFAULT_SYSTEMD_USER_DIR,
    node: dirs.node || process.execPath,
  };
}

/**
 * The plist/unit path this label would occupy. The SAME name box-forward's installers write, so the
 * comparison below is against the file the supervisor would actually run.
 */
function forwardFile(opts, platform) {
  return platform === 'linux'
    ? boxForward.unitFilePath(opts.unitDir, opts.label)
    : path.join(opts.launchAgentsDir, `${opts.label}.plist`);
}

/**
 * The EXACT bytes box-forward would write for these opts. Rendered through box-forward's own renderer
 * (not reimplemented) with the same `script` its installers default to — `__filename` inside
 * bin/box-forward.js, which is this file's own directory.
 */
function forwardText(opts, platform, script) {
  const resolved = script || path.join(__dirname, 'box-forward.js');
  const args = boxForward.plistArgs(opts);
  if (platform === 'linux') return boxForward.renderUnit({ label: opts.label, node: opts.node, script: resolved, args });
  return boxForward.renderPlist({
    label: opts.label,
    node: opts.node,
    script: resolved,
    args,
    stderrLog: path.join(os.homedir(), 'Library', 'Logs', `${opts.label}.log`),
  });
}

// --- `route add` CONVERGES on one running agent --------------------------

/**
 * Is this label LOADED right now? A READ-ONLY verb through the same launcher seam the install uses
 * (`launchctl print` / `systemctl --user is-active`), so a test drives it and nothing mutating ever
 * runs to answer a question. No launcher in this environment reads as "not loaded".
 */
function forwardLoaded(label, platform, launcher) {
  const argv = platform === 'linux'
    ? ['--user', 'is-active', '--quiet', `${label}.service`]
    : ['print', `gui/${process.getuid()}/${label}`];
  const run = typeof launcher === 'function'
    ? launcher
    : (words) => childProcess.spawnSync(platform === 'linux' ? 'systemctl' : 'launchctl', words, { encoding: 'utf8', stdio: ['ignore', 'ignore', 'ignore'] });
  try {
    const result = run(argv) || {};
    return !result.error && result.status === 0;
  } catch {
    return false; // expected: no launchctl/systemctl here — then nothing is loaded
  }
}

/** (c) Install the forward through bin/box-forward.js. macOS gets the launchd agent, Linux the systemd
 * --user unit; both go through the injectable `launcher`, so a test drives the whole verb
 * without launchd or systemd. It CONVERGES on exactly one running agent.
 * A second `route add` for a member that already had a forward must not boot the old agent out and
 * then fail to start the replacement (the boot-out may not have settled), which would leave the
 * member with NO forward at all.
 * The three cases, in order:
 *   1. the file on disk is byte-identical AND the agent is loaded -> success, no launcher call at all;
 *   2. the file is identical but the agent is NOT loaded -> write it again and start it;
 *   3. the file differs (or is missing) -> boot the loaded agent out, write the wanted file, start it,
 *      and if that start fails with a previous agent loaded, PUT THE PREVIOUS AGENT BACK and run it —
 *      the member keeps the forward it had, the caller reports the failure and exits 1.
 */
function installForward(args, deps, { port, label, lan }) {
  const platform = deps.platform || process.platform;
  const dirs = { launchAgentsDir: deps.launchAgentsDir, unitDir: deps.unitDir, node: deps.node };
  const opts = forwardOpts(args, port, label, lan, dirs);
  const launcherArg = deps.launcher ? { launcher: deps.launcher } : {};
  const file = forwardFile(opts, platform);
  const wanted = forwardText(opts, platform, deps.script);
  let previous = null;
  try {
    previous = fs.readFileSync(file, 'utf8');
  } catch {
    previous = null; // expected: nothing installed yet (or already removed) — there is no previous agent
  }
  const loaded = previous === null ? false : forwardLoaded(label, platform, deps.launcher);
  // 1. Nothing to do: the same bytes are on disk and launchd/systemd already runs them.
  if (previous === wanted && loaded) return { platform, calls: [], path: file, state: 'unchanged' };

  const calls = [];
  // 2/3. Stop what is loaded (only what is loaded — a bootout of a label nobody runs is noise).
  if (loaded) {
    const stopped = platform === 'darwin'
      ? boxForward.uninstallAgent(opts, launcherArg)
      : boxForward.uninstallUnit(opts, launcherArg);
    calls.push(...stopped.calls);
  }
  try {
    const installed = platform === 'darwin'
      ? boxForward.installAgent(opts, launcherArg)
      : boxForward.installUnit(opts, launcherArg);
    calls.push(...installed.calls);
    return { platform, calls, path: file, state: loaded ? 'replaced' : 'installed' };
  } catch (error) {
    if (previous === null) throw error; // nothing was running before: the failure is the whole story
    calls.push(...restoreForward(previous, opts, platform, file, launcherArg));
    const failure = new Error(`${(error && error.message) || error} — the previous agent was put back`
      + (loaded ? ' and is running again' : '; nothing is running for this label'));
    failure.exitCode = (error && error.exitCode) || 1;
    throw failure;
  }
}

/**
 * Put the previous plist/unit back exactly as it was and start it again — case 3's failure path. The
 * bytes are restored verbatim (not re-rendered), so what runs is what ran before the change.
 */
function restoreForward(previous, opts, platform, file, launcherArg) {
  const calls = [];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, previous);
  const launcher = launcherArg.launcher;
  if (typeof launcher !== 'function') return calls; // no seam and no launcher: nothing to start it with
  if (platform === 'linux') {
    for (const argv of [['--user', 'daemon-reload'], ['--user', 'enable', '--now', `${opts.label}.service`]]) {
      calls.push(argv);
      launcher(argv);
    }
    return calls;
  }
  const argv = ['bootstrap', `gui/${process.getuid()}`, file];
  calls.push(argv);
  launcher(argv);
  return calls;
}

/** Remove whatever `route add` installed (platform-selected). Tolerates "not loaded". */
function uninstallForward(label, deps) {
  const launcher = deps.launcher;
  const platform = deps.platform || process.platform;
  const opts = {
    label,
    launchAgentsDir: deps.launchAgentsDir || boxForward.DEFAULT_LAUNCH_AGENTS_DIR,
    unitDir: deps.unitDir || boxForward.DEFAULT_SYSTEMD_USER_DIR,
  };
  if (platform === 'darwin') return boxForward.uninstallAgent(opts, launcher ? { launcher } : {});
  return boxForward.uninstallUnit(opts, launcher ? { launcher } : {});
}

function routeAddDeps(deps) {
  return {
    request: typeof deps.request === 'function' ? deps.request : requestLoopback,
    spawn: typeof deps.spawn === 'function' ? deps.spawn : (bin, argv) => childProcess.spawnSync(
      bin, argv, { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] },
    ),
    readFile: typeof deps.readFile === 'function' ? deps.readFile : (file, encoding) => fs.readFileSync(file, encoding),
    platform: deps.platform || process.platform,
    homeDir: deps.homeDir || os.homedir(),
    isPortFree: deps.isPortFree,
    launcher: deps.launcher,
    launchAgentsDir: deps.launchAgentsDir,
    unitDir: deps.unitDir,
    node: deps.node,
    dataDir: deps.dataDir,
    // the dir this CLI falls back to when the dialled CTM cannot name its own (lib/data-dir.js in
    // production). Injecting it keeps a test off the developer's real data dir.
    localDataDir: deps.localDataDir,
    store: deps.store || poolRoutes,
    now: typeof deps.now === 'function' ? deps.now : () => Date.now(),
  };
}

/** the data dir the ROUTES FILE belongs in — the DIALED CTM's, never this CLI process's own.
 * `GET /api/pool/status` reads the record from the CTM's data dir (lib/pool-status.js `readRoutes` ->
 * lib/data-dir.js), so a record written anywhere else is a forward nobody reads.
 * The instance is ASKED (its own `store.dir`), because it is the only side that knows; an injected
 * `deps.dataDir` (tests, and the seam lib/pool-routes.js already takes) wins; and a dial that cannot
 * answer falls back to this CLI's own dir *and says so*, never silently.
 */
async function routesDataDir(d, port) {
  if (d.dataDir !== undefined && d.dataDir !== null) return { dir: d.dataDir, source: 'injected' };
  let reason = '';
  try {
    const res = await d.request(port, 'GET', '/api/pool/status', null);
    const dir = res && res.body && res.body.store && res.body.store.dir;
    if (dir) return { dir: String(dir), source: 'instance' };
    reason = (res && res.body && (res.body.code || res.body.error)) || `http_${res && res.status}`;
  } catch (error) {
    reason = (error && error.message) || 'unreachable';
  }
  const local = d.localDataDir !== undefined && d.localDataDir !== null
    ? d.localDataDir
    : path.dirname(poolRoutes.routesFilePath());
  return { dir: local, source: 'local', reason };
}

/** `ctm-pool route add <instanceId> --ssh <target> [--lan <ipv4>] [--port <n>]` — four steps,
 * in order. Nothing is written before step (a) has passed, and nothing writes to `authorized_keys`
 * anywhere: the refusal PRINTS the line instead.
 */
async function routeAdd(args, io, deps = {}) {
  const out = io.out;
  const err = io.err;
  const d = routeAddDeps(deps);
  const memberId = String(args.args[1] || '');
  const sshTarget = String(args.ssh || '');

  // (a) the key, then the probe. Both failures write NOTHING.
  const key = readPublicKey(d.homeDir, d.readFile);
  if (!key) {
    err.write('ctm-pool: no SSH public key found — looked for ~/.ssh/id_ed25519.pub and ~/.ssh/id_rsa.pub\n');
    err.write('  create one with `ssh-keygen -t ed25519` and re-run; nothing was written\n');
    return 3;
  }
  const probe = await sshProbe(sshTarget, d.spawn);
  if (!probe.ok) {
    err.write(`ctm-pool: ssh ${sshTarget} failed (${probe.reason}); nothing was written\n`);
    if (probe.detail) err.write(`  ${probe.detail}\n`);
    err.write(`  add this key to ${sshTarget}'s ~/.ssh/authorized_keys:\n`);
    err.write(`  ${key.line}\n`);
    return 3;
  }

  // (a2) where the dialled CTM reads `pool-routes.json`. Asked once, AFTER the probe passed, so a
  // failed probe still dials nothing and nothing is written before step (a).
  const routesDir = await routesDataDir(d, args.port);
  if (routesDir.source === 'local') {
    err.write(`ctm-pool: CTM on 127.0.0.1:${args.port} did not name its routes dir (${routesDir.reason})\n`);
    err.write(`  recording in ${routesDir.dir} — if that CTM runs under another CTM_DATA_DIR it will not read this record\n`);
  }

  // The supervisor probes a LAN address first and falls back to the away path. An
  // away-path-ONLY forward needs rendezvous credentials on this box — deliberately not built —
  // so an explicit LAN address is required unless --ssh is already an IP literal.
  const bareTarget = sshTarget.includes('@') ? sshTarget.slice(sshTarget.indexOf('@') + 1) : sshTarget;
  const lan = String(args.lan || '') || (isIpv4(bareTarget) ? bareTarget : '');
  if (!lan) {
    return _usageRefuse(err, `route add needs --lan <ipv4> when --ssh '${sshTarget}' is not an IP `
      + '(an away-path-only forward is not built)');
  }
  if (!isIpv4(lan)) return _usageRefuse(err, `--lan '${lan}' is not an IPv4 address`);

  const store = d.store;
  const readStore = () => store.readRoutes({ dataDir: routesDir.dir });
  const prior = store.forwardEntryOf(memberId, readStore());

  // (b) the port. A recorded entry keeps its port, so re-running `route add` is idempotent.
  const taken = new Set(Object.values(readStore().routes || {})
    .map((entry) => Number(entry && entry.port) || 0)
    .filter((port) => port && port !== (prior ? prior.port : 0)));
  const picked = prior && prior.port >= ROUTE_PORT_MIN && prior.port <= ROUTE_PORT_MAX
    ? { ok: true, port: prior.port, reused: true }
    : await pickRoutePort(args, d, taken);
  if (!picked.ok) {
    err.write(`ctm-pool: route add refused — ${picked.code}${picked.port ? ` (${picked.port})` : ''}\n`);
    err.write(`  a pool forward binds a free loopback port in ${ROUTE_PORT_MIN}-${ROUTE_PORT_MAX}`
      + ' (3456/3457 are the live workbench)\n');
    return 3;
  }

  const named = await memberName(memberId, args, d.request);
  const slug = slugify(args.slug) || slugify(named.name) || slugify(memberId).slice(0, 8);
  const label = (prior && prior.label) || forwardLabel(slug);
  const url = `http://${slug}.localhost:${picked.port}`;

  // (c) install.
  let installed = null;
  try {
    installed = installForward(args, d, { port: picked.port, label, lan });
  } catch (error) {
    err.write(`ctm-pool: installing the forward failed: ${(error && error.message) || error}\n`);
    return 1;
  }

  // (d) record it, then register the row.
  const entry = {
    kind: 'forward',
    url,
    port: picked.port,
    label,
    sshTarget,
    installedAt: new Date(d.now()).toISOString(),
  };
  try {
    await store.recordForward(memberId, entry, { dataDir: routesDir.dir });
  } catch (error) {
    err.write(`ctm-pool: the forward is installed (${label}) but recording it failed: ${(error && error.message) || error}\n`);
    return 1;
  }

  let registered = false;
  let refusal = '';
  try {
    const res = await d.request(args.port, 'POST', '/api/machines', { url });
    registered = res.status >= 200 && res.status < 300 && (!res.body || res.body.ok !== false);
    if (!registered) refusal = (res.body && (res.body.error || res.body.code)) || `http_${res.status}`;
  } catch (error) {
    err.write(`ctm-pool: cannot reach CTM on 127.0.0.1:${args.port} — ${(error && error.message) || error}\n`);
    err.write(`  the forward ${label} is installed and recorded; register the row later with `
      + `\`curl -XPOST 127.0.0.1:${args.port}/api/machines -d '{"url":"${url}"}'\`\n`);
    return 4;
  }

  const payload = {
    ok: registered,
    memberId,
    kind: 'forward',
    platform: installed.platform,
    label,
    port: picked.port,
    local: `127.0.0.1:${picked.port}`,
    remote: `127.0.0.1:${args.remotePort}`,
    ssh: sshTarget,
    lan,
    url,
    registered,
    reusedPort: !!picked.reused,
    routesFile: store.routesFilePath({ dataDir: routesDir.dir }),
    calls: installed.calls,
  };
  if (args.json) _printJson(out, payload);
  else {
    out.write(`forward:  ${payload.local} -> ${payload.remote} (${label}, ${installed.platform})\n`);
    // say which of the three convergence cases this run took, so re-running `route add` is legible.
    if (installed.state === 'unchanged') out.write('converged: the same agent is already installed and running — nothing was changed\n');
    else if (installed.state === 'replaced') out.write('converged: the previous agent was stopped and replaced — exactly one now runs\n');
    out.write(`ssh:      ${sshTarget} (probe ok${named.ok ? '' : '; CTM did not answer the name lookup'})\n`);
    out.write(`recorded: ${payload.routesFile}\n`);
    out.write(`registry: ${registered ? url : `NOT registered (${refusal})`}\n`);
  }
  if (!registered) {
    err.write(`ctm-pool: route add registered no row — ${refusal}\n`);
    _refusalHints(err, 'route', refusal);
    return 3;
  }
  return 0;
}

/** `ctm-pool route rm <instanceId>` — uninstall the agent/unit and drop the entry. The registry row is
 * LEFT AS IS: a stale row is what the status page shows as `unreachable`, and
 * deleting it here would also delete a row the pool never owned.
 */
async function routeRm(args, io, deps = {}) {
  const out = io.out;
  const err = io.err;
  const d = routeAddDeps(deps);
  const memberId = String(args.args[1] || '');
  const store = d.store;
  // the SAME dir `route add` wrote the record into (it asked the instance), so write and read can
  // never disagree about which file holds a member's forward.
  const routesDir = await routesDataDir(d, args.port);
  const entry = store.forwardEntryOf(memberId, store.readRoutes({ dataDir: routesDir.dir }));
  if (!entry) {
    err.write(`ctm-pool: no pool forward is recorded for ${memberId}\n`);
    return 3;
  }
  const label = entry.label || forwardLabel(memberId);
  let removed = null;
  try {
    removed = uninstallForward(label, d);
  } catch (error) {
    err.write(`ctm-pool: removing the forward failed: ${(error && error.message) || error}\n`);
    return 1;
  }
  await store.removeForward(memberId, { dataDir: routesDir.dir });
  const payload = {
    ok: true,
    memberId,
    label,
    removed: removed.path,
    registryRow: 'left as is',
    routesFile: store.routesFilePath({ dataDir: routesDir.dir }),
  };
  if (args.json) _printJson(out, payload);
  else {
    out.write(`route:    ${memberId} forward removed (${label})\n`);
    out.write(`registry: row left as is — remove it with \`ctm-pool remove ${memberId}\` if you mean to\n`);
  }
  return 0;
}

/** The refusal hints — the same "what do I do now" lines a human reading the CLI needs. */
function _refusalHints(err, command, code) {
  if (code === 'pool_member_exists') err.write('  this machine is already in a pool; run `ctm-pool leave` first\n');
  if (code === 'pairing_offer_limit') err.write('  three offers are already live; wait for one to expire\n');
  if (code === 'env_peer_only') err.write('  this route is machine-to-machine only (`ctm-pool adopt` drives it)\n');
  if (code === 'pool_easy_disabled') err.write('  set CTM_POOL_EASY=1 on the CTM process to enable the pool-easy routes\n');
  if (code === 'auth_rule_missing' || code === 'unauthorized') err.write(`  is CTM running on port <port>? (${command})\n`);
}

async function main(argv, io, deps = {}) {
  const out = io.out;
  const err = io.err;
  const request = typeof deps.request === 'function' ? deps.request : requestLoopback;
  const args = parseArgs(argv);
  if (args.help) {
    usage(out);
    return 0;
  }
  if (!args.command) {
    usage(err);
    return 2;
  }
  // The primary-port refusal is a USAGE fault (a wrong target), not a refusal by the target: exit 2.
  if (args.dev && DEV_PORTS.includes(args.port)) {
    return _usageRefuse(err, `--dev refuses port ${args.port} — the primary workbench; use your dev port`);
  }
  if (NOT_YET[args.command]) {
    return _refuse(err, `'${args.command}' is not available until ${NOT_YET[args.command]}`);
  }
  // `route` is the ONE verb that is not "one route and a body": it installs/removes a local
  // forward and only then registers a row, so it has its own validation and its own two sub-verbs.
  if (args.command === 'route') {
    const invalid = _validateRoute(args, err);
    if (invalid !== 0) return invalid;
    return args.args[0] === 'add' ? routeAdd(args, io, deps) : routeRm(args, io, deps);
  }
  const spec = COMMANDS[args.command];
  if (!spec) {
    return _usageRefuse(err, `unknown command '${args.command}'`);
  }
  const validated = _validate(args, err);
  if (validated !== 0) return validated;

  let res = null;
  try {
    res = await request(args.port, spec.method, spec.path(args), spec.body ? spec.body(args) : null);
  } catch (error) {
    err.write(`ctm-pool: cannot reach CTM on 127.0.0.1:${args.port} — ${error && error.message ? error.message : error}\n`);
    return 4;
  }
  if (!res || res.status === 0) {
    err.write(`ctm-pool: cannot reach CTM on 127.0.0.1:${args.port}\n`);
    return 4;
  }
  if (res.status >= 200 && res.status < 300 && (!res.body || res.body.ok !== false)) {
    _render(out, args, res.body);
    return 0;
  }
  const code = (res.body && (res.body.error || res.body.code)) || `http_${res.status}`;
  err.write(`ctm-pool: ${args.command} refused — ${code}\n`);
  _refusalHints(err, args.command, code);
  return 3;
}

if (require.main === module) {
  main(process.argv.slice(2), { out: process.stdout, err: process.stderr })
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      process.stderr.write(`ctm-pool: ${error && error.stack ? error.stack : error}\n`);
      process.exitCode = 1;
    });
}

module.exports = {
  parseArgs,
  requestLoopback,
  main,
  formatExpiry,
  COMMANDS,
  NOT_YET,
  DEV_PORTS,
  TRUST_VALUES,
  ROUTE_PORT_MIN,
  ROUTE_PORT_MAX,
  ROUTE_LABEL_PREFIX,
  DEFAULT_REMOTE_PORT,
  DEFAULT_AWAY_PORT,
  PUBLIC_KEY_FILES,
  isIpv4,
  slugify,
  forwardLabel,
  readPublicKey,
  sshProbe,
  isPortFree,
  pickRoutePort,
  routeAdd,
  routeRm,
};
