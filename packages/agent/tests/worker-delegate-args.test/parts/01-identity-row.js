'use strict';
const S = require('../state');



// identity_id/chosen.reason/offers pass
// through onto the ok:true result when the resolver's identity tier fired.
function identityRow(o) {
  return Object.assign({
    status: 'grammar', kind: 'model', region: '', variant: '', revision: '',
    source: 'live', verification_status: 'verified',
  }, o);
}

function codexRow(route, extra = {}) {
  return { route, model: 'first', models: ['m1', 'm2', 'm3', 'm4'], agents: ['codex'], ...extra };
}

function serializedLaunch(launch) {
  return JSON.stringify(S.nativeLaunchConstraints(launch));
}
exports.identityRow = identityRow;
exports.codexRow = codexRow;
exports.serializedLaunch = serializedLaunch;
