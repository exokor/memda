'use strict';

// The genericity proof.
//
// The owner's explicit requirement is that the store, the lifecycle and the check be generic across
// scenarios: a scenario is REGISTRATION DATA, never a branch in the core. This file registers a
// synthetic kind (`widget`, aspect `mode`) that exists nowhere in the product, drives the whole
// pipeline through it (set → promoteStated → checkSubject → situationFor focus → lifecycle expiry),
// and then scans the core's own source to prove no v1 kind or aspect name is spelled as a string
// literal inside it.
//
// The first three cases would pass for a hard-coded core only BY COINCIDENCE of the v1 names; the
// source scan is the part that cannot be satisfied by a core that knows its scenarios.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const facts = require('../brain/running-facts');
const { cloneDb } = require('./helpers/temp-brain-db');

const {
  factKey, registerFactSubject, setFact, listFacts, checkSubject, situationFor, touchFocus,
  promoteStated, runFactLifecycle,
} = facts;

const HOUR = 3600 * 1000;
const BASE = Date.parse('2026-11-20T12:00:00.000Z');

// The synthetic subject: one id, one aspect. Nothing about this name exists in the product.
const WIDGET_ID = 'widget-a';

function registerWidget() {
  registerFactSubject({
    kind: 'widget',
    resolve: async (name) => (name === WIDGET_ID || name === 'Widget' || name === 'wid-a'
      ? { id: WIDGET_ID, display: 'Widget', aliases: ['wid-a'] }
      : null),
    names: async () => [{ id: WIDGET_ID, display: 'Widget', aliases: ['wid-a'] }],
    // Deliberately empty: focus here comes from an explicit `touchFocus` record.
    touch: async () => [],
    aspects: {
      mode: { states: ['on', 'off', 'unknown'], blockingStates: ['off'], delivery: 'focus' },
    },
  });
}

/** Strip comments (keeping string contents) so the scan below looks at code, not prose. */
function stripComments(src) {
  let out = '';
  let i = 0;
  let mode = null; // null | 'line' | 'block' | 'sq' | 'dq' | 'tpl'
  while (i < src.length) {
    const c = src[i];
    const d = src[i + 1];
    if (mode === 'line') {
      if (c === '\n') { mode = null; out += c; }
      i += 1;
      continue;
    }
    if (mode === 'block') {
      if (c === '*' && d === '/') { mode = null; i += 2; } else { if (c === '\n') out += c; i += 1; }
      continue;
    }
    if (mode === 'sq' || mode === 'dq' || mode === 'tpl') {
      out += c;
      i += 1;
      if (c === '\\') { out += src[i] || ''; i += 1; continue; }
      if ((mode === 'sq' && c === "'") || (mode === 'dq' && c === '"') || (mode === 'tpl' && c === '`')) mode = null;
      continue;
    }
    if (c === '/' && d === '/') { mode = 'line'; i += 2; continue; }
    if (c === '/' && d === '*') { mode = 'block'; i += 2; continue; }
    if (c === "'") { mode = 'sq'; out += c; i += 1; continue; }
    if (c === '"') { mode = 'dq'; out += c; i += 1; continue; }
    if (c === '`') { mode = 'tpl'; out += c; i += 1; continue; }
    out += c;
    i += 1;
  }
  return out;
}

let tmpDir = null;
let db = null;
process.once('exit', () => {
  if (tmpDir) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: a temp fixture dir */ }
  }
});

