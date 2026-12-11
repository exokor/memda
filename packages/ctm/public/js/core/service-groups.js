//@provides: groupByService, serviceGroupStamps, SERVICE_HEAD_PREFIX, serviceHeadKeyOf, serviceHeadLabel, serviceCountsOf, serviceChildChip, serviceChildChipHtml, serviceStateText, serviceProgressText
// SPAWNER-SERVICE grouping — the ONE rule that nests a machine-spawned one-off session under the
// service that spawned it (the merge queue, fleet sync), exactly as public/js/core/program-groups.js
// nests a lane under its program head.
//
// NO BUCKET. The parent row IS the queue. Every session payload row the server spawned
// carries `parentService: {kind, key, label, machineLocal, target, counts}` (lib/oneoff/payload.js);
// the client groups the rows that carry one by `<machine>|<key>` and draws ONE synthetic depth-0 row
// per group — keyed `service-head:<machine>|<key>`, the `program-head:` precedent the tree already
// emits — with every member row at depth 1.
//
// The head is drawn only when it has work to show: `kids.length > 0`, or `counts.queued > 0`, or
// `counts.red` ("drawn only when it has children or the queue has work"). A machine with no
// landing root of its own contributes no counts and therefore shows children only.
//
// The head label is composed HERE when the caller has no server label (a queue with no attempt of its
// own to carry one), in exactly the spelling lib/oneoff/payload.js composes server-side. Every part is
// a module literal, a count, or a repository/branch name — never a machine name, never a path.
//
// No DOM, no module state, no re-sorting (the caller's order is kept). Dual browser/node
// (worker-tree.js pattern): browser globals, plus module.exports for tests.

const SERVICE_HEAD_PREFIX = 'service-head:';

/** The service display names — module literals; a row's own text is never interpolated. */
const SERVICE_NAMES = Object.freeze({ merge_queue: 'Merge queue', fleet_sync: 'Fleet sync' });

/** The child-state vocabulary, as the human phrase the child row draws. */
const SERVICE_STATE_TEXT = Object.freeze({
  working: 'working',
  waiting_approval: 'waiting on approval',
  waiting_landing: 'waiting on its landing job',
  nudged: 'nudged',
  stuck: 'stuck',
});

function _str(value) {
  return value == null ? '' : String(value);
}

function _rowId(row) {
  if (!row || typeof row !== 'object') return '';
  if (Array.isArray(row)) return _str(row[0]).trim();
  const raw = row.id != null ? row.id : (row.sessionId != null ? row.sessionId : row.ctmSessionId);
  return _str(raw).trim();
}

/**
 * One payload value off a row, in every shape the client holds: the tree's normalised row (the value
 * on the row itself), a bare session payload row (`meta.<key>`), or a `[id, session]` pair.
 */
function _valueOf(row, key) {
  if (!row || typeof row !== 'object') return null;
  const direct = row[key];
  if (direct && typeof direct === 'object') return direct;
  const session = Array.isArray(row) ? row[1] : row;
  if (!session || typeof session !== 'object') return null;
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : session;
  const value = meta[key];
  return value && typeof value === 'object' ? value : null;
}

/** The machine a row is tagged with ('' = local, non-empty = another box's row). */
function _rowMachine(row) {
  if (!row || typeof row !== 'object') return '';
  if (!Array.isArray(row) && row.machine != null) return _str(row.machine).trim();
  const session = Array.isArray(row) ? row[1] : row;
  if (!session || typeof session !== 'object') return '';
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : session;
  return _str(meta.machine != null ? meta.machine : session.machine).trim();
}

/** The payload value of one row: `{kind, key, label, machineLocal, target, counts}` or null. */
function _serviceOf(row, opts) {
  if (opts && typeof opts.serviceOf === 'function') {
    const read = opts.serviceOf(row);
    return read && typeof read === 'object' ? read : null;
  }
  return _valueOf(row, 'parentService');
}

/** The service key of a row's stamp (`<kind>:<repo key>`), or ''. */
function serviceKeyOf(row, opts) {
  const service = _serviceOf(row, opts);
  if (!service) return '';
  const key = service.key != null ? service.key : '';
  return _str(key).trim();
}

/**
 * The head key: `service-head:<machine>|<service key>`. The machine comes from the row's own
 * `machine` tag (the hub already carries it, '' for a local row), so two boxes' queues never merge
 * into one head.
 */
function serviceHeadKeyOf(machine, serviceKey) {
  return SERVICE_HEAD_PREFIX + _str(machine).trim() + '|' + _str(serviceKey).trim();
}

