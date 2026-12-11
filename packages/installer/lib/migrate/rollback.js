'use strict';

// The `--rollback` verb, moved out of index.js so the verb can grow the
// set-aside restore without pushing index.js past its file-size limit.
//
// A rollback undoes a finished apply, in reverse, and never deletes data:
//   1. the pre-existing target the run set aside, if any, is checked against the sha256 manifest the
//      set-aside stage recorded -- BEFORE anything is moved, so a rollback that cannot restore it
//      refuses with both trees still on disk;
//   2. the migrated copy under the target root is SET ASIDE -- every top-level entry renamed into
//      `<targetRoot>-cutover/rolled-back/<UTC stamp>/`, one rename(2) each, same filesystem, with the
//      files/bytes/written-since counts reported as `result.rollback.keptNew`. It is never `rmSync`'d:
//      everything the new build wrote into that home after the switch is still on disk;
//   3. the set-aside directory is renamed BACK onto the target root (the path has to be free first,
//      which is why the entries above are moved rather than left in place), and the result is compared
//      with the manifest again, so "byte identical" is evidence rather than a promise;
//   4. the client integration backups go back, byte for byte;
//   5. the legacy service job is re-bootstrapped, and this install is stopped.
//
// A rollback that already ran is a no-op: the journal it left reads `rolled-back` and names the folder
// the new home went to, so a second `--rollback` prints one line and exits 0 rather than moving
// anything again. Deleting a rolled-back folder is a separate, explicit act -- `switch --rollback
// --delete-rolled-back <path>` (lib/cutover/switch.js); `migrate --rollback` has no such flag.
//
// The journal records the result as `rolled-back`, plus the restore's own evidence (where the
// pre-existing target came back to, how many files were compared).
//
// Nothing here resolves a service label of its own: index.js hands the verb its `serviceCommands`
// resolver, the same one the quiesce step uses, so the stop/start pair cannot drift between the two.
// The caller also owns the human summary (index.js's formatMigrate), so this module never requires
// index.js back.
//
// Required by index.js (a sibling) only, so it may require siblings freely.

const path = require('node:path');

const {
  MIGRATE_DIR_NAME, readJournal, writeJournal, journalPath, acquireLock, releaseLock, markStep,
} = require('./journal');
const { checkSetAside, readSetAsideManifest, restoreSetAside } = require('./set-aside');
// The no-data-loss half: the migrated copy is RENAMED into the switch's own cutover dir, never
// deleted (lib/cutover/rollback-keep.js). The module is brand-free -- it derives that dir from the
// target root alone -- so the migrator needs no brand reading of its own for it.
const { planRollbackKeep, performRollbackKeep, summarizeKept, appliedAtOf, moveEntryInto } = require('../cutover/rollback-keep');

