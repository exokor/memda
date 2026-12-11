'use strict';

// The two `land` CLI line suffixes, moved verbatim out of bin/land.js when a fleet-sync merge put
// land.js past its file-size freeze. Pure; no I/O.

// The human line says which job an urgent bump is stopping, so a caller never has to read the
// job files to find out. It names the job the request was written on — the runner's `in_progress`
// job, which is the queue head — and nothing at all when `preempt` is not `'requested'`.
function preemptSuffix(preempt, targetId) {
  return preempt === 'requested' && targetId ? `; stopping job ${targetId}` : '';
}

// The preview as the `land status` row's suffix. A job with no preview (the
// overwhelmingly common case) prints exactly the row it printed before.
function conflictSuffix(preview) {
  const paths = preview && Array.isArray(preview.paths) ? preview.paths : [];
  return paths.length ? `  will conflict: ${paths.join(', ')}` : '';
}

module.exports = { preemptSuffix, conflictSuffix };
