'use strict';

function assertDataProperties(value, label) {
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value || {}))) {
    if (typeof descriptor.get === 'function' || typeof descriptor.set === 'function') {
      throw new TypeError(`accessor phase aliases are forbidden: ${label}.${key}`);
    }
  }
}

function createPhaseContext(dependencies = {}, state = {}) {
  assertDataProperties(dependencies, 'dependencies');
  assertDataProperties(state, 'state');
  for (const key of Object.keys(state)) {
    if (Object.hasOwn(dependencies, key)) {
      throw new TypeError(`phase dependency ${key} overlaps mutable phase state`);
    }
  }
  return { ...dependencies, ...state };
}

function changedPhaseState(before = {}, after = {}, keys = Object.keys(before)) {
  const patch = {};
  for (const key of keys) {
    if (!Object.is(before[key], after[key])) patch[key] = after[key];
  }
  return patch;
}

function applyPhasePatch(patch = {}, commands = {}) {
  for (const [key, value] of Object.entries(patch)) {
    if (typeof commands[key] !== 'function') throw new TypeError(`missing phase state command: ${key}`);
    commands[key](value);
  }
}

module.exports = { applyPhasePatch, assertDataProperties, changedPhaseState, createPhaseContext };
