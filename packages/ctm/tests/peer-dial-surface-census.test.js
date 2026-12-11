'use strict';

// @test-inputs: ../lib/remote-machine-link.js ../lib/machine-registry/parts/01-probe-agent.js ../lib/remote-machine-link/
// @test-inputs: ../lib/hub-bridge-peer.js ../lib/pool-uplink.js ../lib/population-directory.js
// @test-inputs: ../lib/remote-session-forward.js ../lib/review-owner-route.js ../lib/remote-machine-proxy.js
// @test-inputs: ../lib/owner-machine-channel.js ../lib/hub-bridge-demand.js ../lib/fleet-hub.js ../lib/api/reach.js
// @test-inputs: ../lib/remote-machine-catalog-forward.js ../lib/remote-machine-create/parts/03-send-frame.js
// @test-inputs: ../lib/api/machine-directory-pairing.js ../lib/population-data-transport.js ../lib/population-runtime.js
// @test-inputs: ../lib/remote-machine-create/parts/02-peer-credential.js ../lib/pool-uplink-boot.js
// @test-inputs: ../lib/peer-row-fetch.js ../lib/peer-transport.js ../lib/peer-path.js ../lib/peer-transport/
// @test-inputs: ../server/parts/47-refresh-session.js ../server/init/13.js
// @test-inputs: ../lib/member-dial-candidates.js ../lib/population-directory-rows.js ../lib/population-history-transport.js
// @test-inputs: ../lib/api/machines/parts/02-handle-machine.js ../lib/fleet-fsevents-watch.js ../lib/agent-bundle/push.js
// @test-inputs: ../lib/remote-machine-link-retarget.js ../lib/brand-window-readiness.js ../bin/brand-window-readiness.js

// The DIAL SURFACE census: every
// fleet dialer that can reach a member's LAN listener must dial it through ONE of the pinned builders
// (`lib/peer-transport.js` `pinnedDialOptions`/`peerWsOptions`/`boundedPeerWsOptions`/`peerFetch`/
// `createRowPinnedFetch`, or `lib/remote-machine-create` `preparePeerDial`) — there is no third way to
// a self-signed LAN leaf. This test reads the modules' SOURCE, so the assertion is about the code that
// ships, not about a mock.
//
// Three failure modes it exists to catch:
//   1. a LAN dialer that stops reaching the pinned transport (a refactor that swaps the pinned fetch for
//      a bare one) — the positive table below goes red;
//   2. a NEW raw dialer anywhere under lib/ or server/ (`tls.connect(`, `new WebSocket(`,
//      `https.request(`, `net.connect(`) — the RAW_DIALS allow-list goes red, because a raw dial to a
//      member row is DEPTH_ZERO_SELF_SIGNED_CERT at best and an unpinned dial at worst;
//   3. a module anywhere under lib/ or server/ that COMPOSES a dial address out of a
//      machine row's own fields (`row.url` / `row.urls` / `row.lanTls` / `row.peer.relayOrigins`)
//      instead of asking `lib/member-dial-candidates.js` for the ONE order — the full scan at the
//      bottom goes red.
//
// KNOWN EXCEPTIONS, reported rather than edited (this file owns neither of the two dialer exceptions —
// see the modules that own them):
//   · lib/fleet-hub.js:539-540 (`_readBoxStatus`) and lib/fleet-hub.js:660 (`_sendBundle`) dial
//     `machine.url` with an INJECTED `fetchImpl` whose module-local default is `meshFetch`
//     (`lib/fleet-hub.js:687`) — a proxy-safe but UNPINNED fetch. Production injects the row-pinned
//     fetch at `server/parts/47-refresh-session.js:510` (`options.fetch`), which
//     `lib/hosted-sync-worker/parts/03-make-catalog.js:327` passes to `reconcileFleetOnce`
//     (…03-make-catalog.js:201) — asserted below, so the exception cannot silently rot.
//   · lib/population-runtime.js:1009-1020 / :1188 (`_dialDirect`) dials with an injected `deps.fetch`
//     whose module-local default is the bare global `fetch` (`lib/population-runtime.js:1096`).
//     Production injects the row-pinned fetch at `server/init/13.js:522`
//     (`S.populationRuntime.configure({ fetch: (url, init) => S.peerRowFetch(url, init) })`) and
//     `server/parts/47-refresh-session.js:510` — asserted below.
// Both are DEFAULTS only: every production composition root injects the pinned fetch. Neither module
// contains a raw `tls.connect(`/`new WebSocket(`, so neither can bypass the pin even when injected.
// Each of these now also carries an explicit `DIAL_SURFACE_ALLOWLIST` row whose `injected` proof is
// re-checked on every run, so the "known exception" is a verified claim rather than a comment.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The shared offset-preserving masker `tools/classify-test-tier.js` uses. `maskNonCode` blanks
// comments, string literals, regex literals and template RAW text but PRESERVES `${...}`
// interpolations — so an expression the code really evaluates (`` `${row.url}/api/x` ``) stays
// visible while a url written in a comment or a quoted example does not. A raw line grep here would
// match the prose the tree is threaded with; masking is what makes the full scan about shipped code.
const { maskNonCode, stripComments } = require('../../../tools/lib/lint-mask');
const { readLogicalSource } = require('./helpers/source-slice');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Split (file-size cap): lib/remote-machine-link.js — the first dialer this
// census names by path — is now a split entry LOADER (its 1206-line body moved to
// lib/remote-machine-link/parts/01-configure.js). A site the table attributes to the ENTRY is
// therefore measured on the module's LOGICAL source, entry + parts/init (source-slice's
// `readLogicalSource`: the plain file text for a file with no split manifest). `read` stays the raw
// text the lib/**+server/** file scans use, so a module is still judged by its OWN file — the
// emitted fragments are ordinary files the walk visits in their own right (status-wait-parity's
// rule: scan the composed program once, never also its fragments).
const readModule = (rel) => readLogicalSource(path.join(ROOT, rel));

