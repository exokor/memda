'use strict';

// The GitHub provider RUNTIME -- the one place the machine identity, the
// metadata store and the native boundary are wired together.
//
//   getGithubProvider({ env, paths, machineId }) -> Promise<provider>
//   inspectGithubConnection({ env, paths, machineId }) -> Promise<{state, error, detail}>
//
// The machine identity is the MINTED local CTM instance id (`<ctm data dir>/instance-id.json`,
// resolved the way CTM resolves its own data dir -- packages/agent/lib/ctm-data-dir.js). It is never
// derived from the hostname, from the brain's identity, or from a `CTM_INSTANCE_ID` guess: a
// plausible-looking default is exactly the failure instance-identity-access.js exists to
// prevent, and a wrong machine id would silently make this app's metadata unreadable -- or,
// worse, readable as another machine's.
//
// A caller may SUPPLY a trusted machineId (tests, an API that already resolved it). If the local
// identity is readable it must AGREE; a disagreement is refused rather than resolved in either
// direction. Nothing here does I/O at module load, and nothing here opens a database.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { resolveCtmDataDir } = require('../lib/ctm-data-dir');
const { resolveGithubPaths } = require('@memda/shared/github-paths');
const { githubError } = require('@memda/shared/github-account-selection');
const { createGithubAccountStore } = require('./accounts');
const { createGithubNative } = require('./native');
const { createGithubConnectionInspector, emptyDetail, publicErrorCode } = require('./connection-inspector');

const INSTANCE_ID_FILENAME = 'instance-id.json';

// ONE provider per (metadata file, machine id): the store's serialized writer must be a single
// instance per metadata file, and the native boundary is stateful (its retained binary receipt).
const PROVIDERS = new Map();

// The identity file this machine's metadata is keyed by. The CTM agent env
// no longer carries CTM_DATA_DIR, so a SELECTED owner launch exports the single read-only file the owned
// helper needs instead (CTM_GITHUB_IDENTITY_FILE, lib/github-launch-context.js). An explicit
// non-empty ABSOLUTE path wins; anything else (unset, relative, empty) keeps the existing
// data-dir-derived behaviour, so every non-agent caller is unchanged.
function instanceIdentityPath(env = process.env) {
  const explicit = typeof env.CTM_GITHUB_IDENTITY_FILE === 'string' ? env.CTM_GITHUB_IDENTITY_FILE.trim() : '';
  if (explicit !== '' && path.isAbsolute(explicit)) return explicit;
  return path.join(resolveCtmDataDir(env), INSTANCE_ID_FILENAME);
}

// Read the minted local identity. Returns null -- never a fallback value -- when the file is
// absent, unreadable, malformed, or carries no usable id. Read-only, no lock, no cache.
async function readLocalMachineId(env = process.env) {
  const local = await readLocalIdentity(env);
  return local ? local.instanceId : null;
}

// The minted id plus the prior ids the same file recorded (append-only lineage; [] when absent).
async function readLocalIdentity(env = process.env) {
  let raw;
  try {
    raw = await fsp.readFile(instanceIdentityPath(env), 'utf8');
  } catch (_error) {
    return null; // no identity file (or no permission): this process cannot name its machine
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_error) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const instanceId = typeof parsed.instanceId === 'string' ? parsed.instanceId.trim() : '';
  if (instanceId === '') return null;
  const priorInstanceIds = Array.isArray(parsed.priorInstanceIds)
    ? parsed.priorInstanceIds.filter((id) => typeof id === 'string' && id.trim() !== '' && id.trim() !== instanceId).map((id) => id.trim())
    : [];
  return { instanceId, priorInstanceIds };
}

// Resolve the machine identity this provider acts for. A supplied id is trusted only while it
// agrees with the minted local identity; an unreadable identity with nothing supplied is a
// context failure, not a silent machine default.
async function resolveMachineId({ env = process.env, machineId = null } = {}) {
  const supplied = typeof machineId === 'string' && machineId !== '' ? machineId : null;
  const local = await readLocalMachineId(env);
  if (supplied) {
    if (local && local !== supplied) throw githubError('context_unavailable', { hint: 'machine_mismatch' });
    return supplied;
  }
  if (!local) throw githubError('context_unavailable', { hint: 'machine_identity_missing' });
  return local;
}

