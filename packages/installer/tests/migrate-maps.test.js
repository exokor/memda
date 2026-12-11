'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The migrator's value maps (packages/installer/lib/migrate/maps.js). In tools brand.js CURRENT equals LEGACY,
// so every map is the identity; the export renames CURRENT, so these tests inject the
// export's values through createMaps({ current }) and prove the memda -> memda map without an export
// run. The legacy fixtures this file feeds the maps keep their spelling on purpose (the block below is
// held through the export's rename): a bare literal would be renamed to the current brand and the map
// would be compared against itself.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const maps = require('../lib/migrate/maps');
const { CURRENT: REAL_CURRENT, LEGACY: REAL_LEGACY } = require('../lib/brand');

// brand.js CURRENT as the oss export rewrites it: Memda x5, MEMDA x3, memda x4, positionally
// aligned with LEGACY.spellings.
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

// export: keep-begin
// The legacy fixtures these maps must still read, every one BUILT from brand.js LEGACY so this file
// spells no legacy brand itself. Held through the export's rename, and every assertion below proves
// the legacy -> current direction in both trees: a bare literal would be renamed to the current
// brand and the map would be compared against itself.
//
// Spellings are used positionally: `S[0]` the capitalised-dash form, `S[7]` the all-caps bare form,
// `S[8]` the lower dashed form, `S[9]` the lower underscore form, `S[11]` the lower bare form. The
// legacy home dir, identity prefix, mcp server name, session-agent kinds and mcp tool names come from
// LEGACY too, so no fixture below re-spells the old brand.
const S = REAL_LEGACY.spellings;
const HOME = REAL_LEGACY.homeDirName;
const MCP_GET_SESSION = REAL_LEGACY.mcpToolNames.find((name) => name.endsWith('get_session'));
const L = Object.freeze({
  coding: REAL_LEGACY.sessionAgentKinds[0],
  chat: REAL_LEGACY.sessionAgentKinds[3],
  provider: `${S[8]}.provider`,
  draft: `${S[11]}_draft_1`,
  mcp: `mcp__${REAL_LEGACY.mcpServerName}__x`,
  // The qualified mcp-tokens form under the server-name normalization a client may apply
  // (`mcp__<underscore spelling>__...`): the hyphen spelling and the `[^A-Za-z0-9_]` -> `_` spelling,
  // a listed tool and an unlisted one, a bare normalized server name, and the normalized form inside
  // a URL run.
  mcpServer: REAL_LEGACY.mcpServerName,
  mcpQualified: `mcp__${REAL_LEGACY.mcpServerName}__${MCP_GET_SESSION}`,
  mcpNormalized: `mcp__${S[9]}__${MCP_GET_SESSION}`,
  mcpNormalizedUnlisted: `mcp__${S[9]}__search_memories`,
  mcpBareServer: S[9],
  mcpNormalizedUrl: `https://example.com/docs/mcp__${S[9]}__${MCP_GET_SESSION}`,
  port: `${S[7]}_PORT`,
  url: `${S[11]}_url`,
  box: `${S[11]}-box-ad9210`,
  hub: `${S[11]}-hub-ab12`,
  alicePath: `/Users/example-alice/${HOME}/data/w.md`,
  tildePath: `~/${HOME}/data/w.md`,
  alice2Path: `/Users/example-alice/${HOME}2/x`,
  carolPath: `/Users/example-carol/${HOME}/x`,
  json: `{"cwd":"/Users/example-alice/${HOME}/x","a":[{"source":"${S[11]}-diary"}]}`,
  jsonText: `{\n  "cwd": "/Users/example-carol/${HOME}/x",\n  "source": "${S[11]}-oss"\n}\n`,
});
// export: keep-end

// The current (Memda) side of the same fixtures: what the export's pair maps them to.
const C = Object.freeze({
  coding: 'memda-coding',
  chat: 'memda-chat',
  provider: 'memda.provider',
  draft: 'memda_draft_1',
  mcp: 'mcp__memda__x',
  // The current side of the qualified fixtures above: the server keeps the WRITTEN normalization, so
  // both spellings map to the current server name (here already `[A-Za-z0-9_]`-clean, so identical).
  mcpQualified: 'mcp__memda__memda_get_session',
  mcpNormalized: 'mcp__memda__memda_get_session',
  mcpNormalizedUnlisted: 'mcp__memda__search_memories',
  port: 'MEMDA_PORT',
  url: 'memda_url',
  box: 'memda-box-ad9210',
  hub: 'memda-hub-ab12',
  alicePath: '/Users/example-bob/.memda/data/w.md',
  tildePath: '~/.memda/data/w.md',
  json: '{"cwd":"/Users/example-bob/.memda/x","a":[{"source":"memda-diary"}]}',
});

