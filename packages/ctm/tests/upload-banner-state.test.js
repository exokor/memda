'use strict';

// upload-banner-state.js — the "Uploads degraded" banner decision table
//
// Contracts pinned here:
//   * a dismissal is per EPISODE (episodeKey "<episodeId>:<severity>"): the dismissed run stays
//     hidden, a NEW run (new episodeId) re-shows, an ESCALATION (info -> warning -> error) re-shows;
//   * a healthy status clears the stored dismissal (so the next episode is not silently suppressed);
//   * ONE or TWO failed polls keep whatever is on screen ('keep'); THREE consecutive failures
//     (>= 45 s at the 15 s cadence) hide it — a failed poll never clears the dismissal;
//   * the five copy branches (canary / host stall / info / error / warning) keep their wording, and
//     `severity` still falls back to 'warning' for a legacy server that omits the tier.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { decide, FAILED_POLL_LIMIT, KEEP } = require('../public/js/upload-banner-state');

function degradedStatus(overrides) {
  return Object.assign({
    degraded: true,
    severity: 'warning',
    episodeId: 1000,
    episodeKey: '1000:warning',
    degradedReasons: ['upload-p95'],
    canary: { state: 'ok' },
  }, overrides);
}

test('failed poll: 1 and 2 in a row keep the DOM as is, 3 hide it', () => {
  assert.equal(FAILED_POLL_LIMIT, 3);
  assert.equal(decide({ status: null, dismissedKey: '', consecutiveFailures: 0 }).show, KEEP);
  assert.equal(decide({ status: null, dismissedKey: '', consecutiveFailures: 1 }).show, KEEP);
  assert.equal(decide({ status: null, dismissedKey: '', consecutiveFailures: 2 }).show, KEEP);
  assert.equal(decide({ status: null, dismissedKey: '', consecutiveFailures: 3 }).show, false);
  assert.equal(decide({ status: null, dismissedKey: '', consecutiveFailures: 9 }).show, false);
  // An omitted failure count is the first failure, not the third.
  assert.equal(decide({ status: null, dismissedKey: '' }).show, KEEP);
});

test('failed poll never clears the stored dismissal and reports no copy', () => {
  for (const consecutiveFailures of [1, 3]) {
    const decision = decide({ status: null, dismissedKey: '1000:warning', consecutiveFailures });
    assert.equal(decision.clearDismissed, false);
    assert.equal(decision.severity, '');
    assert.equal(decision.title, '');
    assert.equal(decision.message, '');
    assert.equal(decision.episodeKey, '');
  }
});

test('a body that is not a status object counts as a failed poll', () => {
  assert.equal(decide({ status: 'ok', consecutiveFailures: 1 }).show, KEEP);
  assert.equal(decide({ status: 'ok', consecutiveFailures: 3 }).show, false);
});

test('healthy status hides the banner and clears the stored dismissal', () => {
  const decision = decide({ status: { degraded: false, severity: '' }, dismissedKey: '1000:warning', consecutiveFailures: 0 });
  assert.deepEqual(decision, {
    show: false, severity: '', title: '', message: '', episodeKey: '', clearDismissed: true,
  });
});

test('dismissed episode stays hidden (same episodeKey)', () => {
  const decision = decide({ status: degradedStatus(), dismissedKey: '1000:warning', consecutiveFailures: 0 });
  assert.equal(decision.show, false);
  assert.equal(decision.clearDismissed, false);
  assert.equal(decision.episodeKey, '1000:warning');
  assert.equal(decision.severity, 'warning');
});

test('a new episodeId re-shows the banner', () => {
  const decision = decide({
    status: degradedStatus({ episodeId: 2000, episodeKey: '2000:warning' }),
    dismissedKey: '1000:warning',
    consecutiveFailures: 0,
  });
  assert.equal(decision.show, true);
  assert.equal(decision.episodeKey, '2000:warning');
  assert.equal(decision.severity, 'warning');
});

