'use strict';

/**
 * Hub-side agent bundle builder.
 *
 * Pure except filesystem reads: no network, no persistence, no server wiring.
 * Later stages (push, box store, spawn injection) consume this module.
 *
 * The bundle is content addressed: `treeHash` is sha256 over the canonical JSON
 * of the sorted entry list, so identical content yields an identical hash on any
 * hub, regardless of mtime or directory order.
 *
 * Reading
 * every file's bytes on EVERY create was the push's dominant cost — 128 ms warm / 278 ms cold for an
 * unchanged 822-file tree. The per-file loop now looks the file up in `sha256Cache` FIRST (stat-first,
 * rsync's "quick check": realpath + size + mtime), so an unchanged tree is a walk + lstat plus one
 * stat-first lookup per file, and the home-path lint verdict comes from the cached per-file hit
 * lines instead of re-decoding every text file.
 */

const childProcess = require('child_process');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const fsp = require('fs/promises');
const installer = require('../coding-cli-skill-installer');
const { ctmPluginEnabled, ensureDefaultCtmPluginTree } = require('../ctm-plugin');

/** = box readRawBody cap (api-prompts.js) — larger files cannot be uploaded. */
const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Kept far under MAX_BUNDLE_BYTES; the cap itself is unchanged. */
const MAX_BUNDLE_BYTES = 128 * 1024 * 1024;
const MAX_ENTRIES = 20000;

/** A file is "text" for the home-path lint when no NUL byte appears here. */
const TEXT_PROBE_BYTES = 8192;

/** Claude user skills are never shipped: the account syncs them itself. */
const SKIPPED_SKILL_DIRS = new Set(['synced']);

/**
 * With the plugin lane on, CTM's
 * skills reach Claude Code as plugin skills (`/ctm:<name>`) from the BOX's own release, so the hub's
 * copies must not be pushed over them. Measured: a skill under an `--add-dir` root holds the bare
 * name over a plugin skill, and the hub's copy is another release's text — so a hub copy of a managed
 * name would shadow the box's own. Same names the box retires from its skill roots, plus the
 * pre-rename legacy names, whose hub copies would shadow the box's renamed plugin skills.
 */
const PLUGIN_MANAGED_SKILL_NAMES = new Set([
  ...Object.keys(installer.MANAGED_SKILLS),
  ...Object.keys(installer.LEGACY_MANAGED_NAMES),
]);

/** Command side: a hub COMMAND whose name is plugin-managed would hold the bare name over the
 *  box's own plugin skill exactly like a hub skill copy would, so the listing drops it on the same
 *  flag. Kept at the CALL SITE, so `listClaudeCommandItems` stays signature-clean for the box-side
 *  inventory (the same split `listClaudeSkillItems`' `skipPluginManaged` option makes).
 *
 *  The flag is the build's own `dropManaged`
 *  predicate — `ctmPluginEnabled() && boxHasCtmPlugin` — not `ctmPluginEnabled()` alone, because a box
 *  whose release predates the plugin receives the hub's plugin-tree copies of these very names and a
 *  drop would leave it with neither. */
function dropsPluginManagedName(item, dropManaged) {
  return !(dropManaged && PLUGIN_MANAGED_SKILL_NAMES.has(item.name));
}

/**
 * A Claude
 * personal command file is `<configDir>/commands/<n>.md`, and `<n>` is the slash name — so it is held
 * to the same character class a folder name would be, not to "any file name".
 */
const COMMAND_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The kinds whose "item folder" is ONE `.md` file rather than a walked directory. */
const COMMAND_KINDS = new Set(['command', 'project-command']);
/** The kinds produced from a hub repo's own `.claude/` (their entry prefix carries `projectRel`). */
const PROJECT_KINDS = new Set(['project-skill', 'project-command']);
/** How deep under $HOME a repo candidate may sit — `$HOME/<a>` and `$HOME/<a>/<b>`, no deeper. */
const MAX_PROJECT_DEPTH = 2;
/** `git ls-files` must answer inside this; a hung git never blocks (or delays) a build. */
const GIT_TIMEOUT_MS = 5000;
/** Default ON in source — `'0'` is the only value that turns personal commands off. */
const commandsOn = (env) => env.CTM_AGENT_BUNDLE_COMMANDS !== '0';
/** Repo items are opt-in per push (the box must have advertised `projects/`), so the option
 *  gates them too — but the flag itself is default-ON in source, never through a plist or.env. */
const projectsOn = (env) => env.CTM_AGENT_BUNDLE_PROJECT_SKILLS !== '0';

/**
 * Module-scope stat-first cache, keyed `${realpath}\0${size}\0${mtimeMs}` →
 * `{sha256: <64 hex>, isText: boolean, homeHits: Map<needle, number>}`.
 *
 * `homeHits` is the lint verdict PER NEEDLE, so a cached record answers both questions the
 * build asks of a file — its content hash and "which line carries the hub home prefix" — without
 * holding the file's text anywhere (`0` = a text file with no hit, `n` = the 1-based line of the
 * first hit; a non-text file is `0` by construction).
 *
 * The key is the rsync "quick check" identity: same realpath, same size, same mtime ⇒ same bytes.
 * No disk cache (keeps identity cheap without a second source of truth).
 */
const sha256Cache = new Map();

/** The lookup key for one walked file. */
function cacheKeyOf(file) {
  return `${file.realAbs}\0${file.size}\0${file.mtimeMs}`;
}

/**
 * The 1-based line of the first occurrence of `needle`, or 0 when no line contains it. Same split as
 * `findHomePathHit` used to do inline, so a cached verdict and a freshly computed one are the same
 * number by construction.
 */
function homeHitLineOf(text, needle) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(needle)) return i + 1;
  }
  return 0;
}

/**
 * The cached record for one walked file, reading its bytes ONLY when this process has not
 * already seen this `(realpath, size, mtimeMs, needle)` combination.
 *
 * @returns {Promise<{record: {sha256: string, isText: boolean, homeHits: Map<string, number>}|null,
 *   error: Error|null}>} `error` is set (and `record` null) when the bytes could not be read; the
 *   CALLER decides what an unreadable file means (a held-back item, or a null item hash).
 */
