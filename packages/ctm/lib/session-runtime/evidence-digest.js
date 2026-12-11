'use strict';

const { createHash } = require('node:crypto');

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => (
    `${JSON.stringify(key)}:${canonicalJson(value[key])}`
  )).join(',')}}`;
}

function stableDigest(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

module.exports = { canonicalJson, stableDigest };
