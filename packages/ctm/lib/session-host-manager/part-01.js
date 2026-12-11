// @a4-section session-host-manager/part-01 -- moved verbatim from ../session-host-manager.js (V lines 44-62) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
// @a4-prelude-end

// Keep the original eager dependency order above; the extracted modules reuse those cached imports.
let _openHostLogFd, _writeFrame, DEFAULT_START_TIMEOUT_MS, DEFAULT_KILL_TIMEOUT_MS, POOL_EMPTY_EXIT_CODE, HOST_LINGER_EXPIRED_EXIT_CODE, EMPTY_TRIM_MIRRORS_RESULT, POOL_RPC_LATE_TOMBSTONE_CAP, _durationMs, _sleep, TERMINATE_ACK_TIMEOUT_MS, _stampMainArrival, ADOPT_DIAL_TIMEOUT_MS, _startScopeMove; srv.$step(() => { ({
  _openHostLogFd,
  _writeFrame,
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_KILL_TIMEOUT_MS,
  POOL_EMPTY_EXIT_CODE,
  HOST_LINGER_EXPIRED_EXIT_CODE,
  EMPTY_TRIM_MIRRORS_RESULT,
  POOL_RPC_LATE_TOMBSTONE_CAP,
  _durationMs,
  _sleep,
  TERMINATE_ACK_TIMEOUT_MS,
  _stampMainArrival,
  ADOPT_DIAL_TIMEOUT_MS,
  _startScopeMove,
} = require('./session-host-helpers')); }, 'const');
let HostedPtyAdapter, HeadlessTerminalRouter; srv.$step(() => { ({ HostedPtyAdapter, HeadlessTerminalRouter } = require('./session-host-adapters')); }, 'const');
// @a4-epilogue-begin
srv.$provide({
  get _openHostLogFd() { return _openHostLogFd; }, get _writeFrame() { return _writeFrame; },
  get POOL_EMPTY_EXIT_CODE() { return POOL_EMPTY_EXIT_CODE; },
  get HOST_LINGER_EXPIRED_EXIT_CODE() { return HOST_LINGER_EXPIRED_EXIT_CODE; },
  get EMPTY_TRIM_MIRRORS_RESULT() { return EMPTY_TRIM_MIRRORS_RESULT; },
  get POOL_RPC_LATE_TOMBSTONE_CAP() { return POOL_RPC_LATE_TOMBSTONE_CAP; }, get _sleep() { return _sleep; },
  get TERMINATE_ACK_TIMEOUT_MS() { return TERMINATE_ACK_TIMEOUT_MS; },
  get _stampMainArrival() { return _stampMainArrival; },
  get ADOPT_DIAL_TIMEOUT_MS() { return ADOPT_DIAL_TIMEOUT_MS; },
  get _startScopeMove() { return _startScopeMove; }, get HostedPtyAdapter() { return HostedPtyAdapter; },
  get HeadlessTerminalRouter() { return HeadlessTerminalRouter; },
}, 'ccccccccccccc');
}; // @a4-epilogue-end
