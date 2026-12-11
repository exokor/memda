#!/usr/bin/env node
'use strict';
// Git's custom merge drivers for the repository's measuring ledgers. These files record test-file counts,
// frozen sizes and review exemptions; entries can disappear with their measured owners. Two branches
// that both moved them produce a semantic conflict git's textual merge cannot see: it
// reports "both modified" for a pair of edits that compose trivially.
//
//   node tools/ledger-merge.js <count|ceiling|union|released> <base> <ours> <theirs> [--import]
//
// This is git's merge-driver contract: read the three stages (%O base, %A ours, %B theirs), write
// the merged document back over %A, and exit 0 on success. A non-zero exit leaves %A exactly as it
// was and tells git this path is conflicted; this script writes %A ONLY on success.
//
// `--import` is the OSS-sync IMPORT direction: the export sync's `ledgerDrivers`
// merges TOOLS into a DESTINATION where the destination is `ours`, and the destination's measuring
// ledgers are its own -- a cap may never GROW there because of tools. The ceiling kind once read
// `ours === base` as "tools moved it" and wrote tools' value over the
// destination's, so a dangling-global freeze cap grew and entries for paths the
// destination does not hold were added. In this mode `ceiling` therefore keeps the DESTINATION's
// document shape: every entry `ours` carries survives, an entry only `theirs` carries is never added,
// and a numeric leaf both sides carry takes the lower value (min-wise). It cannot conflict, so an
// import never leaves a measuring ledger conflicted over a cap. Tools' own merges never pass the
// flag -- it is the sync, and only the sync, that asks for this direction -- so tools-side behaviour
// is unchanged. Every other kind ignores it: only `ledger-ceiling` is passed it today.
// The flag is accepted after the three positionals so a driver materialised into the destination
// before this change (it destructures the first four argv words) ignores it instead of failing.
//
//   count    packages/ctm/lint/test-file-count-baseline.json, packages/agent/lint/test-file-count-baseline.json
//            only the `ceilings.<tier>` numbers are counters: result = ours + theirs - base (a counter
//            the BASE never carried counts as 0 on that side, so a key only one side added takes that
//            side's value, two sides that both added tests sum their additions, and two sides that
//            raised by the same amount add up too). Every other leaf of a count document -- `headroom.<tier>`,
//            `glob`, `reason-*` -- is an ordinary 3-way merge: one side changed -> that side; both
//            sides changed it the same way -> that value; both sides changed it differently -> a real
//            conflict (exit 1). A flat count document with no `ceilings` object (the test-timing
//            and browser-test-timing baselines) is counters all the way down.
//   ceiling  */lint/file-size-baseline.json — a frozen size moves DOWN on one side (min when just one
//            side moved, that side's value), but two branches that each GREW the same file COMPOSE as
//            ours + theirs - base — the merged file's measured size when the hunks are disjoint (a
//            non-disjoint edit is a textual conflict and never reaches this driver). Only two
//            independent shrinks (both sides at or below base) take the tighter value. Equal values
//            are two different raises (git resolves identical blobs itself), so they compose too.
//            A key the BASE carries that exactly one side DROPS is a DELETION, never a shrink to 0:
//            an unmodified survivor composes as the deletion, a modified survivor is a delete-vs-edit
//            conflict (exit 1) — a ceiling never resurrects a deleted entry as 0.
//   union    packages/ctm/lib/main-thread-lint-exemptions.json,
//            packages/installer/lib/runtime-closure-policy.json — arrays merge as a SET union of entries
//            (de-duplicated, and re-sorted only when both inputs were already sorted under the
//            entry's identity, so a no-op merge reproduces the file byte-for-byte). An entry the
//            base carried that exactly one side dropped is a DELETION: an unmodified survivor
//            composes as the deletion, while a modified survivor is a delete-vs-modify conflict
//            (exit 1) — a union never resurrects a deleted entry. A scalar leaf under a
//            DERIVED_TOP_LEVEL_KEYS key that both sides moved keeps OURS (see that constant).
//   released packages/agent/skills/_templates/{fleet-sync,delegate-worker,super-agent}/released-sha256.json —
//            an APPEND-ONLY ledger: every released template text's sha256 mapped to the VERSION it
//            shipped under, one map per agent (`claude`, `codex`). The export re-pins the
//            brand-renamed text at the exported VERSION, and the destination keeps the hashes of the
//            earlier branded texts it released, so a hash is NEVER dropped: the result is the UNION
//            of the keys of base, ours and theirs, whether the missing side deleted it or the export
//            simply no longer carries it. A hash both sides record under DIFFERENT versions is a real
//            disagreement (exit 1, %A untouched, the message names the agent and the hash prefix) —
//            the ledger can say a text is some released version, never two. Every other top-level
//            leaf (`schema`, `note`) keeps the ordinary scalar 3-way merge. Key order is the file's
//            own: each agent map comes out sorted by hash (exactly what the writer,
//            tools/delegate-skill-released-hashes.js, emits) and the top level keeps OURS' order, then
//            appends any key only base or theirs carries — never a sort, so the writer's
//            `schema, note, claude, codex` order round-trips and the same triple always serializes to
//            the same bytes.
//   json     package.json — the ordinary recursive key-wise 3-way rule (objects recurse, arrays and
//            scalars are values). Two branches that each append a different top-level key compose;
//            only the same key changed differently on both sides is a real conflict. Declared as
//            `package.json merge=ledger-json` so a landing train stops hand-resolving it.
//            Why it cannot be `union`: the keys are values that have to survive, not entries that can
//            be deleted — `union`/`mergeDeletedKey` omits a key the base carried, one side deleted
//            and the other left unchanged, which is exactly the released-hash loss this kind fixes
//            (a user still on that older branded text then reads as "not a released version").
//
// Every kind decides a deleted scalar key the same way, in mergeNode (mergeDeletedKey), BEFORE the
// counter/ceiling arithmetic runs: a key the BASE carried that exactly one side dropped is a
// DELETION. The survivor composes as the deletion when it is unchanged, and a survivor that MOVED is
// a delete-vs-edit conflict (exit 1, the same rule unionArrays applies per array entry). A key absent
// from the base is an addition on whichever side carries it and keeps the kind's own arithmetic.
// A deleted key is not a shrink to zero: main deleted public/js/state-sync-client.js
// from lint/file-size-baseline.json when it split the file, a branch based before the
// split still carried the base value, and mergeCeiling -- reading the missing side as 0 -- saw
// `theirs === base` and wrote `"public/js/state-sync-client.js": 0` into every merged ledger, which
// file-size-lint then refused ("16 lines exceeds baseline ceiling 0"). mergeCounter had the same
// shape (`0 + theirs - base`).
//
// The output is `JSON.stringify(value, null, 2) + "\n"`, which is how every one of these files is
// written (verified by the no-op round-trip assertions in tests-integration/ledger-merge-drivers.test.js).
//
// tools/test-broker-protocol.manifest.json deliberately has NO driver: it is regenerated, not merged.

