// public/js/machine-remote-asks.js
//
// A grant lives where the call is CHECKED, and the gate decides on the SERVING machine. Yet
// every Allow on the Machines page, the session-toolbar banner and the phone posted
// /api/hub-bridge/grants to the page's OWN CTM — a store the serving machine never reads. An ask
// raised on a remote machine R therefore has exactly ONE correct answer: the route the need-you inbox
// already uses, POST /api/owner-asks/decide {id:'access:'+pendingId, machine:R}, which forwards the
// owner's answer to R with the owner assertion (lib/owner-asks-decide.js `_forwardToMachine`).
//
// This file is that rule, in one copy, DOM-free and dependency-free:
//
//   * `hubBridgeRemoteDecideBody(ask, choice)` — the request body, exactly the shape the inbox
//     posts (`{machine, id, decision}` plus the optional `ttlSec`/`always` the route itself reads);
//   * `remoteAsksFor(machineId, asks)` — a machine's OWN asks out of the merged owner-ask view
//     (GET /api/owner-asks), which is already the owner-wide list;
//   * `remoteAsksSectionHtml(machineName, rows, esc)` — the "Waiting on <machine>" rows, each Allow /
//     Deny carrying the ask's id and the machine that checks it.
//
// Adds the ONE send of that
// call — `remoteAskAnswerSend`: the same request, sent once, so an ask answered on a relay origin
// cannot dead-end on a retry loop.
//
// Classic script (no module system, no bundler), loaded by public/index.html IMMEDIATELY AFTER
// public/js/machine-pool-shared.js, which resolves it lazily at call time (so no load-order accident
// can hide the rule) via the `MachineRemoteAsks` global published at the tail. No DOM, no timer, no
// clock read: the caller owns the click, injects the fetch (`remoteAskAnswerSend`) and its escaper, and
// the request is sent exactly once.

/** The ONE route that reaches the machine that checks the ask (lib/api/owner-asks.js). */
var REMOTE_ASK_DECIDE_PATH = '/api/owner-asks/decide';
/** An access ask's id, as the merged view writes it: 'access:' + the serving machine's pending id. */
var REMOTE_ASK_ID_PREFIX = 'access:';

/**
 * The ask's pending id: the owner-ask row's own `id` (`access:<pendingId>`) or the `pendingId` its
 * `ref` carries — the caller path is the same row seen from the other end (lib/owner-asks.js).
 */
function remoteAskPendingId(ask) {
  var row = ask && typeof ask === 'object' ? ask : {};
  var ref = row.ref && typeof row.ref === 'object' ? row.ref : {};
  var pendingId = String(ref.pendingId || row.pendingId || '').trim();
  if (pendingId) return pendingId;
  var id = String(row.id || '').trim();
  return id.indexOf(REMOTE_ASK_ID_PREFIX) === 0 ? id.slice(REMOTE_ASK_ID_PREFIX.length) : id;
}

/**
 * The machine an ask is CHECKED on — its SERVING machine, i.e. the box whose gate refused the call and
 * whose store holds the pending row (lib/hub-bridge.js `_decide`). The merged owner-ask row names it
 * `machine`; a row that names none is not an ask row at all (it is this box's own pending row, whose
 * `machineId` is the CALLER — never read as a serving machine here).
 */
function remoteAskMachine(ask) {
  var row = ask && typeof ask === 'object' ? ask : {};
  var ref = row.ref && typeof row.ref === 'object' ? row.ref : {};
  return String(row.servingMachine || row.machine || ref.servingMachine || '').trim();
}

/** The head's own words for a machine: the row's name, else the caller's, else the id. */
function remoteAskMachineName(ask, fallback) {
  var row = ask && typeof ask === 'object' ? ask : {};
  var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
  return String(row.machineName || '').trim()
    || String(fallback == null ? '' : fallback).trim()
    || (lib ? lib.nameOf({ instanceId: remoteAskMachine(row) }, lib.ANOTHER) : 'that machine');
}

/** Is this row an ASK row (the merged owner-ask view's), rather than one of this box's pending rows? */
function isOwnerAskRow(ask) {
  var row = ask && typeof ask === 'object' ? ask : {};
  if (String(row.kind || '').trim() === 'access') return true;
  var ref = row.ref && typeof row.ref === 'object' ? row.ref : null;
  return !!(ref && ref.pendingId);
}

/**
 * Is this ask checked on a machine other than `selfId` (the page's own CTM)? Only an ASK row can
 * be remote — the grant store's own `pending` rows were recorded by the box serving this page, so their
 * answer belongs on /api/hub-bridge/grants exactly as it always did. An unknown `selfId` cannot
 * rule an ask local, so asking "is this remote?" without one answers for any row that names a machine.
 */
