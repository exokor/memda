'use strict';

// macOS PPPC profile builder — turns a signed permission identity plus a set of permission row ids
// into an Apple configuration profile (XML plist) of payload type
// `com.apple.TCC.configuration-profile-policy` (Privacy Preferences Policy Control).
//
// An MDM server sends this XML to a Mac so Full Disk Access, Automation and Calendar grants are
// applied without a click. Pure and dependency-free (only `crypto`): no filesystem, no process, no
// clock — equal input yields byte-equal XML, so a re-push replaces the same profile instead of
// stacking a second one.
//
// A profile pins the CLIENT's signed identity (its designated requirement). An ad-hoc / unsigned
// binary (tier 3, or a `cdhash` requirement) gets a new identity on every rebuild, so its profile
// would silently stop matching; `buildPppcProfile` refuses it (`identity_unstable`) rather than
// emit a profile that works once.

const crypto = require('crypto');

// Permission row id → the TCC service it grants. Rows not listed here ('screen', 'notifications')
// have no PPPC service and are dropped silently.
const PPPC_ROW_SERVICES = Object.freeze({
  fda: { service: 'SystemPolicyAllFiles' },
  automation_messages: {
    service: 'AppleEvents',
    receiver: 'com.apple.MobileSMS',
    receiverRequirement: 'identifier "com.apple.MobileSMS" and anchor apple',
  },
  automation_calendar: {
    service: 'AppleEvents',
    receiver: 'com.apple.iCal',
    receiverRequirement: 'identifier "com.apple.iCal" and anchor apple',
  },
  automation_reminders: {
    service: 'AppleEvents',
    receiver: 'com.apple.reminders',
    receiverRequirement: 'identifier "com.apple.reminders" and anchor apple',
  },
  calendars: { service: 'Calendar' },
});

const PPPC_PAYLOAD_PREFIX = 'com.memda.pppc.';
// Fixed UUIDv5 namespace so a machine's profile UUID is stable across pushes.
const PPPC_UUID_NAMESPACE = '6f1c1e9a-8d0b-5d2e-9a57-4c1a2f3b7e10';
const MACHINE_SLUG_RE = /^[a-z0-9-]{1,63}$/;

