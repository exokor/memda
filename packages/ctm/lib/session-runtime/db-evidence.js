'use strict';

const { migrateToV19 } = require('../migrations/v19-session-runtime-shadow-evidence');
const { migrateToV20 } = require('../migrations/v20-session-runtime-authority-evidence');
const { runSessionRuntimeAuthorityOperation } = require('./authority-evidence-store');
const { runSessionRuntimeShadowOperation } = require('./shadow-evidence-store');

function migrateShadow(options) {
  return migrateToV19(options);
}

function migrateAuthority(options) {
  return migrateToV20(options);
}

function appendShadow(db, observation) {
  return runSessionRuntimeShadowOperation(db, 'append', { observation });
}

function appendAuthority(db, observation) {
  return runSessionRuntimeAuthorityOperation(db, 'append', { observation });
}

module.exports = { appendAuthority, appendShadow, migrateAuthority, migrateShadow };
