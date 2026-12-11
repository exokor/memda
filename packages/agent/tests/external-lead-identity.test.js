'use strict';

// A Claude Code or Codex session CTM did not start is named by the stdio proxy from facts its harness
// already hands the MCP server. This file pins the derivation, the wire shape that
// reaches the daemon, the daemon-side forwarding helpers, and the pick ladder with an ext: caller.
// No socket, no server: every tools/call below is a plain object. Tier: unit.
//
// The CTM-started path is the load-bearing "unchanged" case: whenever the proxy's env carries
// CTM_SESSION_ID or CODEX_THREAD_ID, resolveExternalLead returns null and the message is exactly what
// it was before the change -- no ext: id, no caller_lead, no external_lead_state.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const identity = require('../llm/external-lead-identity');
const {
  EXTERNAL_LEAD_ID_RE, PROVIDER_ID_RE, EXTERNAL_LEAD_TOOLS, EXTERNAL_EVIDENCE_TOOLS, resolveExternalLead,
} = identity;
const routing = require('../llm/worker-mcp-routing');
const { readLeadDelegatePrefs } = require('../llm/delegate-lead-prefs');
const store = require('../brain/delegate-model-prefs-store');
const degraded = require('../mcp-server/parts/02-build-degraded');

// --- env hygiene (never at module top level; always restored) -----------------------
// Every identity name resolveExternalLead may read. A test states only the names it wants set; the
// rest are deleted for its duration so a leaked caller env in the host can never answer for it.
const IDENTITY_ENV = ['CTM_SESSION_ID', 'CODEX_THREAD_ID', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PROJECT_DIR'];

function withIdentityEnv(vars, fn) {
  const saved = {};
  for (const key of IDENTITY_ENV) {
    saved[key] = process.env[key];
    if (!Object.prototype.hasOwnProperty.call(vars, key)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(vars)) process.env[key] = value;
  try {
    return fn();
  } finally {
    for (const key of IDENTITY_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

// The one message shape attachDelegateCallerContext reads.
function callMessage(name, args, meta) {
  return {
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) },
  };
}

// A long-enough, hyphen-safe provider id for the 8..128 character shape.
const THREAD_ID = 'codex-thread-0123456789';
const CLAUDE_SESSION_ID = '11111111-2222-4333-8444-555555555555';

test('the id shape and its provider-id half', () => {
  assert.ok(EXTERNAL_LEAD_ID_RE.test('ext:codex:codex-thread-0123456789'));
  assert.ok(EXTERNAL_LEAD_ID_RE.test(`ext:claude:${CLAUDE_SESSION_ID}`));
  // 7 chars is one short; 8 is the floor.
  assert.equal(PROVIDER_ID_RE.test('abcdefg'), false);
  assert.equal(PROVIDER_ID_RE.test('abcdefgh'), true);
  // A leading dash is not a legal provider id.
  assert.equal(PROVIDER_ID_RE.test('-abcdefgh'), false);
  // 128 is the ceiling.
  assert.equal(PROVIDER_ID_RE.test(`a${'b'.repeat(127)}`), true);
  assert.equal(PROVIDER_ID_RE.test(`a${'b'.repeat(128)}`), false);
  assert.equal(EXTERNAL_LEAD_ID_RE.test('ext:opencode:abcdefgh'), false);
});

test('exactly the four worker verbs ride the identity; two also carry evidence', () => {
  assert.deepEqual([...EXTERNAL_LEAD_TOOLS].sort(), [
    'memda_delegate_implementation', 'memda_resume_worker', 'memda_stop_worker', 'memda_worker_wait',
  ]);
  assert.deepEqual([...EXTERNAL_EVIDENCE_TOOLS].sort(), ['memda_delegate_implementation', 'memda_resume_worker']);
  for (const name of EXTERNAL_EVIDENCE_TOOLS) assert.ok(EXTERNAL_LEAD_TOOLS.has(name));
});

test('a CTM-started session (env id) is never named ext:', () => {
  // Even with Codex _meta present, an env identity wins and the identity module answers null.
  const resolved = resolveExternalLead({
    env: { CTM_SESSION_ID: 'ctm-lead-x' },
    meta: { 'x-codex-turn-metadata': { thread_id: THREAD_ID } },
    ppid: 999, cwd: '/lead',
  });
  assert.equal(resolved, null);
  const msg = callMessage('memda_delegate_implementation', { brief_path: '/b.md' });
  const out = routing.attachDelegateCallerContext(msg, 'ctm-lead-x');
  assert.equal(out.params.arguments.parent_agent_session_id, 'ctm-lead-x');
  assert.equal('caller_lead' in out.params.arguments, false);
  assert.equal('external_lead_state' in out.params.arguments, false);
});

test('Codex _meta names the lead ext:codex:<thread>, evidence carries the single workspace', () => {
  withIdentityEnv({}, () => {
    const meta = {
      'x-codex-turn-metadata': { thread_id: THREAD_ID, workspaces: { '/single/ws': { root: true } } },
    };
    const out = routing.attachDelegateCallerContext(
      callMessage('memda_delegate_implementation', { brief_path: '/b.md' }, meta), '   ',
    );
    assert.equal(out.params.arguments.parent_agent_session_id, `ext:codex:${THREAD_ID}`);
    const lead = out.params.arguments.caller_lead;
    assert.equal(lead.harness, 'codex');
    assert.equal(lead.pid, process.ppid);
    assert.equal(lead.cwd, '/single/ws');
    // The claim carries the lead's OPAQUE start-time token (read from the real
    // process table here, so only its shape is pinned).
    assert.match(lead.start_time, /^(ticks|lstart):\d+$/);
  });
});

test('meta.threadId is the fallback source, and >1 workspace falls back to process.cwd()', () => {
  withIdentityEnv({}, () => {
    const out = routing.attachDelegateCallerContext(
      callMessage('memda_resume_worker', { ctm_session_id: 'w1' }, {
        threadId: THREAD_ID, 'x-codex-turn-metadata': { workspaces: { '/a': {}, '/b': {} } },
      }), '',
    );
    assert.equal(out.params.arguments.parent_agent_session_id, `ext:codex:${THREAD_ID}`);
    assert.equal(out.params.arguments.caller_lead.cwd, process.cwd());
  });
});

test('CLAUDECODE + CLAUDE_CODE_SESSION_ID name an ext:claude lead; cwd is CLAUDE_PROJECT_DIR', () => {
  withIdentityEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: CLAUDE_SESSION_ID, CLAUDE_PROJECT_DIR: '/proj/dir' }, () => {
    const out = routing.attachDelegateCallerContext(callMessage('memda_delegate_implementation', {}), '');
    assert.equal(out.params.arguments.parent_agent_session_id, `ext:claude:${CLAUDE_SESSION_ID}`);
    const lead = out.params.arguments.caller_lead;
    assert.equal(lead.harness, 'claude');
    assert.equal(lead.pid, process.ppid);
    assert.equal(lead.cwd, '/proj/dir');
    assert.match(lead.start_time, /^(ticks|lstart):\d+$/);
  });
  // CLAUDECODE unset (a plain shell that inherited the id) is NOT trusted.
  withIdentityEnv({ CLAUDE_CODE_SESSION_ID: CLAUDE_SESSION_ID }, () => {
    assert.equal(resolveExternalLead({ env: process.env }), null);
  });
});

test('Codex _meta wins over the Claude env when both answer', () => {
  withIdentityEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: CLAUDE_SESSION_ID, CLAUDE_PROJECT_DIR: '/proj' }, () => {
    const resolved = resolveExternalLead({
      env: process.env, meta: { 'x-codex-turn-metadata': { thread_id: THREAD_ID } }, ppid: 5, cwd: '/c',
      // The start-time read is injected so this case never touches the real process table (ppid 5 may
      // not exist / may not be owned by us): both tokens are equal, so the older-than-self guard passes.
      readStartTime: () => 'ticks:1',
    });
    assert.equal(resolved.harness, 'codex');
    assert.equal(resolved.id, `ext:codex:${THREAD_ID}`);
    assert.equal(resolved.evidence.start_time, 'ticks:1');
  });
});

