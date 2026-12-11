'use strict';

function _clone(value) {
  if (value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(_clone);
  const out = {};
  for (const [key, child] of Object.entries(value)) out[key] = _clone(child);
  return out;
}

function _freeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) _freeze(child);
  return Object.freeze(value);
}

function _normalizedPayload(payload = {}) {
  return _freeze({
    settings: _clone(payload.settings && typeof payload.settings === 'object' ? payload.settings : {}),
    permissionRules: _clone(Array.isArray(payload.permissionRules) ? payload.permissionRules : []),
    permRules: _clone(Array.isArray(payload.permRules) ? payload.permRules : []),
  });
}

function createControlSnapshot() {
  let state = _freeze({
    generation: 0,
    publishedAt: 0,
    source: 'empty',
    dirty: true,
    settings: {},
    permissionRules: [],
    permRules: [],
  });

  function publish(payload, metadata = {}) {
    const normalized = _normalizedPayload(payload);
    state = _freeze({
      generation: state.generation + 1,
      publishedAt: Date.now(),
      source: String(metadata.source || 'service'),
      dirty: false,
      ...normalized,
    });
    return state;
  }

  function publishIfCurrent(payload, metadata = {}) {
    const expectedGeneration = metadata.expectedGeneration;
    if (expectedGeneration != null && Number(expectedGeneration) !== state.generation) {
      return { published: false, snapshot: state };
    }
    return { published: true, snapshot: publish(payload, metadata) };
  }

  function applyCommittedMutation(action, args = []) {
    if (action === 'setSetting') {
      const key = String(args[0] || '');
      if (!key) return { applied: false, needsRefresh: false };
      const settings = { ...state.settings, [key]: _clone(args[1]) };
      state = _freeze({
        ...state,
        generation: state.generation + 1,
        publishedAt: Date.now(),
        source: 'db-owner-ack',
        settings,
      });
      return { applied: true, needsRefresh: false, generation: state.generation };
    }
    if (action === 'upsertPermissionRule' || action === 'deletePermissionRule'
        || action === 'addPermRule' || action === 'removePermRule'
        || action === 'setPermRuleExceptions'
        || action === 'setAlwaysAsk') {
      state = _freeze({ ...state, generation: state.generation + 1, dirty: true });
      return { applied: false, needsRefresh: true, generation: state.generation };
    }
    return { applied: false, needsRefresh: false, generation: state.generation };
  }

  return {
    publish,
    publishIfCurrent,
    applyCommittedMutation,
    getSetting(key, defaultValue) {
      return _clone(Object.prototype.hasOwnProperty.call(state.settings, key)
        ? state.settings[key]
        : defaultValue);
    },
    getSettingsByPrefix(prefix) {
      const value = String(prefix || '');
      const rows = [];
      for (const [key, setting] of Object.entries(state.settings)) {
        if (key.startsWith(value)) rows.push({ key, value: _clone(setting) });
      }
      return rows;
    },
    getPermissionRules() { return state.permissionRules; },
    getPermRules({ project, listType } = {}) {
      return state.permRules.filter((row) => (
        (!project || row.project === project)
        && (!listType || row.list_type === listType)
      ));
    },
    snapshot() { return state; },
    status() {
      return {
        generation: state.generation,
        publishedAt: state.publishedAt,
        ageMs: state.publishedAt ? Math.max(0, Date.now() - state.publishedAt) : null,
        source: state.source,
        dirty: state.dirty,
        settingCount: Object.keys(state.settings).length,
        permissionRuleCount: state.permissionRules.length,
        permRuleCount: state.permRules.length,
      };
    },
  };
}

module.exports = { createControlSnapshot };