const m = maps.createMaps({ current: EXPORT_CURRENT, fromHome: '/Users/example-alice', toHome: '/Users/example-bob' });

// True in tools, where the real brand.js pair is the identity; false in the oss export, where
// CURRENT is renamed to Memda and the same call is the memda -> memda map.
const SAME_BRAND = REAL_CURRENT.homeDirName === REAL_LEGACY.homeDirName;

test('in tools (real brand.js) every map is the identity', () => {
  // The module-level maps use the real brand.js pair: the identity in tools, memda -> memda in the
  // export. Assert what this tree's brand.js actually is, not the tools answer.
  const real = (legacy, current) => (SAME_BRAND ? legacy : current);
  const cases = [
    [L.coding, C.coding],
    [L.chat, C.chat],
    [L.port, C.port],
    [L.url, C.url],
    [L.mcp, C.mcp],
  ];
  for (const [input, mapped] of cases) {
    const want = real(input, mapped);
    assert.equal(maps.mapValue(input), want, input);
    assert.equal(maps.mapName(input), want, input);
  }
  assert.equal(maps.mapIdentity(L.box), real(L.box, C.box));
  const samePath = maps.makePathMap({ fromHome: '/Users/example-alice', toHome: '/Users/example-alice' });
  assert.equal(samePath(L.alicePath), real(L.alicePath, '/Users/example-alice/.memda/data/w.md'));
});

test('mapValue renames as the export does, holding KEEP values', () => {
  const cases = [
    [L.coding, C.coding],
    [L.chat, C.chat],
    [L.provider, C.provider],
    [L.draft, C.draft],
    [L.mcp, C.mcp],
    [L.port, C.port],
    [L.url, C.url],
    ['wallet', 'wallet'],
    ['memda-oss', 'memda-oss'],
    // The hosted telemetry host: the export's hostMap rewrites it, so migrated data must not keep
    // the legacy spelling (KEEP no longer holds it). A reserved `.invalid` host (RFC 2606) stands in
    // for the real one, so no routable literal appears in this exported file.
    ['https://telemetry.example.invalid/x', 'https://telemetry.example.invalid/x'],
  ];
  for (const [input, want] of cases) {
    assert.equal(m.mapValue(input), want, input);
    assert.equal(m.mapName(input), want, input);
  }
  assert.equal(m.mapValue(''), '');
  assert.equal(m.mapValue(null), null);
});

test('mapPath maps <fromHome>/<legacy home> and ~/<legacy home>, segment-bounded', () => {
  assert.equal(m.mapPath(L.alicePath), C.alicePath);
  assert.equal(m.mapPath(L.tildePath), C.tildePath);
  assert.equal(m.mapPath('~/.memda-oss/x'), '~/.memda-oss/x');
  assert.equal(m.mapPath(L.alice2Path), L.alice2Path);
  assert.equal(m.mapPath(L.carolPath), L.carolPath);
});

test('mapIdentity moves the legacy prefix at a token start', () => {
  assert.equal(m.mapIdentity(`{"${L.box}":3}`), `{"${C.box}":3}`);
  assert.equal(m.mapIdentity(`${L.hub},${L.box}`), `${C.hub},${C.box}`);
  assert.equal(m.mapIdentity(`a${L.box}`), `a${L.box}`);
});

test('makeJsonMap edits only the selected leaves, in key order', () => {
  const json = m.makeJsonMap({ '$.cwd': 'path', '$..source': 'tag' });
  assert.equal(json(L.json), C.json);
});

test('unchanged JSON is returned as the identical string', () => {
  const json = m.makeJsonMap({ '$.cwd': 'path', '$..source': 'tag' });
  const text = L.jsonText;
  assert.equal(json(text), text);
  assert.equal(json('not json at all'), 'not json at all');
});

