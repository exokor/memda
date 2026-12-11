'use strict';

// Shared leaf: capture the caller's history-reader bootstrap context exactly ONCE.
//
// WHY: the read pool, its per-worker handle, the bulk-read service client and the
// bulk-read child process all need the SAME bootstrap identity so an off-thread read can
// be attributed to the server boot that asked for it. The value is pure consistency
// metadata (the server boot UUID) -- never a credential. Every consumer captures it by
// identity from its own constructor/argv and never re-reads caller-mutable options or a
// request payload, so a later caller mutation (or a forged payload field) cannot move it.
//
// CONTRACT (pinned by packages/ctm/tests-integration/read-pool.test.js):
//   - an own data descriptor named `serverBootId` whose value is a primitive lowercase
//     UUID string yields a FRESH `Object.freeze({ serverBootId })` with exactly that one
//     field (enumerability is irrelevant; the descriptor must be a data descriptor);
//   - everything else (missing, non-object, array, inherited-only, accessor, wrong shape,
//     or a proxy that throws / has been revoked) yields null;
//   - no traversal of any other field, no getter invocation, no coercion, no mutation or
//     freezing of the caller's object, no I/O, no dependencies, no new identity.
const HISTORY_READER_BOOT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function captureHistoryReaderContext(value) {
  if (typeof value !== 'object' || value === null) return null;
  let descriptor;
  try {
    // Shape/descriptor inspection only. An array is not a context, and
    // getOwnPropertyDescriptor is the one step that can throw for proxy input (revoked or
    // a throwing `getOwnPropertyDescriptor`/`IsArray` trap) -- neither is authority.
    if (Array.isArray(value)) return null;
    descriptor = Object.getOwnPropertyDescriptor(value, 'serverBootId');
  } catch {
    // expected: an unreadable proxy simply carries no authority; callers keep working.
    return null;
  }
  // An absent, inherited or accessor property has no data value, and the descriptor is
  // never turned into a read -- a getter/setter is never invoked.
  if (!descriptor || !('value' in descriptor)) return null;
  const serverBootId = descriptor.value;
  if (typeof serverBootId !== 'string' || !HISTORY_READER_BOOT_ID_PATTERN.test(serverBootId)) return null;
  return Object.freeze({ serverBootId });
}

module.exports = { captureHistoryReaderContext };
