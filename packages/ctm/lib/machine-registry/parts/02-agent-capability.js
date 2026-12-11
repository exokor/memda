'use strict';

/*
 * The hub's per-box
 * AGENT-CAPABILITY read model -- the coding-CLI sign-in verdict, the available-agents presence, the
 * model-availability block and the skill inventory / bundle-push state this process holds for a box,
 * plus the pure shaping helpers every row reader renders them through.
 *
 * These declarations lived in parts/01-probe-agent.js, which sat one line under its 1500-line cap.
 * They are required plainly (`./02-agent-capability`), the way parts/03-pivot.js is required from
 * its sibling in lib/lead-model-switch, and 01-probe-agent.js re-exports every name below under the
 * same name, so the public surface (init/01.js's export table) is unchanged.
 *
 * The group is closed under its own references: the writers below emit the registry-change
 * notification (`noteRegistryChanged`), stamp their entries with the injected clock (`_now`) and
 * read this machine's own identity (`_selfInstanceId`), so all four move with them. A `require`
 * back into parts/01-probe-agent.js would be a lib/** cycle the dependency lint refuses
 * (packages/ctm/lint/dependency-rules.json, cycleScope), so nothing here may reach back.
 */
const S = require('../state');
// The same pure 60 s freshness constant parts/01-probe-agent.js and init/01.js each hold (moved by
// copying), and the memo it gates (`_hubItemsForPlatform`) lives here.
const AGENT_AUTH_REFRESH_MS = 60_000;

/** The registry's write revision (see above). */
function registryRevision() {
  return S._revision;
}

/**
 * Record a registry write made outside this module (lib/api/machines.js's remove route) — and tell
 * every subscriber (lib/registry-change-listeners.js).
 */
function noteRegistryChanged() {
  S._revision += 1;
  S.registryChangeListeners.notifyRegistryChanged();
}

function _now(deps = {}) {
  return typeof deps.now === 'function' ? Number(deps.now()) || 0 : Date.now();
}

/**
 * This machine's own minted id, or '' when the caller has not injected one (the delete leg is
 * then skipped by db.js — an upsert-only convergence, never a wrong deletion).
 *
 * INJECTED, never required: `lib/instance-identity-access.js` reaches db.js, and db.js reaches
 * lib/hosted-sync-worker.js, which reaches this module — so requiring it here closes a lib/**
 * dependency cycle (dependency-lint ceiling 0; verified, not assumed: the first cut of this file did
 * exactly that and the lint reported
 * `lib/instance-identity-access.js -> lib/machine-registry.js -> lib/hosted-sync-worker.js -> db.js`).
 * `selfInstanceId` may be a string or a `() => string` getter, because identity is only ready after
 * boot while a sweep repeats for the life of the process.
 */
function _selfInstanceId(deps = {}) {
  const source = deps.selfInstanceId;
  try {
    return S._string(typeof source === 'function' ? source() : source, 160);
  } catch {
    return ''; // expected: identity is not ready yet (pre-boot / pre-DB) — never a sweep failure
  }
}

/** A box's logged-in flag -> the hub's three-state verdict (unknown for anything unexpected). */
function _agentLoginState(signedIn) {
  if (signedIn === true) return 'signed_in';
  if (signedIn === false) return 'signed_out';
  return 'unknown';
}

/**
 * The `dsh` verdict in a `/api/models/available-agents` body, or null when the body carries none.
 * Accepted shapes (the hub must not care which one its box serves): the route's own
 * `{ dsh: <boolean>, agents: { dsh: { available } } }`, and the bare `{ agents: {…} }` / `{ dsh }`.
 */
function _dshPresenceFromBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const agents = body.agents && typeof body.agents === 'object' && !Array.isArray(body.agents) ? body.agents : null;
  const detail = agents ? agents.dsh : undefined;
  if (detail !== undefined) {
    if (typeof detail === 'boolean') return { dsh: detail };
    if (detail && typeof detail === 'object' && typeof detail.available === 'boolean') return { dsh: detail.available };
    return null; // present but not a verdict — "no answer", never "not installed"
  }
  if (typeof body.dsh === 'boolean') return { dsh: body.dsh };
  return null;
}

