'use strict';

// Codex native memory files as a Memda source. Codex publishes two native layouts: MemoryVersion v1 keeps
// its notes under <CODEX_HOME>/memories and v2 under <CODEX_HOME>/memories_v2 (official Codex source read
// at the pinned checkout; that checkout is not proof the installed binary uses this layout). A configured
// CODEX_HOME is honoured, otherwise ~/.codex is used; with neither an explicit root nor CODEX_HOME the
// adapter scans both layouts when they exist. Inside a layout, memory_summary.md is the generated startup
// summary and MEMORY.md the generated detailed index — source artifacts, never typed user preferences —
// rollout_summaries/*.md are task evidence, and any other .md is an ordinary note that may carry optional
// typed frontmatter. builder-journal.md is split per dated entry (last 90 days only); any file named
// *denylist* is never read, a note whose frontmatter says `private: true` is skipped, and reads stay inside
// the configured roots: listMarkdownFiles never follows a symlinked entry, and this adapter lstat-qualifies
// each configured layout root and rollout directory, refusing to open one that is a symlink or not a
// directory. This adapter never enumerates provider session histories. It also does not claim Codex memory
// is unextracted: generic LLM extraction already covers codex-memory rows (brain/knowledge-categories.js);
// deterministic typed import is the parity gap.

const fs = require('fs');
const os = require('os');
const path = require('path');
const MemoryFileAdapter = require('./memory-file-adapter');
const { parseFrontmatter, contentSha, listMarkdownFiles, splitJournal } = require('./memory-files-common');

const JOURNAL = 'builder-journal.md';
const JOURNAL_MAX_AGE_MS = 90 * 24 * 3600 * 1000;
const SUMMARY_FILE = 'memory_summary.md'; // generated startup summary
const INDEX_FILE = 'MEMORY.md'; // generated detailed index
const ROLLOUT_DIR = 'rollout_summaries';
const V1_DIR = 'memories';
const V2_DIR = 'memories_v2';
// v2 source ids carry this prefix so the same basename in both layouts stays two distinct source ids.
// v1 ids (and an explicit constructor root) are unprefixed, exactly as before.
const V2_PREFIX = 'v2/';
const NOTE_TYPES = new Set(['user', 'feedback', 'project', 'reference']);

// A configured subtree's scan result. Only READABLE is authoritative for deletion: the directory itself was
// listed, so a file it used to hold and no longer holds was really removed. MISSING (not created, unmounted)
// and UNREADABLE (a symlink / non-directory we refuse to open, or EACCES) never tombstone the rows they
// produced — a root that goes away must not look like a root that was emptied.
const READABLE = 'readable';
const MISSING = 'missing';
const UNREADABLE = 'unreadable';

function _configuredCodexHome() {
  const env = typeof process.env.CODEX_HOME === 'string' ? process.env.CODEX_HOME.trim() : '';
  return env || path.join(os.homedir(), '.codex');
}

function _versionForDir(dir) {
  return path.basename(path.resolve(dir)) === V2_DIR ? 'v2' : 'v1';
}

// Generated-artifact role of a file inside its layout root. Only the four declared roles exist; an ordinary
// note (including a builder-journal entry) is 'note'.
function _nativeRole(rel, base) {
  if (base === SUMMARY_FILE) return 'summary';
  if (base === INDEX_FILE) return 'index';
  if (rel.startsWith(`${ROLLOUT_DIR}/`)) return 'rollout';
  return 'note';
}

// Optional descriptors an ordinary note carries for itself. Nothing is inferred from prose or from the
// filename: a note_type is recognized only when the frontmatter names one of the four typed kinds AND the
// note both names itself and describes itself; name/description/project are copied only when explicitly
// present and nonempty. These describe ONE imported file — they are never a canonical repository identity
// or a global trust scope. Returns null when the note is excluded (private: true).
function _noteDescriptors(role, text) {
  const attrs = parseFrontmatter(text).attrs;
  if (String(attrs.private).toLowerCase() === 'true') return null;
  const out = {};
  const name = String(attrs.name || '').trim();
  const description = String(attrs.description || '').trim();
  const project = String(attrs.project || '').trim();
  if (name) out.name = name;
  if (description) out.description = description;
  if (project) out.project = project;
  if (role === 'note' && NOTE_TYPES.has(attrs.type) && name && description) out.note_type = attrs.type;
  return out;
}