// This rule names these six. `boundedPeerWsOptions` is the bounded twin of `peerWsOptions` (the create lane's
// own handshake ceiling), `preparePeerDial` is lib/remote-machine-create's dial prologue over
// `boundedPeerWsOptions`, and `peer-row-fetch` is the process-wide `createRowPinnedFetch` singleton —
// a module that requires it IS reaching the pinned builder (asserted separately below).
const PINNED_BUILDERS = Object.freeze([
  'pinnedDialOptions',
  'peerWsOptions',
  'boundedPeerWsOptions',
  'peerFetch',
  'createRowPinnedFetch',
  'preparePeerDial',
]);
const ROW_PINNED_FETCH = 'peer-row-fetch';

/** One row per dialer site. `reaches` is an OR over tokens that must appear in the module's source. */
const FLEET_DIALERS = Object.freeze([
  { site: 'dialer 1: lib/remote-machine-link.js:444', file: 'lib/remote-machine-link.js', reaches: ['preparePeerDial'] },
  { site: 'dialer 2: lib/machine-registry/parts/01-probe-agent.js:505-575', file: 'lib/machine-registry/parts/01-probe-agent.js', reaches: ['peerFetch'] },
  { site: 'dialer 3: lib/hub-bridge-peer.js:215-655', file: 'lib/hub-bridge-peer.js', reaches: ['peerFetch'] },
  {
    site: 'dialer 4: lib/pool-uplink.js:648-709',
    file: 'lib/pool-uplink.js',
    reaches: ['deps.fetchImpl'],
    // The dialer's own default is `meshFetch` (`createPoolDialer`); boot replaces it with the
    // row-pinned fetch, resolved lazily per dial.
    injected: { file: 'lib/pool-uplink-boot.js', marker: ROW_PINNED_FETCH },
  },
  { site: 'dialer 5: lib/population-directory.js:637', file: 'lib/population-directory.js', reaches: [ROW_PINNED_FETCH] },
  { site: 'dialer 6a: lib/remote-session-forward.js:467', file: 'lib/remote-session-forward.js', reaches: ['createRowPinnedFetch'] },
  { site: 'dialer 6b: lib/review-owner-route.js:400,491', file: 'lib/review-owner-route.js', reaches: [ROW_PINNED_FETCH] },
  { site: 'dialer 7: lib/remote-machine-proxy.js:501-579', file: 'lib/remote-machine-proxy.js', reaches: ['peerFetch'] },
  { site: 'dialer 8: lib/owner-machine-channel.js:170', file: 'lib/owner-machine-channel.js', reaches: ['pinnedDialOptions'] },
  { site: 'dialer 9: lib/hub-bridge-demand.js:304-346', file: 'lib/hub-bridge-demand.js', reaches: ['peerFetch'] },
  {
    site: 'dialer 10: lib/fleet-hub.js:539-540',
    file: 'lib/fleet-hub.js',
    reaches: ['fetchImpl'],
    injected: { file: 'server/parts/47-refresh-session.js', marker: ROW_PINNED_FETCH },
  },
  {
    site: 'dialer 11: lib/api/reach.js:316-332',
    file: 'lib/api/reach.js',
    reaches: ['meshFetch'],
    // Not a LAN dial: the peer handover legs dial a MESH address, so the proxy-safe mesh fetch is the
    // correct transport and the only ask here is the stale comment at :316.
    note: 'mesh address, not a member LAN url',
  },
  {
    site: 'dialer 12a: lib/remote-machine-catalog-forward.js:419',
    file: 'lib/remote-machine-catalog-forward.js',
    // `create` is injected (`_peer('create', d)`) — the call itself is lib/remote-machine-create's
    // pinned `sendRemoteCreate`, asserted pinned below.
    reaches: ['sendRemoteCreate'],
  },
  {
    site: 'dialer 12b: lib/remote-machine-create/parts/03-send-frame.js:217',
    file: 'lib/remote-machine-create/parts/03-send-frame.js',
    reaches: ['02-peer-credential', 'remote-machine-create/state'],
  },
  {
    site: 'dialer 13: lib/api/machine-directory-pairing.js:448-455',
    file: 'lib/api/machine-directory-pairing.js',
    reaches: ['peerFetch', 'pinnedDialOptions'],
    // The module's member-row dials ride the pinned identity probe
    // (peerFetch/pinnedDialOptions, asserted above); the one raw `tls.connect(` is `_tagCheck` — a BARE
    // TLS handshake that proves the join tag from the leaf SPKI and writes no HTTP request byte, so it
    // cannot be a machine-row request dial. The carve-out is machine-checked against its RAW_DIALS row.
    rawDialOk: 'join-code tag check: bare TLS handshake to read the leaf SPKI, never a request byte',
  },
  { site: 'dialer 14: lib/population-data-transport.js:171-182', file: 'lib/population-data-transport.js', reaches: [ROW_PINNED_FETCH] },
  {
    site: 'dialer 15: lib/population-runtime.js:1009-1020',
    file: 'lib/population-runtime.js',
    reaches: ['deps.fetch'],
    injected: { file: 'server/init/13.js', marker: 'peerRowFetch' },
  },
]);

