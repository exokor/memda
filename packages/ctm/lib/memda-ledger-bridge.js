'use strict';

function responseError(response) {
  const code = response?.json?.code || 'memda_ledger_append_failed';
  const error = new Error(response?.json?.error || response?.json?.message || code);
  error.code = code;
  error.status = Number(response?.status || 0);
  error.response = response;
  return error;
}

function enqueueConversationEditBridge({
  conversationSessionId,
  prompt,
  sourceMessageId,
  editOfSourceMessageId,
  attachments = [],
  requestJson,
  materializePriorHistory = null,
  onError = null,
} = {}) {
  if (!conversationSessionId || !sourceMessageId || !editOfSourceMessageId
      || typeof requestJson !== 'function') {
    return { enqueued: false, completion: Promise.resolve(null) };
  }

  const pathname = `/api/memda/conversations/${encodeURIComponent(conversationSessionId)}/turns/append`;
  const options = {
    method: 'POST',
    body: {
      materializer: 'ctm',
      prompt: String(prompt || ''),
      source_message_id: String(sourceMessageId),
      edit_of_source_message_id: String(editOfSourceMessageId),
      attachments: Array.isArray(attachments) ? attachments : [],
    },
  };

  const append = async () => {
    const response = await requestJson(pathname, options);
    if (response?.status >= 200 && response.status < 300) return response.json?.data || null;
    return response;
  };

  const completion = Promise.resolve().then(async () => {
    let response = await append();
    if (response?.status === 409
        && response?.json?.code === 'canonical_source_not_materialized'
        && typeof materializePriorHistory === 'function') {
      await materializePriorHistory();
      response = await append();
    }
    if (response?.status != null) throw responseError(response);
    return response;
  });

  if (typeof onError === 'function') completion.catch(onError);
  return { enqueued: true, completion };
}

module.exports = { enqueueConversationEditBridge };
