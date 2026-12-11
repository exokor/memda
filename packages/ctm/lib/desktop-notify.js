'use strict';

// The one best-effort macOS desktop notification:
// moved VERBATIM out of
// lib/memda-repair.js:722-729 so Memda's repair manager and the fseventsd health monitor share a
// single implementation instead of owning a copy each.
//
// It is deliberately silent about failure: a missing osascript, a denied notification permission or
// a non-darwin host must never block or fail the caller — an alert that cannot be shown is still not
// a reason to break the watchdog tick that produced it. It spawns `osascript` and nothing else, and
// the injected `execFileImpl` is the seam CTM's own tests use (memda-repair's `execFileImpl` option
// is threaded in through the caller).

const { execFile } = require('node:child_process');
// The platform seam's capability table is the one source for "does this host have a
// desktop notification"; the local platform test is replaced by it (darwin only).
const { platformCapabilities } = require('@memda/shared/platform/capabilities.js');
// Pure, so it
// never reorders or drops anything by itself — this module decides the ORDER of the local fan-out.
const { ownerRouteTargets } = require('./owner-route');

function notifyDesktop(title, body, options = {}) {
  const {
    execFileImpl = execFile,
    platform = process.platform,
    capabilities = platformCapabilities,
    presenceView = null,
    machine = '',
  } = options;
  if (!capabilities({ platform }).desktopNotify) return;
  // Presence only ORDERS this host's local notice, it never gates it — if the
  // owner is active on ANOTHER machine, this host still shows its own notification (never only).
  // `ownerRouteTargets` marks the local target `first:true` when the owner is here; the fan-out below
  // is unconditional, so exactly one osascript call is made either way.
  const targets = ownerRouteTargets({
    kind: options.kind || 'notification',
    severity: options.severity || 'normal',
    presenceView,
    currentTargets: [{ machine, surfaceId: null, channel: 'desktop', first: false, reason: 'local-desktop' }],
  });
  const esc = (s) => String(s || '').replace(/["\\]/g, '\\$&').slice(0, 200);
  const script = `display notification "${esc(body)}" with title "${esc(title)}"`;
  for (const target of targets) {
    if (target.channel !== 'desktop') continue;
    try {
      execFileImpl('osascript', ['-e', script], { timeout: 3000 }, () => {});
    } catch { /* expected: best-effort OS notification via osascript; a failure here must never block or fail the caller */ }
  }
}

module.exports = { notifyDesktop };
