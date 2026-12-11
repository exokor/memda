'use strict';

// The agent's canonical config file: `<brand token>-config.json` (see brand.js -- one spelling here,
// the export's rename after it). It holds the owner's own settings -- including the shadow-training
// config -- and it lives OUTSIDE the install home, so the file step (files.js, which walks the legacy
// home and its data dir) never sees it:
//
//   * from-source setup:  <tree>/memda/memda-config.json  (packages/agent/agent.js CONFIG_PATH,
//     packages/agent/lib/config-watcher.js:6);
//   * packaged install:   <installRoot>/.state/config/memda-config.json, reached from the release
//     slot AS <slot>/memda/memda-config.json through the alias packages/installer/lib/release-slots.js
//     creates (SHARED_STATE_PATHS), so the read has to FOLLOW A SYMLINK.
//
// Where the legacy tree is comes from pinned-defaults' discoverLegacySource -- the SAME call and the
// same result the pinned defaults get, never a second discovery: `--legacy-source`, then the legacy
// install's own `<sourceRoot>/source`, then a path its `config.json` records, then the launchd job.
//
// The content is carried through the run's own maps: every object key through `maps.mapName` and
// every string leaf through `maps.mapValue` (the pair files.js's `config.json` transformer uses),
// and nothing else changes -- a value the maps leave alone is written byte for byte, and where the
// brand pair is the identity the legacy bytes are copied verbatim. The target is the TARGET install's
// own agent package, `<targetRoot>/source/<agent package dir>/<current name>`.
//
// Two rules this module keeps: the target's config is NEVER overwritten (an existing file wins, and
// the run says `kept existing`), and a missing tree, a missing file or unparseable JSON is a NOTE on
// the run, never a failure -- the migration continues.
//
// Hard rules this module obeys: only node: builtins, ../brand.js and the sibling migrator modules;
// the legacy tree is read as TEXT, never `require`d (a legacy checkout's module graph must not run
// inside the migrator); nothing is ever written under the legacy root; the file content never enters
// the run result (which is the also --json payload).

const fs = require('node:fs');
const path = require('node:path');

const { CURRENT, LEGACY } = require('../brand');
const { discoverLegacySource } = require('./pinned-defaults');

// brand.js's spelling lists are position-aligned (LEGACY.spellings[i] -> CURRENT.spellings[i]), and
// index 8 is the lower-case hyphenated brand token -- `memda`, which the export's rename turns into
// `memda`. Both config names and the legacy product directory are built from it, never from a
// literal, so the same code names the file the legacy checkout really has after the export renamed
// this very file (pinned-defaults.js:76 reads its product directory from the same index).
const LEGACY_TOKEN = LEGACY.spellings[8];
const CURRENT_TOKEN = CURRENT.spellings[8];
const CONFIG_SUFFIX = '-config.json';

// The legacy config's own name (`memda-config.json`): the tree being read is a LEGACY checkout,
// which keeps this spelling in every build.
const LEGACY_CONFIG_NAME = `${LEGACY_TOKEN}${CONFIG_SUFFIX}`;
// The name this build's agent reads (`memda-config.json` in tools, `memda-config.json` after the
// export -- packages/agent/agent.js's CONFIG_PATH). The plan derives the target name through the RUN's own
// map (`maps.mapName(LEGACY_CONFIG_NAME)`), the way files.js names every target entry; this constant
// is brand.js's own answer, and the two agree by construction -- a test pins that.
const CURRENT_CONFIG_NAME = `${CURRENT_TOKEN}${CONFIG_SUFFIX}`;

// The agent package directory inside the TARGET install's checkout, as path segments, so the target
// path is `<targetRoot>/source/<here>/<CURRENT_CONFIG_NAME>`. It is the top-level agent package -- the
// directory `packages/agent/` here and in the exported tree after the export's path map moves it.
// The array spelling is deliberate: the export rewrites a bare path-map source root ONLY as an
// element of a quoted-string array literal, so this one-element array is what makes the exported
// target path resolve to `packages/agent`, where the exported agent package really is; here the map is
// the identity and the resolver leaves the bare name alone (it never guesses). One element,
// deliberately: a second element that is neither a path-map source root nor an existing repository path
// would spoil the rewrite for the whole array.
const TARGET_AGENT_DIR = ['packages/agent'];

// The checkout directory under the target root (packages/installer/lib/layout.js: `source/` is the repo
// checkout the installer put there).
const SOURCE_DIR_NAME = 'source';

function isMissing(error) {
  return Boolean(error) && ['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES'].includes(error.code);
}

// The legacy config as TEXT, with a symlink followed (the slot alias above). null when the file is
// not there or not readable -- the caller notes it and carries nothing.
function readConfigIfPresent(file, fsImpl) {
  try {
    return fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    // expected: a legacy checkout that has never run its agent carries no config file
    if (isMissing(error)) return null;
    throw error; // RETHROW
  }
}

// Re-serialize keeping key order, two-space indented when the source was multi-line, compact
// otherwise; a trailing newline the source had is preserved. files.js's own rule (reserialize),
// kept local because the installer ships standalone and files.js does not export it.
function reserialize(sourceText, value) {
  if (!sourceText.includes('\n')) return JSON.stringify(value);
  const body = JSON.stringify(value, null, 2);
  return sourceText.endsWith('\n') ? `${body}\n` : body;
}

/**
 * The config text with keys and string values through the run's maps, everything else untouched.
 *
 * @returns {string|null} the mapped text (byte-identical to the input when nothing mapped), or null
 *   when the text is not JSON at all -- the caller reports that and carries nothing.
 */
