'use strict';

// Test-only plugin fixture for the plugin-host seams.
// Loaded exclusively through MEMDA_PLUGINS by the seam tests -- never by in-tree
// discovery (its package.json deliberately has no `memda` manifest key).
//
// Behaviour switches (env, read at call time so one child can cover several modes):
//   SEAM_FIXTURE_MODE=slow   -- the search provider waits 3000 ms (honouring `signal`)
//   SEAM_FIXTURE_MODE=throw  -- the search provider rejects
//   SEAM_FIXTURE_TICK_FILE   -- the tick job appends one JSON line here

const fs = require('fs');

const FIXTURE_ROW = {
  id: 'seam-fixture:1',
  source: 'seam-fixture',
  memory_type: 'fixture_note',
  content: 'fixture zebra-quartz note',
  timestamp: '2026-01-01T00:00:00.000Z',
  metadata: {},
  ref: 'fixture://1',
};

module.exports = {
  id: 'seam-fixture',
  apiVersion: 1,
  activate(api) {
    api.jobs.register({
      name: 'tick',
      intervalMs: 60000,
      networkClass: 'local',
      run: async (ctx) => {
        const file = process.env.SEAM_FIXTURE_TICK_FILE;
        if (file) {
          fs.appendFileSync(file, `${JSON.stringify({ at: Date.now(), machine: ctx && ctx.machine })}\n`);
        }
        return { ok: true };
      },
    });

    api.search.registerProvider({
      id: 'seam-fixture',
      label: 'Seam fixture',
      memoryTypes: ['fixture_note'],
      search: async ({ query, signal }) => {
        const mode = process.env.SEAM_FIXTURE_MODE;
        if (mode === 'slow') {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 3000);
            if (signal && typeof signal.addEventListener === 'function') {
              signal.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(new Error('seam fixture search aborted'));
              }, { once: true });
            }
          });
          return [];
        }
        if (mode === 'throw') throw new Error('seam fixture search exploded');
        return String(query || '').includes('zebra') ? [FIXTURE_ROW] : [];
      },
    });

    api.tools.register({
      name: 'seam_fixture_echo',
      description: 'Echo the given text back (seam fixture).',
      input_schema: { type: 'object', properties: { text: { type: 'string' } } },
      handler: async (input) => ({ echo: input.text }),
      mcp: { expose: true, annotation: 'read_only' },
    });

    api.tools.register({
      name: 'seam_fixture_chat_only',
      description: 'Chat-only seam fixture tool (never exposed over MCP).',
      input_schema: { type: 'object', properties: {} },
      handler: async () => ({ ok: true }),
    });

    api.routing.addRule({
      name: 'seam_fixture_rule',
      patterns: [/\bzebra-quartz\b/],
      tools: ['seam_fixture_echo'],
    });
  },
};
