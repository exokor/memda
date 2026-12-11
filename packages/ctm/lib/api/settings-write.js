'use strict';

// The WHOLE PUT /api/settings implementation, moved out of api-prompts.js (semantic ownership: a
// settings route belongs with the settings writer, not the prompts monolith) after a merge composed
// two independent additions to api-prompts.js on top of the file-size ceiling.
//
// Pure dependency injection — this module requires nothing back but the ONE declarative key policy
// (lib/settings-key-policy.js, a constant module with no state) and holds no module-level state or
// db init. api-prompts.js keeps the thin `handlePutSettings` wrapper that passes its CURRENT module
// values on every call, so the `setUiPrefsBroadcaster` slot server/init/09.js wires at startup still
// takes effect on the next request. Behavior is byte-preserving apart from that binding: the
// sequential awaited writes, the `backup_dir` persist:false + follow-up setSetting order, the
// UI-changed-keys filter, the originator exclusion, the AWAITED capture, the named 202 partial, the
// report-and-continue broadcast catch, and the sqlite_busy 202 payload.
//
// The request body is no longer a
// free-form map. EVERY key is classified BEFORE anything is written; an unknown key is 400
// `setting_key_not_allowed` and an executable/trust-bearing key is 400 `setting_key_admin_only`
// (those move to PUT /api/admin/settings/:key, lib/api/admin-settings.js). A refusal writes nothing —
// not even the keys that would have been allowed.
const { classifySettingKey } = require('../settings-key-policy');

// The ONE ordinary key whose VALUE is typed, so a bad value is refused 400
// instead of being stored and read back later as "no suggestion". `program_lane_suggestion` is the
// CTM-wide lane suggestion (lib/program/lane-create.js#laneSuggestionOf): an integer 1..999, or null to
// clear it — never a string, a float, 0 (which would refuse every lane) or 1000 (past the resolver's own
// sanity bound). Every other allowed key keeps its historical free-form value.
// `nullable: true` is the one clear semantics a typed key can carry: `null` means "no value set", which
// the readers already treat as "fall through to the next source" (lib/program/lane-create.js
// #readLaneSuggestionSetting returns null -> the resolver answers 16). The Settings card's empty field
// saves null, so clearing a value is a write, not a deletion the caller has to guess at.
const INTEGER_SETTING_KEYS = Object.freeze({
  program_lane_suggestion: { min: 1, max: 999, nullable: true },
});

// The explicit ssh-agent socket
// `POST /api/machines/ssh-add` uses (lib/api/machines/parts/02-handle-machine.js -> lib/ssh-agent-socket.js).
// A STRING path; an EMPTY STRING means unset (discovery continues). `nullable: true` gives the card a
// real "clear" — the empty field saves null, so clearing is a write, not a deletion the caller guesses at.
// Every other allowed key keeps its historical free-form value.
const STRING_SETTING_KEYS = Object.freeze({
  'machines.sshAgentSocket': { nullable: true },
});

/** The 400 payload for a typed key, or null when the value is acceptable for that key. */
function valueRefusal(key, value) {
  const rule = INTEGER_SETTING_KEYS[key];
  if (!rule) return stringRefusal(key, value);
  if (value === null) return rule.nullable === true ? null : {
    ok: false, code: 'setting_value_invalid', key,
    message: `${key} must be an integer ${rule.min}..${rule.max}.`,
    expected: { type: 'integer', min: rule.min, max: rule.max },
  };
  if (typeof value === 'number' && Number.isInteger(value) && value >= rule.min && value <= rule.max) return null;
  return {
    ok: false,
    code: 'setting_value_invalid',
    key,
    message: `${key} must be an integer ${rule.min}..${rule.max}.`,
    expected: { type: 'integer', min: rule.min, max: rule.max },
  };
}

/** The 400 payload for a STRING-typed key (or null). Non-string, non-null is refused. */
function stringRefusal(key, value) {
  const rule = STRING_SETTING_KEYS[key];
  if (!rule) return null;
  if (value === null) return rule.nullable === true ? null : {
    ok: false, code: 'setting_value_invalid', key,
    message: `${key} must be a string.`,
    expected: { type: 'string' },
  };
  if (typeof value === 'string') return null;
  return {
    ok: false, code: 'setting_value_invalid', key,
    message: `${key} must be a string (a socket path, or empty for auto-discovery).`,
    expected: { type: 'string' },
  };
}

// Instrumentation: `ui_active_pin_order` (the pinned section's order) has no writer in this
// process but this generic PUT, and the settings row is upserted in place, so a position change left no
// trace anywhere -- the pinned order drifting down was unprovable after the fact. One line names how
// many entries the write carried and which ids changed index, so the next report has a server-side
// witness. READ-ONLY, best-effort and never throws: the write must land whatever the logging does.
//
// The prior value is read through `deps.readPriorSetting` -- the request-safe reader the server wrapper
// supplies (the in-memory control snapshot). It must NOT be read off the main DB handle: a PUT is
// answered inside a request zone, where lib/main-db-census.js refuses a main-thread read
// (`CTM_MAIN_DB_REQUEST_FORBIDDEN`), so the earlier `db.getSetting` here never produced a line in a
// running CTM. The `db` fallback below is only for callers outside a request zone (tests, workers).
const PIN_ORDER_KEY = 'ui_active_pin_order';
const PIN_ORDER_MOVED_MAX = 5;

/** The ids an `active_pin_order` value names, in order, de-duplicated. A malformed stored value reads
 *  as "no order". Never throws. */