test('hasLegacyBrand ignores KEEP matches and reports a real brand cell', () => {
  assert.equal(m.hasLegacyBrand(L.coding), true);
  assert.equal(m.hasLegacyBrand('wallet'), false);
  assert.equal(m.hasLegacyBrand('memda-oss'), false);
  assert.equal(m.hasLegacyBrand('plain'), false);
});

// ---------------------------------------------------------------------------------------------
// `--path-alias <old>=<new>`.
//
// A rehearsal runs on a COPY of a real home whose cells still hold absolute paths under the ORIGINAL
// home. The alias feeds the brand home map its own input, so the chain ends at the new home's current
// brand dir; without the alias the migrated copy would keep paths into the real home.
// ---------------------------------------------------------------------------------------------

// export: keep-begin
// The original home and the copy a rehearsal reads (both legacy-spelled, so held through the export).
const REHEARSAL = Object.freeze({
  originalRoot: `/Users/example-alice/${HOME}`,
  copyHome: '/tmp/rehearse/alice',
  copyRoot: `/tmp/rehearse/alice/${HOME}`,
  newHome: '/tmp/rehearse/bob',
});
// export: keep-end

// The alias that makes the copy's cells (which still name the original home) reach the copy's own
// brand home map: <original home>/.memda -> <copy home>/.memda.
const ALIAS = Object.freeze({ from: REHEARSAL.originalRoot, to: REHEARSAL.copyRoot });
const withAlias = maps.createMaps({ current: EXPORT_CURRENT, fromHome: REHEARSAL.copyHome, toHome: REHEARSAL.newHome, pathAliases: [ALIAS] });

test('an alias chains into the brand home map and ends in the new home', () => {
  assert.equal(withAlias.mapPath(`${REHEARSAL.originalRoot}/data/w.md`), `${REHEARSAL.newHome}/.memda/data/w.md`);
  // The same chain through a json path leaf (the `path` leaf class of the manifest's json columns).
  const json = withAlias.makeJsonMap({ '$.cwd': 'path' });
  assert.equal(json(JSON.stringify({ cwd: `${REHEARSAL.originalRoot}/x` })), JSON.stringify({ cwd: `${REHEARSAL.newHome}/.memda/x` }));
  // A path that does not start with the alias is only brand-mapped (the copy's own paths).
  assert.equal(withAlias.mapPath(`${REHEARSAL.copyRoot}/data/w.md`), `${REHEARSAL.newHome}/.memda/data/w.md`);
  // `~/` is not aliased by a directory alias (it is the brand map's own pair).
  assert.equal(withAlias.mapPath('~/.memda/data/w.md'), '~/.memda/data/w.md');
});

test('a non-boundary prefix is not rewritten', () => {
  // `.memda-oss` and `.memda2` are different directories: the alias matches at a path boundary only,
  // exactly as pathRe does today.
  assert.equal(withAlias.mapPath(`${REHEARSAL.originalRoot}-oss/data/w.md`), `${REHEARSAL.originalRoot}-oss/data/w.md`);
  assert.equal(withAlias.mapPath(`${REHEARSAL.originalRoot}2/data/w.md`), `${REHEARSAL.originalRoot}2/data/w.md`);
  // The charset boundary: a letter, digit, dot, underscore or dash right after the prefix is not one.
  assert.equal(withAlias.mapPath(`${REHEARSAL.originalRoot}_x/y`), `${REHEARSAL.originalRoot}_x/y`);
  assert.equal(withAlias.mapPath(`${REHEARSAL.originalRoot}.bak`), `${REHEARSAL.originalRoot}.bak`);
  // A real boundary: the end of the text, `/`, or any other character.
  assert.equal(withAlias.mapPath(REHEARSAL.originalRoot), `${REHEARSAL.newHome}/.memda`);
  assert.equal(withAlias.mapPath(`${REHEARSAL.originalRoot}:x`), `${REHEARSAL.newHome}/.memda:x`);
});

