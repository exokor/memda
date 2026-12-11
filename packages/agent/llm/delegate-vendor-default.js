'use strict';

// The delegate-model precedence ladder:
// session pick > per-lead-agent default > vendor default. A call that names
// a route or model outranks all three and is handled by resolveDelegateArgs itself.
//
// Per-task-class delegate default:
// two CLASS-SCOPED rungs sit ABOVE the two stored ones, so a lead can say "codex for `review`
// delegated work, claude for `implement`":
//   session:<id>:<class> > default:<agent>:<class> > session:<id> > default:<agent> > vendor
// They are OPT-IN by being written: with no class row stored the fold -- and its `ladder` array --
// is byte-for-byte what it was before the class dimension existed. That is why the class
// rungs are listed ONLY when their row exists, and why they are the only rungs carrying
// `source`/`task_class`: consumers pin the ladder's rung names (`rung === 'session'`) and the
// `source` value set (session|default|vendor -- worker-delegate-args.js reads source === 'default'),
// so a class rung names its class in `rung`/`task_class` and keeps `source` at the rung it belongs to.
const CLASS_RUNG_SOURCES = Object.freeze({ session: 'session', default: 'default' });
//
// VENDOR_DEFAULT is the bottom rung: what a plain delegate uses when nothing is stored.
// The claude/codex model literals live HERE and nowhere else in server code; the skill
// templates ask Memda (memda_delegate_implementation answers lane:'native') instead of
// carrying their own copy. OpenCode carries no literal at all -- its rung is `inherit`,
// and a dsh lead's rung is `inherit-lead` (the lead's OWN live routed pair).
const VENDOR_DEFAULT = Object.freeze({
  claude: Object.freeze({ lane: 'native', model: 'sonnet' }),
  codex: Object.freeze({ lane: 'native', model: 'gpt-5.6-terra' }),
  // OpenCode's own built-in subagents (`general`, `explore`) run on the model of the primary agent
  // that invoked them unless their own config names one (https://opencode.ai/docs/agents/), so the
  // bottom rung is INHERIT -- CTM names no model literal here. The projection turns an
  // inherit rung into no `model` key at all.
  opencode: Object.freeze({ lane: 'inherit', model: '' }),
  // A DeepSeek
  // Harness lead has no native lane AT ALL -- CTM cannot pin dsh's own sub-agent tool, so every
  // native answer for it is refused (native-delegate-selection.js). The claude rung's
  // {native, sonnet} was therefore an answer no dsh lead could ever launch, leaving an untouched
  // install with nothing at all. Its bottom rung is instead the LEAD'S OWN live routed pair
  // ({route_id, model_id} of the running dsh session, projected by CTM into
  // native_subagent_launch), resolved by resolveInheritLead (delegate-lead-prefs.js) -- never a
  // vendor literal. `model: ''` is the rung's own "no literal named" marker; the pair is resolved
  // at fold time, and an unreadable one refuses (reason `lead_route_unknown`) rather than falling
  // back to another vendor's model.
  dsh: Object.freeze({ lane: 'inherit-lead', model: '' }),
});

// An unknown/absent agent keeps the historical claude fallback: every existing caller (a bare
// delegate, a Codex lead with no stored row) must fold exactly as it did before opencode existed.
function vendorDefaultFor(agent) {
  return VENDOR_DEFAULT[agent] || VENDOR_DEFAULT.claude;
}

function rungValue(pref) {
  return pref ? {
    lane: pref.lane, model: pref.model, route_id: pref.route_id || '', identity_id: pref.identity_id || '',
    display: pref.display || '', effort: pref.effort || '', updated_at: pref.updated_at || null,
  } : null;
}

/**
 * @param {{session?:object|null, default?:object|null, sessionClass?:object|null,
 *   defaultClass?:object|null, taskClass?:string|null}} prefs  stored rows (null/absent = unset).
 *   `sessionClass`/`defaultClass` are the class-scoped rows the caller already read (the store reads
 *   them for the task class the call carried); `taskClass` names that class, and is what the ladder
 *   reports on a class rung. Absent class rows leave the ladder exactly as it was before the class rungs existed.
 * An OPTIONAL
 * `measured` rung sits BETWEEN the session rung and the unscoped default, so the owner's deliberate
 * class/session picks still outrank a rule and a rule still outranks the fleet-wide default:
 *   session:<id>:<class> > default:<agent>:<class> > session:<id> > measured > default:<agent> > vendor
 * `measured` is `null` (or absent) unless the launch carried a `routing_job` AND an ACTIVE rule for
 * it resolved (resolveDelegateArgs owns that read); with it null the fold -- ladder array included --
 * is byte-for-byte what it was before the measured rung existed. It is listed only when non-null, exactly like a
 * class rung, and is the ONLY rung naming `source:'rule'` plus the rule's own `rule_key`.
 * @param {'claude'|'codex'|'opencode'|'dsh'} agent
 * @param {{measured?:{key:string,model:string,route_id:string,lane:string}|null}} [options]
 * @returns {{effective:{lane,model,route_id,identity_id,display,effort,task_class?,rule_key?,source},ladder:Array<{rung,value}>}}
 *   `effective.source` is one of session|default|vendor|rule; a class-scoped winner also carries
 *   `effective.task_class`, a measured winner its `effective.rule_key`. `effective.lane` may be the
 *   dsh bottom rung's 'inherit-lead': that is not a resolution, it is the question "the lead's own
 *   pair" -- only resolveDelegateArgs (via resolveInheritLead) can answer it, and only a caller that
 *   holds the lead's projection can.
 */
function foldDelegateLadder(prefs, agent, { measured = null } = {}) {
  const vendor = vendorDefaultFor(agent);
  const ladder = [];
  // The two class-scoped rungs, in ladder order, listed only when their row exists.
  const classRung = (rungSource, pref, taskClass) => {
    const value = rungValue(pref);
    if (value) ladder.push({ rung: `${rungSource}:class`, value, source: CLASS_RUNG_SOURCES[rungSource], task_class: taskClass });
  };
  classRung('session', prefs && prefs.sessionClass, prefs && prefs.taskClass);
  classRung('default', prefs && prefs.defaultClass, prefs && prefs.taskClass);
  ladder.push({ rung: 'session', value: rungValue(prefs && prefs.session) });
  // The measured rung, listed only when the launch resolved an active rule (never on its own).
  if (measured) {
    ladder.push({ rung: 'measured', value: rungValue(measured), source: 'rule', rule_key: measured.key });
  }
  ladder.push(
    { rung: 'default', value: rungValue(prefs && prefs.default) },
    { rung: 'vendor', value: rungValue({ lane: vendor.lane, model: vendor.model }) },
  );
  const winner = ladder.find((rung) => rung.value);
  const { updated_at: _updatedAt, ...effective } = winner.value;
  // `source` names the rung the answer came from and is ALWAYS session|default|vendor|rule, whatever
  // the ladder POSITION was called; a class-scoped winner says so in `task_class`, a measured winner
  // names the rule it came from in `rule_key`.
  const answer = { ...effective, source: winner.source || winner.rung };
  if (winner.task_class) answer.task_class = winner.task_class;
  if (winner.rule_key) answer.rule_key = winner.rule_key;
  return { effective: answer, ladder };
}

module.exports = { VENDOR_DEFAULT, vendorDefaultFor, foldDelegateLadder };