// The outside-ctm-mirror-landing design's start-time risk: the
// lead's claim binds to its process start-time token, and the lead (an ANCESTOR) must predate this
// proxy process. `readStartTime` is injected so no case touches the real process table.
test('the ext: claim carries a start-time token; a newer or unreadable pid names nothing', () => {
  const env = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: CLAUDE_SESSION_ID };
  const SELF = `ticks:${process.pid}`;
  const read = (pid) => (pid === 4242 ? 'ticks:1' : SELF);
  const named = resolveExternalLead({ env, ppid: 4242, cwd: '/p', readStartTime: read });
  assert.equal(named.id, `ext:claude:${CLAUDE_SESSION_ID}`);
  assert.equal(named.evidence.start_time, 'ticks:1');
  // A REUSED pid started AFTER this proxy process -> refused (the whole point of this rule).
  assert.equal(resolveExternalLead({ env, ppid: 4242, cwd: '/p', readStartTime: (pid) => (pid === 4242 ? 'ticks:999999999' : SELF) }), null);
  // An unreadable token on EITHER side, or two different token kinds, names nothing.
  assert.equal(resolveExternalLead({ env, ppid: 4242, cwd: '/p', readStartTime: () => null }), null);
  assert.equal(resolveExternalLead({ env, ppid: 4242, cwd: '/p', readStartTime: (pid) => (pid === 4242 ? 'lstart:1' : SELF) }), null);
  // A throwing read names nothing (never a half-checked pid).
  assert.equal(resolveExternalLead({ env, ppid: 4242, cwd: '/p', readStartTime: () => { throw new Error('EACCES'); } }), null);

  // The same binding rides the Codex path.
  const codexEnv = {};
  const codexRead = (pid) => (pid === 7 ? 'ticks:2' : `ticks:${process.pid}`);
  const codex = resolveExternalLead({
    env: codexEnv, meta: { 'x-codex-turn-metadata': { thread_id: THREAD_ID } }, ppid: 7, cwd: '/c', readStartTime: codexRead,
  });
  assert.equal(codex.evidence.start_time, 'ticks:2');
});

