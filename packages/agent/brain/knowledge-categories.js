'use strict';

// Single source of truth for the knowledge.category contract. Lives in its own
// dependency-free module so brain.js (insertKnowledge) and the extractor can
// both import it without a require cycle (the extractor pulls in llm/*).
const VALID_CATEGORIES = ['technical', 'preference', 'relationship', 'work', 'personal', 'world', 'decision'];

// Legacy writers used free-form names. Map them onto the contract.
function normalizeKnowledgeCategory(name) {
  if (VALID_CATEGORIES.includes(name)) return name;
  if (name === 'rule') return 'preference';
  return 'work';
}

// Extraction input contract: only these sources are read for durable facts about
// people and the owner's world, and these memory types never are (the owner's coding-agent transcripts,
// skill output, and indexed project/reference files describe tool activity, not the owner).
// claude-memory is not listed: its feedback/user notes produce knowledge directly (no LLM), the rest is not about the owner.
const KNOWLEDGE_SOURCES = ['slack', 'imessage', 'email', 'calendar', 'memda-chat', 'codex-memory'];
const EXCLUDED_MEMORY_TYPES = ['observed', 'coding_journal', 'exchange', 'project', 'reference'];

// SQL for "this memory may be extracted"; params follow the placeholders in order.
const _qs = (list) => list.map(() => '?').join(',');
const EXTRACTABLE_PREDICATE = `source IN (${_qs(KNOWLEDGE_SOURCES)}) AND (memory_type IS NULL OR memory_type NOT IN (${_qs(EXCLUDED_MEMORY_TYPES)}))`;
const EXTRACTABLE_PARAMS = [...KNOWLEDGE_SOURCES, ...EXCLUDED_MEMORY_TYPES];

module.exports = { VALID_CATEGORIES, normalizeKnowledgeCategory, KNOWLEDGE_SOURCES, EXCLUDED_MEMORY_TYPES, EXTRACTABLE_PREDICATE, EXTRACTABLE_PARAMS };
