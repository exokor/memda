'use strict';
const S = require('../state');



{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.before = __split_t.before; S.after = __split_t.after; }





S.brain = require('../../../brain.js');
{ const __split_t = require('../../../tests/helpers/temp-brain-db'); S.cloneDb = __split_t.cloneDb; }
{ const __split_t = require('../../../brain/knowledge-categories'); S.normalizeKnowledgeCategory = __split_t.normalizeKnowledgeCategory; S.VALID_CATEGORIES = __split_t.VALID_CATEGORIES; }
S.extractor = require('../../../extraction/knowledge-extractor');

S.testDir = undefined;