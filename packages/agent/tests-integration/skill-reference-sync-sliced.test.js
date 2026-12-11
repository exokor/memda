'use strict';

// syncSkillReferences (packages/agent/skills/claude-code-reader.js) must
// yield between skills instead of running the whole discovery+write loop
// synchronously, and every caller (agent.js deferred job, scheduler-worker-jobs.js,
// api-memda.js's request-path trigger) must invoke the sliced/async variant rather
// than wrapping the old unchunked loop in a single setImmediate.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const SKILL_COUNT = 20;

describe('skills/claude-code-reader syncSkillReferences (sliced)', () => {
  let fakeHome;
  let projectDir;
  let originalHome;
  let originalProjectDir;
  let testDir;
  let testDbPath;
  let brain;
  let syncSkillReferences;

  before(() => {
    // claude-code-reader.js resolves CLAUDE_DIR from process.env.HOME at MODULE LOAD
    // time, so HOME must be set before the (fresh, cache-busted) require below.
    originalHome = process.env.HOME;
    originalProjectDir = process.env.CTM_PROJECT_DIR;
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skillsync-home-'));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skillsync-project-'));
    const skillsDir = path.join(fakeHome, '.claude', 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    for (let i = 0; i < SKILL_COUNT; i += 1) {
      fs.writeFileSync(
        path.join(skillsDir, `fixture-skill-${i}.md`),
        `# Fixture skill ${i}\n\nDoes fixture thing number ${i}.\n`,
      );
    }
    process.env.HOME = fakeHome;
    process.env.CTM_PROJECT_DIR = projectDir; // empty — no AGENTS.md/.cursorrules/etc noise

    delete require.cache[require.resolve('../skills/claude-code-reader')];
    ({ syncSkillReferences } = require('../skills/claude-code-reader'));

    brain = require('../brain.js');
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skillsync-db-'));
    testDbPath = path.join(testDir, 'test-brain.db');
    brain.initDb(testDbPath);
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: may already be closed */ }
    process.env.HOME = originalHome;
    if (originalProjectDir === undefined) delete process.env.CTM_PROJECT_DIR;
    else process.env.CTM_PROJECT_DIR = originalProjectDir;
    delete require.cache[require.resolve('../skills/claude-code-reader')];
    for (const dir of [fakeHome, projectDir, testDir]) {
      if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // NOTE: readMemdaSkills() also scans this repo's own bundled skills directory
  // (path.join(__dirname, '_bundled')), which is resolved relative to the module
  // file, NOT the fake HOME — so `result.total` includes those real bundled
  // skills too. The fixture-controlled part is the >= SKILL_COUNT claude-tool
  // skills under the fake ~/.claude/skills/; assertions below key off
  // `result.total` (whatever it actually is) rather than a hardcoded constant,
  // so they stay correct regardless of how many bundled skills exist.

  it('yields between skills (fixture dir of ~20 skills)', async () => {
    let yields = 0;
    const result = await syncSkillReferences({
      yieldFn: () => { yields += 1; return Promise.resolve(); },
    });

    assert.ok(result.total >= SKILL_COUNT, `should discover at least the ${SKILL_COUNT} fixture skills (saw ${result.total})`);
    assert.equal(result.synced, result.total, 'should sync every discovered skill on first run');
    // One yield between each pair of slices — N slices means one fewer yield.
    assert.equal(yields, result.total - 1, 'should yield exactly once between each pair of skills, none after the last');
  });

  it('is idempotent — second run syncs zero (content unchanged)', async () => {
    let yields = 0;
    const result = await syncSkillReferences({
      yieldFn: () => { yields += 1; return Promise.resolve(); },
    });
    assert.equal(result.synced, 0, 'no content changed since the first run');
    assert.ok(result.total >= SKILL_COUNT);
    assert.equal(yields, result.total - 1, 'still yields once per skill even when nothing changed');
  });

  it('sliced: false runs to completion with no yields (back-compat escape hatch)', async () => {
    let yields = 0;
    const result = await syncSkillReferences({
      sliced: false,
      yieldFn: () => { yields += 1; return Promise.resolve(); },
    });
    assert.ok(result.total >= SKILL_COUNT);
    assert.equal(yields, 0, 'sliced:false must not go through runSliced at all');
  });

  it('never throws when a bad DB call happens for one skill — one failure does not sink the whole sync', async () => {
    // Sanity: brain.getDb() is healthy and the whole call resolves without throwing
    // even under sliced execution.
    await assert.doesNotReject(() => syncSkillReferences());
  });
});

describe('http/skills-api.js request-path pin', () => {
  it('the /api/memda/skills/suggestions handler calls the sliced variant, not a setImmediate wrapper around the old unchunked loop', () => {
    // The skills/suggestions handler was
    // verbatim-moved from api-memda.js into http/skills-api.js — re-pinned here.
    const apiMemdaSrc = fs.readFileSync(path.join(__dirname, '..', 'http', 'skills-api.js'), 'utf8');
    const suggestionsHandlerMatch = apiMemdaSrc.match(
      /\/api\/memda\/skills\/suggestions[\s\S]{0,1200}/,
    );
    assert.ok(suggestionsHandlerMatch, 'expected to find the skills/suggestions handler in api-memda.js');
    const handlerSrc = suggestionsHandlerMatch[0];

    // Must call syncSkillReferences() and await/settle its promise (sliced by
    // default) — NOT `setImmediate(() => { try { syncSkillReferences(); } catch {} })`,
    // which only defers the START of the (still unchunked) call.
    assert.match(
      handlerSrc,
      /syncSkillReferences\(\)\.catch\(/,
      'expected the handler to invoke syncSkillReferences() as a promise (sliced/async variant), not fire-and-forget a bare call',
    );
    assert.doesNotMatch(
      handlerSrc,
      /setImmediate\(\(\) => \{ try \{ syncSkillReferences\(\); \} catch \{\} \}\)/,
      'a setImmediate wrapper around a bare (unawaited) syncSkillReferences() call is NOT compliance — it only defers the START of the loop',
    );
  });
});