// RFC 4122 v5 (SHA-1, name-based) UUID, formatted uppercase 8-4-4-4-12. Matches the agent's
// brain/deterministic-id.js vector, upper-cased because Apple profile UUIDs read uppercase.
function uuidv5(namespace, name) {
  const ns = Buffer.from(String(namespace).replace(/-/g, ''), 'hex');
  const hash = crypto.createHash('sha1')
    .update(ns)
    .update(Buffer.from(String(name), 'utf8'))
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50; // version nibble 5
  hash[8] = (hash[8] & 0x3f) | 0x80; // RFC 4122 variant 10xx
  const hex = hash.subarray(0, 16).toString('hex').toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// A machine id reduced to a profile-safe slug: lowercase, [a-z0-9-] only, runs collapsed, no
// leading/trailing '-', at most 63 chars. An id with no usable characters throws (a profile needs a
// tenant-stable name).
function machineSlug(machineId) {
  const slug = String(machineId == null ? '' : machineId)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 63)
    .replace(/^-+|-+$/g, '');
  if (!slug) throw new TypeError(`machineSlug: no slug characters in ${JSON.stringify(machineId)}`);
  return slug;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// A minimal XML plist serializer: dict keys sorted (ASCII), tab indentation, strings XML-escaped,
// booleans as <true/>/<false/>, integers as <integer>. No dependency, no dates — deterministic.
function serializePlistValue(value, depth) {
  const pad = '\t'.repeat(depth);
  const childPad = '\t'.repeat(depth + 1);
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}<array/>`;
    const items = value.map((item) => serializePlistValue(item, depth + 1)).join('\n');
    return `${pad}<array>\n${items}\n${pad}</array>`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    if (keys.length === 0) return `${pad}<dict/>`;
    const entries = keys
      .map((key) => `${childPad}<key>${escapeXml(key)}</key>\n${serializePlistValue(value[key], depth + 1)}`)
      .join('\n');
    return `${pad}<dict>\n${entries}\n${pad}</dict>`;
  }
  if (typeof value === 'boolean') return `${pad}<${value ? 'true' : 'false'}/>`;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new TypeError(`plist: non-integer number ${value}`);
    return `${pad}<integer>${value}</integer>`;
  }
  return `${pad}<string>${escapeXml(value == null ? '' : value)}</string>`;
}

function serializePlist(root) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    serializePlistValue(root, 0),
    '</plist>',
    '',
  ].join('\n');
}

// The identity check, in precedence order. Returns an error code or null.
function identityError(identity) {
  if (!identity || typeof identity !== 'object') return 'identity_invalid';
  if (identity.kind !== 'bundle' && identity.kind !== 'path') return 'identity_invalid';
  if (identity.kind === 'bundle') {
    if (typeof identity.clientId !== 'string' || !identity.clientId.includes('.')) return 'identity_invalid';
  } else if (typeof identity.path !== 'string' || !identity.path.startsWith('/')) {
    return 'identity_invalid';
  }
  const dr = identity.designatedRequirement;
  if (identity.tier === 3 || typeof dr !== 'string' || dr.trim() === '' || dr.includes('cdhash')) {
    return 'identity_unstable';
  }
  return null;
}

// One Apple TCC Identity dict for one row. AppleEvents rows carry the receiver keys.
function identityDict(identity, rowId, service) {
  const isAppleEvents = service.service === 'AppleEvents';
  const dict = {
    Identifier: identity.kind === 'bundle' ? identity.clientId : identity.path,
    IdentifierType: identity.kind === 'bundle' ? 'bundleID' : 'path',
    CodeRequirement: identity.designatedRequirement.trim(),
    StaticCode: false,
    Authorization: 'Allow',
    Comment: `Memda ${rowId}`,
  };
  if (isAppleEvents) {
    dict.AEReceiverIdentifier = service.receiver;
    dict.AEReceiverIdentifierType = 'bundleID';
    dict.AEReceiverCodeRequirement = service.receiverRequirement;
  }
  return dict;
}

/**
 * Build a `com.apple.TCC.configuration-profile-policy` configuration profile.
 *
 * @param {{ identity: object, rowIds: string[], machineSlug: string, displayName?: string }} input
 *   `machineSlug` is ALREADY a slug (`machineSlug()` output); a bad one throws rather than returning
 *   an error object, since it is a programming mistake, not bad machine data.
 * @returns {{ ok:true, xml:string, sha256:string, payloadIdentifier:string, rows:string[] }
 *         | { ok:false, error:'identity_invalid'|'identity_unstable'|'no_grantable_rows' }}
 */
function buildPppcProfile({ identity, rowIds, machineSlug: slug, displayName = 'Memda' } = {}) {
  if (typeof slug !== 'string' || !MACHINE_SLUG_RE.test(slug)) {
    throw new TypeError(`buildPppcProfile: machineSlug must match ${MACHINE_SLUG_RE}, got ${JSON.stringify(slug)}`);
  }
  const invalid = identityError(identity);
  if (invalid) return { ok: false, error: invalid };

  const kept = Array.isArray(rowIds)
    ? [...new Set(rowIds.filter((id) => Object.prototype.hasOwnProperty.call(PPPC_ROW_SERVICES, id)))].sort()
    : [];
  if (kept.length === 0) return { ok: false, error: 'no_grantable_rows' };

  const services = {};
  for (const rowId of kept) {
    const spec = PPPC_ROW_SERVICES[rowId];
    if (!services[spec.service]) services[spec.service] = [];
    services[spec.service].push(identityDict(identity, rowId, spec));
  }

  const payloadIdentifier = `${PPPC_PAYLOAD_PREFIX}${slug}`;
  const tccIdentifier = `${payloadIdentifier}.tcc`;
  const profile = {
    PayloadContent: [
      {
        PayloadDisplayName: 'Privacy Preferences Policy Control',
        PayloadIdentifier: tccIdentifier,
        PayloadType: 'com.apple.TCC.configuration-profile-policy',
        PayloadUUID: uuidv5(PPPC_UUID_NAMESPACE, tccIdentifier),
        PayloadVersion: 1,
        Services: services,
      },
    ],
    PayloadDisplayName: `${displayName} privacy access`,
    PayloadIdentifier: payloadIdentifier,
    PayloadRemovalDisallowed: false,
    PayloadScope: 'System',
    PayloadType: 'Configuration',
    PayloadUUID: uuidv5(PPPC_UUID_NAMESPACE, payloadIdentifier),
    PayloadVersion: 1,
  };

  const xml = serializePlist(profile);
  const sha256 = crypto.createHash('sha256').update(xml, 'utf8').digest('hex');
  return { ok: true, xml, sha256, payloadIdentifier, rows: kept };
}

module.exports = {
  PPPC_ROW_SERVICES,
  PPPC_PAYLOAD_PREFIX,
  PPPC_UUID_NAMESPACE,
  buildPppcProfile,
  machineSlug,
  uuidv5,
};
