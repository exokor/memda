'use strict';
// Test-only plugin fixture: the minimal host plugin the
// before-edit contribution tests load. The main module is never required by the dispatcher or the
// installer — only `hooks/pre-tool-use.js` is — but a valid `main` keeps `require.resolve` honest.

module.exports = {
  id: 'fixture-deny-edits',
  apiVersion: 1,
  activate() {},
};