function pinOrderIds(value) {
  let parsed = value;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch (e) { return []; } // expected: a non-JSON stored value is "no previous order", not a write failure
  }
  if (!Array.isArray(parsed)) return [];
  const out = [];
  for (const id of parsed) {
    if (typeof id === 'string' && id.length > 0 && !out.includes(id)) out.push(id);
  }
  return out;
}

/** `[pin-order] write n=<len> moved=<id:old->new,…>` -- the ids whose index changed, capped at
 *  `PIN_ORDER_MOVED_MAX`; an id the previous order did not hold reads `new`. Pure. */
function describePinOrderWrite(previous, value) {
  const before = pinOrderIds(previous);
  const after = pinOrderIds(value);
  const moved = [];
  for (let i = 0; i < after.length && moved.length < PIN_ORDER_MOVED_MAX; i += 1) {
    const at = before.indexOf(after[i]);
    if (at !== i) moved.push(`${after[i]}:${at < 0 ? 'new' : at}->${i}`);
  }
  return `[pin-order] write n=${after.length} moved=${moved.join(',')}`;
}

/** The prior `ui_active_pin_order`, read the way a request handler may: through the injected
 *  request-safe reader (the server wrapper passes the in-memory control snapshot, never the
 *  request-guarded main DB handle) when present, else the db handle for callers outside a request zone
 *  (tests, workers). Throws -- with a `.code` -- when neither is available or the reader itself fails,
 *  so the caller can log the failure instead of swallowing it. */
async function readPriorPinOrder(deps) {
  if (deps && typeof deps.readPriorSetting === 'function') return deps.readPriorSetting(PIN_ORDER_KEY);
  const db = deps && deps.db;
  if (db && typeof db.getSetting === 'function') return db.getSetting(PIN_ORDER_KEY);
  throw Object.assign(new Error('no request-safe settings reader'), { code: 'no_reader' });
}

/** One line per write. `moved=` names the ids whose index changed (capped); a prior value that could
 *  not be read -- a guarded main-DB read, a reader that threw -- still prints, as
 *  `moved=? (prior unreadable: <code>)`, so a write is never invisible. Never throws. */
async function logPinOrderWrite(deps, value) {
  const n = pinOrderIds(value).length;
  let previous;
  try {
    previous = await readPriorPinOrder(deps);
  } catch (e) {
    const code = (e && (e.code || e.name)) || 'unknown';
    console.log(`[pin-order] write n=${n} moved=? (prior unreadable: ${code})`);
    return;
  }
  console.log(describePinOrderWrite(previous, value));
}

async function handlePutSettings(req, res, deps) {
  const {
    db,
    readBody,
    withSqliteBusyRetry,
    jsonResponse,
    broadcastUiPrefs,
    reportRouteError,
    classifySqliteError,
    routeError,
  } = deps;
  try {
    const data = await readBody(req);
    // Object.entries() is called ONCE, up front: the same list is validated and then written, so a
    // key can never be written on a later iteration than the one that validated it. A null/undefined
    // body throws here exactly as it did before this change.
    const entries = Object.entries(data);
    for (const [k, v] of entries) {
      const verdict = classifySettingKey(k);
      if (verdict === 'unknown') {
        return jsonResponse(res, 400, { ok: false, code: 'setting_key_not_allowed', key: k });
      }
      if (verdict === 'admin') {
        return jsonResponse(res, 400, { ok: false, code: 'setting_key_admin_only', key: k });
      }
      // The typed ordinary keys. Refused BEFORE the write loop, like the two verdicts above, so a
      // body with one bad value writes nothing at all (`program_lane_suggestion: 0` must not land).
      const refusal = valueRefusal(k, v);
      if (refusal) return jsonResponse(res, 400, refusal);
    }
    const changedKeys = await withSqliteBusyRetry(async () => {
      const keys = [];
      for (const [k, v] of entries) {
        if (k === 'backup_dir' && typeof db.setBackupDir === 'function') {
          db.setBackupDir(v, { persist: false });
          await db.setSetting('backup_dir', v || '');
        } else {
          // Read the previously stored order BEFORE the write, through the request-safe reader, so
          // the log can name what moved without a guarded main-DB read.
          if (k === PIN_ORDER_KEY) await logPinOrderWrite(deps, v);
          await db.setSetting(k, v);
        }
        keys.push(k);
      }
      return keys;
    });
    // Broadcast ui_* changes so other open browsers can sync without a reload.
    // The originating browser sends X-CTM-Client-Id; we exclude it from the
    // broadcast to avoid self-echo and double-render.
    const uiKeys = changedKeys.filter(k => k.startsWith('ui_'));
    if (uiKeys.length && broadcastUiPrefs) {
      const originatorId = (req.headers['x-ctm-client-id'] || '').toString();
      try {
        // A `ui_tab_order` save also persists the local saved-tab owner hints, so this is
        // awaited — and a refused capture is reported as a partial write, never a silent success.
        const broadcast = await broadcastUiPrefs(uiKeys, originatorId);
        if (broadcast && broadcast.remoteTabHints && broadcast.remoteTabHints.ok === false) {
          return jsonResponse(res, 202, { ok: true, partial: true, code: broadcast.remoteTabHints.code });
        }
      } catch (e) {
        reportRouteError('PUT /api/settings:broadcast', e);
      }
    }
    jsonResponse(res, 200, { ok: true });
  } catch (e) {
    if (classifySqliteError(e) === 'sqlite_busy') {
      return routeError(res, 'PUT /api/settings', e, {
        status: 202,
        payload: { ok: false, busy: true },
      });
    }
    routeError(res, 'PUT /api/settings', e);
  }
}

module.exports = { handlePutSettings, INTEGER_SETTING_KEYS, STRING_SETTING_KEYS, valueRefusal };
