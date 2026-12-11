'use strict';
const S = require('../state');
const selfHub = require('./01-self-hub');
// The one managed-tunnel predicate (lib/canonical-origin.js) — the registry already refuses
// such a URL; this route names the refusal with its documented status/body.
const { MACHINE_URL_PHONE_INGRESS } = require('../../../canonical-origin');
// The attempt-id shape the GET route validates with, from the ONE module that owns it.
const { ATTEMPT_ID_RE } = require('../../../machine-pair-attempts');
// The member-key LAN re-pin proof and the in-memory not-proven state shared with the probe
// sweep, plus the registry state bag that carries the composition root's late-bound proof verifier
// (lib/hub-bridge-peer.js:723) — exactly as the probe reads it.
const lanRepin = require('../../../machine-lan-repin');
const machineRegistryState = require('../../../machine-registry/state');
// The ONE dial ordering. `_callBox` carries THIS hub's pool bearer, so it takes
// the bearer list.
const { bearerDialCandidates } = require('../../../member-dial-candidates');



async function handleMachinesCreate(req, res) {
  let body = {};
  try {
    body = await S._deps.readJsonRequestBody(req);
  } catch {
    return selfHub._send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const result = await S._deps.registry.registerMachine({
    url: body && (body.url || body.baseUrl || body.base_url),
    displayName: body && (body.displayName || body.display_name || body.name),
    memdaUrl: body && (body.memdaUrl || body.memda_url),
  }, {
    db: S._deps.db,
    // The hub's peer credential on the identity probe, so a box behind a relay or tunnel answers.
    // The builder is PER TARGET, but the box's instance id is not known until the probe
    // answers — and is precisely the rule that a dial naming no target can never be a
    // pool MEMBER, so it takes the env bearer. `forceEnv` states that here instead of leaving the
    // reader to derive it from the absent target: once this hub has a pool, the no-target rule would
    // otherwise be where the pool secret leaked to a never-joined box, whose 401 is
    // `machine_unreachable` for an add-by-URL that used to work.
    peerHeadersFor: () => require('../../../remote-machine-create').buildPeerControlHeaders(process.env, { forceEnv: true }) || {},
  });
  if (!result.ok) {
    // A managed tunnel host is a phone ingress, not a peer carrier. with EXACTLY the
    // documented body (no `detail`): the caller's URL is wrong, not the box's answer.
    if (result.code === MACHINE_URL_PHONE_INGRESS) {
      return selfHub._send(res, 400, { ok: false, error: MACHINE_URL_PHONE_INGRESS });
    }
    // machine_unreachable / machine_identity_mismatch / machine_manifest_invalid / machine_url_required
    const status = result.code === 'machine_identity_mismatch' ? 409 : 502;
    return selfHub._send(res, status, { ok: false, error: result.code, detail: result.error || '' });
  }
  return selfHub._send(res, 200, { ok: true, machine: result.machine });
}

/* ------------------------------------------------------------------------------------------------
 * The MEMBER side of pairing and machine removal. The handler BODIES now live
 * in lib/api/machine-directory-pairing.js — lib/api/machines.js was the largest handler file in
 * the project; these wrappers keep this cluster's registration and exports byte-compatible.
 * ---------------------------------------------------------------------------------------------- */

/** Join a pool by redeeming the box's code (lib/api/machine-directory-pairing.js). */
function handleMachinesPair(req, res) {
  return S.machineDirectoryPairing.handleMachinesPair(req, res);
}

/** The LAN-neighbourhood READ — what this hub can hear advertising nearby. */
function handleMachinesNearby(req, res) {
  return S.machineDirectoryPairing.handleMachinesNearby(req, res);
}

/** Unregister a machine (lib/api/machine-directory-pairing.js). */
function handleMachineRemove(req, res, url, params) {
  return S.machineDirectoryPairing.handleMachineRemove(req, res, url, params);
}

/**
 * `POST /api/machines/:id/lan-repin` — the owner "Re-verify" action. It
 * re-runs on demand for a row whose pinned LAN dial last met a DIFFERENT leaf, and reports the
 * proof verdict. Owner-only: the auth row is the SAME `admin + step-up remote` tuple as
 * `POST /api/machines/:id/remove`, so a pool bearer / machine principal (which holds only the
 * peer-control scope) is refused at the wall — there is deliberately no "trust anyway" path.
 *
 * The row must hold the last mismatch state
 * without it there is nothing to prove and the answer is 409 `lan_key_not_changed`.
 */
async function handleMachineLanRepin(req, res, url, params) {
  const instanceId = String((params && params[0]) || '');
  const row = _machineRow(instanceId);
  if (!row) return selfHub._send(res, 404, { ok: false, code: 'machine_not_found' });
  const mismatch = lanRepin.lanKeyProbeStateFor(instanceId);
  // Only a row whose LAST probe really met a different LAN leaf can be re-verified. A known row
  // with no such state (or one already proven) is 409, never a silent no-op.
  if (!mismatch || !mismatch.url || !mismatch.presentedSpki
    || (mismatch.lanKeyState !== 'changed' && mismatch.lanKeyState !== 'unproven')) {
    return selfHub._send(res, 409, { ok: false, code: 'lan_key_not_changed' });
  }
  const registry = require('../../../machine-registry');
  const injected = (S._deps && S._deps.lanProof) || {};
  const verdict = await lanRepin.repinLanKeyByProof(row, {
    url: mismatch.url,
    presentedSpki: mismatch.presentedSpki,
    // the RAW stored row url a pin-only write must re-state (never a loopback-egress overlay).
    persistedUrl: String(row.url || ''),
    now: Date.now(),
    force: true, // the owner act ignores the sweep's 60 s throttle (it still stamps the attempt)
  }, {
    db: S._deps && S._deps.db,
    // the SAME owner-side writer + notifier the probe sweep uses (the registry state bag carries the
    // dispatcher; `noteRegistryChanged` is a plain module export beside it).
    dispatchOwnerMutation: machineRegistryState.dispatchOwnerMutation,
    noteRegistryChanged: registry.noteRegistryChanged,
    verifyLanKeyProof: typeof injected.verifyLanKeyProof === 'function' ? injected.verifyLanKeyProof : machineRegistryState.verifyLanKeyProof,
    fetchLanKeyProof: injected.fetchLanKeyProof,
    isLanHost: injected.isLanHost,
  });
  // Reflect the verdict on the in-memory state so the refreshed card reads 'repinned'/'unproven'.
  if (verdict) lanRepin.noteLanKeyProof(instanceId, verdict);
  if (verdict === 'repinned') return selfHub._send(res, 200, { ok: true, spki: mismatch.presentedSpki });
  if (verdict === 'no_member_key') return selfHub._send(res, 409, { ok: false, code: 'lan_key_proof_no_member_key' });
  if (verdict) return selfHub._send(res, 409, { ok: false, code: verdict });
  // '' — nothing to prove (no verifier bound, or the attempt was not even dialled).
  return selfHub._send(res, 409, { ok: false, code: 'lan_key_not_changed' });
}

/**
 * The READ side of the
 * pairing attempt registry (lib/machine-pair-attempts.js) — the poll target the add-machine dialog
 * uses while POST /api/machines/pair is still in flight. Admin + step-up remote, exactly like the
 * POST it observes (lib/auth-rules/init/02.js), because the id is a bearer for reading phases.
 *
 *   ?id=<attemptId> that fails the shape -> 400 pair_attempt_id_invalid
 *   a well-formed id this process never tracked (or has evicted) -> 404 pair_attempt_unknown
 *   otherwise -> 200 snapshot (phase names, elapsed/remaining ms, and the reach candidate's HOST only)
 */
function handleMachinesPairAttempt(req, res, url) {
  const id = String((url && url.searchParams && url.searchParams.get('id')) || '');
  if (!ATTEMPT_ID_RE.test(id)) return selfHub._send(res, 400, { ok: false, error: 'pair_attempt_id_invalid' });
  const attempts = S.machineDirectoryPairing.machinePairAttempts();
  const snapshot = attempts ? attempts.get(id) : null;
  if (!snapshot) return selfHub._send(res, 404, { ok: false, error: 'pair_attempt_unknown' });
  return selfHub._send(res, 200, snapshot);
}

/**
 * `POST /api/machines/ssh-add`
 * — add a CLOUD box over SSH. Admin + step-up remote (lib/auth-rules/init/02.js), never on the LAN
 * first-contact allowlist. The handler is thin: the whole flow (host-key confirm, agent discovery, the
 * framed stdin stream, the pairing core, the CAA step) is lib/cloud-add.js, which reuses
 * `handleMachinesPair` verbatim through a synthesized `{ pairingString }` request (nothing duplicated).
 *
 * The body is `{ target, hostKeyConfirm?, invitation?, attemptId? }`. `invitation` is REQUIRED for now
 * a missing one is the typed
 * `ssh_add_invitation_required`. The route advances the SAME attempt registry the pair route writes,
 * mapped onto its five fixed phases (`read → reach → join → save`).
 */
async function handleMachinesSshAdd(req, res) {
  let body = {};
  try {
    body = await S._deps.readJsonRequestBody(req);
  } catch {
    return selfHub._send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const fields = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const attempts = S.machineDirectoryPairing.machinePairAttempts();
  const attempt = attempts ? (attempts.begin(fields.attemptId) || attempts.untracked()) : null;
  // #1: the explicit Settings value
  // `machines.sshAgentSocket` wins over discovery. CTM stores Settings rows in its own DB, so the
  // route — which owns the db seam — reads the VALUE here and hands it to cloud-add as `settingsSocket`
  // (lib/ssh-agent-socket.js#resolveAgentSocket puts it first). '' is unset: discovery continues down
  // the order. The read is defensive so a db double (or a faulting read) means "unset", never a 500.
  let settingsSocket = '';
  try {
    const db = S._deps && S._deps.db;
    if (db && typeof db.getSetting === 'function') {
      const value = db.getSetting('machines.sshAgentSocket', '');
      if (typeof value === 'string') settingsSocket = value;
    }
  } catch {
    settingsSocket = ''; // expected: a faulting settings read means "unset" — discovery continues
  }
  const result = await require('../../../cloud-add').runCloudAdd({
    target: fields.target,
    hostKeyConfirm: fields.hostKeyConfirm,
    invitation: fields.invitation,
    attempt,
    deps: {
      dataDir: selfHub._dataDir(), now: selfHub._now(), env: process.env, platform: process.platform,
      settingsSocket,
    },
  });
  return selfHub._send(res, result.status, result.body);
}

/* ------------------------------------------------------------------------------------------------
 * The hub end of the one-skill exchange, and per-machine plugin exclusions.
 * ---------------------------------------------------------------------------------------------- */

/** One machine row by instance id, in the same shape lib/machine-registry.js's view reads. */
function _machineRow(instanceId) {
  const rows = (S._deps && S._deps.db && S._deps.db.listMachineRows()) || [];
  const wanted = String(instanceId || '');
  return rows.find((row) => String((row && (row.instanceId || row.instance_id)) || '') === wanted) || null;
}

/** The ONE dial order for a row — `bearerDialCandidates` (this leg carries the pool bearer). */
function _dialUrlsFor(row) {
  return bearerDialCandidates(row).map((candidate) => candidate.url);
}

/**
 * One request to a box, in the order: try every advertised URL and stop at the first one that
 * ANSWERS (a transport failure moves on; an HTTP answer — even a refusal — ends the attempt, because a
 * second URL that answers differently is a different machine). The credential is THIS hub's, per
 * target (`_peerHeadersFor`), and no answer is ever followed to a second address.
 *
 * @returns {Promise<{ok: boolean, status: number, body: object|null}>}
 */
async function _callBox(instanceId, pathname, { method = 'GET', body = null } = {}) {
  const row = _machineRow(instanceId);
  const headers = selfHub._peerHeadersFor(instanceId);
  for (const base of _dialUrlsFor(row)) {
    const res = await selfHub._fetchJson(`${base}${pathname}`, { method, body, headers });
    if (res.status) return res;
  }
  return { ok: false, status: 0, body: null };
}

/**
 * This hub's credential state for a box — `missing` means there is nothing to dial WITH, which is a
 * 409 the user can act on, not a 502 "the box is down".
 */
function _credentialMissing(instanceId) {
  try {
    return require('../../../remote-machine-create').peerCredentialState(process.env, { instanceId }) === 'missing';
  } catch {
    return false; // expected: a credential-probe fault is not proof the credential is absent
  }
}

/** Every failure path: the transfer's own typed status, else a 500 in the module's shape. */
function _skillFail(res, error) {
  if (error instanceof S.skillTransfer.AgentSkillError) {
    const payload = { ok: false, error: error.code };
    if (error.detail) payload.detail = error.detail;
    return selfHub._send(res, error.status, payload);
  }
  if (S._deps && S._deps.errorSink && typeof S._deps.errorSink.report === 'function') {
    S._deps.errorSink.report('machines:skills', error);
  }
  return selfHub._send(res, 500, { ok: false, error: 'internal_error' });
}

/** step 7: an import/retire moved the hub's own tree, so both caches are now stale. */
function _invalidateSkillsCaches(instanceId) {
  const registry = S._deps && S._deps.registry;
  if (!registry) return;
  if (typeof registry.invalidateHubItemCache === 'function') registry.invalidateHubItemCache();
  if (typeof registry.markSkillInventoryStale === 'function') registry.markSkillInventoryStale(instanceId);
}

/** The transports the transfer lib calls — built here so the lib owns policy and this module owns the socket. */
function _boxTransports(instanceId) {
  return {
    fetchExport: ({ agent, name }) => _callBox(
      instanceId,
      `/api/agent-skills/export?agent=${encodeURIComponent(agent)}&name=${encodeURIComponent(name)}`,
      { method: 'GET' },
    ),
    retire: ({ agent, name, expectHash }) => _callBox(instanceId, '/api/agent-skills/retire', {
      method: 'POST',
      body: { agent, name, expectHash },
    }),
  };
}

/**
 * `POST /api/machines/:instanceId/skills/import { agent, name, expectBoxHash }`.
 *
 * The bytes come off the box, are verified against the hash the user reviewed, and are written
 * into the hub's own skill root with a backup first — and only then is the box asked to
 * retire its shadowing copy. A retire failure never undoes the import; it is reported.
 */
async function handleMachineSkillsImport(req, res, url, params) {
  const instanceId = decodeURIComponent((params && (params['1'] || params.id)) || '');
  if (!_machineRow(instanceId)) return selfHub._send(res, 404, { ok: false, error: 'machine_not_found' });
  if (_credentialMissing(instanceId)) return selfHub._send(res, 409, { ok: false, error: 'agent_skill_no_credential' });
  let body = {};
  try {
    body = await S._deps.readJsonRequestBody(req);
  } catch {
    return selfHub._send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const fields = body && !Array.isArray(body) ? body : {};
  try {
    const result = await S.skillTransfer.importBoxSkillToHub({
      agent: fields.agent,
      name: fields.name,
      expectBoxHash: fields.expectBoxHash,
      dataDir: selfHub._dataDir(),
      hubHomeDir: selfHub._hubHomeDir(),
      hubEnv: selfHub._hubEnv(),
      now: selfHub._now(),
      ..._boxTransports(instanceId),
    });
    _invalidateSkillsCaches(instanceId);
    return selfHub._send(res, 200, { ok: true, ...result });
  } catch (error) {
    return _skillFail(res, error);
  }
}

/**
 * `POST /api/machines/:instanceId/skills/retire { agent, name, expectBoxHash }` — "use the
 * laptop's copy" (or a redundant `same` copy): the box's folder moves aside and NOTHING is written here.
 */
async function handleMachineSkillsRetire(req, res, url, params) {
  const instanceId = decodeURIComponent((params && (params['1'] || params.id)) || '');
  if (!_machineRow(instanceId)) return selfHub._send(res, 404, { ok: false, error: 'machine_not_found' });
  if (_credentialMissing(instanceId)) return selfHub._send(res, 409, { ok: false, error: 'agent_skill_no_credential' });
  let body = {};
  try {
    body = await S._deps.readJsonRequestBody(req);
  } catch {
    return selfHub._send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const fields = body && !Array.isArray(body) ? body : {};
  try {
    const result = await S.skillTransfer.retireBoxSkillFromHub({
      agent: fields.agent,
      name: fields.name,
      expectBoxHash: fields.expectBoxHash,
      retire: _boxTransports(instanceId).retire,
    });
    _invalidateSkillsCaches(instanceId);
    return selfHub._send(res, 200, { ok: true, ...result });
  } catch (error) {
    return _skillFail(res, error);
  }
}

/**
 * `GET /api/machines/:instanceId/skills/preview?agent=&name=` — the Review
 * dialog's DIFF SOURCE. The browser cannot call the box's own `GET /api/agent-skills/export`
 * (peer-bearer auth), so this route relays one read: the box's copy through the SAME fetch +
 * verification the import leg runs, and the hub's own copy (or null) beside it.
 *
 * ORDER, and why it differs from the two write legs: the machine is resolved, then the REF is
 * validated (400), and only then is the credential asked for. A malformed `agent`/`name` never dials
 * anything, so its answer must not depend on whether this hub happens to hold a credential for that
 * box — the write legs read the credential first only because their body is the transfer itself.
 */
async function handleMachineSkillsPreview(req, res, url, params) {
  const instanceId = decodeURIComponent((params && (params['1'] || params.id)) || '');
  const search = (url && typeof url.searchParams === 'object' && url.searchParams) ? url.searchParams : null;
  const agent = String((search && search.get('agent')) || '').trim();
  const name = String((search && search.get('name')) || '').trim();
  if (!_machineRow(instanceId)) return selfHub._send(res, 404, { ok: false, error: 'machine_not_found' });
  try {
    S.skillTransfer.validateSkillRef(agent, name);
  } catch {
    // expected: a bad agent/name is a 400 — the module's own code is reused so the two agree
    return selfHub._send(res, 400, { ok: false, error: 'agent_skill_invalid' });
  }
  if (_credentialMissing(instanceId)) return selfHub._send(res, 409, { ok: false, error: 'agent_skill_no_credential' });
  try {
    const preview = await S.skillTransfer.previewBoxSkill({
      agent,
      name,
      hubHomeDir: selfHub._hubHomeDir(),
      hubEnv: selfHub._hubEnv(),
      fetchExport: _boxTransports(instanceId).fetchExport,
    });
    return selfHub._send(res, 200, { ok: true, ...preview });
  } catch (error) {
    return _skillFail(res, error);
  }
}

/**
 * `PUT /api/machines/:instanceId/skills/exclude-plugins { plugins: [ids] }` — replace one
 * machine's plugin exclusion list (one hub-side JSON file; a DB column is out of scope for this change).
 */
async function handleMachineSkillsExcludePlugins(req, res, url, params) {
  const instanceId = decodeURIComponent((params && (params['1'] || params.id)) || '');
  if (!_machineRow(instanceId)) return selfHub._send(res, 404, { ok: false, error: 'machine_not_found' });
  let body = {};
  try {
    body = await S._deps.readJsonRequestBody(req);
  } catch {
    return selfHub._send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const plugins = body && !Array.isArray(body) ? body.plugins : undefined;
  try {
    const stored = await S.skillTransfer.setExcludePlugins(selfHub._dataDir(), instanceId, plugins);
    const registry = S._deps && S._deps.registry;
    if (registry && typeof registry.noteRegistryChanged === 'function') registry.noteRegistryChanged();
    return selfHub._send(res, 200, { ok: true, excludePlugins: stored });
  } catch (error) {
    return _skillFail(res, error);
  }
}

// ---------------------------------------------------------------------------------------------
// Model availability
// `GET /api/models/availability` — THIS machine's answer about its OWN route rows.
//
// The hub never infers a box's models from its own rows; it asks the box, and the box answers
// from its own Memda table with an unauthenticated reachability probe. Auth is the
// `admin` + peerControl READ row in lib/auth-rules.js — the caller is the paired hub's peer bearer.
// ---------------------------------------------------------------------------------------------

/** The box's own coding-CLI sign-in truth — the SAME source `GET /api/providers/login-state` serves. */
async function _nativeLoginState() {
  if (S._deps && typeof S._deps.probeLoginState === 'function') return S._deps.probeLoginState();
  try {
    const accounts = await require('../../../coding-agent-auth').probeAll();
    const signedIn = (entry) => !!(entry && entry.signedIn === true);
    return {
      claude: { signedIn: signedIn(accounts && accounts['claude-code']) },
      codex: { signedIn: signedIn(accounts && accounts.codex) },
    };
  } catch {
    // expected: a CLI that cannot be probed is "we cannot say signed in" — never a 500 on a read
    return { claude: { signedIn: false }, codex: { signedIn: false } };
  }
}

/** The box's own `default:claude` / `default:codex` picks, from its own Memda over loopback. */
async function _delegateDefaults() {
  if (S._deps && typeof S._deps.delegateDefaults === 'function') return S._deps.delegateDefaults();
  try {
    const response = await require('../../../memda-client').requestJson('/api/memda/internal/delegate-defaults');
    const body = response && response.json;
    return body && Array.isArray(body.defaults) ? body.defaults : [];
  } catch {
    // expected: Memda unreachable — the route rows are still a useful answer, with no defaults
    return [];
  }
}

async function handleModelsAvailability(req, res, url) {
  const refresh = !!(url && url.searchParams && url.searchParams.get('refresh') === '1');
  const callerKey = String((req && req.ctmAuth && req.ctmAuth.peerInstanceId) || 'local');
  try {
    const body = await S.modelAvailability.buildAvailability({
      memdaClient: (S._deps && S._deps.memdaClient) || require('../../../memda-client'),
      loginState: await _nativeLoginState(),
      delegatePrefs: await _delegateDefaults(),
      probe: S._deps && S._deps.probe,
      refresh,
      callerKey,
      instanceId: selfHub._instanceId(),
      now: S._deps && typeof S._deps.now === 'function' ? S._deps.now : undefined,
    });
    return selfHub._send(res, 200, body);
  } catch (error) {
    // HANDLE: a constant reply, like the rest of this module's failures. The only errors that reach
    // here are the box-local Memda read and the probe, and neither message may be echoed back —
    // `availability_failed` is the whole answer (the hub's probe tick records its own verdict).
    void error;
    return selfHub._send(res, 500, { ok: false, code: 'availability_failed' });
  }
}

// ---------------------------------------------------------------------------------------------
// `POST /api/models/remove` — the BOX end of "Remove from <box>", and
// `POST /api/machines/:instanceId/models/remove` — the HUB end that dials it.
//
// The direction is the point: the hub never writes a box's route rows, so removal is asked of
// the box that owns them and only the box's own Memda deletes. Both halves validate with the SAME
// `modelAvailability.normalizeRouteIds`, so a malformed body is one 400 with one message wherever it
// is caught; the ids are the only thing that crosses the wire in either direction.
// ---------------------------------------------------------------------------------------------

/** Read the request body, or null when it is not parseable JSON. Shared by the box and hub legs. */
async function _readObjectBody(req) {
  let body = null;
  try {
    body = await S._deps.readJsonRequestBody(req);
  } catch {
    return null; // expected: an unreadable body is the caller's 400, never a 500
  }
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

/**
 * The box's own 400 for a bad `routeIds` — the same shape on both legs, so a client parses one code.
 * The message is a fixed sentence about the SHAPE only; it never echoes the caller's value.
 */
function _invalidRouteIds(res, message) {
  return selfHub._send(res, 400, { ok: false, code: 'invalid_request', message: String(message || 'routeIds is invalid') });
}

/** The BOX end — remove ids from THIS machine's own Memda rows. */
async function handleModelsRemove(req, res) {
  const fields = await _readObjectBody(req);
  if (fields === null) return _invalidRouteIds(res, 'the request body must be JSON');
  const normalized = S.modelAvailability.normalizeRouteIds(fields.routeIds);
  if (!normalized.ok) return _invalidRouteIds(res, normalized.message);
  try {
    const result = await S.modelAvailability.removeRoutes({
      memdaClient: (S._deps && S._deps.memdaClient) || require('../../../memda-client'),
      routeIds: normalized.ids,
    });
    return selfHub._send(res, 200, { ok: true, removed: result.removed, missing: result.missing });
  } catch (error) {
    if (error && error.code === 'memda_unavailable') return selfHub._send(res, 502, { ok: false, code: 'memda_unavailable' });
    // REPORT + HANDLE: a constant reply, like the rest of this module's failures — the message of an
    // unclassified fault is never echoed back (it could only describe this box's own storage).
    if (S._deps && S._deps.errorSink && typeof S._deps.errorSink.report === 'function') S._deps.errorSink.report('machines:models-remove', error);
    return selfHub._send(res, 500, { ok: false, code: 'remove_failed' });
  }
}

/**
 * The hub's named refusal — the same body every machine forward writes, naming the machine so the
 * card can say WHICH box failed. `status` is 503 for a box that never answered (the dial failed) and
 * 502 for one that answered nothing usable (the module's own spelling for that refusal, as in the
 * pair route above).
 */
function _machineUnreachable(res, instanceId, machineName, status = 503) {
  const label = String(machineName || '') || require('../../../machine-owner-label').machineOwnerName(instanceId, { fallback: 'the machine' }); // the name through the ONE policy, never the id
  return selfHub._send(res, status, {
    ok: false, code: 'machine_unreachable', error: `Machine ${label} is unreachable`,
    machine: String(instanceId || ''), machineName: String(machineName || ''),
  });
}

/**
 * The HUB end — validate here (400), then dial the box ONCE with this hub's own credential for
 * that machine (409 when there is none to dial with, exactly like the skills legs) and relay the
 * box's status + body VERBATIM, so the client parses the box's answer as it parses a local one. A box
 * that does not answer is the named 503 `machine_unreachable`.
 *
 * A successful 2xx answer that names `removed` ids also forgets those ids in the hub's cached models
 * block for that machine (lib/machine-registry.js) — the cache is a read of the box's rows and would
 * otherwise keep showing a row the box just deleted until its next 60 s tick.
 */
async function handleMachineModelsRemove(req, res, url, params) {
  const instanceId = decodeURIComponent((params && (params['1'] || params.id)) || '');
  const row = _machineRow(instanceId);
  if (!row) return selfHub._send(res, 404, { ok: false, error: 'machine_not_found' });
  if (_credentialMissing(instanceId)) return selfHub._send(res, 409, { ok: false, error: 'agent_skill_no_credential' });
  const fields = await _readObjectBody(req);
  if (fields === null) return _invalidRouteIds(res, 'the request body must be JSON');
  const normalized = S.modelAvailability.normalizeRouteIds(fields.routeIds);
  if (!normalized.ok) return _invalidRouteIds(res, normalized.message);
  const answer = await _callBox(instanceId, '/api/models/remove', { method: 'POST', body: { routeIds: normalized.ids } });
  if (!answer || !answer.status) return _machineUnreachable(res, instanceId, row.displayName);
  const body = answer.body && typeof answer.body === 'object' ? answer.body : null;
  // An answer with no JSON object is not an answer this client can parse — the same refusal, one
  // status up, never a 2xx carrying nothing.
  if (!body) return _machineUnreachable(res, instanceId, row.displayName, 502);
  if (answer.status >= 200 && answer.status < 300 && Array.isArray(body.removed) && body.removed.length) {
    // REPORT-free by design: a cache that cannot be updated is not a failure of the box's own
    // answer, which is relayed below regardless.
    try {
      require('../../../machine-registry').forgetMachineModelRoutes(instanceId, body.removed);
    } catch { /* expected: an unwired/legacy registry — the box's answer still stands */ }
  }
  return selfHub._send(res, answer.status, body);
}

// ---------------------------------------------------------------------------------------------
// "Use on <box>" — copy ONE hub route (with its credential) onto a box
// on an explicit request, and the BOX end that performs the write.
//
//   HUB GET  /api/machines/:instanceId/models/copyable -> the hub's rows this box lacks
//   HUB POST /api/machines/:instanceId/models/copy     -> read the row (key included) over loopback,
//                                                        hand it to the box, relay the box's answer
//   BOX POST /api/models/import                        -> validate the row, write it to this box's
//                                                        own Memda
//
// per-route and user-initiated, never a bulk export and never a sync. The key exists only
// inside the hub's in-memory request to the box (`_dialBoxImport`), is never logged and never
// returned, and both answers carry `{ ok, routeId }` and nothing else.
// ---------------------------------------------------------------------------------------------

/** This process's loopback Memda client — the injected seam in tests, the real one in production. */
function _memda() {
  return (S._deps && S._deps.memdaClient) || require('../../../memda-client');
}

/** The hub's cached block for one box, or null when it has never been read. */
function _modelsBlockFor(instanceId) {
  const registry = S._deps && S._deps.registry;
  if (!registry || typeof registry.modelsFor !== 'function') return null;
  return registry.modelsFor(instanceId) || null;
}

/** The box's own route rows as its last availability read saw them — never null, [] when unknown. */
function _boxRouteRows(instanceId) {
  const block = _modelsBlockFor(instanceId);
  return block && Array.isArray(block.routes) ? block.routes : [];
}

/** Does the box's last read say it cannot reach this origin? An unprobed origin is NOT a no. */
function _originUnreachableOn(instanceId, origin) {
  if (!origin) return false;
  return _boxRouteRows(instanceId).some(
    (row) => row && row.origin === origin && (row.reach === 'unreachable' || row.reach === 'no_server'),
  );
}

/** The row's default model string, when the hub's provider list carries one — else ''. */
function _routeModelOf(row) {
  for (const field of ['model', 'default_model']) {
    if (row && typeof row[field] === 'string' && row[field].trim()) return row[field].trim();
  }
  return '';
}

/** The HUB's "what could this box use" list. A read: no step-up ceremony, no local write. */
async function handleMachineModelsCopyable(req, res, url, params) {
  const instanceId = decodeURIComponent((params && (params['1'] || params.id)) || '');
  const row = _machineRow(instanceId);
  if (!row) return selfHub._send(res, 404, { ok: false, error: 'machine_not_found' });
  if (_credentialMissing(instanceId)) return selfHub._send(res, 409, { ok: false, error: 'agent_skill_no_credential' });
  // No block: the hub has never read this box's routes (a pre- box, or its first tick has not
  // run). It cannot say which of its rows the box already has, so it offers NOTHING rather than a
  // list it cannot qualify — the card shows "not read yet" and no copy button.
  if (!_modelsBlockFor(instanceId)) return selfHub._send(res, 200, { ok: true, routes: [] });
  let hubRows = null;
  try {
    hubRows = await S.modelAvailability.readOwnProviderRows({ memdaClient: _memda() });
  } catch (error) {
    // HANDLE: the hub cannot read ITS OWN route table — a constant reply, like this module's other
    // unclassified failures (the row's key is not involved in this read at all).
    if (S._deps && S._deps.errorSink && typeof S._deps.errorSink.report === 'function') S._deps.errorSink.report('machines:models-copyable', error);
    return selfHub._send(res, 502, { ok: false, code: 'memda_unavailable' });
  }
  const boxRoutes = _boxRouteRows(instanceId);
  const onBox = new Set(boxRoutes.map((entry) => entry && entry.id).filter(Boolean));
  const unreachable = new Set(
    boxRoutes
      .filter((entry) => entry && (entry.reach === 'unreachable' || entry.reach === 'no_server'))
      .map((entry) => entry.origin)
      .filter(Boolean),
  );
  const routes = [];
  for (const hubRow of hubRows) {
    const id = String((hubRow && hubRow.id) == null ? '' : hubRow.id);
    if (!id || onBox.has(id)) continue;
    if (hubRow.enabled === 0 || hubRow.enabled === false) continue;
    // The box's raw upsert carries no auth method (it always lands as the default api_key), so a
    // route that signs in any other way would arrive as a DIFFERENT route. Not offered, not copied.
    if (!_copyableAuthMethod(hubRow.auth_method)) continue;
    const origin = S.modelAvailability.rowOrigin(hubRow);
    // "the box says that ORIGIN is out of reach" — an origin the box has not probed yet is KEPT.
    if (origin && unreachable.has(origin)) continue;
    routes.push({
      id,
      type: String((hubRow.type == null) ? '' : hubRow.type),
      name: String((hubRow.name == null) ? '' : hubRow.name),
      origin: origin || null,
      model: _routeModelOf(hubRow),
    });
  }
  return selfHub._send(res, 200, { ok: true, routes });
}

/** the ONE credential-carrying read — scoped so the reference dies with the dial. */
/** A route a box can recreate: no auth method recorded, or the default `api_key` (case-insensitive). */
function _copyableAuthMethod(value) {
  const method = String(value == null ? '' : value).trim().toLowerCase();
  return method === '' || method === 'api_key';
}

async function _dialBoxImport(instanceId, routeId) {
  const exported = await S.modelAvailability.exportOwnRoute({ memdaClient: _memda(), routeId });
  if (!exported) return { ok: false, status: 0, body: null, missing: true };
  if (!_copyableAuthMethod(exported.row && exported.row.auth_method)) {
    return { ok: false, status: 0, body: null, missing: false, unsupported: true };
  }
  const answer = await _callBox(instanceId, '/api/models/import', { method: 'POST', body: { row: exported.row } });
  return { ...(answer || { ok: false, status: 0, body: null }), missing: false };
}

/**
 * The HUB end of "Use on <box>". The order is the remove leg's — 404 machine → 409 credential
 * → validate the body (400) — then the three refusals that belong to THIS act: no such hub route
 * (404 route_not_found), a stale client (`origin_changed`), and a box whose own last read says the
 * route's origin is out of reach (`route_unreachable_on_machine`, dialled nothing at all — the whole
 * point of checking the cache first is that the user learns the route would be dead on that box
 * before a credential is moved to it).
 */
async function handleMachineModelsCopy(req, res, url, params) {
  const instanceId = decodeURIComponent((params && (params['1'] || params.id)) || '');
  const row = _machineRow(instanceId);
  if (!row) return selfHub._send(res, 404, { ok: false, error: 'machine_not_found' });
  if (_credentialMissing(instanceId)) return selfHub._send(res, 409, { ok: false, error: 'agent_skill_no_credential' });
  const fields = await _readObjectBody(req);
  if (fields === null) return selfHub._send(res, 400, { ok: false, code: 'invalid_request', message: 'the request body must be JSON' });
  const normalized = S.modelAvailability.normalizeCopyRequest(fields);
  if (!normalized.ok) return selfHub._send(res, 400, { ok: false, code: 'invalid_request', message: normalized.message });
  let hubRows = null;
  try {
    hubRows = await S.modelAvailability.readOwnProviderRows({ memdaClient: _memda() });
  } catch (error) {
    if (S._deps && S._deps.errorSink && typeof S._deps.errorSink.report === 'function') S._deps.errorSink.report('machines:models-copy', error);
    return selfHub._send(res, 502, { ok: false, code: 'memda_unavailable' });
  }
  const hubRow = hubRows.find((entry) => String((entry && entry.id) == null ? '' : entry.id) === normalized.routeId) || null;
  if (!hubRow) return selfHub._send(res, 404, { ok: false, code: 'route_not_found' });
  const origin = S.modelAvailability.rowOrigin(hubRow);
  if (String(origin || '') !== normalized.expectOrigin) return selfHub._send(res, 409, { ok: false, code: 'origin_changed' });
  if (_originUnreachableOn(instanceId, origin)) return selfHub._send(res, 409, { ok: false, code: 'route_unreachable_on_machine' });
  const answer = await _dialBoxImport(instanceId, normalized.routeId);
  if (answer.missing) return selfHub._send(res, 404, { ok: false, code: 'route_not_found' });
  if (answer.unsupported) return selfHub._send(res, 409, { ok: false, code: 'auth_method_not_supported' });
  if (!answer.status) return _machineUnreachable(res, instanceId, row.displayName);
  const body = answer.body && typeof answer.body === 'object' ? answer.body : null;
  // An answer with no JSON object is not an answer this client can parse — the same refusal, one
  // status up, never a 2xx carrying nothing.
  if (!body) return _machineUnreachable(res, instanceId, row.displayName, 502);
  if (answer.status >= 200 && answer.status < 300) {
    // REPORT-free by design (as in the remove leg): a cache that cannot be updated is not a failure
    // of the box's own answer. The box now has one MORE row, so the stamp is zeroed — the block
    // stays readable until the next tick re-reads the box's truth.
    try {
      require('../../../machine-registry').markMachineModelsStale(instanceId);
    } catch { /* expected: an unwired/legacy registry — the box's answer still stands */ }
  }
  return selfHub._send(res, answer.status, body);
}

/** The BOX end — validate the row here, then write it to THIS machine's own Memda. */
async function handleModelsImport(req, res) {
  const fields = await _readObjectBody(req);
  if (fields === null) return selfHub._send(res, 400, { ok: false, code: 'invalid_request', message: 'the request body must be JSON' });
  const normalized = S.modelAvailability.normalizeImportRow(fields.row);
  if (!normalized.ok) return selfHub._send(res, 400, { ok: false, code: 'invalid_request', message: normalized.message });
  try {
    const result = await S.modelAvailability.importRoute({ memdaClient: _memda(), row: normalized.row });
    return selfHub._send(res, 200, { ok: true, routeId: result.routeId });
  } catch (error) {
    if (error && error.code === 'memda_unavailable') return selfHub._send(res, 502, { ok: false, code: 'memda_unavailable' });
    // REPORT + HANDLE: a constant reply, like the rest of this module's failures — the message of an
    // unclassified fault is never echoed back, and the row (which carries a key) is never part of it.
    if (S._deps && S._deps.errorSink && typeof S._deps.errorSink.report === 'function') S._deps.errorSink.report('machines:models-import', error);
    return selfHub._send(res, 500, { ok: false, code: 'import_failed' });
  }
}

/* ------------------------------------------------------------------------------------------------
 * The machine-health
 * transition ledger read.
 * ---------------------------------------------------------------------------------------------- */

/** The process-wide health-transition ledger — the injected registry's singleton, else the module's. */
function _healthTransitions() {
  const registry = S._deps && S._deps.registry;
  if (registry && typeof registry.healthTransitions === 'function') return registry.healthTransitions();
  return require('../../../machine-health-transitions').healthTransitions();
}

/**
 * GET /api/machines/:instanceId/health-history?limit=50 -> { ok, rows } (newest LAST).
 * The store serves newest-first, so the list is flipped here — a history reads downward. An unknown
 * instance id is a 404 (`machine_unknown`), never an empty list: a caller must not mistake "this hub
 * has never paired that box" for "that box has never changed health".
 */
async function handleMachineHealthHistory(req, res, url, params) {
  const instanceId = decodeURIComponent((params && (params['1'] || params.id)) || '');
  if (!_machineRow(instanceId)) return selfHub._send(res, 404, { ok: false, code: 'machine_unknown' });
  const limit = Math.min(200, Math.max(1, Math.trunc(Number(url?.searchParams?.get('limit')) || 50)));
  const rows = await _healthTransitions().recent({ machineId: instanceId, limit });
  return selfHub._send(res, 200, { ok: true, rows: rows.slice().reverse() });
}

function register() {
  S.registerApiRoutes('machines', [
    { method: 'GET', path: '/api/machines', handler: (req, res) => selfHub.handleMachinesList(req, res) },
    { method: 'POST', path: '/api/machines', handler: (req, res) => handleMachinesCreate(req, res) },
    { method: 'POST', path: '/api/machines/pair', handler: (req, res) => handleMachinesPair(req, res) },
    // The cloud-box add over SSH — admin + step-up remote, never on the LAN allowlist.
    { method: 'POST', path: '/api/machines/ssh-add', handler: (req, res) => handleMachinesSshAdd(req, res) },
    // The pairing attempt READ — the poll target for the add-machine dialog's step list.
    { method: 'GET', path: '/api/machines/pair/attempt', handler: (req, res, url) => handleMachinesPairAttempt(req, res, url) },
    // What this hub can hear advertising `_ctm-join._tcp` right now, plus the honest
    // discovery/backend state. A READ with no secret in it; never a LAN first-contact route.
    { method: 'GET', path: '/api/machines/nearby', handler: (req, res) => handleMachinesNearby(req, res) },
    { method: 'POST', regex: /^\/api\/machines\/([^/]+)\/remove$/, handler: (req, res, url, params) => handleMachineRemove(req, res, url, params) },
    // The owner "Re-verify" action. Same regex/auth shape as the remove row
    // above (lib/auth-rules/init/02.js carries the matching rule, byte-identical).
    { method: 'POST', regex: /^\/api\/machines\/([^/]+)\/lan-repin$/, handler: (req, res, url, params) => handleMachineLanRepin(req, res, url, params) },
    // The health-transition ledger — a READ, so the same auth class as GET /api/machines.
    { method: 'GET', regex: /^\/api\/machines\/([^/]+)\/health-history$/, handler: (req, res, url, params) => handleMachineHealthHistory(req, res, url, params) },
    // The one-skill exchange. The regexes are byte-identical to lib/auth-rules.js's rows
    // on purpose — routing and auth must agree on what "this route" is, or a malformed id would be
    // answered by the auth wall with a different code than the handler's own 404.
    { method: 'POST', regex: /^\/api\/machines\/([^/]+)\/skills\/import$/, handler: (req, res, url, params) => handleMachineSkillsImport(req, res, url, params) },
    { method: 'POST', regex: /^\/api\/machines\/([^/]+)\/skills\/retire$/, handler: (req, res, url, params) => handleMachineSkillsRetire(req, res, url, params) },
    // The diff source — a READ, so it is the one skills row that is neither a step-up
    // nor a mutation (lib/auth-rules.js carries the matching row, byte-identical regex).
    { method: 'GET', regex: /^\/api\/machines\/([^/]+)\/skills\/preview$/, handler: (req, res, url, params) => handleMachineSkillsPreview(req, res, url, params) },
    { method: 'PUT', regex: /^\/api\/machines\/([^/]+)\/skills\/exclude-plugins$/, handler: (req, res, url, params) => handleMachineSkillsExcludePlugins(req, res, url, params) },
    // The BOX side of the model-availability read — registered beside the machine-self
    // and agent-skills peer reads because it is the same kind of surface (a route the paired hub
    // dials with the peer bearer, lib/auth-rules.js carrying the matching peerControl row).
    { method: 'GET', path: '/api/models/availability', handler: (req, res, url) => handleModelsAvailability(req, res, url) },
    // The BOX end of "Remove from <box>" — this machine's own rows, removed through its
    // own Memda. Auth is the peer-control mutation row in lib/auth-rules.js (the paired hub's bearer).
    { method: 'POST', path: '/api/models/remove', handler: (req, res, url) => handleModelsRemove(req, res, url) },
    // The BOX end of "Use on <box>" — this machine writes ONE route the hub
    // exported into its own Memda. Auth is the peer-control mutation row in lib/auth-rules.js.
    { method: 'POST', path: '/api/models/import', handler: (req, res, url) => handleModelsImport(req, res, url) },
    // The HUB ends — dial the box above with this hub's credential for it. Same regex spelling
    // as the skills rows: routing and auth must agree on what "this route" is.
    { method: 'POST', regex: /^\/api\/machines\/([^/]+)\/models\/remove$/, handler: (req, res, url, params) => handleMachineModelsRemove(req, res, url, params) },
    { method: 'GET', regex: /^\/api\/machines\/([^/]+)\/models\/copyable$/, handler: (req, res, url, params) => handleMachineModelsCopyable(req, res, url, params) },
    { method: 'POST', regex: /^\/api\/machines\/([^/]+)\/models\/copy$/, handler: (req, res, url, params) => handleMachineModelsCopy(req, res, url, params) },
  ]);
  // The demand-only directory group. Registered from this cluster (and from
  // lib/api/machine-pool.js) — its own `register()` is idempotent, so the group lands exactly once
  // no matter which entrypoint boot evaluates, and lib/api-router.js never sees a duplicate.
  S.populationDirectoryApi.register();
}
exports.handleMachinesCreate = handleMachinesCreate;
exports.handleMachinesPair = handleMachinesPair;
exports.handleMachinesNearby = handleMachinesNearby;
exports.handleMachinesPairAttempt = handleMachinesPairAttempt;
exports.handleMachinesSshAdd = handleMachinesSshAdd;
exports.handleMachineRemove = handleMachineRemove;
exports.handleMachineLanRepin = handleMachineLanRepin;
exports._machineRow = _machineRow;
exports._dialUrlsFor = _dialUrlsFor;
exports._callBox = _callBox;
exports._credentialMissing = _credentialMissing;
exports._skillFail = _skillFail;
exports._invalidateSkillsCaches = _invalidateSkillsCaches;
exports._boxTransports = _boxTransports;
exports.handleMachineSkillsImport = handleMachineSkillsImport;
exports.handleMachineSkillsRetire = handleMachineSkillsRetire;
exports.handleMachineSkillsPreview = handleMachineSkillsPreview;
exports.handleMachineSkillsExcludePlugins = handleMachineSkillsExcludePlugins;
exports._nativeLoginState = _nativeLoginState;
exports._delegateDefaults = _delegateDefaults;
exports.handleModelsAvailability = handleModelsAvailability;
exports._readObjectBody = _readObjectBody;
exports._invalidRouteIds = _invalidRouteIds;
exports.handleModelsRemove = handleModelsRemove;
exports._machineUnreachable = _machineUnreachable;
exports.handleMachineModelsRemove = handleMachineModelsRemove;
exports._memda = _memda;
exports._modelsBlockFor = _modelsBlockFor;
exports._boxRouteRows = _boxRouteRows;
exports._originUnreachableOn = _originUnreachableOn;
exports._routeModelOf = _routeModelOf;
exports.handleMachineModelsCopyable = handleMachineModelsCopyable;
exports._copyableAuthMethod = _copyableAuthMethod;
exports._dialBoxImport = _dialBoxImport;
exports.handleMachineModelsCopy = handleMachineModelsCopy;
exports.handleModelsImport = handleModelsImport;
exports._healthTransitions = _healthTransitions;
exports.handleMachineHealthHistory = handleMachineHealthHistory;
exports.register = register;
