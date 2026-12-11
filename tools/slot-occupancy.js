#!/usr/bin/env node
'use strict';

// The grant-log REPLAY, shipped as a tool.
//
// WHY. The whole case here rests on one measurement: for how much wall time a VERIFIER holds
// how many slots, and how much SESSION work that displaces. The measurement was taken with throwaway
// scripts (occupancy.js / share.js / capsim.js / tenants.js). This file is that
// measurement made repeatable: it replays the broker's own grant/release ledger and prints the same
// numbers, so a later change (the interactive reserve) can be compared against a before/after
// produced the same way.
//
// WHAT IT READS. The broker writes one JSON line per LEASE EVENT to
//   <broker dir>/grant-log/<YYYY-MM-DD>.jsonl
// (tools/test-slot-broker/init/02.js#_logSlotEvent). A row is
//   { at, event: 'grant'|'release', role?, tenantId, cpuSlots, leaseId, runId?, pid?, waitMs?, reason? }
// A missing `role` is a SESSION row (tools/test-broker-context.js#landingRoleOf returns null for an
// ordinary tenant). A lease is OPEN from its grant to its release (or a reap, which is a release with
// reason 'reaped'); the held slots per role are integrated over wall time.
//
// READ-ONLY, ALWAYS. This tool opens the broker directory for READING only -- readdir + readFile, never
// a write, a rename or an unlink (no mtime in the directory may change). The broker itself
// is never touched.
//
// TIME MODEL. The state between two consecutive event instants is constant (slots only move when a
// row is read), so every quantity is a sum over segments of `value * dt`. The WINDOW is the span the
// selected files cover: [earliest row, latest row]. `--days N` selects the N most recent DAY FILES,
// which is what keeps the run cheap on a host whose ledger is millions of lines long.
//
// CLI
//   node tools/slot-occupancy.js [--days N] [--dir <broker dir>] [--caps 12,14,16,18] [--json]
// `--dir` defaults to the broker's own directory resolution (never a hardcoded /tmp): see
// tools/test-broker-context.js#defaultBrokerDir. `--json` prints one JSON object; the default prints a
// short human summary.

const fs = require('node:fs');
const path = require('node:path');
const { defaultBrokerDir, GRANT_LOG_DIR } = require('./test-broker-context.js');

const DAY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const DEFAULT_DAYS = 4;
const DEFAULT_CAPS = [12, 14, 16, 18];
// The role an ordinary tenant's row carries: a missing/empty role is a SESSION;
// tools/test-broker-context.js#landingRoleOf is the broker's own reader of the same idea.
const SESSION_ROLE = 'session';
const VERIFIER_ROLE = 'verifier';

// A ratio/pct rounded to 4 decimals: far finer than the ±0.01 comparison tolerance; it keeps
// the JSON stable across runs (a float that differs in the 12th digit would churn diffs).
function round4(value) {
  return Math.round(value * 10000) / 10000;
}

// A slot count from a row: a positive safe integer, else 1 (a row that names no width still holds one
// slot -- the broker never grants 0, and treating a malformed row as 0 would silently under-count).
function slotsOf(row) {
  return Number.isSafeInteger(row.cpuSlots) && row.cpuSlots > 0 ? row.cpuSlots : 1;
}

// The role a row belongs to: its own non-empty `role`, else SESSION. Never a guessed role.
function roleOf(row) {
  return typeof row.role === 'string' && row.role.length > 0 ? row.role : SESSION_ROLE;
}

// Which grant-log day files to read: the N most recent by name (which is ISO-date sortable), oldest
// first. A directory with fewer files simply yields fewer. A DIRECTORY whose name looks like a day
// file is skipped -- only a regular file (or a symlink to one) can be read.
function selectDayFiles(dir, days) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // expected: no broker has ever written a grant log here (or the dir lives elsewhere) -- no files.
    return [];
  }
  return entries
    .filter((entry) => DAY_FILE_RE.test(entry.name) && !entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .slice(-Math.max(0, days));
}

// Every well-formed row in the selected files, in file then line order. A torn line or an unreadable
// file contributes nothing (the ledger is append-only; a reader never repairs it).
function readRows(dir, days) {
  const rows = [];
  let malformed = 0;
  for (const name of selectDayFiles(dir, days)) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, name), 'utf8');
    } catch {
      // expected: the day file vanished between readdir and read (a concurrent cleanup) -- no rows.
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        malformed += 1; // expected: a torn trailing line carries no event.
        continue;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) { malformed += 1; continue; }
      rows.push(row);
    }
  }
  return { rows, malformed };
}

