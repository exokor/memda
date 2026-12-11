// Managed coding-CLI skills: content-fingerprint installer.
//
// CTM bundles reference SKILL.md templates for coding-CLI skills under
// packages/agent/skills/_templates/<dir>/templates/<agent>/SKILL.md (+ VERSION and
// released-sha256.json). _templates/ is a plain template store, never a runnable Memda skill
// directory (skill-loader.js only enumerates skills/_bundled/). This module copies a template out
// to the CLI's own skills root (<claude config dir>/skills/<name>/, $CODEX_HOME/skills/<name>/,
// $DSH_HOME/skills/<name>/) with the dpkg conffile rule, adapted to a daemon that cannot prompt:
//
//   * A copy is classified by the sha256 of the bytes on disk, never by version alone. The
//     known set is the shipped released manifest (every template text ever released) plus the hash
//     CTM last wrote (schema-2 marker) plus the bundled text. A copy whose bytes are in the known
//     set is "pristine"; anything else is "edited" and is never replaced without an explicit user
//     request (and a backup).
//   * Actions, first match wins: removed -> create -> conflict -> edited -> noop -> newer ->
//     update.
//   * Write order is marker, SKILL.md, root record, each write atomic and fsynced, so a
//     crash can never leave a copy that reads as `conflict` or `edited`.
//   * Three modes say who may apply what: `boot`, `install`, `user`.
//   * A non-primary instance never writes into the real home.
//
// This module requires only node:fs/promises, node:path, node:os, node:crypto, ../atomic-write,
// ./codex-paths and (LAZILY, only when a dsh copy is planned) ./dsh-skill-gate so
// create-memda can require() it from an installed slot. No fs.*Sync anywhere in THIS file.
//
// On-disk records:
//   <skillsRoot>/<name>/.ctm-managed       marker, schema 2: ownership + sha256/version CTM wrote
//                                          (a schema-1 marker {name, version, installedAt, source}
//                                          is still valid proof of ownership)
//   <skillsRoot>/.ctm-managed-skills.json  root record: skills CTM ever installed here, so a skill
//                                          the user deleted is `removed`, not `create`

'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { atomicWriteFile } = require('../atomic-write');
const { codexHome } = require('./codex-paths');

const CTM_ROOT = path.resolve(__dirname, '..');
// packages/ctm/ and packages/agent/ ship as siblings both in the dev worktree and in a
// `create-memda` install (packages/installer/lib/build-surface.js writes `packages/ctm/<entry>`
// and `packages/agent/<entry>` under the same install root).
const MEMDA_ROOT = path.join(CTM_ROOT, '..', 'agent');
const BUNDLED_TEMPLATES_ROOT = path.join(MEMDA_ROOT, 'skills', '_templates');

const MARKER_FILE = '.ctm-managed';
const ROOT_RECORD_FILE = '.ctm-managed-skills.json';
// Where a retired legacy copy is moved to (never deleted): `<root>/.ctm-retired/<name>-<ts>/`.
const RETIRED_DIR = '.ctm-retired';
// The only plans that may be retired -- their bytes are a text CTM shipped. `edited` (the
// user changed it) and `conflict` (no marker: the user's own folder) are never touched.
const RETIRABLE_ACTIONS = Object.freeze(new Set(['noop', 'update', 'newer']));
const SOURCE = 'ctm-coding-cli-skill-installer';

