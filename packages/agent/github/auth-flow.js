'use strict';

// The DESTINATION-MACHINE GitHub auth controller.
//
//   createGithubAuthController({ accounts, native, spawn, authFlows, clock, timers,
//                                presentationStore, writeConnection, machineId, paths })
//
// It owns exactly one explicit owner action: Connect/Reconnect. Nothing else here starts a login,
// and no probe, list or launch path ever does. Everything is injected, so the whole
// flow runs in a test with a fake native boundary, a fake child EventEmitter and a fake clock.
//
// Guarantees this module is responsible for:
//   * ONE open local flow per connect target / reconnect account — a repeated click returns the SAME
//     flowId, and the reservation is taken SYNCHRONOUSLY before the first await, so two clicks in
//     the same tick cannot spawn two children.
//   * the private managed profile is registered BEFORE the child runs, so the completion commit can
//     be guarded by the revision the registration produced; an unrelated concurrent mutation or
//     disconnect makes the late completion a `revision_conflict` (never a stale overwrite).
//   * exit 0 is NOT success. Success requires discovering exactly ONE login in the NEW private
//     GH_CONFIG_DIR and matching its immutable numeric id through a real `/user` call.
//   * raw child output never reaches durable flow metadata, a log line or the model: it goes to the
//     volatile, redacted presentation buffer only (github/presentation.js).
//   * LINEAGE, not a flag: a flow is in exactly one of four phases (login -> verifying ->
//     committing -> terminal). Cancel/expiry may only move a flow OUT of `login`/`verifying`; the
//     bounded COMMITTING claim is taken synchronously after verification and before the metadata
//     write, and a cancel/expiry that loses that race AWAITS the claim and reports the actual
//     outcome. Nothing can claim "cancelled" and then let the identity be enabled later.
//   * cancel/expiry kill ONLY this flow's own child.
//
// No module-import I/O, no DB, no network, no login.

const path = require('node:path');
const crypto = require('node:crypto');
const {
  githubError,
  redactGithubError,
  GITHUB_ERROR_CODES,
  ERROR_MESSAGES,
} = require('@memda/shared/github-account-selection');
const { createGithubConnectionInspector } = require('./connection-inspector');
// The ONE pure
// label policy — the connect feedback names the machine by its label, never by its instance id.
const { baseOwnerName, UNNAMED, ANOTHER } = require('@memda/shared/machine-owner-label');

/**
 * The owner-facing NOUN PHRASE for this machine's id — `machine <label>`
 * when the shared ladder derives a name (`ctm-<host>-<port>` reads as its host), else `another machine`
 * (ANOTHER). The ladder's own `UNNAMED` placeholder must never reach the owner as
 * "connected on machine Unnamed machine". The raw id stays in the flow metadata and the snapshot.
 */
function machinePhrase(machineId) {
  const name = baseOwnerName({ instanceId: machineId });
  return name === UNNAMED ? ANOTHER : `machine ${name}`;
}

const GITHUB_PROVIDER = 'github';
const CONNECT_TARGET = 'connect';
// The manager's own TTL constant is the ONE source of truth for the user deadline, read from the
// INJECTED manager at construction (never required here: that module reads and re-arms persisted
// flows on load, and this module must not do import-time I/O). This literal is only the fallback for
// a fake manager that carries no constant, and equals `auth/flow-manager.js#DEFAULT_TTL_MS`.
const DEFAULT_USER_TTL_MS = 10 * 60 * 1000;
// The durable flow record outlives the user deadline, so the persisted `login_expired` result stays
// readable after the deadline fires (the deadline is a user-auth deadline, not a
// retention deadline). The manager's generic cleanup is the only deletion path.
const RETENTION_MULTIPLIER = 2;

// The four phases of one flow. `commit` is the bounded critical section: no network, no child.
const PHASE_LOGIN = 'login';
const PHASE_VERIFYING = 'verifying';
const PHASE_COMMITTING = 'committing';
const PHASE_TERMINAL = 'terminal';

