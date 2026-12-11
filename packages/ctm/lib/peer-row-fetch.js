'use strict';

// The ONE process-wide
// row-pinned fetch, as a lazy singleton. A pool member's row can be its self-signed LAN TLS listener
// (`https://<lan-ip>:3466`); a plain `globalThis.fetch` dial to it fails DEPTH_ZERO_SELF_SIGNED_CERT.
// lib/peer-transport.js `createRowPinnedFetch` fixes that for one dial, but a composition root builds
// its instance once — the many library dial sites that hold only a URL cannot each require the boot
// graph. This module is the seam between them: it builds the pinned fetch ONCE, on first use, from the
// registry's cached `listMachineRows()` list.
//
// Nothing opens at require time, and this module never requires the DB: the composition root
// (server/init/01.js) installs the registry reader with `setMachineRowsSource(() => db.listMachineRows())`.
// That keeps the DB's whole module closure out of every caller's import graph (test-reach: a lazy
// DB-owner-client require here made db.js's closure reachable from ~900 test files). A process that
// never installs a source pins nothing: its rows list is empty, so a self-signed LAN row dial fails
// closed (never unpinned). A row registered mid-run is dialable without a restart (rows are read per
// dial), and a non-LAN/non-https url passes straight to the caller's own transport — `peerRowFetch`
// adds only the pin.

let _fetch = null;
let _rowsSource = null;

/**
 * Install the registry reader (a function returning the cached machine rows). The composition root
 * calls this once at boot; a non-function clears it. Re-read per dial, so no restart is needed.
 */
function setMachineRowsSource(source) {
  _rowsSource = typeof source === 'function' ? source : null;
}

/**
 * The registry's cached machine rows, from the installed source (empty when none is installed), re-read
 * per call so a row registered mid-run is visible without a restart. Shared by the pinned fetch below
 * and the reach dialer's LAN row lookup.
 */
function listMachineRows() {
  if (!_rowsSource) return [];
  const rows = _rowsSource();
  return Array.isArray(rows) ? rows : [];
}

/** The one pinned fetch, built on first use. */
function _rowFetch() {
  if (_fetch === null) {
    _fetch = require('./peer-transport').createRowPinnedFetch({ rows: listMachineRows });
  }
  return _fetch;
}

/** Dial `url` through the row-pinned transport (see lib/peer-transport.js `createRowPinnedFetch`). */
function peerRowFetch(url, init) {
  return _rowFetch()(url, init);
}

module.exports = { peerRowFetch, listMachineRows, setMachineRowsSource };