async function runRollbackVerb(ctx) {
  const {
    target, brand, fsImpl, result, exec, service, serviceDeps, lay, sandbox, serviceCommands,
  } = ctx;
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  const journal = readJournal(target.root, fsImpl);
  if (!journal) {
    result.refusals.push(`no migrate journal at ${journalPath(target.root)}: there is nothing to roll back`);
    result.exitCode = 1;
    return result;
  }
  result.journal = journal;
  const lock = acquireLock(target.root, { fs: fsImpl, pid: process.pid });
  result.lock = lock;
  if (!lock.acquired) {
    result.refusals.push(`another migrate is running on ${target.root} (pid ${lock.holder && lock.holder.pid}); it must finish or die first`);
    result.exitCode = 1;
    return result;
  }
  // A rollback that already ran is finished history: the new home is inside the rolled-back folder and
  // the journal says so. One clear line, exit 0 -- never a second move, and never a delete.
  if (journal.state === 'rolled-back') {
    const record = journal.rollback || {};
    const kept = record.keptNew || null;
    releaseLock(target.root, fsImpl);
    log(`already rolled back at ${record.at || 'an earlier run'}; the new home was set aside at ${(kept && kept.to) || '(no path recorded)'}; nothing to do`);
    result.rollback = { removed: [], keptNew: kept, alreadyRolledBack: true, at: record.at || null };
    result.steps = [...journal.steps];
    result.ok = true;
    result.exitCode = 0;
    return result;
  }
  const removed = [];
  try {
    // 0. The set-aside directory, if this target was created by a run that moved a pre-existing one
    // aside: read its manifest and check the tree against it BEFORE the migrated copy is touched, so a
    // rollback that cannot restore it refuses while both trees are still on disk.
    const record = journal.setAside || null;
    let restore = null;
    if (record && record.to) {
      const manifest = readSetAsideManifest({ targetRoot: target.root, fs: fsImpl });
      if (!manifest) {
        result.refusals.push(`the journal records a set-aside target (${record.to}) but ${path.join(target.root, MIGRATE_DIR_NAME, 'set-aside-manifest.json')} is not readable, so it cannot be proven intact; nothing was removed`);
        result.exitCode = 1;
        return result;
      }
      const check = checkSetAside({ to: record.to, manifest, fs: fsImpl });
      if (!check.ok) {
        result.refusals.push(check.reason);
        result.exitCode = 1;
        return result;
      }
      restore = { to: record.to, manifest };
    }

    // 1. the migrated copy under the target root is SET ASIDE, never deleted (the stronger rule):
    // every top-level entry except the migrator's own `migrate/` dir is renamed -- one rename(2) each,
    // inside a 0700 parent on the same filesystem -- into
    // `<targetRoot>-cutover/rolled-back/<UTC stamp>/`, so everything the new build wrote there after
    // the switch (sessions, memories, settings) is still on disk. A rename that cannot run is a
    // refusal that changes nothing; there is no copy-then-delete path here.
    //
    // `migrate/` stays in place through the integrations step below: the pre-apply integration backups
    // its own rollback restores live inside it. When a pre-existing target has to be renamed back onto
    // this path, that dir moves into the SAME folder afterwards (the path has to be free for a
    // rename), which is why the report is read back off the folder at the end.
    const keep = planRollbackKeep({ targetRoot: target.root, fs: fsImpl, now: ctx.now, journal });
    const at = ctx.now ? ctx.now() : new Date().toISOString();
    const appliedAt = appliedAtOf(journal);
    if (keep.refused) {
      result.refusals.push(keep.reason);
      result.exitCode = 1;
      return result;
    }
    if (keep.ok && keep.entries.length) {
      const moved = performRollbackKeep({ plan: keep, fs: fsImpl });
      if (!moved.ok) {
        // REPORT: what already moved stays under `to` (nothing is lost) and the journal records the
        // path, so the operator can finish by hand. The rollback is refused, exit 1.
        result.refusals.push(moved.reason);
        const partial = summarizeKept({ to: moved.to, appliedAt, fs: fsImpl });
        result.rollback = { removed, keptNew: partial };
        journal.rollback = { at, keptNew: partial };
        writeJournal(target.root, journal, fsImpl);
        result.steps = [...journal.steps];
        result.ok = false;
        result.exitCode = 1;
        return result;
      }
      // Durable before anything else is undone: a run that dies here leaves the path recorded.
      journal.rollback = { at, keptNew: null };
      writeJournal(target.root, journal, fsImpl);
    }
    let setAsideOutcome = null;

    // 2. integrations: the pre-apply backups go back, byte for byte.
    if (ctx.integrations) {
      // The plan is read for its report only (`items`, `refusals`): rollback restores the backups the
      // index under `<targetRoot>/migrate/backups/` describes, so the integrations contract takes ONE options
      // object and no plan -- `rollbackIntegrations({ home, targetRoot, exec, fs })`
      // (packages/installer/lib/migrate/integrations.js:461). Passing the plan as the first argument read the
      // plan as the options and left `targetRoot` undefined.
      const plan = ctx.integrations.planIntegrations({ home: ctx.home, targetRoot: target.root, legacy: brand.legacy, current: brand.current, fs: fsImpl });
      result.integrations = {
        items: (plan.items || []).length,
        refusals: plan.refusals || [],
        rolledBack: ctx.integrations.rollbackIntegrations({ home: ctx.home, targetRoot: target.root, exec, fs: fsImpl }),
      };
    }
    // 3. service: stop this install, re-bootstrap the legacy job from its plist (darwin) / unit.
    const commands = serviceCommands({ legacy: brand.legacy, platform: ctx.platform, uid: ctx.uid, home: ctx.home });
    // The quiesce step held the legacy brand's no-respawn sentinel so CTM's own recovery
    // helper would not bring the legacy job back during the migration. A rollback puts that job back
    // up, so the hold has to be dropped first -- but ONLY when the hold created the sentinel. A
    // pre-existing sentinel was already there (an armed hold, or a stale uninstall) and is not this
    // run's to remove. The journal recorded which case this was.
    const respawnHold = journal.quiesce && journal.quiesce.respawnHold;
    if (respawnHold && respawnHold.preexisting === false && respawnHold.path) {
      try {
        fsImpl.rmSync(respawnHold.path, { force: true });
      } catch (error) {
        // expected: a sentinel that is already gone (or unwritable) is not a reason to refuse a
        // rollback that has already moved data -- the re-bootstrap below is the point of this step.
        log(`warning: could not drop the respawn hold at ${respawnHold.path} (${(error && error.message) || error})`);
      }
    }
    const stopped = ctx.service && ctx.service.stopService ? await ctx.service.stopService(serviceDeps, lay, { port: ctx.port }) : null;
    const restarted = commands.start ? exec(commands.start.file, commands.start.args) : null;
    result.service = { stopped, legacy: commands, restart: restarted };
    if (!commands.start && !sandbox) result.refusals.push('the injected brand pair carries no legacy service label, so the legacy job was not re-bootstrapped');

    // 4. the pre-existing target, if this run set one aside, is renamed back onto this path. Everything
    // else moved into the rolled-back folder in step 1, so the path only still holds the migrator's own
    // `migrate/` dir (its journal, lock, integration backups and the set-aside manifest): that moves
    // into the SAME folder here -- the rename back needs the path free -- and the restored tree gets a
    // fresh journal with the rollback's own record. Nothing is deleted at any point.
    if (restore) {
      if (keep.ok && fsImpl.existsSync(path.join(target.root, MIGRATE_DIR_NAME))) {
        try {
          moveEntryInto({ dir: target.root, name: MIGRATE_DIR_NAME, to: keep.to, fs: fsImpl });
        } catch (error) {
          const code = (error && error.code) || (error && error.message) || String(error);
          result.refusals.push(`cannot move ${path.join(target.root, MIGRATE_DIR_NAME)} aside for the set-aside restore: ${code}; nothing was deleted -- what this rollback moved is under ${keep.to}`);
          result.rollback = { removed, keptNew: summarizeKept({ to: keep.to, appliedAt, fs: fsImpl }) };
          result.steps = [...journal.steps];
          result.ok = false;
          result.exitCode = 1;
          return result;
        }
      }
      try {
        fsImpl.rmdirSync(target.root); // empty: no data goes with this
      } catch (error) {
        if (!error || error.code !== 'ENOENT') {
          const code = (error && error.code) || (error && error.message) || String(error);
          result.refusals.push(`cannot free ${target.root} for the set-aside restore: ${code}; nothing was deleted -- what this rollback moved is under ${keep.ok ? keep.to : '<unchanged>'}`);
          result.exitCode = 1;
          return result;
        }
      }
      const outcome = restoreSetAside({ targetRoot: target.root, to: restore.to, manifest: restore.manifest, fs: fsImpl });
      if (!outcome.ok) {
        result.refusals.push(outcome.reason);
        result.exitCode = 1;
        return result;
      }
      setAsideOutcome = { to: restore.to, files: outcome.files };
      // The lock went with the directory the restore replaced: take it again so the rest of the
      // rollback runs under the same guard (nothing is there to hold it, so this cannot refuse).
      acquireLock(target.root, { fs: fsImpl, pid: process.pid });
    }
    // What was actually set aside, read back off the folder: files, bytes, files written since the
    // migrate journal's apply time, and the per-table row counts of the databases among them.
    const keptNew = keep.ok && fsImpl.existsSync(keep.to) ? summarizeKept({ to: keep.to, appliedAt, fs: fsImpl }) : null;
    result.rollback = {
      removed, legacyLabel: commands.label, restarted: Boolean(commands.start), setAside: setAsideOutcome, keptNew,
    };
    journal.rollback = { at, keptNew, ...(setAsideOutcome ? { restoredTo: setAsideOutcome.to, files: setAsideOutcome.files } : {}) };
    journal.state = 'rolled-back';
    writeJournal(target.root, journal, fsImpl);
    result.steps = [...journal.steps];
  } finally {
    releaseLock(target.root, fsImpl);
  }
  result.ok = result.refusals.length === 0;
  result.exitCode = result.ok ? 0 : 1;
  return result;
}

