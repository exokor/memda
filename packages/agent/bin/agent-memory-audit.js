#!/usr/bin/env node
'use strict';

// The reversible audit CLI.
//
// READ-ONLY BY DEFAULT. This command never starts a daemon, never opens the brain writable, never
// calls brain.initDb() and never deletes anything. In audit mode (no --apply/--restore) it opens
// the database with better-sqlite3 {readonly:true, fileMustExist:true}, prints ONE manifest page
// (JSON on stdout, or --out PATH created exclusively with mode 0600 — there is no implicit output
// path) and exits: no network, no mutation.
//
//   node packages/agent/bin/agent-memory-audit.js --db <existing.db> [--after-rowid N] [--limit 1..200] [--policy legacy|integrity] [--out PATH]
//   node packages/agent/bin/agent-memory-audit.js --db <existing.db> --apply <manifest.json>   --owner-url http://127.0.0.1:<port> --out <receipt.json>
//   node packages/agent/bin/agent-memory-audit.js --db <existing.db> --restore <receipt.json> --owner-url http://127.0.0.1:<port> --out <receipt.json>
//
// `--policy` is AUDIT-MODE ONLY and defaults to `legacy`. `legacy` is the original policy-1 manifest.
// `integrity` is the explicit policy-2 manifest, whose candidates additionally bind their actual
// stored source rows: a note is a candidate only when EVERY cited source POSITIVELY proves a
// machine/application author (`machine_source_assertion`) or when it is an exact validated duplicate
// of an earlier supported canonical note. Missing/unresolved/unknown authorship is REPORT-ONLY — it is
// never positive machine evidence, and no row is ever cleaned up from a global "unknown" label.
// `--apply`/`--restore` take the policy from the manifest/receipt they are handed; passing `--policy`
// with them is a usage error (a batch is never replayed under a policy the caller picked afterwards).
//
// Apply/restore are the ONLY paths that touch the network. They require MEMDA_API_TOKEN in the
// environment (the Memda HTTP bearer — never a CLI argument), an explicit loopback http origin
// with an explicit port (127.0.0.1, localhost or [::1]; no credentials, path, query, hash or
// redirect), and they POST the fixed path /api/memda/internal/brain-op with
// {method:'commitAgentMemoryAudit', args:[…]}. `--out` is MANDATORY for apply/restore: the receipt
// is the only record that can reverse a quarantine, so a missing/unwritable `--out` is a usage
// error raised BEFORE any request is opened (never a stdout-only mutation that loses its receipt).
// The request is bounded to 10 s and the response to 1 MiB; the response is abandoned the moment it
// exceeds the cap or its connection closes early, and the total request lifetime is bounded by one
// terminal settlement. The `--db` path must canonical-match the manifest's/receipt's database_id
// BEFORE the request: a batch is never replayed against a different database. The receipt output is
// reserved (exclusive create) before the request and written atomically afterwards, so an
// unwritable path — or an existing one, which is never reclaimed — fails before anything mutates. A retry of the SAME manifest is idempotent — if
// the transport dies after the owner committed, re-running reports the same receipt without a
// second write.
//
// Exit codes: 0 ok · 2 usage · 3 database/IO · 4 invalid input or database mismatch ·
//             5 owner unavailable/transport · 6 owner refused the operation.
//
// Output never contains a body/subject/object/query, and never the bearer token.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { strFlag } = require('../lib/env-flags');
// The one atomic-write implementation lives in the platform seam.
const { writeFileAtomicSync } = require('@memda/shared/platform/fs-replace.js');
const { INTERNAL_CALLER_PROOF_HEADER, internalCallerProof } = require('@memda/shared/internal-caller-proof');
const createAgentMemoryAudit = require('../brain/agent-memory-audit');

const EXIT = { ok: 0, usage: 2, io: 3, invalid: 4, owner: 5, refused: 6 };
const BRAIN_OP_PATH = '/api/memda/internal/brain-op';
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_PAGE = createAgentMemoryAudit.MAX_PAGE_ROWS;
const POLICY_NAMES = createAgentMemoryAudit.POLICY_NAMES;
const VALUE_FLAGS = {
  '--db': 'db',
  '--after-rowid': 'afterRowid',
  '--limit': 'limit',
  '--policy': 'policy',
  '--out': 'out',
  '--apply': 'apply',
  '--restore': 'restore',
  '--owner-url': 'ownerUrl',
};

class Exit extends Error {
  constructor(code, message) {
    super(message);
    this.exitCode = code;
  }
}

function _usage(message) {
  return new Exit(EXIT.usage, message);
}

