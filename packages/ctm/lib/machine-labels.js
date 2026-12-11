'use strict';

// The TWO pure name helpers shared by the
// machine registry's `listMachines()` and the hub relay's target resolver.
//
// Why they live here and not in their callers: both callers sit exactly on the 1500-line file-size cap
// (`lib/machine-registry/parts/01-probe-agent.js` 1498/1500, `lib/hub-bridge-ops.js` 1500/1500,
// `lint/file-size.config.json`), and both helpers are PURE — no state, no clock, no I/O, no requires —
// so they are read and tested on their own (`tests/machine-labels.test.js`).
//
// The defect: every instance on a host publishes its HOSTNAME until a name is set
// on it (`lib/instance-manifest.js:224-228`), so two boxes on one host both listed as `Z9EXAMPLEX`,
// and the relay resolver's `Array.find` on `displayName` silently picked whichever row sorted first.
// Disambiguates the LABEL (the hub never renames the peer); the check refuses a name that
// still matches more than one member instead of dialling one at random.
//
// The original fix appended
// `(<instanceId>)` to a colliding label, which leaked ids into every owner-facing surface that reads
// `listMachines().displayName`. `uniqueMachineLabels` now delegates to the ONE policy
// (`@memda/shared/machine-owner-label#assignOwnerLabels`) and writes its `ownerLabel` back to
// `displayName`, so labels stay unique (the resolver's step 2 keeps working) but carry a WORD
// ("(old)", "(2)") instead of an id. The alias/malformed-id predicates are injected by the caller
// (`lib/machine-registry/parts/01-probe-agent.js`) so this file never requires the alias store — the
// only LOAD-TIME require here is the shared policy itself (`_successorLabel` reads the CTM label
// binding lazily, inside a refusal path).

const { assignOwnerLabels, looksLikeMachineId, ANOTHER } = require('@memda/shared/machine-owner-label');

/** The two view fields these helpers read and write. */
const NAME_FIELD = 'displayName';
const BASE_FIELD = 'baseDisplayName';

/**
 * A row field read as a string. A missing or non-string value reads as `''` — never the literal
 * `"undefined"`, which would make two nameless rows look like a collision.
 */
function _rowLabel(row, field) {
  const value = row ? row[field] : '';
  if (typeof value === 'string') return value;
  return value == null ? '' : String(value);
}

/**
 * Make every label in `views` unique, IN PLACE, and return the same
 * array.
 *
 * After the views are built — and after `S.reach.appendLinkOnlyMachines` has appended the link-only
 * rows — `assignOwnerLabels` groups the rows by `lower(trim(base name))` plus the alias edges, ranks
 * each group (not-proven-old → health → lastSeenAt → createdAt → instanceId) and writes
 * `ownerLabel` / `labelRole` / `baseDisplayName` on every row. This function then mirrors the label
 * onto `displayName`, which is the field the resolver and every existing reader already read.
 *
 * The PRIMARY row of a group keeps the bare name; the others carry a qualifier word — "(old)",
 * "(old 2)" for a proven-old/dead row, "(2)", "(3)" for a live twin. Labels are therefore still
 * unique (the guarantee above) and are never an instance id.
 *
 * Deterministic by construction: the label depends only on the group's rows and their rank keys,
 * never on arrival order — the final tiebreak is the immutable instance id.
 *
 * @param {Array<object>} views  machine view rows (mutated; each row is also returned)
 * @param {{canonicalId?: (id: string) => string, isProvenOld?: (row: object) => boolean}} [opts]
 *   injected by the caller (`01-probe-agent.js`) so this file reads no alias store.
 * @returns {Array<object>} the same array
 */
function uniqueMachineLabels(views, opts) {
  const rows = Array.isArray(views) ? views : [];
  assignOwnerLabels(rows, opts && typeof opts === 'object' ? opts : {});
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    row[NAME_FIELD] = row.ownerLabel;
  }
  return rows;
}