function isRemoteAsk(ask, selfId) {
  if (!isOwnerAskRow(ask)) return false;
  var machine = remoteAskMachine(ask);
  if (!machine) return false;
  var self = String(selfId == null ? '' : selfId).trim();
  return self ? machine !== self : true;
}

/**
 * The `choice`, for the two answers a remote ask may carry: the ask's own session, for an hour (the
 * narrowest grant, and the server's own default), or until revoked. A machine-scope answer ('*') is
 * deliberately NOT reachable here: the decide route answers the ask's own ref — the caller machine and
 * session it was raised for — and no client may re-type that principal.
 */
function hubBridgeRemoteChoice(key) {
  var k = String(key == null ? '' : key).trim();
  if (k === 'session-always' || k === 'machine-always') return { decision: 'allow', always: true };
  return { decision: 'allow' };
}

/**
 * The ONE decide body for an ask — `{id: 'access:' + pendingId, machine: <serving>, decision}`
 * plus the two optional fields the route reads for an allow (`ttlSec`, `always`; lib/owner-asks-decide.js
 * `validateDecideBody`). `choice` is either that literal object or one of the grant-card keys, which
 * `hubBridgeRemoteChoice` maps. Never a grant-store body: it names no tier, no caller session and no
 * machineId, so it cannot be mistaken for one.
 */
function hubBridgeRemoteDecideBody(ask, choice) {
  var c = typeof choice === 'string' ? hubBridgeRemoteChoice(choice)
    : (choice && typeof choice === 'object' ? choice : {});
  var decision = String(c.decision || '').trim().toLowerCase() === 'deny' ? 'deny' : 'allow';
  var body = {
    id: REMOTE_ASK_ID_PREFIX + remoteAskPendingId(ask),
    machine: remoteAskMachine(ask),
    decision: decision,
  };
  if (decision === 'allow') {
    if (c.always === true) body.always = true;
    else if (c.ttlSec !== undefined && c.ttlSec !== null && Number(c.ttlSec) > 0) body.ttlSec = Number(c.ttlSec);
  }
  return body;
}

/**
 * The `[path, init]` that answers an ask where it is checked, or `null` when the ask is not a
 * remote ask row — the ONE decision point every surface shares (the Machines page's Allow/Deny, the
 * session-toolbar banner, the phone card): reach the row through this and no surface can build a
 * grant-store POST for a machine that is not its own.
 */
function remoteAskAnswerCall(ask, selfId, choice) {
  if (!isRemoteAsk(ask, selfId)) return null;
  return [REMOTE_ASK_DECIDE_PATH, { method: 'POST', body: hubBridgeRemoteDecideBody(ask, choice) }];
}

/**
 * The send of the call above — `remoteAskAnswerCall`'s `[path, init]`, as the one
 * request every desktop surface can run without rebuilding it: JSON headers and the body the rule
 * built. `null` for a row that is not a remote ask row (the caller keeps its own route).
 *
 * Step-up challenge retry removed: the request is sent once.
 */
function remoteAskAnswerSend(fetchImpl, ask, selfId, choice) {
  var call = remoteAskAnswerCall(ask, selfId, choice);
  if (!call || typeof fetchImpl !== 'function') return Promise.resolve(null);
  var body = JSON.stringify(call[1].body);
  return fetchImpl(call[0], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body,
  });
}

/**
 * The asks a card may show — the rows the merged owner-ask view says are WAITING ON this machine
 * (`kind:'access'` and `machine === machineId`). A non-array (a bare realm, a failed read) is no asks.
 */
function remoteAsksFor(machineId, asks) {
  var id = String(machineId == null ? '' : machineId).trim();
  if (!id || !Array.isArray(asks)) return [];
  return asks.filter(function (row) {
    return !!row && String(row.kind || '').trim() === 'access' && remoteAskMachine(row) === id;
  });
}

/**
 * The row of `rows` with this id — an ask row is addressed by its `access:<pendingId>` id, and every
 * surface's own hook carries exactly that id; the bare pending id is accepted too so one lookup serves
 * every caller. `''`/missing is "no row", never "the first row".
 */
function remoteAskRow(rows, id) {
  var key = String(id == null ? '' : id).trim();
  if (!key || !Array.isArray(rows)) return null;
  var wanted = key.indexOf(REMOTE_ASK_ID_PREFIX) === 0 ? key : REMOTE_ASK_ID_PREFIX + key;
  for (var i = 0; i < rows.length; i += 1) {
    if (String((rows[i] && rows[i].id) || '').trim() === wanted) return rows[i];
  }
  return null;
}

/** The caller's escaper, or the same four-character escape this family's presenters use. */
function remoteAskEsc(esc) {
  if (typeof esc === 'function') return esc;
  return function (value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  };
}

/**
 * ONE ask row — what is waiting, and the two answers that reach the machine waiting for it.
 * Both buttons carry the ask's id and its serving machine (`data-owner-ask-id`,
 * `data-owner-ask-machine`) AND the page's own `data-hub-bridge`/`data-pending-id` hooks, so the
 * surfaces' existing delegated listener answers them without a second wiring path; the id resolves back
 * to this same row (missing asks are refused, never silently answered).
 */