async function fileRecord(file, needle) {
  const key = cacheKeyOf(file);
  const cached = sha256Cache.get(key);
  if (cached && cached.homeHits.has(needle)) return { record: cached, error: null };
  let buffer;
  try {
    buffer = await fsp.readFile(file.abs);
  } catch (error) {
    return { record: null, error };
  }
  const isText = isTextBuffer(buffer);
  const record = {
    sha256: sha256Hex(buffer),
    isText,
    // The verdict for THIS needle. Bytes are identified by the key, so a record rebuilt for a second
    // needle (a different homeDir in the same process) starts from what those same bytes answer.
    homeHits: cached ? new Map(cached.homeHits) : new Map(),
  };
  record.homeHits.set(needle, isText ? homeHitLineOf(buffer.toString('utf8'), needle) : 0);
  sha256Cache.set(key, record);
  return { record, error: null };
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function comparePaths(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Canonical tree hash: sort by path (byte order), keep exactly
 * {path, mode, sha256, size} in that key order, JSON.stringify, sha256.
 *
 * @param {Array<{path: string, mode: number, sha256: string, size: number}>} entries
 * @returns {string} `sha256:<64 hex>`
 */
function computeTreeHash(entries) {
  const normalized = (Array.isArray(entries) ? entries : [])
    .map((entry) => ({
      path: entry.path,
      mode: entry.mode,
      sha256: entry.sha256,
      size: entry.size,
    }))
    .sort((a, b) => comparePaths(a.path, b.path));
  return `sha256:${sha256Hex(JSON.stringify(normalized))}`;
}

function isInside(root, candidate) {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

function isTextBuffer(buffer) {
  const probe = buffer.length > TEXT_PROBE_BYTES ? buffer.subarray(0, TEXT_PROBE_BYTES) : buffer;
  return probe.indexOf(0) === -1;
}

function stripQuotes(value) {
  const text = String(value == null ? '' : value).trim();
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return text.slice(1, -1);
    }
  }
  return text;
}

/**
 * Narrow YAML reader for `metadata.platforms` only.
 *
 * Deliberately not lib/skill-autocomplete.js's parser: that one flattens nested
 * keys, so `metadata:` / `  platforms:` would collapse into a bogus top-level
 * key. Recognizes:
 *   metadata:
 *     platforms: [darwin, linux]
 *   metadata:
 *     platforms:
 *       - darwin
 *
 * @param {string} text SKILL.md / plugin.json frontmatter source
 * @returns {string[]|null} platform list, or null when absent
 */
function parseFrontmatterPlatforms(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  if (lines.length < 2 || lines[0].trim() !== '---') return null;
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return null;
  const frontmatter = lines.slice(1, end);

  let metaIndex = -1;
  for (let i = 0; i < frontmatter.length; i += 1) {
    if (/^metadata\s*:\s*$/.test(frontmatter[i])) {
      metaIndex = i;
      break;
    }
  }
  if (metaIndex === -1) return null;

  for (let i = metaIndex + 1; i < frontmatter.length; i += 1) {
    const line = frontmatter[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent === 0) return null; // left the metadata block
    const match = line.match(/^\s+platforms\s*:\s*(.*)$/);
    if (!match) continue;
    const inline = match[1].trim();
    if (inline) {
      if (inline.startsWith('[') && inline.endsWith(']')) {
        return inline
          .slice(1, -1)
          .split(',')
          .map((item) => stripQuotes(item))
          .filter((item) => item.length > 0);
      }
      const scalar = stripQuotes(inline);
      return scalar ? [scalar] : null;
    }
    const list = [];
    for (let j = i + 1; j < frontmatter.length; j += 1) {
      const item = frontmatter[j];
      if (!item.trim()) continue;
      const itemIndent = item.match(/^\s*/)[0].length;
      const itemMatch = item.match(/^\s*-\s*(.+?)\s*$/);
      // YAML permits a block sequence either deeper than, or level with, its key.
      if (!itemMatch || itemIndent < indent) break;
      list.push(stripQuotes(itemMatch[1]));
    }
    return list.length ? list : null;
  }
  return null;
}

/** Platforms declared by a plugin's `.claude-plugin/plugin.json` (`metadata.platforms`). */
function parsePluginJsonPlatforms(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    /* expected: a malformed third-party plugin.json only means "no platform filter" */
    return null;
  }
  const metadata = parsed && typeof parsed === 'object' ? parsed.metadata : null;
  const platforms = metadata && typeof metadata === 'object' ? metadata.platforms : null;
  if (!Array.isArray(platforms)) return null;
  const list = platforms.map((item) => stripQuotes(item)).filter((item) => item.length > 0);
  return list.length ? list : null;
}