test('an escalation info -> warning re-shows the banner (same episodeId, new key)', () => {
  const decision = decide({
    status: degradedStatus({ severity: 'warning', episodeKey: '1000:warning', degradedReasons: ['upload-p95'] }),
    dismissedKey: '1000:info',
    consecutiveFailures: 0,
  });
  assert.equal(decision.show, true);
  assert.equal(decision.episodeKey, '1000:warning');
  assert.equal(decision.severity, 'warning');
  // ...and the reverse (warning -> error) too.
  const escalated = decide({
    status: degradedStatus({ severity: 'error', episodeKey: '1000:error', degradedReasons: ['upload-p95'], failureCount: 2 }),
    dismissedKey: '1000:warning',
    consecutiveFailures: 0,
  });
  assert.equal(escalated.show, true);
  assert.equal(escalated.severity, 'error');
});

test('no dismissed key means "show" (nothing suppressed)', () => {
  assert.equal(decide({ status: degradedStatus(), dismissedKey: null, consecutiveFailures: 0 }).show, true);
  assert.equal(decide({ status: degradedStatus(), dismissedKey: '', consecutiveFailures: 0 }).show, true);
});

test('copy branch: warning (upload-p95)', () => {
  const decision = decide({ status: degradedStatus(), dismissedKey: '', consecutiveFailures: 0 });
  assert.equal(decision.title, 'Uploads degraded');
  assert.equal(decision.message, 'Image uploads are slower or less reliable than expected.');
});

test('copy branch: error (real upload failures)', () => {
  const decision = decide({
    status: degradedStatus({ severity: 'error', episodeKey: '1000:error', degradedReasons: ['upload-p95'], failureCount: 1 }),
    dismissedKey: '',
    consecutiveFailures: 0,
  });
  assert.equal(decision.severity, 'error');
  assert.equal(decision.title, 'Uploads degraded');
  assert.equal(decision.message, 'Recent image uploads failed. Retry or check diagnostics.');
});

test('copy branch: canary failing names the code, with a fallback code', () => {
  const named = decide({
    status: degradedStatus({ severity: 'error', episodeKey: '1000:error', canary: { state: 'failing', code: 'ENOENT' } }),
    dismissedKey: '',
    consecutiveFailures: 0,
  });
  assert.equal(named.title, 'Uploads degraded');
  assert.equal(named.message, 'Image upload self-check failed (ENOENT). Uploads may fail until the service recovers.');
  const fallback = decide({
    status: degradedStatus({ severity: 'error', episodeKey: '1000:error', canary: { state: 'failing' } }),
    dismissedKey: '',
    consecutiveFailures: 0,
  });
  assert.equal(fallback.message, 'Image upload self-check failed (CTM_IMAGE_CANARY_FAILED). Uploads may fail until the service recovers.');
});

test('copy branch: info without a host stall is the calm indexing copy', () => {
  const decision = decide({
    status: degradedStatus({ severity: 'info', episodeKey: '1000:info', degradedReasons: ['journal-lag'] }),
    dismissedKey: '',
    consecutiveFailures: 0,
  });
  assert.equal(decision.severity, 'info');
  assert.equal(decision.title, 'Image indexing catching up');
  assert.equal(decision.message, 'The system is busy; image indexing is catching up. Uploads are working normally.');
});

test('copy branch: host-stall info is "Mac is busy", counted and timespanned', () => {
  const plural = decide({
    status: degradedStatus({
      severity: 'info',
      episodeKey: '1000:info',
      degradedReasons: ['host-stall'],
      hostStall: { samples: 3, maxMs: 2500, signal: 'write' },
    }),
    dismissedKey: '',
    consecutiveFailures: 0,
  });
  assert.equal(plural.title, 'Mac is busy');
  assert.equal(plural.message, '3 image uploads were delayed by up to 2.5 s by a host stall and succeeded.');
  const singular = decide({
    status: degradedStatus({
      severity: 'info',
      episodeKey: '1000:info',
      degradedReasons: ['host-stall'],
      hostStall: { samples: 1, maxMs: 3186 },
    }),
    dismissedKey: '',
    consecutiveFailures: 0,
  });
  assert.equal(singular.message, '1 image upload was delayed by up to 3.2 s by a host stall and succeeded.');
});

