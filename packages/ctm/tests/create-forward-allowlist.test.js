'use strict';

// Enforcement: the create-forward allowlist.
// The hub forwards a remote create to a box. The ONLY safe shape of that forward is the
// allowlist: `msg.env` is not in the local deny list (lib/ws/terminal-attach.js's
// PUBLIC_CREATE_INTERNAL_CONTROLS) and merges straight into the spawn environment
// (lib/prepared.js, lib/create/resolve-launch-params.js), so a raw forward would let one host
// author another host's process environment. Every assertion below is about a LIVE constant —
// PUBLIC_CREATE_INTERNAL_CONTROLS and REMOTE_CREATE_FORWARD_ALLOWLIST are imported, never copied —
// so the two can never drift apart in this file's favor.
// Unit tier: nothing here requires db.js/server.js and no database is opened (see the tier
// classifier's HEAVY_REQUIRE_RE — requiring the WS seam module is deliberate: that IS the code
// the hub runs).
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { maskNonCode } = require('../../../tools/lib/lint-mask');
const {
  PUBLIC_CREATE_INTERNAL_CONTROLS,
  REMOTE_CREATE_FORWARD_ALLOWLIST,
  filterRemoteCreateForward,
} = require('../lib/ws/terminal-attach');
// terminal-attach.js is where the relay is installed at boot (its module body calls
// remoteMachineLink.installIntercept()) and where server.js already threads the hub's ONE
// diagnostics reporter — `configure({ …, remoteCreateDeps: { recordSessionDiagnostic } })`
// (server.js:63007). So its configure() is the whole wiring for the relay undelivered counter, with
// NO server.js edit and no flag. pins that wiring here.
const remoteMachineLink = require('../lib/remote-machine-link');
const terminalAttach = require('../lib/ws/terminal-attach');

// verbatim and in order. Pinned here on purpose: this is the normative table, and a field
// added to the constant without a amendment (or removed from it) must fail loudly rather
// than quietly widening what one host may say about another host's process.
const SECTION_6_3_ALLOWLIST = Object.freeze([
  'id',
  'cmd',
  'args',
  'cwd',
  'createCwd',
  'label',
  'title',
  // amendment (session-name/agent-title): the composed-label mark. `Shell:` /
  // `Folder:` / a review session / a best-of attempt carry `titleIntent:'default'`; the box's
  // resolver must SEE it (lib/create/resolve-launch-params.js) or a hub-forwarded composed label
  // lands as a tier-1 user name on the box.
  'titleIntent',
  'cols',
  'rows',
  'terminalDimsMeasured',
  'model_id',
  'model_provider',
  'mcp_profile',
  'agentType',
  'chatSessionId',
  // The OPTIONAL GitHub account selector. It is a token-free REFERENCE — a canonical lower-case
  // UUID the destination machine's own account store minted — and the receiving launch worker
  // re-validates it against that local store. The hub checks the SHAPE only
  // (lib/remote-machine-create.js's `githubAccountForwardError`) and strips every other
  // github-named field by construction, so no login, path, profile root or
  // credential can ride along on this name.
  'github_account_id',
]);

// Every field a client's new-session modal can put on a `create` frame
// (public/js/core/session-commands.js createSession/_doCreate), plus the launch controls and the
// internal/hub-only fields the server-side paths add.
const CLIENT_CREATE_FRAME = Object.freeze({
  id: '11111111-2222-3333-4444-555555555555',
  cmd: 'claude',
  args: ['--dangerously-skip-permissions'],
  cwd: '/Users/example-someone/project',
  createCwd: true,
  label: 'remote create label',
  title: 'remote create title',
  titleIntent: 'default',
  cols: 120,
  rows: 32,
  terminalDimsMeasured: true,
  model_id: 'claude-opus-4-6',
  model_provider: 'anthropic',
  mcp_profile: 'core',
  agentType: 'memda',
  chatSessionId: 'chat-session-1',
  // amendment: the optional GitHub account selector (a canonical UUID; never a login or a path).
  github_account_id: '11111111-1111-4111-8111-111111111111',
  // Client-side bookkeeping / routing that must never reach the box as spawn input.
  clientMessageId: 'client-message-id-1',
  clientId: 'browser-tab-1',
  machine: 'box-instance-id',
  machineName: 'box-a',
  sessionId: 'not-a-create-field',
  resumeMemda: true,
  shell: '/bin/zsh',
  env: { EVIL: '1', PATH: '/evil' },
  agentRole: 'worker',
  workerRow: { id: 7, role: 'worker' },
  _projectEnv: { PROJECT: 'leak' },
  _restoreSeedSnapshot: { rows: ['leak'] },
});