const fs = require('fs');

// The exit code git treats as "the merge failed, keep %A untouched" — anything non-zero works, but
// 1 is also what a resolved-with-conflict driver would use, so keep them distinct from usage errors.
const EXIT_CONFLICT = 1;
const EXIT_USAGE = 2;

// The sync's import direction (see the header). One spelling, shared with sync.js `ledgerDrivers`,
// which is the only caller that passes it.
const IMPORT_FLAG = '--import';
const IMPORT_MODE = 'import';

// The kind names the CLI accepts, in the order `--help`/usage spells them. `.gitattributes` declares
// them as `merge=ledger-<kind>` and the sync passes `<kind>` (ledgerDriverKinds strips the prefix).
const RELEASED_KIND = 'released';
// A plain JSON document that is not one of the measuring ledgers above: the ordinary recursive 3-way
// rule, key by key (objects recurse, arrays and scalars are values). The repository's `package.json`
// is the case this exists for: two branches that each append a DIFFERENT top-level key (a script, a
// dependency, an override, an engine) compose, where git's textual merge reports "both modified" and
// the queue resolves it by hand on every landing. An import (the sync) leaves it alone: the sync only
// passes --import for `ceiling` (see the header), so a `json` ledger composes symmetrically.
const JSON_KIND = 'json';
// The sync's OWN direction for a path the destination-edit ledger records as `designed` +
// destination-owned (`toolsIssue` "none: ...", parity/dest-equiv/classify.js): the DESTINATION's copy
// is the one to keep, and a textual merge must not even be offered -- keeping the tools hunks is what
// made `AGENTS.md` (the curated public contributor rewrite) conflict on every sync. The driver writes nothing and exits 0, so git leaves %A exactly as it was: `ours` (the
// destination). It never parses its inputs, so it is safe for a non-JSON file. The sync appends the
// `<path> merge=ledger-dest-owned` row for exactly the ledger's `designed`/destination-owned paths
// and registers the driver itself (the export's sync module `ledgerDrivers`), so the destination's
// own `tools/install-hooks.sh` needs no entry for the sync direction.
const DEST_OWNED_KIND = 'dest-owned';
const KINDS = ['count', 'ceiling', 'union', RELEASED_KIND, JSON_KIND, DEST_OWNED_KIND];