class CodexMemoryAdapter extends MemoryFileAdapter {
  // `root` is one explicit native layout directory (legacy callers); `codexHome` is the Codex home that
  // holds the layouts (default: configured CODEX_HOME, then ~/.codex).
  constructor({ root, now, codexHome } = {}) {
    super('codex-memory');
    this._now = typeof now === 'function' ? now : () => Date.now();
    if (root) {
      // Explicit layout root: current legacy source ids (relative to that path, unprefixed) and no other
      // path is read. The version is a descriptor only — it never changes an id.
      const dir = path.resolve(root);
      this.roots = [{ dir, prefix: '', version: _versionForDir(dir) }];
    } else {
      // `codexHome` (or the configured CODEX_HOME, or ~/.codex) is the home; each MemoryVersion layout
      // lives in its own directory under it and both are scanned.
      const home = path.resolve(codexHome || _configuredCodexHome());
      this.roots = [
        { dir: path.join(home, V1_DIR), prefix: '', version: 'v1' },
        { dir: path.join(home, V2_DIR), prefix: V2_PREFIX, version: 'v2' },
      ];
    }
    // `root` is the legacy primary root; kept for callers that read it.
    this.root = this.roots[0].dir;
    this._availability = new Map();
  }

  // Availability of each configured root's two subtrees as of the last scan:
  // { <root path>: { root: 'readable'|'missing'|'unreadable', rollout: ... } }.
  rootStatus() {
    return Object.fromEntries([...this._availability].map(([dir, state]) => [dir, { ...state }]));
  }

  scan() {
    const items = [];
    const availability = new Map();
    for (const entry of this.roots) availability.set(entry.dir, this._scanRoot(entry, items));
    this._availability = availability;
    return items;
  }

  // List one layout root and append its items. Each of the two subtrees the adapter owns (the layout root
  // itself and its rollout_summaries directory) is qualified separately: 'readable' means that directory was
  // listed successfully, so the absence of a file under it is a real deletion (isAuthoritativelyAbsent
  // below). 'missing' (not created / unmounted) and 'unreadable' (a symlink or non-directory we refuse to
  // open, or EACCES) are NOT authoritative: the rows that subtree produced survive until it is readable
  // again. A missing layout is normal (it is how "this machine is on v1" looks) and is not reported.
  _scanRoot(entry, items) {
    const state = { root: MISSING, rollout: MISSING };
    state.root = this._subtreeStatus(entry.dir, 'layout root');
    // A refused or absent root is never opened — not even to look for its rollout directory — so nothing
    // outside the configured path can be read through it; its rollout subtree inherits the same verdict
    // rather than being reported as absent.
    if (state.root !== READABLE) {
      state.rollout = state.root;
      return state;
    }
    this._collectItems(entry, items);
    const rolloutDir = path.join(entry.dir, ROLLOUT_DIR);
    state.rollout = this._subtreeStatus(rolloutDir, 'rollout directory');
    if (state.rollout === READABLE) this._collectItems(entry, items, rolloutDir);
    return state;
  }

