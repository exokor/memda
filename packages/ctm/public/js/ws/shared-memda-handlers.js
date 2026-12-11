(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CtmWsSharedMemdaHandlers = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SHARED_MEMDA_HANDLERS = Object.freeze({
    'memda-response': 'handleResponse',
    'memda-history': 'handleHistory',
    'memda-history-reproject-result': 'handleHistoryReprojectResult',
    'memda-transcript-append': 'handleTranscriptAppend',
    'memda-model': 'handleModel',
  });
  const SHARED_MEMDA_TYPES = Object.freeze([
    'memda-response',
    'memda-history',
    'memda-history-reproject-result',
    'memda-resume-context-downgraded',
    'memda-transcript-append',
    'memda-model',
  ]);

  function dispatchSharedMemda(context, message) {
    const type = String(message?.type || '');
    if (type === 'memda-resume-context-downgraded') {
      context.showResumeContextDowngraded(message);
      return true;
    }
    const method = SHARED_MEMDA_HANDLERS[type];
    if (!method) return false;
    context.callMemda(method, message);
    return true;
  }

  return { dispatchSharedMemda, SHARED_MEMDA_TYPES };
});
