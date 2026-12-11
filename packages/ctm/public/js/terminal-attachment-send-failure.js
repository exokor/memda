(function () {
  'use strict';

  // A SEND failure (the freeze/submit was refused) is not an UPLOAD failure: the bytes already
  // reached the box and the draft row still holds them, so retry is the owner's next Enter, never a
  // second paste. The one field written here is the single source BOTH renderings read -- the chip's
  // "Not sent" and the one keyed toast -- so the two can never disagree. Nothing is deleted from the
  // server; the callers own the transitions (a new attempt, a confirmed send, a removed chip).
  function _attachments(draft) {
    return draft && Array.isArray(draft.attachments) ? draft.attachments : [];
  }

  function record(draft, attachmentIds, info) {
    if (!draft) return false;
    var ids = Array.isArray(attachmentIds) ? attachmentIds : [];
    var details = info || {};
    var at = Date.now();
    _attachments(draft).forEach(function (attachment) {
      if (!attachment || ids.indexOf(attachment.clientId) === -1) return;
      attachment.sendFailure = { at: at, line: details.line, code: details.code, machineName: details.machineName };
    });
    draft.revision += 1;
    return true;
  }

  // The one clearing event. Deleting the field is what makes BOTH renderings agree, since both read
  // it. Returns true only when something changed, so a hot caller can skip a needless re-render/bump.
  function clear(draft) {
    if (!draft) return false;
    var changed = false;
    _attachments(draft).forEach(function (attachment) {
      if (attachment && attachment.sendFailure) { delete attachment.sendFailure; changed = true; }
    });
    if (changed) draft.revision += 1;
    return changed;
  }

  function has(draft) {
    return _attachments(draft).some(function (attachment) { return !!(attachment && attachment.sendFailure); });
  }

  function first(draft) {
    return _attachments(draft).find(function (attachment) { return !!(attachment && attachment.sendFailure); }) || null;
  }

  var api = { record: record, clear: clear, has: has, first: first };
  if (typeof window !== 'undefined') window.TerminalAttachmentSendFailure = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
