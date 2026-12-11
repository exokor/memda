'use strict';
// @test-inputs: ../lib/relay-peer-sources.js
// A hub relays a
// box-owned session's `submit-prompt` over the sync peer bearer (auth source `sync-peer-token`,
// scopes {'sync','peer-control'}). The FIRST status the box sends back (`accepted`) already reaches
// the hub because `freshRootPromptContext` has a `sync-peer-token` branch. Every LATER status is
// fanned out by `broadcastSubmissionStatus` through `freshStatusSocketAuth`, which had no such
// branch: a legitimate peer socket fell into the final `else if (!(… 'loopback' …)) { return null; }`
// and the terminal `sent` frame was dropped on the box, leaving the hub browser stuck on
// "Sending prompt…". These tests pin the peer branch and its two required properties — the
// `peer-control` scope and a namespace equal to the identity's — plus the non-widening of the HTTP
// submissions read to peers.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
// The manifest-aware reread: a relay-peer source literal that moved into a split entry's emitted
// part (docs/contributing/split-files.md) is attributed back to its ENTRY below, so
// RELAY_PEER_LITERAL_ALLOWLIST keeps naming the module and survives a future re-split.
const { loadManifestIndex, repoRoot: toolsRepoRoot } = require('../../../tools/logical-source.js');

// lib/remote-command-runtime.js destructures `getWsAuthRule` from lib/auth-rules.js
// at LOAD time, so the only way to observe which rule S3 selects is to install the spy on the
// auth-rules export BEFORE the runtime is required. Restored by the top-level `after` hook below.
const authRules = require('../lib/auth-rules');
const wsRuleLookups = [];
const realGetWsAuthRule = authRules.getWsAuthRule;
authRules.getWsAuthRule = (type) => {
  wsRuleLookups.push(type);
  return realGetWsAuthRule(type);
};

const { createRemoteCommandRuntime } = require('../lib/remote-command-runtime');
const instanceIdentityAccess = require('../lib/instance-identity-access');
const {
  deriveRemoteCommandNamespace, relayPeerPrincipalKey, isRelayPeer, RELAY_PEER_SOURCES,
} = require('../lib/remote-command-context');
// The relayed-COMMAND set (three members) is defined on the dependency-free leaf; the plain two-member
// RELAY_PEER_SOURCES is re-exported by lib/remote-command-context.js exactly as before.
const { RELAY_COMMAND_PEER_SOURCES } = require('../lib/relay-peer-sources');

test.after(() => { authRules.getWsAuthRule = realGetWsAuthRule; });

const INSTANCE_ID = 'peer-status-box-instance';
const SESSION_ID = 'peer-status-session';

// A resolved sync-peer auth context, exactly the shape lib/auth-context.js `resolveSyncPeerToken`
// produces and server.js hands to the socket: source `sync-peer-token`, scopes {'sync','peer-control'}
// for the env/pool peer bearer, a peer id and (minted) token hash prefix.
function peerAuth({
  peerInstanceId = 'hub-peer-1',
  tokenHashPrefix = 'a'.repeat(64),
  scopes = ['sync', 'peer-control'],
} = {}) {
  return {
    authenticated: true,
    isLoopback: false,
    source: 'sync-peer-token',
    transport: 'remote',
    deviceId: `sync-peer-${peerInstanceId}`,
    peerInstanceId,
    peer_instance_id: peerInstanceId,
    scopes: new Set(scopes),
    stepUpFresh: false,
    tokenLabel: `sync-peer:${peerInstanceId}`,
    tokenHashPrefix,
  };
}

// The SECOND relay-peer
// credential class. A pool member dialled with the shared pool secret resolves in
// lib/auth-context.js `resolveSyncPeerToken` (the `ctmpool1_` branch, :209-226) to source
// `machine-pool` with the SAME scopes ({'sync','peer-control'}) and the same peer id rules.
function poolPeerAuth({
  peerInstanceId = 'hub-peer-1',
  tokenHashPrefix = 'a'.repeat(64),
  scopes = ['sync', 'peer-control'],
} = {}) {
  return {
    authenticated: true,
    isLoopback: false,
    source: 'machine-pool',
    transport: 'remote',
    deviceId: `machine-pool-${peerInstanceId}`,
    peerInstanceId,
    peer_instance_id: peerInstanceId,
    scopes: new Set(scopes),
    stepUpFresh: false,
    tokenLabel: 'machine-pool',
    tokenHashPrefix,
  };
}

