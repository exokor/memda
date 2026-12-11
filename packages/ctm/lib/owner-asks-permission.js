'use strict';

// The `permission` owner-ask PRODUCER and the `permission` DECIDE
// branch, in ONE leaf module.
//
// Why a leaf: lib/owner-asks.js (1499 lines), lib/owner-asks-decide.js (1500) and lib/api/owner-asks.js
// (1500) all sit at the 1500-line cap with no freeze/baseline entry, so each gains only a require/re-export
// and a one-line hook — the same reason lib/owner-asks-grant-title.js and lib/owner-asks-relay-stamp.js
// exist. This module requires NOTHING from those three (no cycle): it is pure over the objects handed in.
//
// Each box asks for itself: one item per REQUIRED row whose status is `denied` or `not_determined`,
// and only on darwin. A row that is `unknown`/`unavailable` never asks (a missing helper must not nag);
// a non-required row shows on the panel and never asks.
//
// Keep asking until granted or dismissed: the id carries `identity.fingerprint`, so a dismissal
// silences that identity only, and a fresh probe that reads `granted` clears the item with no dismissal.

const PERMISSION_ASK_REFRESH_MS = 120000;

// The owner may attach a short reason to a decline; it rides the synced register entry so the
// target Mac shows WHY (and so a reviewer can follow a decline back to its click). Bounded like every
// other free-text field on this path.
const DECLINE_REASON_MAX = 300;

// The PPPC profile builder that decides whether a profile can target this
// identity. Cross-package require via the workspace name, never a relative path
// (tools/rewrite-cross-package-requires.js).
const { buildPppcProfile, machineSlug } = require('@memda/shared/macos-pppc-profile');

// The longest registry `unlocks` copy (the fda row) is ~390 chars. The old 200-char default
// cut it mid-sentence ("… add it with "), so a per-row cap must never be the small `_text` default; a
// generous bound still contains a runaway or hostile value.
const UNLOCKS_MAX = 2000;

function _text(value, max = 200) {
  return value === undefined || value === null ? '' : String(value).trim().slice(0, max);
}

// A permission ask's id is the ONE namespaced id whose `decline` verb the decide route
// accepts (`permission:<rowId>:<identityFingerprint>`, minted in `permissionAsks` below). The decider's
// validation sees only the BODY, so this predicate is the only kind signal available there; the
// predicate lives HERE, beside the id's only minter, so the shape cannot drift from its reader.
const PERMISSION_ASK_ID_PREFIX = 'permission:';

/** True iff `id` is a permission ask's id. The decide route accepts `decline` for these alone. */
function isPermissionAskId(id) {
  return _text(id, 200).startsWith(PERMISSION_ASK_ID_PREFIX);
}

/** The `rowId` inside a permission ask's id, or '' when the id is not one. */
function rowIdOfPermissionAsk(id) {
  const raw = _text(id, 200);
  if (!raw.startsWith(PERMISSION_ASK_ID_PREFIX)) return '';
  const rest = raw.slice(PERMISSION_ASK_ID_PREFIX.length);
  const cut = rest.lastIndexOf(':');
  return _text(cut === -1 ? rest : rest.slice(0, cut), 120);
}

// The three Automation rows whose
// grant macOS creates ONLY after its own consent dialog. For one of these that reads `not_determined`
// there is nothing in System Settings to switch on, so the ask's main action becomes "Ask macOS" —
// which runs the helper's consent request on the owning box (`service.request`) — and its copy never
// tells the owner to flip a switch that does not exist. The `label` half of a row names the
// pane anchor; these are the target apps, keyed by row id, for the copy alone.
const AUTOMATION_ROWS = Object.freeze({
  automation_messages: 'Messages',
  automation_calendar: 'Calendar',
  automation_reminders: 'Reminders',
});

/** The app name the copy names — 'Memda' for a bundle identity, else the path's basename. */
function _appName(identity) {
  if (identity && identity.kind === 'bundle') return 'Memda';
  const p = identity && typeof identity.path === 'string' ? identity.path : '';
  const base = p.split('/').filter(Boolean).pop() || '';
  return base || 'this app';
}