// name -> the _templates/<dir> that holds templates/<agent>/SKILL.md + VERSION + released-sha256.json.
// The delegate skill's template dir is named delegate-worker (not "delegate") because it is a
// templates-only store, never itself a runnable/user-invocable skill name. Every consumer below keys
// off this map (or `Object.hasOwn(MANAGED_SKILLS, name)`) rather than a single hardcoded skill.
// The Super Agent skill is named `sa`
// (the name users type); its value is the `_templates/<dir>`, which keeps the original dir name.
// `fleet-sync` is managed again.
// An earlier revision took it OUT because its body
// ran `node packages/ctm/bin/land.js` from the tools repo; the successor template invokes the
// CTM install's own `land` CLI over the machine-local repo list (`land sync --fleet`), so the skill now
// ships from CTM like its two siblings. A bare `/fleet-sync` may still resolve to a repository's own
// repo-tracked skill of that name (the tools repo keeps one); the plugin form is `/ctm:fleet-sync`.
const MANAGED_SKILLS = Object.freeze({ delegate: 'delegate-worker', sa: 'super-agent', 'fleet-sync': 'fleet-sync' });
// Names CTM shipped as
// copies under a harness skill root but no longer maintains -- legacy name -> the _templates/<dir>
// holding that release (VERSION + released-sha256.json + templates/<agent>/SKILL.md). A legacy name
// is classified exactly like a managed one, so `retireLegacyManagedCopies` can tell a pristine CTM
// copy (safe to retire) from an edited copy or the user's own folder (never touched).
//
// `super-agent` is legacy because the name users type is `sa`; the dir it came from keeps its own name.
// `fleet-sync` needs no row here any more: the sweep walks MANAGED_SKILLS ∪ LEGACY_MANAGED_NAMES, so a
// pristine `~/.claude|.codex/skills/fleet-sync` copy CTM shipped before still classifies as CTM's
// own text (its 1.x hashes stay in `_templates/fleet-sync/released-sha256.json`) and is retired.
const LEGACY_MANAGED_NAMES = Object.freeze({ 'super-agent': 'super-agent' });
// Dsh joins the managed installers. Its root is $DSH_HOME/skills
// (default ~/.dsh/skills).
const MANAGED_AGENTS = Object.freeze(['claude', 'codex', 'dsh']);
const MODES = Object.freeze(['boot', 'install', 'user']);
// The one managed agent whose copies are gated on the harness being INSTALLED rather than
// on a client MCP config entry (see `_dshSkillGateOpen` below).
const DSH_AGENT = 'dsh';

// The template dir a managed copy is read from is `templates/<TEMPLATE_AGENT[agent] || agent>/`.
// dsh ships no template of its own yet (packages/agent/skills/_templates/<dir>/templates/dsh/), and its skill
// format IS Claude Code's -- YAML frontmatter + markdown at <name>/SKILL.md, which is exactly what dsh's
// own skill filesystem reads -- so a dsh install carries the claude text. Classification and
// the released manifest use the same mapping, so a pristine dsh copy is `noop`/`update` and never a
// permanent `create`. A dsh-specific template is a follow-up: when it lands, drop the entry below.
const TEMPLATE_AGENT = Object.freeze({ dsh: 'claude' });

function templateAgentFor(agent) {
  assertAgent(agent);
  return TEMPLATE_AGENT[agent] || agent;
}

/** The _templates/<dir> release for a managed OR legacy skill name (a legacy copy is classified
 *  against the manifest of the release it came from, so `noop`/`update`/`newer` still mean "CTM's own
 *  text"). Throws for a name CTM never shipped. */
function templateDirFor(name) {
  const dir = Object.hasOwn(MANAGED_SKILLS, name)
    ? MANAGED_SKILLS[name]
    : Object.hasOwn(LEGACY_MANAGED_NAMES, name) ? LEGACY_MANAGED_NAMES[name] : null;
  if (typeof name !== 'string' || dir === null) {
    throw new Error(`No bundled template for skill "${name}"`);
  }
  return path.join(BUNDLED_TEMPLATES_ROOT, dir);
}

function assertAgent(agent) {
  if (!MANAGED_AGENTS.includes(agent)) throw new Error(`Unknown skill-install agent: ${agent}`);
}

/** Absolute skills root for the agent. Throws on an unknown agent. The Codex root honours
 *  CODEX_HOME from the PASSED env (identical to codexHome() when env is process.env); the dsh root
 *  honours DSH_HOME the same way. */