// The THIRD relayed-COMMAND peer source.
// The coordinator reaches a box over the box's OWN POOL UPLINK (reach-link row `kind:'pool'`), so on
// the box the request resolves with `source: 'pool-uplink'` (lib/auth-context.js
// `_resolvePoolUplinkPrincipal`, ≈:470-500) — authenticated, scopes {'sync','peer-control'}, the same
// `peerInstanceId` the coordinator names. That is the SAME pool credential as `machine-pool`, just
// arriving on the reverse link, so it must be the SAME peer principal.
function poolUplinkAuth({
  peerInstanceId = 'hub-peer-1',
  tokenHashPrefix = 'a'.repeat(64),
  scopes = ['sync', 'peer-control'],
} = {}) {
  return {
    authenticated: true,
    isLoopback: false,
    source: 'pool-uplink',
    transport: 'reach',
    deviceId: `machine-pool-${peerInstanceId}`,
    peerInstanceId,
    peer_instance_id: peerInstanceId,
    scopes: new Set(scopes),
    stepUpFresh: false,
    tokenLabel: 'machine-pool',
    tokenHashPrefix,
    reachGrantId: null,
    reachLinkId: 'reach-link-1',
  };
}

function statusRuntime() {
  return createRemoteCommandRuntime({
    getDb: () => { throw new Error('status reads must not use the synchronous DB'); },
    runReadPoolOp: async () => [],
    getDbPath: () => '/fixture/peer-status.db',
    resolveAuthContext: async () => null,
    readDeviceToken: async () => null,
    now: () => 1000,
  });
}

function peerIdentity(auth, { commandId = 'peer-status-command-1', receiptId = `remote-v2:${'b'.repeat(64)}` } = {}) {
  const namespace = deriveRemoteCommandNamespace(auth, INSTANCE_ID);
  return {
    ...namespace,
    instanceId: INSTANCE_ID,
    action: 'web.submit_prompt',
    sessionId: SESSION_ID,
    commandId,
    receiptId,
  };
}

async function broadcastTerminalStatus(runtime, identity, client) {
  const sent = [];
  await runtime.broadcastSubmissionStatus({
    identity,
    sessionId: identity.sessionId,
    status: 'sent',
    result: { ok: true, submission_id: identity.commandId, status: 'sent', reason: 'terminal_output_advanced_after_enter' },
    row: { message_type: 'web.submit_prompt', session_id: identity.sessionId },
    clients: [client],
    send: (_client, encoded) => sent.push(JSON.parse(encoded)),
    redact: payload => payload,
  });
  return sent;
}

function withInstanceId(t) {
  const original = instanceIdentityAccess.getCachedInstanceId;
  instanceIdentityAccess.getCachedInstanceId = () => INSTANCE_ID;
  t.after(() => { instanceIdentityAccess.getCachedInstanceId = original; });
}

test('a peer-control sync-peer socket receives a later submit-prompt status frame', async (t) => {
  withInstanceId(t);
  const runtime = statusRuntime();
  const auth = peerAuth();
  const identity = peerIdentity(auth);
  assert.ok(identity.namespaceHash, 'a peer-control sync-peer identity resolves a remote-command namespace');
  const client = { readyState: 1, auth };

  const sent = await broadcastTerminalStatus(runtime, identity, client);
  assert.equal(sent.length, 1,
    `the hub peer socket receives the later status frame: ${JSON.stringify(sent)}`);
  assert.equal(sent[0].type, 'remote-submission-status');
  assert.equal(sent[0].status, 'sent');
  assert.equal(sent[0].sessionId, SESSION_ID);
  assert.equal(sent[0].messageId, identity.commandId);
});

test('a sync-peer socket WITHOUT peer-control scope receives nothing', async (t) => {
  withInstanceId(t);
  const runtime = statusRuntime();
  // The identity is a valid peer identity; only the SOCKET lacks the peer-control scope (a plain
  // `sync` credential), so the peer branch must not admit it and the fall-through must refuse it.
  const identity = peerIdentity(peerAuth());
  const client = { readyState: 1, auth: peerAuth({ scopes: ['sync'] }) };

  const sent = await broadcastTerminalStatus(runtime, identity, client);
  assert.deepEqual(sent, [], `a sync-only peer socket must receive no status frame: ${JSON.stringify(sent)}`);
});

