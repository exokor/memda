'use strict';

// A closed DELEGATE row freezes FEATURES, never text.
//
// Twenty real launches are driven through the hook — the MCP dispatch seen from Memda's side —
// against a real cloned brain, each with a unique sentinel sentence in the brief file it was
// handed and in the report the terminal read carries (`report_text` / `final_result`). The brain
// database's RAW BYTES must then contain none of the 60 sentences; the lead's own task summary
// must be there, which is what proves the write actually happened (a run that silently wrote
// nothing would otherwise pass a pure absence check).
//
// Integration tier: it boots the real module through tests/helpers/temp-brain-db.js (baseline +
// ensures), so the real store, the real migrations and the real write seam are the ones exercised.
// Never touches ~/.memda/data, never a port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');

const FIXTURE = require('@memda/shared/fixtures/worker-status-payloads.json');

const LAUNCHES = 20;
const MODEL_ROLES_PATH = require.resolve('../llm/model-roles');
const BRIEF_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-facts-privacy-briefs-'));

let dir;
let savedModelRoles;
const gradeAsks = [];

/** A verbatim copy of one fixture variant (the consumer drives the hook with it). */
function variant(name) {
  return structuredClone(FIXTURE.variants[name]);
}

/** Flush the hook's fire-and-forget write chain (`Promise.resolve(brainWrite(...)).then(...)`). */
async function flush(ticks = 50) {
  for (let index = 0; index < ticks; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-delegate-facts-privacy-'));
  cloneDb(dir);
  // The 1-in-5 spot check would otherwise reach a real model (every 5th close). The canned seam
  // keeps the run hermetic and offline; the grade it produces is not what this test asserts.
  savedModelRoles = require.cache[MODEL_ROLES_PATH];
  require.cache[MODEL_ROLES_PATH] = {
    id: MODEL_ROLES_PATH,
    filename: MODEL_ROLES_PATH,
    loaded: true,
    exports: {
      MAX_COMPLETION_TOKENS: 4096,
      completeForRole: async (request) => {
        gradeAsks.push(request);
        return { content: '{"sufficient": true, "coverage": "all", "inaccuracies": 0, "why": "complete"}', model: request.model };
      },
    },
  };
});

test.after(() => {
  if (savedModelRoles) require.cache[MODEL_ROLES_PATH] = savedModelRoles;
  else delete require.cache[MODEL_ROLES_PATH];
  try { brain.closeDb(true); } catch { /* expected: the handle may already be closed by a failed initDb */ }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(BRIEF_DIR, { recursive: true, force: true });
});

test('20 launches persist counts and the lead summary, and none of their text', async () => {
  const hook = require('../lib/helper-rules/lead-call-hook');
  const db = brain.getDb();
  const sentinels = [];
  const summaries = [];

  for (let n = 1; n <= LAUNCHES; n += 1) {
    const workerId = `w-${n}`;
    const briefSentinel = `BRIEFSENTINEL${n}${'b'.repeat(40)}`;
    const reportSentinel = `REPORTSENTINEL${n}${'r'.repeat(40)}`;
    const finalSentinel = `FINALSENTINEL${n}${'f'.repeat(40)}`;
    sentinels.push(briefSentinel, reportSentinel, finalSentinel);
    // The sentinels live INSIDE the files, never in their names: a path is a fact the row may
    // keep, so a sentinel in the path would make this test's absence claim false by construction.
    const briefPath = path.join(BRIEF_DIR, `${workerId}.brief.md`);
    fs.writeFileSync(briefPath, `# brief ${workerId}\n\n${briefSentinel}\n\n## Files owned\n\n- \`src/example.js\`\n`);
    const reportPath = path.join(BRIEF_DIR, `${workerId}.report.md`);
    fs.writeFileSync(reportPath, `# report ${workerId}\n\n${reportSentinel}\n\n| \`src/example.js:1\` | the fix |\n`);
    const summary = `lead summary ${n}: rework the widget path`;
    summaries.push(summary);

    hook.recordLeadToolCall({
      agentSessionId: 'lead-1',
      tool: 'memda_delegate_implementation',
      args: { agent: 'claude' },
      result: {
        ctm_session_id: workerId,
        delegation_invocation_id: `inv-${workerId}`,
        worker_profile: 'implementation',
        route: 'route-a',
        model: 'model-a',
        agent: 'claude',
        harness: 'claude-code',
        rendered_brief_path: briefPath,
        task: { class: 'implement', size: 'S', risk: 'low', files: ['src/example.js'], summary },
      },
      at: 1770000000000 + n,
    });

    hook.recordLeadToolCall({
      agentSessionId: 'lead-1',
      tool: 'memda_worker_wait',
      args: { ctm_session_id: workerId },
      result: {
        ...variant('wait_by_id'),
        ctm_session_id: workerId,
        report_path: reportPath,
        report_text: `# report ${workerId}\n\n${reportSentinel}\n`,
        final_result: `${finalSentinel}\n`,
        exit_code: n,
        brief_chars: 1000 + n,
        tool_counts: { Read: n, Bash: 2, Write: 1 },
      },
      at: 1770000000000 + n,
    });
  }
  await flush();

  // The write landed: one closed delegate row per launch, each carrying the lead's own words.
  const rows = db.prepare(
    "SELECT id, facts_json FROM helper_outcomes WHERE kind = 'delegate' AND decision <> 'open' ORDER BY seq",
  ).all();
  assert.equal(rows.length, LAUNCHES, 'every launch opened a row and every terminal read closed it');
  const facts = rows.map((row) => JSON.parse(row.facts_json));
  for (const summary of summaries) {
    assert.ok(facts.some((row) => row.task_summary === summary), `task_summary ${JSON.stringify(summary)} is frozen`);
  }
  // …and the five features are all there (each row kept the payload's own values). `seq` is
  // the close order, and the id names the launch that row belongs to (`inv-w-<n>:delegate`).
  for (const row of rows) {
    const n = Number(/^inv-w-(\d+):delegate$/.exec(row.id)[1]);
    const stored = JSON.parse(row.facts_json);
    assert.ok(Number.isInteger(n), `row id ${row.id} names its launch`);
    assert.equal(stored.lead_session_id, 'lead-1');
    assert.equal(stored.exit_code, n);
    assert.equal(stored.brief_chars, 1000 + n);
    assert.deepEqual(stored.tool_counts, { Read: n, Bash: 2, Write: 1 });
    assert.equal(stored.task_summary, `lead summary ${n}: rework the widget path`);
  }

  // The privacy claim, read off the file's raw bytes (checkpointed first so no write is left in WAL).
  db.pragma('wal_checkpoint(TRUNCATE)');
  const bytes = fs.readFileSync(path.join(dir, 'brain.db'));
  assert.ok(bytes.length > 0);
  for (const sentinel of sentinels) {
    assert.equal(bytes.includes(Buffer.from(sentinel, 'utf8')), false, `the brain must not hold ${sentinel}`);
  }
  // The positive control: the summary IS in those bytes, so the absence above is a real write's.
  const text = bytes.toString('utf8');
  assert.ok(text.includes('lead summary 1: rework the widget path'), 'the lead\'s summary is in the brain bytes');
  assert.ok(text.includes('lead summary 20: rework the widget path'));
  assert.ok(text.includes('lead_session_id'), 'the facts literal is stored as JSON');
});