test('a supplied parent_agent_session_id is overwritten by the proxy identity', () => {
  withIdentityEnv({}, () => {
    const out = routing.attachDelegateCallerContext(
      callMessage('memda_delegate_implementation', { brief_path: '/b.md', parent_agent_session_id: 'evil' },
        { 'x-codex-turn-metadata': { thread_id: THREAD_ID } }), '',
    );
    assert.equal(out.params.arguments.parent_agent_session_id, `ext:codex:${THREAD_ID}`);
  });
});

test('memory and GitHub tools never receive an ext: id or external_lead_state', () => {
  withIdentityEnv({}, () => {
    const meta = { 'x-codex-turn-metadata': { thread_id: THREAD_ID } };
    const gh = routing.attachDelegateCallerContext(
      callMessage('memda_github_read', { parent_agent_session_id: 'evil' }, meta), '',
    );
    assert.equal(gh.params.arguments.parent_agent_session_id, '', 'the GitHub branch writes the explicit blank');
    assert.equal('external_lead_state' in gh.params.arguments, false);
    // The memory branch strips a supplied id entirely when no caller resolved.
    const mem = routing.attachDelegateCallerContext(
      callMessage('memda_memory_recall', { parent_agent_session_id: 'evil', query: 'q' }, meta), '',
    );
    assert.equal('parent_agent_session_id' in mem.params.arguments, false);
    assert.equal('external_lead_state' in mem.params.arguments, false);
  });
});

test('wait and stop carry the id but no caller_lead', () => {
  withIdentityEnv({}, () => {
    const meta = { 'x-codex-turn-metadata': { thread_id: THREAD_ID } };
    for (const name of ['memda_worker_wait', 'memda_stop_worker']) {
      const out = routing.attachDelegateCallerContext(callMessage(name, { ctm_session_id: 'w1' }, meta), '');
      assert.equal(out.params.arguments.parent_agent_session_id, `ext:codex:${THREAD_ID}`, name);
      assert.equal('caller_lead' in out.params.arguments, false, name);
    }
  });
});

test('a provider id failing PROVIDER_ID_RE yields no ext: id, and the unidentified marker', () => {
  withIdentityEnv({}, () => {
    const out = routing.attachDelegateCallerContext(
      callMessage('memda_delegate_implementation', { brief_path: '/b.md' }, {
        'x-codex-turn-metadata': { thread_id: 'bad!id' },
      }), '',
    );
    assert.equal(out.params.arguments.external_lead_state, 'unidentified');
    assert.notEqual(out.params.arguments.parent_agent_session_id, 'bad!id');
    assert.equal('caller_lead' in out.params.arguments, false);
    // A lead with no identity source at all gets the same marker.
    const none = routing.attachDelegateCallerContext(callMessage('memda_delegate_implementation', {}), '');
    assert.equal(none.params.arguments.external_lead_state, 'unidentified');
  });
});

// --- daemon-side forwarding (caller_lead reaches the CTM body; a malformed one is dropped) ---

test('daemon: validateCallerLead accepts exactly the documented shape and drops everything else', () => {
  assert.equal(degraded.validateCallerLead({ harness: 'codex', pid: 1234, cwd: '/home/x' }), true);
  assert.equal(degraded.validateCallerLead({ harness: 'claude', pid: 2, cwd: '/' }), true);
  // The start-time token is an extra field the validator must not reject — it travels verbatim.
  assert.equal(degraded.validateCallerLead({ harness: 'codex', pid: 1234, cwd: '/home/x', start_time: 'ticks:5' }), true);
  for (const bad of [
    null, undefined, [], 'x', 7,
    { harness: 'opencode', pid: 10, cwd: '/x' },   // harness outside {claude,codex}
    { harness: 'codex', pid: 1, cwd: '/x' },        // pid not > 1
    { harness: 'codex', pid: 1.5, cwd: '/x' },      // non-integer pid
    { harness: 'codex', pid: 10, cwd: 'relative' }, // cwd not absolute
    { harness: 'codex', pid: 10, cwd: '' },         // empty cwd
    { harness: 'codex', pid: 10, cwd: `/${'a'.repeat(4096)}` }, // cwd > 4096
  ]) assert.equal(degraded.validateCallerLead(bad), false, JSON.stringify(bad));
});