test('the longest `from` wins, whatever order the aliases were given in', () => {
  const aliases = [{ from: '/Users/example-alice', to: '/tmp/elsewhere' }, ALIAS];
  const m2 = maps.createMaps({ current: EXPORT_CURRENT, fromHome: REHEARSAL.copyHome, toHome: REHEARSAL.newHome, pathAliases: aliases });
  // The `.memda` alias is the longer one, so it runs first and the `/Users/example-alice` alias never sees the
  // segment; the shorter-first order would leave `/tmp/elsewhere/.memda/data/w.md`.
  assert.equal(m2.mapPath(`${REHEARSAL.originalRoot}/data/w.md`), `${REHEARSAL.newHome}/.memda/data/w.md`);
  // A path only the shorter alias covers still matches it.
  assert.equal(m2.mapPath('/Users/example-alice/notes/w.md'), '/tmp/elsewhere/notes/w.md');
});

test('the alias stage is counted on mapPath and never counted by the brand map', () => {
  withAlias.resetAliasRewrites();
  assert.equal(withAlias.aliasRewrites(), 0);
  withAlias.mapPath(`${REHEARSAL.originalRoot}/data/w.md`);
  assert.equal(withAlias.aliasRewrites(), 1, 'one string the alias stage rewrote');
  withAlias.mapPath(`${REHEARSAL.copyRoot}/data/w.md`);
  assert.equal(withAlias.aliasRewrites(), 1, 'the brand map alone is not an alias rewrite');
  withAlias.mapPath(null);
  assert.equal(withAlias.aliasRewrites(), 1);
  withAlias.resetAliasRewrites();
  assert.equal(withAlias.aliasRewrites(), 0);
  // Without aliases the counter has nothing to report.
  assert.equal(maps.createMaps({ fromHome: '/a', toHome: '/b' }).aliasRewrites(), 0);
});

test('mapBrandPath is the brand home pairs alone: an alias cannot move the target root', () => {
  const srcRoot = `${REHEARSAL.copyRoot}`;
  assert.equal(withAlias.mapBrandPath(srcRoot), `${REHEARSAL.newHome}/.memda`);
  const odd = maps.createMaps({ current: EXPORT_CURRENT, fromHome: REHEARSAL.copyHome, toHome: REHEARSAL.newHome, pathAliases: [{ from: REHEARSAL.copyRoot, to: '/tmp/decoy' }] });
  assert.equal(odd.mapPath(srcRoot), '/tmp/decoy', 'the alias map does rewrite the root');
  assert.equal(odd.mapBrandPath(srcRoot), `${REHEARSAL.newHome}/.memda`, 'the brand map does not');
});

test('a malformed alias is reported, never half-applied', () => {
  assert.deepEqual(maps.normalizePathAliases(undefined), { ok: true, aliases: [] });
  assert.deepEqual(maps.normalizePathAliases([`${REHEARSAL.originalRoot}=${REHEARSAL.copyRoot}`]).aliases, [ALIAS]);
  assert.deepEqual(maps.normalizePathAliases([ALIAS]).aliases, [ALIAS], 'an already-parsed pair is accepted');
  // a trailing slash is not part of the prefix
  assert.deepEqual(maps.parsePathAlias(`${REHEARSAL.originalRoot}/=${REHEARSAL.copyRoot}/`).alias, ALIAS);
  for (const bad of ['nope', '=/x', '/x=', 'relative=/x', '/x=relative', '~/.memda=/x', '/=/x']) {
    const parsed = maps.parsePathAlias(bad);
    assert.equal(parsed.ok, false, bad);
    assert.match(parsed.reason, /--path-alias/, bad);
  }
  assert.equal(maps.normalizePathAliases([ALIAS, 'nope']).ok, false, 'one bad pair fails the whole list');
  assert.equal(maps.normalizePathAliases('nope').ok, false);
  assert.equal(maps.normalizePathAliases([null]).ok, false);
  assert.equal(maps.normalizePathAliases([42]).ok, false);
});

// The qualified form under a name-normalizing client: the server part matches the legacy
// server name AND that name with every character outside [A-Za-z0-9_] replaced by `_`, is rewritten
// to the current server name in the SAME written normalization, and the tool part is renamed only
// when it is a listed name. `m` injects the export's current brand, so both spellings prove the
// legacy -> current direction.
const ZERO_MCP_TOKENS = {
  rewritten: { qualified: 0, bare: 0 },
  unrewritten: { partial: 0, 'url-or-path': 0, 'bare-server-name': 0 },
};

