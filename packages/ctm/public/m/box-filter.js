// Phone box filter.
//
// A phone paired with a hub lists sessions from several computers ("boxes"): a local row is this
// machine's own, a relayed row carries the box that owns it, and every card already draws that box as
// a chip (`phoneMachineChip`, public/m/app.js). Once there is more than one box the list interleaves
// them, so the Status (Home) and Agents tabs get ONE control that narrows the list to a single box.
//
// Two rules this module owns, and nothing else:
//   * the control exists ONLY when the current list spans more than one box -- a one-box phone (a dev
//     instance, a phone paired with one Mac) renders no markup at all;
//   * the choice is remembered (localStorage, feature-detected and try/caught) and is dropped back to
//     "All boxes" when the remembered box owns no session in the list being drawn -- a stale box can
//     never leave the phone looking at an empty screen it did not ask for.
//
// Classic script: public/m/index.html loads it before /m/app.js, public/m/sw.js precaches it, and
// server/init/12.js carries its bytes in the MOBILE asset epoch. Exposes window.CTMBoxFilter.
//
// The machine facts come from the SAME two fields the card's chip reads (public/m/app.js
// `phoneMachineFacts`: `meta.machine` / `meta.machineName`, else the row itself), so the filter and the
// chip can never disagree about which box a card belongs to. A local row's machine field is '' (the hub
// stamps `machineSelf`), and it is the phone's own box: SELF_ID.
//
// The box IDENTITY helpers — `SELF_LABEL`, `machineFacts`, `machineLabel`, `selfLabel`
// and the options plumbing the counts ride on — live in public/m/box-self.js, which index.html
// loads FIRST (one implementation, one fallback order, shared with the More tab). This module keeps its
// own callers working by re-exporting them unchanged.
(function (root, factory, createPainter) {
  // A Node test requires this file directly, where the page's CTMBoxSelf global is not set, so the
  // sibling module is resolved relatively there; in the browser the global is already present.
  const Self = (root && root.CTMBoxSelf)
    || (typeof module === 'object' && module.exports ? require('./box-self.js') : null) || {};
  const api = factory(root, createPainter(), Self);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMBoxFilter = api;
})(typeof window !== 'undefined' ? window : globalThis, function createBoxFilterModule(root, paint, Self) {
  'use strict';

  const STORAGE_KEY = 'ctm.mobile.boxFilter';
  const ALL = null;            // the selection that keeps every box (what "All boxes" stores: nothing)
  const SELF_ID = '__self__';  // this machine's own sessions (a local row's machine field is '')
  const ALL_TOKEN = '__all__'; // the DOM token for ALL; an instance id is never a bare '__all__'
  // The shared box-identity helpers — label ladder (`ownerLabelOf`) and stale-row test
  // (`isOldRow`) included — live in public/m/box-self.js and are re-exported below unchanged, never re-derived here.
  const { SELF_LABEL, machineFacts, machineLabel, selfLabel, ownerLabelOf: labelOf, isOldRow, machineEntryLabel } = Self;

  /** The card's box key: its instance id, or SELF_ID for this machine's own rows. */
  function machineKey(card) {
    return machineFacts(card).machine || SELF_ID;
  }

  /**
   * PURE. A box's short label, read from its instance id: strip a leading `ctm-`, then a
   * trailing `-<port>` (or `-<port>-<hex>`), then a trailing `.local`. `ctm-Example-Box.local-3456` →
   * `Example-Box`; `ctm-ABC123-3456-1a2c9c` → `ABC123`; no id at all → ''. This reader stays for
   * the callers that already speak its vocabulary (the wake-target lines); a CHIP label no longer
   * falls back to it — that is the shared label ladder (`machineEntryLabel`).
   */
  function shortBoxLabel(instanceId) {
    let id = String(instanceId == null ? '' : instanceId).trim();
    if (!id) return '';
    if (id.slice(0, 4) === 'ctm-') id = id.slice(4);
    id = id.replace(/-\d+(-[0-9a-f]+)?$/i, '');
    id = id.replace(/\.local$/i, '');
    return id;
  }

  /**
   * PURE. The machine chip's markup for one card: the builder app.js's `phoneMachineChip`
   * used to hold inline. It moved here so the phone app's frozen top-level function (`public/m/app.js`
   * `::<anon>`, its file-size/function-size ratchet) does not grow; app.js now calls this and keeps a
   * one-line wrapper. `facts` is what app.js's `phoneMachineFacts` returns
   * (`{machine, name, health, self}` — all strings plus the `self` flag) and `esc` is the caller's
   * escaper, so the output is byte-for-byte what the inline builder produced:
   *   * no machine on the row → '' (a local row stays byte-identical to its pre-hub render),
   *     unless the hub stamped machineSelf — then the quiet self chip;
   *   * otherwise the box chip, with the `unreachable` class + `⚠` and the four-state titles.
   */
  function machineChipHtml(facts, esc) {
    const f = facts || {};
    const encode = typeof esc === 'function' ? esc : defaultEsc;
    const machine = f.machine || '';
    const name = f.name || '';
    if (!machine) {
      if (!(f.self && name)) return '';
      const selfTitle = `Runs on ${name} (this machine)`;
      return `<span class="machine-chip machine-chip-self" title="${encode(selfTitle)}" aria-label="${encode(selfTitle)}" data-machine-name="${encode(name)}" data-machine-health="">${encode('◈ ' + name)}</span>`;
    }
    const label = labelOf({ machineName: name, instanceId: machine }, Self.UNNAMED);
    const health = f.health || '';
    const unreachable = health === 'unreachable';
    const title = unreachable ? `Runs on ${label} — unreachable (showing its last known state)` : health === 'restarting' ? `Runs on ${label} — restarting (reconnecting)` : `Runs on ${label}`;
    return `<span class="machine-chip${unreachable ? ' unreachable' : ''}" title="${encode(title)}" aria-label="${encode(title)}"`
      + ` data-machine-name="${encode(label)}" data-machine-health="${encode(health)}">${encode((unreachable ? '⚠ ' : '◈ ') + label)}</span>`;
  }

  /**
   * PURE. The enabled boxes the phone should offer, from the standup snapshot's `machines`
   * and the new-session sheet's `/api/machines` rows, keyed by `instanceId` — the same key
   * `optionList` filters on. The `/api/machines` entry wins for an id both lists carry (it is the
   * richer row); snapshot-only boxes keep their place, in snapshot order.
   */
  function mergeMachines(snapshotMachines, apiMachines) {
    const byId = new Map();
    const add = (machines, overwrite) => {
      for (const machine of Array.isArray(machines) ? machines : []) {
        const id = String((machine && machine.instanceId) || '').trim();
        if (!id) continue;
        if (overwrite || !byId.has(id)) byId.set(id, machine);
      }
    };
    add(snapshotMachines, false);
    add(apiMachines, true);
    return [...byId.values()];
  }

  // The registry's "this box is here" vocabulary (lib/machine-registry/init/01.js). Any other value —
  // unreachable, unhealthy, unknown, '' — is a box the phone cannot claim to have covered.
  const REACHABLE_HEALTH = new Set(['reachable', 'restarting']);

  // How old an unreachable, card-less row must be before its own
  // away chip is noise. A stale registry row the hub cannot reach and that owns no card — one whose
  // `lastSeenAt` is this far behind (or 0/absent, i.e. NEVER seen) — gets no chip of its own, even when
  // nothing (fingerprint/alias) ties it to a live row. It still rides `uncoveredBoxes`/`coverageNote`,
  // so the status line can name it. A row seen inside the window keeps its honest away chip (the
  // contract: a box that went away a moment ago is worth a chip; one gone for days is not).
  const AWAY_STALE_MS = 24 * 60 * 60 * 1000;

  /**
   * PURE. True when a machine row must NOT draw its own away chip: the row (or its
   * fold group's canonical row) is unreachable/unknown AND owns no card here AND was never seen
   * (`lastSeenAt` 0/absent) or was last seen more than `AWAY_STALE_MS` ago. `ownsCards` is the
   * caller's already-computed "this group has a card" bit; `now` is injectable for a deterministic test.
   */
  function awayRowHidden(entry, ownsCards, now) {
    if (ownsCards) return false;
    const health = String((entry && entry.health) || '').trim() || 'unknown';
    if (REACHABLE_HEALTH.has(health)) return false;
    const seen = Number(entry && entry.lastSeenAt);
    if (!Number.isFinite(seen) || seen <= 0) return true; // never seen: nothing to say
    return (Number(now) || 0) - seen > AWAY_STALE_MS;
  }

  // ── Fold: one machine, several registry rows ──────────────────────────────────────────────────
  // A re-mint (a data-dir move changed the host fingerprint) leaves the registry TWO rows for ONE
  // machine: the live id and a stale prior id ("box-b (ctm-…-3456)" beside "box-b (ctm-…-1a2c9c)").
  // The phone drew both as chips — their display names collide, so `uniqueChipLabels` appended the id,
  // which is exactly why the id showed — and tapping the stale one listed nothing ("Nothing running")
  // while the live chip sat off-screen. Nothing below names a machine: the DATA says which rows are one
  // machine, and the group keeps ONE canonical id. A row source that carries no grouping field is
  // untouched (every id is its own group), so a machine-less or alias-less hub reads byte-for-byte as
  // before.

  /** The row's non-empty member-key digest (`memberKeyFingerprint`, the /api/machines projection), '' when it carries none. */
  function machineFingerprint(machine) {
    return String((machine && (machine.memberKeyFingerprint || machine.member_key_fingerprint)) || '').trim();
  }

  /** Every PRIOR id the row itself names — its alias list and its prior-instance fields. A bare id, or an object read for its own id. */
  function machineAliasIds(machine) {
    if (!machine || typeof machine !== 'object') return [];
    const ids = [];
    const push = (value) => {
      const raw = value && typeof value === 'object'
        ? (value.instanceId || value.id || value.priorInstanceId || value.prior_instance_id)
        : value;
      const id = String(raw == null ? '' : raw).trim();
      if (id && !ids.includes(id)) ids.push(id);
    };
    push(machine.priorInstanceId); push(machine.prior_instance_id);
    push(machine.previousInstanceId); push(machine.previous_instance_id);
    for (const field of ['aliases', 'priorIds', 'prior_ids', 'previousIds', 'previous_ids', 'oldIds', 'old_ids']) {
      const value = machine[field];
      if (Array.isArray(value)) for (const entry of value) push(entry);
    }
    return ids;
  }

  /** The reachability rank a canonical pick minimises: 0 reachable/restarting, 1 anything else. */
  function healthRank(machine) {
    return REACHABLE_HEALTH.has(String((machine && machine.health) || '').trim()) ? 0 : 1;
  }

  /** PURE. Canonical order — reachable over unreachable, then most recent `lastSeenAt`, then the id a card already names, then the id itself. */
  function compareCanonical(a, b, byId, cardKeys) {
    const rank = healthRank(byId.get(a)) - healthRank(byId.get(b));
    if (rank) return rank;
    const seen = (Number((byId.get(b) || {}).lastSeenAt) || 0) - (Number((byId.get(a) || {}).lastSeenAt) || 0);
    if (seen) return seen;
    const owns = (cardKeys.has(a) ? 0 : 1) - (cardKeys.has(b) ? 0 : 1);
    if (owns) return owns;
    return a < b ? -1 : a > b ? 1 : 0;
  }

  /**
   * PURE. Group the machine rows that describe the SAME machine and choose one canonical id per group.
   * Two rows are one machine when the data says so: a shared NON-EMPTY `memberKeyFingerprint`, or one
   * id appearing in the other's own prior-id/alias list. `cards` only breaks a canonical tie (the id a
   * card already names wins). Returns `{canonicalIdOf, byId, groups}`; an id in no group maps to itself.
   */
  function foldMachines(cards, machines) {
    const rows = (Array.isArray(machines) ? machines : []).filter((m) => m && String(m.instanceId || '').trim());
    const cardKeys = new Set();
    for (const card of Array.isArray(cards) ? cards : []) cardKeys.add(machineKey(card));
    const byId = new Map();
    const parent = new Map();
    const ensure = (id) => { if (!parent.has(id)) parent.set(id, id); };
    const find = (id) => {
      let root = id;
      while (parent.get(root) !== root) root = parent.get(root);
      while (parent.get(id) !== root) { const next = parent.get(id); parent.set(id, root); id = next; }
      return root;
    };
    const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra, rb); };
    for (const row of rows) { const id = String(row.instanceId).trim(); ensure(id); if (!byId.has(id)) byId.set(id, row); }
    const byFingerprint = new Map();
    for (const row of rows) {
      const fingerprint = machineFingerprint(row);
      if (!fingerprint) continue;
      if (!byFingerprint.has(fingerprint)) byFingerprint.set(fingerprint, []);
      byFingerprint.get(fingerprint).push(String(row.instanceId).trim());
    }
    for (const ids of byFingerprint.values()) for (let i = 1; i < ids.length; i += 1) union(ids[0], ids[i]);
    for (const row of rows) {
      const id = String(row.instanceId).trim();
      for (const alias of machineAliasIds(row)) { ensure(alias); union(id, alias); }
    }
    const roots = new Map();
    for (const id of parent.keys()) { const root = find(id); if (!roots.has(root)) roots.set(root, []); roots.get(root).push(id); }
    const canonicalIdOf = new Map();
    const groups = [];
    for (const ids of roots.values()) {
      const canonicalId = ids.slice().sort((a, b) => compareCanonical(a, b, byId, cardKeys))[0];
      for (const id of ids) canonicalIdOf.set(id, canonicalId);
      groups.push({ canonicalId, ids, entry: byId.get(canonicalId) || null });
    }
    return { canonicalIdOf, byId, groups };
  }

  /** PURE. The fold's canonical id for one id (identity when nothing grouped it). */
  function canonicalIdFor(fold, id) {
    return (fold && fold.canonicalIdOf.get(id)) || id;
  }

  /**
   * PURE. The enabled boxes the list did NOT cover: a registered box whose health is not
   * reachable/restarting (`REACHABLE_HEALTH`) and that owns NO card in `cards` — the same key rule
   * `optionList` uses, so a box with a count-0 away chip is exactly the box named here. An
   * `old` row is not a box the phone can be missing — it is hidden, exactly as in `optionList`.
   * Returns `[{id, label, health}]`, in `machines` order.
   */
  function uncoveredBoxes(cards, machines) {
    const machineList = Array.isArray(machines) ? machines : [];
    const fold = foldMachines(cards, machineList);
    const owned = new Set();
    for (const card of Array.isArray(cards) ? cards : []) owned.add(canonicalIdFor(fold, machineKey(card)));
    const out = [];
    const seen = new Set();
    for (const machine of machineList) {
      const id = String((machine && machine.instanceId) || '').trim();
      if (!id) continue;
      const canonical = canonicalIdFor(fold, id);
      if (seen.has(canonical)) continue; // one entry per FOLD GROUP, under its canonical id
      seen.add(canonical);
      if (owned.has(canonical)) continue;
      if (isOldRow(machine)) continue; // A stale duplicate is hidden, not a box the phone is missing
      const entry = fold.byId.get(canonical) || machine;
      const health = String((entry && entry.health) || '').trim() || 'unknown';
      if (REACHABLE_HEALTH.has(health)) continue;
      out.push({ id: canonical, label: machineEntryLabel(entry, canonical), health });
    }
    return out;
  }

  /**
   * PURE. The status line's coverage suffix, '' when every box was covered.
   * With a query: ` · not searched: A, B (unreachable)` — the health word is the shared health, and
   * is omitted when the boxes disagree or when the list is truncated to `A, B +N` (more than two).
   * With no query the shapes are ` · A unreachable` / ` · A, B unreachable` / ` · A, B +N unreachable`.
   */
  function coverageNote(uncovered, options) {
    const list = Array.isArray(uncovered) ? uncovered : [];
    if (!list.length) return '';
    // The entry's own label first (`uncoveredBoxes` always sets one); an entry that carries
    // only an id is named by the shared ladder over that id — a name, never the id.
    const names = list.map((box) => String((box && box.label) || '').trim()
      || labelOf({ instanceId: box && box.id }, 'unknown box'));
    const shown = names.length > 2 ? `${names[0]}, ${names[1]} +${names.length - 2}` : names.join(', ');
    if (!(options && options.query)) return ` · ${shown} unreachable`;
    const health = String((list[0] && list[0].health) || '').trim();
    const shared = names.length <= 2 && health
      && list.every((box) => String((box && box.health) || '').trim() === health);
    return ` · not searched: ${shown}${shared ? ` (${health})` : ''}`;
  }

  // A fleet search member whose status
  // is not 'ok' is NAMED on the phone, never dropped (OpenSearch skip_unavailable / Solr partialResults).
  const FLEET_STATUS_WORD = { timeout: 'timed out' };
  /** PURE: one line per search member whose status !== 'ok' — `Not searched: <name> (<word>)` (word = the status, `timed out` for timeout), or `<name>: results from <age> ago` when stale (coarse age from `as_of` ms: `N min` / `N h`). [] for a non-array, an empty list or all-ok. Name = the label ladder over machine_name/machine_id, never an id; `now` is injectable for a deterministic test. */
  function fleetCoverageLines(machinesStatus, now) {
    if (!Array.isArray(machinesStatus)) return [];
    const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const lines = [];
    for (const machine of machinesStatus) {
      const status = String((machine && machine.status) || '').trim().toLowerCase();
      if (!status || status === 'ok') continue; // a row with no status is not a member report
      const id = String((machine && machine.machine_id) || '').trim();
      const name = labelOf({ machineName: machine && machine.machine_name, instanceId: id }, 'unknown box');
      if (status !== 'stale') { lines.push(`Not searched: ${name} (${FLEET_STATUS_WORD[status] || status})`); continue; }
      const ms = Number(machine && machine.as_of);
      const minutes = Math.max(0, Math.floor((at - ms) / 60000));
      lines.push(Number.isFinite(ms) && ms > 0 ? `${name}: results from ${minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`} ago` : `${name}: results may be out of date`);
    }
    return lines;
  }

  /**
   * PURE. One entry per box this list should offer, in display order: this machine first (its own
   * sessions come first everywhere else on the phone), then the other boxes by label. `count` is the
   * number of cards the box owns.
   *
   * The optional
   * `machines` list — the ENABLED registered boxes the standup snapshot carries
   * (`{instanceId, displayName, health}`, server/parts/19-mark-server.js) — adds a `count: 0` entry for
   * every enabled box that owns NO card here. The fix: a registered box with nothing
   * running on it used to vanish from the picker, so a phone could not tell "no sessions" from "box
   * gone". Such an entry is marked `away: true` and carries the registry's `health` for the chip's
   * title. A box that owns cards keeps exactly the entry it always had (the `machines` entry for it is
   * skipped), and with no `machines` the answer is byte-for-byte what it was before.
   *
   * `opts.selfLabel` names
   * THIS machine's chip — never the first self card's `machineName`, which a startup-task placeholder
   * leaves blank — and `opts.countCard(card)` decides which cards each count counts, so a chip's number
   * can equal the tiles' (running + needs_you + recent) while the tap still filters EVERY card.
   */
  function optionList(cards, machines, opts = {}) {
    const options = Self.optsOf(opts);           // One implementation, in box-self.js
    const selfName = Self.chipSelfName(options);
    const countCard = Self.countCardOf(options);
    const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now(); // injectable clock
    const list = Array.isArray(cards) ? cards : [];
    const machineList = Array.isArray(machines) ? machines : [];
    const fold = foldMachines(list, machineList); // One entry per machine, under its canonical id
    const canon = (id) => canonicalIdFor(fold, id);
    const byKey = new Map();
    for (const card of list) {
      const key = canon(machineKey(card));
      const add = countCard(card) ? 1 : 0;
      const entry = byKey.get(key);
      if (entry) { entry.count += add; continue; }
      byKey.set(key, { id: key, label: key === SELF_ID ? selfName : machineLabel(card), count: add });
    }
    const urlById = new Map();                   // A chip's distinguishing word comes from its box's own url
    for (const machine of machineList) {
      const id = String((machine && machine.instanceId) || '').trim();
      if (!id) continue;
      const canonical = canon(id);
      const url = String((machine && machine.url) || '').trim();
      if (url && !urlById.has(canonical)) urlById.set(canonical, url);
      if (byKey.has(canonical)) continue; // a box that owns cards keeps its counted entry (under its canonical id)
      if (isOldRow(machine)) continue;    // A stale duplicate row is hidden from a status list
      // No display name still gets a readable chip — the id's short form, never blank.
      // The label comes from the GROUP's canonical row, so a folded-away stale row never labels it.
      const entry = fold.byId.get(canonical) || machine;
      // An unreachable card-less row the hub has not seen for a day (or never) is stale
      // noise — no chip of its own. It still rides uncoveredBoxes/coverageNote (which do not apply this).
      if (awayRowHidden(entry, false, now)) continue;
      const label = (machineEntryLabel(entry, canonical) || canonical).trim();
      byKey.set(canonical, {
        id: canonical,
        label: label || canonical,
        count: 0,
        away: true,
        health: String((entry && entry.health) || '').trim() || 'unknown',
      });
    }
    // No two chips may show the same visible label — the self chip reads
    // "<name> · this computer", a colliding peer "<name> · port 4830" (its url), and a label no one
    // shares is left untouched. One implementation, in box-self.js.
    const entries = Self.uniqueChipLabels([...byKey.values()], { selfId: SELF_ID, urlById });
    const rank = (entry) => (entry.id === SELF_ID ? 0 : 1);
    return entries.sort((a, b) => rank(a) - rank(b)
      || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  }

  /** The control exists only when the boxes on offer span more than one (this machine counts as one). */
  function shouldShow(cards, machines) {
    return optionList(cards, machines).length > 1;
  }

  /**
   * PURE. The selection to draw `cards` with: the remembered box when the list still holds sessions for
   * it, else ALL ('' / null / an id no card in this list carries are all "All boxes").
   */
  function resolveSelection(cards, stored, machines) {
    if (typeof stored !== 'string' || !stored) return ALL;
    const options = optionList(cards, machines);
    if (options.some((option) => option.id === stored)) return stored;
    // A remembered selection that names a FOLDED id resolves to that machine's canonical id.
    const canonical = canonicalIdFor(foldMachines(cards, machines), stored);
    return canonical !== stored && options.some((option) => option.id === canonical) ? canonical : ALL;
  }

  /** PURE. Does this card belong to the selected box? ALL keeps every card. The card's id and the selection are read under the same fold. */
  function matches(card, selection, machines) {
    if (selection === ALL || selection == null) return true;
    if (!Array.isArray(machines) || !machines.length) return machineKey(card) === selection;
    const fold = foldMachines([card], machines);
    return canonicalIdFor(fold, machineKey(card)) === canonicalIdFor(fold, selection);
  }

  /**
   * PURE. The cards to draw. With no explicit `selection` the remembered one is read and resolved
   * against THIS list, so every caller gets the same fall-back rule without repeating it.
   */
  function filterCards(cards, selection, machines) {
    const list = Array.isArray(cards) ? cards : [];
    const chosenRaw = selection === undefined ? resolveSelection(list, readSelection(), machines) : selection;
    if (chosenRaw == null) return list.slice();
    const fold = foldMachines(list, machines); // Cards under ANY id of the selected group match
    const chosen = canonicalIdFor(fold, chosenRaw);
    return list.filter((card) => canonicalIdFor(fold, machineKey(card)) === chosen);
  }

  /** The plain label an honest empty-state sentence uses: the row's un-suffixed name, else the id's short form, else the id. */
  function emptyStateLabel(machine, id) {
    const name = String((machine && (machine.baseDisplayName || machine.displayName)) || '').trim();
    return name || shortBoxLabel(id) || id;
  }

  /**
   * PURE. The HONEST empty-state text for a selected box that owns no card
   * here, or '' when the caller should keep its own default ("Nothing running"). A box the phone cannot
   * reach — an away/unreachable/unhealthy registered row — can never say "Nothing running": its
   * sessions simply cannot be listed right now. A reachable box with genuinely zero sessions returns ''
   * (the caller's "Nothing running" is the truth there). `selection` is the resolved selection (ALL /
   * SELF_ID / a specific id, folded id included); `cards` is the whole list, `machines` the merged rows.
   */
  function emptyStateFor(selection, cards, machines) {
    if (selection == null || selection === ALL || selection === SELF_ID) return '';
    const list = Array.isArray(cards) ? cards : [];
    const machineList = Array.isArray(machines) ? machines : [];
    const fold = foldMachines(list, machineList);
    const chosen = canonicalIdFor(fold, selection);
    if (!chosen || chosen === SELF_ID) return '';
    if (list.some((card) => canonicalIdFor(fold, machineKey(card)) === chosen)) return '';
    const entry = fold.byId.get(chosen)
      || machineList.find((machine) => String((machine && machine.instanceId) || '').trim() === chosen)
      || null;
    if (!entry) return ''; // no registered row: nothing to be honest about, keep the caller's default
    const health = String((entry && entry.health) || '').trim() || 'unknown';
    if (REACHABLE_HEALTH.has(health)) return '';
    return `Can't reach ${emptyStateLabel(entry, chosen)} — its sessions can't be listed right now`;
  }

  /**
   * PURE. `emptyStateFor` over the REMEMBERED selection, RESOLVED against this list
   * first — the one short call app.js makes at its two empty-state sites. Reading the raw stored id here
   * was the bug: a stored id that is no longer on offer (a folded stale id, or a stale row hidden by
   * `awayRowHidden`) resolves to ALL, the list then shows every card, yet the raw id still answered "Can't reach
   * X". Resolving first makes the sentence agree with the list: ALL / this machine / a reachable box all
   * answer '' (the caller keeps "Nothing running"), and only a genuinely-unreachable SELECTED box speaks.
   */
  function emptyStateForStored(cards, machines) {
    const list = Array.isArray(cards) ? cards : [];
    const machineList = Array.isArray(machines) ? machines : [];
    return emptyStateFor(resolveSelection(list, readSelection(), machineList), list, machineList);
  }

  // ── storage: feature-detected AND wrapped (node's globalThis.localStorage exists with no getItem,
  //    and a private-mode phone throws on setItem; neither may break the page) ──────────────────────

  function isUsableStorage(storage) {
    return !!storage
      && typeof storage.getItem === 'function'
      && typeof storage.setItem === 'function';
  }

  function resolveStorage(candidate) {
    if (candidate !== undefined) return isUsableStorage(candidate) ? candidate : null;
    try {
      return isUsableStorage(root && root.localStorage) ? root.localStorage : null;
    } catch {
      return null; // expected: a denied or sandboxed localStorage getter
    }
  }

  /** The remembered box, or ALL for nothing/unreadable/corrupt. Never throws. */
  function readSelection(storage) {
    const store = resolveStorage(storage);
    if (!store) return ALL;
    let raw = null;
    try {
      raw = store.getItem(STORAGE_KEY);
    } catch {
      return ALL; // expected: a storage that refuses reads
    }
    if (typeof raw !== 'string' || !raw) return ALL;
    try {
      const parsed = JSON.parse(raw);
      return typeof parsed === 'string' && parsed ? parsed : ALL;
    } catch {
      return ALL; // expected: a corrupt or foreign value under our own key
    }
  }

  /** Remembers the box (ALL removes the key). Returns whether the write landed. Never throws. */
  function writeSelection(selection, storage) {
    const store = resolveStorage(storage);
    if (!store) return false;
    try {
      if (typeof selection !== 'string' || !selection) {
        if (typeof store.removeItem === 'function') store.removeItem(STORAGE_KEY);
        else store.setItem(STORAGE_KEY, '');
        return true;
      }
      store.setItem(STORAGE_KEY, JSON.stringify(selection));
      return true;
    } catch {
      return false; // expected: quota, or a storage that refuses writes
    }
  }

  // ── markup ───────────────────────────────────────────────────────────────────────────────────────

  function defaultEsc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /**
   * The chip row: "All boxes" then one chip per box, the selected one pressed. Every interpolated
   * value (a box's display name is server text) goes through the caller's `esc`. Returns '' for a list
   * that spans fewer than two boxes -- the control's own existence rule.
   *
   * An AWAY box (an enabled registered box with no sessions here) draws the same chip with
   * count 0, an extra `box-filter-chip-away` class as the styling hook, and the title
   * `"<name> — away (<health>)"` — the phone says WHY the box is empty instead of hiding it.
   */
  function renderHtml(options, selection, esc) {
    const list = Array.isArray(options) ? options : [];
    if (list.length < 2) return '';
    const escape = typeof esc === 'function' ? esc : defaultEsc;
    const current = selection == null ? ALL : selection;
    let total = 0;
    for (const option of list) total += Number(option.count) || 0;
    const chip = (id, label, count, title, away) => `<button class="box-filter-chip${away ? ' box-filter-chip-away' : ''}" type="button" data-box-filter="${escape(id == null ? ALL_TOKEN : id)}" aria-pressed="${id === current ? 'true' : 'false'}" title="${escape(title)}"><span class="box-filter-chip-label">${escape(label)}</span><span class="box-filter-chip-count">${escape(count)}</span></button>`;
    const titleFor = (option) => (option.away
      ? `${option.label} — away (${option.health || 'unknown'})`
      : `Show only sessions on ${option.label}`);
    return '<div class="box-filter-chips" role="group" aria-label="Filter sessions by box">'
      + chip(ALL, 'All boxes', total, 'Show sessions from every box', false)
      + list.map((option) => chip(option.id, '◈ ' + option.label, option.count, titleFor(option), !!option.away)).join('')
      + '</div>';
  }

  // render() is the host's only writer; the scroller NODE it draws is kept by createChipRowPainter,
  // so a swipe survives a repaint.

  // One delegated listener per host root, with the caller's latest callback read at click time.
  const boundRoots = new WeakSet();
  const rootCallbacks = new WeakMap();

  function selectionFromToken(token) {
    return !token || token === ALL_TOKEN ? ALL : token;
  }

  /** The chip's own element after the caller's re-render, so the tap keeps its focus ring. */
  function focusChip(host, token) {
    if (!host || typeof host.querySelectorAll !== 'function') return;
    const chips = Array.from(host.querySelectorAll('[data-box-filter]'));
    const next = chips.find((chip) => (chip.dataset || {}).boxFilter === token);
    if (!next || typeof next.focus !== 'function') return;
    try {
      next.focus({ preventScroll: true });
    } catch {
      next.focus(); // expected: an engine without the options argument
    }
  }

  /**
   * Idempotent per root: ONE click listener that remembers the chip's box, repaints through the
   * caller's `onSelect`, then re-focuses the chip the re-render just replaced.
   */
  function bind(host, onSelect) {
    if (!host || typeof host.addEventListener !== 'function') return false;
    if (typeof onSelect === 'function') rootCallbacks.set(host, onSelect);
    if (boundRoots.has(host)) return false;
    boundRoots.add(host);
    host.addEventListener('click', (event) => {
      const target = event && event.target;
      const chip = target && typeof target.closest === 'function' ? target.closest('[data-box-filter]') : null;
      if (!chip) return;
      const token = (chip.dataset || {}).boxFilter || '';
      const selection = selectionFromToken(token);
      writeSelection(selection);
      const callback = rootCallbacks.get(host);
      if (typeof callback === 'function') callback(selection);
      focusChip(host, token);
    });
    return true;
  }

  /**
   * Draws the control into `host` for `cards` (the list being listed, NOT the filtered one): the chip
   * row, or nothing at all when the boxes on offer span one. Returns the option list it drew ([] when
   * it drew nothing), so a caller and a test can read the same answer the markup carries.
   *
   * `machines` is the optional enabled-box list — see `optionList`. `opts` is passed
   * straight to `optionList` (`selfLabel`, `countCard`), so the drawn label and the drawn
   * count are the ones the caller asked for.
   */
  function render(host, cards, esc, onSelect, machines, opts) {
    if (!host) return [];
    const options = optionList(cards, machines, opts);
    const show = options.length > 1;
    if (typeof onSelect === 'function') rootCallbacks.set(host, onSelect);
    paint(host, show ? renderHtml(options, resolveSelection(cards, readSelection(), machines), esc) : '');
    if (host.hidden !== undefined) host.hidden = !show;
    if (show) bind(host, onSelect);
    return options;
  }

  return {
    STORAGE_KEY, ALL, SELF_ID, ALL_TOKEN, SELF_LABEL,
    machineFacts, machineKey, machineLabel, selfLabel, shortBoxLabel, mergeMachines, uncoveredBoxes, coverageNote,
    fleetCoverageLines, machineChipHtml,
    foldMachines, emptyStateFor, emptyStateForStored, awayRowHidden,
    optionList, shouldShow,
    resolveSelection, matches, filterCards,
    readSelection, writeSelection,
    renderHtml, render, bind, selectionFromToken,
  };
}, function createChipRowPainter() {
  'use strict';

  // Host writer. It is a
  // separate factory so createBoxFilterModule's own-lines stay under the function-size ratchet, and it is
  // reached only through the UMD call above -- it is NOT a new global. `paintedHtml` is this module's OWN
  // record of the string it last wrote into a host, never `host.innerHTML` (which another writer could
  // have changed in between), so the code can skip a write the DOM already shows.

  const paintedHtml = new WeakMap(); // host -> the exact markup string paint() last wrote into it

  /** The control's scroller inside `host`, or null (first draw, after a hide, or the node test's fake host). */
  function chipRow(host) {
    if (!host || typeof host.querySelector !== 'function') return null;
    try {
      return host.querySelector('.box-filter-chips');
    } catch {
      return null; // expected: a fake host whose querySelector does not accept a selector
    }
  }

  /** Copy only the fields a repaint can change — class, aria-pressed, title, and the two text nodes. */
  function patchChip(chip, fresh) {
    for (const name of ['class', 'aria-pressed', 'title']) {
      const next = fresh.getAttribute(name);
      if (chip.getAttribute(name) !== next) {
        if (next == null) chip.removeAttribute(name);
        else chip.setAttribute(name, next);
      }
    }
    for (const selector of ['.box-filter-chip-label', '.box-filter-chip-count']) {
      const target = typeof chip.querySelector === 'function' ? chip.querySelector(selector) : null;
      const source = fresh.querySelector(selector);
      if (!target || !source) continue;
      if (target.textContent !== source.textContent) target.textContent = source.textContent;
    }
  }

  /**
   * Writes `html` (renderHtml's output, or '' when the control hides) into `host` without replacing the
   * scroller: identical markup writes nothing; the same box tokens patch each chip in place;
   * a changed set of boxes rebuilds the chips INSIDE the same scroller and keeps its scroll position
   * and no scroller yet falls back to a full `innerHTML` write.
   */
  function paint(host, html) {
    if (html === '') {
      if (paintedHtml.get(host) !== '') {
        host.innerHTML = '';
        paintedHtml.set(host, '');
      }
      return;
    }
    const row = chipRow(host);
    if (row && paintedHtml.get(host) === html) return; // Nothing changed, so touch nothing
    if (!row) {
      host.innerHTML = html; // First draw, after a hide, or someone else cleared the host
      paintedHtml.set(host, html);
      return;
    }
    const doc = host.ownerDocument;
    const template = doc && typeof doc.createElement === 'function' ? doc.createElement('template') : null;
    if (!template) {
      host.innerHTML = html; // No DOM parser (the node unit-test's fake host) — write it whole
      paintedHtml.set(host, html);
      return;
    }
    template.innerHTML = html; // parse renderHtml's own output; never hand-build chip attributes again
    const next = template.content && typeof template.content.querySelector === 'function'
      ? template.content.querySelector('.box-filter-chips')
      : null;
    if (!next) {
      host.innerHTML = html;
      paintedHtml.set(host, html);
      return;
    }
    const oldTokens = Array.from(row.children).map((chip) => chip.getAttribute('data-box-filter'));
    const newTokens = Array.from(next.children).map((chip) => chip.getAttribute('data-box-filter'));
    const sameTokens = oldTokens.length === newTokens.length
      && oldTokens.every((token, index) => token === newTokens[index]);
    if (sameTokens) {
      for (let index = 0; index < next.children.length; index += 1) patchChip(row.children[index], next.children[index]);
    } else {
      const chips = Array.from(next.children);
      const before = row.scrollLeft;
      row.replaceChildren(...chips); // The same scroller, only its chips change
      if (row.scrollLeft < before) row.scrollLeft = before; // the browser clamps to the new maximum
    }
    for (const name of ['role', 'aria-label']) { // the scroller's own attributes, only where they differ
      const value = next.getAttribute(name);
      if (row.getAttribute(name) !== value) {
        if (value == null) row.removeAttribute(name);
        else row.setAttribute(name, value);
      }
    }
    paintedHtml.set(host, html);
  }

  return paint;
});