function mapConfigText(text, maps) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    // HANDLE: a config the agent cannot parse either is not carried; the run continues and says so
    if (error instanceof SyntaxError) return null;
    throw error; // RETHROW
  }
  const state = { changed: false };
  const out = (function walk(node) {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const obj = {};
      for (const [key, value] of Object.entries(node)) {
        const nextKey = maps.mapName(key);
        if (nextKey !== key) state.changed = true;
        // Two legacy keys could only collide on one current name if the file spelled BOTH brands; the
        // first wins and the later one keeps its own key, so no value is ever dropped.
        if (Object.prototype.hasOwnProperty.call(obj, nextKey)) obj[key] = walk(value);
        else obj[nextKey] = walk(value);
      }
      return obj;
    }
    if (typeof node === 'string') {
      const next = maps.mapValue(node);
      if (next !== node) state.changed = true;
      return next;
    }
    return node;
  })(parsed);
  return state.changed ? reserialize(text, out) : text;
}

/**
 * Plan the carry: read the legacy checkout's own config and return what WOULD be written. Read-only.
 *
 * `content` holds the mapped text and is deliberately NOT part of the run result (the result is the
 * also --json payload, and this file is the owner's own settings); `agentConfigSummary` is what a
 * caller puts in its result.
 *
 * @param {{ legacySource?: string, sourceRoot: string, fromHome: string, fromDataDir: string, targetRoot: string, maps: object, brand?: object, fs?: object }} options
 * @returns {{ legacy: { tree: string|null, via: string|null, file: string|null }, target: { dir: string, file: string }, carried: boolean, kept: boolean, notes: string[], content: string|null }}
 */
function planAgentConfig({ legacySource, sourceRoot, fromHome, fromDataDir, targetRoot, maps, brand = { legacy: LEGACY, current: CURRENT }, fs: fsImpl = fs } = {}) {
  if (!targetRoot) throw new TypeError('planAgentConfig: targetRoot is required');
  if (!maps || typeof maps.mapName !== 'function' || typeof maps.mapValue !== 'function') {
    throw new TypeError('planAgentConfig: maps.mapName and maps.mapValue are required');
  }

  // The target name goes through the run's own map, exactly as files.js names every target entry: the
  // identity in tools, `memda-config.json` -> `memda-config.json` in the export.
  const name = maps.mapName(LEGACY_CONFIG_NAME);
  const dir = path.join(targetRoot, SOURCE_DIR_NAME, ...TARGET_AGENT_DIR);
  const target = path.join(dir, name);
  const notes = [];
  const plan = {
    name,
    legacy: { tree: null, via: null, file: null },
    target: { dir, file: target },
    carried: false,
    kept: false,
    notes,
    content: null,
  };

  const tree = discoverLegacySource({ legacySource, sourceRoot, fromHome, fromDataDir, brand, fs: fsImpl });
  plan.legacy.tree = tree.dir || null;
  plan.legacy.via = tree.via || null;
  if (!tree.dir) {
    if (tree.reason) notes.push(tree.reason);
    notes.push(`the legacy install's own ${LEGACY_CONFIG_NAME} was not found (no --legacy-source and no checkout recorded): the agent config is not carried -- pass --legacy-source <legacy checkout>`);
    return plan;
  }

  const file = path.join(tree.dir, LEGACY_TOKEN, LEGACY_CONFIG_NAME);
  plan.legacy.file = file;
  const text = readConfigIfPresent(file, fsImpl);
  if (text === null) {
    notes.push(`the legacy checkout ${tree.dir} carries no ${LEGACY_TOKEN}/${LEGACY_CONFIG_NAME} (the agent writes it on first run): the agent config is not carried`);
    return plan;
  }

  const content = mapConfigText(text, maps);
  if (content === null) {
    notes.push(`the legacy ${LEGACY_CONFIG_NAME} is not valid JSON: the agent config is not carried (the target keeps its own)`);
    return plan;
  }
  plan.content = content;
  plan.carried = true;

  if (fsImpl.existsSync(target)) {
    plan.kept = true;
    plan.content = null;
    notes.push(`the target already has ${name}: it is left untouched`);
  }
  return plan;
}

// The result-safe view of a plan: what the run did, no file content (the result is the --json payload).
function agentConfigSummary(plan) {
  if (!plan || typeof plan !== 'object') return null;
  return {
    name: plan.name,
    legacy: { tree: plan.legacy.tree, via: plan.legacy.via, file: plan.legacy.file },
    target: { dir: plan.target.dir, file: plan.target.file },
    carried: Boolean(plan.carried),
    kept: Boolean(plan.kept),
    // Filled in by the apply (or by the resume path); null means this run has not decided yet.
    action: null,
  };
}

/**
 * Write the plan's content to the target. Never overwrites: an existing target config wins (the
 * check is repeated here, so a file that appeared between the plan and the write is still safe).
 *
 * @returns {{ file: string|null, action: 'written'|'kept existing'|'not carried' }}
 */
function applyAgentConfig(plan, { fs: fsImpl = fs } = {}) {
  if (!plan || !plan.carried) return { file: null, action: 'not carried' };
  const file = plan.target.file;
  // The existing-file check comes FIRST: the plan nulls `content` when the target already has the
  // file, and that must report `kept existing`, never `not carried`.
  if (plan.kept || fsImpl.existsSync(file)) return { file, action: 'kept existing' };
  if (typeof plan.content !== 'string') return { file: null, action: 'not carried' };
  fsImpl.mkdirSync(plan.target.dir, { recursive: true, mode: 0o700 });
  fsImpl.writeFileSync(file, plan.content, { mode: 0o600 });
  return { file, action: 'written' };
}

module.exports = {
  LEGACY_CONFIG_NAME,
  CURRENT_CONFIG_NAME,
  TARGET_AGENT_DIR,
  planAgentConfig,
  agentConfigSummary,
  applyAgentConfig,
  mapConfigText,
};
