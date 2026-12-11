'use strict';

function _nonNegative(value) {
  return Math.max(0, Number(value) || 0);
}

function compactMemoryInventory(inventory) {
  if (!inventory || typeof inventory !== 'object') return null;
  return {
    generated_at: inventory.generated_at || null,
    cache_count: _nonNegative(inventory.cache_count),
    current_bytes: _nonNegative(inventory.current_bytes),
    max_bytes: _nonNegative(inventory.max_bytes),
    pressure: inventory.pressure && typeof inventory.pressure === 'object'
      ? { ...inventory.pressure }
      : null,
  };
}

function compactHeap(heap) {
  if (!heap || typeof heap !== 'object') return null;
  return {
    rss_bytes: _nonNegative(heap.rss_bytes ?? heap.rss),
    heap_used_bytes: _nonNegative(heap.heap_used_bytes ?? heap.heapUsed),
    heap_total_bytes: _nonNegative(heap.heap_total_bytes ?? heap.heapTotal),
    external_bytes: _nonNegative(heap.external_bytes ?? heap.external),
    array_buffers_bytes: _nonNegative(heap.array_buffers_bytes ?? heap.arrayBuffers),
  };
}

function compactSerialization(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    request_bytes: _nonNegative(value.request_bytes ?? value.requestBytes),
    result_bytes: _nonNegative(value.result_bytes ?? value.resultBytes),
    handler_ms: _nonNegative(value.handler_ms ?? value.handlerMs),
    encode_ms: _nonNegative(value.encode_ms ?? value.encodeMs),
    transfer_ms: _nonNegative(value.transfer_ms ?? value.transferMs),
    decode_ms: _nonNegative(value.decode_ms ?? value.decodeMs),
  };
}

module.exports = {
  compactHeap,
  compactMemoryInventory,
  compactSerialization,
};
