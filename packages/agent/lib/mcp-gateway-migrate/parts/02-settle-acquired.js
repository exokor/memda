'use strict';
const S = require('../state');
const isGateway = require('./01-is-gateway');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const DEFAULT_GATEWAY_PORT = 3458;



// Settle EVERY acquired source exactly once (each source's close() is sticky,
// so a second call would be a cached no-op anyway) and CONSUME its actual
// return value. A missing/unrepresentable observation — a non-object return, a
// `{ok:false}` with no usable rows — or a THROWN close becomes the fixed
// `directory-close`/`UNAVAILABLE` row; no raw error, message or path is ever
// read, stored or printed. One failed close never prevents the remaining
// sources from being settled.
function _settleAcquiredSources(acquired) {
  const issues = [];
  for (const source of acquired) {
    let observation = null;
    try {
      observation = source && typeof source.close === 'function' ? source.close() : null;
    } catch {
      observation = null; // a thrown close is an unrepresentable observation
    }
    const consumed = Boolean(observation) && typeof observation === 'object' && observation.ok === true;
    let recorded = false;
    if (!consumed && observation && typeof observation === 'object' && Array.isArray(observation.issues)) {
      for (const row of observation.issues) {
        if (row && typeof row === 'object' && isGateway._pushCleanupIssue(issues, row.phase, row.code)) recorded = true;
      }
    }
    if (!consumed && !recorded) isGateway._pushCleanupIssue(issues, 'directory-close', 'UNAVAILABLE');
  }
  return { ok: issues.length === 0, issues };
}

// The safe primary for a FAILED migration body. A genuine owned
// ClientConfigError keeps its code/class and its own bounded rows; anything
// else — a raw Error, a string, a falsy throw — becomes the existing static
// UPDATE_FAILED. The settlement's fixed rows are merged AFTER the primary's, so
// a cleanup failure can neither replace nor hide the real primary.
//
// The reported code must match what the operation
// ACTUALLY did. When any intended business write already landed — or its
// outcome could not be observed — the truthful fixed code is
// CLIENT_CONFIG_PARTIAL_APPLY ("stopped after a partial write"), never an
// OWNERSHIP_LOST/"nothing was changed" refusal that would misreport a real
// effect. `operationCompleted` is claimed ONLY when every intended business
// write is proven to have finished; a private snapshot having been created is
// evidence, never completion of a business write.
function _migrationBodyFailure(primary, cleanupIssues, progress) {
  const owned = S.isClientConfigError(primary);
  const merged = isGateway._mergeCleanupIssues(owned ? primary.secondaryIssues : null, cleanupIssues);
  const state = progress || { intended: 0, applied: 0, unknown: false };
  const changed = state.unknown || state.applied > 0;
  const completed = state.intended > 0 && !state.unknown && state.applied >= state.intended;
  const options = {};
  if (merged.length) options.secondaryIssues = merged;
  // This rebuild is the LAST step between a per-client refusal and the
  // boot log line, so the primary's own WHICH-client attribution travels with
  // it — otherwise every refusal raised inside the operation would arrive at the
  // log with no client, and the whole point of the token would be lost. Read
  // through the fixed-field reader (never an accessor); only an owned primary
  // has any of these fields to carry. The `refusal` CLASS is carried only where
  // the code stays CLIENT_CONFIG_PARSE_REFUSED (it is meaningless, and refused
  // by the error class, on any other code).
  if (owned) {
    // `attributionOptions` (mcp-client-config.js) is the ONE reader of those two
    // fixed field names: the rebuild cannot lose — and cannot re-spell — the
    // attribution the raising `asClient` attached.
    Object.assign(options, S.attributionOptions(primary));
  }
  if (changed) {
    if (completed) options.operationCompleted = true;
    return new S.ClientConfigError('CLIENT_CONFIG_PARTIAL_APPLY', options);
  }
  // Pre-effect plan refusal: the original typed primary survives unchanged.
  if (owned && primary.operationCompleted === true) options.operationCompleted = true;
  return new S.ClientConfigError(owned ? primary.code : 'CLIENT_CONFIG_UPDATE_FAILED', options);
}

// ---------------------------------------------------------------------------
// Business-write progress. The INTENDED count is fixed from the complete
// plan BEFORE any effect, so a known first write cannot complete unattempted
// later work. The APPLIED truth is consumed from the source that owns it: the returned
// `applied` flag on success, or the source's own sticky `applied` /
// `appliedUnknown` when `replace()` THROWS (movement truth is set by the
// capture immediately after a proven rename, before any later step can fail).
// A private snapshot is EVIDENCE, never a business write: it never moves these
// counters. There is no registry, no extra error field and no new code — the
// progress is local to one operation and only ever selects between the
// existing fixed codes.
// ---------------------------------------------------------------------------

function _writeProgress() {
  return { intended: 0, applied: 0, unknown: false };
}

// The source's OWN outcome truth, read after a throw. An unreadable observation
// is uncertainty — never "unchanged".
function _absorbSourceOutcome(progress, source) {
  try {
    if (source && source.appliedUnknown === true) progress.unknown = true;
    if (source && source.applied === true) progress.applied += 1;
  } catch {
    progress.unknown = true; // a trap/accessor failure is uncertainty, never a clean read
  }
}

// Run ONE intended business write and consume its actual outcome. The error
// itself is never wrapped here: the caller's existing safe-primary policy owns
// that, and this function only records what really happened.
function _businessWrite(progress, source, run) {
  try {
    const outcome = run();
    progress.applied += 1;
    return outcome;
  } catch (error) {
    _absorbSourceOutcome(progress, source);
    throw error;
  }
}