test('a sync-peer socket whose namespace differs receives nothing', async (t) => {
  withInstanceId(t);
  const runtime = statusRuntime();
  const identity = peerIdentity(peerAuth({ peerInstanceId: 'hub-peer-1' }));
  // Same credential class and scope, but a DIFFERENT peer id → a different namespace hash → the
  // final namespace-equality check must refuse it.
  const client = { readyState: 1, auth: peerAuth({ peerInstanceId: 'hub-peer-2' }) };
  assert.notEqual(
    deriveRemoteCommandNamespace(client.auth, INSTANCE_ID).namespaceHash,
    identity.namespaceHash,
    'fixture sanity: the two peer ids derive different namespaces',
  );

  const sent = await broadcastTerminalStatus(runtime, identity, client);
  assert.deepEqual(sent, [], `a peer socket from another namespace must receive no status frame: ${JSON.stringify(sent)}`);
});

// =============================================================================================
// ONE relay-peer
// principal: the pool-member credential class (`source: 'machine-pool'`, minted by the
// `ctmpool1_` branch of lib/auth-context.js resolveSyncPeerToken) is a peer exactly like the
// env `sync-peer-token` bearer. Six box-side branches used to test the source literal, so a pool
// peer fell through to deny() → `unauthorized` (observed on a box).
// =============================================================================================

test('relayPeerPrincipalKey names a peer principal for every relay-command credential class and nothing else', () => {
  // The plain peer set stays EXACTLY two members (exactly two named sources) — it also feeds
  // lib/conversation-replica-custody.js, whose custody rules must not widen.
  assert.deepEqual([...RELAY_PEER_SOURCES].sort(), ['machine-pool', 'sync-peer-token']);
  // The RELAY-COMMAND set adds the pool-uplink source.
  assert.deepEqual([...RELAY_COMMAND_PEER_SOURCES].sort(), ['machine-pool', 'pool-uplink', 'sync-peer-token']);

  // Peer identity: the peer's own id wins, whichever credential class carries it.
  assert.equal(relayPeerPrincipalKey(peerAuth({ peerInstanceId: 'hub-A' })), 'hub-A');
  assert.equal(relayPeerPrincipalKey(poolPeerAuth({ peerInstanceId: 'hub-A' })), 'hub-A');
  assert.equal(relayPeerPrincipalKey(poolUplinkAuth({ peerInstanceId: 'hub-A' })), 'hub-A',
    'the pool credential arriving on the box\'s own pool uplink is the same peer principal');
  assert.equal(isRelayPeer(poolPeerAuth()), true);
  assert.equal(isRelayPeer(peerAuth()), true);
  assert.equal(isRelayPeer(poolUplinkAuth()), true);

  // Token-hash fallback when the credential names no peer.
  assert.equal(relayPeerPrincipalKey(peerAuth({ peerInstanceId: '', tokenHashPrefix: 'abcdef' })), 'token:abcdef');
  assert.equal(relayPeerPrincipalKey(poolPeerAuth({ peerInstanceId: '', tokenHashPrefix: 'abcdef' })), 'token:abcdef');
  assert.equal(relayPeerPrincipalKey(poolUplinkAuth({ peerInstanceId: '', tokenHashPrefix: 'abcdef' })), 'token:abcdef');
  assert.equal(relayPeerPrincipalKey(peerAuth({ peerInstanceId: '', tokenHashPrefix: '' })), '');
  assert.equal(relayPeerPrincipalKey(poolPeerAuth({ peerInstanceId: '', tokenHashPrefix: '' })), '');
  assert.equal(relayPeerPrincipalKey(poolUplinkAuth({ peerInstanceId: '', tokenHashPrefix: '' })), '');

  // No peer-control scope → no principal, for every class.
  assert.equal(relayPeerPrincipalKey(poolPeerAuth({ scopes: ['sync'] })), '');
  assert.equal(relayPeerPrincipalKey(peerAuth({ scopes: ['sync'] })), '');
  assert.equal(relayPeerPrincipalKey(poolUplinkAuth({ scopes: ['sync'] })), '');
  assert.equal(isRelayPeer(poolPeerAuth({ scopes: ['sync'] })), false);
  assert.equal(isRelayPeer(poolUplinkAuth({ scopes: ['sync'] })), false);

  // Unauthenticated → no principal, even with the peer source and scope.
  assert.equal(relayPeerPrincipalKey({ ...poolPeerAuth(), authenticated: false }), '');
  assert.equal(relayPeerPrincipalKey({ ...peerAuth(), authenticated: false }), '');
  assert.equal(relayPeerPrincipalKey({ ...poolUplinkAuth(), authenticated: false }), '');

  // Every other source is unchanged — even one that somehow carries peer-control.
  assert.equal(relayPeerPrincipalKey({ authenticated: true, source: 'reach-grant', scopes: new Set(['reach:drive']) }), '');
  assert.equal(relayPeerPrincipalKey({ authenticated: true, source: 'reach-grant', scopes: new Set(['peer-control']) }), '',
    'a shared reach link never holds peer-control, so it can never be a relayed-command peer');
  assert.equal(relayPeerPrincipalKey({
    authenticated: true, source: 'device-token', deviceId: 'phone', isLoopback: false, scopes: new Set(['peer-control']),
  }), '', 'a device token can never be a relay peer');
  assert.equal(relayPeerPrincipalKey({ authenticated: true, source: 'env-scoped-token', scopes: new Set(['peer-control']) }), '');
  assert.equal(relayPeerPrincipalKey({ authenticated: true, source: 'loopback', isLoopback: true, scopes: new Set(['peer-control']) }), '');
  assert.equal(relayPeerPrincipalKey({ authenticated: true, source: 'machine-pool-invalid', scopes: new Set(['peer-control']) }), '',
    'an invalid pool bearer is not a peer');

  // Degenerate inputs never throw and are never a principal.
  for (const value of [null, undefined, 0, '', 'sync-peer-token', [], {}, { source: 'machine-pool' }]) {
    assert.equal(relayPeerPrincipalKey(value), '', `relayPeerPrincipalKey(${JSON.stringify(value)}) is no principal`);
    assert.equal(isRelayPeer(value), false);
  }
});