// The modules the dialer 12 sites reach, asserted pinned so the two sites keep a real chain behind them
// (lib/remote-machine-create's `preparePeerDial` prologue resolves `boundedPeerWsOptions`).
const PINNED_DIAL_OWNER = 'lib/remote-machine-create/parts/02-peer-credential.js';

// Every module under lib/ and server/ that contains a RAW dial token today, with why each is not a
// member-row dial. A module that is not listed here makes this test RED: that is the point ("a new raw dialer = red").
// The key is the PHYSICAL file that holds the token, so — exactly like
// `server/parts/12-golive-preflight.js` below — a split entry names the emitted part the code moved to
// (file-size split: lib/peer-transport.js is now a loader and holds no token).
const RAW_DIAL_TOKENS = Object.freeze(['tls.connect(', 'new WebSocket(', 'https.request(', 'net.connect(']);
const RAW_DIALS = Object.freeze({
  // The ONE pinned dial, and the only site allowed to `tls.connect` a member LAN row.
  'lib/peer-transport/parts/01-note-socket.js': 'the pinned createConnection factory itself',
  // The tunnel's server side dials the TARGET's LAN listener.
  'lib/peer-tunnel.js': 'tunnel server leg (net.connect to the target row), another worker',
  // The phone-access lane.
  'lib/phone-access.js': 'phone access (out of scope here)',
  'lib/authoritative-https-connector.js': 'public https connector (not a machine row)',
  'lib/codex-app-server-proxy.js': 'loopback app-server proxy (not a machine row)',
  'server/parts/12-golive-preflight.js': 'boot preflight probe (loopback self-check)',
  // The join code:
  // `_tagCheck` opens a BARE TLS handshake (`tls.connect`) to read the leaf SPKI and compare the join
  // tag — it writes NO HTTP byte and is torn down on mismatch, so it can never be a machine-row
  // request dial. The module's real member-row dials ride the pinned identity probe (peerFetch,
  // pinnedDialOptions), asserted in the census table below.
  'lib/api/machine-directory-pairing.js': 'join-code tag check (bare TLS handshake to read the leaf SPKI; writes no HTTP request byte)',
  // Hub-side LAN pin upgrade:
  // `proveLanLeaf` is the same bare-TLS leaf read `_tagCheck` performs -- `tls.connect`, read the
  // leaf, destroy the socket before a single HTTP byte -- so the hub can pin a box ONLY when the proven
  // leaf equals the one the code-holder declared. The later member-row dials ride `peer-transport`'s
  // `pinFor` with the pin this writes; the proof itself is never a machine-row request dial.
  'lib/machine-pin-upgrade.js': 'hub-side LAN pin proof (bare TLS handshake to read the leaf, compared to the join-declared pin; writes no HTTP request byte)',
  // Agent screenshot tool:
  // `drive` opens a WebSocket to the LOOPBACK CDP endpoint (`ws://127.0.0.1:<port>`), never a machine
  // registry row.
  'lib/local-browser/cdp.js': 'agent screenshot tool: loopback CDP WebSocket (not a machine row)',
  // Self-restart watchdog:
  // `probeLanRowDefault` opens a raw `tls.connect` to the process's OWN LAN listener rows — the
  // addresses `currentLanListeners()` captured when ITS listener bound (lib/lan-listener.js) — and reads
  // the leaf SPKI to compare against each row's own pinned fingerprint (`row.spki`). The module header
  // states the invariant: these rows are "THIS process's OWN listener rows … never a pool member's
  // address", so the probe is bounded to the local machine and can never be an arbitrary-address dial.
  // It is a local liveness probe, not a peer dial: routing it through the pinned builder would re-aim it
  // at a registry row the probe must not dial.
  'lib/self-restart-watchdog.js': 'self-restart watchdog LAN liveness probe: tls.connect to this process\'s OWN listener rows (SPKI-checked against each row\'s own fingerprint; not a machine registry row)',
  // Single-instance lock: `probeHolder` opens a UNIX-domain socket
  // (`net.connect(<lock path>)`) to the lock file to learn whether a previous holder is still alive —
  // an ECONNREFUSED/ENOTSOCK probe of a local filesystem path, never a machine registry row and never a
  // LAN dial. Routing it through the pinned builder is meaningless: the target is not a member address.
  'lib/instance-lock.js': 'single-instance lock: net.connect to the local lock socket path to probe a live holder (a filesystem path, not a machine registry row)',
});

