'use strict';

const MAX_RECENT_CATALOG_LIMIT = 500;
const MAX_RECENT_CATALOG_AGENT_SESSIONS = 64;
const MAX_RECENT_CATALOG_TEXT_CHARS = 4096;
const MAX_RECENT_CATALOG_PATH_CHARS = 16384;

const RECENT_SESSION_FIELDS = Object.freeze([
  'sessionId', 'ctmSessionId', 'providerResumeId', 'providerResumeIds',
  'project', 'projectEntry', 'cwd', 'firstMessage', 'lastUserContent',
  'firstAssistantText', 'renameName', 'title', 'aiTitle', 'displayTitle',
  // The ONE display field survives the cold-boot
  // snapshot beside the legacy fields it is replacing; bounded as an object below.
  'titleView',
  'titleSource', 'titleStatus', 'titleStatusReason', 'isEmpty', 'userMsgCount',
  'userRenamed', 'starred', 'modifiedAt', 'fileModifiedAt', 'lastMessageAt',
  'lastActivityAt', 'timestamp', 'createdAt', 'updatedAt', 'version', 'gitBranch',
  'slug', 'fileSize', 'hostname', 'modelId', 'modelProvider', 'model', 'agent',
  'jsonlPath', 'sourcePath', 'desktopCacheOnly', 'provisionalId', 'agentSessionId',
  'agentSessionIds', 'threadSource', 'parentAgentSessionId', 'parentThreadId',
  'agentNickname', 'agentRole',
  // The box tag must survive the persisted cold-boot
  // snapshot, or a warm restart would strip it and a box row would render as local.
  'machine', 'machineName',
  // The program group must survive the persisted cold-boot snapshot too.
  'program',
  // The user-group stamp and the
  // spawner-service stamp must survive the persisted cold-boot snapshot as well — a warm restart that
  // stripped them would ungroup every row until the next live catalog build.
  'group', 'parentService',
]);
const RECENT_AGENT_FIELDS = Object.freeze([
  'agentSessionId', 'providerResumeId', 'ctmSessionId', 'provider', 'agent',
  'project', 'projectEntry', 'jsonlPath', 'firstMessage', 'userMsgCount',
  'fileSize', 'modifiedAt', 'fileModifiedAt', 'lastMessageAt', 'lastActivityAt',
  'hostname', 'model', 'modelProvider', 'gitBranch', 'slug', 'threadSource',
  'parentAgentSessionId', 'agentNickname', 'agentRole', 'createdAt', 'updatedAt',
]);
const PATH_FIELDS = new Set(['project', 'projectEntry', 'cwd', 'jsonlPath', 'sourcePath']);
const ID_ARRAY_FIELDS = new Set(['providerResumeIds', 'agentSessionIds']);
// `program` is the ONE object-valued row field (its
// `{id, slug, role, ticketId, lane}` shape — `lane` added in lib/program/payload-program.js).
// boundedCatalogValue copies scalars only, so without this the allow-list entry alone would still drop
// the field; each of its five keys is copied bounded instead.
const PROGRAM_FIELDS = Object.freeze(['id', 'label', 'role', 'ticketId', 'lane']);

function boundedProgramValue(program) {
  if (program == null) return null;
  if (typeof program !== 'object' || Array.isArray(program)) return undefined;
  const out = {};
  for (const key of PROGRAM_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(program, key)) continue;
    const value = program[key];
    out[key] = value == null ? null : String(value).slice(0, MAX_RECENT_CATALOG_TEXT_CHARS);
  }
  return out;
}

// The user-group stamp
// (lib/session-group-stamp.js#annotateGroupRows) is `{id, name, pinned, position, kind}` — and unlike
// `program` it is set-or-ABSENT, so a null/absent value copies nothing (no `group: null` key appears).
// `pinned` and `position` keep their own types (the client reads them as a boolean and a number); the
// three text keys are bounded like every other text field.
const GROUP_FIELDS = Object.freeze(['id', 'name', 'pinned', 'position', 'kind']);