/**
 * Store one box's agent presence. `noteRegistryChanged()` fires only when the SURFACED presence
 * actually moved, exactly like the sign-in read above: a first read is not news (registration already
 * bumped the revision), and an identical re-read under a newer `checkedAt` is not either.
 */
function _setAgentPresence(instanceId, presence, now) {
  const id = S._string(instanceId, 160);
  if (!id || !presence) return null;
  const previous = S._agentPresence.get(id) || null;
  const next = { presence: { dsh: presence.dsh === true }, checkedAt: now };
  S._agentPresence.set(id, next);
  if (previous && previous.presence.dsh !== next.presence.dsh) noteRegistryChanged();
  return next;
}

/** Record the three-state verdict an already-authenticated ONE-TARGET read observed (never a roster scan). */
function recordAgentAuthObservation(instanceId, providers, deps = {}) {
  const id = S._string(instanceId, 160);
  if (!id || !providers || typeof providers !== 'object' || Array.isArray(providers)) return null;
  const verdict = (agent) => { const account = (providers[agent] || {}).account; return account && typeof account === 'object' ? _agentLoginState(account.signedIn) : 'unknown'; };
  const previous = S._agentAuth.get(id) || null;
  const next = { claude: verdict('claude'), codex: verdict('codex'), checkedAt: _now(deps) };
  S._agentAuth.set(id, next);
  if (previous && (previous.claude !== next.claude || previous.codex !== next.codex)) noteRegistryChanged();
  return next;
}

/**
 * The block the machine row surfaces, derived from the box's manifest body. `usable` is the
 * launch-able count the card states (enabled, and either keyed or a local runtime, and reachable);
 * `unreachable` lists the enabled rows the box cannot get to; `delegate` mirrors the box's own
 * /delegate picks with the verdict of the route each one names.
 */
function _modelsBlockFrom(body) {
  const routes = (Array.isArray(body.routes) ? body.routes : []).filter((row) => row && typeof row === 'object');
  const enabled = routes.filter((row) => row.enabled !== false);
  const isOllama = (row) => S._string(row.type, 60).toLowerCase() === 'ollama';
  const usable = enabled.filter((row) => row.reach === 'reachable' && (row.keyed === true || isOllama(row))).length;
  const unreachable = enabled
    .filter((row) => row.reach === 'unreachable' || row.reach === 'no_server')
    .map((row) => ({
      id: S._string(row.id, 200),
      type: S._string(row.type, 60),
      origin: row.origin ? S._string(row.origin, 300) : null,
    }));
  // The box's own route list, so the hub can offer "Use on <box>" for the routes
  // the box does NOT have and refuse one whose origin that same list calls unreachable. THREE fields
  // only — id, origin and the reach verdict — never a name, a type, a credential flag or a key: the
  // hub needs "does this box already have this id" and "can this box reach this origin", nothing
  // else. A row with no id is not a route the hub can match, so it is skipped rather than surfaced
  // as an empty id.
  const routeRows = routes
    .map((row) => ({
      id: S._string(row.id, 200),
      origin: row.origin ? S._string(row.origin, 300) : null,
      reach: S._string(row.reach, 20) || 'unknown',
    }))
    .filter((row) => row.id);
  const delegate = (Array.isArray(body.delegateDefaults) ? body.delegateDefaults : [])
    .filter((pref) => pref && typeof pref === 'object')
    .map((pref) => ({
      agent: S._string(pref.agent, 20),
      routeId: S._string(pref.routeId, 200),
      model: S._string(pref.model, 200),
      reach: S._string(pref.reach, 20) || 'unknown',
    }));
  const nativeOf = (agent) => ({
    signedIn: !!(body.native && body.native[agent] && body.native[agent].signedIn === true),
  });
  return {
    checkedAt: S._string(body.checkedAt, 60),
    usable,
    unreachable,
    routes: routeRows,
    delegate,
    native: { claude: nativeOf('claude'), codex: nativeOf('codex') },
  };
}