// ---- the two steps that leave this process ------------------------------------------------------
//
// `integrations` (the client bindings, whose pre-apply backups are all this verb writes) and `service`
// (which STARTS this install -- the legacy job was stopped, and the source proven quiet, by quiesce).
// They live here, next to the rollback that UNDOES them, because the two are one story: what an apply
// changes on this machine, and how it is put back. Both moved out of index.js verbatim when that file
// hit its size cap.
//
// A run that may not change this machine records both `skipped` (skipSystemSteps) instead, so a later
// `--apply` finds them undone and runs them.
async function runSystemSteps(ctx) {
  const {
    run, journal, result, execCalls, changesSystem, quiesceCommands, targetRoot, fsImpl, integrations, integrationsPlan,
    service, serviceDeps, brand, lay, home, port, exec, now, sandbox, StepRefusal, InstallError,
  } = ctx;
  if (!changesSystem) {
    skipSystemSteps(ctx);
    return;
  }
    await run('integrations', () => {
      if (!integrations) {
        // The integrations module is not in this tree: there is nothing to call, and a run that predates it must
        // not start failing. The skip is recorded in the result and in the journal.
        result.integrations = { items: 0, refusals: [], applied: [], backedUp: [], skipped: 'integrations module not installed' };
        journal.integrations = { items: 0, skipped: 'integrations module not installed' };
        return { postcondition: 'no integrations module (skipped)' };
      }
      // The plan-stage plan (index.js planIdentityForRun) when this run made one, so an --apply plans once.
      const plan = integrationsPlan || integrations.planIntegrations({ home, targetRoot, legacy: brand.legacy, current: brand.current, fs: fsImpl });
      for (const refusal of plan.refusals || []) result.refusals.push(`integrations: ${refusal}`);
      if ((plan.refusals || []).length) throw new StepRefusal('integrations plan refused');
      // applyIntegrations writes NO byte under HOME: it takes the pre-apply backups only;
      // the current install's own boot writes the current-brand entries.
      const outcome = integrations.applyIntegrations(plan, { home, targetRoot, exec, fs: fsImpl }) || {};
      result.integrations = { items: (plan.items || []).length, refusals: [], applied: outcome.applied || [], backedUp: outcome.backedUp || [], agentTokens: outcome.agentTokens || null };
      journal.integrations = { items: result.integrations.items, applied: result.integrations.applied, backedUp: result.integrations.backedUp, agentTokens: result.integrations.agentTokens };
      return { postcondition: `${result.integrations.backedUp.length} backup(s) taken` };
    });
    // Resumed: the step was skipped, so its outcome comes back out of the journal.
    if (!result.integrations && journal.integrations) result.integrations = { ...journal.integrations, refusals: [] };

    await run('service', async () => {
      // The legacy job was stopped -- and the source proven quiet -- in the quiesce step above
      // This step only STARTS this install. Wrapping the quiesce result's `stopped`/`legacy`
      // back in keeps `result.service` the one block it has always been.
      // A target that has no checkout yet (migrate ran before `install`/`update` put source/ in
      // place) has nothing to start: startService would refuse, and that refusal is about the order
      // the operator chose, not about this migration.
      if (!fsImpl.existsSync(path.join(lay.source, 'node_modules'))) {
        result.service = { ...(result.service || {}), legacy: quiesceCommands, started: { skipped: 'no checkout under the target root yet (run install/update)' }, execCalls: execCalls.length ? [...execCalls] : undefined };
        return { postcondition: `legacy job stopped in quiesce (${quiesceCommands.label || 'no label'}), no install to start yet` };
      }
      let started;
      try {
        started = await service.startService(serviceDeps, lay, { port }, { noWait: true });
      } catch (error) {
        // HANDLE: the installer's own start refusal (busy ports, missing dependencies, no health) is
        // something the operator can act on, so it stays an exit-1 refusal rather than an exit-3 bug.
        if (!(error instanceof InstallError)) throw error; // RETHROW
        result.refusals.push(`starting the new install failed: ${error.message}`);
        throw new StepRefusal(error.message);
      }
      result.service = { ...(result.service || {}), legacy: quiesceCommands, started, execCalls: execCalls.length ? [...execCalls] : undefined };
      return { postcondition: `legacy job stopped in quiesce (${quiesceCommands.label || 'no label'}), this install started` };
    });
}

// What steps 7 (integrations) and 8 (service) say on a run that is not `--apply`: the two steps that
// leave this process are recorded undone, never run (a rehearsal must not stop the machine's own
// services).
const DATA_ONLY = 'data-only run (no --apply)';

// A run that is not `--apply` records the three steps that leave this process -- quiesce's legacy
// stop, integrations and service -- as `skipped`: they stay undone, so the later `--apply` that owns
// them finds them still to do. It never stops a service and never fingerprints the source.
function skipSystemSteps({ journal, targetRoot, fsImpl, now, result, execCalls }) {
  result.integrations = { items: 0, refusals: [], applied: [], backedUp: [], skipped: DATA_ONLY };
  result.service = { stopped: null, started: { skipped: DATA_ONLY }, execCalls: execCalls.length ? [...execCalls] : undefined };
  markStep(journal, 'integrations', 'skipped', { at: now(), postcondition: DATA_ONLY });
  markStep(journal, 'service', 'skipped', { at: now(), postcondition: DATA_ONLY });
  writeJournal(targetRoot, journal, fsImpl);
}

module.exports = { runRollbackVerb, runSystemSteps, skipSystemSteps, DATA_ONLY };