// ── The full-scan detector ────────────────────────────────────────────────────────────────
//
// The positive dialer table above pins the KNOWN dialers by name; this scan is what catches a NEW one.
// The rule: a module that reads a machine row's `url` / `urls` / `lanTls` /
// `relayOrigins` to build a request must reach the ONE dial ordering — `lib/member-dial-candidates.js`
// (`bearerDialCandidates` for a pool-bearer dial, `memberDialCandidates` for a signed one) — or one of
// the pinned builders, or carry an explicit allow-list row with a reason.
//
// The detector is a source SHAPE, not a call graph: it is deliberately conservative (a row-named
// receiver dotted onto a dial field, in a file that also issues a request). A module that renames the
// row first (`const { url } = dst; fetch(url)`) is not caught by the shape — that is why the
// positive table above exists as the second half, and why the allow-list below is explicit.

/** A row-named receiver reading one of the four dial fields. */
const ROW_DIAL_FIELD_READ = /(?:^|[^\w$.])(?:row|rows|machine|machines|member|members|target|targets|entry|entries|peer|peers|self|own|host|box|dst|dest|remote)\s*\.\s*(?:url|urls|lanTls|relayOrigins)\b/;

/** A call that issues a request on that address — the fetch family, a dial helper, or a raw socket. */
const REQUEST_CALL = /(?:^|[^\w$])(?:fetch|fetchImpl|peerFetch|fetchFn|meshFetch|dial|dialUrl|request|WebSocket)\s*\(|(?:^|[^\w$])(?:new\s+WebSocket|net\.connect|tls\.connect|https?\.request)\s*\(/;

/** The modules that ARE the one pin (or its prologue) — a require of any of these is reaching it. */
const PINNED_DIAL_MODULES = Object.freeze([
  'member-dial-candidates',
  'peer-transport',
  'peer-row-fetch',
  'remote-machine-create',
]);
const PINNED_DIAL_REQUIRE = new RegExp(
  `require\\(\\s*['"][^'"]*(?:${PINNED_DIAL_MODULES.join('|')})[^'"]*['"]\\s*\\)`,
);
/** A module that DEFINES a pinned builder is the pin itself (lib/peer-transport.js). */
const DEFINES_PINNED_BUILDER = new RegExp(`function\\s+(?:${PINNED_BUILDERS.join('|')})\\s*\\(`);

/** Does this source compose a dial address out of a machine row's own fields? */
function dialSurfaceHit(source) {
  const masked = maskNonCode(source);
  if (!REQUEST_CALL.test(masked)) return false;
  return ROW_DIAL_FIELD_READ.test(masked);
}

/** Does this source reach the one pin — by requiring it, or by being it? */
function reachesPinnedDial(source) {
  const code = stripComments(source);
  return PINNED_DIAL_REQUIRE.test(code) || DEFINES_PINNED_BUILDER.test(code);
}

/**
 * Follow-up: a KEPT-OUTSIDE row's own machine-checked proof, in the spirit
 * of `injected` above — the exemption is a VERIFIED claim, never prose. Every token is matched against
 * the module's masked CODE (`maskNonCode`), so a claim about shipped code cannot be satisfied by the
 * prose the tree is threaded with. `includes` = tokens that must be present; `excludes` = tokens
 * that must be absent. A proof that stops holding makes the scan RED, exactly like a stale row.
 *
 * @returns {string|null} a failure line, or null when the proof holds.
 */
function proofFailure(file, proof) {
  let code = '';
  try {
    code = maskNonCode(read(file));
  } catch (error) {
    return `${file}: kept-outside proof is unreadable (${error.code || error.message})`;
  }
  for (const token of proof.includes || []) {
    if (!code.includes(token)) return `${file}: kept-outside proof is STALE — ${JSON.stringify(token)} no longer appears in the module`;
  }
  for (const token of proof.excludes || []) {
    if (code.includes(token)) return `${file}: kept-outside proof is STALE — ${JSON.stringify(token)} must not appear in the module`;
  }
  return null;
}

// Every dial-surface module that legitimately does NOT import the one pin, with WHY. An entry whose
// file no longer matches the detector (or whose `injected` proof no longer holds) is STALE and makes
// the scan red, so this cannot rot into a permanent exemption list.
const DIAL_SURFACE_ALLOWLIST = Object.freeze({
  'lib/fleet-hub.js': {
    reason: 'fleet-hub dials `machine.url` with an INJECTED `fetchImpl` (module default `meshFetch`, proxy-safe but unpinned); production injects the row-pinned fetch',
    injected: { file: 'server/parts/47-refresh-session.js', marker: ROW_PINNED_FETCH },
  },
  'lib/fleet-fsevents-watch.js': {
    reason: 'the fseventsd health GET rides the INJECTED `fetchImpl` — production passes the row-pinned fetch through the hosted-sync worker',
    injected: { file: 'lib/hosted-sync-worker/parts/03-make-catalog.js', marker: 'options.fetch || S.meshFetch' },
  },
  'lib/hosted-sync-worker/parts/02-resolve-population.js': {
    reason: 'hosted-sync worker: the row/entry fetch is INJECTED (`options.fetch`) and production passes the row-pinned fetch; `entry.url` is a hosted-config peer address, not a registry row',
    injected: { file: 'lib/hosted-sync-worker/parts/03-make-catalog.js', marker: 'options.fetch || S.meshFetch' },
  },
  'lib/population-runtime.js': {
    reason: 'dialer 15: `_dialDirect` dials with an INJECTED `deps.fetch` (module default the bare global `fetch`); every production composition root injects the row-pinned fetch',
    injected: { file: 'server/init/13.js', marker: 'peerRowFetch' },
  },
  'lib/prompt-purge-peer-adapter.js': {
    reason: 'peer purge adapter: `fetchImpl` is a required constructor argument (its composition root injects the transport); `peer.url` is the peer\'s published sync endpoint',
  },
  'lib/remote-machine-link-retarget.js': {
    reason: 'KEPT OUTSIDE (final; "measure only", and the measured production dial is PINNED): the address this module writes onto `link.url` is the reach overlay\'s VIEW url — `d.machineRow(...).url`, spread from `lib/machine-registry-reach.js` `viewFields()` at `lib/machine-registry/parts/01-probe-agent.js:704` — and that url IS the loopback egress port (`http://127.0.0.1:<port>`, lib/reach-links.js:741) whenever a reach/pool link is live. The dial order puts loopback LAST and, on a row that has any real address, never dials it at all — so migrating onto `memberDialCandidates` would re-aim the link AWAY from the live route that the live-route rule ("the live route wins immediately") exists to keep. The module composes NO dial of its own (no tls/net/https/WebSocket token; it only ASSIGNS `link.url`): the dial is `lib/remote-machine-link.js:467` (`_dial` → the pinned `preparePeerDial`, FLEET_DIALERS #1). Proof: the `injected` field (the dial that consumes this address reaches the pin) plus `proof` (no raw dial here) — both asserted by the census test.',
    injected: { file: 'lib/remote-machine-link.js', marker: 'preparePeerDial' },
    proof: { includes: ['d.machineRow('], excludes: [...RAW_DIAL_TOKENS] },
  },
  'lib/phone-access.js': {
    reason: 'UNOWNED: the `row.url` reads here are the `<name>.localhost` SSH-forward CLASSIFIER and the Host-header projection — `peerCall` dials the row through the candidate order',
  },
  'lib/brand-window-readiness.js': {
    reason: 'KEPT OUTSIDE (final): the g_peers check dials a PEER\'s self-published Memda `/healthz` (`lib/brand-window-readiness.js:275-289`) with a PLAIN `http.request` — the module holds no TLS dial at all (an `https:` url is not even a valid node:http target), so it can never be a pinned-LAN-leaf dial. The peer list is INJECTED with NO production default: `defaultPeerSource()` REFUSES (`ok:false`, :297-303), so an uninjected check dials NOTHING and refuses `b_peers` as `peer_list_unavailable`. The only production entry, `bin/brand-window-readiness.js`, supplies BOTH the list and its own level reader (`deps.peerMigrationLevel = spec.levelFor`, :156) and its peer objects carry no `url` at all — so `defaultPeerMigrationLevel` is not on any production path. The peer shape is `{name,instanceId,id,url}`: no `lanTls`, no `peer.relayOrigins`, so there is no dial order to take. Proof: the `injected` field (the only production entry injects the level reader, so the default dial has no production path) plus `proof` (no TLS dial; the one request is a plain node:http GET) — both asserted by the census test.',
    injected: { file: 'bin/brand-window-readiness.js', marker: 'deps.peerMigrationLevel = spec.levelFor' },
    proof: { includes: ['http.request('], excludes: ['https.request(', 'tls.connect(', 'new WebSocket(', 'net.connect('] },
  },
  'lib/browser-use-adapter/init/01.js': {
    reason: '`target.url` is a CDP/browser page address from the browser-use adapter, never a machine registry row',
  },
  'server/parts/12-golive-preflight.js': {
    reason: 'boot preflight: dials the self/loopback origin to confirm the server answers before go-live — not a member LAN row (also in RAW_DIALS above)',
  },
});

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(rel, out);
    else if (entry.name.endsWith('.js')) out.push(rel);
  }
  return out;
}