/**
 * Store one box's availability block. `noteRegistryChanged()` fires only when the SURFACED block
 * moved — a first read or a real change is news, an identical re-read under a newer `checkedAt` is
 * not, or every 60 s tick would invalidate every reader's snapshot for nothing.
 */
function _setMachineModels(instanceId, block, now) {
  const id = S._string(instanceId, 160);
  if (!id) return null;
  const previous = S._machineModels.get(id) || null;
  const next = { block, checkedAt: now };
  S._machineModels.set(id, next);
  if (!previous || JSON.stringify(previous.block) !== JSON.stringify(next.block)) noteRegistryChanged();
  return next;
}

/** The box's availability block as this hub last read it, or null (never read / predates the feature). */
function modelsFor(instanceId) {
  const entry = S._machineModels.get(S._string(instanceId, 160));
  return entry ? entry.block : null;
}

/**
 * The hub's own item list for one box platform, memoized for AGENT_AUTH_REFRESH_MS.
 *
 * `deps.buildAgentBundle` is injectable so a unit test never reads the real home; production falls
 * back to the hub's builder. A build failure is REPORTed and answered with null — "the hub cannot read
 * its own skills" and "the hub has no skills" are DIFFERENT claims, and only the second one may
 * rewrite a box's classification to `new_on_box`.
 *
 * @returns {Promise<{items: object[]}|null>}
 */
async function _hubItemsForPlatform(platform, { deps = {}, now = Date.now() } = {}) {
  const key = S._string(platform, 40) || 'unknown';
  const cached = S._hubItemCache.get(key) || null;
  // The memo holds the PROMISE, so a box arriving mid-build AWAITS it — one hub walk per platform per window, not one per box.
  if (cached && now - cached.at < AGENT_AUTH_REFRESH_MS) return cached.promise;
  const build = typeof deps.buildAgentBundle === 'function'
    ? deps.buildAgentBundle
    : require('../../agent-bundle/build').buildAgentBundle;
  const pending = (async () => {
    try {
      const bundle = await build({ targetPlatform: key });
      const items = (bundle && Array.isArray(bundle.items) ? bundle.items : []).map((item) => ({
        agent: item.agent, kind: item.kind, name: item.name, itemHash: item.itemHash,
      }));
      return { items };
    } catch (error) {
      if ((S._hubItemCache.get(key) || {}).promise === pending) S._hubItemCache.delete(key); // no memo → next read retries
      S.errorSink.report('agent-skill-inventory-build', error); // REPORT: every box keeps its `onBox` (see the caller)
      return null;
    }
  })();
  S._hubItemCache.set(key, { promise: pending, at: now });
  return pending;
}

/**
 * Classify one box's inventory read. `boxSkills` come from the box, `baseItems`
 * from the base the BOX reported (that is the adjustment: the hub's push record is
 * in-process, so classification survives a hub restart only if the box carries the base back).
 *
 * @returns {Promise<object[]|null>} the classification rows, or null when the hub could not read its
 *          own skills — the caller then keeps the previous `onBox` rather than publishing a wrong one.
 */
async function _classifyInventory(inventory, { deps = {}, now = Date.now() } = {}) {
  const boxSkills = Array.isArray(inventory.skills) ? inventory.skills : [];
  // Only a box holding at least one UNMANAGED skill is worth the hub's own build — a box whose
  // skills are all CTM's has nothing to classify, so the hub never walks its own tree for it.
  const unmanaged = boxSkills.some((skill) => skill && (skill.managed === null || skill.managed === undefined));
  if (!unmanaged) return [];
  const hub = await _hubItemsForPlatform(inventory.platform, { deps, now });
  if (!hub) return null;
  const baseItems = inventory.base && Array.isArray(inventory.base.items) ? inventory.base.items : [];
  return S.bundleInventory.classifyBoxSkills({ hubItems: hub.items, baseItems, boxSkills });
}