// The body succeeded but settlement did not: the configuration work DID
// complete, so that truth is reported explicitly (operationCompleted:true)
// rather than claiming a clean success.
function _cleanupRequired(cleanupIssues) {
  return new S.ClientConfigError('CLIENT_CONFIG_LOCK_CLEANUP_REQUIRED', {
    secondaryIssues: cleanupIssues,
    operationCompleted: true,
  });
}

// The whole enable operation — snapshot, both client
// file splices, AND the gateway config write — runs inside ONE client-config
// lock hold. A per-file lock/unlock pair around each splice would leave a
// window between the claude.json splice and the codex splice where a
// concurrent writer (CTM's memda-mcp-auto-config.js) could observe/mutate
// half-migrated state; one hold for the whole operation closes that window,
// and the snapshot write already happens before either splice within it.
async function enableGateway({ homeDir, port, lockDir, lockTimeoutMs } = {}) {
  const gatewayPort = Number(port) || DEFAULT_GATEWAY_PORT;
  // ONE hold for the whole operation. Discovery,
  // parsing, admission, planning, the snapshot and every write happen inside
  // it, and the gateway-config collaborator receives the migrator's original
  // captured target plus this hold's DATA context.
  return S.withClientConfigLock(async (context) => {
    const scopedHome = context.homeDir;
    const claudePath = isGateway._claudeJsonPath(scopedHome);
    const codexPath = isGateway._codexTomlPath(scopedHome);
    const gatewayPath = S._gatewayConfigPath(scopedHome);
    // ONE settlement scope from the FIRST acquired resource: each capture is
    // registered as soon as it exists, so a later acquisition failure unwinds
    // every earlier one instead of leaking it.
    const acquired = [];
    // The enable's own business-write progress (never inferred from the
    // snapshot above, which is evidence and not a write).
    const progress = _writeProgress();
    let bodyResult = null;
    let bodyFailure = null;
    let bodyFailed = false;
    try {
      // Each capture/discovery/plan below is ONE client's operation, so
      // its refusal carries that client's token (`asClient`).
      const claudeSource = S.asClient('claude-code', () => S.captureClientConfigFile(claudePath, { mutexContext: context, allowMissing: true }));
      acquired.push(claudeSource);
      const codexSource = S.asClient('codex', () => S.captureClientConfigFile(codexPath, { mutexContext: context, allowMissing: true }));
      acquired.push(codexSource);
      const gatewaySource = S.asClient('gateway-config', () => S.captureClientConfigFile(gatewayPath, { mutexContext: context, allowMissing: true }));
      acquired.push(gatewaySource);
      // Strict, in-hold discovery: a parse/read failure REFUSES (never "empty").
      const discovered = [
        ...(claudeSource.text === null ? [] : S.asClient('claude-code', () => isGateway._discoverClaudeJsonStrict(claudeSource.text))),
        ...(codexSource.text === null ? [] : S.asClient('codex', () => isGateway._discoverCodexTomlStrict(codexSource.text))),
      ];
      const claudeEntries = discovered.filter((entry) => entry.client === 'claude');
      const codexEntries = discovered.filter((entry) => entry.client === 'codex');
      const claudePlan = claudeEntries.length
        ? S.asClient('claude-code', () => isGateway._planClaudeMigration(claudeSource.text, claudeEntries, gatewayPort))
        : { text: claudeSource.text, rows: [] };
      const codexPlan = codexEntries.length
        ? S.asClient('codex', () => isGateway._planCodexMigration(codexSource.text, codexEntries, gatewayPort))
        : { text: codexSource.text, rows: [] };
      const merged = S.asClient('gateway-config', () => isGateway._mergedGatewayConfig(scopedHome, discovered, gatewayPort, {
        claude: claudeSource.text,
        codex: codexSource.text,
        gatewayText: gatewaySource.text,
      }));

      // The LAST pre-effect barrier, in this exact order:
      //   1. re-check EVERY captured source (an earlier step must not have
      //      invalidated any of them, and an absent leaf that appeared in the
      //      meantime is never adopted);
      //   2. let each source that is about to be WRITTEN create and HOLD its
      //      own deferred parent tail. The snapshot writer below legitimately
      //      mkdirs `<home>/.memda` first, so the gateway source must own that
      //      directory BEFORE the snapshot runs — otherwise it would correctly
      //      refuse a component that "appeared" and every enable would stop.
      // A source that is NOT written never prepares (an unneeded absent Codex
      // config is never created).
      const writeClaude = claudePlan.text !== claudeSource.text;
      const writeCodex = codexPlan.text !== codexSource.text;
      // The gateway writer is always an intended boundary, including its verified no-op.
      progress.intended = Number(writeClaude) + Number(writeCodex) + 1;
      claudeSource.revalidate();
      codexSource.revalidate();
      gatewaySource.revalidate();
      if (writeClaude) claudeSource.prepareParents();
      if (writeCodex) codexSource.prepareParents();
      gatewaySource.prepareParents();

      // The ownership evidence is written COMPLETELY before the first config change.
      const rows = [...claudePlan.rows, ...codexPlan.rows];
      let snapshotDir;
      if (rows.length) {
        const timestamp = _timestamp();
        const snapshot = isGateway._writeSnapshot(scopedHome, timestamp, {
          claudeText: claudeSource.text,
          codexText: codexSource.text,
          emittedClaude: claudePlan.text,
          emittedCodex: codexPlan.text,
          entries: rows,
        });
        snapshotDir = snapshot.dir;
      }
      // Ordered application: claude, then codex, then the gateway config. Each
      // step's outcome is consumed, so a failure on a LATER step can never be
      // reported as if nothing had changed.
      if (writeClaude) _businessWrite(progress, claudeSource, () => claudeSource.replace(claudePlan.text));
      if (writeCodex) _businessWrite(progress, codexSource, () => codexSource.replace(codexPlan.text));
      // ALWAYS reach the gateway-config write.
      _businessWrite(progress, gatewaySource, () => S.writeGatewayConfigFile(gatewayPath, merged, gatewaySource.text, {
        source: gatewaySource,
        context,
      }));

      const result = {
        ok: true,
        migrated: rows.length,
        alreadyMigrated: rows.length === 0,
        discovered: discovered.length,
      };
      if (snapshotDir) result.snapshotDir = snapshotDir;
      bodyResult = result;
    } catch (error) {
      bodyFailure = error;
      bodyFailed = true;
    }
    // Settle EACH acquired source exactly once, after success OR failure, and
    // consume its ACTUAL close observation (a source reports a failed close by
    // RETURNING `{ok:false, issues}`, not by throwing).
    const cleanup = _settleAcquiredSources(acquired);
    if (bodyFailed) throw _migrationBodyFailure(bodyFailure, cleanup.issues, progress);
    if (!cleanup.ok) throw _cleanupRequired(cleanup.issues);
    return bodyResult;
  }, { homeDir, lockDir, timeoutMs: lockTimeoutMs });
}