async function statOrNull(target) {
  try {
    return await fsp.stat(target);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

async function readTextOrNull(target) {
  try {
    return await fsp.readFile(target, 'utf8');
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR')) return null;
    throw err;
  }
}

async function readJsonObjectOrNull(target) {
  const text = await readTextOrNull(target);
  if (text == null) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    /* expected: an unreadable/garbled hub config means "no plugins", not a build failure */
    return null;
  }
}

/**
 * Claude user skills: every directory directly under realpath(<config>/skills)
 * that contains SKILL.md, minus `synced`. Entries may be symlinks to dirs — they
 * are followed. Top-level non-directories are ignored.
 *
 * The listing is a UNION of
 * `<configDir>/skills` and every `extraSkillRoots` entry, in that order. A Claude skill home may be
 * empty while the shared Codex/agents home (`<homeDir>/.agents/skills`) holds the user's skills, so
 * the HUB's Claude side is built from the same shared home the Codex lister
 * already reads — otherwise a hub whose `<configDir>/skills` is empty ships no user skills at all and
 * a user skill never reaches a box's Claude sessions. A name present in more than one root is
 * emitted ONCE, from the FIRST root that admits it (`<configDir>/skills` wins over an extra root),
 * so one name never yields two `claude/.claude/skills/<name>/SKILL.md` entries.
 *
 * `skipPluginManaged`: the HUB's bundle build passes `ctmPluginEnabled()` so every name
 * CTM ships as a plugin skill stays out of the bundle (the box's own release is the source of those;
 * a hub copy would shadow it); the same filter runs over every root. The box-side inventory and skill
 * transfer call this without it, and with no extra roots, so a managed copy on the box is
 * still seen exactly there.
 */
async function listClaudeSkillItems(configDir, { skipPluginManaged = false, extraSkillRoots = [] } = {}) {
  const roots = [path.join(configDir, 'skills')];
  for (const root of extraSkillRoots) {
    if (typeof root === 'string' && root && !roots.includes(root)) roots.push(root);
  }
  const items = [];
  const seen = new Set();
  for (const skillsDir of roots) {
    let dirents;
    try {
      dirents = await fsp.readdir(skillsDir, { withFileTypes: true });
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) continue; // this root has nothing
      throw err; // RETHROW: a skills folder we cannot list is not "no skills"
    }
    for (const dirent of dirents.slice().sort((a, b) => comparePaths(a.name, b.name))) {
      const name = dirent.name;
      if (name.startsWith('.')) continue;
      if (SKIPPED_SKILL_DIRS.has(name)) continue;
      if (skipPluginManaged && PLUGIN_MANAGED_SKILL_NAMES.has(name)) continue;
      if (seen.has(name)) continue; // first root wins (configDir before any extra root)
      const dir = path.join(skillsDir, name);
      const stat = await statOrNull(dir);
      if (!stat || !stat.isDirectory()) continue; // stray files (e.g. foo.skill) are ignored
      const skillMd = await statOrNull(path.join(dir, 'SKILL.md'));
      if (!skillMd || !skillMd.isFile()) continue;
      seen.add(name);
      items.push({ agent: 'claude', kind: 'skill', name, dirName: name, rootDir: dir });
    }
  }
  return items;
}

/**
 * Claude PERSONAL commands — every regular file directly under
 * `realpath(<configDir>/commands)` named `<n>.md`, where `<n>` matches COMMAND_NAME_RE and is not
 * dot-prefixed. A missing `commands/` folder is `[]`, not an error (the same rule as the skill
 * lister above).
 *
 * A SUBDIRECTORY is an item with `nested: true` (never flattened, never walked) — a skill folder
 * cannot express the `dir:name` namespace the hub's command loader gives it, so the loop holds it
 * back with `nested_command` instead of shipping something with a different name.
 *
 * A symlink, socket or FIFO is skipped: the build needs bytes it can read and lint, and `dirent` is
 * deliberately not followed here (an in-root symlink is fine for a walked folder, not for a one-file
 * item whose entry path is the file's own name).
 *
 * @param {string} configDir the agent config dir (`~/.claude`, or $CLAUDE_CONFIG_DIR)
 * @returns {Promise<Array<{agent: 'claude', kind: 'command', name: string, dirName: string,
 *   file: string, nested?: true}>>}
 */
async function listClaudeCommandItems(configDir) {
  const commandsDir = path.join(configDir, 'commands');
  let dirents;
  try {
    dirents = await fsp.readdir(commandsDir, { withFileTypes: true });
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return [];
    throw err; // RETHROW: a commands/ folder we cannot list is not "no commands"
  }
  const items = [];
  for (const dirent of dirents.slice().sort((a, b) => comparePaths(a.name, b.name))) {
    const name = dirent.name;
    if (name.startsWith('.')) continue;
    const file = path.join(commandsDir, name);
    if (dirent.isDirectory()) {
      items.push({ agent: 'claude', kind: 'command', name, dirName: name, file, nested: true });
      continue;
    }
    if (!dirent.isFile()) continue; // symlinks, sockets, FIFOs, devices
    if (!name.endsWith('.md')) continue; // only.md files are commands
    const stem = name.slice(0, -'.md'.length);
    if (!COMMAND_NAME_RE.test(stem)) continue;
    items.push({ agent: 'claude', kind: 'command', name: stem, dirName: stem, file });
  }
  return items;
}

/** A candidate we may not look at is a candidate we do not scan. macOS TCC answers EPERM for
 *  a protected folder (`~/Library/Mail`, `~/Pictures/Photos Library`, …) and a bare `chmod 000` answers
 *  EACCES; either one is ordinary for a home-directory walk, and neither may abort the whole build. */
const UNREADABLE_DIR_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);

/** The sorted dirents of `dir`, or `[]` when it is not there or not readable. */
async function readDirentsOrEmpty(dir) {
  try {
    return (await fsp.readdir(dir, { withFileTypes: true })).slice().sort((a, b) => comparePaths(a.name, b.name));
  } catch (err) {
    // expected: a missing OR unreadable directory simply is not a candidate — one TCC-protected
    // folder under $HOME must never abort the whole bundle (no tree at all, on every box).
    if (err && UNREADABLE_DIR_CODES.has(err.code)) return [];
    throw err; // RETHROW: any other read fault is real and must not be hidden
  }
}

/** A repo has a `.git` ENTRY — a directory, or the plain file a linked worktree carries. */
async function hasGitEntry(repoDir) {
  try {
    await fsp.lstat(path.join(repoDir, '.git'));
    return true;
  } catch (err) {
    // expected: same rule as above — a `.git` we cannot stat (EACCES/EPERM) means this directory is
    // not a candidate we can use, never a failed build.
    if (err && UNREADABLE_DIR_CODES.has(err.code)) return false;
    throw err; // RETHROW: an unreadable candidate is not "not a repo"
  }
}

/** A repo candidate is only interesting when it carries its OWN `.claude/commands` or
 *  `.claude/skills` directory. Neither present → not a candidate at all (no git run). */
async function hasProjectClaudeDir(repoDir) {
  for (const name of ['commands', 'skills']) {
    const stat = await statOrNull(path.join(repoDir, '.claude', name));
    if (stat && stat.isDirectory()) return true;
  }
  return false;
}

/**
 * `git -C <repo> ls-files -z --.claude/commands.claude/skills`, through the INJECTED
 * execFile (no shell, so a repo path is never re-parsed as a command line). Rejects on any failure —
 * a non-zero exit, a spawn error, the 5 s timeout — and the caller turns that into `git_unavailable`.
 */