/**
 * Store one box's classification. `noteRegistryChanged()` fires when the SURFACED block actually
 * moved — a first read (the row goes from "no inventory" to a review list) is news, an identical
 * re-read with only a newer `checkedAt` is not, or every 15 s tick would invalidate every snapshot.
 */
function _setSkillInventory(instanceId, onBox, now) {
  const id = S._string(instanceId, 160);
  if (!id) return null;
  const previous = S._skillInventory.get(id) || null;
  const next = { onBox, checkedAt: now };
  S._skillInventory.set(id, next);
  if (!previous || JSON.stringify(previous.onBox) !== JSON.stringify(next.onBox)) noteRegistryChanged();
  return next;
}

/** The box's last-read coding-CLI sign-in verdict, or null when it was never fetched. */
function agentAuthFor(instanceId) {
  return S._agentAuth.get(S._string(instanceId, 160)) || null;
}

/**
 * The box's last-read agent presence as `{ dsh: { available: boolean } }`, or null
 * when this process has never read it. The shape is the one `lib/remote-machine-create.js`'s
 * `_boxAgentMissing` already accepts verbatim — the gate asks THIS module, never the box, so a
 * never-read (or restarted) hub holds no verdict and refuses nothing.
 */
function agentAvailabilityFor(instanceId) {
  const entry = S._agentPresence.get(S._string(instanceId, 160));
  if (!entry) return null;
  return { dsh: { available: entry.presence.dsh === true } };
}

/**
 * The `skills` block for a machine row, or null when this process neither pushed nor read an
 * inventory for this box.
 *
 * The block is the UNION of the two module truths — the last push and the last
 * inventory read. A box this hub has read an inventory from but never pushed to still
 * gets a block (`sentTreeHash: null`, `onBox` populated); that is the review card's whole input.
 * `onBox`/`checkedAt` are null — never absent — when only one half is known, so a reader can always
 * ask "have we read this box's own skills, and when".
 */
/**
 * This machine's per-machine plugin exclusions, read through the caller's provider.
 *
 * The provider is INJECTED (`deps.excludePluginsFor`), never imported: the real reader is a hub-side
 * JSON file that lib/api/machines.js supplies, so this module — which must run in unit tests with a
 * temp db and no data dir — never reads a real one, and a default `[]` keeps every existing caller
 * (and the probe sweep) exactly as it was.
 */
function _excludePluginsFor(deps = {}, instanceId) {
  const provider = deps.excludePluginsFor;
  if (typeof provider !== 'function') return [];
  try {
    const list = provider(instanceId);
    return Array.isArray(list) ? list.map((id) => S._string(id, 200)).filter(Boolean) : [];
  } catch {
    return []; // expected: an unreadable exclusion file is "nothing excluded", never a failed row read
  }
}

/**
 * The PLUGIN names the hub's last bundle carried — the Review dialog's exclusion
 * checklist is "the plugins the hub sends to this box", so it is derived from the push entry's own
 * item list (never re-read from disk here: this module holds no home dir, and the push already
 * decided what went out).
 *
 * push.js's result reports `sentCount`/`heldBack` and NO items in this release, so the reader accepts
 * every shape a caller could hand it (`items`, a nested `bundle.items`, or a plain `plugins` list) and
 * otherwise falls back to what the PREVIOUS push recorded — the same rule the rest of
 * `recordAgentBundlePush` follows: a failed push must not empty a checklist the user is looking at.
 */
function _pluginNamesFromItems(items) {
  const names = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    if (S._string(item.kind, 40) !== 'plugin') continue;
    const name = S._string(item.name, 200);
    if (name) names.add(name);
  }
  return [...names].sort();
}

function _pluginsFromResult(result, previous) {
  const nested = result && result.bundle && result.bundle.items;
  if (Array.isArray(result && result.items)) return _pluginNamesFromItems(result.items);
  if (Array.isArray(nested)) return _pluginNamesFromItems(nested);
  if (Array.isArray(result && result.plugins)) {
    const names = new Set();
    for (const value of result.plugins) {
      const name = S._string(value && typeof value === 'object' ? value.name : value, 200);
      if (name) names.add(name);
    }
    return [...names].sort();
  }
  return previous && Array.isArray(previous.plugins) ? previous.plugins.slice() : [];
}