function normalizeExpectedRevision(value) {
  if (!Number.isInteger(value) || value < 0) throw githubError('invalid_argument');
  return value;
}

/**
 * The publishable code for a caught error. A structured error this app RAISED (name GithubError)
 * keeps its own fixed code — `account_mismatch`, `revision_conflict`, `login_interrupted`, ... are
 * all part of the shared vocabulary and must survive. Anything else (a raw child error, a token- or
 * path-carrying fs error) is rebuilt from the allowlist and collapses to `fallback`.
 */
function safeCode(error, fallback = 'network_unavailable') {
  if (error && error.name === 'GithubError'
    && typeof error.code === 'string' && GITHUB_ERROR_CODES.includes(error.code)) {
    return error.code;
  }
  return redactGithubError(error, fallback).code;
}

function parseIdentity(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout == null ? '' : stdout));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (!Number.isSafeInteger(parsed.id) || parsed.id <= 0 || typeof parsed.login !== 'string' || parsed.login === '') {
    return null;
  }
  return { githubUserId: String(parsed.id), login: parsed.login };
}

/**
 * The ONE own-child stop policy of a GitHub auth controller: a FIXED status word per outcome plus a
 * per-instance failure counter, so a stop that genuinely failed is contained and observable while a
 * raw error message, a managed-root path or child output never travels out of here. One instance per
 * controller — the counter is never shared between controllers, and nothing here can throw into a
 * caller that has already decided the flow's outcome.
 *
 * @returns {{ stop: (child: object|null) => string, failures: () => number }}
 */
function createChildStopPolicy() {
  const STOPPED = 'stopped';
  const ALREADY_GONE = 'already_gone';
  const STOP_FAILED = 'stop_failed';
  const NONE = 'no_child';
  let failures = 0;

  function stop(child) {
    if (!child) return NONE;
    try {
      if (typeof child.kill !== 'function') return NONE;
      child.kill('SIGTERM');
      return STOPPED;
    } catch (error) {
      // ESRCH is the ORDINARY case — the child exited between our last event and this signal — and is
      // reported as `already_gone`, not as a failure. Anything else is ONE fixed failure word (never
      // the caught value, whose message/stdout could carry a path or a token) and is counted.
      const status = error && error.code === 'ESRCH' ? ALREADY_GONE : STOP_FAILED;
      if (status === STOP_FAILED) failures += 1;
      return status;
    }
  }

  return { stop, failures: () => failures };
}