function _timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-') + `-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

// --- disable ---------------------------------------------------------------

// Proof-based restore: each recorded entry is restored ONLY
// when its semantic selector still resolves uniquely AND its whole current
// region byte-matches the exact emitted source we recorded. A user edit inside
// the owned region refuses; unrelated entries/comments/CRLF/Unicode survive.
function _planRestoreWithProof(doc, rows) {
  const ops = [];
  const bySpan = new Map();
  let restored = 0;
  for (const row of rows) {
    const plan = S.planEntryRestore(doc, row);
    if (plan.action === 'refuse') throw new S.ClientConfigError('CLIENT_CONFIG_RESTORE_REFUSED');
    if (plan.action === 'skip') continue;
    const op = { start: plan.start, end: plan.end, replacement: plan.action === 'replace' ? plan.replacement : '' };
    const spanKey = `${op.start}:${op.end}`;
    if (bySpan.has(spanKey)) {
      // An IDENTICAL row recorded twice for the same operation/target/
      // proof coalesces into ONE edit (the two rows agree byte-for-byte). A
      // CONFLICTING replacement for the same span refuses before any effect.
      if (bySpan.get(spanKey) !== op.replacement) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
      continue;
    }
    // Any genuine overlap with a DIFFERENT span is a conflict, never a
    // silently-ordered pair of edits.
    for (const [existingKey] of bySpan) {
      const [start, end] = existingKey.split(':').map(Number);
      if (op.start < end && start < op.end) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
    }
    bySpan.set(spanKey, op.replacement);
    ops.push(op);
    restored += 1;
  }
  if (!ops.length) return { text: doc.text, restored: 0 };
  return { text: S.applySourceEdits(doc.text, ops), restored };
}

// disable() never makes a network call — it is a pure filesystem restore from
// the newest manifest, so it works identically whether the gateway process is
// up, down, or was never started ("disable with gateway down").
// The restore span (read manifest -> splice both client files) is
// wrapped in the same client-config lock enableGateway() uses.
//
// Disable is the single rollback action for BOTH the legacy
// stdio->gateway migration above AND the plugin-routing overrides below —
// revertPluginOverrides() runs unconditionally (it is itself a no-op when
// nothing was ever applied) so `memda-mcp-gateway disable` always undoes
// everything this module has ever written, in one call.
async function disableGateway({ homeDir, lockDir, lockTimeoutMs } = {}) {
  // ONE hold for manifest read + legacy proof-based
  // restore + the private plugin revert (which is NEVER a nested public
  // lock-taking call — that would self-deadlock). The legacy restore is
  // PLANNED first and the plugin revert is composed against its PROSPECTIVE
  // text, so the plugin revert only ever removes entries the legacy restore
  // left in a gateway-routed shape — and BOTH plans are complete before the
  // first physical write (one replacement per document).
  return S.withClientConfigLock(async (context) => {
    const scopedHome = context.homeDir;
    // The reader selects the gateway-enable operation EXPLICITLY, so an
    // own-inject (ensure-memda-entry) record can never become this proof.
    const manifestInfo = S.asClient('gateway-history', () => isGateway._newestManifest(scopedHome, S.OPERATIONS[0]));
    const acquired = [];
    // This disable's own business-write progress — one write per
    // document, consumed so a later physical failure is reported honestly.
    const progress = _writeProgress();
    let restored = 0;
    let reason;
    let snapshotDir;
    let bodyResult = null;
    let bodyFailure = null;
    let bodyFailed = false;
    try {
      const claudeSource = S.asClient('claude-code', () => S.captureClientConfigFile(isGateway._claudeJsonPath(scopedHome), { mutexContext: context, allowMissing: true }));
      acquired.push(claudeSource);
      const codexSource = S.asClient('codex', () => S.captureClientConfigFile(isGateway._codexTomlPath(scopedHome), { mutexContext: context, allowMissing: true }));
      acquired.push(codexSource);
      // EVERY restore is PLANNED here, before the
      // FIRST physical write — the legacy proof-based restore for each client
      // AND the private plugin revert, composed against the PROSPECTIVE
      // Claude-restored text (never the pre-restore original, and never a blind
      // whole-document overwrite). A planning refusal — a corrupted proof, an
      // ambiguous region, a malformed document — therefore has ZERO effect,
      // instead of leaving claude.json rewritten and Codex still routed.
      let claudeText = claudeSource.text;
      let codexText = codexSource.text;
      if (!manifestInfo) {
        reason = 'no_manifest';
      } else {
        const rows = Array.isArray(manifestInfo.manifest.entries) ? manifestInfo.manifest.entries : [];
        if (!rows.length) {
          reason = 'empty_manifest';
        } else {
          const claudeRows = rows.filter((row) => row.client === 'claude');
          const codexRows = rows.filter((row) => row.client === 'codex');
          if (claudeRows.length && claudeText !== null) {
            const plan = S.asClient('claude-code', () => _planRestoreWithProof(S.parseClientConfig(claudeText, { format: 'json' }), claudeRows));
            claudeText = plan.text;
            restored += plan.restored;
          }
          if (codexRows.length && codexText !== null) {
            const plan = S.asClient('codex', () => _planRestoreWithProof(S.parseClientConfig(codexText, { format: 'toml' }), codexRows));
            codexText = plan.text;
            restored += plan.restored;
          }
          snapshotDir = manifestInfo.dir;
        }
      }

      // The plugin revert runs inside the SAME hold and is composed against the
      // PROSPECTIVE claude.json text the plans above produced, so ONE physical
      // replacement per document carries both truths (the legacy restore and
      // the plugin revert) — no second write, no intermediate on-disk state.
      let pluginResult = { ok: true, reverted: 0, reason: 'no_manifest' };
      if (claudeText !== null) {
        const revertPlan = S.asClient('claude-code', () => _planPluginRevertEdits(claudeText, scopedHome));
        pluginResult = { ok: true, reverted: revertPlan.reverted };
        if (revertPlan.reason) pluginResult.reason = revertPlan.reason;
        claudeText = revertPlan.text;
      }

      // PRE-EFFECT BARRIER: each document must still be exactly what the plans
      // above were computed against… and then exactly ONE physical write per
      // document, with each write's outcome consumed (a later physical failure
      // must report honest progress, never "nothing was changed").
      progress.intended = Number(claudeText !== claudeSource.text) + Number(codexText !== codexSource.text);
      claudeSource.revalidate();
      codexSource.revalidate();
      if (claudeText !== claudeSource.text) _businessWrite(progress, claudeSource, () => claudeSource.replace(claudeText));
      if (codexText !== codexSource.text) _businessWrite(progress, codexSource, () => codexSource.replace(codexText));

      const result = { ok: true, restored, pluginResult };
      if (reason) result.reason = reason;
      if (snapshotDir) result.snapshotDir = snapshotDir;
      bodyResult = result;
    } catch (error) {
      bodyFailure = error;
      bodyFailed = true;
    }
    // Settle EACH acquired source exactly once, even when a later acquisition
    // (or any plan/apply step) failed, and consume its ACTUAL close
    // observation instead of discarding it.
    const cleanup = _settleAcquiredSources(acquired);
    if (bodyFailed) throw _migrationBodyFailure(bodyFailure, cleanup.issues, progress);
    if (!cleanup.ok) throw _cleanupRequired(cleanup.issues);
    return bodyResult;
  }, { homeDir, lockDir, timeoutMs: lockTimeoutMs });
}