test('every fleet dialer reaches a pinned builder (or the pinned fetch it is injected with)', () => {
  const failures = [];
  for (const row of FLEET_DIALERS) {
    let source = '';
    try {
      source = readModule(row.file); // a dialer row is judged on the module (a split entry: entry + parts)
    } catch (error) {
      failures.push(`${row.site}: unreadable (${error.code || error.message})`);
      continue;
    }
    if (!row.reaches.some((token) => source.includes(token))) {
      failures.push(`${row.site}: none of [${row.reaches.join(', ')}] appears in ${row.file}`);
      continue;
    }
    if (row.injected) {
      let injector = '';
      try {
        injector = readModule(row.injected.file); // the injector may itself be a split entry
      } catch (error) {
        failures.push(`${row.site}: injector ${row.injected.file} unreadable (${error.code || error.message})`);
        continue;
      }
      if (!injector.includes(row.injected.marker)) {
        failures.push(`${row.site}: ${row.injected.file} no longer injects ${row.injected.marker}`);
      }
    }
  }
  assert.deepEqual(failures, [], `dial surface drifted:\n${failures.join('\n')}`);
});

test('the two "verify" rows ride the row-pinned fetch, and the pinned chain behind #12 holds', () => {
  // Calls these two out by name; the production injectors above are the whole mitigation.
  const refreshSession = read('server/parts/47-refresh-session.js');
  assert.equal(refreshSession.includes('peerRowFetch'), true, 'server/parts/47-refresh-session.js must inject the row-pinned fetch (fleet-hub #10)');
  const init13 = read('server/init/13.js');
  assert.equal(init13.includes('peerRowFetch'), true, 'server/init/13.js must inject the row-pinned fetch (population-runtime #15)');
  // And the row-pinned fetch really is `createRowPinnedFetch`, so requiring it IS reaching the pin.
  assert.equal(read('lib/peer-row-fetch.js').includes('createRowPinnedFetch'), true);
  // #12's chain: preparePeerDial resolves the bounded pinned ws options.
  assert.equal(read(PINNED_DIAL_OWNER).includes('boundedPeerWsOptions'), true, 'lib/remote-machine-create preparePeerDial must resolve boundedPeerWsOptions');
});