function skillsRootFor(agent, { env = process.env, homeDir = os.homedir() } = {}) {
  assertAgent(agent);
  if (agent === 'claude') {
    return path.join(env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude'), 'skills');
  }
  if (agent === 'dsh') {
    return path.join(env.DSH_HOME || path.join(homeDir, '.dsh'), 'skills');
  }
  const home = env === process.env ? codexHome(homeDir) : (env.CODEX_HOME || path.join(homeDir, '.codex'));
  return path.join(home, 'skills');
}

function isInside(a, b) {
  return a === b || a.startsWith(b + path.sep);
}

/** realpath of `p` when it exists; otherwise the realpath of its nearest existing ancestor joined
 *  with the not-yet-existing remainder. A dangling symlink is followed to where it points. */
async function realOrNearest(p, depth = 0) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      const real = await fsp.realpath(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (e) {
      if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) throw e;
    }
    // cur does not resolve. A dangling symlink must still be followed (it could point into the
    // real home); a plain missing path walks up to its parent.
    let link = null;
    try {
      link = await fsp.readlink(cur);
    } catch {
      /* expected: not a symlink (or not present at all) -- walk up to the parent instead */
    }
    if (link !== null && depth < 40) {
      const target = path.resolve(path.dirname(cur), link);
      const resolved = await realOrNearest(target, depth + 1);
      return rest.length ? path.join(resolved, ...rest.reverse()) : resolved;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return rest.length ? path.join(cur, ...rest.reverse()) : cur;
    rest.push(path.basename(cur));
    cur = parent;
  }
}

/** CTM never writes the real home from a non-primary instance. os.userInfo().homedir comes
 *  from the password database and ignores $HOME, so a test's fake HOME or a dev instance's
 *  CODEX_HOME=/tmp/... is writable but the real ~/.claude from a dev instance is not. */
async function writeAllowed(root, { isPrimary, realHome = os.userInfo().homedir } = {}) {
  if (isPrimary) return true;
  const [realRoot, realHomeDir] = await Promise.all([realOrNearest(root), realOrNearest(realHome)]);
  return !isInside(realRoot, realHomeDir);
}

/** sha256 hex of a Buffer|string. */
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Compare two dotted-numeric semver-ish strings. Returns -1/0/1. Falls back to a plain string
 *  compare if either side isn't dotted-numeric so an unexpected marker value never throws. */
function compareVersions(a, b) {
  const pa = String(a || '').split('.');
  const pb = String(b || '').split('.');
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = Number(pa[i]);
    const nb = Number(pb[i]);
    if (Number.isNaN(na) || Number.isNaN(nb)) {
      return String(a || '').localeCompare(String(b || ''));
    }
    if (na !== nb) return na < nb ? -1 : 1;
  }
  return 0;
}

async function readBundledVersion(name) {
  const raw = await fsp.readFile(path.join(templateDirFor(name), 'VERSION'), 'utf8');
  return raw.trim();
}

/** The bundled SKILL.md for (name, agent) as raw bytes -- the exact bytes the installer writes. The
 *  template dir is TEMPLATE_AGENT[agent] (dsh reads Claude Code's format; see TEMPLATE_AGENT). */
async function readTemplateSkillMd(name, agent) {
  return fsp.readFile(path.join(templateDirFor(name), 'templates', templateAgentFor(agent), 'SKILL.md'));
}

/** The shipped released manifest {schema, claude:{sha:version}, codex:{...}} for one managed skill
 *  (its name is required, exactly like readBundledVersion). A missing or malformed manifest throws:
 *  classifying without it would call every field copy `edited`. */
async function readReleasedManifest(name) {
  const raw = await fsp.readFile(path.join(templateDirFor(name), 'released-sha256.json'), 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') throw new Error('released-sha256.json is not an object');
  return parsed;
}

async function readFileOrNull(file, encoding) {
  try {
    return await fsp.readFile(file, encoding);
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null;
    throw e;
  }
}

/** Parsed marker (schema 1 or 2) or null when absent, unparsable, not an object, or for another
 *  skill name. A marker that does not parse is not proof of CTM ownership. */
async function readMarker(targetDir, name) {
  const raw = await readFileOrNull(path.join(targetDir, MARKER_FILE), 'utf8');
  if (raw === null) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* expected: an unparsable marker is not proof of ownership; the copy is treated as user-authored */
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.name !== name) return null;
  return parsed;
}

