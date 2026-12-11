'use strict';

// Thin re-export of the shared env-flags core (tools/lib-env-flags-core.js is
// shared by both memda and CTM — see
// packages/ctm/lib/env-flags.js for the sibling copy).
const core = require('../../../tools/lib-env-flags-core');

// The provider
// HTTP CONNECT timeout, defined ONCE. On a member whose VPN is stopped every
// model route points at a gateway whose TCP connect never completes; undici's
// 10s default connect timeout never fires before the caller's own abort
// (memory-planner's 3500ms budget), so the provider circuit never opens and
// every turn waits the full budget. A 1.5s connect bound fails fast, by name,
// while leaving a reachable gateway (which answers in ~1s, max 3.1s) alone.
//
// Read through this seam — the flag-read lint refuses raw `process.env.MEMDA_*`
// reads everywhere else, and this file is its documented owner. The default
// lives in source: a non-numeric value, or one below PROVIDER_CONNECT_TIMEOUT_MIN_MS
// (a stray 0/""/"fast" must not disable the guard or busy-loop), falls back to it.
const PROVIDER_CONNECT_TIMEOUT_FLAG = 'MEMDA_PROVIDER_CONNECT_TIMEOUT_MS';
const PROVIDER_CONNECT_TIMEOUT_DEFAULT_MS = 1500;
const PROVIDER_CONNECT_TIMEOUT_MIN_MS = 100;

/**
 * Resolve the provider HTTP connect timeout in milliseconds.
 * @param {Record<string, string|undefined>} [env] environment to read (tests inject one).
 * @returns {number} a positive integer ≥ PROVIDER_CONNECT_TIMEOUT_MIN_MS.
 */
function providerConnectTimeoutMs(env = process.env) {
  const raw = env ? env[PROVIDER_CONNECT_TIMEOUT_FLAG] : undefined;
  if (raw === undefined || raw === null || String(raw).trim() === '') return PROVIDER_CONNECT_TIMEOUT_DEFAULT_MS;
  const value = Number(String(raw).trim());
  if (!Number.isFinite(value) || value < PROVIDER_CONNECT_TIMEOUT_MIN_MS) return PROVIDER_CONNECT_TIMEOUT_DEFAULT_MS;
  return Math.floor(value);
}

module.exports = {
  ...core,
  PROVIDER_CONNECT_TIMEOUT_FLAG,
  PROVIDER_CONNECT_TIMEOUT_DEFAULT_MS,
  PROVIDER_CONNECT_TIMEOUT_MIN_MS,
  providerConnectTimeoutMs,
};