/**
 * The per-phase timings a push result carries, kept as a COPY of only the keys
 * whose values are finite numbers — anything else (a missing object, a string, NaN) is dropped, and
 * a result that kept nothing reads as null. Recorded for an ok AND a failed push alike.
 */
function _pushTimingsOf(result) {
  const source = result && result.timings;
  if (!source || typeof source !== 'object') return null;
  const kept = {};
  let any = false;
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      kept[key] = value;
      any = true;
    }
  }
  return any ? kept : null;
}

function _skillsView(instanceId, deps = {}) {
  const id = S._string(instanceId, 160);
  return _skillsViewFrom(S._agentBundlePush.get(id) || null, S._skillInventory.get(id) || null, _excludePluginsFor(deps, id));
}

/** The surfaced `skills` block, one shape for the row and the change check below. */
function _skillsViewFrom(pushEntry, inventoryEntry = null, excludePlugins = []) {
  const exclusions = Array.isArray(excludePlugins) ? excludePlugins : [];
  // A machine with nothing pushed, nothing read AND nothing excluded has no block at all — the
  // earlier `null` (and every test that pins it) is preserved. A machine with ONLY exclusions does get
  // a block, because the exclusions are the hub's own setting for it and a reader must be able to see
  // them before the first probe ever answers.
  if (!pushEntry && !inventoryEntry && !exclusions.length) return null;
  return {
    sentTreeHash: pushEntry ? pushEntry.sentTreeHash : null,
    sentAt: pushEntry ? pushEntry.sentAt : 0,
    sentCount: pushEntry ? pushEntry.sentCount : 0,
    heldBack: pushEntry ? pushEntry.heldBack : [],
    pushError: pushEntry ? pushEntry.pushError : null,
    // The per-phase timings of the LAST push — which phase cost the caller its wait.
    // Null when no push result has carried any yet (an older push, or none at all).
    pushTimings: pushEntry && pushEntry.pushTimings ? pushEntry.pushTimings : null,
    onBox: inventoryEntry ? inventoryEntry.onBox : null,
    checkedAt: inventoryEntry ? inventoryEntry.checkedAt : null,
    excludePlugins: exclusions.slice(),
    // The plugin names the last push carried, for the Review dialog's checklist.
    // Always an array on a non-null block, like `heldBack` — a reader never has to treat "no push"
    // and "no plugins" differently.
    plugins: pushEntry && Array.isArray(pushEntry.plugins) ? pushEntry.plugins.slice() : [],
  };
}

/** A `skills` change is registry news — a reader keeping a snapshot must re-read (`noteRegistryChanged`). */
function _skillsChanged(previousPush, nextPush, inventoryEntry) {
  return JSON.stringify(_skillsViewFrom(previousPush, inventoryEntry))
    !== JSON.stringify(_skillsViewFrom(nextPush, inventoryEntry));
}

/** The last agent-skill push this process made to `instanceId`, or null when it made none. */
function agentBundlePushFor(instanceId) {
  return _skillsView(instanceId);
}

/**
 * Record the outcome of a push to `instanceId`.
 *
 *   ok      -> sentTreeHash/sentAt/sentCount/heldBack describe THIS push and `pushError` is cleared.
 *   ok:false-> the failure is stamped (`pushError: {code, message?, continuing?, at}` — `message` is
 *              the box's own reason, `result.boxCode` from lib/agent-bundle/push.js, present only
 *              when the box named one; `continuing` is present only when the push outlived the
 *              caller's wait and is still running) while the last SUCCESSFUL push's fields
 *              are kept: the whole point is that a failed push changes nothing about the session,
 *              and a reader must not conclude the box stopped running its last tree.
 *
 * BOTH outcomes also store `pushTimings`, the per-phase timings the result carried (only
 * keys whose values are finite numbers; null when it carried none). A LATE ok result clears
 * `pushError` exactly as an on-time one does — it is `recordAgentBundlePush` either way.
 *
 * Bumps the registry revision only when the surfaced `skills` block actually changed.
 */