const FORWARDED_FIELDS = Object.freeze(
  Object.fromEntries(SECTION_6_3_ALLOWLIST.map((key) => [key, CLIENT_CREATE_FRAME[key]])),
);

test('the forwarded payload is EXACTLY the allowlist — nothing added, nothing missing', () => {
  assert.deepEqual([...REMOTE_CREATE_FORWARD_ALLOWLIST], [...SECTION_6_3_ALLOWLIST],
    'REMOTE_CREATE_FORWARD_ALLOWLIST must stay verbatim (order included)');
  const forwarded = filterRemoteCreateForward(CLIENT_CREATE_FRAME);
  assert.deepEqual(forwarded, FORWARDED_FIELDS,
    'the forwarded create must be the projection of the client frame, field for field');
  assert.deepEqual(Object.keys(forwarded).sort(), [...SECTION_6_3_ALLOWLIST].sort(),
    'every field present on the frame must cross, and no other key may');
});

test('strip-by-default — an unclassified field never crosses, even a brand-new one', () => {
  const frame = {
    ...CLIENT_CREATE_FRAME,
    aFieldNobodyHasClassifiedYet: 'surprise',
    anotherOne: { nested: true },
    machine_extra: 'x',
  };
  const forwarded = filterRemoteCreateForward(frame);
  assert.deepEqual(forwarded, FORWARDED_FIELDS,
    'new client fields are dropped until someone classifies them (this test is what names them)');
  for (const key of Object.keys(forwarded)) {
    assert.ok(SECTION_6_3_ALLOWLIST.includes(key), `${key} is not on the allowlist`);
  }
});

test('env, agentRole, workerRow, every internal control and every underscore field are stripped', () => {
  // The exact hole names: `env` is absent from PUBLIC_CREATE_INTERNAL_CONTROLS, so the local
  // deny list alone would let it through to the box's spawn env.
  assert.ok(!PUBLIC_CREATE_INTERNAL_CONTROLS.includes('env'));
  assert.deepEqual(filterRemoteCreateForward({ env: { EVIL: '1' } }), {});
  assert.deepEqual(filterRemoteCreateForward({ agentRole: 'worker' }), {});
  assert.deepEqual(filterRemoteCreateForward({ workerRow: { id: 1 } }), {});
  assert.deepEqual(filterRemoteCreateForward({ machine: 'box-1', machineName: 'box-a' }), {},
    '`machine` is hub routing, never part of the box-side create payload');

  const controlOnly = {};
  for (const name of PUBLIC_CREATE_INTERNAL_CONTROLS) controlOnly[name] = 'supplied';
  assert.deepEqual(filterRemoteCreateForward(controlOnly), {},
    'a create frame made ONLY of internal launch controls forwards nothing');
  // Presence test, not truthiness: a null/false control is still a supplied control.
  assert.deepEqual(filterRemoteCreateForward({ _isRestore: null, _launchLeadRoute: false }), {});

  for (const name of PUBLIC_CREATE_INTERNAL_CONTROLS) {
    assert.ok(!REMOTE_CREATE_FORWARD_ALLOWLIST.includes(name), `${name} must not be forwardable`);
  }
  assert.ok(!REMOTE_CREATE_FORWARD_ALLOWLIST.some((name) => name.startsWith('_')),
    'no underscore-prefixed name may ever be on the allowlist (strip-by-default covers the rest)');
});

