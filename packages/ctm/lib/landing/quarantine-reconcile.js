'use strict';
// THE LEDGER RECONCILER — every ACTIVE `tests/quarantine.json` entry gets an open fix request, and so a
// fixer, within one tick.
//
// WHY (the measured gap): fixer dispatch is keyed on a fix REQUEST, not on a ledger ENTRY. `planFixer`
// (`lib/landing-fix-sessions.js`) reads only `<git common dir>/landing/fix-requests/*.json`, so an entry no
// automatic path created — a hand-written one, or one written before the dispatch mechanism existed —
// never got a fixer at all. An active ledger entry with ZERO open fix
// requests is exactly that gap. The fixer tick calls
// `reconcileQuarantineRequests` BEFORE it plans, so a request written here is dispatched on that SAME pass
// ("the spawn planner then dispatches it on the same pass").
//
// THREE THINGS IT IS NOT:
//   * it never SKIPS, hides or un-quarantines a test (anti-goal: "Do not silently skip a fixer or a
//     release"). A quarantined test keeps running; this only ADDS dispatch. Nothing here writes a ledger.
//   * it never spawns, stamps or escalates — `planFixer` and the tick's own single-flight filter
//     (`!fixRequest.isTerminalEscalation(request) && !request.fixer`) stay the ONE dispatch
//     mechanism. That predicate is TERMINAL-only: a request carrying a legacy `daily_cap` parking stamp is
//     still dispatched, and the cap itself now writes nothing at all (it defers the pass). This module
//     only writes the request that mechanism reads.
//   * it never REOPENS a closed request. Proving a close was wrong is the verifier's job
//     (`fix-request.js#reopenRecurredRequests`); a closed record for the same id is REPORTed and
//     left alone.
//
// ASYNC I/O ONLY: `lib/**` is CTM server code (`bin/main-thread-lint.js`), so every read is
// `fs.promises`. The ledger lib is reached LAZILY, exactly as `lib/landing/gate.js` reaches it, because
// `bin/` is outside the packed create-memda payload (a load-time require would break every npm install).
//
// Nothing here throws: every failure is REPORTed through the injected `logger` and carried in the result,
// so one unreadable ledger (or one unwritable request) can never cost the tick its pass.
//
// ---------------------------------------------------------------------------------------------------
// THE THIRD LEG — AN OVERDUE ENTRY ESCALATES ITSELF, WITH NO PERSON.
//
// This gives every entry a fix deadline (its REAL quarantine instant + `LAND_QUARANTINE_FIX_HOURS`, 4 h by
// default — the ledger's `created` is a DATE, so an anchor recovered from the fix requests, else the
// end of the `created` day, stands in for that instant) and this module is the reconciler that dispatches it.
// This is the half that makes a MISSED deadline reach a person
// and the queue, again without a scheduler: the tick already runs every 30 s (`DEFAULT_INTERVAL_MS`) and
// already reads the ledgers here, so the age clause is computed from THAT read — never a second one.
//
// THE FAILURE MODE. A red fixer that reaches `FIXER_PER_DAY_DEFAULT` escalates the red
// `reason:'daily_cap'` through `planFixer` -> `recordEscalated`, and STOPS: `recordEscalated` writes the
// TERMINAL `escalated` stamp and `planFixer` skips every
// TERMINALLY escalated request for ever, so the red is one a human has to notice. That is the brake,
// the removed one, wearing a different hat. (The `daily_cap` clause that produced that
// stamp is GONE — the cap now defers the pass, and a legacy `daily_cap` stamp is not terminal — so nothing
// on this path can produce it again.) Two consequences are load-bearing here:
//
//   * the deadline escalation is NOT the terminal `escalated` stamp on the entry's own fix request. It is
//     its own content-addressed RECORD (`kind:'quarantine_fix'`, the `overdue` phase), marked terminal at
//     the moment it is written: it is never spawned and never re-escalated (`writeFixRequest` +
//     `recordEscalated` are the store's own writers), while the entry's DISPATCH request is left exactly
//     as written before — open, so the planner may re-dispatch it on a later pass.
//   * it is computed from the LEDGER, never from a request's plan state, so no rolling cap can swallow
//     it. The caps keep bounding SPAWNS — the back-pressure on spawning — and nothing else; this
//     module changes none of them (`FIXER_MAX_FAILED_ATTEMPTS` / `FIXER_PER_DAY_DEFAULT` /
//     `FIXER_MAX_SPAWN_FAILURES` are untouched).
//
// IDEMPOTENCE. The record's id is the store's own content-addressed
// `fixRequest.requestId(kind, units)` over the entry's identity, so a second tick computes the SAME id,
// `writeFixRequest` returns `created:false`, nothing is written and nothing is pushed again. No second id
// mechanism, no second store.
//
// The ENTRY keeps quarantining throughout: nothing here writes a ledger (this deadline is not a
// second expiry).

const fsp = require('node:fs/promises');
const path = require('node:path');

const fixRequest = require('./fix-request');
// The identity spelling the queue persists (`${kind}\0${phase}\0${key}`, `lib/landing/failure-identity.js`)
// — used below to mint the SAME key the verifier mints for an export-layout red, never a second join.
const failureIdentity = require('./failure-identity');
// The ONE lazy loader for the export tooling under the repo-root `bin/` (see its header). `null`
// from it means "this runtime has no export tooling", never an error — the destination ledgers below are
// then simply not read, exactly as before.
const ossSyncModules = require('./export-modules');
// The one truthiness parser (`lib/env-flags.js`, this file's sibling two levels up) — a raw
// `process.env.LAND_*` read belongs there, not here (`tools/flag-lint.js`'s rule; `lib/landing/never-block.js`
// reads its own flags the same way).
const { intFlag } = require('../env-flags');

// The lib's own convention (`tools/quarantine-lib.js`, `lib/landing/gate.js`): one ledger per project, so a
// workspace checkout keeps one at the root and one per project directory below it.
const LEDGER_REL = path.join('tests', 'quarantine.json');
// The
// PER-DESTINATION ledger (the destination quarantine ledger) — where the export path routes an
// export-layout red and where the export round writes its rows. Its rows name a DESTINATION path, so
// reconciling one needs the export's own routing INVERSE (`carried-reds.js#buildToolsLocator`)
// to say which TOOLS file it came from; that tooling is reached LAZILY through the ONE shared loader
// (`null` → this runtime has no export tooling, so there is no destination ledger to read and the tools
// ledgers are reconciled exactly as before).
// The ONE spelling lives in `fix-request.js` (below this module in the require graph, so importing it is
// cycle-free) and is re-exported here for the readers that reach it through this module.
const { DEST_LEDGER_DIR } = fixRequest;
const DEST_LEDGER_NAME = 'quarantine.json';
// The phase the verifier attributes an export-layout red to (`failure-attribution.js#exportLayoutUnits`
// mints `phase\0export-layout\0export-layout`; `queue-owned-policy.js#rowNamesPhase` reads it back). A
// destination row is reconciled under THAT identity — a tools `test` identity would name a test that
// passes in tools, which no verifier run ever mints.
const EXPORT_LAYOUT_PHASE = 'export-layout';
// Bounded discovery: the checkout root and ONE level below it, never a walk. A dot-directory is
// never a project directory (`tools/lib-repo-layout.js`), so `.git`/`.claude` cost nothing to skip.
const SKIP_DIRS = new Set(['.git', 'node_modules']);
// The kind the dispatcher (and `never-block-settle.js`) already understands. No new kind, so
// no reader learns a new shape.
const REQUEST_KIND = 'quarantine_fix';
// The decision's own reason, recorded on the request (`writeFixRequest`'s `reason` is deliberately NOT
// part of the id, so it is free to name where the request came from).
const REASON = 'quarantine_ledger';