function recordAgentBundlePush(instanceId, result, deps = {}) {
  const id = S._string(instanceId, 160);
  if (!id) return null;
  const now = _now(deps);
  const previous = S._agentBundlePush.get(id) || null;
  const ok = !!(result && result.ok);
  const pushTimings = _pushTimingsOf(result);
  const next = ok
    ? {
      sentTreeHash: S._string(result.treeHash, 80) || null,
      sentAt: now,
      sentCount: Number(result.sentCount) || 0,
      heldBack: Array.isArray(result.heldBack) ? result.heldBack : [],
      plugins: _pluginsFromResult(result, previous),
      pushError: null,
      pushTimings,
    }
    : {
      sentTreeHash: previous ? previous.sentTreeHash : null,
      sentAt: previous ? previous.sentAt : 0,
      sentCount: previous ? previous.sentCount : 0,
      heldBack: previous ? previous.heldBack : [],
      plugins: _pluginsFromResult(result, previous),
      pushError: {
        code: S._string(result && result.code, 80) || 'agent_bundle_push_network',
        // The box's own reason, so the Machines line can say WHY (public/m/machines.js renders
        // `error.message || error.code`). Absent when the box named nothing — never an empty string.
        ...(S._string(result && result.boxCode, 80) ? { message: S._string(result.boxCode, 80) } : {}),
        // The push outlived the caller's wait and is running on — its result will arrive
        // later. Present ONLY when true, like every other optional key here.
        ...(result && result.continuing === true ? { continuing: true } : {}),
        at: now,
      },
      pushTimings,
    };
  S._agentBundlePush.set(id, next);
  if (_skillsChanged(previous, next, S._skillInventory.get(id) || null)) noteRegistryChanged();
  return _skillsViewFrom(next, S._skillInventory.get(id) || null);
}

/**
 * The box's own host sample as this hub last read it, with the hub-clock stamp of that
 * read, or null when the box has never been asked successfully. Readers use `checkedAt` to label a
 * stale number (the UI says "stats stale" past 180 s) instead of printing it as current.
 */
function hostStatsFor(instanceId, deps = {}) {
  const entry = _hostStatsEntry(instanceId, deps);
  return entry ? { sample: entry.sample, checkedAt: entry.checkedAt } : null;
}

/**
 * Read `S._hostStats`, seeding a MISS
 * once per id from the persisted peer history — so a box card shows its CPU/MEM numbers (and a reader
 * can still see their real AGE) right after a hub restart, instead of "—" until the sweep reaches the
 * box. A seeded entry is due on the very next sweep (`seeded` skips the 60 s stamp gate) and is never
 * re-stamped fresh; a failed read or an empty store seeds EMPTY. Self is never seeded: its own
 * sampler owns it. A store with no read capability is not a miss to seed either, so the view
 * keeps its documented `stats: null`; without `deps.db` this is exactly the previous bare-map read.
 */
function _hostStatsEntry(instanceId, deps = {}) {
  const id = S._string(instanceId, 160);
  const held = S._hostStats.get(id);
  const seedable = !!(deps.db && typeof deps.db.readPeerHostHistory === 'function');
  // An EMPTY seed is remembered (one read per id) but answers null, so the card still says "not read yet".
  const shown = (entry) => (entry && !(entry.seeded && !entry.sample) ? entry : null);
  if (held || !seedable || !id || id === _selfInstanceId(deps)) return shown(held);
  const seed = require('../../machine-host-history').latestPersistedSample(deps.db, id, { now: _now(deps) });
  S._hostStats.set(id, { sample: seed.sample, checkedAt: seed.checkedAt, attemptedAt: 0, seeded: true });
  return shown(S._hostStats.get(id));
}