function listTrackedPaths(execFileImpl, repoDir, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      'git',
      ['-C', repoDir, 'ls-files', '-z', '--', '.claude/commands', '.claude/skills'],
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) {
          reject(error); // RETHROW (async): git failed, so this repo's tracked set is UNKNOWN
          return;
        }
        resolve(String(stdout == null ? '' : stdout));
      },
    );
  });
}

/**
 * The hub repos' OWN untracked `.claude/` items.
 *
 * Candidates are exactly `$HOME/<a>` and `$HOME/<a>/<b>` (non-dot names) that hold a `.git` entry and
 * a `.claude/commands` or `.claude/skills` directory. No DB read, no session list, no scan deeper than
 * two levels — and any path with a `.claude` segment is out, which is what keeps a repo's worktrees
 * (`…/.claude/worktrees/w`) out of the candidate set.
 *
 * One `git ls-files` per candidate decides what ships — a command file that git does NOT track,
 * or a skill dir with no tracked file inside it. A tracked item already reaches every box through git,
 * so shipping it too would double the name. A repo whose git call fails is held back ENTIRELY, with
 * `git_unavailable`: the builder never guesses what git would have said.
 *
 * @param {string} homeDir the hub user's home (repo paths are reported RELATIVE to it)
 * @param {{execFileImpl?: Function, timeoutMs?: number}} [options]
 * @returns {Promise<Array<object>>} items, plus pre-resolved held-back rows
 *   `{agent:'claude', kind:'project', name: <home-relative repo path>, reason:'git_unavailable'}`
 */
async function listProjectItems(homeDir, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const execFileImpl = typeof opts.execFileImpl === 'function' ? opts.execFileImpl : childProcess.execFile;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : GIT_TIMEOUT_MS;
  const resolvedHome = String(homeDir).replace(/\/+$/, '') || '/';
  const out = [];

  // The candidate set, widest-first and sorted, so two builds on one machine agree.
  const candidates = [];
  const frontier = [{ rel: '', dir: resolvedHome, depth: 0 }];
  for (let index = 0; index < frontier.length; index += 1) {
    const current = frontier[index];
    if (current.depth >= MAX_PROJECT_DEPTH) continue;
    for (const entry of await readDirentsOrEmpty(current.dir)) {
      if (entry.name.startsWith('.')) continue;
      if (!entry.isDirectory()) continue;
      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      const dir = path.join(current.dir, entry.name);
      candidates.push({ rel, dir });
      frontier.push({ rel, dir, depth: current.depth + 1 });
    }
  }
  candidates.sort((a, b) => comparePaths(a.rel, b.rel));

  for (const candidate of candidates) {
    // A `.claude` segment inside the repo's own home-relative path is never a repo: it is the agent's
    // own folder (or a worktree under it), and the scan keeps those out.
    if (candidate.rel.split('/').includes('.claude')) continue;
    if (!(await hasGitEntry(candidate.dir))) continue;
    if (!(await hasProjectClaudeDir(candidate.dir))) continue;

    let tracked;
    try {
      const stdout = await listTrackedPaths(execFileImpl, candidate.dir, timeoutMs);
      tracked = new Set(stdout.split('\0').filter((entry) => entry.length > 0));
    } catch (error) {
      /* expected (REPORT): git could not answer for this repo — the builder holds the WHOLE repo back
         rather than shipping a guess; the other candidates are unaffected */
      out.push({ agent: 'claude', kind: 'project', name: candidate.rel, reason: 'git_unavailable' });
      continue;
    }

    const claudeDir = path.join(candidate.dir, '.claude');
    // Inside a repo: the same `.md` stem rule, the same dot-name and nested rules.
    for (const item of await listClaudeCommandItems(claudeDir)) {
      if (!item.nested && tracked.has(`.claude/commands/${path.basename(item.file)}`)) continue;
      out.push({
        agent: 'claude', kind: 'project-command', name: item.name, dirName: item.name,
        projectRel: candidate.rel, file: item.file, ...(item.nested ? { nested: true } : {}),
      });
    }
    // A skill dir ships only when NOTHING inside it is tracked; one tracked file means git
    // already delivers this folder to every box.
    for (const item of await listClaudeSkillItems(claudeDir)) {
      const prefix = `.claude/skills/${item.name}/`;
      if ([...tracked].some((entry) => entry.startsWith(prefix))) continue;
      out.push({
        agent: 'claude', kind: 'project-skill', name: item.name, dirName: item.name,
        projectRel: candidate.rel, rootDir: item.rootDir,
      });
    }
  }
  return out;
}

/**
 * Claude plugins: enabled === true in settings.json `enabledPlugins`, minus the
 * per-machine exclude list, using the first installed_plugins.json record's
 * installPath. Missing config files mean "no plugins" (not an error).
 */
async function listPluginItems(configDir, excludePlugins) {
  const installed = await readJsonObjectOrNull(path.join(configDir, 'plugins', 'installed_plugins.json'));
  const settings = await readJsonObjectOrNull(path.join(configDir, 'settings.json'));
  if (!installed || !settings) return [];
  const enabled = settings.enabledPlugins;
  if (!enabled || typeof enabled !== 'object' || Array.isArray(enabled)) return [];
  const records = installed.plugins;
  const recordMap = records && typeof records === 'object' && !Array.isArray(records) ? records : {};
  const excluded = new Set(Array.isArray(excludePlugins) ? excludePlugins.map(String) : []);
  const items = [];
  const dirNames = new Set();
  for (const id of Object.keys(enabled).sort(comparePaths)) {
    if (enabled[id] !== true) continue;
    if (excluded.has(id)) continue;
    const list = recordMap[id];
    const first = Array.isArray(list) ? list[0] : null;
    const installPath = first && typeof first === 'object' && typeof first.installPath === 'string'
      ? first.installPath
      : null;
    const dirName = id.split('@')[0];
    // Two enabled plugins differing only after '@' would share plugins/<dirName>/; the first
    // (sorted id) ships, the other is held back rather than producing colliding entry paths.
    const collides = dirNames.has(dirName);
    dirNames.add(dirName);
    items.push({
      agent: 'claude',
      kind: 'plugin',
      name: id,
      dirName,
      rootDir: installPath,
      collides,
    });
  }
  return items;
}