let _recordWarned = false;

/** The root record {schema, source, skills:{name:entry}} or null when absent / unparsable /
 *  wrong-shaped (never blocks an install; the next write rewrites it). The parse failure is logged
 *  once per process through `log` when one is given. */
async function readRootRecord(root, { log } = {}) {
  const file = path.join(root, ROOT_RECORD_FILE);
  const raw = await readFileOrNull(file, 'utf8');
  if (raw === null) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* expected: a damaged record only loses removal memory; treated as absent and rewritten on the next write */
  }
  if (parsed && typeof parsed === 'object' && parsed.skills && typeof parsed.skills === 'object' && !Array.isArray(parsed.skills)) {
    return parsed;
  }
  if (!_recordWarned && typeof log === 'function') {
    _recordWarned = true;
    log(`[managed-skills] ignoring unreadable root record ${file}; it will be rewritten on the next managed write`);
  }
  return null;
}

function mapOf(obj) {
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
}

/** Core planner shared by planSkillInstall and the apply-time re-plan. `root` is already resolved. */
async function buildPlan(agent, name, root, { isPrimary, realHome, log }) {
  const bundledVersion = await readBundledVersion(name);
  const bundled = await readTemplateSkillMd(name, agent);
  const bundledSha256 = sha256(bundled);
  const targetDir = path.join(root, name);
  const targetFile = path.join(targetDir, 'SKILL.md');

  const [allowed, disk, marker, rootRecord, manifest] = await Promise.all([
    writeAllowed(root, { isPrimary, realHome }),
    readFileOrNull(targetFile),
    readMarker(targetDir, name),
    readRootRecord(root, { log }),
    readReleasedManifest(name),
  ]);
  const diskSha256 = disk === null ? null : sha256(disk);
  const recordEntry = rootRecord && rootRecord.skills[name] && typeof rootRecord.skills[name] === 'object'
    ? rootRecord.skills[name] : null;

  // Known set = released manifest (agent) U marker's own hash (schema 2) U the bundled text.
  // The manifest is keyed by the TEMPLATE agent, so a dsh copy of the claude text classifies the same
  // way a claude copy does (TEMPLATE_AGENT).
  const known = new Map(Object.entries(mapOf(manifest[templateAgentFor(agent)])));
  if (marker && marker.schema === 2) {
    // The marker is written BEFORE SKILL.md, so after a crash between the two the bytes on
    // disk are the text the marker replaced: previousSha256 keeps that old text pristine even when
    // it is not in the released manifest. Added first so the marker's own hash wins a collision.
    if (typeof marker.previousSha256 === 'string' && marker.previousVersion) {
      known.set(marker.previousSha256, String(marker.previousVersion));
    }
    if (typeof marker.sha256 === 'string' && marker.version) known.set(marker.sha256, String(marker.version));
  }
  known.set(bundledSha256, bundledVersion);

  let action;
  let installedVersion = null;
  if (disk === null) {
    action = recordEntry ? 'removed' : 'create';
  } else if (!marker) {
    action = 'conflict';
  } else if (!known.has(diskSha256)) {
    action = 'edited';
    installedVersion = marker.version ? String(marker.version) : null;
  } else {
    installedVersion = known.get(diskSha256);
    if (diskSha256 === bundledSha256) action = 'noop';
    else if (compareVersions(installedVersion, bundledVersion) > 0) action = 'newer';
    else action = 'update';
  }

  return {
    agent, name, root, targetDir, targetFile, action, installedVersion, bundledVersion, bundledSha256,
    diskSha256, marker, record: recordEntry, writeAllowed: allowed,
  };
}