function createGithubAuthController({
  accounts,
  native,
  spawn = null,
  authFlows,
  clock = () => Date.now(),
  timers = null,
  presentationStore,
  writeConnection = null,
  machineId,
  paths = null,
} = {}) {
  if (!accounts || typeof accounts.commitVerifiedGithubAccount !== 'function'
    || typeof accounts.registerNativeProfile !== 'function') {
    throw githubError('invalid_argument');
  }
  if (!native || typeof native.startLoginChild !== 'function') throw githubError('invalid_argument');
  if (!authFlows || typeof authFlows.createAuthFlow !== 'function') throw githubError('invalid_argument');
  if (!presentationStore || typeof presentationStore.open !== 'function') throw githubError('invalid_argument');
  if (typeof machineId !== 'string' || machineId === '') throw githubError('invalid_argument');

  const setTimer = timers && typeof timers.setTimeout === 'function' ? timers.setTimeout : setTimeout;
  const clearTimer = timers && typeof timers.clearTimeout === 'function' ? timers.clearTimeout : clearTimeout;
  const inspector = createGithubConnectionInspector({ store: accounts });
  const userTtlMs = Number.isInteger(authFlows.DEFAULT_TTL_MS) && authFlows.DEFAULT_TTL_MS > 0
    ? authFlows.DEFAULT_TTL_MS
    : DEFAULT_USER_TTL_MS;
  const retentionMs = userTtlMs * RETENTION_MULTIPLIER;

  // Live flows ONLY: an entry exists from reservation until the flow is terminal. The durable flow
  // record (authFlows) is what a poll reads afterwards, so a finished flow still reports its status.
  const openFlows = new Map();
  const targets = new Map();

  function nowIso() {
    const value = clock();
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  }

  function isOwnGithubFlow(flow) {
    return Boolean(flow && flow.provider === GITHUB_PROVIDER
      && flow.metadata && flow.metadata.machineId === machineId);
  }

  function clearEntryTimer(entry) {
    if (entry.timer != null) {
      clearTimer(entry.timer);
      entry.timer = null;
    }
  }

  // THIS controller's own child-stop policy: one instance per controller, never a shared counter.
  const childStops = createChildStopPolicy();

  function killOwnChild(entry) {
    const child = entry.child;
    entry.child = null;
    return childStops.stop(child);
  }

  function releaseEntry(entry) {
    clearEntryTimer(entry);
    openFlows.delete(entry.flowId);
    if (targets.get(entry.targetKey) === entry.flowId) targets.delete(entry.targetKey);
  }

  function liveFlowFor(targetKey) {
    const flowId = targets.get(targetKey);
    if (!flowId) return null;
    const flow = authFlows.getAuthFlow(flowId);
    if (!flow || flow.status !== 'pending') {
      targets.delete(targetKey);
      return null;
    }
    return flowId;
  }

  function flowMetadata(entry, patch) {
    return authFlows.updateAuthFlow(entry.flowId, { metadata: patch });
  }

  /**
   * The public poll projection. Reads the DURABLE flow for status/code/message and the VOLATILE
   * buffer for presentation — never the other way round, so terminal flows expose no prompt text.
   * A flow of another provider, another machine, or no flow at all is `null` (the route 404s).
   *
   * `revision` is THIS FLOW's own revision (its start revision, advanced by the private-profile
   * registration) — the value a human passes back to cancel. It is never the machine's global
   * metadata revision, so an unrelated concurrent mutation cannot block cancelling this flow.
   */
  function flowResponse(flowId) {
    const flow = authFlows.getAuthFlowResponse(flowId);
    if (!isOwnGithubFlow(flow)) return null;
    const metadata = flow.metadata || {};
    const response = {
      flowId: flow.flowId,
      machineId,
      provider: GITHUB_PROVIDER,
      status: flow.status,
      terminal: flow.terminal === true,
      code: typeof metadata.code === 'string' ? metadata.code : null,
      message: flow.userMessage || null,
      accountId: typeof metadata.accountId === 'string' ? metadata.accountId : null,
      profileId: typeof metadata.profileId === 'string' ? metadata.profileId : null,
      revision: Number.isInteger(metadata.flowRevision) ? metadata.flowRevision : null,
      retryable: flow.retryable === true,
      accountHealthy: flow.accountHealthy === undefined ? null : flow.accountHealthy,
      createdAt: flow.createdAt || null,
      updatedAt: flow.updatedAt || null,
    };
    if (flow.terminal !== true) {
      const view = presentationStore.has(flowId) ? presentationStore.read(flowId) : null;
      response.presentationAvailable = Boolean(view);
      if (view) response.presentation = { text: view.text, links: view.links, truncated: view.truncated };
    }
    return response;
  }

  // ── terminal transitions (ONE writer per outcome) ───────────────────────────────────────────

  function terminalize(entry) {
    entry.phase = PHASE_TERMINAL;
    clearEntryTimer(entry);
    presentationStore.close(entry.flowId);
  }

  function finishTerminalFailure(entry, code, extra = {}) {
    terminalize(entry);
    authFlows.failAuthFlow(entry.flowId, ERROR_MESSAGES[code], {
      metadata: {
        code,
        retryable: extra.retryable !== false,
        accountHealthy: extra.accountHealthy === true,
        userMessage: extra.userMessage || ERROR_MESSAGES[code],
      },
    });
    releaseEntry(entry);
    return { outcome: 'error', code };
  }

  function finishTerminalComplete(entry, { account, identity }) {
    terminalize(entry);
    authFlows.completeAuthFlow(entry.flowId, {
      principal: identity.login,
      profileId: entry.profileId,
      metadata: {
        accountId: account.accountId,
        profileId: entry.profileId,
        code: 'ok',
        retryable: false,
        // accountHealthy covers the API/identity path ONLY: CLI and MCP are separate facts.
        accountHealthy: true,
        // The owner-facing sentence names the machine by its label — or
        // "another machine" when the ladder derives no name; the raw `machineId` stays in the flow
        // metadata above and in the snapshot.
        userMessage: `GitHub account ${identity.login} is connected on ${machinePhrase(machineId)}.`,
      },
    });
    releaseEntry(entry);
    return { outcome: 'complete', code: 'ok' };
  }

  /**
   * The owner-visible connection truth. With `required`, a failure is a REAL failure of the action
   * (mapped to the fixed `context_unavailable`) rather than a silent success: this app must never
   * claim a connection state it did not manage to record. Nothing raw is propagated.
   */
  async function reportGithubConnection({ required = false } = {}) {
    if (typeof writeConnection !== 'function') {
      // No writer at all is NOT a silent success: a required report is a real failure of the action.
      if (required) throw githubError('context_unavailable', { hint: 'connection_report' });
      return null;
    }
    try {
      const outcome = await inspector();
      return await writeConnection(GITHUB_PROVIDER, {
        state: outcome.state,
        error: outcome.error == null ? null : outcome.error,
        detail: outcome.detail,
        now: Number(clock()),
      });
    } catch {
      if (required) throw githubError('context_unavailable', { hint: 'connection_report' });
      return null;
    }
  }

  // ── the interactive login ───────────────────────────────────────────────────────────────────

  function attachChild(entry, child) {
    const forward = (chunk) => {
      if (entry.phase === PHASE_TERMINAL) return;
      // RAW bytes, never a pre-decoded string: the presentation store budgets received bytes and
      // decodes UTF-8 itself, so a codepoint split across two chunks still renders as one character.
      presentationStore.append(entry.flowId, Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(typeof chunk === 'string' ? chunk : String(chunk), 'utf8'));
    };
    if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', forward);
    if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', forward);
    child.on('error', (error) => {
      // A child error that arrives after the commit claim (or after terminal) is NOT the outcome:
      // the claim owns it, so the flow is never re-labelled from a late event.
      if (entry.phase !== PHASE_LOGIN && entry.phase !== PHASE_VERIFYING) return;
      finishTerminalFailure(entry, safeCode(error, 'cli_missing'));
    });
    child.on('close', (code) => { void onChildClose(entry, code); });
  }

  /**
   * The bounded CRITICAL COMMIT: metadata write, then the owner report, then the completion — all
   * under ONE promise that never rejects, resolved to the real terminal outcome. It is claimed
   * SYNCHRONOUSLY (see verifyAndCommit), and it performs no network call, so a losing cancel/expiry
   * only has to wait for a local write plus one owner report.
   */
  const criticalCommit = (entry, identity) => (async () => {
    try {
      return await commitStep(entry, identity);
    } catch (error) {
      // Defensive: a failure WRITING the terminal record cannot be reported through that record. The
      // entry is released so no later callback can act on it, and the fixed code is returned instead
      // of rejecting — a losing cancel awaits this promise and must still get a real outcome.
      terminalize(entry);
      releaseEntry(entry);
      return { outcome: 'error', code: safeCode(error, 'network_unavailable') };
    }
  })();

  async function commitStep(entry, identity) {
    let account;
    try {
      account = await accounts.commitVerifiedGithubAccount({
        profileId: entry.profileId,
        identity,
        nativeGh: entry.receipt,
        expectedAccountId: entry.expectedAccountId,
        expectedRevision: entry.registeredRevision,
      });
    } catch (error) {
      // Nothing was committed: the late-completion guard (stale revision) still wins here.
      return finishTerminalFailure(entry, safeCode(error, 'network_unavailable'), { retryable: true });
    }
    try {
      // The owner report SETTLES before this flow may claim success. It is a local owner write,
      // never a network call, and it never runs while the identity is unverified.
      await reportGithubConnection({ required: true });
    } catch (error) {
      // The identity IS verified and committed; only the connection projection failed. Report a
      // static, retryable status failure — never "the credential is invalid" and never a login retry.
      return finishTerminalFailure(entry, safeCode(error, 'context_unavailable'), {
        retryable: true,
        accountHealthy: true,
        userMessage: ERROR_MESSAGES.context_unavailable,
      });
    }
    return finishTerminalComplete(entry, { account, identity });
  }

  async function verifyAndCommit(entry, generation) {
    const stale = () => entry.phase !== PHASE_VERIFYING || entry.generation !== generation;
    entry.phase = PHASE_VERIFYING;
    // The managed profile boundary is SCOPED to this flow's server-derived private root, so the
    // daemon's own GH_CONFIG_DIR (the user's ordinary native profile) cannot conflict with it.
    const boundary = typeof native.forManagedProfile === 'function'
      ? native.forManagedProfile({ configDir: entry.configDir })
      : native;
    const discovered = await boundary.discoverLoginsIn(entry.configDir);
    if (stale()) return;
    const logins = (discovered && Array.isArray(discovered.logins) ? discovered.logins : [])
      .filter((login) => typeof login === 'string' && login !== '');
    // Exactly ONE unambiguous login: a successful exit that produced none, or several, is not proof.
    if (logins.length === 0) throw githubError('login_interrupted');
    if (logins.length > 1) throw githubError('account_mismatch');
    const login = logins[0];
    const identity = await boundary.verifyGithubLogin({ configDir: entry.configDir, login });
    if (stale()) return;
    // The verified identity must BE the one login the new private root enumerated; anything else is
    // not proof about this app's profile.
    if (typeof identity.login !== 'string' || identity.login.toLowerCase() !== login.toLowerCase()) {
      throw githubError('account_mismatch');
    }
    if (entry.expectedGithubUserId && String(identity.githubUserId) !== entry.expectedGithubUserId) {
      // A different GitHub identity signed in: the stored account keeps its binding.
      throw githubError('account_mismatch');
    }
    // CLAIM the critical phase synchronously: from here the outcome belongs to `commitPromise`, and
    // a cancel/expiry arriving later must await it instead of claiming the flow was cancelled.
    entry.phase = PHASE_COMMITTING;
    entry.commitPromise = criticalCommit(entry, identity);
    await entry.commitPromise;
  }

  async function onChildClose(entry, code) {
    try {
      // A cancelled/expired flow's exit callback can never commit.
      if (entry.phase !== PHASE_LOGIN) return;
      if (code !== 0) {
        finishTerminalFailure(entry, 'login_interrupted');
        return;
      }
      const generation = ++entry.generation;
      await verifyAndCommit(entry, generation);
    } catch (error) {
      if (entry.phase === PHASE_TERMINAL) return;
      if (entry.phase === PHASE_COMMITTING && entry.commitPromise) {
        await entry.commitPromise; // the claim owns the outcome
        return;
      }
      finishTerminalFailure(entry, safeCode(error, 'network_unavailable'), { retryable: true });
    }
  }

  async function runConnect(entry, { revision, persistedPath }) {
    try {
      const profileId = crypto.randomUUID();
      const configDir = path.join(paths.profileDir, profileId);
      // Register the private managed profile FIRST: the child gets a root this app owns, and the
      // revision this returns is the guard the late completion must still match.
      const registeredRevision = await accounts.registerNativeProfile({
        profileId, configDir, source: 'managed', expectedRevision: revision,
      });
      if (entry.phase !== PHASE_LOGIN) return;
      entry.profileId = profileId;
      entry.configDir = configDir;
      entry.registeredRevision = registeredRevision;
      // The flow's OWN revision is what a human sends back to cancel; it advances with registration
      // and is never the machine's global metadata revision.
      flowMetadata(entry, { profileId, flowRevision: registeredRevision });
      const receipt = await native.resolveNativeGh(persistedPath ? { configuredPath: persistedPath } : {});
      if (entry.phase !== PHASE_LOGIN) return;
      entry.receipt = { path: receipt.path, version: receipt.version };
      const boundary = typeof native.forManagedProfile === 'function'
        ? native.forManagedProfile({ configDir })
        : native;
      const child = await boundary.startLoginChild({ configDir, persistedPath, source: 'managed', spawn });
      if (entry.phase !== PHASE_LOGIN) {
        // The flow moved on while the child was starting: stop it through the SAME instance policy as
        // cancel/expiry, so this late child is never left running and no failure escapes here.
        childStops.stop(child);
        return;
      }
      entry.child = child;
      attachChild(entry, child);
    } catch (error) {
      if (entry.phase !== PHASE_LOGIN) return;
      finishTerminalFailure(entry, safeCode(error, 'cli_missing'));
    }
  }

  /**
   * POST /api/memda/github/accounts/connect and .../:id/reconnect. The target reservation is taken
   * BEFORE the first await, so concurrent clicks share one flow and one child.
   */
  async function startConnect({ expectedAccountId = null, expectedRevision } = {}) {
    const revision = normalizeExpectedRevision(expectedRevision);
    if (expectedAccountId != null && (typeof expectedAccountId !== 'string' || expectedAccountId === '')) {
      throw githubError('invalid_argument');
    }
    const targetKey = expectedAccountId ? `reconnect:${expectedAccountId}` : CONNECT_TARGET;
    const existing = liveFlowFor(targetKey);
    if (existing) return flowResponse(existing);

    const flow = authFlows.createAuthFlow({
      provider: GITHUB_PROVIDER,
      // The durable RECORD outlives the user deadline below, so a persisted `login_expired` result
      // stays readable after the 10-minute deadline fires.
      ttlMs: retentionMs,
      metadata: {
        machineId,
        accountId: expectedAccountId || null,
        flowRevision: revision,
        code: null,
        retryable: false,
        accountHealthy: null,
        userMessage: 'Waiting for GitHub sign-in to finish.',
      },
    });
    const entry = {
      flowId: flow.flowId,
      targetKey,
      phase: PHASE_LOGIN,
      generation: 0,
      child: null,
      timer: null,
      commitPromise: null,
      profileId: null,
      configDir: null,
      registeredRevision: null,
      startRevision: revision,
      receipt: null,
      expectedAccountId: expectedAccountId || null,
      expectedGithubUserId: null,
    };
    openFlows.set(entry.flowId, entry);
    targets.set(targetKey, entry.flowId);
    presentationStore.open(entry.flowId);
    entry.timer = setTimer(() => onExpiry(entry), userTtlMs);
    if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();

    let snapshot;
    try {
      snapshot = await accounts.getSnapshot();
      if (snapshot.revision !== revision) {
        throw githubError('revision_conflict', { machineId, revision: snapshot.revision });
      }
      if (entry.expectedAccountId) {
        const account = await accounts.getAccount(entry.expectedAccountId);
        if (!account) throw githubError('account_unknown');
        if (account.enabled !== true) throw githubError('account_disabled');
        entry.expectedGithubUserId = String(account.githubUserId);
      }
    } catch (error) {
      if (entry.phase !== PHASE_TERMINAL) finishTerminalFailure(entry, safeCode(error, 'network_unavailable'), { retryable: true });
      throw error;
    }
    const persistedPath = snapshot.nativeGh && typeof snapshot.nativeGh.path === 'string'
      ? snapshot.nativeGh.path
      : null;
    // Fire-and-forget: runConnect never rejects (every path ends in a terminal outcome).
    void runConnect(entry, { revision, persistedPath });
    return flowResponse(entry.flowId);
  }

  /**
   * The user-auth deadline. If the flow is already COMMITTING, the claim owns the outcome and this
   * callback must not re-label it (the completed login is reported as completed); otherwise the
   * deadline terminates the flow and kills ONLY its own child.
   */
  function onExpiry(entry) {
    if (entry.phase === PHASE_TERMINAL) return;
    if (entry.phase === PHASE_COMMITTING) {
      void (entry.commitPromise || Promise.resolve());
      return;
    }
    entry.generation += 1;
    killOwnChild(entry);
    finishTerminalFailure(entry, 'login_expired', { retryable: true });
  }

  /** The revisions THIS flow may be cancelled with: its start revision and its registered one. */
  function flowRevisions(entry, flow) {
    const revisions = new Set();
    if (entry) {
      if (Number.isInteger(entry.startRevision)) revisions.add(entry.startRevision);
      if (Number.isInteger(entry.registeredRevision)) revisions.add(entry.registeredRevision);
    }
    const stored = flow && flow.metadata ? flow.metadata.flowRevision : null;
    if (Number.isInteger(stored)) revisions.add(stored);
    return revisions;
  }

  async function cancelFlow({ flowId, expectedRevision } = {}) {
    const revision = normalizeExpectedRevision(expectedRevision);
    if (typeof flowId !== 'string' || flowId === '') throw githubError('invalid_argument');
    // The flow id + this process's own entry are the authority; a flow of another provider, another
    // machine or no entry at all is a 404 for the route, never a cancel.
    const flow = authFlows.getAuthFlow(flowId);
    if (!isOwnGithubFlow(flow)) return null;
    const entry = openFlows.get(flowId);

    // The revision guard is THIS FLOW's own revision, checked before anything is killed, and it
    // is deliberately independent of the machine's global metadata revision — an unrelated mutation
    // elsewhere must never prevent cancelling this flow.
    const revisions = flowRevisions(entry, flow);
    if (revisions.size > 0 && !revisions.has(revision)) {
      throw githubError('revision_conflict', { machineId, revision: [...revisions].sort((a, b) => b - a)[0] });
    }

    if (!entry) {
      // A pending flow with no owned live entry in this process (a restart left it behind): nothing
      // can be killed, so it is failed in place. A flow that is already terminal is just reported.
      if (flow.status !== 'pending') return flowResponse(flowId);
      presentationStore.close(flowId);
      authFlows.failAuthFlow(flowId, ERROR_MESSAGES.login_interrupted, {
        metadata: {
          code: 'login_interrupted',
          retryable: true,
          accountHealthy: false,
          userMessage: ERROR_MESSAGES.login_interrupted,
        },
      });
      return flowResponse(flowId);
    }
    if (entry.phase === PHASE_TERMINAL) return flowResponse(flowId);

    if (entry.phase === PHASE_COMMITTING) {
      // The critical claim was already taken: this cancel LOSES. It must report the real outcome
      // (a completed login is completed, an error is that error) instead of claiming a cancellation
      // that would then be contradicted by an enabled account.
      await entry.commitPromise;
      return flowResponse(flowId);
    }
    entry.generation += 1;
    killOwnChild(entry);
    finishTerminalFailure(entry, 'login_interrupted', {
      retryable: true,
      userMessage: 'The GitHub sign-in was cancelled on this computer.',
    });
    return flowResponse(flowId);
  }

  function getFlow({ flowId } = {}) {
    if (typeof flowId !== 'string' || flowId === '') return null;
    return flowResponse(flowId);
  }

  // ── authenticated reads/actions ────────────────────────────────────────────────────────────

  async function listAccounts() {
    return accounts.listGithubAccounts();
  }

  async function adoptAccount({ nativeProfileId, login, expectedRevision } = {}) {
    const account = await accounts.adoptGithubAccount({ nativeProfileId, login, expectedRevision });
    // The identity is verified and committed; only a projection failure is reported.
    await reportGithubConnection({ required: true });
    return account;
  }

  async function setBinding({ scope, scopeKey, accountId, expectedRevision } = {}) {
    const list = await accounts.setGithubBinding({ scope, scopeKey, accountId, expectedRevision });
    await reportGithubConnection({ required: true });
    return list;
  }

  async function disconnectAccount({ accountId, expectedRevision } = {}) {
    const list = await accounts.disconnectGithubAccount({ accountId, expectedRevision });
    await reportGithubConnection({ required: true });
    return list;
  }

  /**
   * The EXPLICIT, networked verification. It asks `/user` on the selected
   * private account and records the observed outcome under a revision guard. It never starts a
   * login, never guesses a private repository, and never treats 401 as "another account works".
   *
   * The caller's revision is compared BEFORE any private credential lookup or API call, so a
   * stale check spawns nothing; the store re-checks the same guard inside its write queue.
   */
  async function checkAccount({ accountId, expectedRevision } = {}) {
    const revision = normalizeExpectedRevision(expectedRevision);
    if (typeof accountId !== 'string' || accountId === '') throw githubError('invalid_argument');
    const account = await accounts.getAccount(accountId);
    if (!account) throw githubError('account_unknown');
    if (account.enabled !== true) throw githubError('account_disabled');
    if (account.revision !== revision) {
      throw githubError('revision_conflict', { machineId, revision: account.revision });
    }

    let outcome = 'ok';
    let identity = null;
    try {
      const body = await native.withGithubCredential({ accountId, operation: 'user' },
        (token, { apiFetch }) => apiFetch('/user'));
      identity = parseIdentity(body && body.stdout);
      if (!identity || String(identity.githubUserId) !== String(account.githubUserId)) {
        outcome = 'account_mismatch';
        identity = null;
      }
    } catch (error) {
      // 401 -> reconnect_required, 403 -> repo_forbidden/scope_required, 429/5xx/transport ->
      // network_unavailable: an allowlisted code only, never the raw child error.
      outcome = safeCode(error, 'network_unavailable');
    }
    // The checkedAt stamp is minted HERE, never taken from the request body.
    const checkedAt = nowIso();
    const recorded = await accounts.recordGithubApiOutcome({ accountId, outcome, expectedRevision: revision, checkedAt });
    await reportGithubConnection({ required: true });
    return {
      accountId,
      machineId,
      revision: Number.isInteger(recorded.revision) ? recorded.revision : null,
      checkedAt,
      api: { status: outcome, ok: outcome === 'ok', checkedAt },
      cli: { configured: Boolean(account.nativeGh && account.nativeGh.path) },
      mcp: { available: false },
      identity: identity ? { login: identity.login, githubUserId: identity.githubUserId } : null,
    };
  }

  /**
   * Boot reconciliation: a PENDING github flow of THIS machine that has no owned live
   * child in this process was interrupted by the restart. It becomes `login_interrupted`; nothing
   * is respawned. Other providers' and other machines' flows are not touched.
   *
   * @returns {Promise<number>} how many flows were reconciled
   */
  async function reconcilePendingFlows() {
    const pending = typeof authFlows.listAuthFlows === 'function' ? authFlows.listAuthFlows(GITHUB_PROVIDER) : [];
    let reconciled = 0;
    for (const flow of pending) {
      if (!flow || flow.status !== 'pending') continue;
      if (!isOwnGithubFlow(flow)) continue;
      if (openFlows.has(flow.flowId)) continue; // an owned live child still fronts it
      presentationStore.close(flow.flowId);
      authFlows.failAuthFlow(flow.flowId, ERROR_MESSAGES.login_interrupted, {
        metadata: {
          code: 'login_interrupted',
          retryable: true,
          accountHealthy: false,
          userMessage: ERROR_MESSAGES.login_interrupted,
        },
      });
      reconciled += 1;
    }
    return reconciled;
  }

  return {
    machineId,
    flowTtlMs: userTtlMs,
    flowRetentionMs: retentionMs,
    listAccounts,
    startConnect,
    getFlow,
    cancelFlow,
    adoptAccount,
    setBinding,
    disconnectAccount,
    checkAccount,
    reconcilePendingFlows,
    reportGithubConnection,
    // test seam
    _openFlowCount: () => openFlows.size,
    _targetCount: () => targets.size,
    // The bounded cleanup diagnostic: how many OWN-child stops genuinely failed (ESRCH is not one).
    _childStopFailures: () => childStops.failures(),
  };
}

module.exports = {
  createGithubAuthController,
  FLOW_TTL_MS: DEFAULT_USER_TTL_MS,
  GITHUB_PROVIDER,
  parseIdentity,
  safeCode,
};
