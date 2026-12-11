'use strict';

// The pairing window — the ONE owner of the LAN listener's lifetime on a machine that holds no pool.
//
// The problem it closes: lib/lan-listener.js opens only when its `hasPool()` gate is true.
// A brand-new machine has no pool,
// so it serves no LAN listener, so a hub on the same LAN has nothing to dial. This module opens the
// listener on an UNPOOLED machine for exactly as long as that machine is showing a pairing code, and
// shuts it again the moment the code is spent or expires — a bounded, self-closing window, never
// a permanently open port.
//
// The open predicate is `lanDirectEnabled() && (hasPool() || offersLive())`. `offersLive` is
// lib/machine-pairing.js's `hasLiveOffers()` — "is this box showing a live code right now", a
// boolean that never carries a code. Both predicates are INJECTED (this module owns no SQL and no
// flag read of its own), so the unit test never touches a real pool, a real offer store or this
// host's interfaces.
//
// The window inherits the code's own bounds (10-minute TTL, ≤3 live offers, single use,
// 5-miss burn) instead of inventing a lifetime of its own. The re-check interval is a BACKSTOP, not
// the bound: a spent or expired offer closes the window on the next reconcile even if the timer
// never fires. The interval is cleared by close() and `.unref()`'d, so it can never be the reason
// the event loop stays alive.
//
// Serialization: every reconcile() is queued behind ONE internal promise chain, so two
// concurrent calls can never both bind. A rejected link is swallowed out of the chain tail, so a
// transient failure can never poison the calls that follow it.
//
// The listener keeps its OWN `lanDirectEnabled()` check, its own address list and its own TLS
// material: this module passes `hasPool: () => true` because IT has already made the decision, and
// `CTM_LAN_DIRECT=0` still yields an empty handle from the listener itself. Nothing here
// widens the machines-only rule — the window only decides whether a listener EXISTS.
//
// Rebind on a LAN address change: the window reconciles the listener's ADDRESS SET, not just
// its serving bit. lib/lan-listener.js binds one https server per private LAN IPv4 and freezes those
// rows, so a machine whose address changed (a laptop that moved networks, an interface re-addressed
// by DHCP) kept advertising the VANISHED address — the manifest's `_lanTlsBlock`, the relay's
// `resolveTunnelTarget` and every peer dialled it — until a process restart re-ran the bind. So on
// every serving reconcile the window compares the bound address set with the host's current address
// set (the SAME enumeration rule the listener bound under, read through the module object so test
// stubs are honoured) and, on any difference, stops the stale handle and opens again — exactly what a
// restart did, with the same TLS material path, port and upgrade handler. The 15 s re-check tick is
// the detector (matching packages/shared/network/link-watch.js's 5 s interface poll); no new timer, no new
// subscription, no new flag: this is a bug fix, always on.

const lanListener = require('./lan-listener');
const { lanDirectEnabled } = require('./lan-direct-flag');

// Well under the 10-minute offer TTL, and a tick is one cheap `hasLiveOffers()` read.
const DEFAULT_RECHECK_MS = 15000;

/**
 * The identity of an ADDRESS SET: sorted, de-duplicated, joined. Order and repeats never matter — a
 * host that enumerates the same addresses in a different order is not a rebind.
 *
 * @param {Array<string>} addresses
 * @returns {string}
 */
function addressSetKey(addresses) {
  return [...new Set(addresses.map((address) => String(address)))].sort().join(',');
}