test('a machine-pool peer derives the SAME namespace as the sync-peer bearer with the same id', () => {
  const sync = deriveRemoteCommandNamespace(peerAuth({ peerInstanceId: 'hub-A' }), INSTANCE_ID);
  const pool = deriveRemoteCommandNamespace(poolPeerAuth({ peerInstanceId: 'hub-A' }), INSTANCE_ID);
  assert.ok(sync && pool, 'both credential classes resolve a namespace');
  assert.equal(pool.principalKind, 'peer');
  assert.deepEqual(pool, sync, 'the identity is the hub, not the bearer: the namespace is identical');

  // The token-hash form collapses the same way.
  assert.deepEqual(
    deriveRemoteCommandNamespace(poolPeerAuth({ peerInstanceId: '', tokenHashPrefix: 'hint' }), INSTANCE_ID),
    deriveRemoteCommandNamespace(peerAuth({ peerInstanceId: '', tokenHashPrefix: 'hint' }), INSTANCE_ID),
  );

  // A pool credential without peer-control is still no peer: no namespace at all.
  assert.equal(deriveRemoteCommandNamespace(poolPeerAuth({ scopes: ['sync'] }), INSTANCE_ID), null);
});

test('freshRootPromptContext admits a machine-pool peer client', async (t) => {
  withInstanceId(t);
  const runtime = statusRuntime();
  const auth = poolPeerAuth();
  const client = { readyState: 1, auth };

  const context = await runtime.freshRootPromptContext(client);
  assert.equal(context.ok, true,
    `a pool member's relayed submit-prompt is admitted: ${JSON.stringify(context)}`);
  assert.equal(context.actualInstanceId, INSTANCE_ID);
  assert.equal(context.namespace.principalKind, 'peer');
  assert.equal(context.namespace.namespaceHash, deriveRemoteCommandNamespace(auth, INSTANCE_ID).namespaceHash);
});

test('freshRootPromptContext still refuses a pool credential with no peer-control scope', async (t) => {
  withInstanceId(t);
  const runtime = statusRuntime();
  const context = await runtime.freshRootPromptContext({ readyState: 1, auth: poolPeerAuth({ scopes: ['sync'] }) });
  assert.equal(context.ok, false);
  assert.equal(context.code, 'unauthorized');
  assert.equal(context.status, 401);
});

