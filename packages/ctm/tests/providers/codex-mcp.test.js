'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const codexMcp = require('../../providers/codex-mcp');
const codex = require('../../providers/codex');
const { detectProvider } = require('../../providers');

// The Codex 0.142.x MCP approval UI (a synthetic fixture written in this shape):
//   - NO "enter to submit | esc to cancel" footer
//   - options "1. Allow / 2. Allow for this session / 3. Always allow" WITH trailing
//     descriptions, and NO "4. Cancel"
//   - the requested tool's args rendered inline between question and options
// The old parser hard-required the footer, so a screen in this shape stranded on a manual banner.
const NEW_FORMAT = [
  'Calling codebase-memory-mcp.search_graph({"project":"demo","query":"example_query"})',
  '',
  'Field 1/1',
  'Allow the codebase-memory-mcp MCP server to run tool "search_graph"?',
  'file_pattern: packages/ctm/public/index.html',
  'include_connected: true',
  'limit: 10',
  '',
  '  1. Allow            Run the tool and continue.',
  '› 2. Allow for this session   Run the tool and remember this choice for this session.',
  '  3. Always allow      Run the tool and remember this choice for future tool calls.',
].join('\n');

// Same UI but the "Calling …" echo + question scrolled off the viewport, leaving only
// the option block. codex-mcp needs the question OR the calling echo, so this should
// NOT be claimed by codex-mcp — it documents the boundary (falls through to fallback).
const OPTIONS_ONLY = [
  'limit: 10',
  '  1. Allow            Run the tool and continue.',
  '› 2. Allow for this session   Run the tool and remember this choice for this session.',
  '  3. Always allow      Run the tool and remember this choice for future tool calls.',
].join('\n');

// Old format (pre-0.142) — must still work (backward compat).
const OLD_FORMAT = [
  'Calling memda.memda_memory_status({})',
  'Field 1/1 (1 required unanswered)',
  'Allow the memda MCP server to run tool "memda_memory_status"?',
  '1. Allow',
  '› 2. Allow for this session',
  '3. Always allow',
  '4. Cancel',
  'enter to submit | esc to cancel',
].join('\n');

describe('codex-mcp provider — new 0.142.x format (footer-independent)', () => {
  it('detects the new format with NO footer and 3 Allow-options', () => {
    assert.strictEqual(codexMcp.detect(NEW_FORMAT), true);
  });

  it('the registry routes the new format to codex-mcp', () => {
    const p = detectProvider(NEW_FORMAT);
    assert.ok(p);
    assert.strictEqual(p.id, 'codex-mcp');
  });

  it('parses server + tool + option shortcuts from the new format', () => {
    const ctx = codexMcp.parse(NEW_FORMAT);
    assert.ok(ctx);
    assert.strictEqual(ctx.toolName, 'MCP');
    assert.strictEqual(ctx.mcpServer, 'codebase-memory-mcp');
    assert.strictEqual(ctx.mcpTool, 'search_graph');
    assert.strictEqual(ctx.approveShortcut, '1');
    assert.strictEqual(ctx.approveAllShortcut, '2');
    assert.strictEqual(ctx.alwaysAllowShortcut, '3');
    assert.strictEqual(ctx.hasAllowAll, true);
    assert.strictEqual(ctx.cancelShortcut, null);
    assert.strictEqual(codexMcp.denyKeystroke(ctx), null);
  });

  it('still detects + parses the OLD footer-bearing format (backward compat)', () => {
    assert.strictEqual(codexMcp.detect(OLD_FORMAT), true);
    const ctx = codexMcp.parse(OLD_FORMAT);
    assert.strictEqual(ctx.mcpServer, 'memda');
    assert.strictEqual(ctx.mcpTool, 'memda_memory_status');
    assert.strictEqual(ctx.cancelShortcut, '4');
    assert.strictEqual(codexMcp.denyKeystroke(ctx), '4');
  });

  it('does NOT claim an options-only screen (no question / no calling echo)', () => {
    assert.strictEqual(codexMcp.detect(OPTIONS_ONLY), false);
  });

  it('does NOT claim a generic numbered menu without an MCP question', () => {
    const generic = ['Pick a file:', '1. a.js', '2. b.js', '3. c.js'].join('\n');
    assert.strictEqual(codexMcp.detect(generic), false);
  });
});

