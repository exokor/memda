'use strict';

// HISTORICAL DIAGNOSTIC EVIDENCE, NOT ADMISSION. Originally part of the Codex-upgrade work.
//
// This table records what a human once MEASURED on a Codex CLI version. It has NO runtime
// authority: nothing in CTM's launch, upgrade, planner, fork or history paths may read it to admit
// or refuse a version, and a new Codex release does NOT need a row here before the user can install
// it, switch to it or run it. `tools/codex-version-literal-lint.js` fails any other
// `packages/ctm/lib/**` file that pins a Codex version literal or references these
// identifiers, so an approval gate cannot quietly grow back.
//
// Two contracts this evidence used to stand in for are now checked where they actually operate:
//  - the catalog contract (what Codex reads from the catalog CTM writes) is measured per launch by
//    the profile probe and fails on the concrete mismatch;
//  - the history/native-fork contract (app-server shapes and rollout record shapes) is checked by
//    the record scanner against the records themselves, rather than by a version membership union.
//
// The rows are retained for `tools/qualify-codex.js` (optional evidence) and for its regression
// tests. Membership semantics are frozen history: rows are never edited, and no release is required
// to add one.

// Leaf import on purpose: the diagnostic (tools/qualify-codex.js) and the lib modules that carry the
// adapter/schema identity constants require this module, so an import back into any of them would be
// a cycle; the version compare lives in the leaf lib/semver-compare.js that both read.
const { compareSemver } = require('./semver-compare');

// One row per Codex CLI version a human once measured with tools/qualify-codex.js output.
// Keys are exact `codex --version` strings. Never edit a row's evidence by hand, and never treat
// the absence of a row as a reason to refuse a version.
const CODEX_QUALIFIED_VERSIONS = Object.freeze({
  '0.162.1': Object.freeze({
    qualifiedOn: '2026-10-14',
    by: 'tools/qualify-codex.js output',
    evidence: 'isolated app-server fixture: resume, compact and cold resume checked; no unindexed record types',
  }),
  '0.163.0': Object.freeze({
    qualifiedOn: '2026-10-19',
    by: 'tools/qualify-codex.js output',
    evidence: 'catalog probe identical to the prior row; models-manager diff empty; app-server-protocol/v2 diff limited to turn.rs',
  }),
  '0.164.0': Object.freeze({
    qualifiedOn: '2026-10-27',
    by: 'tools/qualify-codex.js output',
    evidence: 'brokered a real Codex run through the CTM proxy target path; the qualifier exited 0 with every version-matched rollout complete and no schema failures',
  }),
});
// The newest measured row, derived rather than hardcoded. Diagnostic use only (see the header):
// it is the comparison baseline tools/qualify-codex.js reports against, not an admission ceiling.
const LATEST_QUALIFIED_CODEX_VERSION = Object.keys(CODEX_QUALIFIED_VERSIONS)
  .sort((a, b) => compareSemver(b, a))[0];
// The FIRST row, never lowered: the oldest version a measurement exists for.
const CODEX_QUALIFIED_FLOOR = '0.162.1';
// Identity ids name CTM's own adapter behaviour, not the installed Codex; `q1` bumps only
// when what CTM sends/reads changes. They carry no version, so a Codex upgrade cannot stale them.
// The version floor for the native sub-agent deny prefix:
// `features.multi_agent_v2.disable_native_tools` exists from rust-v0.163.0
// (codex-rs/features/src/feature_configs.rs) and not at rust-v0.162.1; an older Codex exits 1 at
// config load (`data did not match any variant of untagged enum FeatureToml`). Below the qualified
// floor is impossible, but 0.162.1 is qualified AND below this key, so the deny has its own floor.
const CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION = '0.163.0';
// The version floor for `--no-daemon` (explicit embedded mode).
// `pub no_daemon: bool` is absent in
// codex-rs/tui/src/cli.rs at rust-v0.150.0 and rust-v0.155.0 and present at rust-v0.156.0
// (git grep on the fetched tags), so 0.156.0 is the first release that accepts the flag. An older
// binary exits 1 on an unknown flag, so the switch is gated on a KNOWN version at or above this
// floor — never applied on a probe miss. Passive metadata, like the floor above: nothing here
// admits or refuses a Codex release.
const CODEX_NO_DAEMON_MIN_VERSION = '0.156.0';
const CODEX_CONTROL_ADAPTER = 'codex-app-server-q1';
const CODEX_COMPACTION_SCHEMA_RECEIPT = 'codex-model-info-comp-hash-nullable-q1';
const CODEX_PRE_TURN_COMPACTION_SCHEMA = 'codex-pre-turn-compaction-q1';

// Codex's turn_context `cyber_access_program` (protocol/src/turn_input.rs @ rust-v0.163.0) is
// `standard` when the account's catalog advertises access programs and Daybreak is off
// (tui/src/daybreak.rs program_for_turn), and core drops any program for a non-OpenAI provider
// (core/src/cyber_access_program.rs for_provider). Only these values carry no elevated access, so
// only they may cross to a routed target; daybreak_* and unknown values stay unqualified.
const NON_ELEVATED_CYBER_ACCESS_PROGRAMS = Object.freeze([null, 'standard']);

function isNonElevatedCyberAccessProgram(value) {
  return NON_ELEVATED_CYBER_ACCESS_PROGRAMS.includes(value);
}

// Exact membership against the measured rows. Never a prefix/range match: '0.162.10' is not
// '0.162.1'. A false result means "no measurement here", never "this version may not run".
function isQualifiedCodexVersion(version) {
  return typeof version === 'string' && Object.hasOwn(CODEX_QUALIFIED_VERSIONS, version);
}

// Diagnostic status shape: whether a version appears among the measured rows, and whether it is
// newer than the newest one. No runtime path reads this to admit or defer a version.
function codexQualification(version) {
  if (!version) return { state: 'unknown', latestQualified: LATEST_QUALIFIED_CODEX_VERSION };
  return {
    state: isQualifiedCodexVersion(version) ? 'qualified' : 'unqualified',
    latestQualified: LATEST_QUALIFIED_CODEX_VERSION,
    aboveLatest: compareSemver(version, LATEST_QUALIFIED_CODEX_VERSION) > 0,
  };
}

module.exports = {
  CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION,
  CODEX_NO_DAEMON_MIN_VERSION,
  CODEX_QUALIFIED_VERSIONS,
  LATEST_QUALIFIED_CODEX_VERSION,
  CODEX_QUALIFIED_FLOOR,
  CODEX_CONTROL_ADAPTER,
  CODEX_COMPACTION_SCHEMA_RECEIPT,
  CODEX_PRE_TURN_COMPACTION_SCHEMA,
  isQualifiedCodexVersion,
  isNonElevatedCyberAccessProgram,
  codexQualification,
};