test('freshStatusSocketAuth admits a machine-pool peer under the submit-prompt WS rule', async (t) => {
  withInstanceId(t);
  const runtime = statusRuntime();
  const auth = poolPeerAuth();
  const identity = peerIdentity(auth);
  wsRuleLookups.length = 0;

  const resolved = await runtime.freshStatusSocketAuth({ readyState: 1, auth }, identity);
  assert.ok(resolved, 'a pool peer socket is admitted, so it receives the later status frames');
  assert.equal(resolved.source, 'machine-pool');
  assert.deepEqual(wsRuleLookups, ['submit-prompt'],
    'the peer is judged by the rule that admitted its submit, never the HTTP submissions read');
});

test('freshStatusSocketAuth still refuses a pool credential with no peer-control scope', async (t) => {
  withInstanceId(t);
  const runtime = statusRuntime();
  const auth = poolPeerAuth({ scopes: ['sync'] });
  const identity = peerIdentity(poolPeerAuth());
  assert.equal(await runtime.freshStatusSocketAuth({ readyState: 1, auth }, identity), null);
});

// =============================================================================================
// The enforcement meta-test (OWASP C1 "one access-control routine").
// Every relaying-peer decision must go through the ONE helper; a source literal must not reappear
// anywhere else in lib/**. Comments are stripped first (the two historical comment-only mentions
// stay legal), string literals (incl. templates and regex literals) are respected.
// =============================================================================================

// file → the one-line reason it may name a relay-peer source literally.
const RELAY_PEER_LITERAL_ALLOWLIST = new Map([
  ['lib/auth-context.js', 'mints both peer sources: resolveSyncPeerToken (ctmpool1_ branch + the env peer)'],
  ['lib/relay-peer-sources.js', 'RELAY_PEER_SOURCES — the one relay-peer source set, a dependency-free leaf'],
  ['lib/api/machine-pool.js', 'env-only re-key guard (:964) + the registerApiRoutes("machine-pool") group name'],
  ['lib/api/reach.js', 'pool-only reach-link creation (reach is never widened)'],
  ['lib/api/hub-role.js', 'the peer-source list the hub-role endpoint reports'],
  ['lib/program/owner-auth.js', 'the pool-peer owner assertion'],
  ['lib/population-readthrough.js', 'PEER_SOURCES — the precedent that both sources are peers'],
  ['lib/prompt-origin-runtime.js', 'classifyDoor\'s ws peer DOOR admits the env sync-peer-token only, with no scope or principal test at all, so isRelayPeer is not equivalent (tests-integration/helpers/prompt-origin-runtime-contracts.js:329 pins the sync-peer-only door); narrowing or widening it is a behaviour change this fix must not make'],
]);

const RELAY_PEER_LITERAL_RE = /(['"])(sync-peer-token|machine-pool)\1/g;

/**
 * Replace every `//` and comment region with spaces (newlines kept, so line numbers survive).
 * A hand-rolled lexer rather than a regex because the two literals being hunted can also appear
 * inside comments, and because `'`, `"`, `` ` `` and `/` all mean different things inside a string
 * vs. a regex vs. a comment.
 */
function maskComments(source) {
  const out = source.split('');
  const n = source.length;
  const blank = (from, to) => {
    for (let index = from; index < to; index += 1) if (out[index] !== '\n') out[index] = ' ';
  };
  // A `/` opens a REGEX when the previous significant character cannot end an expression.
  const REGEX_PRECEDERS = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^', '\n']);
  const skipQuoted = (start, quote) => {
    let index = start + 1;
    while (index < n) {
      const ch = source[index];
      if (ch === '\\') { index += 2; continue; }
      if (ch === quote) return index + 1;
      if (quote !== '`' && ch === '\n') return index; // unterminated single-line string
      index += 1;
    }
    return n;
  };
  const skipRegex = (start) => {
    let index = start + 1;
    let inClass = false;
    while (index < n) {
      const ch = source[index];
      if (ch === '\\') { index += 2; continue; }
      if (ch === '\n') return index; // not a regex after all; rescan the rest normally
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) return index + 1;
      index += 1;
    }
    return n;
  };
  let i = 0;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      let end = i;
      while (end < n && source[end] !== '\n') end += 1;
      blank(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const close = source.indexOf('*/', i + 2);
      const end = close === -1 ? n : close + 2;
      blank(i, end);
      i = end;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipQuoted(i, ch);
      continue;
    }
    if (ch === '/') {
      let previous = i - 1;
      while (previous >= 0 && /\s/.test(source[previous])) previous -= 1;
      if (REGEX_PRECEDERS.has(previous < 0 ? '' : source[previous])) {
        i = skipRegex(i);
        continue;
      }
    }
    i += 1;
  }
  return out.join('');
}