/**
 * Drop the memoized hub item lists.
 *
 * A skill IMPORT changes the hub's own skill tree, and the cache is keyed only by platform — so without
 * this the hub would keep classifying every OTHER box against the pre-import list for up to 60 s. The
 * next read rebuilds from the (now-changed) tree.
 */
function invalidateHubItemCache() {
  S._hubItemCache.clear();
}

/**
 * Make ONE box's inventory stale, so the next probe tick re-reads it.
 *
 * The stamp (not the entry) is zeroed: the last classification stays visible — a reader sees the
 * pre-import review list rather than a row blanked to "no skills" — and `probeMachinesOnce`'s
 * `now - checkedAt >= AGENT_AUTH_REFRESH_MS` gate re-reads on the very next tick. Only a box this
 * process has actually read is touched; a never-read box has nothing to invalidate.
 */
function markSkillInventoryStale(instanceId) {
  const id = S._string(instanceId, 160);
  if (!id) return;
  const entry = S._skillInventory.get(id);
  if (entry) S._skillInventory.set(id, { ...entry, checkedAt: 0 });
}

/**
 * Routes just deleted ON the box are gone from the hub's cached models block at once (the
 * Review dialog re-reads the list right after the remove), and the stamp is zeroed so the very next
 * tick re-reads the box's own truth. The block's other fields are left as read — only the box can
 * say what the removal did to `usable` or to a /delegate pick that named a removed route.
 */
function forgetMachineModelRoutes(instanceId, routeIds) {
  const id = S._string(instanceId, 160);
  const entry = id ? S._machineModels.get(id) : null;
  if (!entry) return;
  const gone = new Set((Array.isArray(routeIds) ? routeIds : []).map((route) => S._string(route, 200)));
  const block = entry.block && Array.isArray(entry.block.unreachable)
    ? { ...entry.block, unreachable: entry.block.unreachable.filter((row) => !gone.has(row.id)) }
    : entry.block;
  S._machineModels.set(id, { block, checkedAt: 0 });
  noteRegistryChanged();
}

function markMachineModelsStale(instanceId) {
  const id = S._string(instanceId, 160);
  if (!id) return;
  const entry = S._machineModels.get(id);
  if (!entry) return;
  S._machineModels.set(id, { block: entry.block, checkedAt: 0 });
}

exports.registryRevision = registryRevision;
exports.noteRegistryChanged = noteRegistryChanged;
exports._now = _now;
exports._selfInstanceId = _selfInstanceId;
exports._agentLoginState = _agentLoginState;
exports._dshPresenceFromBody = _dshPresenceFromBody;
exports._setAgentPresence = _setAgentPresence;
exports.recordAgentAuthObservation = recordAgentAuthObservation;
exports._modelsBlockFrom = _modelsBlockFrom;
exports._setMachineModels = _setMachineModels;
exports.modelsFor = modelsFor;
exports._hubItemsForPlatform = _hubItemsForPlatform;
exports._classifyInventory = _classifyInventory;
exports._setSkillInventory = _setSkillInventory;
exports.agentAuthFor = agentAuthFor;
exports.agentAvailabilityFor = agentAvailabilityFor;
exports._excludePluginsFor = _excludePluginsFor;
exports._pluginNamesFromItems = _pluginNamesFromItems;
exports._pluginsFromResult = _pluginsFromResult;
exports._pushTimingsOf = _pushTimingsOf;
exports._skillsView = _skillsView;
exports._skillsViewFrom = _skillsViewFrom;
exports._skillsChanged = _skillsChanged;
exports.agentBundlePushFor = agentBundlePushFor;
exports.recordAgentBundlePush = recordAgentBundlePush;
exports.hostStatsFor = hostStatsFor;
exports._hostStatsEntry = _hostStatsEntry;
exports.invalidateHubItemCache = invalidateHubItemCache;
exports.markSkillInventoryStale = markSkillInventoryStale;
exports.forgetMachineModelRoutes = forgetMachineModelRoutes;
exports.markMachineModelsStale = markMachineModelsStale;
