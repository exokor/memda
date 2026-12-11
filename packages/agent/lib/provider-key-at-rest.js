'use strict';

// Provider-credential-at-rest helper — the memda entry point.
//
// The implementation is the mirrored pair packages/shared/provider-key-at-rest.js <->
// packages/agent/shared/provider-key-at-rest.js (byte-identical: packages/shared/storage/pg-backend.js
// and its memda mirror must require it by the SAME relative specifier to stay
// byte-identical themselves). The pair carries no MEMDA_*/CTM_* env read, so the
// MEMDA_DATA_DIR-aware default is pinned HERE, through lib/env-flags.js — the one
// allowed reader. Callers that already hold a db handle should pass `{ db }` so the
// key file is resolved beside the brain DB that holds the sealed rows.

const { strFlag } = require('./env-flags');
const impl = require('@memda/shared/provider-key-at-rest');

const configuredDataDir = String(strFlag('MEMDA_DATA_DIR', '') || '').trim();
if (configuredDataDir) impl.setDefaultDataDir(configuredDataDir);

module.exports = impl;