/** Plan one (agent, skill) install. Read-only: no I/O writes. */
async function planSkillInstall(agent, name, {
  env = process.env, homeDir = os.homedir(), isPrimary = false, realHome = os.userInfo().homedir, log,
} = {}) {
  assertAgent(agent);
  templateDirFor(name);
  const root = skillsRootFor(agent, { env, homeDir });
  return buildPlan(agent, name, root, { isPrimary, realHome, log });
}

function compactTimestamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

async function pathExists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    /* expected: access() failing is the "does not exist" answer */
    return false;
  }
}

async function nextBackupPath(targetDir, now) {
  const base = `.SKILL.md.edited-${compactTimestamp(now)}`;
  let candidate = path.join(targetDir, `${base}.bak`);
  for (let n = 2; await pathExists(candidate); n++) candidate = path.join(targetDir, `${base}-${n}.bak`);
  return candidate;
}

function modeAllows(mode, action, overwrite) {
  if (mode === 'boot') return action === 'update';
  if (mode === 'install') return action === 'update' || action === 'create';
  return action === 'create' || action === 'removed' || action === 'update'
    || (action === 'edited' && overwrite === 'edited');
}

/** Writes this skill's root-record entry (read-modify-write; the record is a small hint, not a lock). */
async function writeRootRecord(root, name, entry, log) {
  const current = (await readRootRecord(root, { log })) || { schema: 1, source: SOURCE, skills: {} };
  const previous = current.skills[name] && typeof current.skills[name] === 'object' ? current.skills[name] : {};
  current.skills[name] = { ...previous, ...entry, firstInstalledAt: previous.firstInstalledAt || entry.firstInstalledAt };
  await atomicWriteFile(path.join(root, ROOT_RECORD_FILE), JSON.stringify(current, null, 2) + '\n');
}

/**
 * Apply one plan under a mode. Re-plans first and refuses if the action changed (lost race).
 * @returns {Promise<{ written: boolean, action: string, targetFile: string, version: string|null,
 *                    backupPath: string|null, skipped: string|null }>}
 *   skipped is null | 'not_allowed_in_mode' | 'write_blocked_real_home' | 'mcp_not_configured' | 'plan_changed'
 * Throws only on I/O errors (callers REPORT them) and on a missing/invalid mode (TypeError).
 */