// Build a provider for ONE machine. Injectable so every consumer (and every test) can hand in its
// own native boundary; the store is still the single metadata writer for this (paths, machine) pair.
//
// The two halves are ONE provider and must BOTH see each other:
//   native -> store: `withGithubCredential` resolves its account through the lookupAccount closure.
//   store  -> native: discovery and adoption ARE the native boundary's job — the store calls
//                     `discoverNativeProfiles` / `resolveNativeGh` / `verifyGithubLogin`. Building
//                     the store first with `native: null` left `listGithubAccounts` silently
//                     reporting no candidates and `adoptGithubAccount` refusing `cli_missing` even
//                     for a perfectly valid native boundary, so the native is built FIRST and the
//                     store is handed it. `store` is assigned before either half is ever CALLED, so
//                     the forward reference in the closure is safe, and no module cycle appears.
function createGithubProvider({ machineId, priorMachineIds = [], paths, env = process.env, native: injectedNative = null } = {}) {
  if (typeof machineId !== 'string' || machineId === '') throw githubError('invalid_argument');
  const resolvedPaths = paths || resolveGithubPaths({ env });
  let store = null;
  const native = injectedNative || createGithubNative({
    env,
    paths: resolvedPaths,
    machineId,
    lookupAccount: (accountId) => store.getAccount(accountId),
  });
  store = createGithubAccountStore({ paths: resolvedPaths, machineId, priorMachineIds, native });
  return {
    machineId,
    paths: resolvedPaths,
    store,
    native,
    inspectGithub: createGithubConnectionInspector({ store }),
  };
}

// The cached provider for this machine's local metadata root.
async function getGithubProvider({ env = process.env, paths = null, machineId = null } = {}) {
  const resolvedPaths = paths || resolveGithubPaths({ env });
  const resolvedMachineId = await resolveMachineId({ env, machineId });
  const key = `${resolvedPaths.accountFile}\n${resolvedMachineId}`;
  const cached = PROVIDERS.get(key);
  if (cached) return cached;
  const localIdentity = await readLocalIdentity(env);
  const priorMachineIds = localIdentity && localIdentity.instanceId === resolvedMachineId ? localIdentity.priorInstanceIds : [];
  const provider = createGithubProvider({ machineId: resolvedMachineId, priorMachineIds, paths: resolvedPaths, env });
  PROVIDERS.set(key, provider);
  return provider;
}

// The `connections` probe's github seam: metadata-only inspection of THIS machine's record.
//
// It resolves the local provider and reads the metadata snapshot; it never lists/discoveres
// native profiles, looks up a credential, runs `gh auth status`, calls the API or starts a
// login. A failure to resolve the machine identity (or a metadata world we cannot prove is
// ours) becomes a safe `degraded`, never a throw the scheduler would turn into a green row.
async function inspectGithubConnection({ env = process.env, paths = null, machineId = null } = {}) {
  let provider = null;
  try {
    provider = await getGithubProvider({ env, paths, machineId });
  } catch (error) {
    // The same allowlisted detail shape (one definition in connection-inspector.js), with the
    // caller's own machine id when it named one — never a resolved identity we failed to verify.
    // Only a code from the shared fixed vocabulary leaves here; anything else collapses to a
    // static code, so a raw message or a credential-shaped code can never ride out on a row.
    return {
      state: 'degraded',
      error: publicErrorCode(error && error.code, 'github_config_conflict'),
      detail: emptyDetail(machineId),
    };
  }
  return provider.inspectGithub();
}

module.exports = {
  getGithubProvider,
  createGithubProvider,
  inspectGithubConnection,
  readLocalMachineId,
  readLocalIdentity,
  resolveMachineId,
  instanceIdentityPath,
  INSTANCE_ID_FILENAME,
};