function libJsFiles(dir = path.join(__dirname, '..', 'lib')) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...libJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) found.push(full);
  }
  return found;
}

// file(abs) -> the split ENTRY it belongs to (abs), from tools/logical-source.js's manifest index, or
// null for a file with no split manifest. Built once: the index is small and the scan is per-run.
let splitEntriesByMember = null;
function splitEntryOf(absoluteFile) {
  if (!splitEntriesByMember) {
    const toolsRoot = toolsRepoRoot();
    splitEntriesByMember = new Map();
    for (const [entry, manifest] of loadManifestIndex(toolsRoot)) {
      const entryAbs = path.resolve(toolsRoot, entry);
      for (const member of manifest.files) splitEntriesByMember.set(path.resolve(toolsRoot, member), entryAbs);
    }
  }
  return splitEntriesByMember.get(path.resolve(absoluteFile)) || null;
}

test('no relay-peer source literal outside the allowlist', () => {
  const repoRoot = path.join(__dirname, '..');
  const files = libJsFiles();
  assert.ok(files.length > 100, `fixture sanity: lib/**/*.js was scanned (${files.length} files)`);
  const offenders = [];
  for (const file of files) {
    // A literal in an emitted part is attributed to the entry the manifest names, so the allowlist
    // (which names the module) is what the predicate below consults.
    const relative = path.relative(repoRoot, splitEntryOf(file) || file).split(path.sep).join('/');
    const masked = maskComments(fs.readFileSync(file, 'utf8'));
    RELAY_PEER_LITERAL_RE.lastIndex = 0;
    let match;
    while ((match = RELAY_PEER_LITERAL_RE.exec(masked)) !== null) {
      const line = masked.slice(0, match.index).split('\n').length;
      offenders.push(`${relative}:${line} ${match[0]}`);
    }
  }
  const unlisted = offenders.filter((entry) => !RELAY_PEER_LITERAL_ALLOWLIST.has(entry.split(':')[0]));
  assert.deepEqual(unlisted, [],
    'a relay-peer source literal outside the allowlist: call relayPeerPrincipalKey/isRelayPeer '
    + '(lib/remote-command-context.js) instead, or add the file to RELAY_PEER_LITERAL_ALLOWLIST with a reason');
  // A stale allowlist is a failure too: the file moved or was deleted.
  const missing = [...RELAY_PEER_LITERAL_ALLOWLIST.keys()]
    .filter((relative) => !fs.existsSync(path.join(repoRoot, relative)));
  assert.deepEqual(missing, [], 'allowlisted file not found');
  // Sanity: the scan really finds the allowlisted sites (it is not silently scanning nothing).
  for (const relative of RELAY_PEER_LITERAL_ALLOWLIST.keys()) {
    assert.ok(offenders.some((entry) => entry.startsWith(`${relative}:`)),
      `${relative} is allowlisted but has no relay-peer literal — drop it from the allowlist`);
  }
});

