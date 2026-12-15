'use strict';

// The installer's own brand identifiers. The installer publishes to npm on its own, so it
// cannot require a tools-side module (there is no @memda/shared dependency in its tree); it carries
// the values it needs locally: the home directory name for the install guard, and the data the
// migrator (lib/migrate/) maps from LEGACY to CURRENT. This file is the one source the legacy
// brand spellings are published from; a running build of the product carries only its own.
//
// CURRENT is renamed by the export; LEGACY never is (the export's keep-block list names this file,
// and its rename transform holds the block below verbatim). So the guard built
// on homeDirCandidates protects the current install home AND the one the previous installer created
// and the migrator maps an old install's names to the names this build's code uses. In the
// source tree the two are equal field for field, so the candidate list collapses to one entry and
// every migrator map is the identity.
//
// spellings: the brand spellings the export's rename transform rewrites, in its order
// (the longer spelling of each case first). The two lists are position-aligned: in the export
// CURRENT.spellings becomes Memda x5, MEMDA x3, memda x4, so LEGACY.spellings[i] maps to
// CURRENT.spellings[i], and a value is renamed exactly as the export renames source text.
//
// mcpServerName / mcpToolNames: the MCP server name and every registry tool or MCP prompt name that
// spells the brand (the MCP tool-token class the migrator rewrites in migrated text). Only
// LEGACY lists them -- inside the keep block, so the export cannot rename the very tokens the
// migrator must still match -- and CURRENT DERIVES its own by the same index-aligned spelling
// substitution (renameSpelling below), never as a second literal list. In tools the pair is equal.
//
// pluginMcpToolNames carves the same list by plugin: every name a bundled plugin contributes, keyed
// by plugin id, so a test can tell which of these names the tree under test can actually serve.

const path = require('node:path');

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The brand spellings the export's renameText rewrites, in its order. CURRENT is renamed by the
// export (it is outside the keep block), LEGACY is not.
const CURRENT_SPELLINGS = Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']);

// The export's rename as a function: every `from` spelling inside `value` becomes the spelling at the
// same index of `to` (one alternation in the export's order, so a longer spelling is never lost to a
// shorter one at the same position). Used to derive the current brand's MCP names from LEGACY's. With
// no legacy spellings (`from` empty) it is the IDENTITY — an empty alternation would otherwise compile
// to `/(?:)/g` and rewrite every position of the string.
function renameSpelling(value, from = LEGACY.spellings, to = CURRENT_SPELLINGS) {
  if (typeof value !== 'string' || !value) return value;
  if (!Array.isArray(from) || from.length === 0) return value;
  const repl = new Map(from.map((spelling, index) => [spelling, to[index]]));
  const re = new RegExp(from.map(escapeRegExp).join('|'), 'g');
  return value.replace(re, (match) => repl.get(match));
}

// Every legacy value is built in ONE module — packages/installer/lib/legacy-names.js — which reads the
// former brand ONCE from a private data file OUTSIDE this tree, so the values themselves carry no brand
// spelling as a literal (the repository's token rule) while remaining byte-for-byte the names an old
// install wrote. brand.js publishes them unchanged as LEGACY; the migrator (lib/migrate/) and the
// runtime compat readers (packages/shared/*, packages/ctm/lib/*) take their own copies from the same
// module. With no such file (a public tree) LEGACY is the empty shape and CURRENT derives to empty —
// "no legacy values" — while the literal fields below (homeDirName, identityPrefix) still stand.
//
// The export holds this block verbatim (its keep-block list names this file, and
// its rename transform holds the block as written here), so the block keeps its
// keep-begin/keep-end markers even though the values below are now derived rather than spelled.
// export: keep-begin
const { legacy: LEGACY } = require('./legacy-names');
// export: keep-end


// The current brand, renamed by the export. The two MCP fields are DERIVED from LEGACY by the export's
// own substitution: in tools the pair is equal (the map is the identity), and in the export this is
// the new brand's server name and tool names, with no second literal list to drift.
// The service names of THIS build when no legacy brand is configured (a public tree). Each CURRENT
// service name below is the renamed twin of a LEGACY value, and lib/legacy-names.js leaves every
// legacy value null without a brand file, so without these `create-memda service` could not name its
// launchd job, its systemd unit or its launcher directory. They equal what the rename produces from a
// configured legacy brand, so a tree with one renders the same names.
const PUBLIC_SERVICE_NAMES = Object.freeze({
  serviceLabel: 'com.memda.server', // also packages/ctm/bin/storage-migration-supervisor.js's default label
  checkoutServiceUnit: 'memda.service',
  binDirName: 'bin',
});