// The pure replay. `rows` is the raw ledger; the caller has already limited it to the window it wants.
//
// Returns the report described in tools/test-broker-context.js's neighbour doc:
//   window, events, verifierActiveS, noVerifierS, verifierHeldSlotS (∫ verifierHeld),
//   meanHeldByRole { verifierActive, noVerifier }, capStretch, sessionTenantsHist, verifierHeldCdf.
//
// Never throws on odd input: rows without a usable `at`/`event`/`leaseId` are counted and dropped.
function replay(rows, { caps = DEFAULT_CAPS } = {}) {
  // 1. Keep only events a lease can be tracked by, and normalize the ones we keep.
  const events = [];
  let ignored = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const atMs = Date.parse(row && row.at);
    const isEvent = row && (row.event === 'grant' || row.event === 'release');
    const leaseId = row && typeof row.leaseId === 'string' && row.leaseId ? row.leaseId : null;
    if (!Number.isFinite(atMs) || !isEvent || leaseId === null) { ignored += 1; continue; }
    events.push({
      atMs,
      at: String(row.at),
      event: row.event,
      leaseId,
      role: roleOf(row),
      tenantId: row.tenantId === undefined || row.tenantId === null ? '' : String(row.tenantId),
      cpuSlots: slotsOf(row),
    });
  }

  if (events.length === 0) {
    return emptyReport(caps, ignored, Array.isArray(rows) ? rows.length : 0);
  }

  // 2. Order by time; equal instants keep their input order so a grant and its release in the same
  //    millisecond are still applied in the order written (input order is the ledger's own order).
  events.sort((a, b) => a.atMs - b.atMs);
  const sinceMs = events[0].atMs;
  const untilMs = events[events.length - 1].atMs;
  const totalS = (untilMs - sinceMs) / 1000;

  // Distinct instants, each with the events that land on it.
  const instants = [];
  for (const event of events) {
    const last = instants[instants.length - 1];
    if (last && last.atMs === event.atMs) last.events.push(event);
    else instants.push({ atMs: event.atMs, events: [event] });
  }

  // 3. Replay the state and integrate each quantity over the segments between instants.
  let orphanReleases = 0; // releases whose lease this window never saw open
  const open = new Map(); // leaseId -> { role, tenantId, cpuSlots }
  const roleTotals = new Map(); // role -> held slots (kept incrementally)
  const sessionTenantCount = new Map(); // tenantId -> open session leases
  const totals = {
    totalS: 0,
    verifierActiveS: 0,
    verifierHeldSlotS: 0,
    verifierDisplacedByCap: new Map(caps.map((cap) => [cap, 0])),
    verifierHeldLeSeconds: new Map(caps.map((cap) => [cap, 0])),
    meanActive: new Map(), // role -> ∫ held dt over verifier-active time
    meanIdle: new Map(),
    tenantsHistSeconds: new Map(), // N -> seconds with exactly N session tenants
  };

  const held = () => {
    let sum = 0;
    for (const value of roleTotals.values()) sum += value;
    return sum;
  };
  const addRole = (role, delta) => {
    roleTotals.set(role, (roleTotals.get(role) || 0) + delta);
  };
  const addSessionTenant = (tenantId, delta) => {
    sessionTenantCount.set(tenantId, (sessionTenantCount.get(tenantId) || 0) + delta);
  };
  const sessionTenants = () => {
    let n = 0;
    for (const count of sessionTenantCount.values()) if (count > 0) n += 1;
    return n;
  };

  for (let i = 0; i < instants.length; i += 1) {
    const instant = instants[i];
    for (const event of instant.events) {
      if (event.event === 'grant') {
        const previous = open.get(event.leaseId);
        // A re-grant of a known lease adds its width (the ledger accumulates a lease's slots).
        const next = previous
          ? { role: previous.role, tenantId: previous.tenantId, cpuSlots: previous.cpuSlots + event.cpuSlots }
          : { role: event.role, tenantId: event.tenantId, cpuSlots: event.cpuSlots };
        if (previous) {
          addRole(previous.role, -previous.cpuSlots);
          if (previous.role === SESSION_ROLE) addSessionTenant(previous.tenantId, -1);
        }
        open.set(event.leaseId, next);
        addRole(next.role, next.cpuSlots);
        if (next.role === SESSION_ROLE) addSessionTenant(next.tenantId, 1);
      } else {
        const lease = open.get(event.leaseId);
        if (!lease) { orphanReleases += 1; continue; } // a release for a lease this window never saw open -- nothing to close.
        const remaining = lease.cpuSlots - event.cpuSlots;
        if (remaining > 0) {
          lease.cpuSlots = remaining;
          addRole(lease.role, -event.cpuSlots);
        } else {
          open.delete(event.leaseId);
          addRole(lease.role, -lease.cpuSlots);
          if (lease.role === SESSION_ROLE) addSessionTenant(lease.tenantId, -1);
        }
      }
    }

    const nextInstant = instants[i + 1];
    if (!nextInstant) break;
    const dt = (nextInstant.atMs - instant.atMs) / 1000;
    if (!(dt > 0)) continue;

    const verifierHeld = roleTotals.get(VERIFIER_ROLE) || 0;
    const active = verifierHeld >= 1;
    totalCount(totals.meanActive, roleTotals, dt, active);
    totalCount(totals.meanIdle, roleTotals, dt, !active);
    totals.totalS += dt;
    if (active) {
      totals.verifierActiveS += dt;
      totals.verifierHeldSlotS += verifierHeld * dt;
      for (const cap of caps) {
        if (verifierHeld > cap) totals.verifierDisplacedByCap.set(cap, totals.verifierDisplacedByCap.get(cap) + (verifierHeld - cap) * dt);
        if (verifierHeld <= cap) totals.verifierHeldLeSeconds.set(cap, totals.verifierHeldLeSeconds.get(cap) + dt);
      }
      const n = sessionTenants();
      totals.tenantsHistSeconds.set(n, (totals.tenantsHistSeconds.get(n) || 0) + dt);
    }
  }

  const noVerifierS = totals.totalS - totals.verifierActiveS;

  // 4. Means per role, split by whether a verifier held slots.
  const roles = [...roleTotals.keys()].sort();
  const meanByRole = (sums, seconds) => {
    const out = {};
    for (const role of roles) out[role] = seconds > 0 ? round4((sums.get(role) || 0) / seconds) : 0;
    return out;
  };

  // 5. Cap stretch: how much verifier work a verifier ceiling of `cap` would push out, as a share of
  //    all verifier-held slot-time and as a stretch of verifier-active wall time.
  const capStretch = caps.map((cap) => {
    const displacedSlotS = round4(totals.verifierDisplacedByCap.get(cap) || 0);
    const sharePct = totals.verifierHeldSlotS > 0 ? round4((displacedSlotS / totals.verifierHeldSlotS) * 100) : 0;
    const stretchPct = cap > 0 && totals.verifierActiveS > 0 ? round4((displacedSlotS / (cap * totals.verifierActiveS)) * 100) : 0;
    return { cap, displacedSlotS, sharePct, stretchPct };
  });

  // 6. Session-tenant histogram over verifier-active time, and its cumulative form.
  const sessionTenantsHist = [...totals.tenantsHistSeconds.keys()]
    .sort((a, b) => a - b)
    .map((tenants) => ({
      tenants,
      seconds: round4(totals.tenantsHistSeconds.get(tenants)),
      pct: totals.verifierActiveS > 0 ? round4((totals.tenantsHistSeconds.get(tenants) / totals.verifierActiveS) * 100) : 0,
    }));
  let cumulative = 0;
  for (const bucket of sessionTenantsHist) {
    cumulative += bucket.pct;
    bucket.cumulativePct = round4(cumulative);
  }

  // 7. Verifier held-slot CDF: P(verifier holds ≤ cap) over verifier-active time.
  const verifierHeldCdf = caps.map((cap) => ({
    slots: cap,
    pct: totals.verifierActiveS > 0 ? round4((totals.verifierHeldLeSeconds.get(cap) / totals.verifierActiveS) * 100) : 0,
  }));

  const roleGrants = {};
  for (const event of events) {
    if (event.event !== 'grant') continue;
    roleGrants[event.role] = (roleGrants[event.role] || 0) + 1;
  }

  return {
    window: {
      since: new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
      seconds: totalS,
    },
    events: {
      rows: Array.isArray(rows) ? rows.length : 0,
      grants: events.filter((event) => event.event === 'grant').length,
      releases: events.filter((event) => event.event === 'release').length,
      ignored,
      orphanReleases,
      leases: open.size,
      grantsByRole: roleGrants,
    },
    verifierActiveS: totals.verifierActiveS,
    noVerifierS,
    verifierHeldSlotS: totals.verifierHeldSlotS,
    totalHeldSlotS: heldOverTime(totals.meanActive, totals.meanIdle),
    meanHeldByRole: {
      verifierActive: meanByRole(totals.meanActive, totals.verifierActiveS),
      noVerifier: meanByRole(totals.meanIdle, noVerifierS),
    },
    capStretch,
    sessionTenantsHist,
    verifierHeldCdf,
  };
}

