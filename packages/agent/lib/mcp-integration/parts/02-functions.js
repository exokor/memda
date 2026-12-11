'use strict';
const S = require('../state');
const functions1 = require('./01-functions');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
// See parts/01-functions.js — the ancestor-directory walk's POSIX/win32 split.
const { isWindows } = require('@memda/shared/platform/secure-fs.js');
const { WIN32, homeDir: homeDirectory, isUnder } = require('@memda/shared/platform/fs-path.js');
const MEMDA_SERVER_NAME = 'memda';

// "the named script does not exist" is ENOENT (the script itself is gone) or ENOTDIR (a
// parent is not a directory) — and NOTHING else. Any other stat error (EACCES/EPERM/EIO, a timeout)
// keeps today's CLIENT_CONFIG_CONFLICT, so an unmounted or unreadable drive is never reclaimed by a
// re-install. `ops` is the filesystem seam (`scopedOpts.fsOps` in tests, the real `fs` in production).
function _scriptAbsent(script, ops) {
  try {
    ops.statSync(script);
    return false;
  } catch (error) {
    const code = error && error.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

// May this install ADOPT the existing `memda` entry? Only when it is own-shaped, names a
// `memda-mcp-stdio.js`, and that script does not exist (a DELETED install). The stat is taken HERE, by
// the caller's own lock hold, through the same filesystem seam the module's captures use.
function _adoptStaleOwnEntry(doc, ops) {
  const script = functions1._staleStdioScript(doc.valueAt(['mcpServers', MEMDA_SERVER_NAME]));
  return script !== null && _scriptAbsent(script, ops);
}

// The finite own-transition shape for one parsed JSON client document — the
// recorded RAW command swap or the recorded RAW stdio script swap (an earlier install root).
// Shape only: the prior-own proof is consulted by the caller, under the same lock hold.
function _ownTransitionShape(doc, expected, authority, ownHttpUrl) {
  const entry = doc.valueAt(['mcpServers', MEMDA_SERVER_NAME]);
  return functions1._ownCommandTransition(entry, 'json', expected, authority, ownHttpUrl)
    || functions1._ownScriptTransition(entry, 'json', expected, authority, ownHttpUrl);
}

// A refused own `memda` entry is re-thrown carrying its FIXED location triple —
// the client token, the constant entry name and the target's fixed config-file LABEL. That is what makes
// the refusal actionable ("the \"memda\" entry in ~/.claude.json …") without ever carrying a real path,
// an entry name or a command read from the user's document: all three fields are closed vocabularies
// validated by the ClientConfigError constructor.
//
// Wrapped ONLY around the two own-entry planners (`_planOwnJsonEntryEdits`, `_planCodexTarget`) and the
// own-entry EVIDENCE rows (`_ownershipRecordsForJob`, see `_locatedOwnEntryEvidence`). The session-plugin /
// disabledMcpServers layout refusals are a DIFFERENT conflict and are never relabelled as the own entry.
//
// The other located refusal gets the same triple. `entryEvidence`
// raises CLIENT_CONFIG_OWNERSHIP_LOST when an own `memda` region cannot be proven
// (mcp-client-config/parts/02-is-supported.js:790/:818) with NO file and NO entry, so the installer printed
// `MCP setup failed: client configuration ownership could not be proven; nothing was changed` — no file, no
// remedy. Both codes name the same class of failure (an own entry this install cannot claim), so both carry
// the location; the ORIGINAL code is preserved, never rewritten. A caller with no target is left untouched
// (the label vocabulary would refuse an unmapped id, masking the real refusal).
function _ownEntryLocationError(target, error) {
  if (!target) return error;
  if (!S.isClientConfigError(error) || (error.code !== 'CLIENT_CONFIG_CONFLICT' && error.code !== 'CLIENT_CONFIG_OWNERSHIP_LOST')) return error;
  if (error.entry !== undefined && error.configFile !== undefined) return error;
  return new S.ClientConfigError(error.code, {
    client: functions1._targetClient(target),
    entry: MEMDA_SERVER_NAME,
    configFile: functions1._targetConfigFileLabel(target),
  });
}

function _locatedOwnEntryConflict(target, plan) {
  try {
    return plan();
  } catch (error) {
    throw _ownEntryLocationError(target, error);
  }
}

// The second surface — the own-entry evidence rows collected by `_writeEnsureSnapshot` BEFORE any
// effect ("nothing was changed"), which is where the native install run 2 refused.
function _locatedOwnEntryEvidence(target, plan) {
  try {
    return plan();
  } catch (error) {
    throw _ownEntryLocationError(target, error);
  }
}

function ensureAgentMemoryInstructions(memdaPort, opts = {}) {
  const homeDir = opts.homeDir;
  const results = [];
  try {
    const scopedOpts = S.scopedOwnRuntime(opts);
    for (const target of S.AGENT_INSTRUCTION_TARGETS) {
      results.push(functions1._ensureInstructionTarget(target, homeDir, memdaPort, scopedOpts));
    }
  } catch (error) {
    throw functions1._instructionWriteRefusal(error);
  }
  return results;
}

function detectMcpIntegrations(memdaPort, opts = {}) {
  // The own DATA tuple is captured ONCE for the whole status sweep.
  const scopedOpts = S.scopedOwnRuntime(opts);
  const results = S.MCP_TARGETS.map((target) => {
    const paths = functions1._targetPaths(target, scopedOpts);
    if (!functions1._isDetected(target, scopedOpts)) return { kind: 'mcp_config', tool: target.tool, status: 'not_installed' };
    if (target.kind === 'codex-toml') return functions1._codexStatus(target, paths.configPath, memdaPort, scopedOpts);
    return functions1._jsonStatus(target, paths.configPath, memdaPort, scopedOpts);
  });
  const legacyPath = functions1._legacyClaudeProjectPath(scopedOpts.homeDir);
  if (legacyPath && fs.existsSync(legacyPath)) {
    results.push({
      kind: 'mcp_config',
      tool: 'Claude Code Legacy',
      status: 'unsupported_config_path',
      configPath: legacyPath,
      expectedConfigPath: scopedOpts.includeProjectConfigs && functions1._projectDir(scopedOpts)
        ? path.join(functions1._projectDir(scopedOpts), '.mcp.json')
        : path.join(functions1._home(scopedOpts.homeDir), '.claude.json'),
    });
  }
  return results;
}

function _pluginRoutingFlagEnabled(env = process.env) {
  // Same default-ON style as every other MEMDA_* lever in this file/
  // mcp-gateway-migrate.js: absent or anything other than the literal '0'
  // means enabled.
  return String(env.MEMDA_MCP_PLUGIN_ROUTING || '').trim() !== '0';
}

// The per-session half of applyPluginOverrides — ensures the
// LAUNCHING session's own project key (realpath'd cwd) carries the managed
// plugin-qualified disabledMcpServers names, closing the "new project key
// applyPluginOverrides never saw" gap. This is the ONE place in the
// per-session ensure path allowed to create a brand-new projects[] entry —
// applyPluginOverrides itself never does that (it only merges into EXISTING
// entries). Without `opts.cwd` (today's CTM readiness-publish
// caller has no session cwd) it degrades to the applyPluginOverrides shape:
// merge into every EXISTING projects[] key, create none. Because that caller
// runs before each launch, a brand-new project dir self-heals one launch
// after claude first creates its key — the drift window is exactly the first
// session in a never-before-seen cwd.
//
// mcp-gateway-migrate.js is require()'d lazily here (not at module top) so this file
// stays a leaf its own consumers can require without pulling in the gateway-migrate
// surface at load time — a later step moved the one thing
// mcp-gateway-migrate.js needed from THIS module (getMcpAutoConfigSkipReason) to the
// shared leaf lib/mcp-auto-config-policy.js, so this is no longer a load-order cycle,
// just an intentionally deferred require.
// The session-plugin plan runs INSIDE the caller's one
// hold — gateway existence, plugin discovery and cwd derivation all happen
// under the lock now (they used to run before it), and the write is a
// validated source splice rather than a whole-file JSON.stringify rewrite.
// Returns { row, source, emitted } like the other planners, or null.
function _planSessionPluginRouting(opts) {
  if (!_pluginRoutingFlagEnabled(opts.env || process.env)) return null;
  const homeDir = opts.homeDir;
  const gatewayConfigPath = S.gatewayPathsFor(homeDir, opts.env || process.env).configPath;
  if (!fs.existsSync(gatewayConfigPath)) return null; // gateway never enabled — nothing to route through

  const { discoverPluginProvidedServers } = require('../../mcp-gateway-migrate');
  const qualifiedNames = discoverPluginProvidedServers({ homeDir })
    .filter((entry) => entry.managed)
    .map((entry) => entry.qualifiedName);
  if (!qualifiedNames.length) return null;

  let realCwd = null;
  if (opts.cwd) {
    try {
      realCwd = fs.realpathSync(opts.cwd);
    } catch {
      realCwd = opts.cwd; // fall back to the given cwd if realpath throws
    }
  }
  return { qualifiedNames, realCwd, homeDir };
}

// PURE: the session-plugin routing edits for ONE parsed `.claude.json`. Records
// ONLY what this call newly inserts (the exact qualified names as items, plus
// the scope structure it had to create); a PREEXISTING equal item is never
// owned. Returns null when there is nothing to do.
function _planSessionPluginEdits(doc, { qualifiedNames, realCwd }) {
  {
    const projects = doc.valueAt(['projects']);
    if (projects !== null && projects !== undefined && !S.isPlainObject(projects)) {
      throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
    }
    const edits = [];
    let touched = 0;
    const touchedKeys = [];
    const insertedByKey = [];
    // Every EXISTING project key gets the merge (the no-cwd maintenance shape).
    for (const key of Object.keys(projects || {})) {
      const project = projects[key];
      if (!S.isPlainObject(project)) continue;
      const planned = _planDisabledMcpServersMerge(doc, ['projects', key], qualifiedNames);
      if (planned) {
        edits.push(...planned.edits);
        touched += 1;
        touchedKeys.push(key);
        insertedByKey.push({ project: key, inserted: planned.inserted });
      }
    }
    // The launching session's cwd may additionally CREATE its key (the one
    // sanctioned creation site).
    let createdKey = false;
    if (realCwd && !Object.prototype.hasOwnProperty.call(projects || {}, realCwd)) {
      const arrayText = `[${qualifiedNames.map((q) => JSON.stringify(q)).join(', ')}]`;
      const member = `${JSON.stringify('disabledMcpServers')}: ${arrayText}`;
      const projectNames = projects ? doc.memberNames(['projects']) : [];
      if (!projects || !projectNames.length) {
        const inner = projects ? doc.objectInnerStart(['projects']) : null;
        const memberText = `${JSON.stringify(realCwd)}: { ${member} }`;
        if (inner === null) {
          // No `projects` object at all: add one to the root object.
          const rootNames = doc.memberNames([]);
          const rootMember = `${JSON.stringify('projects')}: { ${memberText} }`;
          const insertAt = rootNames.length
            ? doc.memberPropertyRegion([], rootNames[rootNames.length - 1]).end
            : doc.objectInnerStart([]);
          edits.push({ start: insertAt, end: insertAt, replacement: `${rootNames.length ? ', ' : ''}${rootMember}` });
        } else {
          edits.push({ start: inner, end: inner, replacement: memberText });
        }
      } else {
        const last = doc.memberPropertyRegion(['projects'], projectNames[projectNames.length - 1]);
        edits.push({ start: last.end, end: last.end, replacement: `, ${JSON.stringify(realCwd)}: { ${member} }` });
      }
      touched += 1;
      touchedKeys.push(realCwd);
      createdKey = true;
    }
    if (!touched) return null;
    if (createdKey) insertedByKey.push({ project: realCwd, inserted: qualifiedNames.slice() });
    return { edits, touched, touchedKeys, createdKey, insertedByKey };
  }
}

// Reparse the composed document and prove the intended merge landed in every
// project this plan touched, in the SAME emitted text the orchestrator will
// write (verify intended semantics before any effect).
function _verifySessionPluginEdits(emitted, planned, qualifiedNames) {
  const emittedDoc = S.parseClientConfig(emitted, { format: 'json' });
  const emittedProjects = emittedDoc.valueAt(['projects']);
  for (const key of planned.touchedKeys) {
    const project = emittedProjects && emittedProjects[key];
    if (!S.isPlainObject(project) || !Array.isArray(project.disabledMcpServers)) {
      throw new S.ClientConfigError('CLIENT_CONFIG_PARTIAL_APPLY');
    }
    for (const qualified of qualifiedNames) {
      if (project.disabledMcpServers.includes(qualified)) continue;
      throw new S.ClientConfigError('CLIENT_CONFIG_PARTIAL_APPLY');
    }
  }
}

// Plan the merge of `qualifiedNames` into one project object's
// disabledMcpServers array, preserving every unrelated member and any
// pre-existing item (including a pre-existing identical qualified item).
function _planDisabledMcpServersMerge(doc, projectPath, qualifiedNames) {
  const project = doc.valueAt(projectPath);
  if (!S.isPlainObject(project)) return null;
  const hasKey = Object.prototype.hasOwnProperty.call(project, 'disabledMcpServers');
  if (hasKey && !Array.isArray(project.disabledMcpServers)) {
    throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT'); // unknown affected layout
  }
  const existing = hasKey ? project.disabledMcpServers : [];
  if (existing.some((item) => typeof item !== 'string')) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
  const missing = qualifiedNames.filter((name) => !existing.includes(name));
  // `inserted` is EXACTLY the set of fully qualified names this call appends: a
  // preexisting equal item is never claimed as ours (section E/H).
  if (!missing.length) return null;
  const appended = missing.map((name) => JSON.stringify(name)).join(', ');
  let edits;
  if (hasKey) {
    if (!existing.length) {
      // `"disabledMcpServers": []` → fill the empty array in place.
      const arrayStart = doc.memberValueRegion(projectPath, 'disabledMcpServers').start;
      edits = [{ start: arrayStart + 1, end: arrayStart + 1, replacement: appended }];
    } else {
      const region = doc.memberPropertyRegion(projectPath, 'disabledMcpServers');
      const arrayEnd = region.end;
      edits = [{ start: arrayEnd - 1, end: arrayEnd - 1, replacement: `, ${appended}` }];
    }
  } else {
    const names = doc.memberNames(projectPath);
    const member = `${JSON.stringify('disabledMcpServers')}: [${appended}]`;
    if (!names.length) {
      const inner = doc.objectInnerStart(projectPath);
      edits = [{ start: inner, end: inner, replacement: member }];
    } else {
      const last = doc.memberPropertyRegion(projectPath, names[names.length - 1]);
      edits = [{ start: last.end, end: last.end, replacement: `, ${member}` }];
    }
  }
  return { edits, inserted: missing };
}

function _ownershipRecordsForJob(job) {
  const records = [];
  if (!job.source || job.emitted === null) return records;
  // The own entry's target, so an unprovable own region is refused WITH its location. A
  // session-plugin-only job has no members and no own entry, so it carries no target and is untouched.
  const ownTarget = job.kind === 'toml' ? job.target : (job.members[0] && job.members[0].target);
  if (job.kind === 'toml') {
    const originalDoc = job.source.text === null ? null : S.parseClientConfig(job.source.text, { format: 'toml' });
    const emittedDoc = S.parseClientConfig(job.emitted, { format: 'toml' });
    const identity = functions1._ownEvidenceIdentity({ format: 'toml', tool: job.row.tool });
    records.push(_locatedOwnEntryEvidence(ownTarget, () => S.entryEvidence(originalDoc, emittedDoc, identity.selector, identity)));
    return records;
  }
  const originalDoc = job.source.text === null ? null : S.parseClientConfig(job.source.text, { format: 'json' });
  const emittedDoc = S.parseClientConfig(job.emitted, { format: 'json' });
  if (job.action === 'added' || job.action === 'updated') {
    const identity = functions1._ownEvidenceIdentity({ format: 'json' });
    const selector = identity.selector;
    // A creation row's removal evidence must be the EXACT bytes this call
    // inserted (comma/newline/indent included), so the restore is byte-exact.
    const creationBoundary = job.action === 'added' && Array.isArray(job.ownEdits)
      ? S.creationBoundaryEvidence(job.ownPreText, job.ownEdits, selector)
      : null;
    records.push(_locatedOwnEntryEvidence(ownTarget, () => S.entryEvidence(originalDoc, emittedDoc, selector, {
      ...identity,
      creationBoundary,
    })));
  }
  // Session-plugin rows bind ONLY the newly inserted qualified items, under the
  // disabledMcpServers selector — never the own-entry selector.
  if (job.pluginPlan) {
    for (const entry of job.pluginPlan.insertedByKey || []) {
      const selector = ['projects', entry.project, 'disabledMcpServers'];
      const creationBoundary = Array.isArray(job.pluginPlan.edits)
        ? S.creationBoundaryEvidence(job.pluginPreText, job.pluginPlan.edits, selector)
        : null;
      const record = S.entryEvidence(originalDoc, emittedDoc, selector, {
        client: 'claude',
        scope: `project:${entry.project}`,
        name: 'disabledMcpServers',
        creationBoundary,
      });
      records.push(Object.assign(record, { inserted: entry.inserted.slice() }));
    }
  }
  return records;
}

function _writeEnsureSnapshot(homeDir, jobs, env) {
  const records = [];
  const files = {};
  const copies = [];
  for (const job of jobs) {
    const jobRecords = job.source ? _ownershipRecordsForJob(job) : [];
    for (const record of jobRecords) records.push(record);
    if (job.source && job.emitted !== null) {
      const logicalPath = job.logicalPath;
      const originalText = job.source.text === null
        ? (job.kind === 'toml' ? '' : S.emptyJsonDocumentText())
        : job.source.text;
      // The additive PHYSICAL binding. Two clients can share one logical spelling and
      // one selector, so a later operation may only treat a prior record as its own emitted evidence
      // when the row binds the SAME physical target it is about to rewrite. A record written before
      // this field existed carries no binding and stays manual/refused.
      files[logicalPath] = {
        path: logicalPath,
        hash: crypto.createHash('sha256').update(originalText).digest('hex'),
        physicalPath: job.source.targetPath,
      };
      copies.push({ path: logicalPath, text: originalText });
    }
  }
  if (!records.length) return null;

  // The snapshot root must be a real private parent chain; the leaf directory is
  // created EXCLUSIVELY at 0700 and every original is written wx at 0600, so a
  // partial/interfered-with snapshot can never be mistaken for a valid one.
  const { snapshotRoot, ownedBoundary } = S.gatewayPathsFor(homeDir, env);
  _ensurePrivateDirectory(snapshotRoot, ownedBoundary);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-') + `-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const dir = path.join(snapshotRoot, timestamp);
  fs.mkdirSync(dir, { mode: 0o700 });
  copies.forEach((copy, index) => {
    fs.writeFileSync(path.join(dir, `original-${index}.txt`), copy.text, { mode: 0o600, flag: 'wx' });
  });
  const manifest = S.buildOwnershipManifest({ operation: S.OPERATIONS[2], timestamp, files, entries: records });
  const manifestPath = path.join(dir, 'manifest.json');
  // The manifest is written LAST and exclusively: an incomplete snapshot (no
  // manifest) is never usable as restore proof.
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return manifestPath;
}

// A real, non-symlinked directory chain (created 0700 where missing), admitted
// relative to the OWNED boundary: below it every component must be a real
// current-UID directory that is not group/other writable; above it the
// filesystem is the system's, so root-owned real ancestors (`/`, `/private`,
// a sticky `/tmp`) are legitimate and are never required to belong to the user.
// No recursive overwrite of an unadmitted path is ever performed.
function _ensurePrivateDirectory(dirPath, boundary, { platform = process.platform, fs: ops = fs, home = homeDirectory() } = {}) {
  const ownedRoot = path.resolve(boundary);
  const target = path.resolve(dirPath);
  if (isWindows(platform)) {
    // NTFS carries no uid/mode. The chain must stay inside the profile root boot verified,
    // no component may be a link, and the missing tail is created exactly as on POSIX.
    if (!isUnder(target, home, WIN32)) throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
    const parsed = path.parse(target);
    let win = parsed.root;
    for (const part of target.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
      win = path.join(win, part);
      try {
        ops.lstatSync(win);
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
        ops.mkdirSync(win); // NTFS carries no mode; the verified root's ACL is the only law there
      }
    }
    functions1._assertNoLinkAncestors(target, ops);
    return dirPath;
  }
  const parts = target.split(path.sep).filter(Boolean);
  let current = path.sep;
  for (const part of parts) {
    current = path.join(current, part);
    let stat = null;
    try {
      stat = ops.lstatSync(current, { bigint: true });
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
      ops.mkdirSync(current, { mode: 0o700 });
      stat = ops.lstatSync(current, { bigint: true });
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
    const owned = current === ownedRoot || current.startsWith(`${ownedRoot}${path.sep}`);
    if (owned) {
      // POSIX: today's law, unchanged (see parts/01-functions.js) — this user owns it and nobody
      // else can write it. assertPrivate is deliberately not called here: its `(mode & 0o077) === 0`
      // rule would refuse an existing 0775 chain that this site has always admitted.
      if (stat.uid !== BigInt(process.getuid()) || !S.isWritableOnlyByOwner(stat)) {
        throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
      }
      continue;
    }
    if (stat.uid === 0n) continue; // system ancestor above the owned boundary
    if (stat.uid === BigInt(process.getuid()) && S.isWritableOnlyByOwner(stat)) continue;
    throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
  }
  return dirPath;
}

async function ensureMcpIntegrations(memdaPort, opts = {}) {
  // The own runtime/script authority is captured ONCE, and a MANAGED install is fully
  // freshly verified ONCE — BEFORE the global client-config lock and therefore before ANY config,
  // snapshot, tombstone or instruction effect. A SOURCE checkout makes no runtime claim here. Any
  // refusal is reported as ONE fixed safe client-config code (no path/role/native/parser text).
  const own = S.captureOwnRuntime(opts);
  if (own.managed) {
    try {
      await S.verifyOwnManagedRuntimeAsync(own.runtime);
    } catch (error) {
      throw S.ownRuntimeRefusal(error);
    }
  }
  const ensuredOpts = Object.assign({}, opts, { [S.OWN_RUNTIME_CONTEXT]: own });
  const results = await S.withClientConfigLock(async (context) => {
    const homeDir = context.homeDir;
    // Captured ONCE per operation: the strict tombstone set, the expected own
    // tuple and the finite own stdio authority. Nothing below re-reads them.
    const tombstones = functions1._captureTombstonesOnce(context);
    const scopedOpts = Object.assign({}, ensuredOpts, { homeDir, tombstones });
    const expected = functions1._expectedOwnConfig(memdaPort, scopedOpts);
    const authority = functions1._ownStdioAuthority(scopedOpts);
    const ownHttpUrl = functions1.memdaMcpUrl(memdaPort);

    // JSON targets are grouped by canonical PHYSICAL document: one physical
    // file is captured ONCE and every edit for it composes into ONE emitted
    // document. Codex TOML is its own document.
    const jobsByPhysical = new Map();
    const jobs = [];
    const sources = [];
    const rows = [];
    const order = [];
    let wroteAnything = false;
    let appliedBusinessWrites = 0;
    let intendedBusinessWrites = 0;
    let cleanupFailed = false;
    let primary = null;
    let failurePresent = false;

    const jobFor = (physicalPath, logicalPath, source, client) => {
      let job = jobsByPhysical.get(physicalPath);
      if (!job) {
        job = { physicalPath, logicalPath, source, client, members: [], plugin: null, pluginPlan: null, emitted: null, action: null };
        jobsByPhysical.set(physicalPath, job);
        jobs.push(job);
        sources.push(source);
      }
      return job;
    };

    try {
      for (const target of S.MCP_TARGETS) {
        const paths = functions1._targetPaths(target, scopedOpts);
        if (!paths.configPath || !functions1._isDetected(target, scopedOpts)) {
          order.push({ kind: 'row', row: { kind: 'mcp_config', tool: target.tool, action: 'not_installed' } });
          continue;
        }
        // This target's client token, so its capture/parse/plan refusal
        // names the client instead of the anonymous boot line.
        const client = functions1._targetClient(target);
        if (target.kind === 'codex-toml') {
          const plan = S.asClient(client, () => _locatedOwnEntryConflict(target, () => functions1._planCodexTarget({
            target, logicalPath: paths.configPath, memdaPort, opts: scopedOpts, context, allowMissing: true, sources,
          })));
          if (plan.source) { jobs.push(Object.assign({ kind: 'toml', logicalPath: paths.configPath, target }, plan)); sources.push(plan.source); }
          order.push({ kind: 'single', plan });
          continue;
        }
        // Group by the canonical PHYSICAL document BEFORE capturing, so two
        // logical aliases of one file share ONE captured original: no second
        // unregistered capture, and never two plans derived from two originals.
        // `assertNotReserved` is also the reserved pre-FD admission.
        const groupingKey = S.asClient(client, () => S.assertNotReserved(paths.configPath, context));
        const member = { target, client, logicalPath: paths.configPath, tombstoned: functions1._isTombstoned(target, scopedOpts) };
        let job = jobsByPhysical.get(groupingKey);
        if (!job) {
          const source = S.asClient(client, () => S.captureClientConfigFile(paths.configPath, { mutexContext: context, allowMissing: true }));
          job = jobFor(source.targetPath, paths.configPath, source, client);
        }
        job.members.push(member);
        order.push({ kind: 'json', job, target, logicalPath: paths.configPath });
      }

      // Session-plugin routing targets the SAME physical `.claude.json` as the
      // own entry, so its edits JOIN that job instead of opening a second plan
      // over the same bytes.
      const routing = _planSessionPluginRouting(scopedOpts);
      if (routing && routing.qualifiedNames.length) {
        const claudeJsonPath = path.join(homeDir, '.claude.json');
        // …and it IS the Claude Code user config, so its refusals name that
        // client too.
        const pluginClient = S.MCP_TARGET_CLIENTS['claude-code-user'];
        let physical = claudeJsonPath;
        try { physical = fs.realpathSync(claudeJsonPath); } catch { physical = claudeJsonPath; }
        let job = jobsByPhysical.get(physical);
        if (!job) {
          const source = S.asClient(pluginClient, () => S.captureClientConfigFile(claudeJsonPath, { mutexContext: context, allowMissing: true }));
          job = jobFor(source.targetPath, claudeJsonPath, source, pluginClient);
        }
        job.plugin = routing;
        order.push({ kind: 'plugin', job, tool: 'Claude Code Plugin Routing', configPath: claudeJsonPath });
      }

      // COMPOSE (own entry first, THEN the plugin routing against the document
      // the first stage produced) so two stages can never collide on one
      // insertion offset. Every stage is reparsed and semantically verified.
      for (const job of jobs) {
        // Codex TOML is its own document kind: it was fully planned by
        // _planCodexTarget and has no session-plugin stage to compose.
        if (!job.source || job.kind === 'toml') continue;
        let current = job.source.text === null ? S.emptyJsonDocumentText() : job.source.text;
        // The job's JSON parse and each member's plan are attributed to the
        // client whose file this is (aliases of one physical document share the
        // token, and its members must agree).
        let doc = S.asClient(job.client, () => S.parseClientConfig(current, { format: 'json' }));
        // Same-physical aliases must AGREE. Each member's own opt-out is
        // evaluated separately (a tombstone for one client is never reported for
        // another), and a disagreement — one alias tombstoned while another wants
        // the entry ADDED, or a different control conversion — refuses the WHOLE
        // plan before any effect. Agreeing members coalesce into ONE captured
        // original, ONE emitted document and one set of evidence rows.
        //
        // A conflicted own tuple is the only case that may consult this
        // operation's own prior `ensure-memda-entry` history, and it is consulted HERE — under the ONE
        // lock hold, before any effect, and only after a finite transition shape is established. A
        // genuine prior record (same client/scope/name/selector, same PHYSICAL target, current source
        // bytes exactly the recorded emitted region, strict own stdio tuple) authorizes replacing the
        // recorded RAW command or stdio script (an earlier install root) with the current ones.
        const ownIdentity = functions1._ownEvidenceIdentity({ format: 'json' });
        const allowCommandTransition = Boolean(
          _ownTransitionShape(doc, expected, authority, ownHttpUrl)
          && functions1._readPriorOwnEvidence({
            homeDir,
            context,
            sources,
            identity: ownIdentity,
            format: 'json',
            logicalPath: job.logicalPath,
            physicalPath: job.source.targetPath,
            doc,
            expected,
            authority,
            ownHttpUrl, env: scopedOpts.env,
          })
        );
        const perMember = job.members.map((member) => ({
          member,
          plan: S.asClient(member.client, () => _locatedOwnEntryConflict(member.target, () => functions1._planOwnJsonEntryEdits(doc, current, {
            expected,
            authority,
            ownHttpUrl,
            tombstoned: member.tombstoned === true,
            allowCommandTransition,
            adoptStale: _adoptStaleOwnEntry(doc, scopedOpts.fsOps || fs),
          }))),
        }));
        // Aliases of one physical document must agree on the FULL desired
        // output (action AND the exact edits), not merely on the action name.
        const signatures = new Set(perMember.map((item) => JSON.stringify({
          action: item.plan.action,
          edits: item.plan.edits,
        })));
        if (signatures.size > 1) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
        const own = perMember.length ? perMember[0].plan : { action: 'already_configured', edits: [] };
        job.action = own.action;
        job.ownPreText = current;
        job.ownEdits = own.edits;
        if (own.edits.length) {
          current = S.applySourceEdits(current, own.edits);
          functions1._verifyJsonOwnEntry(current, expected, scopedOpts);
          doc = S.parseClientConfig(current, { format: 'json' });
        }
        if (job.plugin) {
          job.pluginPreText = current;
          job.pluginPlan = _planSessionPluginEdits(doc, {
            qualifiedNames: job.plugin.qualifiedNames,
            realCwd: job.plugin.realCwd,
          });
          if (job.pluginPlan) {
            current = S.applySourceEdits(current, job.pluginPlan.edits);
            _verifySessionPluginEdits(current, job.pluginPlan, job.plugin.qualifiedNames);
          }
        }
        job.emitted = (own.edits.length || job.pluginPlan) ? current : null;
      }

      // PRE-EFFECT BOUNDARY: every selected source must still be exactly what we
      // planned against. Drift here refuses with ZERO snapshot/config effect.
      //
      // The ONCE-captured own runtime/script authority is reasserted at the SAME
      // boundary — after the lock was admitted and before the first effect (before prepareParents and
      // before the snapshot) — by re-projecting the retained selection's metadata and re-proving the
      // current pointer, the authored compatibility literal and the script leaf identity. Drift is
      // ONE fixed safe client-config refusal; no secret, path, native or parser text is carried.
      try {
        S.assertOwnManagedRuntimeSelection(own.runtime);
      } catch (error) {
        throw S.ownRuntimeRefusal(error);
      }
      for (const source of sources) {
        if (source && typeof source.revalidate === 'function') source.revalidate();
      }
      // …then let every source that is really about to be WRITTEN create and
      // HOLD its own deferred parent tail BEFORE the snapshot writer creates
      // any directory of its own (a no-op target never prepares/creates one).
      for (const job of jobs) {
        if (!job.source || job.emitted === null) continue;
        if (typeof job.source.prepareParents === 'function') job.source.prepareParents();
      }

      // Ownership evidence is prepared and the snapshot written COMPLETELY before
      // the first configuration change.
      _writeEnsureSnapshot(homeDir, jobs, scopedOpts.env || process.env);

      // APPLY: one physical replacement per composed document.
      // The INTENDED write set is fixed BEFORE the first effect, so a failure
      // mid-loop can never look like "all intended writes completed".
      const intendedJobs = jobs.filter((job) => job.source && job.emitted !== null);
      intendedBusinessWrites = intendedJobs.length;
      for (const job of intendedJobs) {
        job.source.replace(job.emitted);
        appliedBusinessWrites += 1;
        wroteAnything = true;
      }

      // Public per-tool rows, in the caller's original target order.
      for (const entry of order) {
        if (entry.kind === 'row') { rows.push(entry.row); continue; }
        if (entry.kind === 'single') { rows.push(entry.plan.row); continue; }
        if (entry.kind === 'plugin') {
          const plan = entry.job.pluginPlan;
          rows.push(Object.assign({
            kind: 'mcp_config',
            tool: entry.tool,
            action: plan ? (plan.createdKey ? 'added' : 'updated') : 'already_configured',
            configPath: entry.configPath,
          }, plan ? { projectsTouched: plan.touched } : {}));
          continue;
        }
        rows.push({
          kind: 'mcp_config',
          tool: entry.target.tool,
          action: entry.job.action === null ? 'already_configured' : entry.job.action,
          configPath: entry.logicalPath,
          transport: expected.type,
        });
      }
    } catch (error) {
      primary = error;
      failurePresent = true;
    } finally {
      // ONE outer settlement: every acquired source is closed exactly once on
      // every path — success, refusal, snapshot failure, partial apply —
      // including no-op and not-yet-applied targets.
      for (const source of sources) {
        if (!source) continue;
        try {
          const closed = source.close();
          if (closed && closed.ok === false) cleanupFailed = true;
        } catch {
          cleanupFailed = true;
        }
      }
    }

    // Primary truth wins over cleanup; a real partial application is reported
    // as such rather than as "nothing was changed".
    if (failurePresent) {
      if (wroteAnything) {
        // `operationCompleted` is true ONLY when EVERY intended business
        // write actually finished and the failure was teardown/cleanup after
        // them. A genuinely partial application keeps the truthful
        // PARTIAL_APPLY message and must NOT claim completed business work.
        const allBusinessWritesDone = intendedBusinessWrites > 0
          && appliedBusinessWrites === intendedBusinessWrites;
        throw new S.ClientConfigError(
          'CLIENT_CONFIG_PARTIAL_APPLY',
          allBusinessWritesDone ? { operationCompleted: true } : undefined,
        );
      }
      if (S.isClientConfigError(primary)) throw primary;
      throw new S.ClientConfigError('CLIENT_CONFIG_UPDATE_FAILED');
    }
    if (cleanupFailed) throw new S.ClientConfigError('CLIENT_CONFIG_LOCK_CLEANUP_REQUIRED', { operationCompleted: true });
    return rows;
  }, { homeDir: ensuredOpts.homeDir, lockDir: ensuredOpts.lockDir, timeoutMs: ensuredOpts.lockTimeoutMs });
  // The instruction-file writer is NOT lock-wrapped (an anti-goal: agent memory
  // files are not contended, read-only-adjacent path) — stays sync and runs
  // only through its existing post-MCP-success path.
  if (ensuredOpts.includeAgentInstructions === false) return results;
  return results.concat(ensureAgentMemoryInstructions(memdaPort, ensuredOpts));
}

function injectMcpConfigs(memdaPort, homeDir, opts = {}) {
  return ensureMcpIntegrations(memdaPort, { ...opts, homeDir });
}

function _postMcp(port, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sessionId = payload.sessionId || '';
    const wirePayload = { ...payload };
    delete wirePayload.sessionId;
    const body = JSON.stringify(wirePayload);
    const headers = {
      'Accept': 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    const req = http.request({
      host: '127.0.0.1',
      port: Number(port) || 3457,
      path: '/mcp',
      method: 'POST',
      timeout: timeoutMs,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch {}
        resolve({ status: res.statusCode || 0, json, body: raw, headers: res.headers });
      });
    });
    req.on('timeout', () => req.destroy(new Error('Timed out testing Memda MCP')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function testMemdaMcpEndpoint(memdaPort, opts = {}) {
  const timeoutMs = opts.timeoutMs || 2000;
  try {
    const init = await _postMcp(memdaPort, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'memda-self-test', version: '1.0.0' } },
    }, timeoutMs);
    if (init.status !== 200 || !init.json?.result?.serverInfo) {
      return { ok: false, status: init.status, error: 'initialize failed' };
    }
    const sessionId = init.headers?.['mcp-session-id'] || '';
    const tools = await _postMcp(memdaPort, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
      sessionId,
    }, timeoutMs);
    const list = tools.json?.result?.tools;
    if (tools.status !== 200 || !Array.isArray(list)) {
      return { ok: false, status: tools.status, error: 'tools/list failed' };
    }
    return { ok: true, server: init.json.result.serverInfo, toolCount: list.length };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function _requestStdio(processRef, pending, payload, timeoutMs, stderrRef) {
  return new Promise((resolve, reject) => {
    const id = payload.id;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for stdio MCP response ${id}; stderr=${stderrRef.value}`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (message) => {
        clearTimeout(timer);
        resolve(message);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    processRef.stdin.write(`${JSON.stringify(payload)}\n`);
  });
}

async function testMemdaMcpStdio(opts = {}) {
  const timeoutMs = opts.timeoutMs || 3000;
  const config = functions1.memdaMcpStdioConfig();
  const child = S.spawn(config.command, config.args, {
    cwd: path.resolve(S.__dirname, '..'),
    env: { ...process.env, ...(opts.env || {}), MEMDA_BRAIN_OPEN: 'readonly' }, // This probe child never migrates the live brain
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  const stderrRef = { value: '' };
  const pending = new Map();

  child.stdout.on('data', (data) => {
    stdout += data.toString('utf8');
    const lines = stdout.split('\n');
    stdout = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let message = null;
      try { message = JSON.parse(line); } catch {
        continue;
      }
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message || JSON.stringify(message.error)));
        else waiter.resolve(message);
      }
    }
  });
  child.stderr.on('data', (data) => { stderrRef.value += data.toString('utf8'); });

  try {
    const init = await _requestStdio(child, pending, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'memda-stdio-self-test', version: '1.0.0' } },
    }, timeoutMs, stderrRef);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    const tools = await _requestStdio(child, pending, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    }, timeoutMs, stderrRef);
    return {
      ok: true,
      server: init.result?.serverInfo || null,
      toolCount: Array.isArray(tools.result?.tools) ? tools.result.tools.length : 0,
      transport: 'stdio',
    };
  } catch (err) {
    return { ok: false, error: err.message, stderr: stderrRef.value, transport: 'stdio' };
  } finally {
    for (const waiter of pending.values()) waiter.reject(new Error('stdio MCP self-test ended'));
    pending.clear();
    if (child.stdin.writable) child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!child.killed) child.kill('SIGTERM');
        resolve();
      }, 500);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
exports.ensureAgentMemoryInstructions = ensureAgentMemoryInstructions;
exports.detectMcpIntegrations = detectMcpIntegrations;
exports._pluginRoutingFlagEnabled = _pluginRoutingFlagEnabled;
exports._planSessionPluginRouting = _planSessionPluginRouting;
exports._planSessionPluginEdits = _planSessionPluginEdits;
exports._verifySessionPluginEdits = _verifySessionPluginEdits;
exports._planDisabledMcpServersMerge = _planDisabledMcpServersMerge;
exports._ownershipRecordsForJob = _ownershipRecordsForJob;
// Exported so a test can drive BOTH located-refusal surfaces with the real target/label
// vocabulary instead of a hand-forged shape (the part is the module the index loads, as
// tests/mcp-own-script-transition.test.js already does for 01-functions).
exports._locatedOwnEntryConflict = _locatedOwnEntryConflict;
exports._locatedOwnEntryEvidence = _locatedOwnEntryEvidence;
exports._writeEnsureSnapshot = _writeEnsureSnapshot;
exports._ensurePrivateDirectory = _ensurePrivateDirectory;
exports.ensureMcpIntegrations = ensureMcpIntegrations;
exports.injectMcpConfigs = injectMcpConfigs;
exports._postMcp = _postMcp;
exports.testMemdaMcpEndpoint = testMemdaMcpEndpoint;
exports._requestStdio = _requestStdio;
exports.testMemdaMcpStdio = testMemdaMcpStdio;