test('no dialer contains a raw dial, and no new raw dialer appeared under lib/ or server/', () => {
  const offenders = [];
  const siteFiles = new Set(FLEET_DIALERS.map((row) => row.file));
  for (const file of walk('lib').concat(walk('server'))) {
    let source = '';
    try {
      source = read(file);
    } catch {
      continue; // expected: an unreadable file is not a dial surface this census can judge
    }
    // Masked, so a raw token written in a comment or a string is not a dial (no raw line grep).
    if (!RAW_DIAL_TOKENS.some((token) => maskNonCode(source).includes(token))) continue;
    if (Object.hasOwn(RAW_DIALS, file)) continue;
    offenders.push(`${file} — raw dial, not in the census allow-list (add a row with a reason, or route it through a pinned builder)`);
  }
  assert.deepEqual(offenders, [], `unlisted raw dialer(s):\n${offenders.join('\n')}`);

  // The dialer modules themselves must never dial raw — the allow-list above is for other lanes only.
  // A row may carry `rawDialOk` ONLY when its raw dial is a handshake-only pin proof that writes no
  // HTTP request byte (never a machine-row request): the carve-out is machine-checked — the reason
  // is non-empty AND the file must ALSO carry a RAW_DIALS row — so it can never silently widen.
  for (const row of FLEET_DIALERS) {
    const source = maskNonCode(read(row.file));
    for (const token of RAW_DIAL_TOKENS) {
      if (row.rawDialOk && Object.hasOwn(RAW_DIALS, row.file)) continue;
      assert.equal(source.includes(token), false, `${row.site} contains a raw dial (${token})`);
    }
    if (row.rawDialOk) {
      assert.equal(typeof row.rawDialOk === 'string' && row.rawDialOk.length > 0, true, `${row.site}: rawDialOk must carry a reason`);
      assert.equal(Object.hasOwn(RAW_DIALS, row.file), true, `${row.site}: rawDialOk requires a RAW_DIALS row for ${row.file}`);
    }
  }
  assert.equal(siteFiles.size, 17, 'the census table must name every dialer site module');
});