/** The head label, composed when the caller has none. Never throws; never invents a machine name. */
function serviceHeadLabel(service, counts) {
  const value = service && typeof service === 'object' ? service : {};
  const kind = _str(value.kind).trim();
  const name = SERVICE_NAMES[kind] || _str(value.label).trim();
  const target = _str(value.target).trim();
  const numbers = counts && typeof counts === 'object' ? counts : {};
  const running = Math.max(0, Math.floor(Number(numbers.running) || 0));
  const queued = Math.max(0, Math.floor(Number(numbers.queued) || 0));
  const red = numbers.red === true;
  // A REAPED attempt's head names the service and its target only -- nothing is
  // running any more, and a count here would claim work that has already left the tree.
  if (numbers.reaped === true) return [name, target].filter((part) => part !== '').join(' · ');
  if (kind === 'fleet_sync') return [name, target, `${running} running`].filter((part) => part !== '').join(' · ');
  const parts = [name, target, `${running} running`, `${queued} queued`, red ? 'red' : 'green'];
  const text = parts.filter((part) => part !== '').join(' · ');
  const test = red ? _str(numbers.redTest).trim() : '';
  return test ? `${text} ${test}` : text;
}

/** The counts of one head's own stamp, normalised (`running`/`queued` numbers, `red` a boolean). */
function serviceCountsOf(service) {
  const raw = service && typeof service === 'object' && service.counts && typeof service.counts === 'object'
    ? service.counts : {};
  return {
    running: Math.max(0, Math.floor(Number(raw.running) || 0)),
    queued: Math.max(0, Math.floor(Number(raw.queued) || 0)),
    red: raw.red === true,
    redTest: _str(raw.redTest),
  };
}

/** Is this head worth drawing? Children, or queue work (queued > 0 / the queue is red). */
function serviceHeadDrawable(kidCount, counts) {
  if (Math.max(0, Math.floor(Number(kidCount) || 0)) > 0) return true;
  const c = counts && typeof counts === 'object' ? counts : {};
  return Number(c.queued) > 0 || c.red === true;
}

/**
 * Service grouping. `entries` is a flat, ordered list of session rows (the tree's own normalised rows,
 * or bare session payload rows); each may carry `parentService` and `machine`. Order is the caller's
 * (it is never re-sorted here).
 *
 * @param {object[]} entries
 * @param {{serviceOf?: Function, idOf?: Function, machineOf?: Function, queues?: object[]}} [opts]
 *   `queues` names the services with NO attempt of their own on this list — the heads a machine still
 *   draws because its queue has work (the `queued > 0` / red case). Each entry is
 *   `{machine, service: {kind, key, label, target, counts}}` or a bare `{kind, key, …}`.
 * @returns {{roots: object[], serviceHeads: Array<{key, machine, serviceKey, service, label, counts,
 *   kids: object[]}>}} `roots` is every entry with no service parent, in its ORIGINAL order.
 */
function groupByService(entries, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const list = Array.isArray(entries) ? entries.slice() : Array.from(entries || []);
  const idOf = typeof options.idOf === 'function' ? options.idOf : _rowId;
  const machineOf = typeof options.machineOf === 'function' ? options.machineOf : _rowMachine;

  const byHeadKey = new Map();
  const order = [];
  const roots = [];
  for (const row of list) {
    const service = _serviceOf(row, options);
    const serviceKey = serviceKeyOf(row, options);
    if (!service || !serviceKey) { roots.push(row); continue; }
    const machine = _str(machineOf(row)).trim();
    const headKey = serviceHeadKeyOf(machine, serviceKey);
    let head = byHeadKey.get(headKey);
    if (!head) {
      head = {
        key: headKey, machine: machine, serviceKey: serviceKey, service: service,
        label: _str(service.label).trim(), counts: serviceCountsOf(service), kids: [],
      };
      byHeadKey.set(headKey, head);
      order.push(headKey);
    }
    head.kids.push(row);
  }
  // A queue with work but no attempt of its own ("drawn only when it has children or the queue
  // has work"). Its counts are what the caller read from the landing probe cache.
  for (const entry of Array.isArray(options.queues) ? options.queues : []) {
    if (!entry || typeof entry !== 'object') continue;
    const service = entry.service && typeof entry.service === 'object' ? entry.service : entry;
    const serviceKey = _str(service.key != null ? service.key : entry.key).trim();
    if (!serviceKey) continue;
    const machine = _str(entry.machine != null ? entry.machine : machineOf(entry)).trim();
    const headKey = serviceHeadKeyOf(machine, serviceKey);
    if (byHeadKey.has(headKey)) continue;
    const counts = serviceCountsOf({ counts: entry.counts && typeof entry.counts === 'object' ? entry.counts : entry });
    if (!serviceHeadDrawable(0, counts)) continue;
    const head = {
      key: headKey, machine: machine, serviceKey: serviceKey, service: service,
      label: _str(service.label != null ? service.label : entry.label).trim(), counts: counts, kids: [],
    };
    byHeadKey.set(headKey, head);
    order.push(headKey);
  }
  const serviceHeads = order.map((key) => byHeadKey.get(key)).filter((head) => head.kids.length > 0 || serviceHeadDrawable(0, head.counts));
  for (const head of serviceHeads) {
    if (!head.label) head.label = serviceHeadLabel(head.service, head.counts);
    // The count a head with a landing probe still reports for its own children: the running rows it
    // actually has, unless the probe named a number (the machine that owns the landing root is
    // the one authority on its queue).
    if (!Number(head.counts.running)) head.counts.running = head.kids.length;
  }
  return { roots: roots, serviceHeads: serviceHeads };
}