const CURRENT = Object.freeze({
  homeDirName: '.memda', // the default install root and the guard's own home: packages/installer/lib/layout.js:49, :78
  spellings: CURRENT_SPELLINGS,
  brainDbFile: 'memda-brain.db', // packages/agent/brain.js:93
  brainIdentityFile: 'memda-brain-identity.json', // packages/agent/lib/brain-host-identity.js:31
  identityPrefix: 'memda-', // packages/agent/lib/brain-host-identity.js:39
  // The brand rename's twins of the two session-cell values above: each derives from its LEGACY twin
  // by the export's own substitution, never a second literal. In tools both maps are the identity.
  sessionAgentKinds: Object.freeze(LEGACY.sessionAgentKinds.map((kind) => renameSpelling(kind, LEGACY.spellings, CURRENT_SPELLINGS))),
  generatedSessionTitle: renameSpelling(LEGACY.generatedSessionTitle, LEGACY.spellings, CURRENT_SPELLINGS),
  // The dev-tooling id this build's own directories carry (the migrator never writes under
  // `<home>/.local/state/ctm-<current id>`, the fresh install's own history root).
  stateDirId: renameSpelling(LEGACY.stateDirId, LEGACY.spellings, CURRENT_SPELLINGS),
  projectEntryLabel: renameSpelling(LEGACY.projectEntryLabel, LEGACY.spellings, CURRENT_SPELLINGS),
  brainDataDirEnv: renameSpelling(LEGACY.brainDataDirEnv, LEGACY.spellings, CURRENT_SPELLINGS),
  // Each derives from its LEGACY twin by the export's own substitution, never a second literal.
  routingMarkers: Object.freeze(LEGACY.routingMarkers.map((m) => renameSpelling(m, LEGACY.spellings, CURRENT_SPELLINGS))),
  serviceLabel: renameSpelling(LEGACY.serviceLabel, LEGACY.spellings, CURRENT_SPELLINGS) || PUBLIC_SERVICE_NAMES.serviceLabel,
  hotkeyLabel: renameSpelling(LEGACY.hotkeyLabel, LEGACY.spellings, CURRENT_SPELLINGS),
  hotkeyBundleId: renameSpelling(LEGACY.hotkeyBundleId, LEGACY.spellings, CURRENT_SPELLINGS),
  relayClientLabel: renameSpelling(LEGACY.relayClientLabel, LEGACY.spellings, CURRENT_SPELLINGS),
  serviceUnit: renameSpelling(LEGACY.serviceUnit, LEGACY.spellings, CURRENT_SPELLINGS),
  checkoutServiceUnit: renameSpelling(LEGACY.checkoutServiceUnit, LEGACY.spellings, CURRENT_SPELLINGS) || PUBLIC_SERVICE_NAMES.checkoutServiceUnit,
  dataDirEnvKeys: Object.freeze(LEGACY.dataDirEnvKeys.map((name) => renameSpelling(name, LEGACY.spellings, CURRENT_SPELLINGS))),
  // The process-owned env names, brand-mapped by the export's own substitution: `CTM_PORT`,
  // `CTM_INSTANCE_ID` and `CTM_INSTANCE_TAG` carry no brand spelling and come back unchanged.
  ownsProcessEnvKeys: Object.freeze(LEGACY.ownsProcessEnvKeys.map((name) => renameSpelling(name, LEGACY.spellings, CURRENT_SPELLINGS))),
  binDirName: renameSpelling(LEGACY.binDirName, LEGACY.spellings, CURRENT_SPELLINGS) || PUBLIC_SERVICE_NAMES.binDirName,
  slackTokenFileName: renameSpelling(LEGACY.slackTokenFileName, LEGACY.spellings, CURRENT_SPELLINGS),
  mcpTokensDirName: renameSpelling(LEGACY.mcpTokensDirName, LEGACY.spellings, CURRENT_SPELLINGS),
  mcpServerName: renameSpelling(LEGACY.mcpServerName, LEGACY.spellings, CURRENT_SPELLINGS),
  pluginManifestKey: renameSpelling(LEGACY.pluginManifestKey, LEGACY.spellings, CURRENT_SPELLINGS),
  pluginsManifestName: renameSpelling(LEGACY.pluginsManifestName, LEGACY.spellings, CURRENT_SPELLINGS),
  mcpToolNames: Object.freeze(LEGACY.mcpToolNames.map((name) => renameSpelling(name, LEGACY.spellings, CURRENT_SPELLINGS))),
  // The plugin twin of mcpToolNames, derived the same way. The KEYS stay as LEGACY spells them: they
  // are plugin ids, i.e. the plugins/<id> directory name, and the export never renames a directory;
  // only the names a plugin serves are brand-spelled.
  pluginMcpToolNames: Object.freeze(Object.fromEntries(
    Object.entries(LEGACY.pluginMcpToolNames)
      .map(([id, names]) => [id, Object.freeze(names.map((name) => renameSpelling(name, LEGACY.spellings, CURRENT_SPELLINGS)))]),
  )),
});

const uniq = (xs) => [...new Set(xs)];

// Ordered home-dir candidates: the current name first, then the legacy one, de-duplicated. With no
// legacy brand configured (a public tree) LEGACY.homeDirName is null and is left out.
function homeDirCandidates(home) {
  return uniq([CURRENT.homeDirName, LEGACY.homeDirName].filter(Boolean)).map((name) => path.join(home, name));
}

module.exports = { CURRENT, LEGACY, PUBLIC_SERVICE_NAMES, homeDirCandidates, renameSpelling };