function remoteAskRowHtml(row, esc) {
  var e = remoteAskEsc(esc);
  var r = row || {};
  var id = String(r.id || '').trim() || (REMOTE_ASK_ID_PREFIX + remoteAskPendingId(r));
  var machine = remoteAskMachine(r);
  var title = String(r.title || '').trim() || String(r.sessionLabel || '').trim() || id;
  var marks = ' data-owner-ask-id="' + e(id) + '" data-owner-ask-machine="' + e(machine) + '"';
  return '<div class="hub-bridge-remote-ask" data-owner-ask-row="' + e(id) + '"' + marks + '>'
    + '<span class="hub-bridge-remote-ask-title">' + e(title) + '</span>'
    + '<button type="button" class="hub-bridge-remote-ask-btn hub-bridge-remote-ask-allow"'
    + ' data-hub-bridge="allow" data-grant="session-hour" data-pending-id="' + e(id) + '"' + marks + '>Allow</button>'
    + '<button type="button" class="hub-bridge-remote-ask-btn"'
    + ' data-hub-bridge="deny" data-pending-id="' + e(id) + '"' + marks + '>Deny</button>'
    + '</div>';
}

/**
 * The machine card's "Waiting on <machine>" section — that machine's asks from the merged
 * owner-ask view, each answered through the decide body above. '' for an empty list, so a card with
 * nothing waiting is byte-identical to the markup before this section existed.
 */
function remoteAsksSectionHtml(machineName, rows, esc) {
  var e = remoteAskEsc(esc);
  var list = (Array.isArray(rows) ? rows : []).filter(function (row) { return !!row; });
  if (!list.length) return '';
  var name = String(machineName == null ? '' : machineName).trim() || remoteAskMachineName(list[0]);
  var machine = remoteAskMachine(list[0]);
  return '<div class="hub-bridge-remote-asks"' + (machine ? ' data-remote-asks-machine="' + e(machine) + '"' : '') + '>'
    + '<div class="hub-bridge-remote-asks-head">Waiting on <b>' + e(name) + '</b></div>'
    + list.map(function (row) { return remoteAskRowHtml(row, e); }).join('')
    + '</div>';
}

// Publish the ONE namespace global the page reads (public/index.html loads this file immediately after
// public/js/machine-pool-shared.js). Node callers get the same surface: the module exports below are
// the very functions above, so a require() and a classic-script global can never drift apart.
(function publishMachineRemoteAsks(root) {
  var api = {
    REMOTE_ASK_DECIDE_PATH: REMOTE_ASK_DECIDE_PATH,
    REMOTE_ASK_ID_PREFIX: REMOTE_ASK_ID_PREFIX,
    remoteAskPendingId: remoteAskPendingId,
    remoteAskMachine: remoteAskMachine,
    remoteAskMachineName: remoteAskMachineName,
    isOwnerAskRow: isOwnerAskRow,
    isRemoteAsk: isRemoteAsk,
    hubBridgeRemoteChoice: hubBridgeRemoteChoice,
    hubBridgeRemoteDecideBody: hubBridgeRemoteDecideBody,
    remoteAskAnswerCall: remoteAskAnswerCall,
    remoteAskAnswerSend: remoteAskAnswerSend,
    remoteAskRow: remoteAskRow,
    remoteAsksFor: remoteAsksFor,
    remoteAskRowHtml: remoteAskRowHtml,
    remoteAsksSectionHtml: remoteAsksSectionHtml,
  };
  if (root) root.MachineRemoteAsks = api;
})(typeof globalThis === 'object' && globalThis ? globalThis : null);

if (typeof module === 'object' && module.exports) {
  module.exports = {
    REMOTE_ASK_DECIDE_PATH: REMOTE_ASK_DECIDE_PATH,
    REMOTE_ASK_ID_PREFIX: REMOTE_ASK_ID_PREFIX,
    remoteAskPendingId: remoteAskPendingId,
    remoteAskMachine: remoteAskMachine,
    remoteAskMachineName: remoteAskMachineName,
    isOwnerAskRow: isOwnerAskRow,
    isRemoteAsk: isRemoteAsk,
    hubBridgeRemoteChoice: hubBridgeRemoteChoice,
    hubBridgeRemoteDecideBody: hubBridgeRemoteDecideBody,
    remoteAskAnswerCall: remoteAskAnswerCall,
    remoteAskAnswerSend: remoteAskAnswerSend,
    remoteAskRow: remoteAskRow,
    remoteAsksFor: remoteAsksFor,
    remoteAskRowHtml: remoteAskRowHtml,
    remoteAsksSectionHtml: remoteAsksSectionHtml,
  };
}