/**
 * The RELAY LABELS of a registry row — the first DNS label of every relay origin it
 * advertises (`https://box-b.r.example` -> `box-b`), lower-cased, de-duplicated, in first-seen order.
 *
 * Why: a member's relay label is the name a caller naturally types (`hub_put_file {machine:"box-b"}`),
 * but it is not the row's `displayName` (`box-b-0000`) nor its instance id, so neither existing matcher
 * accepts it. The label lives ONLY in the advertised origin (`row.peer.relayOrigins`, and a top-level
 * `row.relayOrigins` when a caller hands a bare identity), so this is where it is recovered.
 *
 * Pure: no requires, no clock, no registry. A non-string entry, an unparseable URL and a non-https
 * origin are all skipped (they name no label). `excludeLabels` drops labels the caller must not match
 * (compared lower-cased) — e.g. the coordinator's own label when a bare label would be ambiguous.
 *
 * @param {object} row                 a registry row, or any `{peer:{relayOrigins}}` shape
 * @param {{excludeLabels?: string[]}} [opts]
 * @returns {string[]} the row's relay labels
 */
function relayLabelsOf(row, { excludeLabels = [] } = {}) {
  const source = row && typeof row === 'object' ? row : {};
  const peer = source.peer && typeof source.peer === 'object' ? source.peer : {};
  const collections = [];
  if (Array.isArray(peer.relayOrigins)) collections.push(peer.relayOrigins);
  if (Array.isArray(source.relayOrigins)) collections.push(source.relayOrigins);
  const excluded = new Set(
    (Array.isArray(excludeLabels) ? excludeLabels : []).map((label) => String(label).toLowerCase()),
  );
  const seen = new Set();
  const out = [];
  for (const collection of collections) {
    for (const entry of collection) {
      if (typeof entry !== 'string') continue;
      let hostname;
      try {
        const parsed = new URL(entry);
        if (parsed.protocol !== 'https:') continue; // a non-https advertisement names no relay
        hostname = parsed.hostname;
      } catch {
        continue; // expected: a non-URL string is not an origin
      }
      const label = String(hostname).split('.')[0].toLowerCase();
      if (!label || excluded.has(label) || seen.has(label)) continue;
      seen.add(label);
      out.push(label);
    }
  }
  return out;
}

/**
 * The status view of ONE pool
 * member — `{instanceId, displayName, aliases, coordinator}` — the names an agent can pass as `machine=`.
 * `aliases` are the row's relay labels (`relayLabelsOf`, honouring `excludeLabels` so the phone alias
 * slug is never offered); `coordinator` marks the member whose `instanceId === coordinatorId`. A row
 * with no advertised origin carries `aliases: []`. Pure: no requires, no clock, no registry.
 *
 * @param {object} row                 a registry row (or any `{instanceId, displayName, peer:{relayOrigins}}`)
 * @param {{coordinatorId?: string, excludeLabels?: string[]}} [opts]
 * @returns {{instanceId: string, displayName: string, aliases: string[], coordinator: boolean}}
 */
function memberNameView(row, { coordinatorId = '', excludeLabels = [] } = {}) {
  const source = row && typeof row === 'object' ? row : {};
  const instanceId = _rowLabel(source, 'instanceId');
  return {
    instanceId,
    displayName: _rowLabel(source, NAME_FIELD),
    aliases: relayLabelsOf(source, { excludeLabels }),
    coordinator: Boolean(coordinatorId) && instanceId === String(coordinatorId),
  };
}

/**
 * A row's owner-facing LABEL for a refusal message — the display label, else
 * the base label, else the fixed word `another machine`. A value that IS an id, or an older label
 * that embeds one (`"Z9 (ctm-…)"`, `"Z9 (dev-trial-6471)"`), is skipped, so a refusal can never print
 * an identifier. The id itself lives on in the machine-readable `candidates` data field.
 */
