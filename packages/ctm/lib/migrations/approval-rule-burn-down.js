'use strict';

// The owner-run burn-down for the approval-rule stores.
//
// WHY THIS IS NOT A LADDER STEP (and why nothing calls it at boot). It was
// originally placed at "v68", but the CTM migration ladder is FROZEN at v61
// (packages/shared/release-schema.json `domains.ctm.versions`; see the header of
// lib/migrations/v67-session-ask-machines.js) — there is no v68 slot to take.
// A later change then added a second, harder reason: NO BOOT PATH MAY DELETE FROM perm_rules
// (db/parts/12-run-migrations.js's comment records the deleted per-boot
// "collapse perm_rules to one GLOBAL config" migration that silently erased
// session-scoped rules and every row's `exceptions`). A retirement that moves rows
// out of perm_rules is therefore an EXPLICIT, owner-run tool: nothing in db/parts,
// server/, or the ladder requires this module, and no boot path calls it.
//
// DDL lives here because lib/migrations/** is the sanctioned home for DDL outside the
// runner (lint/ddl-outside-runner.config.json) — exactly as v63/v64/v66/v67 do.
//
// WHAT IT DOES (retire, don't delete):
//   * perm_rules — validatePermRule is the one refusal gate the mint paths use.
//     A row that fails it can never match (CTM's matcher cannot satisfy it) or stores a
//     credential-shaped string. Such a row is ARCHIVED: INSERT ... SELECT into
//     perm_rules_retired (every perm_rules column, read from PRAGMA table_info so a
//     future column is carried, plus retired_at and retire_reason), then DELETEd from
//     perm_rules. Restoring is ONE statement, because the original id is kept:
//       INSERT INTO perm_rules (<cols>) SELECT <cols> FROM perm_rules_retired WHERE id = ?
//   * approval_rules — validateLearnedPattern. A row that fails it names no
//     object and matches every prompt of its tool. It is SOFT-DISABLED (enabled = 0)
//     and annotated, never deleted — the same "disable + annotate" convention as
//     db/parts/17-queue-timestamp.js#retirePoisonedApprovalRules.
//
// The module is pure of wiring: the validators are INJECTED (deps). Tests pass the real
// ones; the CLI passes the real ones too.

// → { permRetire: [{ id, rule, list_type, scope, project, code }],
//     approvalDisable: [{ id, pattern, code }] }
// Only ENABLED approval_rules are considered, so a second run plans 0 disables. A row
// that passes its validator is never planned, and nothing is ever planned twice.
function planBurnDown(handle, deps) {
  if (!handle || typeof handle.prepare !== 'function') throw new TypeError('planBurnDown requires a better-sqlite3 Database handle');
  if (!deps || typeof deps.validatePermRule !== 'function' || typeof deps.validateLearnedPattern !== 'function') {
    throw new TypeError('planBurnDown requires deps { validatePermRule, validateLearnedPattern, parseRule, isSafeRegex }');
  }
  const { validatePermRule, validateLearnedPattern, parseRule, isSafeRegex } = deps;

  const permRetire = [];
  for (const row of handle.prepare('SELECT * FROM perm_rules').all()) {
    const verdict = validatePermRule(row.rule, { parseRule });
    if (verdict && verdict.ok) continue;
    permRetire.push({
      id: row.id,
      rule: row.rule,
      list_type: row.list_type,
      scope: row.scope,
      project: row.project,
      code: (verdict && verdict.code) || 'unparseable',
    });
  }

  const approvalDisable = [];
  for (const row of handle.prepare('SELECT * FROM approval_rules WHERE enabled = 1').all()) {
    const verdict = validateLearnedPattern(row.pattern, { isSafeRegex });
    if (verdict && verdict.ok) continue;
    approvalDisable.push({
      id: row.id,
      pattern: row.pattern,
      code: (verdict && verdict.code) || 'too_unspecific',
    });
  }

  return { permRetire, approvalDisable };
}

// Applies a plan in ONE transaction (better-sqlite3's transaction wrapper): either the
// archive table, every archive insert, every perm delete, and every approval disable
// commit together, or nothing does.
// → { permRetired: n, approvalDisabled: m }
function applyBurnDown(handle, plan) {
  if (!handle || typeof handle.transaction !== 'function') throw new TypeError('applyBurnDown requires a better-sqlite3 Database handle');
  const permRetire = (plan && plan.permRetire) || [];
  const approvalDisable = (plan && plan.approvalDisable) || [];

  return handle.transaction(() => {
    let permRetired = 0;
    let approvalDisabled = 0;

    if (permRetire.length) {
      // The archived table is perm_rules' shape, read from the live schema (so a column
      // added after this file was written is carried) plus the two columns.
      const columns = handle.prepare('PRAGMA table_info(perm_rules)').all();
      if (!columns.length) throw new Error('applyBurnDown: perm_rules does not exist in this database');
      // No PRIMARY KEY: the archive keeps the original id as data, so a rule that is
      // restored and later retired again archives a second row instead of aborting.
      const defs = columns.map((c) => `"${c.name}" ${c.type || 'TEXT'}`).join(', ');
      const names = columns.map((c) => `"${c.name}"`).join(', ');
      handle.exec(`CREATE TABLE IF NOT EXISTS perm_rules_retired (${defs}, retired_at TEXT NOT NULL, retire_reason TEXT NOT NULL)`);
      const archive = handle.prepare(
        `INSERT INTO perm_rules_retired (${names}, retired_at, retire_reason)
         SELECT ${names}, datetime('now'), ? FROM perm_rules WHERE id = ?`,
      );
      const remove = handle.prepare('DELETE FROM perm_rules WHERE id = ?');
      for (const row of permRetire) {
        permRetired += archive.run(row.code, row.id).changes;
        remove.run(row.id);
      }
    }

    if (approvalDisable.length) {
      const disable = handle.prepare(
        `UPDATE approval_rules
            SET enabled = 0,
                description = TRIM(COALESCE(description, '') || ' [retired: ' || ? || ']'),
                updated_at = datetime('now')
          WHERE id = ? AND enabled = 1`,
      );
      for (const row of approvalDisable) approvalDisabled += disable.run(row.code, row.id).changes;
    }

    return { permRetired, approvalDisabled };
  })();
}

module.exports = { planBurnDown, applyBurnDown };