// The SECOND clock — the FIX deadline (the entry's real quarantine instant + this many hours;
// the anchor is `deadlineMsFor`), distinct from the entry's own 7-day expiry (`TERM_DAYS`,
// `lib/landing/auto-quarantine.js`), which does the opposite job
// (it stops quarantining). A default in source, never a config file ("the value is a default in source").
const FIX_HOURS_DEFAULT = 4;
// The escalation's own identity: its phase, its unit key and the reason the planner/notifier render. One
// spelling, so the id, the record and the owner-facing line can never drift apart.
const OVERDUE_PHASE = 'overdue';
const OVERDUE_REASON = 'overdue';
// The stateKey for the overdue push (`stateKey: landing_quarantine_overdue`). Exported
// so a caller that owns the delivery can spell it once.
const OVERDUE_STATE_KEY = 'landing_quarantine_overdue';
const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
// The ledger schema's `created` is a DATE (`YYYY-MM-DD`, the six-field schema carries no time), whose
// `Date.parse` is the START of that UTC day — EARLIER than the real quarantine instant. Such a `created` is
// never used raw as the deadline anchor (see `deadlineMsFor`).
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** `LAND_QUARANTINE_FIX_HOURS` (default 4): the fix deadline in hours from an entry's real quarantine
 *  instant — `created` for a timestamped entry, the anchor (or end-of-day) for a date-only one. */
function fixDeadlineHours() {
  return intFlag('LAND_QUARANTINE_FIX_HOURS', FIX_HOURS_DEFAULT);
}

function messageOf(error) {
  return (error && error.message) || String(error);
}

/** A lazy `tools/quarantine-lib.js` — the ledger schema, its expiry rule and its identity spelling live
 *  there and are never re-implemented here (the `lib/landing/gate.js` idiom). */