async function listCodexRoot(rootDir, out, seen) {
  let dirents;
  try {
    dirents = await fsp.readdir(rootDir, { withFileTypes: true });
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return;
    throw err;
  }
  for (const dirent of dirents.slice().sort((a, b) => comparePaths(a.name, b.name))) {
    const name = dirent.name;
    if (name.startsWith('.') || name === '.system') continue;
    if (seen.has(name)) continue; // first root wins (`.agents` before `$CODEX_HOME`)
    const dir = path.join(rootDir, name);
    const stat = await statOrNull(dir);
    if (!stat || !stat.isDirectory()) continue;
    const skillMd = await statOrNull(path.join(dir, 'SKILL.md'));
    if (!skillMd || !skillMd.isFile()) continue;
    seen.add(name);
    out.push({ agent: 'codex', kind: 'skill', name, dirName: name, rootDir: dir });
  }
}

/**
 * Codex skills: directories under `<homeDir>/.agents/skills` and
 * `(env.CODEX_HOME || <homeDir>/.codex)/skills`, minus `.system`. On a name
 * collision the first root (`.agents`) wins.
 */
async function listCodexSkillItems(homeDir, env) {
  const roots = [path.join(homeDir, '.agents', 'skills')];
  const codexHome = typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim()
    ? env.CODEX_HOME.trim()
    : path.join(homeDir, '.codex');
  const codexSkills = path.join(codexHome, 'skills');
  if (codexSkills !== roots[0]) roots.push(codexSkills);
  const items = [];
  const seen = new Set();
  for (const root of roots) {
    await listCodexRoot(root, items, seen);
  }
  items.sort((a, b) => comparePaths(a.name, b.name));
  return items;
}

/**
 * Recursive walk of one item, sorted by relative POSIX path.
 * Skips dot-names, sockets/FIFOs/devices, and symlinks whose realpath leaves the
 * item's realpath root (in-root symlinks are followed and stored as files).
 *
 * @returns {Promise<{files?: Array<object>, error?: {reason: string, file: string}}>}
 */