test('daemon: callerLeadForwardFields is the exact body fragment, and drops a malformed caller_lead', () => {
  // `good` carries the start-time token, so the spread is pinned to forward it byte-for-byte.
  const good = { harness: 'claude', pid: 4242, cwd: '/repo', start_time: 'ticks:9' };
  assert.deepEqual(degraded.callerLeadForwardFields({ caller_lead: good }), { caller_lead: good });
  assert.deepEqual(
    degraded.callerLeadForwardFields({ caller_lead: good, external_lead_state: 'unidentified' }),
    { caller_lead: good, external_lead_state: 'unidentified' },
  );
  // Malformed evidence is dropped; a state other than the one literal CTM recognises is dropped too.
  assert.deepEqual(
    degraded.callerLeadForwardFields({ caller_lead: { harness: 'codex', pid: 1, cwd: '/x' }, external_lead_state: 'other' }),
    {},
  );
  assert.deepEqual(degraded.callerLeadForwardFields({}), {});
});

test('daemon: the fields are spread into the real delegateWorker body and passed on resume', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'mcp-server', 'parts', '02-build-degraded.js'), 'utf8');
  // The delegate body spreads the validated fragment (never a raw args.caller_lead).
  assert.ok(source.includes('...callerLeadForwardFields(args)'), 'the delegateWorker body spreads the validated fragment');
  // The resume path forwards both via the client options (folded into one spread so executeTool's
  // frozen line ceiling is untouched).
  assert.ok(source.includes('...callerLeadForwardOptions(args)'));
  const good = { harness: 'claude', pid: 4242, cwd: '/repo' };
  assert.deepEqual(
    degraded.callerLeadForwardOptions({ caller_lead: good, external_lead_state: 'unidentified' }),
    { callerLead: good, externalLeadState: 'unidentified' },
  );
  assert.deepEqual(degraded.callerLeadForwardOptions({ caller_lead: { harness: 'codex', pid: 0, cwd: '/x' } }), {});
  // The client forwards both onto the resume body (delegateWorker already posts its body verbatim).
  const client = fs.readFileSync(path.join(__dirname, '..', 'memory', 'ctm-context-client', 'parts', '02-program-lane.js'), 'utf8');
  assert.ok(client.includes('...(options.callerLead === undefined ? {} : { caller_lead: options.callerLead })'));
  assert.ok(client.includes('...(options.externalLeadState === undefined ? {} : { external_lead_state: options.externalLeadState })'));
});

// --- The pick ladder with an ext: caller ------------------------------------------------

function stubPrefsDb(rows = {}) {
  const read = [];
  return {
    read,
    prepare() {
      return {
        get(scopeKey) {
          read.push(scopeKey);
          return Object.prototype.hasOwnProperty.call(rows, scopeKey) ? rows[scopeKey] : undefined;
        },
      };
    },
  };
}

test('an ext: caller whose lookup answers `external` reads default:<agent> and never throws', async () => {
  const EXT_ID = `ext:claude:${CLAUDE_SESSION_ID}`;
  const db = stubPrefsDb();
  const prefs = await readLeadDelegatePrefs({
    db,
    agent: 'claude',
    parentAgentSessionId: EXT_ID,
    lookupParent: async () => ({ parent_ctm_session_id: EXT_ID, parent_resolution: 'external' }),
  });
  assert.equal(prefs.parentResolution, 'external');
  assert.equal(prefs.ctmSessionId, EXT_ID);
  // `session:ext:claude:<id>` is not a legal scope key, so no session row is read; the agent default stands.
  assert.equal(prefs.session, null);
  assert.deepEqual(db.read, ['default:claude'], 'only the agent default is read for an ext: caller');
  assert.ok(store.isValidScopeKey('session:ext:claude:x') === false);

  // A lookup that REJECTS is still the existing refusal -- an ext: caller does not change that path.
  await assert.rejects(
    () => readLeadDelegatePrefs({
      db: stubPrefsDb(), agent: 'claude', parentAgentSessionId: EXT_ID,
      lookupParent: async () => { throw new Error('ctm down'); },
    }),
    (err) => err.code === 'delegate_parent_lookup_unavailable',
  );
});