function boundedGroupValue(group) {
  if (group == null) return undefined;
  if (typeof group !== 'object' || Array.isArray(group)) return undefined;
  const out = {};
  for (const key of GROUP_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(group, key)) continue;
    if (key === 'pinned') { out.pinned = group.pinned === true; continue; }
    if (key === 'position') { out.position = Number.isFinite(Number(group.position)) ? Number(group.position) : 0; continue; }
    const value = group[key];
    out[key] = value == null ? null : String(value).slice(0, MAX_RECENT_CATALOG_TEXT_CHARS);
  }
  return out;
}

// The spawner-service stamp (lib/oneoff/payload.js#stampRow) its Recent
// rows carry — `{kind, key, label, machineLocal, target, counts:{running, queued, red, redTest}}` —
// bounded the same way, one level of nesting included. Absent copies nothing (a row with no service
// parent has no key at all).
const PARENT_SERVICE_FIELDS = Object.freeze(['kind', 'key', 'label', 'machineLocal', 'target']);
const PARENT_SERVICE_COUNT_FIELDS = Object.freeze(['running', 'queued', 'red', 'redTest']);

function boundedParentServiceCounts(counts) {
  if (counts == null || typeof counts !== 'object' || Array.isArray(counts)) return undefined;
  const out = {};
  for (const key of PARENT_SERVICE_COUNT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(counts, key)) continue;
    if (key === 'red') { out.red = counts.red === true; continue; }
    if (key === 'running' || key === 'queued') {
      out[key] = Number.isFinite(Number(counts[key])) ? Number(counts[key]) : 0;
      continue;
    }
    const value = counts[key];
    out[key] = value == null ? null : String(value).slice(0, MAX_RECENT_CATALOG_TEXT_CHARS);
  }
  return out;
}

function boundedParentServiceValue(service) {
  if (service == null) return undefined;
  if (typeof service !== 'object' || Array.isArray(service)) return undefined;
  const out = {};
  for (const key of PARENT_SERVICE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(service, key)) continue;
    if (key === 'machineLocal') { out.machineLocal = service.machineLocal === true; continue; }
    const value = service[key];
    out[key] = value == null ? null : String(value).slice(0, MAX_RECENT_CATALOG_TEXT_CHARS);
  }
  const counts = boundedParentServiceCounts(service.counts);
  if (counts !== undefined) out.counts = counts;
  return out;
}

// The display view (`{text, base, prefix, source, rank, fallback}`)
// is the one display field a live row carries; like `program` it is object-valued, so boundedCatalogValue
// must copy its six keys bounded instead of dropping it. Absent copies nothing.
const TITLE_VIEW_FIELDS = Object.freeze(['text', 'base', 'prefix', 'source', 'fallback']);

function boundedTitleViewValue(view) {
  if (view == null) return undefined;
  if (typeof view !== 'object' || Array.isArray(view)) return undefined;
  const out = {};
  for (const key of TITLE_VIEW_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(view, key)) continue;
    const value = view[key];
    out[key] = value == null ? '' : String(value).slice(0, MAX_RECENT_CATALOG_TEXT_CHARS);
  }
  if (Object.prototype.hasOwnProperty.call(view, 'rank')) {
    out.rank = Number.isFinite(Number(view.rank)) ? Number(view.rank) : 0;
  }
  return out;
}

function boundedCatalogValue(key, value) {
  if (key === 'program') return boundedProgramValue(value);
  if (key === 'group') return boundedGroupValue(value);
  if (key === 'parentService') return boundedParentServiceValue(value);
  if (key === 'titleView') return boundedTitleViewValue(value);
  if (typeof value === 'string') {
    const cap = PATH_FIELDS.has(key) ? MAX_RECENT_CATALOG_PATH_CHARS : MAX_RECENT_CATALOG_TEXT_CHARS;
    return value.length > cap ? value.slice(0, cap) : value;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'boolean' || value === null) return value;
  if (ID_ARRAY_FIELDS.has(key) && Array.isArray(value)) {
    return value.slice(0, MAX_RECENT_CATALOG_AGENT_SESSIONS)
      .map((item) => boundedCatalogValue(key, String(item || '')))
      .filter(Boolean);
  }
  return undefined;
}

