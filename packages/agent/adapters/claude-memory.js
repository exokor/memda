'use strict';

// Claude Code auto-memory (<root>/<project>/memory/*.md) as a Memda source. MEMORY.md (the index) is
// derivable and skipped. Reads only inside the configured roots.

const fs = require('fs');
const os = require('os');
const path = require('path');
const MemoryFileAdapter = require('./memory-file-adapter');
const { parseFrontmatter, contentSha, listMarkdownFiles } = require('./memory-files-common');

const TYPES = new Set(['user', 'feedback', 'project', 'reference']);

class ClaudeMemoryAdapter extends MemoryFileAdapter {
  constructor({ roots, ownerName } = {}) {
    super('claude-memory');
    this.roots = Array.isArray(roots) && roots.length ? roots : [path.join(os.homedir(), '.claude', 'projects')];
    this.ownerName = ownerName || null;
  }

  _owner() {
    if (this.ownerName) return this.ownerName;
    try {
      return require('../brain').getOwnerName() || null;
    } catch {
      return null; // expected: no open brain (unit use); participants are simply omitted
    }
  }

  scan() {
    const items = [];
    const owner = this._owner();
    for (const root of this.roots) {
      let projects = [];
      try {
        projects = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue; // expected: root absent
        throw error; // RETHROW: unreadable root is reported by the ingest loop
      }
      for (const project of projects) {
        const memDir = path.join(root, project.name, 'memory');
        for (const file of listMarkdownFiles(memDir, { exclude: ['MEMORY.md'] })) {
          const base = path.basename(file);
          if (base.toLowerCase().includes('denylist')) continue;
          // One unreadable file is skipped and counted; the scan continues. _item keeps throwing;
          // the id recorded here is the same `${project}/${base}` _item puts on the item, so
          // isUnreadable() matches the recorded row in reconcile().
          let item = null;
          try {
            item = this._item(file, project.name, base, owner);
          } catch (error) {
            this._noteUnreadable(`${project.name}/${base}`, error); // HANDLE: counted
            continue;
          }
          if (item) items.push(item);
        }
      }
    }
    return items;
  }

  _item(file, project, base, owner) {
    const text = fs.readFileSync(file, 'utf8');
    const { attrs, body } = parseFrontmatter(text);
    if (String(attrs.private).toLowerCase() === 'true') return null;
    const type = TYPES.has(attrs.type) ? attrs.type : 'project';
    const content = `${attrs.description || ''}\n\n${body}`.trim();
    if (!content) return null;
    const sha = contentSha(text);
    const modified = attrs.modified || fs.statSync(file).mtime.toISOString();
    const links = [...new Set([...text.matchAll(/\[\[([^\]\n]+)\]\]/g)].map((m) => m[1].trim()))];
    const subject = attrs.name || base.replace(/\.md$/, '');
    return {
      source_id: `${project}/${base}`,
      content_sha: sha,
      memory: {
        source: 'claude-memory',
        source_id: `${project}/${base}`,
        memory_type: type,
        direction: 'outbound',
        ...(owner ? { participants: JSON.stringify([owner]) } : {}),
        subject,
        content,
        metadata: JSON.stringify({ file, project, content_sha: sha, type, modified, links, name: subject, description: attrs.description || '' }),
        timestamp: modified,
        importance: type === 'feedback' || type === 'user' ? 0.9 : 0.6,
      },
    };
  }

  normalize(raw) { return raw; }
}

module.exports = ClaudeMemoryAdapter;