test('a canary failure outranks the host-stall copy', () => {
  const decision = decide({
    status: degradedStatus({
      severity: 'error',
      episodeKey: '1000:error',
      degradedReasons: ['host-stall'],
      hostStall: { samples: 2, maxMs: 2500 },
      canary: { state: 'failing', code: 'EACCES' },
    }),
    dismissedKey: '',
    consecutiveFailures: 0,
  });
  assert.equal(decision.title, 'Uploads degraded');
  assert.equal(decision.message, 'Image upload self-check failed (EACCES). Uploads may fail until the service recovers.');
});

test('severity falls back to warning when the server omits the tier', () => {
  const decision = decide({
    status: degradedStatus({ severity: undefined, episodeKey: '' }),
    dismissedKey: '',
    consecutiveFailures: 0,
  });
  assert.equal(decision.show, true);
  assert.equal(decision.severity, 'warning');
  assert.equal(decision.title, 'Uploads degraded');
  assert.equal(decision.message, 'Image uploads are slower or less reliable than expected.');
});

test('episodeKey falls back to "<episodeId>:<severity>" when the server omits it', () => {
  const decision = decide({
    status: degradedStatus({ episodeKey: undefined }),
    dismissedKey: '1000:warning',
    consecutiveFailures: 0,
  });
  assert.equal(decision.show, false);
  assert.equal(decision.episodeKey, '1000:warning');
  // No id at all -> nothing to key a dismissal on, so the banner shows (never permanently hidden).
  const unkeyed = decide({
    status: degradedStatus({ episodeKey: undefined, episodeId: undefined }),
    dismissedKey: '1000:warning',
    consecutiveFailures: 0,
  });
  assert.equal(unkeyed.show, true);
  assert.equal(unkeyed.episodeKey, '');
});

// --- index.html wiring (the DOM half) -------------------------------------------
// The decision table above is only half the contract: the page must actually expose the ×, route
// it to the module's key, and re-decide on a cross-tab storage event without a new fetch.
test('index.html wires the dismiss button, the episode key, and the cross-tab listener', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(
    html.includes('<script src="js/upload-banner-state.js?v=__CTM_ASSET_EPOCH__"></script>'),
    'the pure module must be loaded',
  );
  assert.ok(
    html.includes('id="upload-degraded-dismiss" type="button" onclick="dismissUploadDegraded()"')
      && html.includes('aria-label="Dismiss upload notice"'),
    'the banner needs its dismiss button',
  );
  assert.ok(html.includes('function dismissUploadDegraded()'), 'dismissUploadDegraded must be defined');
  assert.ok(
    html.includes("localStorage.setItem(_UPLOAD_BANNER_DISMISS_LS, _uploadBannerCurrentEpisodeKey)"),
    '× stores the current episode key',
  );
  assert.ok(
    html.includes("const _UPLOAD_BANNER_DISMISS_LS = 'ctm.uploadDegradedDismissedEpisode';"),
    'the storage key is ctm.uploadDegradedDismissedEpisode',
  );
  assert.ok(html.includes('CTMUploadBanner.decide('), 'the poll must use the module decision');
  assert.ok(html.includes('consecutiveFailures: _uploadBannerFailures'), 'failed polls are counted');
  assert.ok(
    /window\.addEventListener\('storage', \(event\) => \{[\s\S]{0,220}?_UPLOAD_BANNER_DISMISS_LS[\s\S]{0,120}?applyUploadBannerDecision\(_uploadBannerStatus\);/.test(html),
    'a storage event re-decides against the last status (no new fetch)',
  );
});