async function applySkillInstall(plan, {
  mode, overwrite = null, isMcpConfigured = null,
  isPrimary = false, realHome = os.userInfo().homedir, env = process.env, homeDir = os.homedir(),
  now = () => new Date(), log,
} = {}) {
  if (!MODES.includes(mode)) throw new TypeError(`applySkillInstall: mode must be one of ${MODES.join('|')}, got ${mode}`);
  if (!plan || !plan.targetDir || !plan.targetFile || !plan.agent || !plan.name) throw new Error('invalid plan');

  const result = (fields) => ({
    written: false, action: plan.action, targetFile: plan.targetFile,
    version: plan.installedVersion || null, backupPath: null, skipped: null, ...fields,
  });

  if (!plan.writeAllowed) return result({ skipped: 'write_blocked_real_home' });

  const root = plan.root || skillsRootFor(plan.agent, { env, homeDir });
  const fresh = await buildPlan(plan.agent, plan.name, root, { isPrimary, realHome, log });
  if (fresh.action !== plan.action || fresh.targetFile !== plan.targetFile) return result({ skipped: 'plan_changed' });
  if (!fresh.writeAllowed) return result({ skipped: 'write_blocked_real_home' });

  const action = fresh.action;
  if (action === 'noop' || !modeAllows(mode, action, overwrite)) {
    // Nothing is written to SKILL.md. Boot still remembers a marker-owned copy it has not recorded
    // yet, so a later user deletion is classified `removed`.
    if (mode === 'boot' && fresh.marker && !fresh.record && action !== 'conflict') {
      const marker = fresh.marker;
      await writeRootRecord(root, fresh.name, {
        firstInstalledAt: marker.installedAt || now().toISOString(),
        lastVersion: fresh.installedVersion || null,
        lastSha256: marker.schema === 2 && marker.sha256 ? marker.sha256 : (action === 'edited' ? null : fresh.diskSha256),
        lastWrittenAt: marker.updatedAt || marker.installedAt || now().toISOString(),
        lastWrittenBy: marker.updatedBy || null,
      }, log);
    }
    return action === 'noop' ? result() : result({ skipped: 'not_allowed_in_mode' });
  }
  if (mode === 'install' && action === 'create' && !(typeof isMcpConfigured === 'function' && isMcpConfigured(fresh.agent) === true)) {
    return result({ skipped: 'mcp_not_configured' });
  }

  const content = await readTemplateSkillMd(fresh.name, fresh.agent);
  const contentSha = sha256(content);
  const stamp = now();
  await fsp.mkdir(fresh.targetDir, { recursive: true });

  let backupPath = null;
  if (action === 'edited') {
    const old = await fsp.readFile(fresh.targetFile);
    if (sha256(old) !== fresh.diskSha256) return result({ skipped: 'plan_changed' });
    backupPath = await nextBackupPath(fresh.targetDir, stamp);
    await atomicWriteFile(backupPath, old);
  }

  // Marker first (new sha + version), then SKILL.md, then the root record.
  const installedAt = (fresh.marker && fresh.marker.installedAt) || (fresh.record && fresh.record.firstInstalledAt) || stamp.toISOString();
  const marker = {
    schema: 2,
    name: fresh.name,
    version: fresh.bundledVersion,
    sha256: contentSha,
    installedAt,
    updatedAt: stamp.toISOString(),
    updatedBy: mode,
    previousVersion: fresh.installedVersion || null,
    // Hash of the pristine text this write replaces (null for create/removed, and for an `edited`
    // overwrite: those bytes are backed up, never "known").
    previousSha256: action === 'update' ? fresh.diskSha256 : null,
    source: SOURCE,
  };
  await atomicWriteFile(path.join(fresh.targetDir, MARKER_FILE), JSON.stringify(marker, null, 2) + '\n');
  await atomicWriteFile(fresh.targetFile, content);
  await writeRootRecord(root, fresh.name, {
    firstInstalledAt: installedAt,
    lastVersion: fresh.bundledVersion,
    lastSha256: contentSha,
    lastWrittenAt: stamp.toISOString(),
    lastWrittenBy: mode,
  }, log);

  return result({ written: true, version: fresh.bundledVersion, backupPath });
}

// ──────────────
//
// `dsh` has no client MCP config file to be "configured" in: CTM mounts the `memda` server into each
// dsh session over ACP, per session (lib/acp/dsh-mcp-servers.js; lib/session-create/dsh-session.js).
// Its copies are therefore gated on the harness being INSTALLED instead (the predicate lives next to
// the read it replaces: lib/dsh-skill-gate.js's `isDshSkillGateOpen`, re-exported by
// lib/memda-mcp-auto-config.js — dsh installed, with
// the agent-definitions installIdentity rule, AND the default dsh profile mounting `memda`).
//
// A harness that is not installed is not planned AT ALL by the INSTALL sweep: a "skipped: Memda MCP
// not configured" line for a harness the user does not have is misleading, and a copy
// under a root nothing reads is dead text. Every other managed agent (claude, codex) keeps its existing
// sweep — its gate is the client config entry, which is also how it is told apart from an absent agent.
//
// Scoped to `install` mode on purpose: that is the ONE mode whose create gate consults the predicate
// (`boot` may only update, `user` is an explicit user request). Narrowing the other two sweeps
// would change their result rows for no behaviour change, so this stays a one-mode fix.
//
// The require is LAZY so this module keeps the dependency set its own header promises for
// create-memda's installed slot, and so a caller can inject its own answer (a test stubs it; a caller
// that already resolved the fact passes `isAgentInstalled`).
function _dshSkillGateOpen({ env } = {}) {
  try {
    return require('./dsh-skill-gate').isDshSkillGateOpen({ env }) === true;
  } catch {
    // REPORT: a module that cannot load is "not installed"; the copies are simply not planned.
    return false;
  }
}