/**
 * The pairing window.
 *
 * @param {object} input
 * @param {string} [input.dataDir] `<dataDir>/lan-tls` holds the key/cert pair (forwarded verbatim)
 * @param {number} [input.primaryPort] the primary port, for the listener's +10 default port
 * @param {Function} input.handler the real request handler (`S._ledgeredHttpHandler`)
 * @param {Function} [input.hasPool] "does this machine hold a pool credential" — the default
 *   `hasPool()` in lib/machine-pool.js is what the caller passes; a throw is read as `false`
 * @param {Function} [input.offersLive] "is this machine showing a live pairing code" — the real one
 *   is `createMachinePairing(...).hasLiveOffers()`; a throw is read as `false`
 * @param {object} [input.logger] `{warn}` sink; defaults to `console`
 * @param {object|Function} [input.networkInterfaces] defaults to `os.networkInterfaces()` (the seam
 *   that decides the served addresses, and the counter a test can inject to count binds)
 * @param {number} [input.port] explicit listener port (0 = OS-assigned); defaults to `CTM_LAN_PORT`
 *   / primaryPort + 10
 * @param {string} [input.bindHost] bind every address on this host instead of its own address — the
 *   fixture seam lib/lan-listener.js already takes, forwarded unchanged
 * @param {number} [input.recheckMs] the backstop re-check interval (default 15000)
 * @param {Function} [input.onServing]: `(rows) => void`, called ONCE on each transition into
 *   serving — and again, whenever a still-serving listener's URL set changed (a rebind moved
 *   the address or the port) — with the listener rows the module just bound (each carries `ip`/
 *   `port`/`url`/`fingerprint`/`spki`). The caller advertises from those rows; nothing here reads a
 *   flag for it. A throw (or a rejected promise) is REPORTed and ignored — advertising is
 *   best-effort and must never fail a reconcile.
 * @param {Function} [input.onClosed]: `() => void`, called ONCE on each transition out of
 *   serving (spent/expired offer, or `close()`), so the caller stops advertising within the same
 *   reconcile. Same REPORT-and-ignore rule as `onServing`.
 * @param {Function} [input.subscribe]: `(fn) => unsubscribe`. `fn` is called on every
 *   pool-state notification (lib/machine-pool.js `addPoolListener` is the real one) and each call
 *   runs `reconcile()`, so a decision made before the pool finished loading is revisited. Injected
 *   like `hasPool`/`offersLive` — this module never requires lib/machine-pool.js. `close()`
 *   unsubscribes, so a notification that arrives after the window is shut can never re-open it.
 * @param {() => boolean} [input.outboundOnly]: is the outbound-only policy in force? When
 *   true the window NEVER serves — injected like `hasPool`/`offersLive`; the default reaches the
 *   ONE accessor `lib/outbound-only.js#outboundOnlyInForce`. A throw reads "not in force".
 * @param {(fn: Function) => Function} [input.subscribeOutboundOnly]: `(fn) => unsubscribe`;
 *   `fn` is called on every change of the outbound-only fact (the real one is
 *   `lib/outbound-only.js#onOutboundOnlyChange`) and each call runs `reconcile()`. `close()` unsubscribes.
 * @param {() => boolean} [input.prefAllowsLan]: does the owner's per-box preference allow the LAN
 *   listener? The boot passes
 *   `prefs.get('lan_listener') !== false`; the default `() => true` (and a throw) is today's rule.
 * @param {(fn: Function) => Function} [input.subscribePrefs]: `(fn) => unsubscribe`; `fn` is called
 *   on every preference change (the real one is `prefs.onChange`) and each call runs `reconcile()`.
 *   `close()` unsubscribes.
 * @returns {{reconcile: () => Promise<{serving:boolean,urls:string[],fingerprint:string}>,
 *   setUpgradeHandler: (fn: Function|null) => void, close: () => Promise<void>,
 *   state: () => {serving:boolean,urls:string[],fingerprint:string}}}
 */
