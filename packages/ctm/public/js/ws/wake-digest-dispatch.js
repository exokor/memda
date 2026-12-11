(function (root, factory) {
  const shared = typeof module === 'object' && module.exports
    ? require('./shared-memda-handlers')
    : root.CtmWsSharedMemdaHandlers;
  const api = factory(shared);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CtmWsWakeDigestDispatch = api;
})(typeof self !== 'undefined' ? self : this, function (shared) {
  'use strict';

  const WAKE_MEMDA_TYPES = Object.freeze([
    'memda-user',
    'memda-progress',
    'memda-response',
    'memda-history',
    'memda-history-reproject-result',
    'memda-resume-context-downgraded',
    'memda-transcript-append',
    'memda-model',
    'memda-error',
  ]);

  function dispatchWakeMemda(context, message) {
    switch (String(message?.type || '')) {
      case 'memda-user':
        context.callMemda('handleUser', message);
        return true;
      case 'memda-progress':
        context.callMemda('handleProgress', message);
        return true;
      case 'memda-error':
        context.callMemda('handleError', message);
        return true;
      default:
        return shared.dispatchSharedMemda(context, message);
    }
  }

  return { dispatchWakeMemda, WAKE_MEMDA_TYPES };
});
