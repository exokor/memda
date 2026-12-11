'use strict';

// The session RESOURCE LINK (`memda-session://ctm/<id>/<mode>`) is handed to a MODEL and
// passed back to the MCP server, so it may have been minted by a machine of the other build family: a
// pool may carry both at once, and the open-source export renames every literal (including the scheme
// the emitters write) to its own brand. The READER therefore accepts every family's spelling of the
// scheme; the emitters stay unchanged (this build keeps writing its own).
//
// The other family's scheme is READ FROM THE BRAND TABLE (`packages/shared/brand-family.js`), never spelt here,
// so the same source stays true after the export renames this build's literals: the "other" side then
// is the tools spelling.
//
// Hermetic: the CTM context client is stubbed on the module's own state seam, so nothing is dialled.
//
// Run: node tests/run-hermetic.js tests/session-link-families.test.js
//
// @test-inputs: ../mcp-server/parts/05-format-source.js ../../shared/brand-family.js ../../installer/lib/brand.js

const test = require('node:test');
const assert = require('node:assert/strict');

const mcpServer = require('../mcp-server.js');
const mcpState = require('../mcp-server/state.js');
const { familySpellings } = require('@memda/shared/brand-family');

const SESSION_ID = '00000000-0000-4000-8000-000000000001';
// The two build families' spellings of the scheme, as `URL.protocol` reports it (with the colon):
// THIS build's own first (the export renames this literal into its own brand), then the other.
//
// Only these two, deliberately: the destination brand's rename is many-to-one, so a URL parsed in the
// EXPORT expands its own scheme back to every source position that could have produced it — and some
// of those spellings are not legal URL schemes at all, because a scheme may not carry an underscore
// or an upper-case letter. The reader's `includes` list is unaffected
// (no parser can ever hand it one), but a test that minted URIs from the whole candidate list would
// be asserting about strings no build can emit.
const OWN_SCHEME = 'memda-session:';
const OTHER_SCHEME = familySpellings(OWN_SCHEME).find((scheme) => scheme !== OWN_SCHEME);
const SCHEMES = [OWN_SCHEME, OTHER_SCHEME];

// The task-context RESOURCE LINK (`memda-context://task/<encoded query>`) is handed to a MODEL
// and passed back to the MCP server just like a session link, so it too may have been minted by a
// machine of the other build family. The READER accepts every family's spelling of that scheme; the
// emitters (`mcp-contract/init/01.js`'s uriTemplate) keep writing this build's own.
//
// Derived from the brand table exactly as the session scheme above, never spelt by hand.
const OWN_CONTEXT_SCHEME = 'memda-context:';
const OTHER_CONTEXT_SCHEME = familySpellings(OWN_CONTEXT_SCHEME).find((scheme) => scheme !== OWN_CONTEXT_SCHEME);
const CONTEXT_SCHEMES = [OWN_CONTEXT_SCHEME, OTHER_CONTEXT_SCHEME];
const TASK_QUERY = 'prior attempts and decisions';

let savedClient = null;
const calls = [];

test.before(() => {
  savedClient = mcpState.ctmContextClient;
  mcpState.ctmContextClient = {
    async getSessionContext(args) {
      calls.push(args);
      return { text: `context for ${args.session_id}` };
    },
    async buildContextPack(args) {
      calls.push(args);
      return { text: `pack for ${args.task}` };
    },
  };
});

test.after(() => {
  mcpState.ctmContextClient = savedClient;
});

test('the brand table publishes the other family\'s spelling of the session scheme', () => {
  assert.equal(typeof OTHER_SCHEME, 'string', 'the other family\'s scheme is known');
  assert.notEqual(OTHER_SCHEME, OWN_SCHEME);
  // Both must be legal URL schemes, or no build could mint or parse a link with them.
  for (const scheme of SCHEMES) assert.doesNotThrow(() => new URL(`${scheme}//ctm/${SESSION_ID}`), `${scheme} is a URL scheme`);
});