function createLanPairingWindow({
  dataDir,
  primaryPort,
  handler,
  hasPool,
  offersLive,
  logger,
  networkInterfaces,
  port,
  bindHost,
  subscribe,
  outboundOnly,
  subscribeOutboundOnly,
  prefAllowsLan,
  subscribePrefs,
  recheckMs = DEFAULT_RECHECK_MS,
  onServing,
  onClosed,
} = {}) {
  const sink = logger && typeof logger === 'object' ? logger : console;
  const warn = typeof sink.warn === 'function' ? sink.warn.bind(sink) : () => {};
  const intervalMs = Number.isFinite(recheckMs) && recheckMs > 0 ? Math.trunc(recheckMs) : DEFAULT_RECHECK_MS;
  // The outbound-only
  // predicate and its change subscription, injected like `hasPool`/`offersLive` so the unit test drives
  // both; the defaults reach the ONE accessor (lib/outbound-only.js). A reader that throws — or none —
  // reads "not in force", so this module can only ever REMOVE a listener, never fail to close one.
  const outboundOnlyReader = typeof outboundOnly === 'function' ? outboundOnly
    : () => require('./outbound-only').outboundOnlyInForce();
  const subscribeOutbound = typeof subscribeOutboundOnly === 'function' ? subscribeOutboundOnly
    : (fn) => require('./outbound-only').onOutboundOnlyChange(fn);

  let _handle = null;
  let _timer = null;
  let _upgradeHandler = null;
  // Bumped by close(); a start that was already in flight when it happened must not leave a port
  // bound behind a caller that has been told the window is shut.
  let _stopEpoch = 0;
  // The one serialization link. Never left in a rejected state.
  let _chain = Promise.resolve();
  // The pool-state subscription. A no-op until `_subscribeToPool()` runs, and reset to a
  // no-op by close() so the teardown is idempotent.
  let _unsubscribe = () => {};
  // The outbound-only change subscription — the live stop/start seam (`_subscribeToOutboundOnly`).
  let _unsubscribeOutbound = () => {};
  // The access-method preference subscription (`_subscribeToPrefs`).
  let _unsubscribePrefs = () => {};
  // The LAST serving verdict the callbacks were told about, so `onServing`/`onClosed`
  // fire on a TRANSITION only — never once per reconcile tick, which would re-spawn an advertisement
  // every 15 s.
  let _wasServing = false;
  // The sorted, joined urls of the last state the callbacks SAW. A rebind under a still-serving
  // listener changes the urls (a new port, a new address), and the caller must re-advertise from the
  // new rows — so a changed key re-fires `onServing` even with no serving transition. Reset on close.
  let _lastUrlsKey = '';
  // The host's address-set key at the previous serving reconcile (null = not yet seen).
  let _lastWantKey = null;

  /**
   * The public shape, read straight off the listener module — this module keeps no copy of the urls.
   * Read through the module object (not a destructured binding) so a harness that stubs
   * `currentLanListeners()` — tests/lan-advertise.test.js does exactly that — is honoured here too.
   */
  function _snapshot() {
    const rows = lanListener.currentLanListeners();
    return {
      serving: rows.length > 0,
      urls: rows.map((row) => row.url),
      fingerprint: rows.length ? rows[0].fingerprint : '',
    };
  }

  /**
   * Hand the current serving state to the injected callbacks on a TRANSITION,
   * and ALSO when a still-serving listener's URL SET changed (a rebind moved the port or the address).
   * `rows` are the raw listener rows (with `spki`/`port`) so the caller can advertise straight from
   * them. A callback that throws (or rejects) is REPORTed and swallowed: advertising is best-effort,
   * and a failed advertisement must never fail — or re-open — the listener decision that just ran.
   */
  function _syncServing() {
    const rows = lanListener.currentLanListeners();
    const serving = rows.length > 0;
    const urlsKey = rows.map((row) => row.url).sort().join(',');
    if (serving === _wasServing && urlsKey === _lastUrlsKey) return;
    _wasServing = serving;
    _lastUrlsKey = urlsKey;
    const fn = serving ? onServing : onClosed;
    if (typeof fn !== 'function') return;
    try {
      const result = fn(serving ? rows : undefined);
      if (result && typeof result.catch === 'function') {
        result.catch((error) => {
          // REPORT: an async callback that rejects must not become an unhandled rejection.
          warn('[lan-pairing-window] serving callback failed:', (error && error.message) || 'unknown error');
        });
      }
    } catch (error) {
      // REPORT: a synchronous throw names the failed callback; the listener decision stands regardless.
      warn('[lan-pairing-window] serving callback failed:', (error && error.message) || 'unknown error');
    }
  }

  /**
   * The two predicates, read through the same fail-closed rule the listener applies to its own
   * pool gate: a reader that throws (or is absent) is "no", never a bind and never a throw out of
   * reconcile. The window serves a PORT, so every failure direction here has to be the closed one.
   */
  async function _predicate(fn) {
    if (typeof fn !== 'function') return false;
    try {
      return !!(await fn());
    } catch {
      return false; // expected: a pool/offer store that cannot be read holds no credential and no live code, so it grants no listener.
    }
  }

  function _armTimer() {
    if (_timer) return;
    _timer = setInterval(() => {
      reconcile().catch((error) => {
        // REPORT: an unhandled rejection here would take the process down. One line names the failed
        // periodic re-check; the next tick retries and the caller's own state is unchanged.
        warn('[lan-pairing-window] reconcile failed:', (error && error.message) || 'unknown error');
      });
    }, intervalMs);
    // The backstop must never be the reason the process stays alive.
    if (typeof _timer.unref === 'function') _timer.unref();
  }

  function _clearTimer() {
    if (!_timer) return;
    clearInterval(_timer);
    _timer = null;
  }

  async function _open() {
    const epoch = _stopEpoch;
    const handle = await lanListener.startLanListeners({
      dataDir,
      primaryPort,
      handler,
      // A listener that opens LATER still gets the router init/08.js installed (the lifecycle).
      upgradeHandler: _upgradeHandler || undefined,
      // The window already made the decision; the listener keeps its own `lanDirectEnabled()` check,
      // so CTM_LAN_DIRECT=0 still yields an empty handle here.
      hasPool: () => true,
      logger,
      networkInterfaces,
      port,
      bindHost,
    });
    if (epoch !== _stopEpoch) {
      // close() landed while this start was in flight: the caller was already told the window is
      // closed, so this listener must not outlive it.
      await handle.stop();
      return;
    }
    _handle = handle;
    _armTimer();
  }

  async function _stopHandle() {
    const handle = _handle;
    _handle = null;
    if (handle) await handle.stop();
  }

  /**
   * The listener is up — is it serving the address set this host has RIGHT NOW? A listener
   * bound to an address the machine no longer owns is dead weight: the manifest advertises a URL no
   * peer can reach and the relay's tunnel to self answers 502, until a process restart rebinds it. So
   * compare the bound addresses with the current enumeration (the same `listLanAddresses` /
   * `currentInterfaceRegistry` rule lib/lan-listener.js bound under, read through the module object so
   * a stubbed harness is honoured) and, on any difference, do exactly what that restart did: stop the
   * stale handle and open again.
   *
   * An interface table that cannot be read is REPORTed and the CURRENT handle is kept — an unreadable
   * enumeration must never take a working listener down. A `want` that is empty still stops the stale
   * handle (nothing is served on a vanished address), and the `!serving` path retries `_open()` on
   * later ticks.
   */
  /**
   * The host's current LAN addresses under the rule the listener binds by, or null when the interface
   * table cannot be read (REPORTed once per failed read; the caller keeps what it has).
   */
  function _readWantAddresses() {
    try {
      return lanListener
        .listLanAddresses(networkInterfaces, { registry: lanListener.currentInterfaceRegistry() })
        .map((entry) => entry.address);
    } catch (error) {
      // REPORT: a host whose interface table cannot be enumerated keeps the listener it already has;
      // the next tick retries the read. Never a stop on an unknown address set.
      warn('[lan-pairing-window] cannot read the interface table; keeping the current listener:', (error && error.message) || 'unknown error');
      return null;
    }
  }

  async function _rebindIfAddressesChanged() {
    const bound = lanListener.currentLanListeners().map((row) => row.ip);
    const want = _readWantAddresses();
    if (!want) return;
    const boundKey = addressSetKey(bound);
    const wantKey = addressSetKey(want);
    // Rebind only when a BOUND address vanished, or the host's address set changed since the last
    // look. A wanted address that the listener could not bind (`bind failed ... (skipped)`) leaves
    // bound ⊊ want forever; without this guard every tick would tear the working listeners down.
    const wantSet = new Set(want);
    const stale = bound.some((ip) => !wantSet.has(ip));
    const wantChanged = _lastWantKey !== null && wantKey !== _lastWantKey;
    _lastWantKey = wantKey;
    if (boundKey === wantKey || (!stale && !wantChanged)) return;
    warn(`[lan-pairing-window] rebind reason=address_changed bound=${boundKey} want=${wantKey}`);
    await _stopHandle();
    await _open();
  }

  async function _reconcile() {
    // An outbound-only machine opens NO LAN listener. The predicate is FIRST, so the
    // mDNS advertisement (which starts only while serving, server/init/06.js `onServing`) stops with it.
    // The owner's per-box preference is ANDed AFTER outbound-only,
    // so outbound-only still wins over a stored `true` and an absent row changes nothing.
    const shouldServe = !_outboundOnly() && lanDirectEnabled() && _prefAllowsLan()
      && ((await _predicate(hasPool)) || (await _predicate(offersLive)));
    if (shouldServe) {
      // `!serving` is read from the listener module itself, so a handle that bound no address (no
      // private address, TLS unavailable) is retried on the next reconcile rather than assumed up.
      // A handle that IS serving is checked for a stale ADDRESS SET — a vanished address is
      // as "not serving" as no handle at all, and nothing else ever notices it.
      if (!_snapshot().serving) {
        await _open();
        // Baseline the host's address set this listener was opened against, so a later ADDED
        // address is a change, while a wanted address that could not bind is not.
        if (_snapshot().serving) {
          const want = _readWantAddresses();
          _lastWantKey = want ? addressSetKey(want) : null;
        }
      } else await _rebindIfAddressesChanged();
    } else {
      _clearTimer();
      await _stopHandle();
    }
    _syncServing();
    return _snapshot();
  }

  /** The policy predicate, read through the injected seam and never allowed to throw. */
  function _outboundOnly() {
    try {
      return outboundOnlyReader() === true;
    } catch {
      // expected: an unreadable policy is "not in force" — never leave a listener decision unmade
      return false;
    }
  }

  /** The owner's LAN preference; no seam, or a throwing one, is today's rule (serve). */
  function _prefAllowsLan() {
    if (typeof prefAllowsLan !== 'function') return true;
    try {
      return prefAllowsLan() !== false;
    } catch {
      return true; // expected: an unreadable preference is "no preference" — today's behaviour
    }
  }

  /**
   * Reconcile the listener against the current pool/offer state, serialized behind the internal
   * chain. Resolves with the CURRENT snapshot; rejects only with the start failure itself.
   *
   * @returns {Promise<{serving:boolean,urls:string[],fingerprint:string}>}
   */
  function reconcile() {
    const next = _chain.then(() => _reconcile());
    // The chain tail never rejects: the next caller's turn is unaffected by a failed link.
    _chain = next.then(() => {}, () => {});
    return next;
  }

  /** The same shape as reconcile(), computed synchronously with no I/O. */
  function state() {
    return _snapshot();
  }

  /**
   * Subscribe to pool-state notifications (the injected seam). Each notification runs the
   * PUBLIC reconcile() — never `_reconcile()` — so it serializes on `_chain` with every other caller
   * instead of opening a second path onto the listener. The notification itself is a thin
   * hop: the boot reconcile decided "do not serve" before the pool load settled, so a later
   * notification is the only thing that makes that verdict revisitable (lib/machine-pool.js).
   */
  function _subscribeToPool() {
    if (typeof subscribe !== 'function') return;
    let off = null;
    try {
      off = subscribe(() => {
        reconcile().catch((error) => {
          // REPORT: mirrors _armTimer — a notification must never produce an unhandled rejection. One
          // line names the failed re-check; the next notification (or the backstop tick) retries and
          // the caller's own state is unchanged.
          warn('[lan-pairing-window] reconcile failed:', (error && error.message) || 'unknown error');
        });
      });
    } catch (error) {
      // REPORT: a subscribe() that throws must not fail window creation — the window still reconciles
      // on its backstop timer, it just will not hear pool-state changes.
      warn('[lan-pairing-window] subscribe failed:', (error && error.message) || 'unknown error');
      return;
    }
    _unsubscribe = typeof off === 'function' ? off : () => {};
  }

  /**
   * Listen for a change of the outbound-only fact. Each notification runs the PUBLIC
   * reconcile() — never `_reconcile()` — so it serializes on `_chain` with every other caller.
   * Turning the fact ON stops the listener within one reconcile; turning it OFF restarts it (mDNS
   * follows: it is started/stopped by `onServing`/`onClosed`). A subscribe() that throws must not fail
   * window creation — the backstop timer still reconciles.
   */
  function _subscribeToOutboundOnly() {
    let off = null;
    try {
      off = subscribeOutbound(() => {
        reconcile().catch((error) => {
          // REPORT: a notification must never produce an unhandled rejection. One line names the
          // failed re-check; the next notification (or the backstop tick) retries.
          warn('[lan-pairing-window] outbound-only reconcile failed:', (error && error.message) || 'unknown error');
        });
      });
    } catch (error) {
      // REPORT: a subscribe() that throws must not fail window creation — the window still reconciles
      // on its backstop timer, it just will not hear fact changes.
      warn('[lan-pairing-window] outbound-only subscribe failed:', (error && error.message) || 'unknown error');
      return;
    }
    _unsubscribeOutbound = typeof off === 'function' ? off : () => {};
  }

  /**
   * Listen for owner preference changes, exactly like the
   * outbound-only subscription above — each notification runs the PUBLIC reconcile(), so a stored
   * `lan_listener=false` stops a serving listener within one reconcile and `true` reopens it.
   */
  function _subscribeToPrefs() {
    if (typeof subscribePrefs !== 'function') return;
    let off = null;
    try {
      off = subscribePrefs(() => {
        reconcile().catch((error) => {
          // REPORT: a notification must never produce an unhandled rejection; the next one (or the
          // backstop tick) retries.
          warn('[lan-pairing-window] preference reconcile failed:', (error && error.message) || 'unknown error');
        });
      });
    } catch (error) {
      // REPORT: a subscribe() that throws must not fail window creation — the backstop timer still
      // reconciles, it just will not hear preference changes.
      warn('[lan-pairing-window] preference subscribe failed:', (error && error.message) || 'unknown error');
      return;
    }
    _unsubscribePrefs = typeof off === 'function' ? off : () => {};
  }

  /** Install the WebSocket router for this window's listeners — now and for any opened later. */
  function setUpgradeHandler(fn) {
    _upgradeHandler = typeof fn === 'function' ? fn : null;
    lanListener.setLanUpgradeHandler(_upgradeHandler);
  }

  /**
   * Stop the listener if serving, clear the re-check interval and drop the pool subscription. Safe to
   * call twice.
   */
  async function close() {
    _stopEpoch += 1;
    _clearTimer();
    // Unsubscribe BEFORE the stop completes — a notification that arrived while the stop was in
    // flight would otherwise reconcile() and re-open a window the caller has been told is shut.
    _unsubscribe();
    _unsubscribe = () => {};
    _unsubscribeOutbound();
    _unsubscribeOutbound = () => {};
    _unsubscribePrefs();
    _unsubscribePrefs = () => {};
    await _stopHandle();
    // The advertisement dies with the listener — `_stopHandle()` cleared the rows, so this
    // observes serving:false and fires onClosed() synchronously inside the same close().
    _syncServing();
    // The url key is terminal with the window — a closed window advertises nothing.
    _lastUrlsKey = '';
    _lastWantKey = null;
  }

  _subscribeToPool();
  _subscribeToOutboundOnly();
  _subscribeToPrefs();

  return { reconcile, setUpgradeHandler, close, state };
}

module.exports = { createLanPairingWindow, DEFAULT_RECHECK_MS };