function loadQuarantineLib() {
  try {
    return require('../../../../tools/quarantine-lib');
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — no ledger can be read */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

/** A lazy `tools/lib-repo-layout.js` — the one table that resolves a project id to its own directory in
 *  EITHER layout (tools' own top-level `packages/ctm/`, `packages/agent/`, … or the OSS export's nested
 *  `packages/ctm/`, `packages/agent/`, …). The flat one-level scan below only ever finds a layout whose
 *  project directories sit directly under `repoRoot`; a nested export layout's ledgers
 *  (e.g. `packages/ctm/tests/quarantine.json`) are invisible to it. */
function loadRepoLayout() {
  try {
    return require('../../../../tools/lib-repo-layout');
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — layout-aware discovery
     * degrades to the flat scan below; it is not itself a quarantine decision. */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

/**
 * The quarantine ledgers of one checkout: `<repoRoot>/tests/quarantine.json`, `<repoRoot>/<dir>/tests/quarantine.json`
 * for every directory one level below it, name-sorted, UNIONED with every layout-named project directory
 * `tools/lib-repo-layout.js#projectDirs` reports (which may sit more than one level deep, e.g. the OSS export's
 * `packages/ctm/`) — so a ledger is found whether the checkout uses tools' own top-level layout or an exported one.
 *
 * Adds the PER-DESTINATION ledgers (the destination quarantine ledgers,
 * `discoverDestinationLedgers` below): the ledgers the queue's own export-layout and round routes write
 * DESTINATION paths into. Their records carry `dest`, `ledgerRel` and the export's own routing inverse
 * (`locator`) instead of `projectDir`, and are absent (`[]`) in a runtime without the repo-root `bin/`.
 *
 * This duplicates the readdir+stat shape of `lib/landing/gate.js#discoverQuarantineLedgers` rather than
 * requiring it: gate.js pulls `./train` and `./git` at load, and `lib/landing/git.js` is a CLI-ONLY module
 * (`lib/main-thread-lint-exemptions.json#cliOnlyModules`) — requiring the gate from CTM's main thread
 * would add exactly the server-side sync-git requirer that rule exists to refuse.
 *
 * ASYNC because a bookkeeping read has no business blocking the runner's loop.
 *
 * @param {string} repoRoot the checkout whose ledgers are read
 * @param {{stat?: Function, errors?: string[]}} [options] `errors` collects an unreadable root (REPORT)
 * @returns {Promise<Array<{ledger: string, projectDir?: string, dest?: string, ledgerRel?: string,
 *   locator?: Function}>>} `projectDir` is the ledger's own directory relative to `repoRoot` — `''` for
 *   the root ledger — which is what turns a PROJECT-relative entry `file` into the repo-relative one a fix
 *   request keys on; a DESTINATION record instead carries the destination id, the ledger's own tools-relative
 *   path and the `destPath -> toolsPath` locator its rows are mapped through.
 */
async function discoverQuarantineLedgers(repoRoot, { stat = fsp.stat, errors = null } = {}) {
  if (!repoRoot) return [];
  const at = (base) => path.join(base, LEDGER_REL);
  const isLedger = async (file) => {
    try {
      return (await stat(file)).isFile();
    } catch (error) {
      /* expected: no ledger at this candidate path — the lib reads a missing file as an empty ledger */
      void error;
      return false;
    }
  };
  const found = [];
  const seenProjectDirs = new Set();
  const addIfLedger = async (projectDir) => {
    if (seenProjectDirs.has(projectDir)) return;
    const file = at(path.join(repoRoot, projectDir));
    if (await isLedger(file)) {
      found.push({ ledger: file, projectDir });
      seenProjectDirs.add(projectDir);
    }
  };
  if (await isLedger(at(repoRoot))) { found.push({ ledger: at(repoRoot), projectDir: '' }); seenProjectDirs.add(''); }
  let entries;
  try {
    entries = await fsp.readdir(repoRoot, { withFileTypes: true });
  } catch (error) {
    /* REPORT: an unreadable checkout is not a quarantine decision — the ledgers found so far stand */
    if (errors) errors.push(`${repoRoot}: ${messageOf(error)}`);
    return found;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    await addIfLedger(entry.name);
  }
  const layout = loadRepoLayout();
  if (layout) {
    let layoutDirs;
    try {
      layoutDirs = layout.projectDirs(repoRoot);
    } catch (error) {
      /* REPORT: a layout read that throws is not a quarantine decision — the flat scan above stands */
      if (errors) errors.push(`${repoRoot} (layout): ${messageOf(error)}`);
      layoutDirs = {};
    }
    for (const projectDir of Object.values(layoutDirs).sort()) {
      if (!projectDir || SKIP_DIRS.has(projectDir)) continue;
      await addIfLedger(projectDir);
    }
  }
  for (const record of await discoverDestinationLedgers(repoRoot, { stat, errors })) found.push(record);
  return found;
}

/**
 * The per-destination quarantine ledgers of one checkout — one `quarantine.json` per destination under the export bin
 * for every destination directory the checkout carries (the one-ledger-per-destination layout). One
 * record per ledger:
 *
 *   `{ ledger, dest, ledgerRel, locator }` — `ledger` is the file to read, `ledgerRel` its TOOLS-relative
 *   path (the one a request's evidence names), and `locator(destPath)` the export's own routing inverse
 *   (`carried-reds.js#buildToolsLocator`, `{ toolsRepo: repoRoot }`) that answers which TOOLS
 *   file a row came from — the same map the export's destination-quarantine commit opens its fix
 *   requests with, never a second table here.
 *
 * `[]` when this runtime has no export tooling (the shared loader answers `null`), when the checkout
 * carries no destination quarantine directory, or when `routing.json` cannot be read — the directory scan and
 * the routing read are each REPORTed rather than thrown, because an unreadable destination ledger must not
 * cost the tools ledgers their pass.
 *
 * @param {string} repoRoot the checkout whose destination ledgers are read
 * @param {{stat?: Function, errors?: string[], mods?: object}} [options] `mods` injects the loader result
 *   (tests); `errors` collects an unreadable directory or policy (REPORT)
 */
async function discoverDestinationLedgers(repoRoot, { stat = fsp.stat, errors = null, mods = undefined } = {}) {
  if (!repoRoot) return [];
  const exportMods = mods === undefined ? ossSyncModules.carriedReds() : mods;
  if (!exportMods) return [];
  const dir = path.join(repoRoot, ...DEST_LEDGER_DIR.split('/'));
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    /* expected: this checkout carries no destination ledger directory — the tools ledgers are unaffected */
    if (error && error.code === 'ENOENT') return [];
    /* REPORT: an unreadable directory is not a quarantine decision — its siblings, and every tools
       ledger, still get their pass */
    if (errors) errors.push(`${dir}: ${messageOf(error)}`);
    return [];
  }
  let routing;
  try {
    routing = exportMods.routing.loadRouting();
  } catch (error) {
    /* REPORT: routing.json is the one policy table — without it no destination path maps to a tools file,
       so no row of any destination ledger can be reconciled */
    if (errors) errors.push(`${dir} (routing): ${messageOf(error)}`);
    return [];
  }
  const found = [];
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const dest = entry.name;
    const ledger = path.join(dir, dest, DEST_LEDGER_NAME);
    let present = false;
    try {
      present = (await stat(ledger)).isFile();
    } catch (error) {
      /* expected: a destination directory with no ledger file — nothing to read */
      void error;
      present = false;
    }
    if (!present) continue;
    found.push({
      ledger,
      dest,
      ledgerRel: path.posix.join(DEST_LEDGER_DIR, dest, DEST_LEDGER_NAME),
      locator: exportMods.carriedReds.buildToolsLocator(routing, dest, { toolsRepo: repoRoot }),
    });
  }
  return found;
}

/**
 * The identity `lib/landing/failure-identity.js#identityKey` mints: `${kind}\0${phase}\0${key}`.
 *
 * The phase is left EMPTY on purpose. A ledger entry carries no gate phase, and the phase a real identity
 * carries is a property of the RUN (`ctm-unit`, `ctm-changed`, `ctm-selected`, `test-substrate`, … —
 * measured over the fix requests on disk). Guessing one would mint an identity that collides with a run's
 * own; an empty phase can never collide with a non-empty one, and it is DETERMINISTIC — the same entry
 * always mints the same unit, so a second tick's `requestId` is the same id.
 */
const NO_PHASE = '';

/**
 * The one unit a reconciled request carries. PURE.
 *
 * The FILE is the REPO-RELATIVE one a fix request keys on. An entry's own `file` is PROJECT-relative
 * (`tools/quarantine-lib.js` + `lib/landing/auto-quarantine.js#ledgerFor` strip the project directory),
 * while every identity the queue mints is checkout-relative (`failure-identity.js` prefixes the project
 * directory), so the caller passes the prefix-joined `repoFile`.
 *
 * @param {{repoFile: string, test: string}} identity
 */
function unitForIdentity({ repoFile, test }) {
  return {
    kind: 'test',
    identityKey: `test\u0000${NO_PHASE}\u0000${repoFile}`,
    phase: NO_PHASE,
    file: repoFile,
    cases: test ? [test] : [],
    paths: [repoFile],
  };
}

/**
 * The one unit a PER-DESTINATION-ledger row carries. PURE.
 *
 * The verifier attributes an export-layout red with a PHASE identity: its log carries no
 * `- <file>.test.js:` runner row (the phase prints `export-layout: <tools> fails in the export layout as
 * <mapped>`), so `failure-attribution.js#exportLayoutUnits` mints
 * `{ kind:'test', phase:'export-layout', identityKey: 'phase\0export-layout\0export-layout', file: <the TOOLS path> }`
 * and `queue-owned-policy.js#rowNamesPhase` reads that key straight back. The unit below is exactly that
 * shape for one destination row, so the record the reconciler writes is the SAME record the automatic
 * path (`never-block-settle.js#settle`) writes for the same red — one red, one fixer — and the identity
 * disappears (settling whatever names it) when the export-layout phase goes green again.
 *
 * @param {{repoFile: string, test: string}} row a `rowFor` row — `repoFile` is the TOOLS path the
 *   destination path mapped back to, never the destination path itself
 */
function destUnitForIdentity({ repoFile, test }) {
  return {
    kind: 'test',
    identityKey: failureIdentity.identityKey({ kind: 'phase', phase: EXPORT_LAYOUT_PHASE, key: EXPORT_LAYOUT_PHASE }),
    phase: EXPORT_LAYOUT_PHASE,
    file: repoFile,
    cases: test ? [test] : [],
    paths: [repoFile],
  };
}

/**
 * Does `request` already dispatch a fixer for this identity? PURE.
 *
 * An OPEN request covers the identity when ANY of its units names the same repo-relative file — whatever
 * cases the unit lists, and whatever phase it carries. A fix request is a request for a FILE (the store's
 * id is content-addressed over the unit's file, and the overdue alarm is minted per file too), so a unit
 * naming a SPECIFIC case still dispatches a fixer for that file, and a second request for the same file
 * would only ever be a duplicate. The earlier case-level rule was the miss: a ledger row spelled
 * `test: "(file)"` (never-block.js's whole-file fallback) was not covered by an open automatic request
 * whose unit named one case of the same file, so the reconciler wrote a SECOND open request for that file.
 * A CLOSED (or TERMINALLY ESCALATED) request never covers anything — a settlement is not a fixer (the
 * the entry, not the verdict, is what dispatch is keyed on; an escalation is the owner-visible terminal
 * state). "escalated" is `fix-request.js`'s OWN terminal predicate, never a bare
 * `request.escalated` read, so a request still carrying a LEGACY `daily_cap` parking stamp keeps covering
 * its identity (the cap is no longer a terminal state, so such a request is still a dispatchable fixer).
 *
 * A DESTINATION row (`identity.dest`) is named by the export-layout PHASE identity, not by a case —
 * the phase mints one identity per tools file and every row of the ledger shares it, so the phase (with
 * the file) is the whole comparison and the row's `test` is only detail.
 *
 * @param {object} request a fix-request record
 * @param {{repoFile: string, test: string, dest?: string|null}} identity
 */
function requestCoversIdentity(request, { repoFile, test, dest = null }) {
  if (!request || request.closed || fixRequest.isTerminalEscalation(request)) return false;
  const units = Array.isArray(request.units) ? request.units : [];
  return units.some((unit) => {
    if (!unit || unit.file !== repoFile) return false;
    if (dest) return String(unit.phase || '') === EXPORT_LAYOUT_PHASE;
    return true;
  });
}

/** Where a reconciled request came from and who owns it — the two facts a fixer must see
 *  (`owner` and the fix deadline). `writeFixRequest` has no field for either, so they ride `evidence`,
 *  which `lib/landing-fix-sessions.js#clusterBriefFor` renders into the fixer's launch prompt. */
function evidenceFor(entry, { hours = FIX_HOURS_DEFAULT, anchorMs = Number.NaN } = {}) {
  // The FIX DEADLINE rides the request too ("Fixer re-dispatched with the age on the request"),
  // so the brief a fixer launches with carries the clock it is working to — the same instant
  // `overdueStateFor` decides the escalation on, computed by the same one rule (`anchorMs` and all).
  const dueAtMs = deadlineMsFor(entry, { hours, anchorMs });
  return {
    source: 'quarantine-ledger',
    ledger: entry.ledgerRel,
    file: entry.repoFile,
    test: entry.test,
    owner: entry.owner,
    expires: entry.expires,
    dueAt: dueAtMs === null ? null : new Date(dueAtMs).toISOString(),
    // A destination row's own (destination) path and destination id ride along, so a fixer reads
    // the path the row was filed under as well as the tools file it was reconciled against.
    ...(entry.dest ? { dest: entry.dest, destFile: entry.destFile } : {}),
  };
}

/**
 * One ledger row, with the repo-relative identity the fix-request store keys on. PURE.
 *
 * A TOOLS row's `file` is PROJECT-relative, so its identity is the project-prefixed path every other
 * identity in the queue uses. A DESTINATION row's `file` is a DESTINATION path, and `toolsFile` is
 * what the export's own routing inverse made of it (`null` when the destination path maps to no tools
 * file — such a row is reported, never dispatched with a path no tools checkout has).
 *
 * @param {object} entry a validated ledger entry
 * @param {{ledger: string, projectDir?: string, dest?: string|null, toolsFile?: string|null,
 *   ledgerRel?: string|null}} record the discovery record the entry was read from
 */
function rowFor(entry, { ledger, projectDir = '', dest = null, toolsFile = null, ledgerRel = null }) {
  return {
    file: entry.file,
    test: entry.test,
    owner: entry.owner,
    created: entry.created,
    expires: entry.expires,
    // An entry MAY carry its own fix deadline; when it does, it wins over the derived one.
    dueAt: entry.dueAt,
    dest,
    destFile: dest ? entry.file : null,
    mapped: dest ? toolsFile !== null : true,
    repoFile: dest ? toolsFile : (projectDir ? path.posix.join(projectDir, entry.file) : entry.file),
    ledger,
    ledgerRel: dest ? ledgerRel : (projectDir ? path.posix.join(projectDir, LEDGER_REL) : LEDGER_REL),
  };
}

// --- The deadline, and the escalation it owes --------------------------------------------------------

/**
 * The instant one entry's FIX deadline falls on. PURE.
 *
 * An entry that names its own `dueAt` (or its `fixBy` alias — the field this module
 * adds) is taken at its word when that value parses. Otherwise the deadline is the entry's REAL quarantine
 * instant plus `hours` (`LAND_QUARANTINE_FIX_HOURS` by default).
 *
 * The ledger's `created` is a DATE (`YYYY-MM-DD`; the six-field schema carries no time), so
 * `Date.parse` gives 00:00Z and `created + hours` fell at 04:00Z — every entry quarantined after 04:00Z was
 * overdue the instant it existed. A date-only `created` therefore
 * never anchors the deadline: `anchorMs` (the real instant — `quarantineAnchorMs`) when the caller recovered
 * one, else the END of that UTC day (`created + 24 h`), so the deadline is never EARLIER than the real
 * instant + `hours`. A `created` that carries a time keeps `created + hours`, and a `created` this build
 * cannot parse is NOT a deadline: `null` means "no clock on this entry", never `0`/epoch (which would
 * escalate every malformed entry for ever).
 *
 * @param {object} entry a ledger entry (or a `rowFor` row — it carries `created`/`dueAt` through)
 * @param {{hours?: number, anchorMs?: number}} [options] `anchorMs` is the entry's real quarantine instant
 *   (epoch ms) when the caller knows one; `NaN`/absent falls back to end-of-day for a date-only `created`
 * @returns {number|null} epoch ms, or null when the entry names no usable instant
 */
function deadlineMsFor(entry, { hours = FIX_HOURS_DEFAULT, anchorMs = Number.NaN } = {}) {
  if (!entry || typeof entry !== 'object') return null;
  const declared = entry.dueAt === undefined || entry.dueAt === null ? entry.fixBy : entry.dueAt;
  if (declared !== undefined && declared !== null && declared !== '') {
    const parsed = typeof declared === 'number' ? declared : Date.parse(String(declared));
    if (Number.isFinite(parsed)) return parsed;
  }
  const createdText = String(entry.created === undefined || entry.created === null ? '' : entry.created);
  const created = Date.parse(createdText);
  if (!Number.isFinite(created)) return null;
  // `Number(null)` is 0 — a "no anchor" from `quarantineAnchorMs` must read as absent, never as epoch.
  const anchor = anchorMs === null || anchorMs === undefined ? Number.NaN : Number(anchorMs);
  const dateOnly = DATE_ONLY.test(createdText);
  const base = dateOnly ? (Number.isFinite(anchor) ? anchor : created + DAY_MS) : created;
  const span = Number(hours);
  return base + (Number.isFinite(span) && span > 0 ? span : 0) * HOUR_MS;
}

/**
 * The entry's REAL quarantine instant, recovered from the fix-request store the reconciler already
 * read — the earliest `createdAt` among `quarantine_fix` requests (open or closed, NEVER the `overdue` alarm
 * record, whose file-named unit would otherwise chase itself) whose units name the entry's repo file and
 * whose `createdAt` falls on or after the entry's `created` date. PURE.
 *
 * `null` when no request names the file (or its clock is unreadable): `deadlineMsFor` then falls back to the
 * END of the entry's `created` day, which is still never earlier than the real instant.
 *
 * @param {object} entry a `rowFor` row (carries `repoFile`/`created`)
 * @param {object[]} requests this pass's request records (`fixRequest.readFixRequests`)
 * @returns {number|null} epoch ms, or null when no request pins the instant
 */
function quarantineAnchorMs(entry, requests) {
  const repoFile = entry && entry.repoFile;
  const createdMs = Date.parse(String(entry && entry.created !== undefined && entry.created !== null ? entry.created : ''));
  if (typeof repoFile !== 'string' || !repoFile || !Number.isFinite(createdMs)) return null;
  let earliest = Number.NaN;
  for (const request of Array.isArray(requests) ? requests : []) {
    if (!request || request.kind !== REQUEST_KIND || request.reason === OVERDUE_REASON) continue;
    const created = Date.parse(String(request.createdAt || ''));
    if (!Number.isFinite(created) || created < createdMs) continue;
    if (!Array.isArray(request.units) || !request.units.some((unit) => unit && unit.file === repoFile)) continue;
    if (!Number.isFinite(earliest) || created < earliest) earliest = created;
  }
  return Number.isFinite(earliest) ? earliest : null;
}

/**
 * Is this entry PAST its fix deadline at `nowMs`? PURE — the whole deadline rule, so the
 * reconciler, the tick and the tests decide it in exactly one place.
 *
 * `overdue` is "the deadline has been REACHED OR PASSED" (`nowMs >= dueAtMs`): the deadline is the moment
 * the queue promised a fix by, and it is the moment the owner is owed a word. An entry with no readable
 * clock is never overdue.
 *
 * @param {object} entry a ledger entry (or a `rowFor` row)
 * @param {{nowMs?: number, hours?: number, anchorMs?: number}} [options] see `deadlineMsFor`
 * @returns {{overdue: boolean, dueAtMs: number|null, overdueMs: number}}
 */
function overdueStateFor(entry, { nowMs = Date.now(), hours = FIX_HOURS_DEFAULT, anchorMs = Number.NaN } = {}) {
  const dueAtMs = deadlineMsFor(entry, { hours, anchorMs });
  if (dueAtMs === null) return { overdue: false, dueAtMs: null, overdueMs: 0 };
  return { overdue: Number(nowMs) >= dueAtMs, dueAtMs, overdueMs: Math.max(0, Number(nowMs) - dueAtMs) };
}

/**
 * The unit an OVERDUE escalation names. PURE.
 *
 * `unitForIdentity`'s shape with this escalation's OWN phase, so
 * `requestId(kind, [overdueUnitFor(row)])` can never collide with the DISPATCH request written for
 * the same entry — the two records share the store, the directory and the id recipe, and differ only in
 * the phase they name. The file/cases are the real ones, so a reader of the escalation record sees the
 * identity it is about.
 */
function overdueUnitFor(row) {
  return { ...unitForIdentity(row), identityKey: `test\u0000${OVERDUE_PHASE}\u0000${row.repoFile}`, phase: OVERDUE_PHASE };
}

/** The escalation record's content-addressed id for one row — the store's own recipe, nothing new. PURE. */
function overdueRequestId(row) {
  return fixRequest.requestId(REQUEST_KIND, [overdueUnitFor(row)]);
}

/** What the escalation record carries about the entry — the deadline, and the same identity the dispatch
 *  request names, so `clusterBriefFor`/`land status` render the entry and not a bare id. */
function overdueEvidenceFor(row, { hours = FIX_HOURS_DEFAULT, nowMs = Date.now() } = {}) {
  const state = overdueStateFor(row, { hours, nowMs });
  return {
    source: 'quarantine-overdue',
    ledger: row.ledgerRel,
    file: row.repoFile,
    test: row.test,
    owner: row.owner,
    expires: row.expires,
    created: row.created || null,
    dueAt: state.dueAtMs === null ? null : new Date(state.dueAtMs).toISOString(),
    overdueMs: state.overdueMs,
  };
}

/**
 * ONE escalation record for one overdue entry, written with the store's own
 * writers and nothing else.
 *
 * The record carries the store's own escalation stamp (`recordEscalated`, `reason:'overdue'`): it is the
 * alarm about the missed deadline, and a second tick never recomputes it into anything new.
 * That stamp is NOT terminal for SPAWNING — `fix-request.js#isTerminalEscalation` reads
 * `'overdue'` exactly like the legacy `daily_cap` parking stamp, so `planFixer` still dispatches a fixer
 * for the record's identity. Reading it as terminal is how overdue entries sat unfixed
 * while main was red. The ENTRY's own
 * dispatch request is untouched — open, spawnable, exactly as before — and the two records share
 * ONE cluster, so the entry is never given two fixers (anti-goal: "do not silently skip a fixer").
 * The write is idempotent by the store's id: a record already OPEN under this id is never rewritten
 * (`writeFixRequest` returns `created:false`).
 *
 * An alarm that was CLOSED — a claim, a `released`, a mistaken close — must not silence
 * the entry for ever. The record carries NO `verifierTip`, so the store's recurrence path (a DIFFERENT
 * tip reopens a CLOSED record) can never see it: a closed alarm was reused (`created:false`) on every later
 * tick while the entry was still (or again) quarantined and overdue, and no fixer was planned. So this ONE
 * caller passes the store's narrow `reopenClosed` opt-in: a CLOSED record reopens on its own path (its
 * close kept under `history[]`) and is then restamped `overdue` exactly like a first-time escalation.
 *
 * @param {string} root the landing root (`<git common dir>/landing`)
 * @param {object} row a `rowFor` row, enriched by `reconcileQuarantineRequests` with the deadline instants
 * @param {{logger?: object, hours?: number, nowMs?: number}} [options]
 * @returns {Promise<object|null>} one row for the caller's log/push when the record was CREATED (or
 *   REOPENED) this pass, `null` when an OPEN one already existed (idempotent) or could not be written
 */
async function writeOverdueEscalation(root, row, { logger = console, hours = FIX_HOURS_DEFAULT, nowMs = Date.now() } = {}) {
  const units = [overdueUnitFor(row)];
  const identity = `${row.repoFile} :: ${row.test}`;
  let written;
  try {
    written = fixRequest.writeFixRequest(root, {
      kind: REQUEST_KIND, units, evidence: overdueEvidenceFor(row, { hours, nowMs }), reason: OVERDUE_REASON,
      // The alarm is never silenced by an earlier close — reopen a CLOSED record (this is the ONE
      // caller that opts in; every other kind keeps the store's default `created:false`).
      reopenClosed: true,
    });
  } catch (error) {
    /* REPORT: a read-only landing root (or a torn write) names the entry; the next tick retries */
    logger.warn(`[quarantine-reconcile] overdue ${identity}: escalation could not be written: ${messageOf(error)}`);
    return null;
  }
  if (!written.created) return null;
  // The escalation stamp is the record's REASON FOR EXISTING — written by the store's own escalation
  // writer, so `escalated.reason === 'overdue'` is what makes the next tick idempotent for a reader that
  // only has the record. The stamp is an ALARM, not a give-up — it is non-terminal for
  // spawning (see the note above) — so a request that already carries it is still dispatched for.
  let escalated = null;
  try {
    escalated = await fixRequest.recordEscalated(root, written.id, { reason: OVERDUE_REASON });
  } catch (error) {
    /* REPORT: the record exists but is not yet stamped with the alarm — the NEXT tick stamps it (the id is
       already taken, so this can never become a second escalation) */
    logger.warn(`[quarantine-reconcile] overdue ${identity}: escalation ${written.id} not stamped: ${messageOf(error)}`);
  }
  const state = overdueStateFor(row, { hours, nowMs });
  return {
    id: written.id,
    path: written.path,
    identity,
    repoFile: row.repoFile,
    test: row.test,
    owner: row.owner,
    ledger: row.ledgerRel,
    // The deadline it missed, and the instant the escalation was stamped — two different facts, named
    // apart (the record carries the first in `evidence.dueAt` and the second in `escalated.at`).
    dueAt: state.dueAtMs === null ? null : new Date(state.dueAtMs).toISOString(),
    escalatedAt: (escalated && escalated.escalated && escalated.escalated.at) || null,
    overdueMs: state.overdueMs,
  };
}

/** The owner-facing line of an overdue pass: WHICH entries missed their deadline, and by how long. PURE. */
function overdueSummary(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(Boolean);
  if (!list.length) return 'QUARANTINE OVERDUE: 0 entries';
  const first = list[0];
  const hours = Math.round(Number(first.overdueMs || 0) / HOUR_MS);
  const more = list.length > 1 ? ` (+${list.length - 1} more)` : '';
  return `QUARANTINE OVERDUE: ${list.length} entry/entries past the fix deadline — ${first.identity}${more}, ${hours}h overdue`;
}

/**
 * The overdue push — the SAME phone + desktop seam the code red and the "gave up"
 * escalation use (`lib/landing-fix-sessions/parts/01-code-red.js#createCodeRedNotifier`), with this
 * escalation's OWN id (`stateKey: landing_quarantine_overdue`), so a missed quarantine deadline can
 * never overwrite, or be deduped against, a code-red or a gave-up push. The wire key's `landing-code-red:`
 * prefix belongs to `lib/fleet-resolver-effects.js#notifyCodeRed` (this process's one dispatcher), so this
 * module names the id and the effects function keeps owning the prefix — no second transport, no new
 * dispatcher category.
 *
 * Best-effort, exactly like the sibling: a push failure is REPORTed, the desktop notice still fires, and
 * the tick is never held (`Promise.resolve(...)` — an endpoint that hangs must not park a 30 s pass). The
 * escalation RECORD on disk is the durable half.
 *
 * @param {{notifyCodeRed?: Function, notifyDesktop?: Function, log?: object}} deps the tick's own
 *   notifier dependencies (`lib/api/fleet.js#buildCodeRedNotifier` hands over the same two)
 * @returns {{overdue: Function}} the delivery the tick calls once per pass of NEWLY recorded escalations
 */
function createOverdueNotifier({ notifyCodeRed = null, notifyDesktop = null, log = console } = {}) {
  const desktop = typeof notifyDesktop === 'function'
    ? notifyDesktop
    : (title, body) => require('../desktop-notify').notifyDesktop(title, body);
  const logger = log && typeof log.warn === 'function' ? log : console;
  return {
    async overdue(rows) {
      const list = (Array.isArray(rows) ? rows : []).filter(Boolean);
      const summary = overdueSummary(list);
      if (typeof notifyCodeRed === 'function') {
        Promise.resolve(notifyCodeRed({ id: OVERDUE_STATE_KEY, privatePreview: summary }))
          .catch((error) => {
            /* REPORT: a push endpoint that hangs or refuses is not a failed escalation — the record on
               disk is the durable half, and the desktop notice below still reaches the owner's machine */
            logger.warn(`[quarantine-reconcile] quarantine-overdue push failed: ${messageOf(error)}`);
          });
      } else {
        logger.warn('[quarantine-reconcile] no quarantine-overdue push wired; the mobile notification was skipped');
      }
      try {
        desktop('CTM landing: QUARANTINE OVERDUE', summary);
      } catch (error) {
        /* REPORT: a desktop notification is best-effort (lib/desktop-notify.js is a no-op off darwin and
           swallows its own osascript failure); never let one stop the tick */
        logger.warn(`[quarantine-reconcile] quarantine-overdue desktop notify failed: ${messageOf(error)}`);
      }
    },
  };
}

/**
 * The ACTIVE entries of every ledger under `repoRoot`, one row per distinct identity.
 *
 * An EXPIRED entry is SKIPPED: `validateQuarantine` moves it out of `entries` and into `expired`, because
 * an entry past its `expires` "stops being quarantined" (`tools/quarantine-lib.js`) — it is not
 * quarantining, so it is not a fixer's job. Expired rows are returned anyway, so a caller can say
 * how many were skipped rather than staying silent about them.
 *
 * The PER-DESTINATION ledgers are read too, through the export's OWN reader
 * (the export's `parseDestQuarantine`: the six-field schema, its path rules and its
 * 7-day cap). Each destination row is mapped back to its TOOLS file through the export's routing inverse,
 * and an ACTIVE row that maps to nothing is carried out on `unmapped` (REPORTed) rather than dispatched.
 *
 * @param {string} repoRoot
 * @param {{now?: Date, ledgers?: Array<object>}} [options]
 * @returns {Promise<{entries: object[], expired: object[], ledgers: object[], unmapped: object[], errors: string[]}>}
 */
async function readActiveQuarantineEntries(repoRoot, { now = new Date(), ledgers = null } = {}) {
  const quarantineLib = loadQuarantineLib();
  if (!quarantineLib) {
    return {
      entries: [],
      expired: [],
      ledgers: [],
      unmapped: [],
      errors: ['tools/quarantine-lib.js is not in this runtime; no quarantine ledger was read'],
    };
  }
  const destQuarantine = ossSyncModules.destQuarantine();
  const errors = [];
  const found = Array.isArray(ledgers) && ledgers.length
    ? ledgers
    : await discoverQuarantineLedgers(repoRoot, { errors });
  const active = new Map();
  const expired = new Map();
  const unmapped = [];
  for (const record of found) {
    const { ledger, projectDir = '', dest = null } = record;
    let raw;
    try {
      raw = await fsp.readFile(ledger, 'utf8');
    } catch (error) {
      /* REPORT: one unreadable ledger names itself; its siblings are still read */
      errors.push(`${ledger}: ${messageOf(error)}`);
      continue;
    }
    let validated;
    try {
      if (dest) {
        // The export's own judge of a destination row (its path rules and 7-day cap) — a
        // destination ledger this build cannot validate gates no dispatch for itself, exactly as a tools
        // ledger does not. It is reached through the ONE lazy loader, so a runtime without the export tooling
        // (which can hold no destination row) reports instead of throwing.
        if (!destQuarantine) throw new Error('tools/export/lib/dest-quarantine.js is not in this runtime');
        const parsed = destQuarantine.parseDestQuarantine(raw, { now, path: ledger });
        validated = { entries: parsed.entries, expired: parsed.expired };
      } else {
        // `validateQuarantine` is the lib's own schema + expiry rule: a malformed ledger
        // quarantines nothing, exactly as the runners decide it, and is named rather than swallowed.
        validated = quarantineLib.validateQuarantine(JSON.parse(raw), { now });
      }
    } catch (error) {
      /* REPORT: a ledger this build cannot validate gates no dispatch for itself; the reason is carried */
      errors.push(`${ledger}: ${messageOf(error)}`);
      continue;
    }
    const collect = (rows, map, { isExpired = false } = {}) => {
      for (const entry of Array.isArray(rows) ? rows : []) {
        if (!entry || typeof entry !== 'object') continue;
        // A destination row's identity is (destination, destination path, test) — two destinations
        // can carry the same repo-relative path for different repos, so the destination prefixes the key.
        // Deduped by identity ACROSS ledgers, spelled the lib's own way (`quarantineKey` is a `\t` join).
        const key = dest
          ? `${dest}\t${quarantineLib.quarantineKey(entry.file, entry.test)}`
          : quarantineLib.quarantineKey(entry.file, entry.test);
        if (map.has(key)) continue;
        const toolsFile = dest && typeof record.locator === 'function' ? record.locator(entry.file) : null;
        if (dest && toolsFile === null && !isExpired) {
          // REPORT: an ACTIVE destination row that maps to no tools file has nothing for a fixer to open,
          // so it is carried out on `unmapped` — never dispatched with a path no tools checkout has. (An
          // EXPIRED row is reported through `expired` like every other expired row: it is not quarantining.)
          unmapped.push({ file: entry.file, test: entry.test, dest, ledger: record.ledgerRel || ledger, reason: 'no_tools_file' });
          continue;
        }
        map.set(key, rowFor(entry, { ...record, toolsFile }));
      }
    };
    collect(validated.entries, active);
    collect(validated.expired, expired, { isExpired: true });
  }
  const sorted = (map) => [...map.values()]
    .sort((a, b) => sortKey(a).localeCompare(sortKey(b)) || String(a.test).localeCompare(String(b.test)));
  return { entries: sorted(active), expired: sorted(expired), ledgers: found, unmapped, errors };
}

/** A row's sort identity: its tools-relative file when it has one, else the destination path it was filed
 *  under (an EXPIRED destination row may map to no tools file and still be reported). PURE. */
function sortKey(row) {
  return row.repoFile || row.destFile || row.file || '';
}

/** Read back one just-written record, so the caller can hand the SAME shape `readFixRequests` returns to
 *  the planner (a write that cannot be read back is REPORTed — the record is on disk and the next tick
 *  finds it, so the identity is dispatched one tick later rather than never). */
async function readRecordFile(file, { identity, logger }) {
  try {
    const record = JSON.parse(await fsp.readFile(file, 'utf8'));
    return record && typeof record === 'object' ? record : null;
  } catch (error) {
    /* REPORT: the write landed (the caller has the id) but this pass cannot plan from it */
    logger.warn(`[quarantine-reconcile] ${identity}: the written request ${file} could not be read back: ${messageOf(error)}`);
    return null;
  }
}

/**
 * Give every ACTIVE ledger entry an open fix request, so the plan built from the SAME pass
 * dispatches a fixer for it.
 *
 * The ONE write is `fixRequest.writeFixRequest` — the writer the automatic path uses — so the request is
 * indistinguishable to every reader (`planFixer`, `clusterBriefFor`, `land status`).
 *
 * Two mechanisms keep a second tick from double-dispatching, and nothing here adds a third:
 *   1. `requestCoversIdentity` — an OPEN request already naming the identity is not written again;
 *   2. the store's own id — `requestId(kind, units)` is content-addressed and the unit is per-file, so
 *      even a write that slips through lands on the SAME record and writes nothing.
 * The single-flight filter in `planFixer` (`!fixRequest.isTerminalEscalation(request) && !request.fixer`) is
 * untouched — a legacy `daily_cap` parking stamp is NOT terminal, so such a request is still subject to it.
 *
 * @param {string} root the landing root (`<git common dir>/landing`)
 * @param {object[]} requests THIS pass's request records (`fixRequest.readFixRequests`)
 * @param {{repoRoot?: string, now?: Date, hours?: number, ledgers?: object[], logger?: object,
 *   readLive?: Function|null}} [options]
 *        `hours` is the fix deadline (`LAND_QUARANTINE_FIX_HOURS` by default) — injectable so a test
 *        decides the deadline and never waits for one. `readLive()` returns a Promise of
 *        `{known: boolean, active: Array<{repoFile, test}>}` — the shape `fix-request.js#
 *        readActiveQuarantineEntriesAt` returns — and is the caller's read of the ledgers AT THE LANDING
 *        TARGET TIP (see below). Absent (the default), the WORKING TREE read is taken at face value.
 * @returns {Promise<{written: object[], records: object[], alreadyOpen: string[], blocked: object[],
 *                    covered: number, expired: object[], overdue: object[], escalations: object[],
 *                    unmapped: object[], errors: string[], notLive: object[]}>}
 *   `records` are the records to append to this pass's request list so the plan sees them; `written` one
 *   row per write for the caller's log line; `blocked` every identity the reconciler could NOT dispatch
 *   (with why), which the caller must report — never a silent skip.
 *   This adds `overdue` (every ACTIVE entry past its fix deadline, with the instants) and
 *   `escalations` (the ones whose escalation record THIS pass CREATED or STAMPED — or REOPENED after
 *   an earlier close — the caller's push list, empty on every later pass while the record stays open, which
 *   is the idempotence the owner sees).
 *   Adds `unmapped`: every ACTIVE per-destination row whose destination path maps to no tools file
 *   (the export's routing inverse answers `null`), which the caller must report — a destination red no
 *   tools file owns has nobody to fix it and is never written as a request for a file that does not exist.
 *   `notLive`: every WORKING-TREE entry the caller's `readLive` read did NOT find at the target
 *   tip — a row THIS checkout released long ago — which is skipped in both loops rather than dispatched.
 */
async function reconcileQuarantineRequests(root, requests, {
  repoRoot = '', now = new Date(), hours = fixDeadlineHours(), ledgers = null, logger = console, readLive = null,
} = {}) {
  const result = {
    written: [], records: [], alreadyOpen: [], blocked: [], covered: 0, expired: [], overdue: [], escalations: [],
    unmapped: [], errors: [], notLive: [],
  };
  if (!root || !repoRoot) return result;
  const read = await readActiveQuarantineEntries(repoRoot, { now, ledgers });
  result.expired = read.expired;
  result.unmapped = read.unmapped;
  result.errors = read.errors;
  // The WORKING TREE is not the authority. This module READS the ledgers from the
  // caller's checkout but WRITES into the shared landing root, so a non-dev CTM process running from a
  // STALE worktree sees rows the LANDING TARGET released long ago — and dispatches them (and reopens their
  // overdue alarms), fighting the release-close, which reads the ledger AT the validated fence. When the
  // caller hands `readLive` (the SAME read, at the landing TARGET tip — never a hardcoded `main`), an entry
  // is LIVE only when that read still names its file. `known:false` (or a throw) proves nothing, so the
  // pass writes NOTHING — fail closed, never a guess about a revision this build could not read.
  let live = null;
  if (typeof readLive === 'function') {
    let atTip = null;
    try {
      atTip = await readLive();
    } catch (error) {
      /* REPORT: an at-tip read that throws proves nothing — `atTip` stays null and the pass writes nothing */
      void error;
    }
    if (!atTip || atTip.known !== true) {
      for (const entry of read.entries) {
        result.blocked.push({ identity: `${entry.repoFile} :: ${entry.test}`, reason: 'ledger_unverified' });
      }
      if (typeof logger.warn === 'function') {
        logger.warn(`[quarantine-reconcile] the ledgers could not be read at the landing target tip; writing nothing this pass (${read.entries.length} row(s) unverified)`);
      }
      return result;
    }
    live = new Set((Array.isArray(atTip.active) ? atTip.active : [])
      .map((row) => row && row.repoFile).filter(Boolean).map(String));
  }
  // A file-level match, exactly like the overdue request id (which is per file, never per case): a row
  // whose file is still quarantined at the tip is live, whatever case the tip's ledger names.
  const entries = read.entries.filter((entry) => {
    if (live === null || live.has(String(entry.repoFile))) return true;
    result.notLive.push({ identity: `${entry.repoFile} :: ${entry.test}`, ledger: entry.ledgerRel });
    return false;
  });
  const list = (Array.isArray(requests) ? requests : []).filter((request) => request && typeof request === 'object');
  const byId = new Map(list.map((request) => [String(request.id), request]));
  // The deadline read happens HERE, on the SAME ledger read the dispatch above uses (
  // "reuse that read rather than adding a second one") and before the escalation write, so a second tick
  // sees its own record through the store's id. Every active overdue entry is written EVERY pass, so a
  // record closed since the last pass is reopened here (see `writeOverdueEscalation`) — an earlier close
  // never silences the alarm.
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const atMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  for (const entry of entries) {
    // The entry's REAL quarantine instant, recovered from the SAME request list the dispatch below reads
    // — the ledger `created` is a date, so this (or the end-of-day fallback) is the deadline's anchor.
    const anchorMs = quarantineAnchorMs(entry, list);
    const state = overdueStateFor(entry, { nowMs: atMs, hours, anchorMs });
    if (!state.overdue) continue;
    const row = { ...entry, dueAtMs: state.dueAtMs, dueAt: new Date(state.dueAtMs).toISOString(), overdueMs: state.overdueMs };
    result.overdue.push(row);
    // The alarm record is itself an open request for the file, and so is any dispatch request the
    // reconciler already wrote. Writing a SECOND open request for the same file is the bug (two fixers
    // for one file), so when NO alarm record exists for this row the deadline stamp rides the request
    // that already does (a fix request is per file — `requestCoversIdentity`) and the owner push still
    // fires once, from `result.escalations`.
    //
    // The rule still holds: an earlier close never silences the deadline. With NO other open request for the
    // file, the row's own alarm is written (or a CLOSED one reopened — `reopenClosed`), and the record is
    // added to this pass's list below, so the dispatch loop sees it as the file's one open request and
    // does not write a second. With another open request for the file, THAT request carries the stamp
    // and a closed alarm stays closed — reopening it would be the second open request this rule forbids.
    const alarmId = overdueRequestId(row);
    const covering = list.find((request) => String(request.id) !== alarmId && requestCoversIdentity(request, row));
    if (covering) {
      if (!(covering.escalated && covering.escalated.reason === OVERDUE_REASON)) {
        let stamped = null;
        try {
          stamped = await fixRequest.recordEscalated(root, covering.id, { reason: OVERDUE_REASON });
        } catch (error) {
          /* REPORT: the covering request exists but is not yet stamped with the alarm — the NEXT tick
             stamps it (the record is already on disk, so this can never become a second alarm) */
          logger.warn(`[quarantine-reconcile] overdue ${row.repoFile} :: ${row.test}: escalation ${covering.id} not stamped: ${messageOf(error)}`);
        }
        // The same shape `writeOverdueEscalation` returns, so the caller's log and push read one shape.
        result.escalations.push({
          id: covering.id,
          path: fixRequest.fixRequestFile(root, covering.id),
          identity: `${row.repoFile} :: ${row.test}`,
          repoFile: row.repoFile,
          test: row.test,
          owner: row.owner,
          ledger: row.ledgerRel,
          dueAt: state.dueAtMs === null ? null : new Date(state.dueAtMs).toISOString(),
          escalatedAt: (stamped && stamped.escalated && stamped.escalated.at) || null,
          overdueMs: state.overdueMs,
        });
      }
      continue;
    }
    const escalation = await writeOverdueEscalation(root, row, { logger, hours, nowMs: atMs });
    if (escalation) {
      result.escalations.push(escalation);
      // The alarm just written (or reopened) IS the file's open request — put it in this pass's list
      // (replacing a stale closed copy), so the dispatch loop below is covered by it and the plan sees it.
      const record = await readRecordFile(escalation.path, { identity: escalation.identity, logger });
      if (record) {
        const at = list.findIndex((request) => String(request.id) === String(record.id));
        if (at >= 0) list[at] = record; else list.push(record);
        byId.set(String(record.id), record);
        result.records.push(record);
      }
    }
  }
  for (const entry of entries) {
    const identity = `${entry.repoFile} :: ${entry.test}`;
    if (list.some((request) => requestCoversIdentity(request, entry))) {
      result.covered += 1;
      continue;
    }
    // A DESTINATION row is reconciled against its TOOLS identity — the tools path the export's
    // routing inverse produced, under the export-layout PHASE identity the verifier mints for that red.
    const units = [entry.dest ? destUnitForIdentity(entry) : unitForIdentity(entry)];
    // The store's id, asked for BEFORE the write: a closed record with this id must not be silently
    // overwritten (`writeFixRequest`'s recurrence path reopens a closed record whose `verifierTip`
    // differs), so a collision is classified here rather than discovered after the fact.
    const id = fixRequest.requestId(REQUEST_KIND, units);
    const existing = byId.get(id);
    if (existing) {
      if (existing.closed) {
        result.blocked.push({ identity, id, ledger: entry.ledgerRel, reason: 'closed' });
        logger.warn(`[quarantine-reconcile] ${identity}: fix request ${id} is CLOSED; not reopening it (that is the verifier's job)`);
      } else {
        result.alreadyOpen.push(identity);
      }
      continue;
    }
    let written;
    try {
      written = fixRequest.writeFixRequest(root, {
        kind: REQUEST_KIND, units, evidence: evidenceFor(entry, { hours, anchorMs: quarantineAnchorMs(entry, list) }), reason: REASON,
      });
    } catch (error) {
      /* REPORT: a read-only landing root (or a torn write) names the identity; the next tick retries */
      result.blocked.push({ identity, id, ledger: entry.ledgerRel, reason: `write_failed: ${messageOf(error)}` });
      logger.warn(`[quarantine-reconcile] ${identity}: fix request could not be written: ${messageOf(error)}`);
      continue;
    }
    if (!written.created) {
      // The id already exists on disk but was not in this pass's snapshot (written between the read and
      // here): nothing was written and nothing may be assumed about it — REPORT rather than guess.
      result.blocked.push({ identity, id: written.id, ledger: entry.ledgerRel, reason: 'id_exists' });
      logger.warn(`[quarantine-reconcile] ${identity}: fix request ${written.id} already exists on disk; nothing was written`);
      continue;
    }
    result.written.push({
      id: written.id, path: written.path, identity, owner: entry.owner, expires: entry.expires, ledger: entry.ledgerRel,
    });
    const record = await readRecordFile(written.path, { identity, logger });
    if (record) result.records.push(record);
  }
  if (result.written.length || result.blocked.length || result.errors.length || result.escalations.length || result.unmapped.length || result.notLive.length) {
    // REPORT: the pass says what it did to the ledgers — an unreadable ledger, a refused write, a row the
    // target tip no longer quarantines, or a destination row no tools file owns must be visible, never a
    // silent skip. Silent when there was nothing to do.
    if (typeof logger.log === 'function') {
      logger.log(`[quarantine-reconcile] wrote ${result.written.length} fix request(s) from the quarantine ledgers (${result.covered} covered, ${result.alreadyOpen.length} already open, ${result.blocked.length} blocked, ${result.expired.length} expired, ${result.overdue.length} overdue, ${result.escalations.length} escalated, ${result.unmapped.length} unmapped, ${result.notLive.length} not live)`);
    }
    for (const row of result.unmapped) {
      // REPORT: a destination row whose path maps to no tools file — named, never dropped.
      logger.warn(`[quarantine-reconcile] ${row.dest}:${row.file} :: ${row.test} maps to no tools file (${row.reason}); no fix request was written`);
    }
  }
  return result;
}

module.exports = {
  LEDGER_REL,
  REQUEST_KIND,
  REASON,
  // The deadline, the escalation and their one spelling.
  FIX_HOURS_DEFAULT,
  OVERDUE_PHASE,
  OVERDUE_REASON,
  OVERDUE_STATE_KEY,
  fixDeadlineHours,
  deadlineMsFor,
  quarantineAnchorMs,
  overdueStateFor,
  overdueUnitFor,
  overdueRequestId,
  overdueEvidenceFor,
  writeOverdueEscalation,
  overdueSummary,
  createOverdueNotifier,
  discoverQuarantineLedgers,
  // The per-destination ledgers, the identity their rows are reconciled under, and its phase.
  DEST_LEDGER_DIR,
  EXPORT_LAYOUT_PHASE,
  discoverDestinationLedgers,
  destUnitForIdentity,
  readActiveQuarantineEntries,
  requestCoversIdentity,
  unitForIdentity,
  reconcileQuarantineRequests,
};