// ---------------------------------------------------------------------------
// Route
// plugin-bundled MCP servers (context7/playwright today) through the gateway
// by disable+shadow, WITHOUT ever touching the plugin cache. See the
// file header — this reuses the same span-splice/byte-identical-restore
// discipline as the sections above, just against a different pair of JSON regions
// (~/.claude.json's top-level `mcpServers` and every `projects[*]`).
// ---------------------------------------------------------------------------

// A plugin's .mcp.json may be either a FLAT map of serverName->spec
// (playwright/context7's original shape) or the WRAPPER form
// `{"mcpServers": {...}}` (an org helper bundle, newer context7 releases). Both
// are valid Claude Code plugin manifests; only the shape differs. Normalize
// to a flat entries list here so every consumer below sees one shape.
// Degenerate wrapper values (mcpServers: null, an array, a non-object) fall
// through to `mcpConfig` itself rather than throwing, and the subsequent
// per-entry guard (serverValue must be a plain object) then discards them —
// matching the existing "malformed entry -> skipped, not an error" contract.
function _pluginServerEntries(mcpConfig) {
  const map = (mcpConfig && typeof mcpConfig.mcpServers === 'object' && mcpConfig.mcpServers && !Array.isArray(mcpConfig.mcpServers))
    ? mcpConfig.mcpServers
    : mcpConfig;
  return Object.entries(map || {});
}

function _claudeSettingsPath(homeDir) {
  return path.join(isGateway._home(homeDir), '.claude', 'settings.json');
}

function _installedPluginsPath(homeDir) {
  return path.join(isGateway._home(homeDir), '.claude', 'plugins', 'installed_plugins.json');
}

// Read-only enumeration of MCP servers bundled by ENABLED
// Claude Code plugins. Never throws for absent/malformed files — every
// failure mode collapses to []. `installed_plugins.json` needs its top-level
// "version": 2 key (an empirical finding, see mcp-plugin-probe.js) or the
// real claude binary itself treats the file as "no plugins installed"; this
// discovery mirrors that so census output matches what claude actually sees.
function discoverPluginProvidedServers({ homeDir } = {}) {
  const settingsText = isGateway._readTextSafe(_claudeSettingsPath(homeDir));
  const installedText = isGateway._readTextSafe(_installedPluginsPath(homeDir));
  if (settingsText == null || installedText == null) return [];

  let settings;
  let installed;
  try {
    settings = JSON.parse(settingsText);
    installed = JSON.parse(installedText);
  } catch {
    return [];
  }
  if (!installed || installed.version !== 2 || !installed.plugins || typeof installed.plugins !== 'object') return [];
  const enabledPlugins = settings && typeof settings.enabledPlugins === 'object' && !Array.isArray(settings.enabledPlugins)
    ? settings.enabledPlugins
    : {};

  const out = [];
  for (const [pluginKey, enabled] of Object.entries(enabledPlugins)) {
    if (enabled !== true) continue;
    const atIdx = pluginKey.indexOf('@');
    const pluginId = atIdx === -1 ? pluginKey : pluginKey.slice(0, atIdx);
    const marketplace = atIdx === -1 ? '' : pluginKey.slice(atIdx + 1);

    const installEntries = installed.plugins[pluginKey];
    if (!Array.isArray(installEntries) || !installEntries.length) continue;
    const installPath = installEntries[0] && installEntries[0].installPath;
    if (!installPath || typeof installPath !== 'string') continue;

    const mcpText = isGateway._readTextSafe(path.join(installPath, '.mcp.json'));
    if (mcpText == null) continue; // plugin bundles no MCP servers — not an error
    let mcpConfig;
    try {
      mcpConfig = JSON.parse(mcpText);
    } catch {
      continue;
    }
    if (!mcpConfig || typeof mcpConfig !== 'object' || Array.isArray(mcpConfig)) continue;

    for (const [serverName, serverValue] of _pluginServerEntries(mcpConfig)) {
      if (!serverValue || typeof serverValue !== 'object' || Array.isArray(serverValue)) continue;
      const transport = serverValue.url ? 'http' : (typeof serverValue.command === 'string' ? 'stdio' : '');
      out.push({
        name: serverName,
        pluginId,
        marketplace,
        qualifiedName: `plugin:${pluginId}:${serverName}`,
        transport,
        command: typeof serverValue.command === 'string' ? serverValue.command : '',
        args: Array.isArray(serverValue.args) ? serverValue.args.slice() : [],
        managed: isGateway.managedServers().includes(serverName),
      });
    }
  }
  return out;
}

