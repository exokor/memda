'use strict';
/**
 * End-to-end instrumentation of a skill RUN.
 *
 * Two contracts, both brain-backed, so this file lives in tests-integration:
 *   A failed run records its error CLASS and an artifact FILE (0600, holding
 *           the error + output tail) and still leaves skill_executions.error NULL.
 *   The task-skill executor (jobs/skill-executor.js executeSkill(), moved
 *           out of loops/tasks.js and now called by jobs/job-runner.js)
 *           refuses a skill whose skills.enabled = 0, reporting `skill_disabled`,
 *           and never reaches the executor.
 *   (pin) — a successful script-skill run's stdout lines AND its stderr line
 *           already reach the run record's result_text; this locks that behaviour
 *           so the delivered body of a delivery='inbox' skill is never dropped.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpDir;
let homeDir;
let previousDataDir;
let previousHome;
let brain;

function writeSkill(name, extraFrontmatter = '') {
  const dir = path.join(homeDir, '.memda', 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: probe skill\nexecution: script\n${extraFrontmatter}---\nbody\n`,
  );
}

/** A script skill whose run.js is the given Node source (writes to stdout). */
function writeSkillScript(name, script) {
  writeSkill(name);
  fs.writeFileSync(path.join(homeDir, '.memda', 'skills', name, 'run.js'), script);
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skillrun-'));
  homeDir = path.join(tmpDir, 'home');
  fs.mkdirSync(path.join(homeDir, '.memda', 'skills'), { recursive: true });
  previousDataDir = process.env.MEMDA_DATA_DIR;
  previousHome = process.env.HOME;
  // The data dir is where run artifacts land; HOME is where the loader looks for
  // user skills ($HOME/.memda/skills). Both are read at call time — well, HOME is
  // read when skills/skill-loader.js is first required, which is why the modules
  // under test are required inside the tests below, after this redirect.
  process.env.MEMDA_DATA_DIR = tmpDir;
  process.env.HOME = homeDir;
  brain = require('../brain');
  brain.initDb();
});

after(() => {
  try { brain.closeDb(); } catch { /* expected: closing an already-closed test brain is harmless */ }
  if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = previousDataDir;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: temp-dir cleanup is best-effort */ }
});

describe('a failed skill run records error_class + artifact_path', () => {
  it('writes the class in the row and the body in a 0600 file, leaving error NULL', async () => {
    const { runSkill } = require('../skills/skill-executor');
    const { registerSkillHarness } = require('../skills/skill-harness-registry');
    const { id: skillId } = brain.insertSkill({ name: 'failing-skill', description: 'probe' });

    const deregister = registerSkillHarness({
      id: 'failing-harness',
      label: 'failing probe',
      supports: () => ({ supported: true, priority: 1000 }),
      runAttempt: async () => {
        const err = new Error('SQLITE_READONLY: attempt to write a readonly database');
        err.stderr_tail = 'stderr: dataset is locked\nsecond line';
        throw err;
      },
    });

    try {
      await assert.rejects(
        () => runSkill({ id: skillId, name: 'failing-skill', execution: 'agent' }, { harnessId: 'failing-harness' }),
        /readonly database/,
      );
    } finally {
      deregister();
    }

    const row = brain.listSkillExecutions({ skill_id: skillId, limit: 1 })[0];
    assert.strictEqual(row.status, 'failure');
    assert.strictEqual(row.error_class, 'readonly_db', 'the class is the machine-readable half');
    assert.ok(row.artifact_path, 'the row points at the artifact file');
    assert.ok(fs.existsSync(row.artifact_path), `artifact missing: ${row.artifact_path}`);
    assert.strictEqual(fs.statSync(row.artifact_path).mode & 0o777, 0o600, 'artifact files are owner-only');
    const body = fs.readFileSync(row.artifact_path, 'utf8');
    assert.match(body, /readonly database/, 'the artifact holds the error text');
    assert.match(body, /stderr: dataset is locked/, 'the artifact holds the captured stderr tail');
    assert.strictEqual(row.error ?? null, null, 'skill_executions.error stays NULL (storage minimization)');
    assert.strictEqual(row.decision_reason ?? null, null);
  });
});

describe('executeSkill refuses a disabled skill', () => {
  it('throws skill_disabled and never calls the executor; enabling it lets the call through', async () => {
    // executeSkill moved verbatim out of the deleted loops/tasks.js into
    // jobs/skill-executor.js and is exported there directly; the
    // `skill_disabled` refusal is unchanged.
    const { executeSkill } = require('../jobs/skill-executor');
    const { reloadSkills } = require('../skills/skill-loader');
    const runner = require('../skills/script-skill-runner');

    writeSkill('disabled-skill');
    reloadSkills();

    const { id: skillId } = brain.insertSkill({ name: 'disabled-skill', description: 'probe' });
    brain.updateSkill(skillId, { enabled: 0 });

    const original = runner.runScriptSkill;
    let calls = 0;
    runner.runScriptSkill = async () => { calls += 1; return 'executor-ran'; };
    const task = { id: 'task-skill-1', skill: 'disabled-skill', title: 'probe' };
    try {
      await assert.rejects(() => executeSkill(task.id, task), /skill_disabled/);
      assert.strictEqual(calls, 0, 'the executor is never reached for a disabled skill');

      // Control: the same call on an ENABLED skill does reach the executor, so the
      // refusal above is the enabled gate and not a broken fixture.
      brain.updateSkill(skillId, { enabled: 1 });
      assert.strictEqual(await executeSkill(task.id, task), 'executor-ran');
      assert.strictEqual(calls, 1);
    } finally {
      runner.runScriptSkill = original;
    }
  });
});

describe('a successful script-skill run keeps its output in the run record', () => {
  it('stores the skill stdout lines and its stderr line in result_text', async () => {
    const { runJob } = require('../jobs/job-runner');
    const { reloadSkills } = require('../skills/skill-loader');

    // A real script skill that writes two stdout lines and one stderr line. The
    // script-skill runner resolves with stdout (+ a `[stderr] …` tail), and the
    // jobs path stores that whole string on the run row — the delivered body of a
    // delivery='inbox' skill. This test pins that behaviour.
    writeSkillScript(
      'output-skill',
      'console.log("stdout-line-1");\nconsole.log("stdout-line-2");\nconsole.error("stderr-line-1");\n',
    );
    reloadSkills();
    brain.insertSkill({ name: 'output-skill', description: 'probe' });

    const job = brain.createJob({
      name: 'output-probe',
      action_kind: 'skill',
      action_ref: 'output-skill',
      trigger_kind: 'interval',
      trigger_spec: 'every 1h',
      delivery: 'silent',
    }, { now: () => Date.now() });

    const result = await runJob(job, { brain, now: () => Date.now() });
    assert.strictEqual(result.run.status, 'succeeded');

    const text = result.run.result_text || '';
    assert.match(text, /stdout-line-1/, 'the first stdout line reaches the run record');
    assert.match(text, /stdout-line-2/, 'and so does the last stdout line');
    assert.match(text, /\[stderr\] stderr-line-1/, 'the stderr line is captured with its prefix');
  });
});