// =============================================================================================
// The
// ONE machine-principal predicate `isMachinePrincipal(auth, {purpose})`, its purpose tables, the
// converted branch, and the machine-principal literal ratchet. Folded INTO this file (which already
// owns the sibling RELAY_PEER_LITERAL_ALLOWLIST enforcement meta-test) because tests/ carries a
// file-count ceiling. The two ratchets are independent and must both hold for an overlapping
// literal: this file's allowlist demands a `source === '<relay-peer>'` literal sit in a named file,
// the machine-principal ratchet demands that a `source === '<machine source>'` literal in lib/ or server/ carry a
// a narrow-scope annotation note — a site matching both satisfies both (see lib/api/reach.js,
// lib/api/machine-pool.js, lib/api/hub-role.js, lib/program/owner-auth.js, lib/prompt-origin-runtime.js).
// Block scope keeps the requires local so nothing above this line changes.
// =============================================================================================
{

const assert = require('node:assert/strict');

const {
  RELAY_PEER_SOURCES,
  RELAY_COMMAND_PEER_SOURCES,
  MACHINE_PRINCIPAL_SOURCES,
  isMachinePrincipal,
} = require('../lib/relay-peer-sources');
const { classifyDoor } = require('../lib/prompt-origin-runtime');
const { isPeerSocket } = require('../lib/remote-machine-link-helpers');

// Each purpose, the exact set it must accept, and the machine sources it must NOT accept.
const PURPOSE_SETS = [
  { purpose: 'relay', accepts: ['machine-pool', 'sync-peer-token'], refuses: ['pool-uplink'] },
  { purpose: 'command', accepts: ['machine-pool', 'sync-peer-token', 'pool-uplink'], refuses: [] },
  { purpose: 'machine', accepts: ['machine-pool', 'sync-peer-token', 'pool-uplink'], refuses: [] },
];

test('isMachinePrincipal accepts exactly the sources its purpose set names', () => {
  for (const { purpose, accepts, refuses } of PURPOSE_SETS) {
    for (const source of accepts) {
      assert.equal(isMachinePrincipal({ source }, { purpose }), true, `${purpose} accepts ${source}`);
    }
    for (const source of refuses) {
      assert.equal(isMachinePrincipal({ source }, { purpose }), false, `${purpose} refuses ${source}`);
    }
  }
});

test('isMachinePrincipal refuses owner, device, empty and unknown sources for every purpose', () => {
  for (const { purpose } of PURPOSE_SETS) {
    for (const source of ['owner', 'device', 'device-token', 'loopback', '', 'reach-grant', 'microsoft-owner-session']) {
      assert.equal(isMachinePrincipal({ source }, { purpose }), false, `${purpose} refuses ${JSON.stringify(source)}`);
    }
    assert.equal(isMachinePrincipal({}, { purpose }), false, 'a source-less principal is not a machine');
    assert.equal(isMachinePrincipal(null, { purpose }), false, 'null auth is not a machine');
    assert.equal(isMachinePrincipal(undefined, { purpose }), false, 'undefined auth is not a machine');
  }
});

test('isMachinePrincipal throws TypeError for a missing or unknown purpose (a call-site bug)', () => {
  assert.throws(() => isMachinePrincipal({ source: 'machine-pool' }), TypeError);
  assert.throws(() => isMachinePrincipal({ source: 'machine-pool' }, {}), TypeError);
  assert.throws(() => isMachinePrincipal({ source: 'machine-pool' }, { purpose: 'bogus' }), TypeError);
  // a prototype key is an unknown purpose, not the Object constructor
  assert.throws(() => isMachinePrincipal({ source: 'machine-pool' }, { purpose: 'constructor' }), TypeError);
});

test('the three shared sets are exactly their names', () => {
  assert.deepEqual([...RELAY_PEER_SOURCES].sort(), ['machine-pool', 'sync-peer-token']);
  assert.deepEqual([...RELAY_COMMAND_PEER_SOURCES].sort(), ['machine-pool', 'pool-uplink', 'sync-peer-token']);
  assert.deepEqual([...MACHINE_PRINCIPAL_SOURCES].sort(), ['machine-pool', 'pool-uplink', 'sync-peer-token']);
});

test('a pool-uplink request is admitted by every converted branch whose purpose set holds it', () => {
  // converted: lib/remote-machine-link-helpers.js isPeerSocket — purpose 'machine' (holds pool-uplink)
  assert.equal(isPeerSocket({ auth: { source: 'pool-uplink' } }), true, 'uplink socket is a peer socket');
  assert.equal(isPeerSocket({ auth: { source: 'machine-pool' } }), true);
  assert.equal(isPeerSocket({ auth: { source: 'sync-peer-token' } }), true);
  assert.equal(isPeerSocket({ auth: { source: 'loopback' } }), false);
  // kept NARROW (pinned behaviour): lib/prompt-origin-runtime.js classifyDoor admits the env bearer only
  assert.deepEqual(classifyDoor('ws', { source: 'sync-peer-token' }), { actor: 'peer', source: 'session_peer' });
  assert.deepEqual(classifyDoor('ws', { source: 'machine-pool' }), { actor: 'application', source: 'runtime_api' });
  assert.deepEqual(classifyDoor('ws', { source: 'pool-uplink' }), { actor: 'application', source: 'runtime_api' });
});

// ---- the ratchet: no un-annotated `source === '<machine source>'` literal outside the one module ----

const MACHINE_LITERAL_RE = /source\s*(?:===|!==)\s*'(?:machine-pool|sync-peer-token|pool-uplink)'/;
const NARROW_ANNOTATION_RE = /narrow:/;

// Blanks every comment while keeping newlines, so line numbers still line up — a comment that merely
// NAMES the literal is not a comparison and must not count (a string literal's own `/` is preserved).
function stripComments(src) {
  let out = '';
  let state = 'code';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const d = src[i + 1];
    if (state === 'code') {
      if (c === '/' && d === '/') { state = 'line'; out += '  '; i++; continue; }
      if (c === '/' && d === '*') { state = 'block'; out += '  '; i++; continue; }
      if (c === "'" || c === '"' || c === '`') state = c;
      out += c;
      continue;
    }
    if (state === 'line') { if (c === '\n') { state = 'code'; out += c; } else out += ' '; continue; }
    if (state === 'block') { if (c === '*' && d === '/') { state = 'code'; out += '  '; i++; } else out += c === '\n' ? '\n' : ' '; continue; }
    // inside a string literal
    if (c === '\\') { out += c + (d || ''); i++; continue; }
    if (c === state) state = 'code';
    out += c;
  }
  return out;
}