// Integrate roleTotals into `sums` (role -> ∫ held dt) over a segment of length dt, only when the
// segment belongs to the state being accumulated.
function totalCount(sums, roleTotals, dt, include) {
  if (!include) return;
  for (const [role, value] of roleTotals) sums.set(role, (sums.get(role) || 0) + value * dt);
}

// ∫ over the whole window of the total held slots (all roles), recomputed from the two split integrals
// so there is no second accumulator to keep in step.
function heldOverTime(activeSums, idleSums) {
  let total = 0;
  for (const value of activeSums.values()) total += value;
  for (const value of idleSums.values()) total += value;
  return round4(total);
}

// The report for a window with no events at all: the same shape, every count zero, never a throw.
function emptyReport(caps, ignored, rows) {
  return {
    window: { since: null, until: null, seconds: 0 },
    events: { rows, grants: 0, releases: 0, ignored, orphanReleases: 0, leases: 0, grantsByRole: {} },
    verifierActiveS: 0,
    noVerifierS: 0,
    verifierHeldSlotS: 0,
    totalHeldSlotS: 0,
    meanHeldByRole: { verifierActive: {}, noVerifier: {} },
    capStretch: caps.map((cap) => ({ cap, displacedSlotS: 0, sharePct: 0, stretchPct: 0 })),
    sessionTenantsHist: [],
    verifierHeldCdf: caps.map((cap) => ({ slots: cap, pct: 0 })),
  };
}

