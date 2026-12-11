'use strict';

// The LAZY singleton runtime for the destination machine's GitHub auth controller.
//
//   getGithubAuthRuntime({ env, paths, machineId, writeConnection }) -> Promise<runtime>
//
// One runtime per (metadata file, machine id), built on the same provider instance the rest of the
// GitHub feature uses (github/runtime.js), so the account store, the native boundary and the
// controller all share ONE metadata writer and ONE retained native receipt.
//
// THE WRITER SEAM. The boot reconciler is the FIRST caller and it has no brain writer; the HTTP
// mount is a later caller and it does. The cached runtime therefore holds a STABLE report delegate
// whose target is attached (or replaced) on every call — never a controller constructed with a null
// writer that a later caller can never fix. With no writer attached, a REQUIRED report throws the
// fixed `context_unavailable` (this app must never claim it recorded a connection it did not);
// an optional/background report is a no-op. Only a server-owned function is ever attached, and a
// non-function argument is ignored.
//
// Nothing at module load touches the filesystem, the DB, the network or a child process: the
// provider (and therefore the machine identity read and the store) is only built on first use.

const { getGithubProvider } = require('./runtime');
const { createGithubAuthController } = require('./auth-flow');
const { createGithubPresentationStore } = require('./presentation');
const { githubError } = require('@memda/shared/github-account-selection');

const RUNTIMES = new Map();

/**
 * The stable report delegate handed to the controller. Its writer may be attached later (or
 * replaced); with none attached it REFUSES a required report instead of reporting success.
 */
function createReportWriter() {
  let writer = null;
  const report = (kind, payload) => {
    if (typeof writer !== 'function') {
      throw githubError('context_unavailable', { hint: 'connection_report' });
    }
    return writer(kind, payload);
  };
  /** Attach/replace the trusted server-owned writer. A non-function is ignored, never trusted. */
  report.attach = (next) => {
    if (typeof next === 'function') writer = next;
    return report;
  };
  report.hasWriter = () => typeof writer === 'function';
  return report;
}

function buildRuntime(provider, { writeConnection = null, authFlows = null } = {}) {
  // Loaded here rather than at module scope so importing this module never pulls the auth flow store
  // (and its home-directory persistence) into a process that does not need it. A caller may inject
  // its own manager (tests) — the controller only reads `createAuthFlow`/`DEFAULT_TTL_MS` from it.
  const flows = authFlows || require('../auth/flow-manager');
  const presentationStore = createGithubPresentationStore();
  const reportWriter = createReportWriter();
  if (typeof writeConnection === 'function') reportWriter.attach(writeConnection);
  const controller = createGithubAuthController({
    accounts: provider.store,
    native: provider.native,
    authFlows: flows,
    presentationStore,
    writeConnection: reportWriter,
    machineId: provider.machineId,
    paths: provider.paths,
  });
  return { provider, controller, authFlows: flows, presentationStore, reportWriter };
}

/**
 * The cached runtime for this machine's local GitHub metadata root.
 *
 * @param {{env?: object, paths?: object|null, machineId?: string|null,
 *          writeConnection?: ((kind: string, payload: object) => Promise<any>)|null,
 *          authFlows?: object|null, getProvider?: ((options: object) => Promise<object>)|null}} [options]
 *   `authFlows` / `getProvider` exist ONLY so a test can exercise this exact cache path without
 *   reading the real machine identity or the real auth-flow store; production passes neither.
 */
async function getGithubAuthRuntime({
  env = process.env, paths = null, machineId = null, writeConnection = null, authFlows = null, getProvider = null,
} = {}) {
  const resolveProvider = typeof getProvider === 'function' ? getProvider : getGithubProvider;
  const provider = await resolveProvider({ env, paths, machineId });
  const key = `${provider.paths.accountFile}\n${provider.machineId}`;
  const cached = RUNTIMES.get(key);
  if (cached) {
    // The writer travels through the CACHED runtime's delegate: a boot-created runtime is usable by
    // a later trusted mount instead of being permanently poisoned with `null`.
    if (typeof writeConnection === 'function') cached.reportWriter.attach(writeConnection);
    return cached;
  }
  const runtime = buildRuntime(provider, { writeConnection, authFlows });
  RUNTIMES.set(key, runtime);
  return runtime;
}

function _resetGithubAuthRuntimesForTests() {
  RUNTIMES.clear();
}

module.exports = {
  getGithubAuthRuntime,
  buildRuntime,
  createReportWriter,
  _resetGithubAuthRuntimesForTests,
};
