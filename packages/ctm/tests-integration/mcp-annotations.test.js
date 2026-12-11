'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
const fs = require('fs');

const ann = require('../lib/mcp-annotations');
const mcpRisk = require('../lib/mcp-risk');

const FIXTURE = path.join(__dirname, '..', 'tests', 'fixtures', 'fake-mcp-stdio-server.js');

describe('mcp-annotations', () => {
  afterEach(() => mcpRisk.clearAnnotations());

  describe('CURATED_ANNOTATIONS (seed sanity)', () => {
    it('marks the stranding read-only tools readOnlyHint:true', () => {
      for (const t of ['detect_changes', 'trace_path', 'search_graph', 'index_status']) {
        assert.strictEqual(
          ann.CURATED_ANNOTATIONS[`codebase-memory-mcp/${t}`].readOnlyHint, true,
          `${t} should be seeded read-only`,
        );
      }
    });

    it('NEVER seeds readOnlyHint:true on a mutating/destructive tool', () => {
      for (const t of ['index_repository', 'ingest_traces', 'delete_project', 'manage_adr']) {
        const e = ann.CURATED_ANNOTATIONS[`codebase-memory-mcp/${t}`];
        assert.ok(!e || e.readOnlyHint !== true, `${t} must not be seeded read-only`);
      }
    });

    it('fixes the reported strand end-to-end via the shared classifier', () => {
      mcpRisk.loadAnnotations(ann.buildAnnotationMap());
      assert.strictEqual(mcpRisk.classifyMcp({ server: 'codebase-memory-mcp', tool: 'detect_changes', target: 'MCP detect_changes' }), 'read');
      assert.strictEqual(mcpRisk.classifyMcp({ server: 'codebase-memory-mcp', tool: 'trace_path', target: 'MCP trace_path' }), 'read');
      // mutating siblings still route to review (not auto-approved)
      assert.notStrictEqual(mcpRisk.classifyMcp({ server: 'codebase-memory-mcp', tool: 'delete_project', target: 'MCP delete_project' }), 'read');
      assert.notStrictEqual(mcpRisk.classifyMcp({ server: 'codebase-memory-mcp', tool: 'index_repository', target: 'MCP index_repository' }), 'read');
    });
  });

  describe('liveHarvestEnabled (default ON, opt-out)', () => {
    it('is ON when unset or empty', () => {
      assert.strictEqual(ann.liveHarvestEnabled({}), true);
      assert.strictEqual(ann.liveHarvestEnabled({ CTM_MCP_ANNOTATION_LIVE: '' }), true);
    });
    it('is ON for affirmative / arbitrary values', () => {
      for (const v of ['1', 'true', 'on', 'yes', 'anything']) {
        assert.strictEqual(ann.liveHarvestEnabled({ CTM_MCP_ANNOTATION_LIVE: v }), true, `${v} → on`);
      }
    });
    it('is OFF only for explicit opt-out tokens (case/space-insensitive)', () => {
      for (const v of ['0', 'false', 'off', 'no', 'OFF', ' No ']) {
        assert.strictEqual(ann.liveHarvestEnabled({ CTM_MCP_ANNOTATION_LIVE: v }), false, `${v} → off`);
      }
    });
  });

  describe('annotationsFromToolsList', () => {
    it('extracts declared hints and lowercases server/tool keys', () => {
      const out = ann.annotationsFromToolsList('Acme', {
        tools: [
          { name: 'Get_Thing', annotations: { readOnlyHint: true } },
          { name: 'nuke', annotations: { destructiveHint: true, idempotentHint: false } },
        ],
      });
      assert.deepStrictEqual(out['acme/get_thing'], { readOnlyHint: true });
      assert.deepStrictEqual(out['acme/nuke'], { destructiveHint: true, idempotentHint: false });
    });

    it('skips tools with no annotations (they fall to the heuristic)', () => {
      const out = ann.annotationsFromToolsList('acme', {
        tools: [
          { name: 'plain' },
          { name: 'nullann', annotations: null },
          { name: 'emptyann', annotations: {} },
          { name: 'good', annotations: { readOnlyHint: true } },
        ],
      });
      assert.deepStrictEqual(Object.keys(out), ['acme/good']);
    });

    it('ignores non-boolean and unknown hint keys, tolerates junk input', () => {
      assert.deepStrictEqual(ann.annotationsFromToolsList('a', { tools: [{ name: 'x', annotations: { readOnlyHint: 'yes', bogus: 1 } }] }), {});
      assert.deepStrictEqual(ann.annotationsFromToolsList('a', null), {});
      assert.deepStrictEqual(ann.annotationsFromToolsList('', { tools: [{ name: 'x', annotations: { readOnlyHint: true } }] }), {});
    });
  });

  describe('buildAnnotationMap / mergeAnnotations', () => {
    it('live hints OVERRIDE the curated seed (server declaration wins)', () => {
      const live = { 'codebase-memory-mcp/detect_changes': { readOnlyHint: false } };
      const map = ann.buildAnnotationMap({ live });
      assert.deepStrictEqual(map['codebase-memory-mcp/detect_changes'], { readOnlyHint: false });
      // untouched seed entries survive
      assert.deepStrictEqual(map['codebase-memory-mcp/search_graph'], { readOnlyHint: true });
    });

    it('mergeAnnotations applies later sources last and skips junk', () => {
      const m = ann.mergeAnnotations({ 'a/x': { readOnlyHint: true } }, null, 'nope', { 'a/x': { destructiveHint: true } });
      assert.deepStrictEqual(m['a/x'], { destructiveHint: true });
    });
  });

  describe('parseCodexMcpServers', () => {
    const toml = [
      '[mcp_servers.codebase-memory-mcp]',
      'command = "/Users/example-x/.local/bin/codebase-memory-mcp"',
      'startup_timeout_sec = 120',
      '',
      '[mcp_servers.codebase-memory-mcp.tools.detect_changes]',
      'approval_mode = "approve"',
      '',
      '[mcp_servers.noder]',
      'command = "node"',
      'args = ["server.js", "--flag"]',
      '[mcp_servers.noder.env]',
      'FOO = "bar"',
      '',
      '[mcp_servers.remote]',
      'url = "https://example.com/mcp"',
      '',
      '[mcp_servers.off]',
      'command = "x"',
      'enabled = false',
    ].join('\n');

    it('extracts command from a bare server table (ignoring .tools sub-tables)', () => {
      const s = ann.parseCodexMcpServers(toml);
      assert.strictEqual(s['codebase-memory-mcp'].command, '/Users/example-x/.local/bin/codebase-memory-mcp');
      assert.ok(!s['codebase-memory-mcp'].url);
    });

    it('parses args arrays and .env sub-tables', () => {
      const s = ann.parseCodexMcpServers(toml);
      assert.deepStrictEqual(s.noder.args, ['server.js', '--flag']);
      assert.deepStrictEqual(s.noder.env, { FOO: 'bar' });
    });

    it('captures url (remote) and enabled=false for downstream filtering', () => {
      const s = ann.parseCodexMcpServers(toml);
      assert.strictEqual(s.remote.url, 'https://example.com/mcp');
      assert.strictEqual(s.off.enabled, false);
    });
  });

  describe('isStdioSpec / discoverStdioServers', () => {
    it('accepts command-only specs, rejects remote and disabled', () => {
      assert.strictEqual(ann.isStdioSpec({ command: 'x' }), true);
      assert.strictEqual(ann.isStdioSpec({ command: 'x', url: 'http://y' }), false);
      assert.strictEqual(ann.isStdioSpec({ url: 'http://y' }), false);
      assert.strictEqual(ann.isStdioSpec({ command: 'x', enabled: false }), false);
    });

    it('discovers stdio servers from codex + claude configs, filtering remotes', async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpann-'));
      try {
        fs.mkdirSync(path.join(home, '.codex'));
        fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
          '[mcp_servers.cmm]', 'command = "/bin/cmm"', '',
          '[mcp_servers.web]', 'url = "https://x/mcp"',
        ].join('\n'));
        fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
          mcpServers: { memda: { command: '/bin/memda' }, remotey: { type: 'http', url: 'https://z' } },
        }));
        const specs = await ann.discoverStdioServers({ home });
        const names = specs.map((s) => s.name).sort();
        assert.deepStrictEqual(names, ['cmm', 'memda']);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  });

  describe('fetchToolsList (live stdio client, against the fake server)', () => {
    const spec = (tools) => ({ name: 'fake', command: process.execPath, args: [FIXTURE, JSON.stringify(tools)] });

    it('completes the initialize→tools/list handshake and returns tools', async () => {
      const result = await ann.fetchToolsList(spec([
        { name: 'read_thing', annotations: { readOnlyHint: true } },
        { name: 'write_thing', annotations: { destructiveHint: true } },
      ]));
      assert.strictEqual(result.tools.length, 2);
      const extracted = ann.annotationsFromToolsList('fake', result);
      assert.deepStrictEqual(extracted['fake/read_thing'], { readOnlyHint: true });
    });

    it('rejects on a bad command (does not hang)', async () => {
      // The spawn error rejects it, not the tools/list timer: the reason proves the path.
      await assert.rejects(ann.fetchToolsList({ name: 'nope', command: '/nonexistent/xyz', args: [] }), { code: 'ENOENT' });
    });
  });

  describe('harvestLiveAnnotations', () => {
    it('collects hints across servers and tolerates a dead one', async () => {
      const good = { name: 'good', command: process.execPath, args: [FIXTURE, JSON.stringify([{ name: 'q', annotations: { readOnlyHint: true } }])] };
      const bad = { name: 'bad', command: '/nonexistent/xyz', args: [] };
      const { map, errors } = await ann.harvestLiveAnnotations({ servers: [good, bad] });
      assert.deepStrictEqual(map['good/q'], { readOnlyHint: true });
      assert.strictEqual(errors.length, 1);
      assert.strictEqual(errors[0].server, 'bad');
      assert.match(errors[0].error, /ENOENT/);
    });
  });

  describe('refreshAnnotations', () => {
    it('seed-only (includeLive:false) persists curated map with no I/O', async () => {
      let saved = null;
      const db = { setSetting: (k, v) => { saved = { k, v }; } };
      const res = await ann.refreshAnnotations({ db, includeLive: false });
      assert.strictEqual(res.persisted, true);
      assert.strictEqual(res.liveCount, 0);
      assert.strictEqual(saved.k, 'mcp_tool_annotations');
      assert.strictEqual(saved.v['codebase-memory-mcp/detect_changes'].readOnlyHint, true);
    });

    it('includeLive merges harvested hints over the seed and reports errors', async () => {
      let saved = null;
      const db = { setSetting: (_k, v) => { saved = v; } };
      const servers = [{ name: 'fake', command: process.execPath, args: [FIXTURE, JSON.stringify([
        { name: 'detect_changes', annotations: { readOnlyHint: false } }, // (as if a server overrode it)
      ])] }];
      // point the override at the same key the seed uses to prove live wins
      const res = await ann.refreshAnnotations({ db, includeLive: true, servers: servers.map((s) => ({ ...s, name: 'codebase-memory-mcp' })) });
      assert.strictEqual(res.includeLive, true);
      assert.strictEqual(saved['codebase-memory-mcp/detect_changes'].readOnlyHint, false);
    });

    it('never throws when db is absent', async () => {
      const res = await ann.refreshAnnotations({ includeLive: false });
      assert.strictEqual(res.persisted, false);
      assert.ok(res.count > 0);
    });
  });
});
