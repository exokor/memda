'use strict';
// Test-only plugin fixture: the throwing variant of the before-edit contribution, so the
// dispatcher's fail-open contract has a real module to survive.

module.exports = {
  id: 'fixture-throws',
  apiVersion: 1,
  activate() {},
};