  // Qualify one configured subtree with lstat (which never follows a link): a symlinked or non-directory
  // path is refused without being opened, so a symlinked layout or rollout directory can never widen the
  // read set past the configured roots. Only a real, listable directory is 'readable'.
  _subtreeStatus(target, label) {
    let stat;
    try {
      stat = fs.lstatSync(target);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return MISSING; // expected: this path is not here
      console.error(`[codex-memory] ${label} not scannable (${target}): ${err.code || err.message}`); // REPORT
      return UNREADABLE;
    }
    if (!stat.isDirectory()) {
      console.error(`[codex-memory] refusing ${label} (${target}): ${stat.isSymbolicLink() ? 'symlink' : 'not a directory'}`); // REPORT
      return UNREADABLE;
    }
    try {
      fs.readdirSync(target, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return MISSING; // expected: listed between the lstat and the read
      console.error(`[codex-memory] ${label} not scannable (${target}): ${err.code || err.message}`); // REPORT
      return UNREADABLE;
    }
    return READABLE;
  }

  _collectItems(entry, items, dir = entry.dir) {
    for (const file of listMarkdownFiles(dir)) {
      const base = path.basename(file);
      if (base.toLowerCase().includes('denylist')) continue;
      const rel = path.relative(entry.dir, file).split(path.sep).join('/');
      // One unreadable file is skipped and counted and the scan continues. The base class
      // records its source id and leaves that row un-tombstoned, so a partial scan still cannot look
      // like a deletion (the guarantee the old unconditional read carried by throwing).
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (error) {
        this._noteUnreadable(`${entry.prefix}${rel}`, error); // HANDLE: counted
        continue;
      }
      if (rel === JOURNAL) {
        items.push(...this._journalItems(entry, file, text));
        continue;
      }
      if (!text.trim()) continue;
      const role = _nativeRole(rel, base);
      const descriptors = _noteDescriptors(role, text);
      if (descriptors === null) continue; // private: true
      items.push(this._memory({
        entry,
        sourceId: `${entry.prefix}${rel}`,
        subject: base.replace(/\.md$/, ''),
        content: text.trim(),
        sha: contentSha(text),
        file,
        timestamp: fs.statSync(file).mtime.toISOString(),
        role,
        rel,
        descriptors,
      }));
    }
  }

  _journalItems(entry, file, text) {
    const cutoff = this._now() - JOURNAL_MAX_AGE_MS;
    const rel = JOURNAL;
    const out = [];
    for (const item of splitJournal(text)) {
      const at = Date.parse(`${item.date}T00:00:00Z`);
      if (!Number.isFinite(at) || at < cutoff || !item.body) continue;
      const body = `${item.title}\n\n${item.body}`;
      out.push(this._memory({
        entry,
        sourceId: `${entry.prefix}builder-journal/${item.date}/${contentSha(item.title).slice(0, 8)}`,
        subject: item.title,
        content: body,
        sha: contentSha(body),
        file,
        timestamp: `${item.date}T00:00:00.000Z`,
        role: 'note',
        rel,
        descriptors: {},
      }));
    }
    return out;
  }

  _memory({ entry, sourceId, subject, content, sha, file, timestamp, role, rel, descriptors }) {
    return {
      source_id: sourceId,
      content_sha: sha,
      memory: {
        source: 'codex-memory',
        source_id: sourceId,
        memory_type: 'codex-memory', // unchanged: the typed note kind lives in metadata.note_type
        direction: 'outbound',
        subject,
        content,
        metadata: JSON.stringify({
          file,
          content_sha: sha,
          modified: timestamp,
          native_version: entry.version,
          native_role: role,
          source_root: entry.dir,
          source_relative_path: rel,
          ...descriptors,
        }),
        timestamp,
        importance: 0.6,
      },
    };
  }

  // Per-subtree availability (shared agent memory): a file's absence is only a deletion when the
  // subtree that owns its id — the layout root, or its rollout_summaries directory — was read this pass. A
  // missing, unmounted, symlinked or unreadable subtree keeps every row it produced, even while the other
  // layout or the other subtree still returns content.
  isAuthoritativelyAbsent(sourceId) {
    const entry = this._rootForSourceId(sourceId);
    if (!entry) return false; // unknown provenance: never tombstone
    const state = this._availability.get(entry.dir);
    if (!state) return false; // nothing scanned yet: never tombstone
    const bare = entry.prefix && sourceId.startsWith(entry.prefix) ? sourceId.slice(entry.prefix.length) : sourceId;
    return (bare.startsWith(`${ROLLOUT_DIR}/`) ? state.rollout : state.root) === READABLE;
  }

  _rootForSourceId(sourceId) {
    for (const entry of this.roots) {
      if (entry.prefix && sourceId.startsWith(entry.prefix)) return entry;
    }
    return this.roots.find((entry) => !entry.prefix) || null;
  }

  shouldTombstone(sourceId) {
    const entry = this._rootForSourceId(sourceId);
    const bare = entry && entry.prefix && sourceId.startsWith(entry.prefix)
      ? sourceId.slice(entry.prefix.length)
      : sourceId;
    return !bare.startsWith('builder-journal/');
  }

  normalize(raw) { return raw; }
}

module.exports = CodexMemoryAdapter;
