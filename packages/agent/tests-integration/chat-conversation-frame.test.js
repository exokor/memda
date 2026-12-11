'use strict';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const previousMemdaDataDir = process.env.MEMDA_DATA_DIR;
const previousMemdaSessionDir = process.env.MEMDA_SESSION_DIR;
const previousCodexHome = process.env.CODEX_HOME;
const previousAllowEmbeddedBrain = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-frame-chat-'));
process.env.MEMDA_DATA_DIR = testDataDir;
process.env.MEMDA_SESSION_DIR = path.join(testDataDir, 'sessions');
process.env.CODEX_HOME = path.join(testDataDir, 'codex-home');
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
process.on('exit', () => {
  try { fs.rmSync(testDataDir, { recursive: true, force: true }); } catch {}
});

const brain = require('../brain');
const chatModule = require('../chat');

let dbDir;

before(() => {
  dbDir = fs.mkdtempSync(path.join(testDataDir, 'db-'));
  brain.initDb(path.join(dbDir, 'brain.db'));
  brain.setOwner('name', 'Test User');
});

beforeEach(() => {
  chatModule._setClient(null);
  const db = brain.getDb();
  db.prepare('DELETE FROM chat_messages').run();
  db.prepare('DELETE FROM sessions').run();
  db.prepare('DELETE FROM memories').run();
  db.prepare('DELETE FROM brain_metadata WHERE key IN (?, ?)').run('memda_provider', 'memda_model');
  try { db.prepare('DELETE FROM model_defaults').run(); } catch {}
  try { db.prepare('DELETE FROM model_registry').run(); } catch {}
  try { db.prepare('DELETE FROM model_providers').run(); } catch {}
});

after(() => {
  chatModule._setClient(null);
  try { brain.closeDb(); } catch {}
  if (previousMemdaDataDir == null) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = previousMemdaDataDir;
  if (previousMemdaSessionDir == null) delete process.env.MEMDA_SESSION_DIR;
  else process.env.MEMDA_SESSION_DIR = previousMemdaSessionDir;
  if (previousCodexHome == null) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (previousAllowEmbeddedBrain == null) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllowEmbeddedBrain;
});

test('chat injects active frame and repairs a scoped travel recommendation drift', async () => {
  const calls = [];
  chatModule._setClient({
    type: 'openai',
    async chat(params) {
      calls.push(params);
      if (calls.length === 1) {
        return {
          content: 'For XQZ, pick Marina Central Hotel, Riverside Lodge, and Beacon Hill Hotel.',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { input: 10, output: 10 },
          model: params.model,
          provider: 'openai',
        };
      }
      return {
        content: [
          'For Harbor City Apr 10-12, I would change the top 3 to:',
          '1. **Harbor District vacation rental** - direct-host style alternative rental.',
          '2. **Marina Quarter rental condo** - more space than the prior hotel set.',
          '3. **Maple Quay Hotel** - independent boutique fallback if you want direct hotel booking.',
        ].join('\n'),
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 10, output: 10 },
        model: params.model,
        provider: 'openai',
      };
    },
  });

  const sessionId = `frame-repair-${Date.now()}`;
  const contextMessages = [
    {
      role: 'user',
      content: 'Plan Harbor City lodging for Apr 10-12, 2031. We fly into Bayport and drop the rental car at XQZ on Apr 13.',
    },
    {
      role: 'assistant',
      content: '1. **Harbor House Inn**\n2. **Seaside Suites**\n3. **Pier View Lodge**',
    },
    {
      role: 'user',
      content: 'Given we are booking directly. Give me the new top 3 hotel recommendations.',
    },
  ];

  const result = await chatModule.chat(
    "so the recommendation doesn't change at all? it doesn't have to be a hotel chain — a vacation rental or condo is fine too",
    {
      channel: 'chat',
      session_id: sessionId,
      contextMessages,
      provider: 'openai',
      model: 'gpt-5.4-mini',
      cwd: '/tmp/memda-frame-test',
    },
  );

  assert.match(calls[0].system, /Active Conversation Frame/);
  assert.match(calls[0].system, /lodgingLocation: Harbor City/);
  assert.match(calls[0].system, /include_supply_type:alternative_rentals/);
  assert.ok(calls.length >= 2, 'expected a frame-repair provider call');
  assert.match(calls[1].messages.at(-1).content, /scope_drift|missing_allowed_supply_type/);
  assert.match(result.reply, /Harbor City/);
  assert.match(result.reply, /vacation rental|rental condo|Airbnb|VRBO/);

  const saved = brain.getSession(sessionId);
  assert.match(saved.summary, /Harbor City/);
  const sessionColumns = brain.getDb().prepare('PRAGMA table_info(sessions)').all().map((row) => row.name);
  assert.equal(sessionColumns.includes('metadata'), false);
  assert.deepEqual(
    brain.listChatMessages({ session_id: sessionId }).map((row) => row.role),
    ['user', 'assistant'],
  );
});
