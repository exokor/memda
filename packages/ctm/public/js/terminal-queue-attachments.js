(function () {
  'use strict';

  var Draft = typeof window !== 'undefined'
    ? window.TerminalAttachmentDraft
    : require('./terminal-attachment-draft');
  var draftByImages = new WeakMap();
  var generatedId = 0;

  function _status(image) {
    var value = String(image && (image.status || image.uploadStatus) || 'ready');
    return value === 'uploading' || value === 'failed' ? value : 'ready';
  }

  function _ordinal(image, fallback) {
    var explicit = Number(image && (image.providerOrdinal || image.ordinal));
    if (Number.isInteger(explicit) && explicit > 0) return explicit;
    var match = /\[Image #(\d+)\]/i.exec(String(image && image.label || ''));
    return match ? Number(match[1]) : fallback;
  }

  function _normalize(image, index) {
    image = image && typeof image === 'object' ? image : {};
    var ordinal = _ordinal(image, index + 1);
    if (!image.clientId) {
      generatedId += 1;
      image.clientId = 'qp-image-' + Date.now().toString(36) + '-' + generatedId.toString(36);
    }
    image.status = _status(image);
    image.error = String(image.error || image.uploadError || '');
    if (image.status === 'uploading' && !image._uploadBlob) {
      image.status = 'failed';
      image.error = image.error || 'Upload was interrupted before it completed';
    }
    image.providerOrder = Number(image.providerOrder || ordinal);
    image.providerOrdinal = ordinal;
    image.providerLabel = String(image.providerLabel || image.label || ('[Image #' + ordinal + ']'));
    image.ordinal = ordinal;
    image.label = image.providerLabel;
    delete image.uploadStatus;
    delete image.uploadError;
    return image;
  }

  function hydrate(images) {
    if (!Array.isArray(images)) throw new TypeError('queue image list is required');
    var existing = draftByImages.get(images);
    if (existing) return existing;
    for (var index = 0; index < images.length; index += 1) images[index] = _normalize(images[index], index);
    var draft = Draft.createDraft();
    draft.attachments = images;
    draftByImages.set(images, draft);
    return draft;
  }

  function _nextOrdinal(images) {
    return images.reduce(function (max, image, index) {
      return Math.max(max, _ordinal(image, index + 1));
    }, 0) + 1;
  }

  function addUploading(images, metadata) {
    metadata = metadata || {};
    var draft = hydrate(images);
    var ordinal = _nextOrdinal(images);
    return Draft.addUploading(draft, Object.assign({}, metadata, {
      providerOrder: ordinal,
      providerOrdinal: ordinal,
      providerLabel: '[Image #' + ordinal + ']',
    }));
  }

  function markReady(images, clientId, metadata) {
    return Draft.markReady(hydrate(images), clientId, metadata);
  }

  function markFailed(images, clientId, error) {
    return Draft.markFailed(hydrate(images), clientId, error);
  }

  function retryUpload(images, clientId) {
    return Draft.retryFailed(hydrate(images), clientId, {
      phase: 'upload',
      preserveProviderOrder: true,
    });
  }

  function remove(images, clientId) {
    return Draft.removeAttachment(hydrate(images), clientId);
  }

  function status(image) {
    return _status(image);
  }

  function error(image) {
    return String(image && (image.error || image.uploadError) || '');
  }

  var api = {
    hydrate: hydrate,
    addUploading: addUploading,
    markReady: markReady,
    markFailed: markFailed,
    retryUpload: retryUpload,
    remove: remove,
    status: status,
    error: error,
  };

  if (typeof window !== 'undefined') window.TerminalQueueAttachments = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