// The FIRST time this box's producer saw a given item id missing, so the card shows how long
// the permission has been off — never the 0 the renderer read as the 1970 epoch (~20793 days). Keyed
// by the service OBJECT (like `_refreshInFlight`) so a fresh fake per test starts fresh; the inner map
// is pruned to the ids emitted on this call, so an id that stops being asked is forgotten.
const _firstSeen = new WeakMap();

/** This id's first-sighting ms for `service`, stamped with `at` on the first call. */
function _firstSeenAt(service, id, at) {
  let perService = _firstSeen.get(service);
  if (!perService) { perService = new Map(); _firstSeen.set(service, perService); }
  if (!perService.has(id)) perService.set(id, at);
  return perService.get(id);
}

/** Drop ids `service` no longer emits this call, so the per-service map stays bounded. */
function _pruneFirstSeen(service, liveIds) {
  const perService = _firstSeen.get(service);
  if (!perService) return;
  for (const id of perService.keys()) if (!liveIds.has(id)) perService.delete(id);
}

/**
 * The body copy. A bundle identity keeps the registry's own `unlocks` prose uncut; a
 * PATH identity is a bare binary, so the copy names that binary and how to add it — the Memda-specific
 * `unlocks` copy would name the wrong program.
 */
function _detailFor(row, identity, appName, machineName) {
  const because = _neededBecause(row);
  const unlocks = _text(row && row.unlocks, UNLOCKS_MAX);
  // An Automation row that macOS has not asked about yet has NO switch to flip, so the
  // copy names the one action that creates the row (the consent dialog) instead of System Settings.
  const app = AUTOMATION_ROWS[_text(row && row.id, 120)];
  if (app) {
    if (row.status === 'not_determined') {
      // macOS has not created the row yet, so there is no switch to flip —
      // one plain sentence pair: what it unlocks, then the one action that creates the row.
      return `${because}${unlocks} Click Ask macOS on ${machineName}, then choose OK in the dialog on ${machineName}'s screen.`;
    }
    // A DENIED Automation row DID get its dialog; the switch exists under Automation › <app>, so the
    // copy names the exact row.
    return `${because}${unlocks} In System Settings › Privacy & Security › Automation › ${appName}, switch ${app} on.`;
  }
  const trailing = ` A person must switch it on in System Settings on ${machineName}, or a device-management profile can grant it.`;
  if (!identity || identity.kind === 'bundle') return `${because}${unlocks}${trailing}`;
  const label = _text(row.label, 120);
  const path = _text(identity.path, 400);
  const where = path ? ` (${path})` : '';
  const addSteps = path
    ? ` if it is not in the list, click +, press Cmd-Shift-G, paste ${path}, and choose Open.`
    : '';
  return `${because}${label} is off for ${appName}${where}, the program CTM runs as on ${machineName}. `
    + `In System Settings > Privacy & Security > ${label}, switch ${appName} on;${addSteps}${trailing}`;
}

/** The need kinds the row's own evidence names (stable ids; never the prose). */
function _needKindsOf(row) {
  if (!row || !Array.isArray(row.needs)) return [];
  return row.needs.map((need) => _text(need && need.kind, 60)).filter(Boolean);
}

/**
 * "Needed because: …" — the row's need evidence at the TOP of the card body, so the ask
 * names WHY it exists. Absent (not an empty sentence) when the row carries no evidence, so every
 * legacy row's copy is byte-for-byte unchanged.
 */
function _neededBecause(row) {
  if (!row || !Array.isArray(row.needs)) return '';
  const texts = row.needs.map((need) => _text(need && need.text, 400)).filter(Boolean);
  return texts.length ? `Needed because: ${texts.join(' ')} ` : '';
}

/**
 * The owner's per-Mac decline suppresses the ask ONLY while every CURRENT need kind was
 * already declined. A need kind the decline never saw is NEW EVIDENCE, so the ask returns.
 */
function _declinedSuppressed(row) {
  const entry = row && row.declined;
  if (!entry || typeof entry !== 'object') return false;
  const declined = new Set(Array.isArray(entry.needKinds) ? entry.needKinds.map((kind) => _text(kind, 60)).filter(Boolean) : []);
  return _needKindsOf(row).every((kind) => declined.has(kind));
}

/** A REQUIRED row that is still missing AND not declined for its current evidence. */
function _wanted(row) {
  return !!row && row.required === true && (row.status === 'denied' || row.status === 'not_determined')
    && !_declinedSuppressed(row);
}

