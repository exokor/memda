'use strict';

// The ONE OS
// awake clock behind every worker deadline. A worker's allowance is time the HOST WAS AWAKE,
// so a laptop sleeping mid-request must not spend it.
//
// process.hrtime.bigint() and
// mach_continuous_time both INCLUDE host sleep, so neither is an awake clock. The three readings used here
// exclude suspend: macOS mach_absolute_time, Linux CLOCK_MONOTONIC (what libuv's own uv_hrtime
// uses there), Windows QueryUnbiasedInterruptTime.
//
// Contract: { wallNow: () => integer epoch ms, awakeNow: () => integer uptime ms,
//             source: 'mach_absolute_time'|'CLOCK_MONOTONIC'|'QueryUnbiasedInterruptTime'|'injected' }
// An unsupported platform, a failed native load or a non-integer reading throws an error coded
// worker_clock_unavailable -- there is no wall-clock fallback wearing an awake clock's name.

const CLOCK_UNAVAILABLE = 'worker_clock_unavailable';
const CLOCK_SOURCES = Object.freeze(['mach_absolute_time', 'CLOCK_MONOTONIC', 'QueryUnbiasedInterruptTime', 'injected']);

/** The OS awake clock a platform would use, WITHOUT loading anything: 'unavailable' names a platform
 *  that has no awake clock, whose first reading throws worker_clock_unavailable. */
function platformClockSource(platform = process.platform) {
  if (platform === 'darwin') return 'mach_absolute_time';
  if (platform === 'linux') return 'CLOCK_MONOTONIC';
  if (platform === 'win32') return 'QueryUnbiasedInterruptTime';
  return 'unavailable';
}

// Timing metadata rides on the budget journal (v4) and on the status snapshot. `basis` says
// whether the elapsed reading is OS awake time or a legacy wall-clock stand-in; `source` names
// where the reading came from ('legacy_journal' = replayed from a v1-v3 record, 'unavailable' =
// the host clock could not be read and the generation stopped).
const TIMING_BASES = Object.freeze(['awake', 'legacy_wall']);
const TIMING_SOURCES = Object.freeze([...CLOCK_SOURCES, 'legacy_journal', 'unavailable']);

// Fixed paths only -- no caller-supplied library path or symbol name ever reaches koffi.
const MACH_LIBRARY = '/usr/lib/libSystem.B.dylib';
const WINDOWS_LIBRARY = 'kernel32.dll';
const NANOSECONDS_PER_MILLISECOND = 1e6;

function clockUnavailable(message, cause) {
  const error = new Error(`worker clock unavailable: ${message}`);
  error.code = CLOCK_UNAVAILABLE;
  if (cause !== undefined) error.cause = cause;
  return error;
}

/** @returns {number} a nonnegative integer count of milliseconds, or throws worker_clock_unavailable */
function integerMilliseconds(value, label) {
  const numeric = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(numeric) || numeric < 0) {
    throw clockUnavailable(`${label} reading is not a nonnegative integer millisecond count`);
  }
  return numeric;
}

// A native counter conversion divides (mach ticks by the timebase, Windows 100 ns ticks by 10^4),
// so the raw quotient is legitimately fractional. Truncating it is fine; a value that is not a
// finite, nonnegative, SAFE integer after truncation (overflow to Infinity, NaN, a negative) is not
// -- the reading is refused rather than silently coerced into an allowance.
function floorMilliseconds(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw clockUnavailable(`${label} reading is not a nonnegative finite number of milliseconds`);
  }
  const milliseconds = Math.floor(value);
  if (!Number.isSafeInteger(milliseconds)) throw clockUnavailable(`${label} reading overflows the integer millisecond range`);
  return milliseconds;
}

// One loaded library per platform, kept referenced for the process lifetime: a collected koffi
// handle would unload the library under its own closures. ONLY the default production loader is
// cached: a caller-supplied loader must never be served another loader's binding (test isolation,
// and a failure probe that would otherwise be masked by an earlier success).
const _productionBindings = new Map();

function machBinding(koffi) {
  const library = koffi.load(MACH_LIBRARY);
  const timebase = koffi.struct({ numer: 'uint32_t', denom: 'uint32_t' });
  const timebaseFn = library.func('mach_timebase_info', 'int', [koffi.out(koffi.pointer(timebase))]);
  const absoluteFn = library.func('uint64_t mach_absolute_time(void)');
  const info = {};
  const status = timebaseFn(info);
  if (status !== 0) throw clockUnavailable(`mach_timebase_info returned status ${status}`);
  const { numer, denom } = info;
  if (!Number.isSafeInteger(numer) || numer <= 0 || !Number.isSafeInteger(denom) || denom <= 0) {
    throw clockUnavailable('mach_timebase_info returned an invalid timebase');
  }
  return {
    source: 'mach_absolute_time',
    library,
    read: () => floorMilliseconds(Number(absoluteFn()) * numer / denom / NANOSECONDS_PER_MILLISECOND, 'mach_absolute_time'),
  };
}