describe('genericity (a kind the core has never seen)', () => {
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-running-facts-generic-'));
    db = cloneDb(tmpDir);
    facts._resetFactRegistryForTest();
    registerWidget();
  });

  after(() => {
    try { if (db) db.close(); } catch { /* expected: the fixture handle may already be closed */ }
    facts._resetFactRegistryForTest();
  });

  let seq = 0;
  const ctx = (now = BASE) => ({ callerSessionId: `sess-w${seq += 1}`, now });
  const write = (state, extra = {}) => setFact(ctx(), {
    subject: { kind: 'widget', name: 'Widget' },
    aspect: 'mode',
    state,
    origin: 'stated',
    owner_words: `the widget is ${state}`,
    ...extra,
  });

  it('set → promoteStated → checkSubject blocks on `off` and clears on `on`', async () => {
    const off = await write('off');
    assert.equal(off.ok, true, JSON.stringify(off));
    assert.equal(off.lifecycle, 'pending_proof', 'a stated fact waits for proof');
    assert.equal(listFacts().find((f) => f.id === off.id).key, factKey('widget', WIDGET_ID, 'mode'));

    // Pending proof is not yet active, so it does not block.
    assert.equal((await checkSubject({ kind: 'widget', name: 'Widget', aspect: 'mode', now: BASE })).blocking, false);

    const promoted = await promoteStated(off.id);
    assert.equal(promoted.lifecycle, 'active');
    const blockingOff = await checkSubject({ kind: 'widget', id: WIDGET_ID, aspect: 'mode', now: BASE });
    assert.equal(blockingOff.blocking, true, 'a stated, active fact in a blocking state blocks');
    assert.equal(blockingOff.fact.state, 'off');

    // A new state supersedes revision 1 and is not a blocking state.
    const on = await write('on');
    assert.equal(on.revision, 2);
    assert.equal((await promoteStated(on.id)).lifecycle, 'active');
    const blockingOn = await checkSubject({ kind: 'widget', name: 'Widget', aspect: 'mode', now: BASE });
    assert.equal(blockingOn.blocking, false);
    assert.equal(blockingOn.fact.state, 'on');

    // The superseded revision is history, never listed by default.
    const history = listFacts({ includeHistory: true }).find((f) => f.id === off.id);
    assert.equal(history.lifecycle, 'superseded');
    assert.equal(listFacts().some((f) => f.id === off.id), false);
  });

  it('situationFor delivers the fact only to a session that touched it', async () => {
    const written = await write('on');
    assert.equal(written.ok, true);

    const untouched = await situationFor({ callerSessionId: 'sess-w-untouched', now: BASE, prompt: 'nothing of interest' });
    assert.equal(untouched.facts.some((f) => f.subject.kind === 'widget'), false, 'an untouching session sees nothing');

    touchFocus('sess-w-touch', { kind: 'widget', id: WIDGET_ID }, BASE);
    const touched = await situationFor({ callerSessionId: 'sess-w-touch', now: BASE, prompt: 'nothing of interest' });
    assert.ok(touched.facts.some((f) => f.subject.kind === 'widget' && f.subject.id === WIDGET_ID));
    assert.ok(touched.focus.some((f) => f.kind === 'widget' && f.id === WIDGET_ID));
    // Data only: rendering is out of scope here.
    assert.equal(typeof touched.facts[0], 'object');
  });

  it('the lifecycle expires a widget fact with no adapter registered', async () => {
    const written = await setFact({ callerSessionId: 'sess-w-expire', now: BASE - 100 * HOUR }, {
      subject: { kind: 'widget', name: 'Widget' }, aspect: 'mode', state: 'off',
      origin: 'reported', evidence: [{ kind: 'tool_result', ref: 'tool-1' }],
    });
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.ok(listFacts().some((f) => f.id === written.id));

    const result = await runFactLifecycle({ now: BASE });
    assert.equal(result.reviewed >= 1, true);
    assert.equal(result.expired >= 1, true);
    assert.equal(listFacts().some((f) => f.id === written.id), false);
    assert.equal(listFacts({ includeHistory: true }).find((f) => f.id === written.id).lifecycle, 'expired');
  });

  it('the core files spell no v1 kind or aspect name as a string literal', () => {
    // A source scan of the store, the lifecycle, the tool module and the briefing renderer.
    // Every one of them reads kind/aspect/state as DATA, so none may name a v1 scenario.
    const CORE_FILES = [
      'brain/running-facts.js',
      'memory/fact-tool.js',
      'context/agent-memory-briefing.js',
    ];
    const V1_NAMES = [
      'machine', 'route', 'repository', 'branch', 'service', 'owner', 'scope',
      'availability', 'change_window', 'directive',
    ];
    // The two CONSUMER files joined the scan — the hub seam
    // (memory/hub-bridge-client.js) and the box-context builder (mcp-protocol-contract.js) read
    // kind/aspect/state as DATA too, exactly like the core. The seam's OWN subject arguments
    // (`SEAM_KIND = 'machine'`, `SEAM_ASPECT = 'availability'`) are the deliberate exception:
    // those two names are spelled in the seam itself, so they are excluded for these files only. Every
    // other v1 KIND/ASPECT name, and every v1 STATE name, must be absent from both.
    const CONSUMER_FILES = ['memory/hub-bridge-client.js', 'mcp-protocol-contract.js'];
    const V1_STATES = [
      'up', 'degraded', 'throttled', 'down', 'unknown', 'open', 'frozen',
      'available', 'limited', 'away', 'active',
    ];
    const scanNames = (rel, names) => {
      const source = stripComments(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8'));
      for (const name of names) {
        const quoted = new RegExp(`['"\`]${name}['"\`]`);
        assert.equal(quoted.test(source), false,
          `${rel} must not know the v1 name ${name}: a scenario is registration data`);
      }
    };
    for (const rel of CORE_FILES) {
      scanNames(rel, V1_NAMES);
      // The scan is not vacuous: the fixture's own kind IS absent from the core's source too.
      const source = stripComments(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8'));
      assert.equal(new RegExp('[\'"`]widget[\'"`]').test(source), false);
    }
    for (const rel of CONSUMER_FILES) {
      scanNames(rel, [...V1_NAMES.filter((name) => name !== 'machine' && name !== 'availability'), ...V1_STATES]);
    }
  });

  it('a touching session is BRIEFED with the widget fact through the generic renderer', async () => {
    const { format, SITUATION_HEADER } = require('../context/agent-memory-briefing');
    const written = await write('on');
    assert.equal(written.ok, true, JSON.stringify(written));
    await promoteStated(written.id);

    const session = `sess-${seq += 1}`;
    touchFocus(session, { kind: 'widget', id: WIDGET_ID }, BASE);
    const situation = await situationFor({ callerSessionId: session, now: BASE, prompt: 'nothing of interest' });
    assert.ok(situation.facts.some((f) => f.subject.kind === 'widget'));

    const brief = format({ notes: [], budget: 1800, situation });
    assert.equal(brief.text.includes(SITUATION_HEADER), true, brief.text);
    assert.equal(brief.text.includes('Widget'), true, brief.text);
    assert.equal(brief.text.includes('(widget · mode)'), true, 'the line is generated from the DATA');
    assert.equal(brief.included_ids.includes(written.id), true, 'the fact id joins included_ids');
  });
});