/** Plan + apply every (agent x managed skill). Never throws; per-target errors land in results[i].error.
 *  `agents` narrows the sweep (with the plugin lane on, a boot refresh only maintains the
 *  agents that still use copies -- today just `dsh`); it defaults to the full MANAGED_AGENTS list, so
 *  every existing caller is unchanged.
 *
 *  In `install` mode, `isAgentInstalled(agent)` further narrows that sweep for the agents whose
 *  copies are gated on the harness being installed (`dsh`; see `_dshSkillGateOpen` above). The default
 *  answers from CTM's own predicate, so every caller gets the fix without passing anything; a
 *  caller that already knows the fact (a test, or one that resolved it for its own output) injects its
 *  answer instead. */
async function syncManagedSkills({
  mode, isPrimary, isMcpConfigured = null, env, homeDir, realHome, now, log = () => {},
  agents = MANAGED_AGENTS, isAgentInstalled = null,
} = {}) {
  const installed = typeof isAgentInstalled === 'function'
    ? isAgentInstalled
    : (agent) => (agent === DSH_AGENT && mode === 'install' ? _dshSkillGateOpen({ env }) : true);
  const planned = agents.filter((agent) => installed(agent, { env }) !== false);
  const results = [];
  let wrote = false;
  for (const name of Object.keys(MANAGED_SKILLS)) {
    for (const agent of planned) {
      const entry = { plan: null, result: null, error: null };
      try {
        entry.plan = await planSkillInstall(agent, name, { env, homeDir, isPrimary, realHome, log });
        entry.result = await applySkillInstall(entry.plan, { mode, isMcpConfigured, isPrimary, realHome, env, homeDir, now, log });
        if (entry.result.written) wrote = true;
      } catch (e) {
        // REPORT: one target's failure must not stop the others; the caller reports entry.error.
        entry.error = `${agent}/${name}: ${e && e.message ? e.message : String(e)}`;
      }
      results.push(entry);
    }
  }
  return { results, wrote };
}

/** Move one pristine copy out of `root` into `<root>/.ctm-retired/<name>-<compact ts>[/-N]/` and
 *  record where it went. The copy is MOVED, never deleted, so a user can always get the bytes
 *  back, and the root record keeps the "CTM installed this here" memory the removal memory needs.
 *  @returns {Promise<string>} the retired copy's absolute path. */
async function retireCopyDir(root, agent, name, stamp, log) {
  const retiredRoot = path.join(root, RETIRED_DIR);
  await fsp.mkdir(retiredRoot, { recursive: true });
  const base = `${name}-${compactTimestamp(stamp)}`;
  let to = path.join(retiredRoot, base);
  for (let n = 2; await pathExists(to); n++) to = path.join(retiredRoot, `${base}-${n}`);
  await fsp.rename(path.join(root, name), to);
  await writeRootRecord(root, name, { retiredAt: stamp.toISOString(), retiredTo: to }, log);
  log(`[managed-skills] retired legacy ${agent} skill ${name} -> ${to}`);
  return to;
}

/**
 * Retire (move, never
 * delete) every PRISTINE, marker-owned legacy copy of a CTM skill in the given roots.
 *
 * Names are MANAGED_SKILLS ∪ LEGACY_MANAGED_NAMES (deduped, sorted). Per root, in order: a root that
 * is a symlink (`realpath(root) !== path.resolve(root)`) is left alone -- a Dropbox-shared `~/.codex`
 * must not be changed under the other machines' feet; a missing root has nothing to retire; and
 * `writeAllowed` stops a non-primary instance from touching the real home. A copy is retired
 * only when it exists, carries a marker and classifies as `noop`/`update`/`newer`; `edited`,
 * `conflict` (no marker = the user's own folder), `create` and `removed` are reported and untouched.
 *
 * Never throws for one target; per-target errors land in rows[i].error.
 *
 * @param {{agent: string, roots?: string[], isPrimary?: boolean, realHome?: string,
 *          now?: () => Date, log?: Function}} [options]
 * @returns {Promise<Array<{name: string, root: string, action: string|null, retired: boolean,
 *   to: string|null, skipped: null|'absent'|'not_pristine'|'write_blocked_real_home'|'symlinked_root',
 *   error: string|null}>>}
 */