async function walkItem(realRoot) {
  const files = [];
  const stack = [{ abs: realRoot, rel: '' }];
  // Real paths of directories already queued: an in-root symlink to an ancestor (a/loop ->..)
  // passes the containment check, so without this the walk would never end.
  const visitedDirs = new Set([realRoot]);
  while (stack.length) {
    const current = stack.pop();
    let dirents;
    try {
      dirents = await fsp.readdir(current.abs, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') continue; // vanished mid-walk
      return { error: { reason: 'unreadable', file: current.rel } };
    }
    const dirs = [];
    for (const dirent of dirents.slice().sort((a, b) => comparePaths(a.name, b.name))) {
      const name = dirent.name;
      if (name.startsWith('.')) continue;
      const abs = path.join(current.abs, name);
      const rel = current.rel ? `${current.rel}/${name}` : name;
      let realAbs = abs;
      if (dirent.isSymbolicLink()) {
        try {
          realAbs = await fsp.realpath(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') continue; // dangling symlink
          return { error: { reason: 'unreadable', file: rel } };
        }
        if (!isInside(realRoot, realAbs)) continue; // escapes the item folder
      }
      let stat;
      try {
        stat = await fsp.stat(abs);
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        return { error: { reason: 'unreadable', file: rel } };
      }
      if (stat.isDirectory()) {
        if (visitedDirs.has(realAbs)) continue;
        visitedDirs.add(realAbs);
        dirs.push({ abs, rel });
        continue;
      }
      if (!stat.isFile()) continue; // sockets, FIFOs, devices
      files.push({
        rel,
        abs,
        realAbs,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        mode: (stat.mode & 0o111) !== 0 ? 0o555 : 0o444,
      });
    }
    for (let i = dirs.length - 1; i >= 0; i -= 1) stack.push(dirs[i]);
  }
  files.sort((a, b) => comparePaths(a.rel, b.rel));
  return { files };
}

/**
 * First text file (sorted order) whose lines contain the hub home prefix.
 *
 * Fed the per-file HIT LINE (`file.rel` -> 1-based line, absent = no hit) rather than the
 * files' decoded text, so a fully cached build holds no file text in memory at all. The walk's own
 * order is the answer's order, exactly as before.
 *
 * @param {Array<{rel: string}>} files walked files, sorted by relative path
 * @param {Map<string, number>} homeHitByRel `rel` -> line of the first hit (0 or absent = no hit)
 * @returns {{file: string, line: number}|null}
 */
function findHomePathHit(files, homeHitByRel) {
  for (const file of files) {
    const line = homeHitByRel.get(file.rel);
    if (line) return { file: file.rel, line };
  }
  return null;
}

function heldBackEntry(item, reason, extra) {
  return Object.assign(
    { agent: item.agent, kind: item.kind, name: item.name, reason },
    extra || {},
  );
}

async function platformsForItem(item, realRoot) {
  if (item.kind === 'plugin') {
    const text = await readTextOrNull(path.join(realRoot, '.claude-plugin', 'plugin.json'));
    return text == null ? null : parsePluginJsonPlatforms(text);
  }
  // A command item has no folder — its frontmatter is the `.md` file itself.
  if (COMMAND_KINDS.has(item.kind)) {
    const text = await readTextOrNull(item.file);
    return text == null ? null : parseFrontmatterPlatforms(text);
  }
  const text = await readTextOrNull(path.join(realRoot, 'SKILL.md'));
  return text == null ? null : parseFrontmatterPlatforms(text);
}

function entryPrefix(item) {
  if (item.kind === 'plugin') return `plugins/${item.dirName}/`;
  if (item.agent === 'codex') return `codex/${item.name}/`;
  // A repo item rides its home-relative repo path, under the store's `projects/` root. A repo
  // COMMAND is the same shape as a repo skill — that is the whole point.
  if (PROJECT_KINDS.has(item.kind)) return `projects/${item.projectRel}/.claude/skills/${item.name}/`;
  return `claude/.claude/skills/${item.name}/`;
}

/**
 * The one-file walk of a command item — `[{rel:'SKILL.md', …}]`, mode 0o444, exactly the
 * shape `walkItem` produces for a one-file folder, so the loop below (size caps, stat-first cache,
 * lint) treats it identically. `item.file` is stat'ed/realed HERE, so the loop never needs a
 * `rootDir` for these kinds.
 *
 * @returns {Promise<{files?: Array<object>, reason?: string}>} `reason` is the held-back reason.
 */
async function commandItemFiles(item) {
  let realAbs;
  try {
    realAbs = await fsp.realpath(item.file);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { reason: 'unreadable' };
    throw err; // RETHROW: an unexpected read fault is the caller's to REPORT
  }
  const stat = await statOrNull(realAbs);
  if (!stat || !stat.isFile()) return { reason: 'unreadable' };
  return {
    files: [{ rel: 'SKILL.md', abs: item.file, realAbs, size: stat.size, mtimeMs: stat.mtimeMs, mode: 0o444 }],
  };
}

/**
 * The hub's own ctm plugin-tree skills, as
 * ordinary Claude skill items, for a box whose release predates the plugin.
 *
 * One item per name in `tree.skills` whose `<claudePluginDir>/skills/<name>/SKILL.md` is a real file.
 * A name that already produced a `claude/.claude/skills/<name>/SKILL.md` entry — a hub skill or a
 * personal command of that name, both of which ride that same prefix — is skipped, because the tree
 * copy would otherwise be a second entry for one path.
 *
 * Skills never block a session. A tree that cannot be built is REPORTED
 * (a one-line warning, never file contents) and the build proceeds without these items; a name whose
 * SKILL.md is missing or unreadable is simply not an item.
 *
 * @param {Function} ctmPluginTree `() => Promise<{claudePluginDir: string, skills: string[]}>`
 * @param {Array<object>} items the items already listed (read-only here)
 * @returns {Promise<Array<object>>} the extra skill items, possibly `[]`
 */
async function pluginTreeSkillItems(ctmPluginTree, items) {
  const listed = new Set(
    items
      .filter((item) => item.agent === 'claude' && (item.kind === 'skill' || item.kind === 'command'))
      .map((item) => item.name),
  );
  const extra = [];
  try {
    const tree = await (typeof ctmPluginTree === 'function' ? ctmPluginTree() : null);
    const names = tree && Array.isArray(tree.skills) ? tree.skills : [];
    for (const name of names) {
      if (typeof name !== 'string' || name === '' || listed.has(name)) continue;
      const dir = path.join(tree.claudePluginDir, 'skills', name);
      const skillMd = await statOrNull(path.join(dir, 'SKILL.md'));
      if (!skillMd || !skillMd.isFile()) continue;
      extra.push({ agent: 'claude', kind: 'skill', name, dirName: name, rootDir: dir });
      listed.add(name);
    }
  } catch (error) {
    // REPORT: a tree this hub cannot build costs the managed skills, never the session. Nothing
    // here is fatal, and the warning carries no file contents.
    console.warn(`[agent-bundle] ctm plugin tree unavailable; building without its skills: ${(error && error.message) || error}`);
  }
  return extra;
}

/**
 * The hub's Claude skill and command items for one box.
 * `dropManaged` is the ONE predicate both the skill lister and the command filter read:
 * The drop of the CTM-managed names is right exactly when BOTH sides carry the plugin (the hub's lane
 * is on AND the box's launches pass `--plugin-dir`). For a box whose release predates the plugin the
 * names are kept and the hub's own plugin-tree skills are appended, so the box gets the hub's bytes
 * instead of nothing; a box that HAS the plugin gets neither (its release is the source).
 * Personal commands ride as skill-form entries.
 *
 * `extraSkillRoots` is the shared
 * Codex/agents skill home (`<homeDir>/.agents/skills`); the skill listing is the union of it and
 * `<configDir>/skills`, which wins a name collision.
 */
async function listHubClaudeItems(configDir, env, { boxHasCtmPlugin, ctmPluginTree, extraSkillRoots = [] }) {
  const dropManaged = ctmPluginEnabled() && boxHasCtmPlugin;
  const items = [
    ...(await listClaudeSkillItems(configDir, { skipPluginManaged: dropManaged, extraSkillRoots })),
    ...(commandsOn(env) ? (await listClaudeCommandItems(configDir)).filter((item) => dropsPluginManagedName(item, dropManaged)) : []),
  ];
  if (ctmPluginEnabled() && !boxHasCtmPlugin) items.push(...(await pluginTreeSkillItems(ctmPluginTree, items)));
  return items;
}

/**
 * The hub's raw item list, in build order: Claude skills + commands, installed plugins, Codex skills,
 * and (opt-in) each project's own `.claude/skills` + commands. Split out of `buildAgentBundle` so that
 * function stays inside its own-line budget (`../../tools/file-size-lint.js`); it is a plain pass-through of
 * the caller's options and holds no state.
 *
 * The Claude listing UNIONS
 * `<configDir>/skills` with the shared Codex/agents home, `<homeDir>/.agents/skills` — the directory
 * the user skills actually live in. Without it a hub whose `<configDir>/skills` is empty ships
 * no user skills at all on the `claude/.claude/skills/` side, and every Claude session on a box that
 * mounts its tree (`--add-dir <tree>/claude`) loses them all.
 */
async function collectHubItems({
  resolvedHome, configDir, env, excludePlugins, boxHasCtmPlugin, ctmPluginTree, includeProjects, projectScan,
}) {
  return [
    ...(await listHubClaudeItems(configDir, env, {
      boxHasCtmPlugin,
      ctmPluginTree,
      extraSkillRoots: [path.join(resolvedHome, '.agents', 'skills')],
    })),
    ...(await listPluginItems(configDir, excludePlugins)),
    ...(await listCodexSkillItems(resolvedHome, env)),
    // A box that never advertised `projects/` never receives one.
    ...(includeProjects && projectsOn(env) ? await listProjectItems(resolvedHome, projectScan) : []),
  ];
}

/**
 * Build the content-addressed bundle description of the hub's agent skills.
 *
 * @param {object} opts
 * @param {'darwin'|'linux'|'win32'} opts.targetPlatform box platform (from its sync manifest probe)
 * @param {string[]} [opts.excludePlugins]              plugin ids excluded for this machine
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.homeDir]
 * @param {boolean} [opts.includeProjects] the CALLER learned this box accepts `projects/`
 *   (push.js asked `GET /api/agent-bundles/capabilities` first) — an older box gets exactly today's
 *   tree plus the skill-form commands.
 * @param {boolean} [opts.boxHasCtmPlugin]
 *   the CALLER learned this box's own launches carry the ctm plugin (`--plugin-dir`), so the CTM-managed
 *   names are dropped — the box's release is their source. DEFAULT FALSE: a box that never said so is
 *   assumed to LACK the plugin, which is the incident case this change fixes (the box gets the hub's
 *   plugin-tree skills instead of nothing).
 * @param {Function} [opts.ctmPluginTree] test seam: `() => Promise<{claudePluginDir, skills}>`, the
 *   hub's own ctm plugin tree (default: `ensureDefaultCtmPluginTree`, the one memoized build).
 * @param {{execFileImpl?: Function, timeoutMs?: number}} [opts.projectScan] passed to `listProjectItems`
 * @returns {Promise<object>} BundleBuild
 */
async function buildAgentBundle({
  targetPlatform,
  excludePlugins = [],
  env = process.env,
  homeDir = os.homedir(),
  includeProjects = false,
  boxHasCtmPlugin = false,
  // The hub's own plugin tree, read lazily and only for a box that lacks the plugin.
  ctmPluginTree = () => ensureDefaultCtmPluginTree(),
  // The repo scan's options (`execFileImpl`, `timeoutMs`) — the unit tests' seam for `git ls-files`.
  projectScan = {},
}) {
  const resolvedHome = String(homeDir).replace(/\/+$/, '') || '/';
  const configDir = typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()
    ? env.CLAUDE_CONFIG_DIR.trim()
    : path.join(resolvedHome, '.claude');
  const needle = `${resolvedHome}/`;

  const items = await collectHubItems({
    resolvedHome, configDir, env, excludePlugins, boxHasCtmPlugin, ctmPluginTree, includeProjects, projectScan,
  });

  // A skill beats a command of the same name on the hub, so the hub's own `/x` keeps meaning
  // the skill. A repo command shadows only inside ITS repo (`projectRel`), exactly like the hub,
  // where `commands/x.md` and `skills/x/SKILL.md` are two scopes and not one.
  const skillNames = new Set(items.filter((item) => item.agent === 'claude' && item.kind === 'skill').map((item) => item.name));
  const projectSkillNames = new Set(
    items.filter((item) => item.kind === 'project-skill').map((item) => `${item.projectRel}\0${item.name}`),
  );

  const entries = [];
  const acceptedItems = [];
  const heldBack = [];
  const warnings = [];
  const blobsByHash = new Map();
  let totalBytes = 0;
  let overLimit = false;

  for (const item of items) {
    // A row that already carries its reason is a resolved verdict (a repo git could not answer
    // for), never work to do — it is reported as it stands.
    if (item.reason) {
      heldBack.push(heldBackEntry(item, item.reason));
      continue;
    }
    if (overLimit) {
      heldBack.push(heldBackEntry(item, 'too_large'));
      continue;
    }
    if (item.collides) {
      heldBack.push(heldBackEntry(item, 'name_collision'));
      continue;
    }
    // The two decisions that are properties of the ITEM LIST, not of its bytes.
    if (item.kind === 'command' && skillNames.has(item.name)) {
      heldBack.push(heldBackEntry(item, 'shadowed_by_skill'));
      continue;
    }
    if (item.kind === 'project-command' && projectSkillNames.has(`${item.projectRel}\0${item.name}`)) {
      heldBack.push(heldBackEntry(item, 'shadowed_by_skill'));
      continue;
    }
    if (item.nested) {
      heldBack.push(heldBackEntry(item, 'nested_command'));
      continue;
    }

    // A command item's "folder" is one file; everything else is a walked directory.
    const isCommand = COMMAND_KINDS.has(item.kind);
    let realRoot = null;
    let files;
    if (isCommand) {
      const one = await commandItemFiles(item);
      if (one.reason) {
        heldBack.push(heldBackEntry(item, one.reason));
        continue;
      }
      files = one.files;
    } else {
      if (!item.rootDir) {
        heldBack.push(heldBackEntry(item, 'unreadable'));
        continue;
      }
      try {
        realRoot = await fsp.realpath(item.rootDir);
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
          heldBack.push(heldBackEntry(item, 'unreadable'));
          continue;
        }
        throw err;
      }
      const rootStat = await statOrNull(realRoot);
      if (!rootStat || !rootStat.isDirectory()) {
        heldBack.push(heldBackEntry(item, 'unreadable'));
        continue;
      }
    }

    // Platform filter — skipped entirely when the author declared another platform.
    const platforms = await platformsForItem(item, realRoot);
    if (Array.isArray(platforms) && platforms.length > 0 && !platforms.includes(targetPlatform)) {
      heldBack.push(heldBackEntry(item, 'platform', { file: platformFile(item) }));
      continue;
    }

    if (!isCommand) {
      const walked = await walkItem(realRoot);
      if (walked.error) {
        heldBack.push(heldBackEntry(item, walked.error.reason, { file: walked.error.file }));
        continue;
      }
      files = walked.files;
    }

    const oversized = files.find((file) => file.size > MAX_FILE_BYTES);
    if (oversized) {
      heldBack.push(heldBackEntry(item, 'too_large', { file: oversized.rel }));
      continue;
    }

    const itemBytes = files.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes + itemBytes > MAX_BUNDLE_BYTES || entries.length + files.length > MAX_ENTRIES) {
      overLimit = true;
      heldBack.push(heldBackEntry(item, 'too_large'));
      continue;
    }

    const hashed = [];
    let unreadable = null;
    const homeHitByRel = new Map();
    for (const file of files) {
      // The stat-first lookup happens BEFORE the read, so an unchanged tree never touches the
      // file's bytes at all — the hash, the text/binary verdict and the hit line all come from
      // the cached record.
      const { record, error } = await fileRecord(file, needle);
      if (error) {
        unreadable = { reason: 'unreadable', file: file.rel };
        break;
      }
      const line = record.homeHits.get(needle);
      if (line) homeHitByRel.set(file.rel, line);
      hashed.push({ rel: file.rel, abs: file.abs, mode: file.mode, size: file.size, sha256: record.sha256 });
    }
    if (unreadable) {
      heldBack.push(heldBackEntry(item, unreadable.reason, { file: unreadable.file }));
      continue;
    }

    const prefix = entryPrefix(item);
    const hit = findHomePathHit(hashed, homeHitByRel);
    if (hit) {
      if (item.kind === 'plugin') {
        // We do not own third-party plugin text — warn, still ship it.
        warnings.push({
          kind: 'plugin',
          name: item.name,
          reason: 'hub_home_path',
          file: hit.file,
          line: hit.line,
        });
      } else {
        heldBack.push(heldBackEntry(item, 'hub_home_path', { file: hit.file, line: hit.line }));
        continue;
      }
    }

    const itemEntries = hashed.map((file) => ({
      path: `${prefix}${file.rel}`,
      mode: file.mode,
      sha256: file.sha256,
      size: file.size,
    }));
    entries.push(...itemEntries);
    for (const file of hashed) {
      if (!blobsByHash.has(file.sha256)) blobsByHash.set(file.sha256, file.abs);
    }
    totalBytes += itemBytes;
    acceptedItems.push({
      agent: item.agent,
      kind: item.kind,
      name: item.name,
      // A repo item cannot be identified by its name alone — two repos may both have `/t`.
      ...(PROJECT_KINDS.has(item.kind) ? { projectRel: item.projectRel } : {}),
      itemHash: computeTreeHash(hashed.map((file) => ({
        path: file.rel,
        mode: file.mode,
        sha256: file.sha256,
        size: file.size,
      }))),
    });
  }

  entries.sort((a, b) => comparePaths(a.path, b.path));

  return {
    schema: 1,
    treeHash: computeTreeHash(entries),
    entries,
    items: acceptedItems,
    heldBack,
    warnings,
    blobsByHash,
  };
}