test('every module under lib/** + server/** that dials a machine row reaches the one pin (or carries an explained allow-list row)', () => {
  const failures = [];
  const seen = new Set();
  for (const file of walk('lib').concat(walk('server'))) {
    let source = '';
    try {
      source = read(file);
    } catch {
      continue; // expected: an unreadable file is not a dial surface this census can judge
    }
    if (!dialSurfaceHit(source)) continue;
    if (reachesPinnedDial(source)) continue;
    const entry = DIAL_SURFACE_ALLOWLIST[file];
    if (!entry) {
      failures.push(
        `${file} — composes a dial address from a machine row's url/urls/lanTls/relayOrigins (or a peer's) with no `
        + 'lib/member-dial-candidates / pinned-builder import and no allow-list row. Route it through '
        + 'bearerDialCandidates(row) (a pool-bearer dial — the loopback guard never offers the relay ingress) or '
        + 'memberDialCandidates(row) (a signed dial), or add an allow-list row with a reason.',
      );
      continue;
    }
    seen.add(file);
    if (entry.injected) {
      let injector = '';
      try {
        injector = readModule(entry.injected.file); // the injector may be a split entry (the link)
      } catch (error) {
        failures.push(`${file}: allow-list proof ${entry.injected.file} is unreadable (${error.code || error.message})`);
        continue;
      }
      if (!injector.includes(entry.injected.marker)) {
        failures.push(`${file}: allow-list row is STALE — ${entry.injected.file} no longer contains \`${entry.injected.marker}\``);
      }
    }
    // A KEPT-OUTSIDE row's own proof: evaluated against the module's MASKED code, so the exemption
    // is a verified claim rather than prose (a proof that stops holding goes red here).
    if (entry.proof) {
      const failure = proofFailure(file, entry.proof);
      if (failure) failures.push(failure);
    }
  }
  // Stale-entry check: a row whose file no longer matches the detector (or was deleted) must be
  // removed rather than linger as a silent exemption.
  for (const file of Object.keys(DIAL_SURFACE_ALLOWLIST)) {
    if (seen.has(file)) continue;
    if (!fs.existsSync(path.join(ROOT, file))) {
      failures.push(`${file} — allow-list row is STALE: the file does not exist`);
      continue;
    }
    failures.push(`${file} — allow-list row is STALE: the file no longer matches the dial-surface detector (remove the row)`);
  }
  assert.deepEqual(failures, [], `unmigrated dial surface(s):\n${failures.join('\n')}`);
});