async function retireLegacyManagedCopies({
  agent, roots = [], isPrimary = false, realHome = os.userInfo().homedir,
  now = () => new Date(), log = () => {},
} = {}) {
  assertAgent(agent);
  const names = [...new Set([...Object.keys(MANAGED_SKILLS), ...Object.keys(LEGACY_MANAGED_NAMES)])].sort();
  const rows = [];
  const rowFor = (name, root, extra) => ({
    name, root, action: null, retired: false, to: null, skipped: null, error: null, ...extra,
  });
  const fill = (root, extra) => { for (const name of names) rows.push(rowFor(name, root, extra)); };

  for (const root of roots) {
    let realRoot = null;
    let rootError = null;
    try {
      realRoot = await fsp.realpath(root);
    } catch (error) {
      // HANDLE: a root that does not exist yet simply has nothing to retire; any other failure is
      // reported per row rather than thrown out of the sweep.
      if (!(error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) rootError = error;
    }
    if (rootError) {
      fill(root, { error: `${agent}: ${rootError.message || String(rootError)}` });
      continue;
    }
    if (realRoot === null) {
      fill(root, { skipped: 'absent' });
      continue;
    }
    if (realRoot !== path.resolve(root)) {
      // HANDLE: a symlinked root (a Dropbox-shared ~/.codex, say) is another machine's tree too.
      fill(root, { skipped: 'symlinked_root' });
      continue;
    }
    let allowed = false;
    try {
      allowed = await writeAllowed(root, { isPrimary, realHome });
    } catch (error) {
      // HANDLE: the write gate's own failure is reported per row; it never throws out of the sweep.
      fill(root, { error: `${agent}: ${error.message || String(error)}` });
      continue;
    }
    if (!allowed) {
      fill(root, { skipped: 'write_blocked_real_home' });
      continue;
    }

    for (const name of names) {
      const row = rowFor(name, root);
      rows.push(row);
      try {
        const plan = await buildPlan(agent, name, root, { isPrimary, realHome, log });
        row.action = plan.action;
        if (plan.diskSha256 === null) row.skipped = 'absent'; // no copy here (or already retired)
        else if (!plan.marker) row.skipped = 'not_pristine'; // the user's own folder, never touched
        else if (!RETIRABLE_ACTIONS.has(plan.action)) row.skipped = 'not_pristine'; // edited: CTM leaves it
        else {
          row.to = await retireCopyDir(root, agent, name, now(), log);
          row.retired = true;
        }
      } catch (error) {
        // REPORT: one target's failure is its own row; the remaining names still get their chance.
        row.error = `${agent}/${name}: ${error.message || String(error)}`;
      }
    }
  }
  return rows;
}

module.exports = {
  MANAGED_SKILLS,
  LEGACY_MANAGED_NAMES,
  MANAGED_AGENTS,
  skillsRootFor,
  writeAllowed,
  planSkillInstall,
  applySkillInstall,
  syncManagedSkills,
  retireLegacyManagedCopies,
  // Exported for tests / diagnostics, and for the other installer that shares this rule set:
  // lib/agent-bundle/codex-install.js (Codex install-mode) reuses MARKER_FILE/ROOT_RECORD_FILE,
  // readMarker, readRootRecord and writeRootRecord instead of growing a second copy of them.
  _internals: {
    compareVersions, sha256, readReleasedManifest, readMarker, readRootRecord, writeRootRecord,
    readBundledVersion, templateAgentFor, MARKER_FILE, ROOT_RECORD_FILE, BUNDLED_TEMPLATES_ROOT,
  },
};