test('every field resolve-launch-params reads from msg.* is classified forward / internal / stripped', () => {
  // Grep-derived pin (comments masked, so prose can never be mistaken for a read). A NEW
  // `msg.<field>` read in lib/create/resolve-launch-params.js is a new create-frame input; until
  // it is classified here (and therefore either allowlisted or deliberately stripped) this test
  // fails and NAMES the field. `createCwd` is deliberately absent: it is allowlisted but
  // this module never reads it — the caller consumes it — so it is covered by the equivalent case instead.
  const PINNED_MSG_READS = Object.freeze({
    // allowlist — forwarded verbatim.
    cmd: 'forward',
    args: 'forward',
    cwd: 'forward',
    label: 'forward',
    title: 'forward',
    // the composed-label mark rides with the label it describes; the box's
    // resolve-launch-params gate reads it, so it must survive the hub forward.
    titleIntent: 'forward',
    cols: 'forward',
    rows: 'forward',
    terminalDimsMeasured: 'forward',
    model_id: 'forward',
    model_provider: 'forward',
    // Server-side launch controls: refused before this seam for public frames, and never
    // forwardable in any case.
    _isRestore: 'internal-control',
    _launchModelOverride: 'internal-control',
    _launchLeadRoute: 'internal-control',
    _leadModelTransition: 'internal-control',
    // Deliberately NOT forwarded: the box owns its own environment (env resolution is
    // box-side by construction), so the hub's `env`/`_projectEnv` never cross, and `shell` /
    // `resumeMemda` are not create inputs for a remote spawn.
    env: 'stripped',
    _projectEnv: 'stripped',
    _restoreSeedSnapshot: 'stripped',
    shell: 'stripped',
    resumeMemda: 'stripped',
    // the launch resolver now reads `msg.agentRole` for the GitHub role guard
    // (`applyGithubEnvToLaunchEnv({… agentRole: msg.agentRole …})` in
    // lib/create/resolve-launch-params.js). It stays STRIPPED — it is not one of the phantom
    // `_`-prefixed internal launch controls (PUBLIC_CREATE_INTERNAL_CONTROLS), it is NOT added to
    // the forward allowlist, and a forwarded create therefore never carries another host's
    // role: the box decides its own role from its own create path. The strip assertion below keeps
    // proving that (`filterRemoteCreateForward({agentRole:'v'})` must stay `{}`).
    agentRole: 'stripped',
  });

  const source = maskNonCode(
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'create', 'resolve-launch-params.js'), 'utf8'),
  );
  const derived = [...new Set([...source.matchAll(/\bmsg\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(derived, Object.keys(PINNED_MSG_READS).sort(),
    'the pinned msg-read list is stale: classify the new/removed field(s) above');

  for (const [field, classification] of Object.entries(PINNED_MSG_READS)) {
    if (classification === 'forward') {
      assert.ok(REMOTE_CREATE_FORWARD_ALLOWLIST.includes(field),
        `${field} is read by resolve-launch-params but is not on the allowlist`);
      assert.equal(filterRemoteCreateForward({ [field]: 'v' })[field], 'v', `${field} must cross`);
      continue;
    }
    if (classification === 'internal-control') {
      assert.ok(PUBLIC_CREATE_INTERNAL_CONTROLS.includes(field),
        `${field} must be in PUBLIC_CREATE_INTERNAL_CONTROLS`);
    }
    assert.ok(!REMOTE_CREATE_FORWARD_ALLOWLIST.includes(field), `${field} must never be forwarded`);
    assert.deepEqual(filterRemoteCreateForward({ [field]: 'v' }), {}, `${field} crossed the filter`);
  }
});

test('an absent field stays absent (no undefined-valued keys invented on the wire)', () => {
  const forwarded = filterRemoteCreateForward({ cmd: 'claude', env: { A: '1' } });
  assert.deepEqual(forwarded, { cmd: 'claude' });
  assert.deepEqual(Object.keys(forwarded), ['cmd']);
  assert.deepEqual(filterRemoteCreateForward(null), {});
  assert.deepEqual(filterRemoteCreateForward(undefined), {});
  assert.deepEqual(filterRemoteCreateForward('create'), {});
});

// The OPTIONAL GitHub account selector. It is a REFERENCE, never a credential: a supplied
// canonical UUID crosses verbatim (so the box can re-validate it against its own store), and every
// github-shaped credential/root/profile/path/env field anyone might try to smuggle alongside it is
// stripped by the allowlist the same way `env` and `_projectEnv` always were. A present but
// non-canonical value is refused by the hub (`invalid_argument`) rather than dropped — dropping it
// would silently spawn against the box's default/unselected account, which is the exact fallback
// this feature forbids.
test('the optional github_account_id selector crosses verbatim, and github env/root/profile/token/path fields never do', () => {
  const { GITHUB_ACCOUNT_FORWARD_FIELD, githubAccountForwardError } = require('../lib/remote-machine-create');
  const { isCanonicalAccountId } = require('../lib/github-session-context');
  assert.equal(GITHUB_ACCOUNT_FORWARD_FIELD, 'github_account_id');

  // The hub's shape check is the SAME canonical-id predicate the selector service and its routes use.
  const ACCOUNT_ID = 'abcdef01-2345-4678-9abc-def012345678';
  assert.equal(isCanonicalAccountId(ACCOUNT_ID), true, 'fixture: the sample selector is a canonical id');
  assert.equal(githubAccountForwardError({ github_account_id: ACCOUNT_ID }), null, 'a valid reference is accepted');
  assert.equal(githubAccountForwardError({}), null, 'an absent field is not an error');
  assert.equal(githubAccountForwardError({ github_account_id: null }), 'invalid_argument');
  assert.equal(githubAccountForwardError({ github_account_id: 'ABCDEF01-2345-4678-9ABC-DEF012345678' }), 'invalid_argument',
    'the canonical spelling is lower-case');
  assert.equal(githubAccountForwardError({ github_account_id: 'example-user' }), 'invalid_argument',
    'a login is not an account id');
  assert.equal(githubAccountForwardError({ github_account_id: '../../etc/passwd' }), 'invalid_argument');
  assert.equal(githubAccountForwardError({ github_account_id: 12345 }), 'invalid_argument');

  // The reference itself crosses byte-for-byte (no normalization, no rewriting).
  const forwarded = filterRemoteCreateForward({ id: 'create-1', cwd: '/tmp/x', github_account_id: ACCOUNT_ID });
  assert.deepEqual(forwarded, { id: 'create-1', cwd: '/tmp/x', github_account_id: ACCOUNT_ID },
    'the original create id and the selector cross together, unrewritten');

  // Everything ELSE that begins with "github" — or that a client could invent — is stripped by
  // construction. The fake secret is assembled from short pieces so no scanner reads a literal.
  const SECRET = ['gh', 'p_', '0000', 'TESTONLY'].join('');
  const smuggled = filterRemoteCreateForward({
    github_account_id: ACCOUNT_ID,
    GH_TOKEN: SECRET,
    GITHUB_TOKEN: SECRET,
    github_token: SECRET,
    github_login: 'example-user',
    github_user: 'example-user',
    github_profile_dir: '/private/profiles/11111111-1111-4111-8111-111111111111',
    github_config_dir: '/private/profiles/11111111-1111-4111-8111-111111111111',
    GH_CONFIG_DIR: '/private/profiles/11111111-1111-4111-8111-111111111111',
    github_install_root: '/opt/memda',
    github_helper_path: '/opt/memda/bin/ctm-gh-credential',
    github_account_selection: { accountId: ACCOUNT_ID },
    aFieldNobodyHasClassifiedYet: SECRET,
  });
  assert.deepEqual(smuggled, { github_account_id: ACCOUNT_ID },
    'only the allowlisted selector crosses; every credential, root, profile and path field is stripped');
  const serialized = JSON.stringify(smuggled);
  assert.equal(serialized.includes(SECRET), false, 'no credential value reaches the wire');
  assert.equal(serialized.includes('/private/profiles'), false, 'no profile root reaches the wire');
  assert.equal(serialized.includes('/opt/memda'), false, 'no install/helper path reaches the wire');
});

// The relay reports a frame no hub viewer received through the hub's session-diagnostics sink
// (server.js's `recordSessionDiagnostic`, threaded as `remoteCreateDeps` — server.js:63007). This is
// the one statement that connects them, so it is pinned by capturing exactly what
// terminal-attach.configure() hands to remoteMachineLink.setDiagnosticsSink — the sink remote-machine-
// link.test.js's drives a real `relay-frame-undelivered` drop through.
test('terminal-attach.configure installs remoteCreateDeps.recordSessionDiagnostic as the relay diagnostics sink', () => {
  const seen = [];
  const realSetSink = remoteMachineLink.setDiagnosticsSink;
  remoteMachineLink.setDiagnosticsSink = (fn) => { seen.push(fn); return realSetSink(fn); };
  try {
    const fake = () => {};
    terminalAttach.configure({ remoteCreateDeps: { recordSessionDiagnostic: fake } });
    assert.equal(seen.length, 1, 'configure installs the sink exactly once');
    assert.equal(seen[0], fake,
      'the relay sink IS server.js\'s recordSessionDiagnostic — not a wrapper, not a copy');

    // A configure() carrying no reporter CLEARS the sink: a stale reporter from an earlier configure
    // (or another module) must never keep receiving this hub's relay drops.
    terminalAttach.configure({ remoteCreateDeps: {} });
    assert.equal(seen[1], null, 'a missing recordSessionDiagnostic installs null, never a stale function');

    terminalAttach.configure({ remoteCreateDeps: { recordSessionDiagnostic: 'not-a-function' } });
    assert.equal(seen[2], null, 'a non-function reporter is refused');

    terminalAttach.configure({});
    assert.equal(seen[3], null, 'a configure with no remoteCreateDeps at all also installs null');
  } finally {
    remoteMachineLink.setDiagnosticsSink = realSetSink;
    remoteMachineLink.setDiagnosticsSink(null);
  }
});