// The ONE quiet sentence a declined row shows on the Machines card — no button, no ask.
// It lives HERE (server side) so the phone-loaded modules never carry the literal (phone-copy scan).
const PERMISSION_NOTE_TEXT = 'Messages history and network-drive sessions are not read on this Mac (no Full Disk Access)';

/**
 * The box's own `permissionNotes` — one entry per declined row whose permission is still
 * NOT granted (a granted row's note would be a lie). Rides the owner-ask payload to the hub, which the
 * desktop Machines card renders as one muted line. Never an ask: it carries no id/kind/actions.
 */
function permissionNotes({ service, machine }) {
  const last = service && typeof service.lastSnapshot === 'function' ? service.lastSnapshot() : null;
  const value = last && last.value ? last.value : null;
  if (!value || value.platform !== 'darwin') return [];
  const notes = [];
  for (const row of Array.isArray(value.rows) ? value.rows : []) {
    if (!row || !row.declined || row.status === 'granted') continue;
    notes.push({ machine: _text(machine, 160), rowId: _text(row.id, 120), text: PERMISSION_NOTE_TEXT });
  }
  return notes;
}

/**
 * Whether a PPPC profile can target this identity from `machine` — the value the
 * coordinator's sync job filters on. `buildPppcProfile` refuses an unstable/invalid identity and a row
 * with no TCC service; `machineSlug` throws on a machine id with no usable characters (a profile needs
 * a tenant-stable name), which reads as an invalid identity here.
 */
function _pppcFor(identity, rowId, machine) {
  try {
    const built = buildPppcProfile({ identity, rowIds: [rowId], machineSlug: machineSlug(machine) });
    if (built && built.ok === true) return 'eligible';
    const error = _text(built && built.error, 40);
    return error === 'no_grantable_rows' ? 'not_grantable' : (error || 'identity_invalid');
  } catch {
    return 'identity_invalid'; /* expected: a machine id with no slug characters cannot be targeted */
  }
}

// Refresh rule: at most ONE `service.snapshot({fresh:true})` per service in flight, however many reads
// (many hubs, the 30 s keepalive) ask for one. Keyed by the service object so a fresh fake per test is
// isolated; a module-level WeakSet is the "module- or closure-level" guard this rule names.
const _refreshInFlight = new WeakSet();

function _report(error) {
  // REPORT: a rejected refresh is logged once and the NEXT stale read retries; a throwing logger
  // must never turn into an unhandled rejection.
  try {
    console.warn(`[owner-asks] permission refresh failed: ${(error && error.message) || error}`);
  } catch { /* expected: a broken console must not break the refresh guard */ }
}

/**
 * A fresh probe that reads GRANTED is proof the
 * switch is on, so write it to the ledger NOW (no boot/restart needed). Guarded so a service without
 * the method (or one that throws) never turns a successful probe into a failure; a throw is reported.
 */
async function _recordVerifiedIfGranted(service, status) {
  if (status !== 'granted' || !service || typeof service.recordVerified !== 'function') return;
  try {
    await service.recordVerified();
  } catch (error) {
    _report(error);
  }
}

/**
 * Start ONE background refresh when the cached snapshot is missing or stale, then call `onRefreshed`.
 * Never awaited and never rethrows — a read is never gated on a probe.
 */
function _requestRefresh(service, onRefreshed) {
  if (!service || typeof service !== 'object' || typeof service.snapshot !== 'function') return;
  if (_refreshInFlight.has(service)) return;
  _refreshInFlight.add(service);
  const settle = () => { _refreshInFlight.delete(service); };
  Promise.resolve()
    .then(() => service.snapshot({ fresh: true }))
    .then(
      () => { if (typeof onRefreshed === 'function') onRefreshed(); },
      (error) => _report(error),
    )
    .then(settle, settle);
}

/**
 * The `permission` producer — one item per missing REQUIRED row, legacy array shape.
 *
 * @param {{ service: { lastSnapshot(): {value: object, ts: number}|null, snapshot(o: {fresh: boolean}): Promise<object> },
 *           machine: string, machineName: string, now?: () => number, onRefreshed?: () => void }} deps
 * @returns {Array<object>} the ask items (empty when there is no snapshot or the platform is not darwin)
 */
