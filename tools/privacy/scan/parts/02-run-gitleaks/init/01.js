'use strict';
const S = require('../state');
const prunGitleaks = require('../parts/01-run-gitleaks');
const stagedPublic = require('../parts/02-staged-public');


S.S = require('../../../state');
S.gitleaksBinary = require('../../01-gitleaks-binary');
// The added-lines mask (moved out of the export's sync module -- the engine needs it now).
S.addedLines = require('../../../../added-lines');








// The reason a whole-tree source that read no file at all carries on every applicable check
// (isWholeTreeSource): "0 files read" is a run that could not see its source, never a clean scan.

// The reason a `privacy.destinationAllow` finding carries (never a severity, never a waiver): a
// reader can tell the two suppressions apart, and only a waiver has a `waiverEntry`.
;
S.__module.exports.runGitleaks = prunGitleaks.runGitleaks;
S.__module.exports.severityFor = prunGitleaks.severityFor;
S.__module.exports.adaptFinding = prunGitleaks.adaptFinding;
S.__module.exports.renderFinding = prunGitleaks.renderFinding;
S.__module.exports.walkTree = prunGitleaks.walkTree;
S.__module.exports.readTreeFile = prunGitleaks.readTreeFile;
S.__module.exports.blobReadFailure = prunGitleaks.blobReadFailure;
S.__module.exports.readBlobs = prunGitleaks.readBlobs;
S.__module.exports.gitPublicPolicyText = prunGitleaks.gitPublicPolicyText;
S.__module.exports.stagedPublicPolicyText = stagedPublic.stagedPublicPolicyText;
S.__module.exports.withSourcePublicPolicy = stagedPublic.withSourcePublicPolicy;
S.__module.exports.stagedEntries = stagedPublic.stagedEntries;
S.__module.exports.indexModes = stagedPublic.indexModes;
S.__module.exports.safeErrorCode = stagedPublic.safeErrorCode;
S.__module.exports.workingTreeEntries = stagedPublic.workingTreeEntries;
S.__module.exports.commitRecords = stagedPublic.commitRecords;
S.__module.exports.historyObjects = stagedPublic.historyObjects;
S.__module.exports.historyLocator = stagedPublic.historyLocator;
S.__module.exports.gitTreeObject = stagedPublic.gitTreeObject;
S.__module.exports.compareTreeEntries = stagedPublic.compareTreeEntries;
S.__module.exports.computeTreeHash = stagedPublic.computeTreeHash;
S.__module.exports.buildPrivateIndex = stagedPublic.buildPrivateIndex;
S.__module.exports.routingFor = stagedPublic.routingFor;
S.__module.exports.resolveChecks = stagedPublic.resolveChecks;
S.__module.exports.appliesToPath = stagedPublic.appliesToPath;
S.__module.exports.sourceOrigin = stagedPublic.sourceOrigin;
S.__module.exports.emptyTermClass = stagedPublic.emptyTermClass;
S.__module.exports.countScannedFiles = stagedPublic.countScannedFiles;
S.__module.exports.isWholeTreeSource = stagedPublic.isWholeTreeSource;
S.__module.exports.materializeFiles = stagedPublic.materializeFiles;
S.__module.exports.policyInputExcluder = stagedPublic.policyInputExcluder;
S.__module.exports.readSource = stagedPublic.readSource;
S.__module.exports.maskSourceFiles = stagedPublic.maskSourceFiles;
S.__module.exports.addedLinesDiff = stagedPublic.addedLinesDiff;
S.__module.exports.untrackedPaths = stagedPublic.untrackedPaths;
S.__module.exports.runMainPass = stagedPublic.runMainPass;
S.__module.exports.runStringsPass = stagedPublic.runStringsPass;
S.__module.exports.runCommitsPass = stagedPublic.runCommitsPass;
S.__module.exports.scanFile = stagedPublic.scanFile;
S.__module.exports.bindingProblems = stagedPublic.bindingProblems;
S.__module.exports.mergeDuplicates = stagedPublic.mergeDuplicates;
S.__module.exports.a4EntryAliases = stagedPublic.a4EntryAliases;
S.__module.exports.mapDestinationPath = stagedPublic.mapDestinationPath;
S.__module.exports.destinationAllowEntry = stagedPublic.destinationAllowEntry;
S.__module.exports.finalize = stagedPublic.finalize;
S.__module.exports.scan = stagedPublic.scan;