// In a `count` document with a `ceilings` object only those leaves are counters; everything else
// merges through mergeScalar. A FLAT count document (the timing baselines: `{ "TM-1": 9, ... }`,
// no `ceilings` object) is all counters, so two branches that each bumped the same timing key sum
// their bumps. `mergeDocuments` picks the scope once per run.
const COUNTER_PATH_PREFIX = '$.ceilings.';
const FLAT_COUNTER_PREFIX = '$.';
let counterScope = COUNTER_PATH_PREFIX;

// A top-level object whose leaves are TREE-DERIVED digests, not values to be merged.
// packages/installer/lib/runtime-closure-policy.json pins a sha256 of every bound source under
// `sourceBindings`, so two branches that both edited a bound file disagree on the digest BY
// CONSTRUCTION — derived data, which git cannot merge: a per-path
// driver only ever sees %O/%A/%B of the policy file itself and never the tree it describes
// (.gitattributes), so it cannot recompute the digest. In `union` kind only, a leaf under one of
// these keys that both sides changed to different values resolves to OURS (exit 0) and the landing
// refresh pass (.ctm.json `landing.refresh` -> tools/closure-policy-rebind.js, run by
// packages/ctm/lib/landing/train.js before the gate) rewrites every digest from the train tree.
// Blocked landing jobs can die on exactly this conflict, which blocks
// the refresh pass from ever running. Every other path — including a nested `sourceBindings` below
// the top level — and every other kind keeps the ordinary 3-way rule below.
const DERIVED_TOP_LEVEL_KEYS = new Set(['sourceBindings']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNumericOrMissing(value) {
  return value === undefined || typeof value === 'number';
}

// Key-order-insensitive structural equality. Two JSON documents that differ only in the order of an
// object's keys are the same document; treating them as "changed" would manufacture conflicts on a
// merge where both sides wrote identical content.
function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((entry, index) => deepEqual(entry, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// A counter both sides moved composes: ours + theirs - base. A key ABSENT FROM THE BASE is an
// addition on whichever side carries it, so a side that lacks it counts as 0 here. A key the base
// carried that one side dropped never reaches this function -- mergeDeletedKey decided it (omit or a
// delete-vs-edit conflict). There is no "both sides landed the same value" exception: git resolves
// identical blobs itself (merge-ort trivial merge), so equal numbers here come from two different
// raises -- each counts.
function mergeCounter(base, ours, theirs) {
  if (ours === undefined && theirs === undefined) return { omit: true };
  const b = base === undefined ? 0 : base;
  const o = ours === undefined ? 0 : ours;
  const t = theirs === undefined ? 0 : theirs;
  return { value: o + t - b };
}

// A frozen size moves down on one side (that side's value), but two branches that each GREW the same
// file compose as ours + theirs - base: the merged file's measured size when their hunks are disjoint
// (a non-disjoint edit is a textual conflict, so it never reaches this driver). Only two independent
// shrinks — both sides at or below base — take the tighter of the two. As with counters, there is no
// "both sides landed the same value" exception: identical blobs never reach a driver, so equal
// numbers are two separate raises of the same size and add up.
//
// A key the BASE carries that exactly one side DROPS is a DELETION, not a shrink to zero — an absent
// side is not the number 0 here. The
// mechanical splitter removes a file's original freeze entry when it splits that file, so two
// branches that each split different files DELETE disjoint keys, and reading a dropped key as 0
// resurrected every one of them (`0` when the survivor had not moved, `ours + theirs - base` when it
// had), so the merged ledger failed the freeze lint on every landing. The rules mirror the union
// driver's: an unmodified survivor composes as the deletion, a modified survivor is a real
// delete-vs-edit conflict that leaves %A untouched. A key ABSENT from the base is an addition, zero
// included, and keeps the arithmetic below.
// (the same damage was fixed one level up -- mergeDeletedKey in mergeNode
// decides a dropped key for EVERY kind before any arithmetic runs -- so the guard below is the
// ceiling-local backstop of the same rule and both answers agree.)
function mergeCeiling(base, ours, theirs, path) {
  if (ours === undefined && theirs === undefined) return { omit: true };
  if (base !== undefined) {
    if (ours === undefined) {
      if (theirs === base) return { omit: true };   // unmodified survivor -> the deletion stands
      return { conflict: true, reason: `${path} was deleted on one side and changed on the other` };
    }
    if (theirs === undefined) {
      if (ours === base) return { omit: true };     // unmodified survivor -> the deletion stands
      return { conflict: true, reason: `${path} was deleted on one side and changed on the other` };
    }
  }
  const b = base === undefined ? 0 : base;
  const o = ours === undefined ? 0 : ours;
  const t = theirs === undefined ? 0 : theirs;
  if (o === b) return { value: t };
  if (t === b) return { value: o };
  if (o > b || t > b) return { value: o + t - b };   // concurrent growth composes
  return { value: Math.min(o, t) };                   // two independent shrinks: tighter wins
}

// ── the `released` kind: packages/agent/skills/_templates/<skill>/released-sha256.json ───────────────────
//
// The managed-skill released-hash manifests (see the header) record, per agent, the sha256 of every
// template text that was ever released -> the VERSION it shipped under. Two properties make them an
// append-only ledger rather than one of the mergeable ledgers above:
//
//   * a key is a released artifact, not a measurement its owner can retract — a copy installed from
//     that text is still in the field, and dropping the hash makes it read as "not a released
//     version" (packages/agent/tests-integration/delegate-skill-templates.test.js). `union` (and a text
//     merge) drops exactly the keys the base carried that one side no longer has — the export
//     rewrites every template byte, re-pins the new text and never re-derives the old branded ones,
//     while the destination carries the hashes of the branded texts IT released. Those two sets are
//     not the same, and the intersection is what a 3-way merge must not lose;
//   * one hash -> one version, so two sides that disagree about a hash genuinely disagree (unlike a
//     counter, two sides that recorded the same hash did not "each release it": git resolves
//     identical blobs itself, and a hash is a function of the bytes, so it cannot be recorded twice
//     under two versions).
//
// So: the union of base/ours/theirs keys, never omitted, and a value disagreement is a conflict.
// The invariant the conflict protects is ONE TEXT, ONE VERSION: a text is released under the first
// version that shipped it (the writer's oldest-wins rule), and the export pins a branded text at the
// version of its tools text (the export module's regenerateReleasedHashesFrom). Two versions for
// one hash therefore mean a writer broke that rule -- never pick one silently.
const HASH_KEY_RE = /^[0-9a-f]{64}$/;
// Index-aligned with the three documents a driver reads, for the conflict message only.
const RELEASED_SIDES = ['base', 'ours', 'theirs'];

// An agent map is `<64-hex sha256>: <version string>`, top-level, one per agent. A non-empty object
// whose every key/leaf has that shape; an empty object is left to the ordinary rules (nothing to
// union, and the caller only needs the shape test to recognize a map with entries).
function isReleasedAgentMap(value) {
  if (!isPlainObject(value)) return false;
  const entries = Object.entries(value);
  if (!entries.length) return false;
  return entries.every(([hash, version]) => HASH_KEY_RE.test(hash) && typeof version === 'string');
}

// Deterministic key order, and the file's OWN order: an agent map is sorted by hash, which is
// byte-for-byte what the writer emits (`sortedObject`, tools/delegate-skill-released-hashes.js), so a
// merge of two spellings of the same ledger serializes to the same bytes whichever side git handed
// over first. The top level is NOT sorted — `orderedKeys` gives ours' order and then appends a key
// only base or theirs carries, preserving the writer's `schema, note, claude, codex` order.

// One agent's map: the UNION of the hashes any side carries, and the version they agree on. A hash
// recorded under two different versions refuses (the caller leaves %A untouched) and names the agent
// and the hash prefix only — never the versions themselves.
function mergeReleasedAgent(name, docs) {
  const hashes = new Set();
  for (const doc of docs) {
    if (isPlainObject(doc)) for (const hash of Object.keys(doc)) hashes.add(hash);
  }
  const out = {};
  for (const hash of [...hashes].sort()) {
    const byVersion = new Map();
    docs.forEach((doc, index) => {
      if (!isPlainObject(doc) || !Object.prototype.hasOwnProperty.call(doc, hash)) return;
      // Keyed on the canonical form so two structurally equal values are one version; the value
      // itself is carried through untouched (the writer only ever writes a version string, and a
      // document that carries something else is a disagreement, never a silent overwrite).
      const id = canonical(doc[hash]);
      if (!byVersion.has(id)) byVersion.set(id, { version: doc[hash], sides: [] });
      byVersion.get(id).sides.push(RELEASED_SIDES[index]);
    });
    if (byVersion.size > 1) {
      const where = [...byVersion.values()].map(({ sides }) => sides.join('/')).join(' vs ');
      return { conflict: true, reason: `$.${name}.${hash.slice(0, 12)} is recorded under different versions (${where})` };
    }
    out[hash] = [...byVersion.values()][0].version;
  }
  return { value: out };
}

// The document: per-agent maps union, every other top-level leaf through the ordinary scalar 3-way
// merge. No key of the document itself is ever dropped either (a sentinel the destination added must
// survive an import exactly like a hash), and the top level keeps its own order (`orderedKeys`: ours
// first, then a key only base or theirs carries) rather than being sorted.
function mergeReleasedDocument(base, ours, theirs) {
  const docs = [base, ours, theirs];
  const at = (doc, key) => (isPlainObject(doc) ? doc[key] : undefined);
  const out = {};
  for (const key of orderedKeys(base, ours, theirs)) {
    const present = docs.map((doc) => at(doc, key)).filter((value) => value !== undefined);
    if (present.length && present.every(isPlainObject) && present.some(isReleasedAgentMap)) {
      const agent = mergeReleasedAgent(key, docs.map((doc) => at(doc, key)));
      if (agent.conflict) return agent;
      out[key] = agent.value;
      continue;
    }
    const child = mergeScalar('released', at(base, key), at(ours, key), at(theirs, key), `$.${key}`);
    if (child.conflict) return child;
    if (child.value !== undefined) out[key] = child.value;
  }
  return { value: out };
}

// A path is derived only when it is a leaf strictly INSIDE one of the top-level DERIVED_TOP_LEVEL_KEYS
// objects (`$.sourceBindings.<key>`), and only in `union` kind: `$.other.sourceBindings.x` is an
// ordinary leaf, as is the `$.sourceBindings` object itself.
function isDerivedLeaf(kind, path) {
  if (kind !== 'union') return false;
  for (const key of DERIVED_TOP_LEVEL_KEYS) {
    if (path.startsWith(`$.${key}.`)) return true;
  }
  return false;
}

// The ordinary 3-way rule for everything that is not a counter: identical wins, then "the side that
// moved", a derived leaf both sides moved keeps ours, and any other both-moved-differently
// disagreement refuses the merge.
function mergeScalar(kind, base, ours, theirs, path) {
  if (deepEqual(ours, theirs)) return { value: ours };
  if (deepEqual(ours, base)) return { value: theirs };
  if (deepEqual(theirs, base)) return { value: ours };
  if (isDerivedLeaf(kind, path)) {
    process.stderr.write(`[ledger-merge] union: ${path} is derived; kept ours (landing refresh recomputes it)\n`);
    return { value: ours };
  }
  return { conflict: true, reason: `${path} was changed on both sides` };
}

// Object keys come out in `ours` order, then any key only `theirs` (or only `base`) carries, so a
// no-op merge reproduces the file's existing key order exactly.
function orderedKeys(base, ours, theirs) {
  const keys = [];
  const seen = new Set();
  for (const source of [ours, theirs, base]) {
    if (!isPlainObject(source)) continue;
    for (const key of Object.keys(source)) {
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

function mergeObject(kind, base, ours, theirs, path) {
  const out = {};
  for (const key of orderedKeys(base, ours, theirs)) {
    const child = mergeNode(kind, {
      base: isPlainObject(base) ? base[key] : undefined,
      ours: isPlainObject(ours) ? ours[key] : undefined,
      theirs: isPlainObject(theirs) ? theirs[key] : undefined,
      path: `${path}.${key}`,
    });
    if (child.conflict) return child;
    if (!child.omit) out[key] = child.value;
  }
  return { value: out };
}

// Set-union of two arrays of entries. Identity is an entry's `key` field when it is an object with a
// string one (main-thread exemptions), and the entry itself otherwise (runtime-closure arrays).
// Sorting is applied only when BOTH inputs are already sorted under that identity, which keeps the
// result in the file's own order without ever reordering an unsorted one.
//
// A plain union never drops an entry, so an entry the base carried and one side DELETED came back on
// every merge — a re-keyed main-thread-lint exemption can be resurrected and the
// merged file then fails the stale-exemption lint. So an id the base carries that exactly one side
// dropped is a DELETION: the survivor composes as the deletion when it is unmodified, and a
// modified survivor is a delete-vs-edit conflict. Additions (id absent from base) and the
// both-present disagreement rule are unchanged.
function unionArrays(base, ours, theirs, path) {
  const idOf = (entry) => (isPlainObject(entry) && typeof entry.key === 'string' ? `key\u0000${entry.key}` : canonical(entry));
  const baseById = new Map();
  if (Array.isArray(base)) for (const entry of base) baseById.set(idOf(entry), entry);

  // Restricted to ids the base carries, silence on exactly one side is a deletion (silence on both is
  // an agreed deletion, and an id absent from the base is an addition on whichever side carries it).
  const idsOf = (array) => new Set((Array.isArray(array) ? array : []).map(idOf));
  const oursIds = idsOf(ours);
  const theirsIds = idsOf(theirs);
  const deletedBy = new Set();
  for (const id of baseById.keys()) {
    if (oursIds.has(id) !== theirsIds.has(id)) deletedBy.add(id);
  }

  const result = [];
  const indexById = new Map();
  const addEntry = (entry) => {
    const id = idOf(entry);
    if (deletedBy.has(id)) {
      if (deepEqual(entry, baseById.get(id))) return null;   // unmodified survivor -> the deletion stands
      return `entry ${id.slice(0, 120)} deleted on one side and modified on the other of ${path}`; // modified survivor: delete-vs-edit conflict
    }
    if (!indexById.has(id)) {
      indexById.set(id, result.length);
      result.push(entry);
      return null;
    }
    const existing = result[indexById.get(id)];
    if (deepEqual(existing, entry)) return null;
    const baseEntry = baseById.get(id);
    if (deepEqual(existing, baseEntry)) {
      result[indexById.get(id)] = entry;
      return null;
    }
    if (deepEqual(entry, baseEntry)) return null;
    return `entry ${id.slice(0, 120)} differs on both sides of ${path}`;
  };
  for (const entry of Array.isArray(ours) ? ours : []) {
    const error = addEntry(entry);
    if (error) return { conflict: true, reason: error };
  }
  for (const entry of Array.isArray(theirs) ? theirs : []) {
    const error = addEntry(entry);
    if (error) return { conflict: true, reason: error };
  }
  const sorted = isSorted(ours, idOf) && isSorted(theirs, idOf);
  const value = sorted ? [...result].sort((a, b) => (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0)) : result;
  return { value };
}

function isSorted(array, idOf) {
  if (!Array.isArray(array)) return false;
  for (let index = 1; index < array.length; index += 1) {
    if (idOf(array[index - 1]) > idOf(array[index])) return false;
  }
  return true;
}

// A key the BASE carried that exactly one side dropped is a DELETION, for every kind. The survivor
// composes as the deletion when it is unchanged (the side that kept the base value simply did not
// touch it), and a survivor that moved is a delete-vs-edit disagreement -- the rule unionArrays
// already applies per array entry, here for a whole key. Returns null when the ordinary kind rules
// should run instead: the key is an addition (absent from the base) or both sides carry it.
//
// This has to run BEFORE mergeCounter/mergeCeiling, which read a side that lacks the key as 0: with
// the base value on the surviving side they answered `{ value: theirs }` / `{ value: ours }` = 0, and
// a deleted counter came back as `0 + theirs - base` (see the header).
function mergeDeletedKey(base, ours, theirs, path) {
  const oursMissing = ours === undefined;
  const theirsMissing = theirs === undefined;
  if (base === undefined || oursMissing === theirsMissing) return null;
  const survivor = oursMissing ? theirs : ours;
  if (deepEqual(survivor, base)) return { omit: true };
  return { conflict: true, reason: `${path} was deleted on one side and modified on the other` };
}

// One node of the recursive 3-way merge. Returns { value } / { omit: true } / { conflict: true }.
function mergeNode(kind, { base, ours, theirs, path }) {
  const deleted = mergeDeletedKey(base, ours, theirs, path);
  if (deleted) return deleted;
  if (isPlainObject(ours) && isPlainObject(theirs)) {
    if (base !== undefined && !isPlainObject(base)) {
      return { conflict: true, reason: `${path}: object on both sides but not in base` };
    }
    return mergeObject(kind, base, ours, theirs, path);
  }
  if (Array.isArray(ours) && Array.isArray(theirs)) {
    if (kind === 'union') return unionArrays(base, ours, theirs, path);
    return mergeScalar(kind, base, ours, theirs, path);
  }
  if (kind !== 'union' && isNumericOrMissing(base) && isNumericOrMissing(ours) && isNumericOrMissing(theirs)) {
    if (kind === 'ceiling') return mergeCeiling(base, ours, theirs, path);
    if (kind === 'count' && path.startsWith(counterScope)) return mergeCounter(base, ours, theirs);
  }
  return mergeScalar(kind, base, ours, theirs, path);
}

function mergeDocuments(kind, base, ours, theirs, mode) {
  // `released` is append-only and symmetric: the union of the three documents' keys, so it has no
  // import direction to honour (`--import` is accepted and ignored, like every kind but `ceiling`).
  if (kind === RELEASED_KIND) return mergeReleasedDocument(base, ours, theirs);
  // The import direction (see the header): the destination's document decides the shape, so nothing
  // it does not carry is added and no cap is raised. `ours === undefined` (no destination copy at
  // all) has nothing to keep and falls through to the ordinary rules.
  if (mode === IMPORT_MODE && kind === 'ceiling' && ours !== undefined) return { value: mergeImport(ours, theirs) };
  const hasCeilings = [base, ours, theirs].some((doc) => isPlainObject(doc) && isPlainObject(doc.ceilings));
  counterScope = kind === 'count' && !hasCeilings ? FLAT_COUNTER_PREFIX : COUNTER_PATH_PREFIX;
  const merged = mergeNode(kind, { base, ours, theirs, path: '$' });
  if (merged.conflict) return merged;
  return { value: merged.omit ? undefined : merged.value };
}

// tools -> destination (the export tool `--import`): `ours` is the destination and decides the document.
// Every key it carries survives (the merge can never drop a destination entry), a key only `theirs`
// carries is not added, and a numeric leaf both sides carry takes the lower value. A non-numeric leaf
// keeps ours, so tools' own prose/provenance fields never overwrite the destination's. No conflict is
// possible: an import has to complete.
function mergeImport(ours, theirs) {
  if (!isPlainObject(ours)) return ours;
  const out = {};
  for (const key of Object.keys(ours)) {
    const o = ours[key];
    const t = isPlainObject(theirs) ? theirs[key] : undefined;
    out[key] = isPlainObject(o) ? mergeImport(o, t) : (typeof o === 'number' && typeof t === 'number' ? Math.min(o, t) : o);
  }
  return out;
}

// An empty/absent file (git can hand a driver an empty base) parses to `undefined` = "no such key".
function readJsonDocument(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    /* expected: %O is /dev/null (or absent) when the merge has no common ancestor for this path */
    if (error.code === 'ENOENT') return { raw: undefined, value: undefined };
    throw error;
  }
  if (raw.trim() === '') return { raw, value: undefined };
  return { raw, value: JSON.parse(raw) };
}

// The ledger files are not all formatted the same way (packages/agent/lint/file-size-baseline.json is
// one-space indented, everything else is two), so the merged document is re-serialized with the
// indentation and trailing-newline convention of the file it replaces — a no-op merge has to
// reproduce the checked-in bytes exactly, and a real merge must not reformat the whole file.
function serializeLike(document, raw) {
  const indentMatch = typeof raw === 'string' ? raw.match(/^([ \t]+)\S/m) : null;
  const indent = indentMatch ? indentMatch[1] : '  ';
  const newline = typeof raw === 'string' && !raw.endsWith('\n') ? '' : '\n';
  return `${JSON.stringify(document, null, indent)}${newline}`;
}

// The driver's argv: three positionals plus the optional `--import` word (any position, so a caller
// may append it -- see the header). Anything else, including an unknown flag, is a usage error.
function parseArgv(argv) {
  const args = [];
  let importMode = false;
  for (const arg of argv) {
    if (arg === IMPORT_FLAG) { importMode = true; continue; }
    if (arg.startsWith('--')) return null;
    args.push(arg);
  }
  const [kind, basePath, oursPath, theirsPath] = args;
  if (!KINDS.includes(kind) || !basePath || !oursPath || !theirsPath || args.length !== 4) return null;
  return { kind, basePath, oursPath, theirsPath, importMode };
}

function main(argv) {
  const parsed = parseArgv(argv);
  if (!parsed) {
    process.stderr.write(`usage: node tools/ledger-merge.js <${KINDS.join('|')}> <base> <ours> <theirs> [${IMPORT_FLAG}]\n`);
    return EXIT_USAGE;
  }
  const { kind, basePath, oursPath, theirsPath, importMode } = parsed;
  // `dest-owned` keeps OURS: the destination's file is the one the ledger says to keep, so the merge
  // is a no-op and %A is left byte-for-byte as git handed it over. Nothing is parsed, so a
  // non-JSON file (AGENTS.md is markdown) works exactly like a JSON one.
  if (kind === DEST_OWNED_KIND) {
    process.stderr.write(`[ledger-merge] dest-owned: keeping the destination's copy of ${oursPath} (no textual merge)\n`);
    return 0;
  }
  let base;
  let ours;
  let theirs;
  try {
    base = readJsonDocument(basePath).value;
    ours = readJsonDocument(oursPath);
    theirs = readJsonDocument(theirsPath).value;
  } catch (error) {
    process.stderr.write(`[ledger-merge] ${kind}: could not parse an input: ${error.message}\n`);
    return EXIT_USAGE;
  }
  const merged = mergeDocuments(kind, base, ours.value, theirs, importMode ? IMPORT_MODE : undefined);
  if (merged.conflict) {
    process.stderr.write(`[ledger-merge] ${kind}: ${merged.reason || 'both sides changed the same field differently'}; leaving the path conflicted\n`);
    return EXIT_CONFLICT;
  }
  const document = merged.value === undefined ? {} : merged.value;
  fs.writeFileSync(oursPath, serializeLike(document, ours.raw));
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { mergeDocuments, mergeImport, parseArgv, IMPORT_FLAG, IMPORT_MODE, EXIT_CONFLICT, EXIT_USAGE, DEST_OWNED_KIND };