function _labelWithoutId(row) {
  for (const field of [NAME_FIELD, BASE_FIELD]) {
    const name = _rowLabel(row, field).trim();
    if (name && !looksLikeMachineId(name) && !name.includes('ctm-') && !name.includes('MCowBQYD')
      && !_carriesEmbeddedId(name)) return name;
  }
  return ANOTHER;
}

/** A parenthesised group inside a label (`Z9EXAMPLEX (dev-trial-6471)` -> `dev-trial-6471`). */
const PAREN_GROUP = /\(([^()]*)\)/g;
/** The `-<digits>` tail every CTM instance id ends in, host or clone tag (`dev-trial-6471`). */
const ID_TOKEN = /^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*-\d+(?:-[0-9a-f]{6})?$/;

/**
 * Does a label carry a machine id inside a parenthesis? An earlier producer appended `(<instanceId>)`
 * to a colliding label (`Z9EXAMPLEX (ctm-HOSTQ7Z3-3456)`), and a caller-supplied roster may still hold
 * one; the label policy forbids printing it, so such a label is skipped for its base name (or `another machine`).
 * A parenthesised OWNER word (`Laptop (work)`, `Laptop (2)`) is not an id and keeps the label.
 */
function _carriesEmbeddedId(name) {
  for (const match of String(name).matchAll(PAREN_GROUP)) {
    const token = match[1].trim();
    if (looksLikeMachineId(token) || ID_TOKEN.test(token)) return true;
  }
  return false;
}

/**
 * The `(live)`/`(old)` word for one candidate — `old` only for a row the
 * pool already knows to be stale (labelled `old`, explicitly disconnected, or reporting a health that
 * is not a live one); every other row reads `live`, because the refusal is offering rows the caller
 * may dial.
 */
function _livenessWord(row) {
  if (_rowLabel(row, 'labelRole') === 'old') return 'old';
  if (row && row.connected === false) return 'old';
  const health = _rowLabel(row, 'health');
  if (health === 'unreachable' || health === 'unknown' || health === 'restarting') return 'old';
  return 'live';
}

/** A label the policy already qualified: `X (old)`, `X (old 2)`, `X (2)`. */
const QUALIFIED_LABEL = /\((?:old(?: \d+)?|\d+)\)$/;

/**
 * The STATE words a refusal
 * shows for one row — `connected` for a live hub link, the health/detail pair (or a bare
 * `identity_changed` for a row whose url now answers a different box), and when it was last seen.
 * NEVER an instance id: the ids a caller may retry with live in the `candidates` data field.
 */
function _stateWords(row) {
  const bits = [];
  if (row && row.connected === true) bits.push('connected');
  const detail = _rowLabel(row, 'healthDetail');
  const health = _rowLabel(row, 'health');
  if (detail === 'identity_changed') bits.push('identity_changed');
  else if (detail) bits.push(health ? `${health}/${detail}` : detail);
  else if (health) bits.push(health);
  const lastSeen = row && Number(row.lastSeenAt) > 0 ? Number(row.lastSeenAt) : 0;
  if (lastSeen) bits.push(`last seen ${new Date(lastSeen).toISOString()}`);
  return bits;
}

/**
 * One candidate as owner-readable text — its LABEL,
 * a `(live)`/`(old)` word and its state words — unless the label ALREADY carries a policy qualifier
 * (`box-a (old)` reads as itself, so a production refusal does not stutter `box-a (old) (old)`). The id
 * never appears.
 */
function _candidateFact(row) {
  const label = _labelWithoutId(row);
  const words = _stateWords(row);
  if (QUALIFIED_LABEL.test(label)) return words.length ? `${label} (${words.join(', ')})` : label;
  return `${label} (${[_livenessWord(row), ...words].join(', ')})`;
}

/**
 * The owner-facing label for a successor id no row in hand names — the ONE
 * policy's answer (a registry row, this machine, or a proven successor's label), else the fixed word
 * `another machine`. The id is NEVER returned. Read lazily, so this file's only load-time require
 * stays the shared policy.
 */
