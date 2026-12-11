'use strict';

// F1 (per-task-class delegate default): migration 117
// widens the `delegate_model_prefs` scope_key CHECK so the CLASS-scoped rows the store's grammar
// already accepts become WRITABLE -- `default:<agent>:<class>` for the four lead agents and the
// eight task classes, beside the bare `default:<agent>` and the `session:<id>[:<class>]` forms
// (`session:<id>:<class>` already passed: the CHECK's `LIKE 'session:_%'` term is a prefix glob).
// SQLite cannot ALTER a CHECK, so the table is REBUILT -- the canonical 12-step rename/recreate/
// copy/drop, one transaction -- exactly as migrations 102/103 did for `default:opencode`/`default:dsh`.
//
// WHY THIS MODULE HOLDS NO DDL OF ITS OWN: `widenDelegateModelPrefsScope` (brain/migrations.js) is
// the ONE rebuild owner. It reads the table's OWN stored DDL and rewrites only the
// `scope_key IN (...)` term, so the rebuilt text can never drift from the fresh-install text, and
// that file is the one the DDL-count ratchet sanctions (`lint/ddl-outside-runner.config.json`). This
// module contributes only the ENUMERATION the helper widens to, so no DDL keyword moves outside the
// sanctioned place -- the alternative (a second rebuild body here) would add a new out-of-band DDL
// file and force a lint-config/baseline edit.
//
// WHY THE ENTRY IS BUILT BY A FUNCTION RATHER THAN A PLAIN `MIGRATIONS` OBJECT: brain/migrations.js
// is frozen at 3011 lines, so the step is registered by appending to the EXISTING owner-module
// spread line, and this module must not `require` brain/migrations.js back -- migrations.js requires
// THIS module at its own load time, so that require would be a load-time cycle. The helper is
// therefore passed IN by the spread line.
//
// WHY A FRESH INSTALL NEEDS NO `ensures` ENTRY: the widened CHECK is also carried by
// brain/model-identity-migration.js's ensureModelIdentitySchema, which runs unconditionally before
// the ladder on every boot (the same reason migrations 102/103 register none).
//
// The vocabulary is generated from the store's OWN lists -- `AGENTS`, and the 8-value task-class
// enum it re-exports from llm/task-card.js -- so no third copy of either can drift.
const { AGENTS, TASK_CLASSES } = require('./delegate-model-prefs-store');

const MIGRATION_VERSION = 117;

// Every `<agent>:<class>` pair, in AGENTS x TASK_CLASSES order: the CLASS rungs this migration adds.
const CLASS_SCOPE_KEYS = Object.freeze(AGENTS.flatMap((agent) => TASK_CLASSES.map((klass) => `${agent}:${klass}`)));

// The full enumerated vocabulary in the order the CHECK lists it: the bare agent keys first (what
// migrations 102/103 already left in a rebuilt table, so the helper's regex still anchors on them),
// then the class keys.
const DEFAULT_SCOPE_KEYS = Object.freeze([...AGENTS, ...CLASS_SCOPE_KEYS]);

// The ONE text of the widened predicate, shared with the fresh-install DDL in
// brain/model-identity-migration.js so tests-integration/migration-baseline-parity.test.js holds.
// `widenDelegateModelPrefsScope` reproduces exactly this text from `<AGENTS> + <CLASS_SCOPE_KEYS>`.
function scopeKeyCheckSql() {
  return `scope_key IN (${DEFAULT_SCOPE_KEYS.map((key) => `'default:${key}'`).join(',')}) OR scope_key LIKE 'session:_%'`;
}

// Migration 117's body. `widenDelegateModelPrefsScope` is brain/migrations.js's rebuild owner;
// `AGENTS` is the list of literals already in the stored CHECK (the regex anchor), and
// `CLASS_SCOPE_KEYS` is what gets appended -- together they produce exactly scopeKeyCheckSql().
function classScopeMigrations(widenDelegateModelPrefsScope) {
  return {
    [MIGRATION_VERSION]: (d) => { widenDelegateModelPrefsScope(d, MIGRATION_VERSION, AGENTS, CLASS_SCOPE_KEYS); },
  };
}

module.exports = { MIGRATION_VERSION, CLASS_SCOPE_KEYS, DEFAULT_SCOPE_KEYS, scopeKeyCheckSql, classScopeMigrations };