// The regex a plugin-qualified disabledMcpServers entry must match to be
// recognized as OURS on revert (the revertPluginOverrides matching rule:
// "by the two qualifiedNames" — generalized to the whole MANAGED_SERVERS
// whitelist rather than a hardcoded pair, so a future managed plugin server
// is covered without another edit here).
function _managedQualifiedNamePattern() {
  const alternation = isGateway.managedServers().map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`^plugin:[^:]+:(?:${alternation})$`);
}

// Does `url` look like a gateway URL this module would have written for
// `name`, regardless of which port was configured at apply time (revert
// doesn't require the caller to remember the port — the matching rule
// is "gateway URL prefix", not "exact port").
function _looksLikePluginGatewayUrl(url, name) {
  return new RegExp(`^https?://(?:127\\.0\\.0\\.1|localhost):\\d+/mcp/${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(String(url || ''));
}

// Generic "remove these elements" splice, shared by object-key removal
// (elementEnds = each entry's VALUE end offset, in insertion order) and
// array-item removal (elementEnds = each item's own end offset) — both are
// just "an ordered list of elements, each ending right before its own
// trailing comma (or the closing bracket/brace, if last)". Returns one op
// per maximal CONTIGUOUS run of removed indices (never one op per index):
// a naive per-index formula for "is this the list's last element" and "is
// this NOT the last element" disagree on which side owns the separating
// comma, so two ADJACENT single-index ops (e.g. removing indices 2 and 3 of
// a 4-element list, where 3 is the true last element) computed independently
// overlap by exactly the comma between them — corrupting the splice. Merging
// into runs sidesteps that: only the run's own boundary comma-ownership
// matters, not each interior element's.
function _elementRemovalSplice(openPos, elementEnds, removeIdxs) {
  const n = elementEnds.length;
  const sorted = [...removeIdxs].sort((a, b) => a - b);
  const ops = [];
  let i = 0;
  while (i < sorted.length) {
    const lo = sorted[i];
    let hi = lo;
    while (i + 1 < sorted.length && sorted[i + 1] === hi + 1) { hi = sorted[++i]; }
    i++;
    let start;
    let end;
    if (lo === 0 && hi === n - 1) {
      start = openPos;
      end = elementEnds[hi];
    } else if (hi === n - 1) {
      start = elementEnds[lo - 1];
      end = elementEnds[hi];
    } else if (lo === 0) {
      start = openPos;
      end = elementEnds[hi] + 1;
    } else {
      start = elementEnds[lo - 1] + 1;
      end = elementEnds[hi] + 1;
    }
    ops.push({ start, end, replacement: '' });
  }
  return ops;
}

function _pluginSnapshotRoot(homeDir) {
  // Deliberately a SEPARATE directory from _snapshotRoot()/_newestManifest():
  // that lookup scans for the newest dir containing "manifest.json" and feeds
  // disableGateway()'s legacy-migration restore AND enableGateway()'s
  // "config file is gone" regeneration path. If applyPluginOverrides
  // wrote into the SAME root with its own (necessarily entries:[]) manifest,
  // it could become the "newest" manifest and silently make disableGateway()
  // believe there is nothing to restore for the stdio migration — a real
  // regression, not a hypothetical one, since bootAutoMigrate calls
  // enableGateway() then applyPluginOverrides() back to back. A distinct
  // root sidesteps that failure mode entirely rather than special-casing
  // _newestManifest()'s filter.
  return path.join(S._liveDataRoot(homeDir), 'mcp-gateway-plugin-snapshots');
}

// The plugin record: the OLD manifest carried only a timestamp and a path,
// which cannot prove emitted ownership (and is why the old revert fell back to
// a URL lookalike pattern). Each row now records the exact original/emitted
// whole-entry (or whole-array) region plus its semantic selector.
function _writePluginOverrideSnapshot(homeDir, timestamp, claudeText, rows) {
  const dir = path.join(_pluginSnapshotRoot(homeDir), timestamp);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (claudeText != null) fs.writeFileSync(path.join(dir, 'claude.json'), claudeText, { mode: 0o600 });
  const manifest = S.buildOwnershipManifest({
    operation: S.OPERATIONS[1], // plugin-override
    timestamp,
    files: {
      claude: claudeText != null
        ? { path: isGateway._claudeJsonPath(homeDir), hash: isGateway._hashText(claudeText), claudeJsonPath: isGateway._claudeJsonPath(homeDir) }
        : { path: isGateway._claudeJsonPath(homeDir), claudeJsonPath: isGateway._claudeJsonPath(homeDir) },
    },
    entries: Array.isArray(rows) ? rows : [],
  });
  const manifestPath = path.join(dir, 'plugin-overrides-manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return { dir, manifestPath };
}

function _newestPluginManifest(homeDir) {
  const root = _pluginSnapshotRoot(homeDir);
  let dirs;
  try {
    dirs = fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, 'plugin-overrides-manifest.json')));
  } catch {
    return null;
  }
  if (!dirs.length) return null;
  dirs.sort();
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    const dir = path.join(root, dirs[i]);
    const manifestPath = path.join(dir, 'plugin-overrides-manifest.json');
    const text = isGateway._readTextSafe(manifestPath);
    if (text == null) continue;
    let manifest = null;
    try {
      manifest = JSON.parse(text);
    } catch {
      manifest = null;
    }
    if (!manifest || manifest.operation !== S.OPERATIONS[1]) continue; // old/foreign records are read-only/manual
    S.validateOwnershipManifest(manifest, { operation: S.OPERATIONS[1] });
    return { dir, manifestPath, manifest };
  }
  return null;
}

// Proof-based plugin revert: removes ONLY regions whose current bytes still
// exactly match what this module emitted, as recorded per row. There is no
// loopback-URL pattern and no name-only matching, so a user-authored URL
// lookalike or a pre-existing identical disable item is never deleted.
function _planPluginRevertEdits(claudeText, homeDir) {
  const manifestInfo = _newestPluginManifest(homeDir);
  if (!manifestInfo) return { text: claudeText, reverted: 0, reason: 'no_manifest' };
  const rows = Array.isArray(manifestInfo.manifest.entries) ? manifestInfo.manifest.entries : [];
  if (!rows.length) return { text: claudeText, reverted: 0, reason: 'empty_manifest' };
  const doc = S.parseClientConfig(claudeText, { format: 'json' });
  const plan = _planRestoreWithProof(doc, rows);
  if (!plan.restored) return { text: claudeText, reverted: 0 };
  return { text: plan.text, reverted: plan.restored };
}

// Write the user-scope http entries + per-project disable
// keys for every currently-discovered MANAGED_SERVERS plugin server.
// Idempotent: re-running when everything is already correct produces empty
// `written`/`snapshots` and touches no file.
async function applyPluginOverrides({ homeDir, port, dryRun = false, lockDir, lockTimeoutMs } = {}) {
  const gatewayPort = Number(port) || DEFAULT_GATEWAY_PORT;
  const discovered = discoverPluginProvidedServers({ homeDir });
  const managedByName = new Map();
  for (const entry of discovered) {
    if (entry.managed) managedByName.set(entry.name, entry);
  }
  const managedNames = Array.from(managedByName.keys()).sort();
  if (!managedNames.length) {
    return { written: [], snapshots: [], skipped: [{ name: null, reason: 'no_managed_plugin_servers' }] };
  }
  const qualifiedNames = managedNames.map((name) => managedByName.get(name).qualifiedName);

  const claudeJsonPath = isGateway._claudeJsonPath(homeDir);
  const text = isGateway._readTextSafe(claudeJsonPath);
  if (text == null) {
    return { written: [], snapshots: [], skipped: managedNames.map((name) => ({ name, reason: 'no_claude_json' })) };
  }
  let root;
  try {
    root = isGateway._parseJsonSpans(text);
  } catch {
    return { written: [], snapshots: [], skipped: managedNames.map((name) => ({ name, reason: 'malformed_claude_json' })) };
  }

  const written = [];
  const skipped = [];
  const ops = [];

  // (a) user-scope mcpServers[name] -> {type:'http', url: gateway/<name>}.
  const mcpServersNode = isGateway._navigateJson(root, ['mcpServers']);
  if (mcpServersNode && mcpServersNode.isObject) {
    const entryList = Array.from(mcpServersNode.entries.entries());
    // Brand-new keys are batched into ONE op (rather than one op per name):
    // both would-be insert positions ("empty object" or "append after the
    // last pre-existing entry") are computed against this SAME static
    // `entryList` snapshot, so two independent single-name ops targeting the
    // identical offset would collide (no comma between them -> invalid
    // JSON) whenever more than one managed name is newly discovered at once
    // — e.g. context7 AND playwright both new on a first-ever apply.
    const toInsert = [];
    for (const name of managedNames) {
      const url = isGateway._gatewayUrl(gatewayPort, name);
      const replacement = JSON.stringify({ type: 'http', url });
      const existingNode = mcpServersNode.entries.get(name);
      if (existingNode) {
        let existingValue = null;
        try { existingValue = JSON.parse(isGateway._spanText(text, existingNode)); } catch { /* expected: overwrite unparseable value below */ }
        if (existingValue && existingValue.type === 'http' && existingValue.url === url) continue; // already applied
        ops.push({ start: existingNode.start, end: existingNode.end, replacement });
        written.push({ file: 'claude.json', key: `mcpServers.${name}` });
      } else {
        toInsert.push({ name, replacement });
      }
    }
    if (toInsert.length) {
      const insertText = toInsert.map(({ name, replacement }) => `"${name}": ${replacement}`).join(', ');
      if (!entryList.length) {
        // No surrounding whitespace here on purpose: revert's "remove the
        // whole key when it was the object's only entry" splice spans
        // exactly [openPos, value.end) — any decorative trailing "\n  " we
        // add here would survive that splice and break byte-identical
        // revert for a project that started as bare `{}`.
        ops.push({ start: mcpServersNode.start + 1, end: mcpServersNode.start + 1, replacement: insertText });
      } else {
        const lastEnd = entryList[entryList.length - 1][1].end;
        ops.push({ start: lastEnd, end: lastEnd, replacement: `, ${insertText}` });
      }
      for (const { name } of toInsert) written.push({ file: 'claude.json', key: `mcpServers.${name}` });
    }
  } else {
    for (const name of managedNames) skipped.push({ name, reason: 'no_mcpServers_object' });
  }

  // (b) merge the qualifiedNames into EVERY existing projects[*].disabledMcpServers.
  const projectsNode = isGateway._navigateJson(root, ['projects']);
  if (projectsNode && projectsNode.isObject) {
    for (const projectKey of isGateway._objectKeys(projectsNode)) {
      const projectNode = projectsNode.entries.get(projectKey);
      if (!projectNode || !projectNode.isObject) continue;
      const disabledNode = projectNode.entries.get('disabledMcpServers');
      let existingValues = [];
      if (disabledNode && disabledNode.isArray) {
        existingValues = disabledNode.items.map((it) => it.value);
      }
      const missing = qualifiedNames.filter((q) => !existingValues.includes(q));
      if (!missing.length) continue; // this project already has both — dedupe on re-apply
      const insertText = missing.map((q) => JSON.stringify(q)).join(', ');
      if (disabledNode && disabledNode.isArray) {
        if (!disabledNode.items.length) {
          ops.push({ start: disabledNode.start + 1, end: disabledNode.start + 1, replacement: insertText });
        } else {
          const lastEnd = disabledNode.items[disabledNode.items.length - 1].end;
          ops.push({ start: lastEnd, end: lastEnd, replacement: `, ${insertText}` });
        }
      } else {
        const arrText = `[${insertText}]`;
        const projectEntryList = Array.from(projectNode.entries.entries());
        if (!projectEntryList.length) {
          // Same reasoning as the mcpServers empty-object branch above: no
          // decorative whitespace, so revert's whole-key-removal splice
          // (openPos..value.end) leaves a bare `{}` behind, byte-identical
          // to the pre-apply state.
          ops.push({ start: projectNode.start + 1, end: projectNode.start + 1, replacement: `"disabledMcpServers": ${arrText}` });
        } else {
          const lastEnd = projectEntryList[projectEntryList.length - 1][1].end;
          ops.push({ start: lastEnd, end: lastEnd, replacement: `,\n      "disabledMcpServers": ${arrText}` });
        }
      }
      written.push({ file: 'claude.json', key: `projects.${projectKey}.disabledMcpServers` });
    }
  }

  if (dryRun) return { written, snapshots: [], skipped };
  if (!ops.length) return { written, snapshots: [], skipped };

  // The plan above was computed against `text`. The
  // effect boundary re-captures the physical target, REFUSES when the bytes
  // moved (no silent rewrite of a document the plan never saw), writes the
  // ownership records completely BEFORE the config change, and then performs
  // one physical-target replacement.
  return S.withClientConfigLock((context) => {
    const source = S.captureClientConfigFile(claudeJsonPath, { mutexContext: context, allowMissing: true });
    try {
      if (source.text === null || source.text !== text) throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
      const emitted = isGateway._applySplices(text, ops);
      const originalDoc = S.parseClientConfig(text, { format: 'json' });
      const emittedDoc = S.parseClientConfig(emitted, { format: 'json' });
      // Pass the ESTABLISHED edit list so a creation row's removable
      // span is exactly the bytes this call inserted (trivia included).
      const rows = _buildPluginOwnershipRows(originalDoc, emittedDoc, written, { preText: text, edits: ops });
      const timestamp = _timestamp();
      const { manifestPath } = _writePluginOverrideSnapshot(context.homeDir, timestamp, text, rows);
      source.replace(emitted);
      return { written, snapshots: [manifestPath], skipped };
    } finally {
      source.close();
    }
  }, { homeDir, lockDir, timeoutMs: lockTimeoutMs });
}

// Records, per planned write, the whole region this module owns: the global
// `mcpServers.<name>` property, or a project's whole `disabledMcpServers`
// array. The array is recorded as ONE contiguous fully-owned region, which is
// deliberately stricter than item-level anchors: a user edit inside the array
// refuses the revert instead of risking deletion of an item we do not own.
function _buildPluginOwnershipRows(originalDoc, emittedDoc, written, { preText, edits } = {}) {
  const rows = [];
  const seen = new Set();
  for (const item of written) {
    const parts = String(item.key).split('.');
    const selector = parts[0] === 'mcpServers'
      ? ['mcpServers', parts.slice(1).join('.')]
      : ['projects', parts.slice(1, -1).join('.'), 'disabledMcpServers'];
    const key = selector.join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    // The shared leaf builds the COMPLETE finite row: presence transition plus
    // (for a creation) the exact separator boundary this call owns. When the
    // establishing edit list is known, the boundary is derived from the EDIT
    // itself so call-inserted trivia is owned and the restore is byte-exact.
    let creationBoundary = null;
    if (typeof preText === 'string' && Array.isArray(edits) && !originalDoc.entryRegion(selector)) {
      creationBoundary = S.creationBoundaryEvidence(preText, edits, selector);
    }
    rows.push(S.entryEvidence(originalDoc, emittedDoc, selector, {
      client: 'claude',
      scope: selector[0] === 'projects' ? `project:${selector[1]}` : 'global',
      name: selector[0] === 'projects' ? 'disabledMcpServers' : selector[1],
      creationBoundary,
    }));
  }
  return rows;
}

// Exact inverse of applyPluginOverrides — removes ONLY the
// entries/values this module's convention adds (matching rules above),
// never a manifest replay. That is deliberate: this must also clean up
// disabledMcpServers keys added later by mcp-integration.js's per-session
// ensure, which applyPluginOverrides never touched directly.
async function revertPluginOverrides({ homeDir, lockDir, lockTimeoutMs } = {}) {
  // This public wrapper takes its OWN single hold
  // when called independently (disableGateway plans the same revert inside ITS
  // hold via the private `_planPluginRevertEdits`, never through this wrapper).
  return S.withClientConfigLock((context) => {
    const scopedHome = context.homeDir;
    const claudeJsonPath = isGateway._claudeJsonPath(scopedHome);
    const source = S.asClient('claude-code', () => S.captureClientConfigFile(claudeJsonPath, { mutexContext: context, allowMissing: true }));
    try {
      if (source.text === null) return { ok: true, reverted: 0, reason: 'no_claude_json' };
      let plan;
      try {
        plan = S.asClient('claude-code', () => _planPluginRevertEdits(source.text, scopedHome));
      } catch (error) {
        if (S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_RESTORE_REFUSED') throw error;
        if (S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_PARSE_REFUSED') {
          return { ok: true, reverted: 0, reason: 'malformed_claude_json' };
        }
        throw error;
      }
      if (!plan.reverted) return { ok: true, reverted: 0, ...(plan.reason ? { reason: plan.reason } : {}) };
      source.replace(plan.text);
      return { ok: true, reverted: plan.reverted };
    } finally {
      source.close();
    }
  }, { homeDir, lockDir, timeoutMs: lockTimeoutMs });
}

// --- status ------------------------------------------------------------------

function gatewayStatus({ homeDir, port, fetchStatus } = {}) {
  const gatewayPort = Number(port) || DEFAULT_GATEWAY_PORT;
  // Read-only status stays observational: strict discovery THROWS on a
  // malformed client file, so report that as drift-unknown instead of letting
  // a status probe escalate into a failure (mutators stay strict).
  let discovered = [];
  let discoveryError = null;
  try {
    discovered = isGateway.discoverMigratableServers({ homeDir });
  } catch (error) {
    if (!S.isClientConfigError(error)) throw error;
    discoveryError = error.code;
  }
  const gatewayConfig = isGateway.readGatewayConfig(homeDir);
  // discoverMigratableServers() only ever returns entries STILL in stdio
  // form, so every hit here is un-migrated drift by construction.
  const drift = discovered.map((entry) => ({
    client: entry.client,
    scope: entry.scope,
    name: entry.name,
    status: 'stdio',
  }));
  const migratedNames = gatewayConfig && gatewayConfig.servers ? Object.keys(gatewayConfig.servers) : [];
  const result = { port: gatewayPort, gatewayConfig, drift, migratedNames };
  if (discoveryError) result.discoveryRefused = discoveryError;
  if (typeof fetchStatus === 'function') {
    return Promise.resolve(fetchStatus({ port: gatewayPort })).then((live) => ({ ...result, live }));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Boot auto-migrate hook
// ---------------------------------------------------------------------------

// Reuses the SAME primary-vs-transient predicate as
// packages/agent/server.js:autoConfigureMemdaMcp (mcp-integration.js:44-45, via
// getMcpAutoConfigSkipReason) — a non-empty skip reason means "not the
// primary daemon" (dev/test/transient instance) and the boot hook must
// hard-skip, same as autoConfigureMemdaMcp does. `isPrimary` is injectable
// (boolean or predicate function) so tests never invoke this with a real
// home / real process.env.
async function bootAutoMigrate({ homeDir, port, env = process.env, isPrimary } = {}) {
  const primary = typeof isPrimary === 'function'
    ? isPrimary(env)
    : (typeof isPrimary === 'boolean' ? isPrimary : !S.getMcpAutoConfigSkipReason(env));
  if (!primary) return { ok: true, skipped: true, reason: 'not_primary' };

  const gatewayEnabled = String(env.MEMDA_MCP_GATEWAY || '') !== '0';
  if (gatewayEnabled) {
    const result = await enableGateway({ homeDir, port });
    // applyPluginOverrides only makes sense once the gateway itself is
    // (re)enabled — routing plugin traffic at a gateway we just told to stay
    // OFF would point context7/playwright at a dead backend. The disable
    // branch below already reverts these overrides via disableGateway().
    if (String(env.MEMDA_MCP_PLUGIN_ROUTING || '') !== '0') {
      const pluginResult = await applyPluginOverrides({ homeDir, port });
      return { ok: true, action: 'enable', result, pluginResult };
    }
    return { ok: true, action: 'enable', result };
  }
  return { ok: true, action: 'disable', result: await disableGateway({ homeDir }) };
}
exports._settleAcquiredSources = _settleAcquiredSources;
exports._migrationBodyFailure = _migrationBodyFailure;
exports._writeProgress = _writeProgress;
exports._absorbSourceOutcome = _absorbSourceOutcome;
exports._businessWrite = _businessWrite;
exports._cleanupRequired = _cleanupRequired;
exports.enableGateway = enableGateway;
exports._timestamp = _timestamp;
exports._planRestoreWithProof = _planRestoreWithProof;
exports.disableGateway = disableGateway;
exports._pluginServerEntries = _pluginServerEntries;
exports._claudeSettingsPath = _claudeSettingsPath;
exports._installedPluginsPath = _installedPluginsPath;
exports.discoverPluginProvidedServers = discoverPluginProvidedServers;
exports._managedQualifiedNamePattern = _managedQualifiedNamePattern;
exports._looksLikePluginGatewayUrl = _looksLikePluginGatewayUrl;
exports._elementRemovalSplice = _elementRemovalSplice;
exports._pluginSnapshotRoot = _pluginSnapshotRoot;
exports._writePluginOverrideSnapshot = _writePluginOverrideSnapshot;
exports._newestPluginManifest = _newestPluginManifest;
exports._planPluginRevertEdits = _planPluginRevertEdits;
exports.applyPluginOverrides = applyPluginOverrides;
exports._buildPluginOwnershipRows = _buildPluginOwnershipRows;
exports.revertPluginOverrides = revertPluginOverrides;
exports.gatewayStatus = gatewayStatus;
exports.bootAutoMigrate = bootAutoMigrate;