function _successorLabel(id) {
  try {
    const { machineOwnerName } = require('./machine-owner-label');
    return machineOwnerName(id, { fallback: ANOTHER }) || ANOTHER;
  } catch {
    return ANOTHER; // expected: an unwired registry names no machine
  }
}

/**
 * The `machine_replaced` refusal for a row whose
 * probe last saw a DIFFERENT instance id answer (`healthDetail === 'identity_changed'` plus
 * `peer.observedInstanceId`), or null. The row is pinned to an id its url no longer answers, so
 * dialling it can only fail — name the replacement instead. The SENTENCE names both rows by LABEL
 * (never an id); the ids a caller needs to retry ride in the data fields `instanceId` / `replacedBy`.
 *
 * @param {object} row         the row the caller's id matched
 * @param {Array<object>} [pool]  every candidate, so a successor that IS a pool row is named by it
 */
function _replacedRefusal(row, pool) {
  if (!row || _rowLabel(row, 'healthDetail') !== 'identity_changed') return null;
  const peer = row.peer && typeof row.peer === 'object' ? row.peer : {};
  const next = _rowLabel(peer, 'observedInstanceId');
  if (!next) return null; // a mismatch with no answering id names no replacement — fall through as before
  const match = (Array.isArray(pool) ? pool : [])
    .find((candidate) => candidate !== row && _rowLabel(candidate, 'instanceId') === next);
  const newLabel = match ? _labelWithoutId(match) : _successorLabel(next);
  return {
    code: 'machine_replaced',
    message: `${_labelWithoutId(row)} changed identity; it now answers as ${newLabel}`,
    instanceId: _rowLabel(row, 'instanceId'),
    replacedBy: next,
  };
}

/**
 * The `healthDetail` values that PROVE a row is stale — a probe
 * saw a different box answer its url (`identity_changed`), or its id was re-keyed away (`superseded`).
 * Any other state (an unreachable host, a disabled row) is NOT proof of replacement, so a tie that
 * includes one is not a live-member tie.
 */
const STALE_DETAILS = new Set(['identity_changed', 'superseded']);

/**
 * The live-member tie rule. When a LABEL tie has EXACTLY ONE connected
 * candidate and EVERY other candidate is proven stale (`healthDetail ∈ STALE_DETAILS`), the connected
 * member wins: `{row, via, resolved_from}` names the stale ids the caller skipped. Any other tie is not
 * a live-member tie — `null`, so the caller keeps its `machine_ambiguous` refusal. A winner is never the
 * caller's own row (that carries no `connected` flag), so it is always a pool row.
 *
 * @param {Array<object>} matches  the tied candidates
 * @param {string} via             the resolution step's name (unchanged in the returned shape)
 * @returns {{row: object, via: string, resolved_from: string[]}|null}
 */
function _liveTie(matches, via) {
  const live = matches.filter((row) => row && row.connected === true);
  if (live.length !== 1) return null;
  const others = matches.filter((row) => row !== live[0]);
  if (others.length === 0) return null;
  if (!others.every((row) => STALE_DETAILS.has(_rowLabel(row, 'healthDetail')))) return null;
  return { row: live[0], via, resolved_from: others.map((row) => _rowLabel(row, 'instanceId')) };
}

/** The ids a caller needs to retry, kept OUT of the message text. */
function _candidates(matches) {
  return matches.map((row) => ({
    instanceId: _rowLabel(row, 'instanceId'),
    label: _labelWithoutId(row),
    role: _rowLabel(row, 'labelRole'),
  }));
}

/** The `machine_unknown` message: every pool member, by label, with its relay labels and coordinator mark. */
function _unknownMessage(list, name, coordinatorId, excludeLabels) {
  const members = list
    .map((row) => {
      const base = _labelWithoutId(row);
      const labels = relayLabelsOf(row, { excludeLabels });
      const aka = labels.length ? ` (aka ${labels.join(', ')})` : '';
      const isCoordinator = coordinatorId && _rowLabel(row, 'instanceId') === coordinatorId;
      return `${base}${aka}${isCoordinator ? ' [coordinator]' : ''}`;
    })
    .filter(Boolean)
    .join(', ');
  return {
    code: 'machine_unknown',
    message: `no pool member matches '${name}' (members: ${members})`,
    candidates: _candidates(list),
  };
}

