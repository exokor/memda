(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaMessageContract = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';
  return Object.freeze({
    MEMDA_RUNTIME_PREFIX: 'Memda runtime:',
  });
});
