'use strict';

// Synthetic placeholders for tests, fixtures, docs and examples. Every value here is OBVIOUSLY
// fake and carries a synthetic marker, so a test that reads a "real-looking" value from this module
// can never reproduce a real person, place, employer, project, address or figure. The real-life and
// person-name lints recognise this vocabulary (`Person`/`Placeholder`/`Example`/`Exampleville`/...),
// so a fixture built from these helpers passes them by construction.
//
// This module is intentionally tiny and dependency-free; it is the ONE place a test should reach for
// a fake person/place/org/project/contact/figure.

const SYNTHETIC_MARKER = 'synthetic';

/** `Person<n> Example` (e.g. `Person1 Example`). */
function person(n) {
  return `Person${n} Example`;
}

/** `Exampleville` (n=0), `Sampletown` (n=1), else `Placeholder City <n>`. */
function place(n) {
  if (n === 0) return 'Exampleville';
  if (n === 1) return 'Sampletown';
  return `Placeholder City ${n}`;
}

/** `Examplecorp<n|''>`. */
function org(n) {
  return `Examplecorp${n || ''}`;
}

/** `Project Placeholder <n>`. */
function project(n) {
  return `Project Placeholder ${n}`;
}

/** `person<n>@example.com`. */
function email(n) {
  return `person${n}@example.com`;
}

/** `+1-555-01<nn>` with n taken modulo 100. */
function phone(n) {
  return `+1-555-01${String(n % 100).padStart(2, '0')}`;
}

/** `192.0.2.<1..254>` from the TEST-NET-1 documentation block. */
function ipv4(n) {
  return `192.0.2.${(n % 254) + 1}`;
}

/** `<n> example-units` -- a synthetic figure, never a real amount. */
function money(n) {
  return `${n} example-units`;
}

module.exports = {
  SYNTHETIC_MARKER, person, place, org, project, email, phone, ipv4, money,
};
