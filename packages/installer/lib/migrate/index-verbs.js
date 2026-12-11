'use strict';

// The migrator's data-only verbs: `--status` (read the target's journal and print it) and
// `--finalize` (remove a finished apply's legacy integration entries, then record `finalized`). Both
// only read or undo what an earlier apply wrote: neither writes data, and neither can reach the
// machine's own service except through the integrations module its caller injected.
//
// Moved verbatim out of index.js, next to rollback.js which owns `--rollback`; the run itself stays
// in index.js and its text in index-format.js, so the three files cannot form a require cycle.
//
// Published beside the rest of lib/migrate/, so it requires only siblings in this directory (the same
// rule index.js states for itself).

const { journalPath, readJournal, writeJournal, isStepDone } = require('./journal');
const { formatMigrate } = require('./index-format');

// The verb context every handler is handed. Moved out of index.js's migrateInto (at its own-lines
// budget): the thirty-line object literal belongs next to the verbs that read it, not in the dispatcher.
// Pure data assembly -- it writes nothing and resolves no service of its own (`serviceCommands` is
// index.js's own resolver, passed through so the quiesce step and the rollback cannot drift).
function buildVerbContext({ home, target, brand, fsImpl, log, result, exec, integrations, service, serviceDeps, platform, uid, sandbox, port, lay, serviceCommands, now }) {
  return {
    home,
    target,
    brand,
    fsImpl,
    log,
    result,
    exec,
    integrations,
    service,
    serviceDeps,
    platform,
    uid,
    sandbox,
    port,
    lay,
    serviceCommands,
    now,
  };
}

// ---- the verbs -------------------------------------------------------------------------------

async function runStatusVerb({ target, fsImpl, log, result }) {
  result.journal = readJournal(target.root, fsImpl);
  result.steps = result.journal ? result.journal.steps.map((step) => ({ ...step })) : [];
  if (!result.journal) {
    result.refusals.push(`no migrate journal at ${journalPath(target.root)}: nothing has been applied to this target`);
    result.exitCode = 1;
    log(formatMigrate(result));
    return result;
  }
  result.ok = true;
  result.exitCode = 0;
  log(formatMigrate(result));
  return result;
}

// `--rollback` lives in rollback.js: it grew the restore of a set-aside target, and
// index.js is at its file-size limit. The verb still gets everything from `ctx` -- including
// `serviceCommands`, the same resolver the quiesce step uses -- and this module still owns the human
// summary, so the two files cannot form a require cycle.

async function runFinalizeVerb(ctx) {
  const { target, brand, fsImpl, log, result, exec } = ctx;
  const journal = readJournal(target.root, fsImpl);
  result.journal = journal;
  if (!journal) {
    result.refusals.push(`no migrate journal at ${journalPath(target.root)}: there is nothing to finalize`);
    result.exitCode = 1;
    log(formatMigrate(result));
    return result;
  }
  if (!isStepDone(journal, 'done')) {
    result.refusals.push(`--finalize needs a finished apply: ${journalPath(target.root)} has no "done" step (run --apply first, or --status to see where it stopped)`);
    result.exitCode = 1;
    log(formatMigrate(result));
    return result;
  }
  if (!ctx.integrations) {
    result.refusals.push('the integrations module (lib/migrate/integrations.js) is not installed, so the legacy entries cannot be removed');
    result.exitCode = 1;
    log(formatMigrate(result));
    return result;
  }
  const plan = ctx.integrations.planIntegrations({ home: ctx.home, targetRoot: target.root, legacy: brand.legacy, current: brand.current, fs: fsImpl });
  const outcome = ctx.integrations.finalizeIntegrations(plan, { home: ctx.home, targetRoot: target.root, exec, fs: fsImpl }) || {};
  result.finalize = { removed: (outcome.removed || []).length, legacy: outcome.removed || [] };
  // Finalize never deletes data, source or target: the journal record is the only thing that
  // changes.
  journal.state = 'finalized';
  writeJournal(target.root, journal, fsImpl);
  result.steps = [...journal.steps];
  result.ok = true;
  result.exitCode = 0;
  log(formatMigrate(result));
  return result;
}

module.exports = { runStatusVerb, runFinalizeVerb, buildVerbContext };