function permissionAsks({ service, machine, machineName, now = Date.now, onRefreshed = null }) {
  const at = now();
  const last = service && typeof service.lastSnapshot === 'function' ? service.lastSnapshot() : null;
  const ts = last && Number.isFinite(last.ts) ? last.ts : null;
  if (ts === null || at - ts >= PERMISSION_ASK_REFRESH_MS) _requestRefresh(service, onRefreshed);
  const value = last && last.value ? last.value : null;
  if (!value || value.platform !== 'darwin') return [];
  const identity = value.identity && typeof value.identity === 'object' ? value.identity : {};
  const fingerprint = _text(identity.fingerprint, 200);
  const appName = _appName(identity);
  const items = [];
  const live = new Set();
  for (const row of Array.isArray(value.rows) ? value.rows : []) {
    if (!_wanted(row)) continue;
    const rowId = _text(row.id, 120);
    const id = `permission:${rowId}:${fingerprint}`;
    live.add(id);
    const needKinds = _needKindsOf(row);
    // An Automation row macOS has not asked about yet can ONLY be answered
    // by raising the consent dialog, so "Ask macOS" is its main action and the dead "Open on" (a pane with
    // no switch to flip) is dropped; every other row keeps the three verbs it had.
    const automationApp = AUTOMATION_ROWS[rowId];
    const askable = !!automationApp && row.status === 'not_determined';
    items.push({
      id,
      kind: 'permission',
      machine,
      machineName,
      sessionId: '',
      sessionLabel: '',
      title: askable
        ? `Allow ${appName} to control ${automationApp} on ${machineName}`
        : `Turn on ${_text(row.label, 120)} for ${appName} on ${machineName}`,
      detail: _detailFor(row, identity, appName, machineName),
      createdAt: _firstSeenAt(service, id, at),
      expiresAt: null,
      dismissible: true,
      actions: askable ? ['request', 'check', 'dismiss'] : ['open', 'check', 'dismiss'],
      ref: {
        rowId,
        status: _text(row.status, 40),
        identityKind: _text(identity.kind, 40),
        identityPath: _text(identity.path, 400),
        clientId: _text(identity.clientId, 200),
        fingerprint,
        paneUrls: row.paneUrls,
        // Additive, read-only facts a coordinator MDM builds the PPPC profile from. The
        // host facts are absent off macOS, so these read ''/null there.
        designatedRequirement: _text(identity.designatedRequirement, 2000),
        tier: identity.tier, // 1|2|3|null
        hardwareUuid: _text(value.host?.hardwareUuid, 64),
        mdmEnrolled: value.host?.mdm?.enrolled ?? null,
        pppc: _pppcFor(identity, rowId, machine),
        // The CURRENT evidence kinds, so a hub that records the owner's decline for THIS
        // machine can store what the decline was made against (the target re-asks on NEW evidence,
        // ABSENT (not `[]`) when the row names none, so a legacy ref is byte-for-byte
        // unchanged (deep-equals the full ref).
        ...(needKinds.length ? { needKinds } : {}),
      },
    });
  }
  _pruneFirstSeen(service, live);
  return items;
}

// The ONE line every permission decision writes on the box that ran it. No
// session text and no paths, so it is privacy-safe; it answers the question "was the owner's Ask macOS
// click seen, and what did the helper return?". A throwing logger must never break a decision.
function _logDecide(logLine, { rowId, decision, state, helperStatus, error, ms }) {
  const line = `[owner-asks] permission decide row=${rowId || '-'} decision=${decision || '-'}`
    + ` state=${state || '-'} helper=${helperStatus || '-'} error=${error || '-'} ms=${Number.isFinite(ms) ? ms : 0}`;
  try {
    logLine(line);
  } catch { /* expected: a broken logger must not turn a decision into a throw */ }
}

/**
 * Build the `permission` decide branch. `permissionsService` may be the service itself or
 * a lazy getter (`() => S.permissionsService`), read per call so a boot that publishes the service later
 * still works. `markDirty` is the owning machine's outbox republish hook. `now`/`log` are the
 * seams: `now` stamps the elapsed ms on a request, `log` is the module's decision logger (default:
 * `console.warn`, the same sink `_report` uses).
 *
 * @param {{ permissionsService?: object|(() => object|null), markDirty?: () => void,
 *           now?: () => number, log?: (line: string) => void }} deps
 * @returns {(args: {item: object, decision: string}) => Promise<{status: number, payload: object}>}
 */