test('the two former dial-surface placeholder rows each carry a FINAL, machine-checked decision', () => {
  // The two sites this follow-up owns were the only rows that DEFERRED the decision to the
  // report (`UNOWNED (...)`). Both are now decided — KEPT OUTSIDE — and each decision carries a proof
  // the scan above evaluates, so neither can rot back into an unexplained exemption.
  const OWNED_SITES = ['lib/remote-machine-link-retarget.js', 'lib/brand-window-readiness.js'];
  for (const file of OWNED_SITES) {
    const entry = DIAL_SURFACE_ALLOWLIST[file];
    assert.ok(entry, `${file} must keep an allow-list row (the decision is KEPT OUTSIDE)`);
    assert.equal(entry.reason.includes('UNOWNED'), false, `${file}: the reason must be FINAL, not "UNOWNED (…)"`);
    assert.match(entry.reason, /^KEPT OUTSIDE/, `${file}: a kept-outside row says so in its first words`);
    assert.ok(entry.proof, `${file}: a KEPT-OUTSIDE row carries a machine-checked proof`);
    assert.equal(proofFailure(file, entry.proof), null, `${file}: the kept-outside proof must hold`);
  }

  // Site R (the re-aim helper). Distinguishing property: it composes no dial — it writes the reach
  // overlay's VIEW url, and the dial that consumes it reaches the pin.
  const retarget = maskNonCode(read('lib/remote-machine-link-retarget.js'));
  for (const token of RAW_DIAL_TOKENS) {
    assert.equal(retarget.includes(token), false, `lib/remote-machine-link-retarget.js must contain no raw dial (${token}) — it is not itself a dialer`);
  }
  assert.equal(retarget.includes('d.machineRow('), true, 'its address comes from the injected registry VIEW seam');
  assert.equal(require('./helpers/source-slice').readLogicalSource(path.join(ROOT, 'lib/remote-machine-link.js')).includes('preparePeerDial'), true, 'the link dial that consumes that address must reach the pinned preparePeerDial');

  // Site H (the readiness check). Distinguishing property: no TLS dial, and the module's OWN peer
  // source refuses — so an uninjected check dials nothing (the runtime half of this claim is pinned in
  // tests/brand-window-readiness.test.js).
  const readiness = maskNonCode(read('lib/brand-window-readiness.js'));
  for (const token of ['https.request(', 'tls.connect(', 'new WebSocket(', 'net.connect(']) {
    assert.equal(readiness.includes(token), false, `lib/brand-window-readiness.js must contain no TLS-capable dial (${token})`);
  }
  assert.equal(readiness.includes('http.request('), true, 'its only request call is a plain node:http GET, which cannot reach a self-signed LAN leaf');
  assert.equal(read('bin/brand-window-readiness.js').includes('deps.peerMigrationLevel = spec.levelFor'), true,
    'the only production entry must inject the level reader, so the unpinned default dial has no production path');
});

test('the detector flags a throwaway module that dials a bare row.url, and passes one that goes through the pin', () => {
  // An in-memory module — never written to disk, never required — that builds a url from a row and
  // fetches it. This is the negative the scan must catch.
  const throwaway = [
    "'use strict';",
    'async function probe(machine) {',
    '  const target = `${machine.url}/api/health`;',
    '  return fetch(target);',
    '}',
    'module.exports = { probe };',
  ].join('\n');
  assert.equal(dialSurfaceHit(throwaway), true, 'a module dialling `${machine.url}/...` with fetch must be flagged');
  assert.equal(reachesPinnedDial(throwaway), false, '...and must NOT look pinned, so the scan reports it');

  // The same dial, routed through the one ordering, passes both halves of the rule.
  const migrated = [
    "'use strict';",
    "const { bearerDialCandidates } = require('./member-dial-candidates');",
    'async function probe(machine) {',
    '  for (const candidate of bearerDialCandidates(machine)) {',
    '    const reply = await fetch(`${candidate.url}/api/health`);',
    '    if (reply.ok) return reply;',
    '  }',
    '  return null;',
    '}',
    'module.exports = { probe };',
  ].join('\n');
  assert.equal(reachesPinnedDial(migrated), true, 'requiring member-dial-candidates is reaching the pin');

  // Masking is the point: a row.url that appears only in prose or in a quoted example is not a dial.
  const prose = [
    "'use strict';",
    '// never dial row.url directly — go through bearerDialCandidates',
    "const EXAMPLE = 'fetch(machine.url)';",
    'function noop() {}',
    'module.exports = { noop };',
  ].join('\n');
  assert.equal(dialSurfaceHit(prose), false, 'a url written in a comment or a string is not a dial surface');

  // ...and a module that DEFINES a pinned builder is the pin itself, not a caller of it.
  assert.equal(reachesPinnedDial('function pinnedDialOptions(row) { return { rejectUnauthorized: false }; }\n'), true);
});

test('the pinned builders stay dependency leaves', () => {
  // lib/peer-transport.js and lib/peer-path.js take injected deps only — no db, registry, or
  // boot graph — which is what keeps the census' one-hop claim true for every caller.
  for (const file of ['lib/peer-transport.js', 'lib/peer-path.js']) {
    const source = read(file);
    // Built from a token, not written as one literal: `tools/classify-test-tier.js` strips comments but
    // NOT string literals, so a literal `require('./db')` in this file would mis-tag the census as an
    // integration test (`requires-heavy-module`) and fail `tools/tier-placement-lint.js`.
    for (const dep of ['db', 'machine-registry', 'hub-bridge']) {
      const forbidden = `require('./${dep}')`;
      assert.equal(source.includes(forbidden), false, `${file} must not require ${forbidden}`);
    }
  }
});