// The one checker both the tree scan and the in-memory cases call. Returns the un-annotated
// literal sites: every `source === '<machine source>'` in CODE whose line, or either of the two lines
// before it, lacks the narrow-marker annotation.
function unannotatedMachineLiterals(sourceText) {
  const strippedLines = stripComments(sourceText).split('\n');
  const rawLines = sourceText.split('\n');
  const hits = [];
  strippedLines.forEach((line, idx) => {
    if (!MACHINE_LITERAL_RE.test(line)) return;
    const window = [rawLines[idx], rawLines[idx - 1], rawLines[idx - 2]].join('\n');
    if (NARROW_ANNOTATION_RE.test(window)) return;
    hits.push({ line: idx + 1, code: line.trim() });
  });
  return hits;
}

function jsFilesUnder(root) {
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...jsFilesUnder(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

test('ratchet: every machine-principal literal outside relay-peer-sources.js carries the narrow-marker annotation', () => {
  const projectRoot = path.join(__dirname, '..');
  const excluded = path.join(projectRoot, 'lib', 'relay-peer-sources.js');
  const offenders = [];
  for (const dirName of ['lib', 'server']) {
    for (const file of jsFilesUnder(path.join(projectRoot, dirName))) {
      if (file === excluded) continue;
      for (const hit of unannotatedMachineLiterals(fs.readFileSync(file, 'utf8'))) {
        offenders.push(`${path.relative(projectRoot, file)}:${hit.line}  ${hit.code}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `un-annotated machine-principal literal(s):\n${offenders.join('\n')}`);
});

test('ratchet: the checker fails an un-annotated literal and passes an annotated one (in-memory)', () => {
  const lineNumbers = (src) => unannotatedMachineLiterals(src).map((h) => h.line);
  assert.deepEqual(lineNumbers("const ok = auth.source === 'machine-pool';\n"), [1]);
  assert.deepEqual(lineNumbers("if (source !== 'sync-peer-token') return;\n"), [1]);
  assert.deepEqual(lineNumbers("if (auth.source === 'pool-uplink') kinds.uplink = true;\n"), [1]);
  // annotated on the same line, and on the line before
  assert.deepEqual(lineNumbers("if (source === 'pool-uplink') { /* narrow: why */ }\n"), []);
  assert.deepEqual(lineNumbers("// narrow: why\nif (source === 'machine-pool') return;\n"), []);
  // a comment that only NAMES the literal is not a comparison, so it is not counted
  assert.deepEqual(lineNumbers("// the handler requires source === 'machine-pool' and more\n"), []);
  assert.deepEqual(lineNumbers("/* elsewhere: auth.source === 'pool-uplink' stamps the side */\n"), []);
});

}