function createPermissionDecider({ permissionsService = null, markDirty = null, now = Date.now, log = null } = {}) {
  const serviceNow = () => (typeof permissionsService === 'function' ? permissionsService() : permissionsService);
  const logLine = typeof log === 'function'
    ? log
    : (line) => { try { console.warn(line); } catch { /* expected: a broken console must not break a decision */ } };
  return async function decidePermission({ item, decision }) {
    const started = now();
    const service = serviceNow();
    const ref = item && item.ref && typeof item.ref === 'object' ? item.ref : {};
    const rowId = _text(ref.rowId, 200);
    const machine = _text(item && item.machine, 160);
    const verb = _text(decision, 40);
    // Filled by the request branch from the helper's own answer; '-' in the log for every other verb.
    let helperStatus = '';
    const elapsedMs = () => Math.max(0, now() - started);

    const answer = await (async () => {
    // The owner's Dismiss of a permission ask records a per-Mac decline on the
    // owning box (never a per-browser hide), so the ask stops coming back and the machines card gains
    // its one quiet line. The decline is recorded on the SERVICE, then the owning machine republishes.
    if (decision === 'decline') {
      if (!service || typeof service.decline !== 'function') {
        return { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } };
      }
      let result = null;
      try {
        result = await service.decline(rowId);
      } catch (error) {
        _report(error);
        return { status: 502, payload: { ok: false, error: 'decline_failed' } };
      }
      if (!result || result.ok !== true) {
        return { status: 400, payload: { ok: false, error: _text(result && result.error, 60) || 'decline_failed' } };
      }
      if (typeof markDirty === 'function') markDirty();
      return { status: 200, payload: { ok: true, state: 'declined' } };
    }
    // "Ask macOS" runs the helper's
    // consent request on the box that OWNS the ask, so macOS creates the Automation row under THIS
    // build's identity, then re-probes. Valid for an Automation row only — the verb never reaches
    // an approval/access branch (lib/owner-asks-decide.js refuses it there), and any other row here is
    // refused not_decidable without calling anything.
    if (decision === 'request') {
      if (!AUTOMATION_ROWS[rowId] || !service || typeof service.request !== 'function') {
        return { status: 400, payload: { ok: false, error: 'not_decidable' } };
      }
      let requested = null;
      let requestedSnap = null;
      try {
        requested = await service.request(rowId);
        requestedSnap = await service.snapshot({ fresh: true });
      } catch (error) {
        _report(error);
        return { status: 502, payload: { ok: false, error: 'request_failed' } };
      }
      if (typeof markDirty === 'function') markDirty();
      helperStatus = _text(requested && requested.status, 40);
      const requestedRows = requestedSnap && Array.isArray(requestedSnap.rows) ? requestedSnap.rows : [];
      const requestedRow = requestedRows.find((r) => r && r.id === rowId);
      const requestedStatus = requestedRow ? _text(requestedRow.status, 40) : 'unknown';
      await _recordVerifiedIfGranted(service, requestedStatus);
      // The fresh PROBE is checked first (it alone proves a grant), then the helper's own
      // answer decides between the remaining exact states. Order, verbatim:
      //   probe granted → granted · probe denied → denied · helper app_not_running → app_not_running ·
      //   helper unavailable → unavailable · helper unknown (killed at 120 s) → no_answer ·
      //   helper denied/osstatus_* while the probe still reads not_determined → no_prompt · else still_missing.
      let state = 'still_missing';
      if (requestedStatus === 'granted') state = 'granted';
      else if (requestedStatus === 'denied') state = 'denied';
      else if (requested && requested.error === 'app_not_running') state = 'app_not_running';
      else if (helperStatus === 'unavailable') state = 'unavailable';
      else if (helperStatus === 'unknown') state = 'no_answer';
      else if ((helperStatus === 'denied' || helperStatus.startsWith('osstatus_')) && requestedStatus === 'not_determined') {
        state = 'no_prompt';
      }
      const payload = { ok: true, state, status: requestedStatus, helperStatus, ms: elapsedMs() };
      if (requested && typeof requested.error === 'string' && requested.error) payload.error = _text(requested.error, 80);
      return { status: 200, payload };
    }
    // allow/deny/choose are not decisions this kind has (dismiss is handled before the branch).
    if (decision !== 'open' && decision !== 'check') {
      return { status: 400, payload: { ok: false, error: 'not_decidable' } };
    }
    if (!service || typeof service.open !== 'function') {
      return { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } };
    }
    if (decision === 'open') {
      // The pane opens on the box that OWNS the ask; `fda` also reveals the app in Finder.
      let opened = [];
      try {
        const result = await service.open(rowId);
        opened = result && Array.isArray(result.opened) ? result.opened : [];
        if (rowId === 'fda' && typeof service.reveal === 'function') await service.reveal('fda');
        if (!result || result.ok !== true) return { status: 502, payload: { ok: false, error: 'open_failed' } };
      } catch (error) {
        _report(error);
        return { status: 502, payload: { ok: false, error: 'open_failed' } };
      }
      return { status: 200, payload: { ok: true, state: 'opened', opened, machine } };
    }
    // Verification IS a fresh probe on the owning box, then a republish so every hub re-reads.
    let snap = null;
    try {
      snap = await service.snapshot({ fresh: true });
    } catch (error) {
      _report(error);
      return { status: 502, payload: { ok: false, error: 'check_failed' } };
    }
    if (typeof markDirty === 'function') markDirty();
    const rows = snap && Array.isArray(snap.rows) ? snap.rows : [];
    const row = rows.find((r) => r && r.id === rowId);
    const status = row ? _text(row.status, 40) : 'unknown';
    await _recordVerifiedIfGranted(service, status);
    return { status: 200, payload: { ok: true, state: status === 'granted' ? 'granted' : 'still_missing', status } };
    })();

    // Exactly ONE log line per permission decision — request/open/check/decline only (a verb this
    // kind does not have is a refusal, not a decision, and writes nothing).
    if (verb === 'request' || verb === 'open' || verb === 'check' || verb === 'decline') {
      const payload = answer && answer.payload && typeof answer.payload === 'object' ? answer.payload : {};
      _logDecide(logLine, {
        rowId,
        decision: verb,
        state: _text(payload.state, 40),
        helperStatus,
        error: _text(payload.error, 80),
        ms: Number.isFinite(payload.ms) ? payload.ms : elapsedMs(),
      });
    }
    return answer;
  };
}

