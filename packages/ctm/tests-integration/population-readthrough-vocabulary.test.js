'use strict';

// The CTM half of the vocabulary extension — the two new closed operations (`agent_memory.recall`,
// `agent_memory.read`) and the three new read-only basic tools (`memda_diary_read`,
// `memda_writing_pack`, `get_brief`).
//
// CTM is the SOLE remote credential holder and router: it validates the wire envelope against the
// CLOSED vocabulary before anything leaves the machine, forwards `{v, operation, payload}` verbatim,
// and never re-derives the caller's scope (the box resolved it; the payload is the explicit
// projection). This file pins that vocabulary on BOTH ends — CTM's own validator and the home
// dispatcher's — and pins that the two MIRRORED lists in the two projects are the same list in the
// same order, read straight out of the two source files.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');

const readthrough = require('../lib/population-readthrough');

// The Memda project directory comes from the repo layout, never a spelled-out literal.
// The repo root is the CTM project directory's parent at the layout's own depth (one level in the
// tools repo, two in an export's packages/ layout), never a fixed count of `..`.
const CTM_DIR = path.join(__dirname, '..');
const REPO_ROOT = path.resolve(CTM_DIR, ...projectDirs().ctm.split('/').map(() => '..'));
const MEMDA_DIR = path.join(REPO_ROOT, projectDirs()[NAME_TO_PROJECT.get('@memda/agent')]);

const CTM_SOURCE = path.join(__dirname, '..', 'lib', 'population-readthrough.js');
const MEMDA_SOURCE = path.join(MEMDA_DIR, 'lib', 'population-readthrough.js');
const HOME_SOURCE = path.join(MEMDA_DIR, 'memory', 'population-storage-reads.js');

// Comments are stripped before extraction so a comment that happens to contain a comma or an
// apostrophe can never be mistaken for an entry.
const commentLines = /^\s*\/\/.*$/gm;

/** The literal entries of `const <name> = Object.freeze([...])` in a source file. */
function listLiteral(source, name) {
  const match = source.match(new RegExp(`const ${name} = Object\\.freeze\\(\\[([\\s\\S]*?)\\]\\)`));
  assert.ok(match, `${name} is declared in the source`);
  return match[1]
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("'"))
    .map((entry) => entry.replace(/^'/, '').replace(/'$/, ''));
}

/** The allowlist literal of one operation's PAYLOAD_KEYS entry. */
function payloadKeysLiteral(source, operation) {
  const escaped = operation.replace(/\./g, '\\.');
  const match = source.match(new RegExp(`'${escaped}': Object\\.freeze\\(\\[([^\\]]*)\\]\\)`));
  assert.ok(match, `PAYLOAD_KEYS['${operation}'] is declared in the source`);
  return match[1]
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("'"))
    .map((entry) => entry.replace(/^'/, '').replace(/'$/, ''));
}

