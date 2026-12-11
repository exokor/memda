'use strict';

// The VM keeps its existing strict mocks; only the canonical read-only layout
// modules added to the real rendering helper are supplied by this adapter.
const roots = require('@memda/shared/repo-root');
const layout = require('../../../../tools/lib-repo-layout');

function withCanonicalLayout(fallback) {
  return name => {
    if (name === '../../../../shared/repo-root' || name === '@memda/shared/repo-root') return roots;
    if (name === '../../../../bin/lib-repo-layout' || name === '../../../../../tools/lib-repo-layout') return layout;
    return fallback(name);
  };
}

// The VM owns these maps and options; retain their live object identities at every birth lookup.
function createVmProcessStart({ onBirth, spawned, leaderExitAfterBirthLookup, leaderLookups, births, groups, leaderExitDropsGroup }) {
  return (pid) => {
    onBirth?.({ pid, child: spawned.find(row => row.pid === Number(pid))?.child });
    const group = Number(pid);
    if (leaderExitAfterBirthLookup !== null) {
      // The recorded leader exits mid-cleanup. The n-th birth lookup for a pid is the
      // first one that no longer verifies it (lookup 1 is _cleanupRecordedProcess's SIGTERM
      // authorization, lookup 2 its SIGKILL one); the pid's group is dropped at the same instant --
      // the kernel reports nothing left in it -- unless the sample is modelling a group that outlives
      // its leader (`leaderExitDropsGroup: false`).
      const lookups = (leaderLookups.get(group) || 0) + 1;
      leaderLookups.set(group, lookups);
      if (lookups >= leaderExitAfterBirthLookup) {
        births.delete(group);
        if (leaderExitDropsGroup) groups.delete(group);
      }
    }
    return births.get(group) || null;
  };
}

module.exports = { withCanonicalLayout, createVmProcessStart };