function windowsBinding(koffi) {
  const library = koffi.load(WINDOWS_LIBRARY);
  // Windows BOOL is an int (__stdcall), not a C bool: QueryUnbiasedInterruptTime returns nonzero on
  // success and zero on failure, so a zero return is the failure signal -- not a zero reading.
  const queryFn = library.func('int __stdcall QueryUnbiasedInterruptTime(_Out_ uint64_t *count)');
  const out = [0n];
  return {
    source: 'QueryUnbiasedInterruptTime',
    library,
    read: () => {
      const status = queryFn(out);
      if (!Number.isSafeInteger(status) || status === 0) throw clockUnavailable('QueryUnbiasedInterruptTime reported failure or an invalid BOOL');
      return floorMilliseconds(Number(out[0]) / 10000, 'QueryUnbiasedInterruptTime'); // 100-nanosecond ticks
    },
  };
}

function nativeBinding(platform, loadKoffi, cache) {
  if (platform !== 'darwin' && platform !== 'win32') throw clockUnavailable(`unsupported platform ${String(platform)}`);
  if (cache && _productionBindings.has(platform)) return _productionBindings.get(platform);
  let binding;
  try {
    const koffi = loadKoffi();
    binding = platform === 'darwin' ? machBinding(koffi) : windowsBinding(koffi);
  } catch (error) {
    if (error && error.code === CLOCK_UNAVAILABLE) throw error;
    throw clockUnavailable(`the ${platform} native clock library could not be loaded`, error);
  }
  if (cache) _productionBindings.set(platform, binding);
  return binding;
}

const TIMING_KEYS = ['basis', 'source', 'startedAt', 'activeElapsedMs', 'wallElapsedMs', 'absoluteExpiresAt'];

/** The integer-ms timing envelope shared by the budget journal and the status snapshot. */
function validTiming(timing) {
  if (!timing || typeof timing !== 'object' || Array.isArray(timing)) return false;
  if (!Object.keys(timing).every((key) => TIMING_KEYS.includes(key))) return false; // no unknown timing field
  if (!TIMING_BASES.includes(timing.basis) || !TIMING_SOURCES.includes(timing.source)) return false;
  const counts = ['startedAt', 'activeElapsedMs', 'wallElapsedMs', 'absoluteExpiresAt']; // exact key set, all required
  if (!counts.every((key) => Object.prototype.hasOwnProperty.call(timing, key))) return false;
  if (!counts.every((key) => Number.isSafeInteger(timing[key]) && timing[key] >= 0)) return false;
  return timing.absoluteExpiresAt >= timing.startedAt;
}

/**
 * @param {{platform?:string, wallNow?:() => number, awakeNow?:() => number, loadKoffi?:() => object}} [options]
 *   An injected awakeNow never loads the native library (the deterministic test clock).
 * @returns {{wallNow:() => number, awakeNow:() => number, source:string}}
 */
function createWorkerClock({ platform = process.platform, wallNow = Date.now, awakeNow, loadKoffi } = {}) {
  if (typeof wallNow !== 'function') throw new TypeError('createWorkerClock: wallNow must be a function');
  const readWall = () => integerMilliseconds(wallNow(), 'wall');
  if (awakeNow !== undefined) {
    if (typeof awakeNow !== 'function') throw new TypeError('createWorkerClock: awakeNow must be a function');
    return Object.freeze({ wallNow: readWall, awakeNow: () => integerMilliseconds(awakeNow(), 'awake'), source: 'injected' });
  }
  const injectedLoader = typeof loadKoffi === 'function';
  const binding = platform === 'linux'
    ? { source: 'CLOCK_MONOTONIC', read: () => integerMilliseconds(process.hrtime.bigint() / 1000000n, 'CLOCK_MONOTONIC') }
    : nativeBinding(platform, injectedLoader ? loadKoffi : () => require('koffi'), !injectedLoader);
  return Object.freeze({ wallNow: readWall, awakeNow: () => binding.read(), source: binding.source });
}

module.exports = { createWorkerClock, platformClockSource, validTiming, clockUnavailable, integerMilliseconds, floorMilliseconds, CLOCK_UNAVAILABLE, CLOCK_SOURCES, TIMING_BASES, TIMING_SOURCES, TIMING_KEYS, MACH_LIBRARY, WINDOWS_LIBRARY };