/**
 * The SYSTEM-group split of a flat
 * ordered row list, in the shape `user-groups.js#groupByUserGroup` answers: one entry per service head
 * (`{id, name, pinned, kind:'system', members}`) and every other row in its ORIGINAL order.
 *
 * The rule order is the CALLER's: it hands this rule the rows no user group claimed (a grouped row
 * keeps its user group). The head id is the very key the Active tree draws -- `service-head:<machine>|
 * <key>` -- so the SAME `group_expanded` pref and the same head drive both lists, and the name
 * is the server's own label when the row carries one (`lib/oneoff/payload.js#serviceHeadLabel`), never
 * a machine name and never a path. `pinned` is always false: "system groups are not
 * pinnable in v1" -- the reaper owns their lifetime, so they are never renamable, closable or draggable
 * either.
 *
 * @param {object[]} rows flat payload rows, each possibly carrying `parentService` and `machine`
 * @param {{serviceOf?: Function, machineOf?: Function}} [opts] the caller's own readers
 * @returns {{groups: Array<{id: string, name: string, pinned: boolean, kind: string, members: object[]}>,
 *            rest: object[]}}
 */
function serviceGroupStamps(rows, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const list = Array.isArray(rows) ? rows.slice() : Array.from(rows || []);
  const machineOf = typeof options.machineOf === 'function' ? options.machineOf : _rowMachine;
  const byId = new Map();
  const order = [];
  const rest = [];
  for (const row of list) {
    const service = _serviceOf(row, options);
    const serviceKey = serviceKeyOf(row, options);
    if (!service || !serviceKey) { rest.push(row); continue; }
    const id = serviceHeadKeyOf(machineOf(row), serviceKey);
    let group = byId.get(id);
    if (!group) {
      const label = _str(service.label).trim();
      group = {
        id: id,
        name: label || serviceHeadLabel(service, serviceCountsOf(service)),
        pinned: false,
        kind: 'system',
        members: [],
      };
      byId.set(id, group);
      order.push(id);
    }
    group.members.push(row);
  }
  return { groups: order.map((id) => byId.get(id)), rest: rest };
}

/** The human phrase for one `meta.oneoff.state` ('' for an unknown/absent state). */
function serviceStateText(state) {
  const key = _str(state).trim();
  return SERVICE_STATE_TEXT[key] || '';
}

/** `last progress 3m ago` from a `progress_at` epoch-ms stamp, or '' when there is none. */
function serviceProgressText(progressAt, now) {
  const at = Number(progressAt);
  if (!Number.isFinite(at) || at <= 0) return '';
  const clock = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const minutes = Math.max(0, Math.floor((clock - at) / 60_000));
  if (minutes < 1) return 'last progress <1m ago';
  if (minutes < 60) return `last progress ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `last progress ${hours}h ago`;
  return `last progress ${Math.floor(hours / 24)}d ago`;
}

/**
 * The child label, as the pieces a caller can draw separately: the work item text (`Fixing red on
 * main @ 1a2b3c4d5e6f`), the state phrase and the progress phrase. `oneoff` is the row's
 * `meta.oneoff` value; nothing here ever invents a work label — an attempt with none draws no text.
 */
function serviceChildChip(oneoff, now) {
  const value = oneoff && typeof oneoff === 'object' ? oneoff : {};
  const work = _str(value.workLabel).trim();
  const state = serviceStateText(value.state);
  const rung = _str(value.rung).trim();
  const progress = serviceProgressText(value.progressAt, now);
  const stateText = state === 'stuck' && rung ? `stuck: ${rung}` : state;
  return { work: work, state: stateText, progress: progress };
}

/**
 * The child label as markup for one service kid's row: one `<span class="oneoff-chip">` carrying
 * `work item · state · last progress Xm ago`, dropping whatever the attempt has not recorded. Every
 * part is escaped through the caller's `escHtml` (the one escaper, as everywhere in the client tree).
 * '' when the attempt recorded nothing, so a row with no data is byte-identical to a plain row.
 */
function serviceChildChipHtml(oneoff, h, now) {
  const chip = serviceChildChip(oneoff, now);
  const text = [chip.work, chip.state, chip.progress].filter((part) => part !== '').join(' · ');
  if (!text) return '';
  const esc = h && typeof h.escHtml === 'function' ? h.escHtml : _str;
  const title = [chip.work, chip.state, chip.progress].filter((part) => part !== '').join(' — ');
  return `<span class="session-lifecycle-chip oneoff-chip" data-oneoff-state="${esc(_str(oneoff && oneoff.state))}"`
    + ` title="${esc(title)}">${esc(text)}</span>`;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    groupByService, serviceGroupStamps, SERVICE_HEAD_PREFIX, serviceHeadKeyOf, serviceHeadLabel,
    serviceCountsOf, serviceHeadDrawable, serviceChildChip, serviceChildChipHtml, serviceStateText,
    serviceProgressText, SERVICE_NAMES, SERVICE_STATE_TEXT,
  };
}
