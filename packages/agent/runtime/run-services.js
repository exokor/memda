'use strict';

const RUN_SERVICE_KEYS = Object.freeze([
  'model',
  'tools',
  'persistence',
  'snapshots',
  'permissions',
  'childProcesses',
  'connections',
  'writes',
  'finalizer',
  'deadlines',
  'events',
  'logger',
  'telemetry',
]);

function rejectAccessors(object, label) {
  if (!object || (typeof object !== 'object' && typeof object !== 'function')) return;
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(object))) {
    if (typeof descriptor.get === 'function' || typeof descriptor.set === 'function') {
      throw new Error(`accessor service aliases are forbidden: ${label}.${key}`);
    }
  }
}

function createRunServices(input = {}) {
  rejectAccessors(input, 'services');
  const services = {};
  for (const [key, value] of Object.entries(input)) {
    if (!RUN_SERVICE_KEYS.includes(key)) throw new Error(`unknown AgentRun service: ${key}`);
    rejectAccessors(value, key);
    services[key] = value;
  }
  return Object.freeze(services);
}

module.exports = { RUN_SERVICE_KEYS, createRunServices, rejectAccessors };
