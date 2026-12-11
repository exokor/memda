'use strict';

// THE structure profile.
//
// The profile's IMPLEMENTATION moved whole to
// memory/writing-message-read.js — a cycle-free leaf the pack's whole-message read path can reach — so
// requiring this module no longer drags a brain-touching module into the import cycle. This file stays
// the public door and BINDS the two owner-row primitives the leaf itself cannot require
// (memory/owner-rows.js#pairSurfacePredicate, memory/voice-rows.js#resolveSelfDmChannel). Every caller
// here is unchanged and behaviour is identical.
//
// Structure is COMPUTED, never written. No greeting or closing word list, no style rule, no model.
// (memory/accept-support.js): the ONE Wilson bound and the ONE reported-precision round.

const { pairSurfacePredicate } = require('./owner-rows');
const { resolveSelfDmChannel } = require('./voice-rows');
const read = require('./writing-message-read');

// The two primitives memory/writing-message-read.js takes by caller injection (it reaches no cycle
// member, so it cannot require these modules itself).
const ownerRows = { surfacePredicate: pairSurfacePredicate, selfDmChannel: resolveSelfDmChannel };

/** The structure profile for one surface; `args.ownerRows` overrides the bound primitives. */
function structureProfile(args = {}) {
  return read.structureProfile({ ...args, ownerRows: args.ownerRows || ownerRows });
}

module.exports = {
  structureFeatures: read.structureFeatures,
  structureProfile,
  structureOn: read.structureOn,
  // The whole-message eval's `closer_match` needs the SAME short-line rule as the profile,
  // so both the normalizer and the word bound are exported here rather than copied into that module.
  normalizeForm: read.normalizeForm,
  STRUCTURE_LONG_PARAGRAPHS: read.STRUCTURE_LONG_PARAGRAPHS,
  STRUCTURE_LONG_WORDS: read.STRUCTURE_LONG_WORDS,
  STRUCTURE_FORM_WILSON_MIN: read.STRUCTURE_FORM_WILSON_MIN,
  STRUCTURE_MIN_ITEMS: read.STRUCTURE_MIN_ITEMS,
  STRUCTURE_SHORT_LINE_WORDS: read.STRUCTURE_SHORT_LINE_WORDS,
};
