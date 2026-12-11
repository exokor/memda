(function (factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else if (typeof window !== 'undefined') {
    window.CTMHistoryViewProof = factory();
  }
})(function () {
  'use strict';

  const KEYS = [
    'version',
    'serverBootId',
    'storeEpoch',
    'canonicalSessionId',
    'view',
    'population',
    'historyLifetimeId',
    'orderingRevision',
  ];
  const VIEWS = new Set(['memda-messages-v2', 'conversation-v2', 'conversation-v3', 'conversation-v4']);
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const HEX_128 = /^[0-9a-f]{32}$/;
  const SQL_INTEGER = /^(?:[2-9]|[1-9][0-9]+)$/;
  const MAX_SQL_INTEGER = '9223372036854775807';

  function ownData(source, key) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
    return { value: descriptor.value };
  }

  function isHex128(value) {
    return typeof value === 'string' && value.length === 32 && HEX_128.test(value);
  }

  function isOrderingRevision(value) {
    return typeof value === 'string'
      && SQL_INTEGER.test(value)
      && (value.length < MAX_SQL_INTEGER.length
        || (value.length === MAX_SQL_INTEGER.length && value <= MAX_SQL_INTEGER));
  }

  function normalizeHistoryViewProof(value) {
    let fields;
    try {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      fields = Object.create(null);
      for (const key of KEYS) {
        const field = ownData(value, key);
        if (!field) return null;
        fields[key] = field.value;
      }
    } catch {
      // A Proxy can reject own-descriptor inspection; it is invalid untrusted input.
      return null;
    }

    if (fields.version !== 1
      || typeof fields.serverBootId !== 'string' || fields.serverBootId.length !== 36 || !UUID.test(fields.serverBootId)
      || !isHex128(fields.storeEpoch)
      || typeof fields.canonicalSessionId !== 'string' || !/\S/.test(fields.canonicalSessionId)
      || !VIEWS.has(fields.view)
      || (fields.population !== 'materialized' && fields.population !== 'absent')) return null;

    if (fields.population === 'materialized') {
      if (!isHex128(fields.historyLifetimeId) || !isOrderingRevision(fields.orderingRevision)) return null;
    } else if (fields.historyLifetimeId !== null || fields.orderingRevision !== null) {
      return null;
    }

    return Object.freeze({
      version: fields.version,
      serverBootId: fields.serverBootId,
      storeEpoch: fields.storeEpoch,
      canonicalSessionId: fields.canonicalSessionId,
      view: fields.view,
      population: fields.population,
      historyLifetimeId: fields.historyLifetimeId,
      orderingRevision: fields.orderingRevision,
    });
  }

  function sameHistoryViewProof(left, right) {
    const normalizedLeft = normalizeHistoryViewProof(left);
    const normalizedRight = normalizeHistoryViewProof(right);
    if (!normalizedLeft || !normalizedRight) return false;
    return KEYS.every(key => normalizedLeft[key] === normalizedRight[key]);
  }

  return { normalizeHistoryViewProof, sameHistoryViewProof };
});