/**
 * Resolve `wanted` to ONE pool member, in this order, stopping at the first step with
 * any match —
 *   1. exact `instanceId`;
 *   2. a UNIQUE case-insensitive match on `displayName` (a NON-unique one falls through, as today);
 *   3. a UNIQUE case-insensitive match on `baseDisplayName` (else `displayName`);
 *   4. a case-insensitive RELAY LABEL (`relayLabelsOf`, honouring `opts.excludeLabels`);
 *   5. the word `coordinator` -> the row whose `instanceId === opts.coordinatorId` (or `opts.self`).
 *
 * A tie at step 2 or 3 that is EXACTLY ONE row marked `connected:true`
 * plus any number of rows whose `healthDetail ∈ {identity_changed, superseded}` is NOT ambiguous — the
 * connected member wins and the answer carries `resolved_from: [<stale ids>]`. Every other tie stays
 * `machine_ambiguous`, listing each candidate's id and state.
 *
 * `opts.self` ({instanceId, displayName, relayOrigins?}) is a candidate in steps 1-4, so a caller that
 * names ITSELF resolves to `{self:true}` rather than dialling a same-named peer. One match that is a
 * pool row -> `{row, via}` (plus `resolved_from` for a tie); one that is self -> `{self:true, via}`;
 * two or more -> `machine_ambiguous`; none -> `machine_unknown` naming every pool member (with `(aka …)`
 * and `[coordinator]`).
 *
 * A row source that never ran the label disambiguation (a raw registry read, a link-only row) carries no `baseDisplayName`:
 * it behaves as if `baseDisplayName === displayName`. NO fuzzy matching.
 *
 * Pure: no clock, no registry, no transport. The caller owns the `_namedError` throw, so a refusal
 * rides the same error frame as every other relay refusal.
 *
 * @param {Array<object>} rows     the enabled pool members
 * @param {string} wanted          the caller's `target` name (an instance id, label or relay label)
 * @param {{self?: object, coordinatorId?: string, excludeLabels?: string[]}} [opts]
 * @returns {{row: object, resolved_from?: string[]}|{self: true, via: string}|{code: string, message: string}}
 */