test('the hyphen qualified form is rewritten (unchanged behaviour)', () => {
  assert.equal(m.mapMcpTokens(L.mcpQualified), C.mcpQualified);
  assert.deepEqual(m.mcpTokenCounts(L.mcpQualified), {
    rewritten: { qualified: 1, bare: 0 },
    unrewritten: { partial: 0, 'url-or-path': 0, 'bare-server-name': 0 },
  });
});

test('the normalized qualified form is rewritten and counted as qualified', () => {
  assert.equal(m.mapMcpTokens(L.mcpNormalized), C.mcpNormalized);
  assert.deepEqual(m.mcpTokenCounts(L.mcpNormalized), {
    rewritten: { qualified: 1, bare: 0 },
    unrewritten: { partial: 0, 'url-or-path': 0, 'bare-server-name': 0 },
  });
  // The export's current server name (`memda`) is already `[A-Za-z0-9_]`-clean, so the "same
  // normalization as written" rule needs a synthetic pair whose CURRENT name holds a character
  // outside that class: the exact form keeps it, the normalized written form comes out normalized.
  // The pair is keyed off the kept legacy spelling (L.mcpServer), never a bare literal this file's
  // export would rename, so the assertion is the same in both trees.
  const dotted = { spellings: REAL_LEGACY.spellings.map((s) => (s === L.mcpServer ? 'mem.da' : 'memda')) };
  const map = maps.makeMcpTokenMap(REAL_LEGACY, dotted);
  assert.equal(map.map(L.mcpQualified), 'mcp__mem.da__memda_get_session');
  assert.equal(map.map(L.mcpNormalized), 'mcp__mem_da__memda_get_session');
});

test('the normalized form with an unlisted tool rewrites only the server part', () => {
  assert.equal(m.mapMcpTokens(L.mcpNormalizedUnlisted), C.mcpNormalizedUnlisted);
  assert.deepEqual(m.mcpTokenCounts(L.mcpNormalizedUnlisted), {
    rewritten: { qualified: 1, bare: 0 },
    unrewritten: { partial: 0, 'url-or-path': 0, 'bare-server-name': 0 },
  });
});

test('a bare normalized server name is untouched and not counted', () => {
  assert.equal(m.mapMcpTokens(L.mcpBareServer), L.mcpBareServer);
  assert.deepEqual(m.mcpTokenCounts(L.mcpBareServer), ZERO_MCP_TOKENS);
  // The hyphen bare server name is still reported as bare-server-name (rule unchanged).
  assert.equal(m.mapMcpTokens(`the ${L.mcpServer} server`), `the ${L.mcpServer} server`);
  assert.deepEqual(m.mcpTokenCounts(`the ${L.mcpServer} server`), {
    rewritten: { qualified: 0, bare: 0 },
    unrewritten: { partial: 0, 'url-or-path': 0, 'bare-server-name': 1 },
  });
});

test('the normalized form inside a URL run is untouched and counted as url-or-path', () => {
  assert.equal(m.mapMcpTokens(L.mcpNormalizedUrl), L.mcpNormalizedUrl);
  assert.deepEqual(m.mcpTokenCounts(L.mcpNormalizedUrl), {
    rewritten: { qualified: 0, bare: 0 },
    unrewritten: { partial: 0, 'url-or-path': 1, 'bare-server-name': 0 },
  });
});

test('the identity pair rewrites nothing in either spelling', () => {
  const ident = maps.createMaps({ legacy: REAL_LEGACY, current: REAL_LEGACY });
  for (const text of [L.mcpQualified, L.mcpNormalized, L.mcpNormalizedUnlisted, L.mcpBareServer]) {
    assert.equal(ident.mapMcpTokens(text), text);
    assert.deepEqual(ident.mcpTokenCounts(text), ZERO_MCP_TOKENS);
  }
  // The url-or-path rule is unchanged in the identity pair too (reported, never rewritten).
  assert.equal(ident.mapMcpTokens(L.mcpNormalizedUrl), L.mcpNormalizedUrl);
  assert.deepEqual(ident.mcpTokenCounts(L.mcpNormalizedUrl).rewritten, { qualified: 0, bare: 0 });
});
