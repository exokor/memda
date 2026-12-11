'use strict';

// A non-test source file that spells the keychain flag literal itself instead of using the shared
// constant. The lint must reject it.
const KEYCHAIN_FLAG = '--use-mock-keychain';

module.exports = { KEYCHAIN_FLAG };