function resolveMachineRef(rows, wanted, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const excludeLabels = Array.isArray(options.excludeLabels) ? options.excludeLabels : [];
  const coordinatorId = options.coordinatorId == null ? '' : String(options.coordinatorId);
  const selfSource = options.self && typeof options.self === 'object' ? options.self : null;
  const list = Array.isArray(rows) ? rows.filter((row) => row && typeof row === 'object') : [];
  // opts.self rides steps 1-4 as a row whose origins are its own relay origins.
  const selfRow = selfSource
    ? {
      instanceId: selfSource.instanceId,
      displayName: selfSource.displayName,
      peer: { relayOrigins: Array.isArray(selfSource.relayOrigins) ? selfSource.relayOrigins : [] },
    }
    : null;
  // A row list that also carries this machine's OWN row must not turn a self match into an ambiguity:
  // self wins, and the duplicate row is dropped from the candidates (never from the members list).
  const selfId = selfRow ? _rowLabel(selfRow, 'instanceId') : '';
  const candidates = selfRow
    ? [selfRow, ...list.filter((row) => !selfId || _rowLabel(row, 'instanceId') !== selfId)]
    : list.slice();

  const name = String(wanted == null ? '' : wanted).trim();
  if (!name) return _unknownMessage(list, name, coordinatorId, excludeLabels);
  const lower = name.toLowerCase();
  const resolve = (match, via) => (match === selfRow ? { self: true, via } : { row: match, via });
  // The refusal names each candidate by its LABEL, a `(live)`/`(old)` word and its state —
  // never an instance id. The ids a caller needs to retry ride in the machine-readable `candidates`
  // field, not the message text.
  const ambiguous = (matches) => ({
    code: 'machine_ambiguous',
    message: `'${name}' matches ${matches.length} pool members: `
      + `${matches.map((match) => _candidateFact(match)).join(', ')}; `
      + 'name one by its label',
    candidates: _candidates(matches),
  });

  // (1) exact instance id
  const byId = candidates.filter((row) => _rowLabel(row, 'instanceId') === name);
  if (byId.length === 1) {
    // The id is pinned to a row that now answers for a DIFFERENT box — name the replacement
    // instead of handing back a row that can never be dialled under this id.
    const replaced = _replacedRefusal(byId[0], candidates);
    if (replaced) return replaced;
    return resolve(byId[0], 'id');
  }
  if (byId.length > 1) return ambiguous(byId);

  // (2) a UNIQUE case-insensitive displayName; a NON-unique one falls through to the base label.
  const byDisplay = candidates.filter((row) => _rowLabel(row, NAME_FIELD).toLowerCase() === lower);
  if (byDisplay.length === 1) return resolve(byDisplay[0], 'display');
  // A label tie that is one LIVE link over proven-stale rows is not an ambiguity — the live
  // member wins. A tie that does not qualify falls through to the base label, exactly as before.
  if (byDisplay.length > 1) {
    const live = _liveTie(byDisplay, 'display');
    if (live) return live;
  }

  // (3) a unique base label (never disambiguated -> the base IS the display label).
  const byBase = candidates.filter(
    (row) => (_rowLabel(row, BASE_FIELD) || _rowLabel(row, NAME_FIELD)).toLowerCase() === lower,
  );
  if (byBase.length === 1) return resolve(byBase[0], 'base');
  if (byBase.length > 1) return _liveTie(byBase, 'base') || ambiguous(byBase);

  // (4) a relay label (the first DNS label of an advertised origin).
  const byRelay = candidates.filter((row) => relayLabelsOf(row, { excludeLabels }).includes(lower));
  if (byRelay.length === 1) return resolve(byRelay[0], 'relay_label');
  if (byRelay.length > 1) return ambiguous(byRelay);

  // (5) the role word `coordinator`.
  if (lower === 'coordinator' && coordinatorId) {
    const match = candidates.find((row) => _rowLabel(row, 'instanceId') === coordinatorId);
    if (match) return resolve(match, 'role');
  }

  return _unknownMessage(list, name, coordinatorId, excludeLabels);
}

/**
 * Resolve `wanted` to ONE pool member — the relay's own view of
 * `resolveMachineRef`. Return shapes are unchanged (`{row}` | `{code, message}`): a resolved row, or
 * the `machine_ambiguous` / `machine_unknown` refusal. A `{self:true}` answer (only possible when
 * `opts.self` is passed) maps to `relay_target_is_caller`, the same refusal the relay has always sent
 * for its own machine. A live-member win additionally carries `resolved_from` (the stale ids).
 *
 * @param {Array<object>} rows     the enabled pool members
 * @param {string} wanted          the caller's `target` name (an instance id, label or relay label)
 * @param {{self?: object, coordinatorId?: string, excludeLabels?: string[]}} [opts]
 * @returns {{row: object, resolved_from?: string[]}|{code: string, message: string}}
 */
function resolveMemberByName(rows, wanted, opts) {
  const resolved = resolveMachineRef(rows, wanted, opts || {});
  if (resolved.self) {
    const name = String(wanted == null ? '' : wanted).trim();
    return { code: 'relay_target_is_caller', message: `'${name}' is the calling machine; run it locally with Bash/Read` };
  }
  if (resolved.row) {
    return resolved.resolved_from ? { row: resolved.row, resolved_from: resolved.resolved_from } : { row: resolved.row };
  }
  return { code: resolved.code, message: resolved.message };
}

module.exports = { uniqueMachineLabels, relayLabelsOf, memberNameView, resolveMachineRef, resolveMemberByName };