/**
 * The HUB's answer to `decision:'decline'` for a REMOTE machine's permission
 * ask. The owner's "no" is recorded ONCE in the pool-config register the hub sweeps to every member
 * (`permissions.declined`, keyed by machine id), so the decline holds on that Mac after any restart and
 * NO per-decision call is made to it — the whole point: the member may be offline or asleep.
 *
 * `record` is the writer seam (`lib/owner-asks-decide-deps.js#recordSyncedDecline`), which does the
 * read-modify-write of the register and answers `{ok:true}` (or `{ok:false, error}`). A missing seam is
 * "not wired" → 503, exactly like the local branch's absent service.
 *
 * @param {{machine: string, id: string, reason?: string, record?: Function|null}} args
 * @returns {Promise<{status: number, payload: object}>}
 */
async function remoteDeclineAnswer({ machine, id, reason = '', record = null }) {
  const rowId = rowIdOfPermissionAsk(id);
  if (!rowId) return { status: 400, payload: { ok: false, error: 'invalid_decision' } };
  if (typeof record !== 'function') return { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } };
  let result = null;
  try {
    result = await record({ machine: _text(machine, 160), row: rowId, reason: _text(reason, DECLINE_REASON_MAX) });
  } catch (error) {
    _report(error);
    return { status: 502, payload: { ok: false, error: 'decline_failed' } };
  }
  if (!result || result.ok !== true) {
    return { status: 400, payload: { ok: false, error: _text(result && result.error, 60) || 'decline_failed' } };
  }
  return { status: 200, payload: { ok: true, state: 'declined', machine: _text(machine, 160) } };
}

module.exports = {
  PERMISSION_ASK_REFRESH_MS,
  PERMISSION_NOTE_TEXT,
  DECLINE_REASON_MAX,
  AUTOMATION_ROWS,
  isPermissionAskId,
  rowIdOfPermissionAsk,
  remoteDeclineAnswer,
  permissionAsks,
  permissionNotes,
  createPermissionDecider,
};