function platformFile(item) {
  return item.kind === 'plugin' ? '.claude-plugin/plugin.json' : 'SKILL.md';
}

/**
 * The build-IDENTICAL
 * `items[].itemHash` of ONE item folder, for the box's own skill roots.
 *
 * This is the same walk (`walkItem`'s dot-name / symlink / mode rules) and the same canonical
 * entry list `buildAgentBundle` folds into `items[].itemHash` — deliberately NOT
 * lib/agent-bundle/codex-install.js's `dirHash`, which is a different hash of a different entry
 * shape (the marker `sha256`, never comparable with an item hash). The box and the hub
 * therefore agree on an item hash for identical bytes, which is what the classification rules
 * compare (`tests/agent-bundle-inventory.test.js`).
 *
 * @param {string} rootDir the item folder (an item root, symlinks inside it are followed in-root)
 * @returns {Promise<string|null>} `sha256:<64 hex>`, or null when the folder has vanished
 *          (ENOENT/ENOTDIR mid-walk) — an item that is not there is not an item, and a hash for it
 *          would be a lie. A genuine read fault is RETHROWN for the caller to REPORT.
 */
async function itemHashOfDir(rootDir) {
  let realRoot;
  try {
    realRoot = await fsp.realpath(String(rootDir == null ? '' : rootDir));
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
  const walked = await walkItem(realRoot);
  if (walked.error) return null;
  const hashed = [];
  for (const file of walked.files) {
    // Same stat-first cache as `buildAgentBundle` — this hasher has no home-path needle, so it
    // reads only when the key is unknown, and the record it stores answers the hash alone.
    const key = cacheKeyOf(file);
    let record = sha256Cache.get(key);
    if (!record) {
      let buffer;
      try {
        buffer = await fsp.readFile(file.abs);
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null; // vanished mid-walk
        throw err; // RETHROW: a real read fault is the caller's to REPORT
      }
      const isText = isTextBuffer(buffer);
      record = { sha256: sha256Hex(buffer), isText, homeHits: new Map() };
      sha256Cache.set(key, record);
    }
    hashed.push({ path: file.rel, mode: file.mode, sha256: record.sha256, size: file.size });
  }
  return computeTreeHash(hashed);
}

module.exports = {
  buildAgentBundle,
  computeTreeHash,
  // The box inventory hashes one item folder with the SAME walk and the SAME canonical entry
  // list the builder uses — this export is the one hasher, so the two can never drift.
  itemHashOfDir,
  // The box enumerates ITS skill roots with the SAME listers the hub enumerates its own
  // (`synced/` skipped for Claude, `.system` skipped for Codex, `.agents` before `$CODEX_HOME`), so
  // "the same skill" means the same folder on both sides.
  listClaudeSkillItems,
  listCodexSkillItems,
  // The personal-command
  // lister, exported so the builder-parity test can pin the rules (a `.md` stem becomes a
  // skill folder's name) without a build, and so the repo scan reuses the SAME rules inside a repo.
  listClaudeCommandItems,
  // The repo-scoped lister. Exported for the same reason — its git-injection seam
  // and its candidate bounds are the things the acceptance tests have to pin directly.
  listProjectItems,
  // The export leg (`lib/agent-bundle/skill-transfer.js`) ships ONE item's bytes, and it walks
  // that folder with THIS walk — the same dot-name/symlink/`isFile` rules the hub's own builder uses —
  // so an exported item and a hub-built item of identical bytes carry the same entry list by
  // construction, never by a second implementation of the same rules.
  walkItem,
  MAX_FILE_BYTES,
  MAX_BUNDLE_BYTES,
  MAX_ENTRIES,
};