function snapshotCatalogObject(source, fields) {
  const out = {};
  for (const key of fields) {
    if (!Object.prototype.hasOwnProperty.call(source || {}, key)) continue;
    const value = boundedCatalogValue(key, source[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function snapshotRecentCatalogSessions(sessions) {
  return (Array.isArray(sessions) ? sessions : []).map((session) => {
    const snapshot = snapshotCatalogObject(session, RECENT_SESSION_FIELDS);
    if (Array.isArray(session?.agentSessions)) {
      snapshot.agentSessions = session.agentSessions
        .slice(0, MAX_RECENT_CATALOG_AGENT_SESSIONS)
        .map((agent) => snapshotCatalogObject(agent, RECENT_AGENT_FIELDS));
    }
    return snapshot;
  });
}

function normalizeRecentCatalogShape(query = {}) {
  const requested = Number.parseInt(query.limit, 10);
  return {
    limit: Math.max(1, Math.min(MAX_RECENT_CATALOG_LIMIT, Number.isFinite(requested) ? requested : 50)),
  };
}

function activityMs(session) {
  const value = session?.lastMessageAt
    || session?.lastActivityAt
    || session?.modifiedAt
    || session?.updatedAt
    || session?.createdAt
    || 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// This function OVERWRITES every row's
// `hostname` with THIS host's hostname. That is display metadata for a local (pre-multi-machine)
// catalog and it stays that way — but it means a row's `hostname` says NOTHING about where the
// session lives. Machine labeling MUST therefore use the machine's minted instance id
// (`machine`/`machineName`, filled by lib/remote-machine-catalog.js) and NEVER a hostname: any
// hostname-based label would silently claim a box's session is on this host.
/**
 * The limit + starred rule,
 * extracted pure so the owner filter can run BEFORE the limit.
 *
 * @param {object[]} sessions mapped recent rows (each carries `ownerInstanceId`)
 * @param {{limit:number, pinnedIds?:string[], ownerLocalIds?:string[]|null}} opts
 *   `ownerLocalIds` null/undefined = keep every row (today's behaviour). Otherwise a row is kept
 *   iff it names no owner at all (`''` — an unknown/legacy owner) or names one of these ids. This
 *   filter runs BEFORE the activityMs sort + slice, so foreign copies can never crowd out a box's
 *   own sessions.
 * @returns {object[]} activityMs desc, sliced to `limit`, then starred/pinned rows past it
 */
function selectRecentCatalogRows(sessions, { limit, pinnedIds = [], ownerLocalIds = null } = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const localIds = Array.isArray(ownerLocalIds) ? ownerLocalIds : null;
  const cap = Math.max(0, Number(limit) || 0);
  const filtered = localIds
    ? list.filter((session) => {
      const owner = String(session?.ownerInstanceId || '').trim();
      return !owner || localIds.includes(owner);
    })
    : list.slice();
  const sorted = filtered.sort((a, b) => activityMs(b) - activityMs(a));
  const selected = sorted.slice(0, cap);
  const selectedIds = new Set(selected.map((session) => String(session.sessionId || session.id || '')));
  for (const session of sorted) {
    const id = String(session.sessionId || session.id || '');
    if (!selectedIds.has(id) && (session.starred || pinnedIds.includes(id))) {
      selected.push(session);
      selectedIds.add(id);
    }
  }
  return selected;
}

function buildRecentSessionCatalogResponse(input = {}) {
  const shape = normalizeRecentCatalogShape(input.query);
  const hostname = String(input.hostname || '');
  const sessions = (Array.isArray(input.sessions) ? input.sessions : [])
    .map((session) => ({ ...session, hostname }));
  // Only `owner=self` filters; every other value (including absent) keeps today's
  // output byte for byte, apart from the `ownerInstanceId` key each mapped row now carries.
  const selected = selectRecentCatalogRows(sessions, {
    limit: shape.limit,
    pinnedIds: (input.pinnedIds || []).map(String),
    ownerLocalIds: input.ownerFilter === 'self' ? input.ownerLocalIds : null,
  });
  const buffer = Buffer.from(JSON.stringify({
    sessions: selected,
    lastActiveProject: input.lastActiveProject || null,
    stale: input.stale === true,
    catalogGeneration: Math.max(0, Number(input.generation) || 0),
  }), 'utf8');
  return {
    buffer,
    bytes: buffer.byteLength,
    sessionCount: selected.length,
    shape,
  };
}

function buildRecentSessionCatalogVariantBundle(input = {}) {
  const variants = [];
  const limits = [...new Set((input.limits || [1, 50, 100, 200, 500])
    .map((limit) => normalizeRecentCatalogShape({ limit }).limit))];
  // The owner dimension of the key is emitted ONLY when this host actually holds a
  // row it does not own — then `|self` is a genuinely different answer and the hub can ask for it.
  // With no foreign row the all-variant IS the self answer, so no `|self` key exists (and the
  // lookup falls back), keeping every existing key byte-identical.
  // Fail OPEN: an empty lineage (identity not minted yet) cannot tell owned rows from copies, so no
  // `|self` variant is built and an owner=self request falls back to the all-variant. The hub's
  // merge still drops rows owned by its own lineage.
  const ownerLocalIds = Array.isArray(input.ownerLocalIds) && input.ownerLocalIds.length ? input.ownerLocalIds : null;
  const hasForeignRow = !!ownerLocalIds && (Array.isArray(input.sessions) ? input.sessions : [])
    .some((session) => {
      const owner = String(session?.ownerInstanceId || '').trim();
      return !!owner && !ownerLocalIds.includes(owner);
    });
  for (const limit of limits) {
    for (const stale of [false, true]) {
      const key = `${limit}|${stale ? 1 : 0}`;
      const response = buildRecentSessionCatalogResponse({
        ...input,
        query: { limit },
        stale,
        ownerFilter: '',
      });
      variants.push({ key: Buffer.from(key, 'utf8'), body: response.buffer });
    }
    if (!hasForeignRow) continue;
    for (const stale of [false, true]) {
      const key = `${limit}|${stale ? 1 : 0}|self`;
      const response = buildRecentSessionCatalogResponse({
        ...input,
        query: { limit },
        stale,
        ownerFilter: 'self',
      });
      variants.push({ key: Buffer.from(key, 'utf8'), body: response.buffer });
    }
  }
  const totalBytes = 6 + variants.reduce((sum, variant) => sum + 6 + variant.key.length + variant.body.length, 0);
  const bundle = Buffer.allocUnsafe(totalBytes);
  bundle.write('RCV1', 0, 4, 'ascii');
  bundle.writeUInt16BE(variants.length, 4);
  let offset = 6;
  for (const variant of variants) {
    bundle.writeUInt16BE(variant.key.length, offset);
    bundle.writeUInt32BE(variant.body.length, offset + 2);
    offset += 6;
    variant.key.copy(bundle, offset);
    offset += variant.key.length;
    variant.body.copy(bundle, offset);
    offset += variant.body.length;
  }
  return bundle;
}

function decodeRecentSessionCatalogVariantBundle(value) {
  const bundle = Buffer.isBuffer(value) ? value : Buffer.from(value || '');
  if (bundle.length < 6 || bundle.toString('ascii', 0, 4) !== 'RCV1') {
    throw new Error('invalid recent catalog variant bundle');
  }
  const count = bundle.readUInt16BE(4);
  const variants = new Map();
  let offset = 6;
  for (let index = 0; index < count; index += 1) {
    if (offset + 6 > bundle.length) throw new Error('truncated recent catalog variant header');
    const keyBytes = bundle.readUInt16BE(offset);
    const bodyBytes = bundle.readUInt32BE(offset + 2);
    offset += 6;
    if (offset + keyBytes + bodyBytes > bundle.length) throw new Error('truncated recent catalog variant body');
    const key = bundle.toString('utf8', offset, offset + keyBytes);
    offset += keyBytes;
    variants.set(key, bundle.subarray(offset, offset + bodyBytes));
    offset += bodyBytes;
  }
  if (offset !== bundle.length) throw new Error('unexpected recent catalog variant bundle trailer');
  return variants;
}

module.exports = {
  MAX_RECENT_CATALOG_LIMIT,
  activityMs,
  buildRecentSessionCatalogResponse,
  buildRecentSessionCatalogVariantBundle,
  decodeRecentSessionCatalogVariantBundle,
  normalizeRecentCatalogShape,
  selectRecentCatalogRows,
  snapshotRecentCatalogSessions,
};