function yes(body) {
  const result = readthrough.validateRequest(body);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

function no(body, code) {
  const result = readthrough.validateRequest(body);
  assert.equal(result.ok, false, `expected ${code}, got ${JSON.stringify(result)}`);
  assert.equal(result.body.code, code);
  assert.equal(result.status, code === 'population_read_request_too_large' ? 413 : 400);
  return result;
}

const recallPayload = Object.freeze({ query: 'which indentation style do I prefer', limit: 5, session_id: 'ctm-session-vocab-a', repository_id: '/repo/vocab/a', allow_global: true });
const readPayload = Object.freeze({ id: 'note-vocab-1', session_id: 'ctm-session-vocab-a', repository_id: null, allow_global: true });

test('the two MIRRORED lists are the same list, in the same order, in both projects', () => {
  const ctm = fs.readFileSync(CTM_SOURCE, 'utf8').replace(commentLines, '');
  const memda = fs.readFileSync(MEMDA_SOURCE, 'utf8').replace(commentLines, '');
  for (const name of ['POPULATION_READ_OPERATIONS', 'REMOTE_BASIC_TOOLS', 'BRAIN_READ_METHODS', 'API_READ_OPERATIONS']) {
    const fromCtm = listLiteral(ctm, name);
    assert.deepEqual(listLiteral(memda, name), fromCtm, `${name} is identical in both files (and in this order)`);
    // …and the runtime export agrees with the source text, so a require() cache can never hide drift.
    assert.deepEqual([...readthrough[name]], fromCtm, `${name} exports exactly what the source declares`);
  }
  const operations = listLiteral(ctm, 'POPULATION_READ_OPERATIONS');
  assert.deepEqual(operations.slice(-2), ['agent_memory.recall', 'agent_memory.read'], 'appends the two recall/read operations');
  const tools = listLiteral(ctm, 'REMOTE_BASIC_TOOLS');
  assert.deepEqual(tools.slice(-3), ['memda_diary_read', 'memda_writing_pack', 'get_brief'], 'appends the three read-only surfaces');
  // The three new tools are READ-ONLY surfaces; no writer, hub tool or method ever joined the list.
  for (const forbidden of ['memda_memory_record', 'memda_diary_write', 'memda_writing_record', 'remember', 'ask_memda', 'hub_exec', 'hub_mcp_call']) {
    assert.equal(tools.includes(forbidden), false, `${forbidden} is not a read-through tool`);
  }
});

test('the recall/read allowlists are exact, and the CTM validator refuses everything outside them', () => {
  yes({ v: 1, operation: 'agent_memory.recall', payload: recallPayload });
  yes({ v: 1, operation: 'agent_memory.read', payload: readPayload });

  // A minimal payload is legitimate (the home applies its own defaults), but the session id never is.
  yes({ v: 1, operation: 'agent_memory.recall', payload: { query: 'q', session_id: 'ctm-session-vocab-a' } });
  no({ v: 1, operation: 'agent_memory.recall', payload: { query: 'q' } }, 'population_read_payload_invalid');
  no({ v: 1, operation: 'agent_memory.recall', payload: { query: 'q', session_id: 7 } }, 'population_read_payload_invalid');
  no({ v: 1, operation: 'agent_memory.recall', payload: { query: 'q', session_id: 's', repository_id: 7 } }, 'population_read_payload_invalid');
  no({ v: 1, operation: 'agent_memory.recall', payload: { query: 'q', session_id: 's', allow_global: 'yes' } }, 'population_read_payload_invalid');
  no({ v: 1, operation: 'agent_memory.read', payload: { session_id: 's' } }, 'population_read_payload_invalid');

  // The portable repository identity is the one payload value whose SHAPE is part of
  // the contract. Absent/null is the ordinary "this box has no portable registration"; anything that is
  // not `memory-repository:v1:<64 lowercase hex>` is refused HERE, before any network round trip.
  const PORTABLE = `memory-repository:v1:${'a'.repeat(64)}`;
  yes({ v: 1, operation: 'agent_memory.recall', payload: { ...recallPayload, memory_repository_id: PORTABLE } });
  yes({ v: 1, operation: 'agent_memory.recall', payload: { ...recallPayload, memory_repository_id: null } });
  for (const bad of ['', `memory-repository:v1:${'a'.repeat(63)}`, `memory-repository:v1:${'A'.repeat(64)}`,
    `repo:v1:${'a'.repeat(64)}`, 42, '/repo/vocab/a']) {
    no({ v: 1, operation: 'agent_memory.recall', payload: { ...recallPayload, memory_repository_id: bad } },
      'population_read_payload_invalid');
  }
  // …and it is a RECALL field only: the key is refused outright on the read operation.
  no({ v: 1, operation: 'agent_memory.read', payload: { ...readPayload, memory_repository_id: PORTABLE } },
    'population_read_forbidden_field');

  // An UNKNOWN payload key is refused: only the projected fields may ride (no `native_memory`, no
  // `plugins`, no extra search option).
  no({ v: 1, operation: 'agent_memory.recall', payload: { ...recallPayload, native_memory: { path: '/x' } } }, 'population_read_forbidden_field');
  no({ v: 1, operation: 'agent_memory.read', payload: { ...readPayload, extra: 1 } }, 'population_read_forbidden_field');
  // …and a FORBIDDEN key — at the payload's top level or nested inside a value — is refused too. The
  // names a caller would reach for to widen their reach (`scope`, `owner`, `session`, `principal`) are
  // deliberately absent from the allowlists.
  for (const key of ['scope', 'owner', 'session', 'principal', 'bypass', 'write']) {
    no({ v: 1, operation: 'agent_memory.recall', payload: { ...recallPayload, [key]: 'x' } }, 'population_read_forbidden_field');
  }
  no({ v: 1, operation: 'agent_memory.recall', payload: { query: { owner: true }, session_id: 's' } }, 'population_read_forbidden_field');
  no({ v: 1, operation: 'agent_memory.read', payload: { ...readPayload, id: { operation: 'read' } } }, 'population_read_forbidden_field');

  // The envelope itself stays the same five keys, and an actor/home/instance claim is still refused.
  for (const field of ['actor', 'home', 'instanceId', 'method', 'url', 'token']) {
    no({ v: 1, operation: 'agent_memory.recall', payload: recallPayload, [field]: 'x' }, 'population_read_forbidden_field');
  }
  no({ v: 1, operation: 'agent_memory.recall', payload: recallPayload, v: 2 }, 'population_read_unsupported_version');
  no({ v: 1, operation: 'agent_memory.recall' }, 'population_read_payload_invalid');
});

test('the three new tools validate as basic.tool, and the tool allowlist still refuses everything else', () => {
  for (const name of ['memda_diary_read', 'memda_writing_pack', 'get_brief']) {
    const result = yes({ v: 1, operation: 'basic.tool', payload: { name, args: { limit: 5 } } });
    assert.equal(result.payload.name, name);
  }
  for (const name of ['memda_diary_write', 'memda_writing_record', 'memda_memory_record', 'remember', 'ask_memda', 'hub_exec', 'memda_lookup_context']) {
    no({ v: 1, operation: 'basic.tool', payload: { name, args: {} } }, 'population_read_tool_not_allowed');
  }
  // A basic tool's args are still a closed object: no positional/array dispatch rides in behind them.
  no({ v: 1, operation: 'basic.tool', payload: { name: 'get_brief', args: [] } }, 'population_read_payload_invalid');
  no({ v: 1, operation: 'basic.tool', payload: { name: 'get_brief', args: { method: 'x' } } }, 'population_read_forbidden_field');
});

test('an oversize body is still refused before any network round trip', () => {
  no({ v: 1, operation: 'agent_memory.recall', payload: { query: 'x'.repeat(70 * 1024), session_id: 's' } }, 'population_read_request_too_large');
  no({ v: 1, operation: 'memory.search', payload: { query: 'y'.repeat(70 * 1024) } }, 'population_read_request_too_large');
});

test('the HOME dispatcher mirrors the same vocabulary: same operations, same tool set, same exact payload keys', () => {
  const home = fs.readFileSync(HOME_SOURCE, 'utf8').replace(commentLines, '');
  for (const operation of ['agent_memory.recall', 'agent_memory.read']) {
    const fromCtm = payloadKeysLiteral(fs.readFileSync(CTM_SOURCE, 'utf8').replace(commentLines, ''), operation);
    assert.deepEqual(payloadKeysLiteral(home, operation), fromCtm, `PAYLOAD_KEYS['${operation}'] is the same projection on both ends`);
  }
  // The home dispatcher's own validateRequest behaviour for these operations is exercised by the
  // Memda test (it loads the module statically); this CTM test only proves the vocabularies match.
});