// `--dir` names the BROKER directory (as the broker's own default does), never the log dir: the
// `grant-log/` segment is appended either way, so an explicit broker dir and the default one are read
// the same and the two can never drift. `resolveDir` is the log dir actually read; `resolveBrokerDir`
// is what the report echoes back as its source.
function resolveBrokerDir(explicit) {
  return typeof explicit === 'string' && explicit.length > 0 ? explicit : defaultBrokerDir();
}

function resolveDir(explicit) {
  return path.join(resolveBrokerDir(explicit), GRANT_LOG_DIR);
}

function parseCaps(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return [...DEFAULT_CAPS];
  const caps = raw.split(',').map((part) => Number.parseInt(part.trim(), 10)).filter((n) => Number.isInteger(n) && n > 0);
  return caps.length ? caps : [...DEFAULT_CAPS];
}

function parseArgs(argv) {
  const args = { days: DEFAULT_DAYS, dir: '', caps: [...DEFAULT_CAPS], json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--days') { const n = Number.parseInt(argv[i + 1], 10); if (Number.isInteger(n) && n > 0) args.days = n; i += 1; continue; }
    if (arg === '--dir') { args.dir = argv[i + 1] || ''; i += 1; continue; }
    if (arg === '--caps') { args.caps = parseCaps(argv[i + 1]); i += 1; continue; }
    if (arg === '--json') { args.json = true; continue; }
  }
  return args;
}

// A short human summary: the numbers this tool reports, one per line.
function formatReport(report) {
  const lines = [];
  lines.push(`window ${report.window.since || '(none)'} .. ${report.window.until || '(none)'} (${report.window.seconds}s)`);
  lines.push(`events grants ${report.events.grants} releases ${report.events.releases} open ${report.events.leases} ignored ${report.events.ignored}`);
  lines.push(`verifier active ${report.verifierActiveS}s (${pct(report.verifierActiveS, report.verifierActiveS + report.noVerifierS)}), idle ${report.noVerifierS}s`);
  lines.push(`mean held while verifier active: ${formatRoles(report.meanHeldByRole.verifierActive)}`);
  lines.push(`mean held while no verifier:    ${formatRoles(report.meanHeldByRole.noVerifier)}`);
  for (const row of report.capStretch) {
    lines.push(`cap ${row.cap}: displaced ${row.displacedSlotS} slot-s, share ${row.sharePct}%, stretch ${row.stretchPct}%`);
  }
  lines.push(`session tenants while verifier active: ${report.sessionTenantsHist.map((b) => `${b.tenants}=${b.pct}%`).join(' ') || '(none)'}`);
  lines.push(`verifier held CDF: ${report.verifierHeldCdf.map((b) => `<=${b.slots}:${b.pct}%`).join(' ')}`);
  return `${lines.join('\n')}\n`;
}

function formatRoles(byRole) {
  const entries = Object.entries(byRole);
  return entries.length ? entries.map(([role, mean]) => `${role}=${mean}`).join(' ') : '(none)';
}

function pct(part, whole) {
  return whole > 0 ? `${round4((part / whole) * 100)}%` : '0%';
}

function main(argv = process.argv.slice(2), { stdout = process.stdout } = {}) {
  const args = parseArgs(argv);
  const dir = resolveDir(args.dir);
  const { rows } = readRows(dir, args.days);
  const report = replay(rows, { caps: args.caps });
  report.source = { dir: resolveBrokerDir(args.dir), logDir: dir, days: args.days };
  if (args.json) stdout.write(`${JSON.stringify(report)}\n`);
  else stdout.write(formatReport(report));
}

if (require.main === module) main();

module.exports = { replay, readRows, selectDayFiles, resolveDir, resolveBrokerDir, parseCaps, parseArgs, main, DEFAULT_CAPS, SESSION_ROLE, VERIFIER_ROLE };