test('a session link is read under EVERY family\'s scheme', async () => {
  for (const scheme of SCHEMES) {
    calls.length = 0;
    const uri = `${scheme}//ctm/${SESSION_ID}/compact`;
    const resource = await mcpServer.readMcpResource(uri);
    assert.equal(calls.length, 1, `${uri} reaches the context client`);
    assert.equal(calls[0].session_id, SESSION_ID, `${uri}: the session id is read`);
    assert.equal(calls[0].format, 'compact', `${uri}: the mode is read`);
    assert.equal(resource.uri, uri);
    assert.equal(resource.mimeType, 'text/markdown');
    assert.equal(resource.text, `context for ${SESSION_ID}`);
  }
});

test('the default (no mode) and full modes behave the same under either scheme', async () => {
  for (const scheme of SCHEMES) {
    calls.length = 0;
    const resource = await mcpServer.readMcpResource(`${scheme}//ctm/${SESSION_ID}`);
    assert.equal(calls.length, 1, `${scheme}: the bare link is read`);
    assert.equal(calls[0].limit, 0, `${scheme}: the default mode reads the full transcript`);
    assert.equal(resource.mimeType, 'application/json');
  }
});

test('a non-ctm host is still refused, under EVERY family\'s scheme', async () => {
  for (const scheme of SCHEMES) {
    await assert.rejects(
      () => mcpServer.readMcpResource(`${scheme}//not-ctm/${SESSION_ID}`),
      /Unknown resource uri/,
      `${scheme}: only the ctm host names a session`,
    );
  }
});

test('a link with no session id is still refused, under EVERY family\'s scheme', async () => {
  for (const scheme of SCHEMES) {
    await assert.rejects(
      () => mcpServer.readMcpResource(`${scheme}//ctm`),
      /requires a session id/,
      `${scheme}: the session id is required`,
    );
  }
});

test('an unrelated uri is still refused', async () => {
  await assert.rejects(() => mcpServer.readMcpResource('https://example.test/sessions/1'), /Unknown resource uri/);
  await assert.rejects(() => mcpServer.readMcpResource(''), /resource uri is required/);
});

test('the brand table publishes the other family\'s spelling of the task-context scheme', () => {
  assert.equal(typeof OTHER_CONTEXT_SCHEME, 'string', 'the other family\'s scheme is known');
  assert.notEqual(OTHER_CONTEXT_SCHEME, OWN_CONTEXT_SCHEME);
  // Both must be legal URL schemes, or no build could mint or parse a link with them.
  for (const scheme of CONTEXT_SCHEMES) assert.doesNotThrow(() => new URL(`${scheme}//task/${encodeURIComponent(TASK_QUERY)}`), `${scheme} is a URL scheme`);
});

test('a task-context link is read under EVERY family\'s scheme', async () => {
  for (const scheme of CONTEXT_SCHEMES) {
    calls.length = 0;
    const uri = `${scheme}//task/${encodeURIComponent(TASK_QUERY)}`;
    const resource = await mcpServer.readMcpResource(uri);
    assert.equal(calls.length, 1, `${uri} reaches the context client`);
    assert.equal(calls[0].task, TASK_QUERY, `${uri}: the task query is decoded`);
    assert.equal(calls[0].mode, 'compact', `${uri}: the compact mode is requested`);
    assert.equal(resource.uri, uri);
    assert.equal(resource.mimeType, 'text/markdown');
    assert.equal(resource.text, `pack for ${TASK_QUERY}`);
  }
});

test('a non-task host is still refused, under EVERY family\'s scheme', async () => {
  for (const scheme of CONTEXT_SCHEMES) {
    await assert.rejects(
      () => mcpServer.readMcpResource(`${scheme}//not-task/${encodeURIComponent(TASK_QUERY)}`),
      /Unknown resource uri/,
      `${scheme}: only the task host names a task context`,
    );
  }
});

test('a task link with no query is still refused, under EVERY family\'s scheme', async () => {
  for (const scheme of CONTEXT_SCHEMES) {
    await assert.rejects(
      () => mcpServer.readMcpResource(`${scheme}//task`),
      /requires an encoded task query/,
      `${scheme}: the task query is required`,
    );
  }
});

test('the task host under an unrelated scheme is still refused', async () => {
  await assert.rejects(
    () => mcpServer.readMcpResource(`https://task/${encodeURIComponent(TASK_QUERY)}`),
    /Unknown resource uri/,
  );
});