// Strict decimal only: the flag value must be a base-10 digit string. `Number(String(raw))` would
// accept `0x10`→16, `1e2`→100, ` 12 `→12 and `''`→0, so it is never used. An argv value is always a
// STRING, so exponent text such as `'1e2'` is refused here; a JavaScript numeric literal `1e2` is
// simply the number 100, and no runtime check can tell it apart from `100`.
function _integerFlag(name, raw, min, max) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw _usage(`${name} must be a base-10 integer in ${min}..${max}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw _usage(`${name} must be a base-10 integer in ${min}..${max}`);
  }
  return value;
}

// Strict: unknown flags, repeated flags, missing values and conflicting combinations are all usage
// errors — there is no lenient parsing mode.
function parseArgs(argv) {
  const opts = {
    db: '', afterRowid: null, limit: null, policy: 'legacy', out: '', apply: '', restore: '', ownerUrl: '',
  };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    if (!Object.hasOwn(VALUE_FLAGS, flag)) throw _usage(`unknown argument: ${raw}`);
    if (seen.has(flag)) throw _usage(`repeated argument: ${flag}`);
    seen.add(flag);
    const value = eq > 0 ? raw.slice(eq + 1) : argv[i + 1];
    if (value === undefined || value === null || String(value) === '') throw _usage(`${flag} needs a value`);
    opts[VALUE_FLAGS[flag]] = String(value);
    if (eq <= 0) i += 1;
  }
  if (!opts.db) throw _usage('--db <existing-path> is required');
  if (opts.apply && opts.restore) throw _usage('--apply and --restore are mutually exclusive');
  const mutating = Boolean(opts.apply || opts.restore);
  if (mutating && !opts.ownerUrl) throw _usage('--owner-url is required with --apply/--restore');
  // The receipt is the ONLY way to reverse a quarantine, so a mutation without a durable output
  // path is a usage error — raised here, before any request is opened.
  if (mutating && !opts.out) throw _usage('--out <receipt.json> is required with --apply/--restore');
  if (!mutating && opts.ownerUrl) throw _usage('--owner-url is only valid with --apply/--restore');
  if (mutating && (opts.afterRowid !== null || opts.limit !== null)) {
    throw _usage('--after-rowid/--limit are audit-only flags');
  }
  if (!POLICY_NAMES.includes(opts.policy)) throw _usage(`--policy must be one of ${POLICY_NAMES.join('|')}`);
  // Apply/restore are replayed under the manifest's/receipt's OWN policy: a caller-supplied policy flag
  // could otherwise re-label a batch, so it is refused outright rather than silently compared.
  if (mutating && seen.has('--policy')) throw _usage('--policy is an audit-only flag');
  if (opts.afterRowid !== null) opts.afterRowid = _integerFlag('--after-rowid', opts.afterRowid, 0, Number.MAX_SAFE_INTEGER);
  if (opts.limit !== null) opts.limit = _integerFlag('--limit', opts.limit, 1, MAX_PAGE);
  return opts;
}

// Explicit loopback http origin only. No https, no credentials, no path/query/hash, no redirect.
function parseOwnerUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw _usage('--owner-url must be a valid URL'); // expected: a malformed URL is a usage error, never a fallback
  }
  if (url.protocol !== 'http:') throw _usage('--owner-url must use http: (loopback only)');
  if (!LOOPBACK_HOSTNAMES.has(url.hostname)) throw _usage('--owner-url must be loopback (127.0.0.1, localhost or [::1])');
  if (url.username || url.password) throw _usage('--owner-url must not carry credentials');
  if (!url.port) throw _usage('--owner-url must name an explicit port');
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw _usage('--owner-url must be an origin only (no path, query or hash)');
  }
  return { hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port };
}

function resolveToken(deps) {
  // Test injection only: production always reads the environment through lib/env-flags.
  if (typeof deps.token === 'string') return deps.token;
  return strFlag('MEMDA_API_TOKEN', '');
}

function openReadonly(dbPath) {
  if (!fs.existsSync(dbPath)) throw new Exit(EXIT.io, `database not found: ${dbPath}`);
  const Database = require('better-sqlite3');
  try {
    return new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 0 });
  } catch (error) {
    throw new Exit(EXIT.io, `cannot open database read-only: ${error && error.message}`);
  }
}

function readJsonFile(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Exit(EXIT.io, `cannot read ${label} ${file}: ${error && error.message}`);
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    throw new Exit(EXIT.invalid, `${label} is not a JSON object: ${file}`); // expected: malformed input is refused, never partially applied
  }
}

// Exclusive, private create. Never overwrites an existing report/receipt.
function writeExclusive(outPath, text) {
  const fd = fs.openSync(outPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
}

// Reserve the path before the request (fail fast on an unwritable/existing destination), then
// replace the reserved file atomically with the real content.
//
// Exclusive create (`wx`) and nothing else: an existing path is NEVER reclaimed, truncated or
// deleted, not even a zero-byte one. A zero-byte file at this path is exactly what an interrupted
// earlier run leaves behind, and it may be the only record that can reverse a quarantine already
// committed — so the operator, not this command, decides whether it is disposable. The refusal is a
// fixed message with no interpolated path/token content: the recovery is a NEW --out path.
function reserveOutput(outPath) {
  if (!outPath) return '';
  let fd;
  try {
    fd = fs.openSync(outPath, 'wx', 0o600);
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      throw new Exit(EXIT.io, 'receipt already exists; choose a NEW --out path to recover an interrupted run');
    }
    throw error;
  }
  fs.closeSync(fd);
  return outPath;
}

function writeAtomicPrivate(outPath, text) {
  writeFileAtomicSync(outPath, text, { mode: 0o600 });
}

// One bounded POST. Never follows a redirect (the request module does not) and never puts the token
// in a URL. The promise settles EXACTLY ONCE — on the total deadline, on a byte-cap breach, on a
// response that aborts/closes before `end`, or on the first complete/errored response. Everything
// after the first settlement is a no-op (so a late `error`/`close` can never reject or re-resolve),
// and every result is a fixed CODE plus nothing derived from owner-controlled text.
//
// Ordering is load-bearing: the result is COMMITTED (settled + resolve) BEFORE either handle is
// destroyed, so a `destroy()` that synchronously emits `close`/`error` (which a real socket can)
// always hits an already-settled promise and can never win with a different reason. Disposal is one
// shared path that releases BOTH the request and the active response.
//
// A response is only ever handed to `onResponse`; its terminal/error listeners are attached BEFORE
// any disposal, including for a response that arrives after the deadline — so a late response can
// never emit an unhandled `error`.
//
// `setTimeout`/`clearTimeout` are injectable so a fake clock can drive the deadline with no sleeps.
function httpPostJson({
  target,
  token,
  payload,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxBytes = MAX_RESPONSE_BYTES,
  request = http.request,
  setTimeout: setTimer = setTimeout,
  clearTimeout: clearTimer = clearTimeout,
} = {}) {
  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    let settled = false;
    let timer = null;
    let req = null;
    let res = null;

    // The ONE disposal path, for BOTH handles. Called only from done(), and only after the result is
    // committed, so a synchronous `close`/`error` from either handle is a no-op on a settled promise.
    const dispose = () => {
      const handles = [req, res];
      req = null;
      res = null;
      for (const handle of handles) {
        if (!handle) continue;
        try { handle.destroy(); } catch { /* expected: the handle may already be gone, or may not expose destroy() */ }
      }
    };

    const done = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      resolve(result); // commit the chosen result FIRST …
      dispose();       // … then release both handles (a synchronous event cannot change the result)
    };
    const fail = (code) => done({ ok: false, code });

    const onResponse = (response) => {
      res = response;
      // Listeners FIRST, unconditionally — a response arriving after the deadline/teardown must never
      // be able to emit an unhandled (and therefore throwing) 'error'.
      response.on('aborted', () => fail('response_aborted'));
      response.on('error', () => fail('response_error'));
      response.on('close', () => { if (!settled) fail('response_closed_early'); });
      if (settled) {
        // Late response: already settled, nothing left to read — just release the socket.
        try { response.destroy(); } catch { /* expected: an already-closed late response has nothing to release */ }
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        if (settled) return;
        size += chunk.length;
        if (size > maxBytes) { fail('response_too_large'); return; } // disposal happens inside done()
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (settled) return;
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null; // expected: a non-JSON error page is reported as an API failure, never parsed
        }
        done({ ok: true, status: response.statusCode, body: parsed });
      });
    };

    try {
      req = request({
        protocol: 'http:',
        hostname: target.hostname,
        port: target.port,
        method: 'POST',
        path: BRAIN_OP_PATH,
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
          authorization: `Bearer ${token}`,
          // The brain-op door also demands the internal-caller proof; as the token holder we can.
          [INTERNAL_CALLER_PROOF_HEADER]: internalCallerProof(token),
        },
      }, onResponse);
    } catch {
      fail('request_error'); // expected: a synchronously throwing request() is a transport failure
      return;
    }
    if (typeof req === 'undefined' || req === null || typeof req.on !== 'function') {
      fail('request_error');
      return;
    }
    // Every request-side event funnels through done()/fail(); after settlement they are all no-ops,
    // and the handlers stay attached so a late 'error' is consumed rather than thrown.
    req.on('error', () => fail('request_error'));
    req.on('close', () => { if (!settled) fail('request_closed_early'); });
    timer = setTimer(() => {
      if (settled) return;
      fail('request_timeout'); // settles first; dispose() then releases req AND any active response
    }, timeoutMs);
    try {
      req.end(body);
    } catch {
      fail('request_error'); // expected: a synchronously throwing end() is a transport failure
    }
  });
}

// A refusal reason is one of OUR own codes (`candidate_not_eligible:retired_heuristic`, …). Anything
// that is not that exact shape — owner-controlled free text — collapses to a single fixed token, so
// no untrusted string can reach stderr.
const REFUSAL_CODE = /^[a-z0-9_:]{1,100}$/;

function _refusalReason(reason) {
  return typeof reason === 'string' && REFUSAL_CODE.test(reason) ? reason : 'unknown';
}

async function runAudit(opts, deps, stdout) {
  const db = openReadonly(opts.db);
  try {
    const audit = createAgentMemoryAudit({ getDb: () => db });
    const manifest = audit.buildAuditManifest({
      afterRowid: opts.afterRowid === null ? 0 : opts.afterRowid,
      limit: opts.limit === null ? undefined : opts.limit,
      policy: opts.policy,
    });
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    if (opts.out) writeExclusive(opts.out, text);
    else stdout.write(text);
    return { code: EXIT.ok, out: manifest };
  } finally {
    db.close();
  }
}

async function runMutation(opts, action, inputPath, deps, stdout) {
  const label = action === 'quarantine' ? 'manifest' : 'receipt';
  const token = resolveToken(deps);
  if (!token) throw _usage('MEMDA_API_TOKEN must be set in the environment');
  const target = parseOwnerUrl(opts.ownerUrl);
  const payload = readJsonFile(inputPath, label);

  // The `--db` must be the database the batch was built against — checked BEFORE any request.
  const db = openReadonly(opts.db);
  let databaseId;
  try {
    databaseId = createAgentMemoryAudit({ getDb: () => db }).databaseId();
  } finally {
    db.close();
  }
  if (payload.database_id !== databaseId) {
    throw new Exit(EXIT.invalid, `${label} belongs to a different database (database_id mismatch)`);
  }

  // Reserve the receipt path before the request: an unwritable destination must not be discovered
  // after the owner already committed.
  const reserved = reserveOutput(opts.out);
  try {
    const response = await httpPostJson({
      target,
      token,
      payload: { method: 'commitAgentMemoryAudit', args: [{ action, [label]: payload }] },
      request: deps.request,
      timeoutMs: deps.timeoutMs,
      setTimeout: deps.setTimeout,
      clearTimeout: deps.clearTimeout,
    });
    if (!response.ok) {
      // Code only — never a transport/owner error string, which could echo untrusted bytes.
      throw new Exit(EXIT.owner, `owner transport failed (${response.code}); no receipt was written — re-running the same ${label} is idempotent`);
    }
    if (response.status !== 200) {
      const message = `owner responded HTTP ${response.status}`;
      if (response.status === 401 || response.status === 403) throw new Exit(EXIT.invalid, message);
      throw new Exit(EXIT.owner, message);
    }
    const result = response.body && typeof response.body === 'object' ? response.body.result : null;
    if (!result || typeof result !== 'object') throw new Exit(EXIT.owner, 'owner returned no result');
    if (result.ok !== true) throw new Exit(EXIT.refused, `owner refused: ${_refusalReason(result.reason)}`);
    const text = `${JSON.stringify(result, null, 2)}\n`;
    if (reserved) writeAtomicPrivate(reserved, text);
    else stdout.write(text);
    return { code: EXIT.ok, out: result };
  } catch (error) {
    // The reservation is only a placeholder: a failed run must not leave an empty receipt behind.
    if (reserved) {
      try { fs.unlinkSync(reserved); } catch { /* expected: the placeholder is already gone (or was replaced) — the run's own error is the one to report */ }
    }
    throw error;
  }
}

async function run(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    return { code: error instanceof Exit ? error.exitCode : EXIT.usage, out: null, error: error.message };
  }
  try {
    if (!opts.apply && !opts.restore) return await runAudit(opts, deps, stdout);
    if (opts.apply) return await runMutation(opts, 'quarantine', opts.apply, deps, stdout);
    return await runMutation(opts, 'restore', opts.restore, deps, stdout);
  } catch (error) {
    if (error instanceof Exit) return { code: error.exitCode, out: null, error: error.message };
    return { code: EXIT.io, out: null, error: `unexpected failure: ${error && error.message}` };
  }
}

function main() {
  run(process.argv.slice(2)).then(({ code, error }) => {
    if (error) process.stderr.write(`[agent-memory-audit] ${error}\n`);
    process.exitCode = code;
  });
}

if (require.main === module) main();

module.exports = { run, parseArgs, parseOwnerUrl, httpPostJson, EXIT, BRAIN_OP_PATH, REQUEST_TIMEOUT_MS, MAX_RESPONSE_BYTES };
