'use strict';

// The skill autocomplete,
// widened by ONE question — does the request name a session that runs on a REMOTE machine?
//
// A hub session whose work happens on a box (lib/remote-machine-create.js's mirror map) has a skill
// LIST that is not this hub's: the box holds names the hub never pushed (they must appear, as
// `source:'box'`) and the hub pushed names the box's platform refused (they must NOT appear — they
// are not on that machine at all). Both halves come off the machine row's `skills` block
// through an INJECTED reader — never a require of the registry from here, so a leaf
// caller (and this module's own unit test) never loads the whole registry to run a filter.

const skillAutocomplete = require('./skill-autocomplete');

/** The states that mean "this machine has its own copy" — `same` is the hub's, already listed. */
const BOX_LOCAL_STATES = Object.freeze(['new_on_box', 'changed_on_box', 'conflict', 'shadows_hub']);

let _deps = null;

/**
 * The module's injectable seam, like every other reader in this tree: `getMachineForSession(sessionId)`
 * → `{ instanceId, displayName } | null` and `skillsFor(instanceId)` → the row's `skills` block | null.
 * The production pair is resolved lazily (remote-machine-create's mirror map + machine-registry's
 * in-process push/inventory caches), so nothing here is loaded on a path that does not name a session.
 */
function configure(deps) {
  _deps = deps && typeof deps === 'object' ? deps : null;
  return _deps;
}

function _productionDeps() {
  return {
    getMachineForSession: (sessionId) => {
      const row = require('./remote-machine-create').getMirrorSessionMachine(sessionId);
      if (!row || !row.machineInstanceId) return null;
      return { instanceId: row.machineInstanceId, displayName: row.machineName || '' };
    },
    skillsFor: (instanceId) => {
      const registry = require('./machine-registry');
      if (!registry || typeof registry.agentBundlePushFor !== 'function') return null;
      return registry.agentBundlePushFor(instanceId);
    },
  };
}

/**
 * The machine view for one request, or null for "no machine in play" (a local session, or no session
 * named at all — both must leave today's output untouched). A reader fault is `null` too: a broken
 * machine read is "no extra filtering", never a broken autocomplete.
 *
 * @returns {{instanceId: string, displayName: string, skills: object}|null}
 */
function machineSkillViewFor(sessionId, deps = null) {
  const id = String(sessionId == null ? '' : sessionId).trim();
  if (!id) return null;
  const source = deps && typeof deps === 'object' ? deps : (_deps || _productionDeps());
  try {
    const machine = typeof source.getMachineForSession === 'function' ? source.getMachineForSession(id) : null;
    if (!machine || !machine.instanceId) return null;
    const skills = typeof source.skillsFor === 'function' ? source.skillsFor(machine.instanceId) : null;
    if (!skills || typeof skills !== 'object') return null;
    return { instanceId: String(machine.instanceId), displayName: String(machine.displayName || ''), skills };
  } catch {
    return null; // HANDLE: an unreadable machine row is "no extra filtering", never a failed list
  }
}

/**
 * Filter the hub's suggestions for a machine. Pure — items in, items out.
 *
 *   * a name in the machine's `heldBack` is DROPPED: the box refused it (platform, hub-home path,
 *     too large, unreadable), so offering it would name a skill that machine does not run;
 *   * a box-local name (`new_on_box`/`changed_on_box`/`conflict`/`shadows_hub`) the hub does not
 *     already list is ADDED with `source:'box'`, so the user can pick a name only that machine has.
 *
 * Matching and ordering stay with `skillAutocomplete.filterAndSortSkillAutocompleteItems` — the same
 * function a local request goes through — so a box name is ranked by the same rules as any other.
 */
function applyMachineSkillView(items, view) {
  const list = Array.isArray(items) ? items : [];
  if (!view || !view.skills || typeof view.skills !== 'object') return list.slice();
  const heldBack = new Set();
  for (const entry of Array.isArray(view.skills.heldBack) ? view.skills.heldBack : []) {
    const name = _safeName(entry && entry.name);
    if (name) heldBack.add(name);
  }
  const kept = list.filter((item) => !heldBack.has(_safeName(item && item.name)));
  const known = new Set(kept.map((item) => _safeName(item && item.name)));
  const added = [];
  for (const entry of Array.isArray(view.skills.onBox) ? view.skills.onBox : []) {
    const name = _safeName(entry && entry.name);
    if (!name || known.has(name) || heldBack.has(name)) continue;
    if (!BOX_LOCAL_STATES.includes(String(entry && entry.state))) continue;
    known.add(name);
    added.push({
      name,
      description: '',
      source: 'box',
      agents: entry && entry.agent ? [String(entry.agent)] : [],
      capabilities: [],
      invocation: '',
      execution: '',
      path: '',
      frequency: 0,
    });
  }
  return kept.concat(added);
}

function _safeName(value) {
  const name = String(value || '').trim();
  return /^[A-Za-z0-9_.:-]{1,80}$/.test(name) ? name : '';
}

function querySkillAutocomplete(db, input = {}, deps = null) {
  const agent = skillAutocomplete.normalizeSkillAgentType(input.agent || '');
  const raw = skillAutocomplete.loadAllSkillEntries(input.cwd || undefined);
  const loaded = skillAutocomplete.filterSkillsForAgent(raw, agent || 'all');
  const byName = new Map();
  for (const skill of Array.isArray(loaded) ? loaded : []) {
    const name = _safeName(skill?.name);
    if (!name || byName.has(name)) continue;
    byName.set(name, {
      name,
      description: skill.description || '',
      source: skill.source || 'skill',
      agents: Array.isArray(skill.agents) ? skill.agents : [],
      capabilities: Array.isArray(skill.capabilities) ? skill.capabilities : [],
      invocation: skill.invocation || '',
      execution: skill.execution || '',
      path: skill.filePath || skill.path || '',
      frequency: 0,
    });
  }
  const usage = new Map();
  for (const row of db.prepare(
    'SELECT * FROM skill_usage ORDER BY frequency DESC, last_used_at DESC LIMIT 100',
  ).all()) {
    const name = _safeName(row.skill_name);
    if (name) usage.set(name, row.frequency || 0);
  }
  for (const item of byName.values()) {
    if (!usage.has(item.name)) continue;
    item.frequency = usage.get(item.name);
    usage.delete(item.name);
  }
  if (input.includeSessionSeen) {
    for (const [name, frequency] of usage) {
      if (!byName.has(name)) byName.set(name, { name, source: 'session', agents: [], frequency });
    }
  }
  // Only when the request NAMES a session and that session runs on a machine. A local session
  // (or no session at all) reads the view as null, and a null view is a pass-through — so the
  // existing output is unchanged by construction, not by a branch that has to remember to be.
  const view = machineSkillViewFor(input.sessionId || input.session, deps);
  const items = applyMachineSkillView([...byName.values()], view);
  return skillAutocomplete
    .filterAndSortSkillAutocompleteItems(items, input.query || '', agent || 'all')
    .slice(0, 20);
}

module.exports = {
  querySkillAutocomplete,
  // The machine filter, and the two seams a unit test drives it through.
  applyMachineSkillView,
  machineSkillViewFor,
  configure,
  BOX_LOCAL_STATES,
};