describe('codex provider — delegates the MCP-allow shape to codex-mcp', () => {
  it('codex.detect() recognizes the new MCP format (fallback path)', () => {
    assert.strictEqual(codex.detect(NEW_FORMAT), true);
  });

  it('codex.parse() returns the codex-mcp context (server/tool preserved)', () => {
    const ctx = codex.parse(NEW_FORMAT);
    assert.ok(ctx);
    assert.strictEqual(ctx.providerId, 'codex-mcp');
    assert.strictEqual(ctx.mcpServer, 'codebase-memory-mcp');
    assert.strictEqual(ctx.mcpTool, 'search_graph');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Codex connector (codex_apps) MCP approvals.
//
// Codex builds the question with
//   format!("Allow {actor} to run tool \"{tool_name}\"?")
// (codex-rs/core/src/mcp_tool_call.rs:1944-1959) where `actor` is one of
//   "the <server> MCP server"  → ordinary MCP server (recognized today),
//   "this app"                 → server `codex_apps`, connector unnamed,
//   "<display name>"           → server `codex_apps`, e.g. "Google Drive".
// The echo line above the widget reads "Calling <qualified>" and — in current
// builds — carries NO trailing "({...})" argument list.
const CONNECTOR_SCREEN = [
  '• Calling codex_apps.google_drive.update_file',
  '  └ Show details',
  '',
  'Field 1/1',
  'Allow Google Drive to run tool "google_drive.update_file"?',
  '',
  'fileId: abc',
  'name: Sampledoc',
  '',
  '› 1. Allow                    Run the tool and continue',
  '  2. Allow for this session   Run the tool and remember this choice for this session',
  '  3. Always allow             Run the tool and remember this choice for future tool calls',
  '  4. Cancel                   Cancel this tool call',
  'enter to submit | esc to cancel',
].join('\n');

// Same widget with a configurable actor/tool/echo so the three question wordings
// can each be crossed with the three echo shapes.
function connectorScreen({ actor, tool, echo }) {
  const lines = [];
  if (echo) lines.push(echo, '  └ Show details', '');
  lines.push('Field 1/1', `Allow ${actor} to run tool "${tool}"?`, '');
  lines.push('fileId: abc', 'name: Sampledoc', '');
  lines.push(
    '› 1. Allow                    Run the tool and continue',
    '  2. Allow for this session   Run the tool and remember this choice for this session',
    '  3. Always allow             Run the tool and remember this choice for future tool calls',
    '  4. Cancel                   Cancel this tool call',
    'enter to submit | esc to cancel',
  );
  return lines.join('\n');
}

const ECHO_VARIANTS = [
  ['echo with ({...})', (qualified) => `Calling ${qualified}({"project":"x"})`],
  ['echo without (', (qualified) => `• Calling ${qualified}`],
  ['no echo', () => null],
];

const QUESTION_WORDINGS = [
  {
    label: 'the <server> MCP server',
    actor: 'the memda MCP server',
    tool: 'memda_memory_status',
    qualified: 'memda.memda_memory_status',
    server: 'memda',
  },
  {
    label: 'this app',
    actor: 'this app',
    tool: 'run_action',
    qualified: 'codex_apps.run_action',
    server: 'codex_apps',
  },
  {
    label: 'the connector display name',
    actor: 'Google Drive',
    tool: 'google_drive.update_file',
    qualified: 'codex_apps.google_drive.update_file',
    server: 'codex_apps',
  },
];

describe('codex-mcp provider — codex_apps connector approvals', () => {
  it('detects the live connector screen', () => {
    assert.strictEqual(codexMcp.detect(CONNECTOR_SCREEN), true);
  });

  it('parses codex_apps + tool + shortcuts from the connector screen', () => {
    const ctx = codexMcp.parse(CONNECTOR_SCREEN);
    assert.ok(ctx);
    assert.strictEqual(ctx.toolName, 'MCP');
    assert.strictEqual(ctx.mcpServer, 'codex_apps');
    assert.strictEqual(ctx.mcpTool, 'google_drive.update_file');
    assert.strictEqual(ctx.command, 'codex_apps.google_drive.update_file({})');
    assert.strictEqual(ctx.approveShortcut, '1');
    assert.strictEqual(ctx.approveAllShortcut, '2');
    assert.strictEqual(ctx.alwaysAllowShortcut, '3');
    assert.strictEqual(ctx.cancelShortcut, '4');
    assert.strictEqual(ctx.providerId, 'codex-mcp');
    assert.strictEqual(codexMcp.denyKeystroke(ctx), '4');
  });

  it('the registry routes the connector screen to codex-mcp', () => {
    const p = detectProvider(CONNECTOR_SCREEN);
    assert.ok(p);
    assert.strictEqual(p.id, 'codex-mcp');
  });

  it('the codex fallback parser delegates the connector screen to codex-mcp', () => {
    assert.strictEqual(codex.detect(CONNECTOR_SCREEN), true);
    const ctx = codex.parse(CONNECTOR_SCREEN);
    assert.ok(ctx);
    assert.strictEqual(ctx.providerId, 'codex-mcp');
    assert.strictEqual(ctx.mcpServer, 'codex_apps');
    assert.strictEqual(ctx.mcpTool, 'google_drive.update_file');
  });

  // {MCP-server wording, "this app" wording, connector wording} ×
  //        {echo with ({...}), echo without (, no echo}.
  for (const wording of QUESTION_WORDINGS) {
    for (const [variant, buildEcho] of ECHO_VARIANTS) {
      it(`${wording.label} × ${variant}`, () => {
        const screen = connectorScreen({
          actor: wording.actor,
          tool: wording.tool,
          echo: buildEcho(wording.qualified),
        });
        assert.strictEqual(codexMcp.detect(screen), true);
        const ctx = codexMcp.parse(screen);
        assert.ok(ctx);
        assert.strictEqual(ctx.mcpServer, wording.server);
        assert.strictEqual(ctx.mcpTool, wording.tool);
        assert.strictEqual(ctx.command, `${wording.server}.${wording.tool}({})`);
      });
    }
  }

  it('"Allow this app to run tool ..." with no echo falls back to codex_apps', () => {
    const screen = connectorScreen({ actor: 'this app', tool: 'run_action', echo: null });
    const ctx = codexMcp.parse(screen);
    assert.ok(ctx);
    assert.strictEqual(ctx.mcpServer, 'codex_apps');
    assert.strictEqual(ctx.mcpTool, 'run_action');
  });

  // Negatives — the question text alone (or a scrolled-off option block)
  // never claims the screen; liveness still requires the live option block.
  it('does NOT claim a prose line that only mentions the connector question', () => {
    const prose = [
      'Here is what Codex renders:',
      'Allow Google Drive to run tool "x"?',
      'and that is all.',
    ].join('\n');
    assert.strictEqual(codexMcp.detect(prose), false);
  });

  it('does NOT claim the connector prompt once its option block scrolled above the live tail', () => {
    const scrolled = [
      '• Calling codex_apps.google_drive.update_file',
      'Field 1/1',
      'Allow Google Drive to run tool "google_drive.update_file"?',
      '› 1. Allow',
      '  2. Allow for this session',
      '  3. Always allow',
      '  4. Cancel',
      ...Array.from({ length: 12 }, (_, i) => `tool output line ${i + 1}`),
      '› Ask Codex to do anything',
    ].join('\n');
    assert.strictEqual(codexMcp.detect(scrolled), false);
  });

  // A dotless "Calling foo" is prose, not an MCP echo.
  // Codex always renders "Calling <server>.<tool>"; requiring the dot keeps the
  // live option block from turning an unrelated sentence into a detected prompt.
  it('does NOT claim a live option block under a dotless "Calling foo" line', () => {
    const dotless = [
      'Calling foo',
      '',
      '› 1. Allow',
      '  2. Allow for this session',
      '  3. Always allow',
      '  4. Cancel',
      'enter to submit | esc to cancel',
    ].join('\n');
    assert.strictEqual(codexMcp.detect(dotless), false);
    assert.strictEqual(codexMcp.parse(dotless), null);
  });

  // The question may be painted behind a ratatui border
  // glyph ("│ Allow …"). The line-start anchor is kept (prose still can't match),
  // but leading decoration is tolerated.
  it('detects the question behind a leading border glyph', () => {
    const bordered = [
      '│ Allow the memda MCP server to run tool "memda_memory_status"?',
      '',
      '› 1. Allow                    Run the tool and continue',
      '  2. Allow for this session   Run the tool and remember this choice for this session',
      '  3. Always allow             Run the tool and remember this choice for future tool calls',
      '  4. Cancel                   Cancel this tool call',
      'enter to submit | esc to cancel',
    ].join('\n');
    assert.strictEqual(codexMcp.detect(bordered), true);
    const ctx = codexMcp.parse(bordered);
    assert.ok(ctx);
    assert.strictEqual(ctx.mcpServer, 'memda');
    assert.strictEqual(ctx.mcpTool, 'memda_memory_status');
    assert.strictEqual(ctx.command, 'memda.memda_memory_status({})');
  });
});

describe('codex-mcp-extract — structural parsing seams', () => {
  const {
    CODEX_APPS_SERVER,
    parseApprovalQuestion,
    parseCallingEcho,
    extractMcpServerTool,
  } = require('../../providers/codex-mcp-extract');

  it('exports the codex_apps server id', () => {
    assert.strictEqual(CODEX_APPS_SERVER, 'codex_apps');
  });

  it('parseApprovalQuestion classifies the three actor kinds', () => {
    const server = parseApprovalQuestion('Allow the memda MCP server to run tool "memda_memory_status"?');
    assert.strictEqual(server.actorKind, 'mcp_server');
    assert.strictEqual(server.actor, 'the memda MCP server');
    assert.strictEqual(server.tool, 'memda_memory_status');

    const app = parseApprovalQuestion('Allow this app to run tool "run_action"?');
    assert.strictEqual(app.actorKind, 'app_fallback');
    assert.strictEqual(app.actor, 'this app');
    assert.strictEqual(app.tool, 'run_action');

    const connector = parseApprovalQuestion('Allow Google Drive to run tool "google_drive.update_file"?');
    assert.strictEqual(connector.actorKind, 'connector');
    assert.strictEqual(connector.actor, 'Google Drive');
    assert.strictEqual(connector.tool, 'google_drive.update_file');

    assert.strictEqual(parseApprovalQuestion('nothing to see here'), null);
  });

  // MCP_SERVER_ACTOR_RE is case-insensitive, agreeing
  // with the surrounding question pattern (which accepts "Allow" in any case).
  it('parseApprovalQuestion recognises a capitalised MCP-server actor', () => {
    const capitalised = parseApprovalQuestion('Allow The memda MCP server to run tool "memda_memory_status"?');
    assert.strictEqual(capitalised.actorKind, 'mcp_server');
    assert.strictEqual(capitalised.actor, 'The memda MCP server');
    assert.strictEqual(capitalised.tool, 'memda_memory_status');
    assert.deepStrictEqual(
      extractMcpServerTool(['Allow The memda MCP server to run tool "memda_memory_status"?']),
      { server: 'memda', tool: 'memda_memory_status', questionIdx: 0, actorKind: 'mcp_server' },
    );
  });

  it('parseCallingEcho accepts the echo with and without a trailing parenthesis', () => {
    assert.deepStrictEqual(
      parseCallingEcho('Calling memda.memda_memory_status({})'),
      { qualified: 'memda.memda_memory_status' },
    );
    assert.deepStrictEqual(
      parseCallingEcho('• Calling codex_apps.google_drive.update_file'),
      { qualified: 'codex_apps.google_drive.update_file' },
    );
    assert.strictEqual(parseCallingEcho('no echo here'), null);
    assert.strictEqual(parseCallingEcho('Calling foo'), null);
  });

  it('extractMcpServerTool splits the echo at the FIRST dot when no question is present', () => {
    assert.deepStrictEqual(
      extractMcpServerTool(['• Calling codex_apps.google_drive.update_file']),
      { server: 'codex_apps', tool: 'google_drive.update_file', questionIdx: -1, actorKind: null },
    );
    assert.deepStrictEqual(
      extractMcpServerTool(['Calling memda.memda_memory_status({})']),
      { server: 'memda', tool: 'memda_memory_status', questionIdx: -1, actorKind: null },
    );
  });

  it('extractMcpServerTool prefers the question tool and derives the server from the echo suffix', () => {
    assert.deepStrictEqual(
      extractMcpServerTool([
        '• Calling codex_apps.google_drive.update_file',
        'Allow Google Drive to run tool "google_drive.update_file"?',
      ]),
      { server: 'codex_apps', tool: 'google_drive.update_file', questionIdx: 1, actorKind: 'connector' },
    );
    assert.deepStrictEqual(
      extractMcpServerTool(['Allow the memda MCP server to run tool "memda_memory_status"?']),
      { server: 'memda', tool: 'memda_memory_status', questionIdx: 0, actorKind: 'mcp_server' },
    );
  });
});
