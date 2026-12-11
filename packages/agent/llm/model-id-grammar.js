'use strict';

// Model-identity grammar library.
//
// Pure, no DB, no I/O. Given a raw registry model_id (and the connector's
// provider type) this returns a normalised parse: an identity
// (maker/family-version[-tier]) plus the non-identity attributes that live
// on the map row (variant, revision, region, packaging, alias target).
//
// One grammar per connector shape (see GRAMMARS below), tried in order:
// shape-detected grammars first (a Vertex `@YYYYMMDD` id parses as Vertex
// even when the row's provider type is 'anthropic' — Vertex borrows
// Anthropic's dateless default ids), then the provider type's own grammar,
// then the generic fallback. Confidence is a property of which rule fired,
// never a guess: 1.0 for a grammar that fully consumed the id, 0.6 for the
// Modal free-form heuristic (always verified downstream, never trusted
// higher), 0.5 for the generic fallback.

const TIER_WORDS = new Set([
  'flash', 'turbo', 'mini', 'nano', 'lite', 'pro', 'max', 'air', 'instruct',
  'thinking', 'chat', 'codex', 'vision', 'coder', 'preview', 'exp',
]);

const VARIANT_WORD_RE = /^(fp8|fp16|bf16|int4|int8|awq|gptq|nvfp4|mxfp4|fp4|q\d[a-z0-9_]*|mlx|gguf|free|batch|nitro|floor|exacto)$/i;

// size tokens (70b, a3b) stay part of the family.
const SIZE_TOKEN_RE = /^(?:\d+(?:\.\d+)?b|a\d+b)$/i;

// Six observed vendor date-suffix shapes.
const DATE_FORMS = [
  /^\d{8}$/, // YYYYMMDD
  /^\d{4}-\d{2}-\d{2}$/, // YYYY-MM-DD
  /^\d{4}_\d{2}_\d{2}$/, // YYYY_MM_DD
  /^\d{2}-\d{2}-\d{4}$/, // MM-DD-YYYY
  /^\d{4}\.\d{2}\.\d{2}$/, // YYYY.MM.DD
  /^\d{6}$/, // YYMMDD
];

function isDate(value) {
  const s = String(value || '');
  return DATE_FORMS.some((re) => re.test(s));
}

// glm-5p2 -> glm-5.2 ; qwen3p8 -> qwen3.8 ; 0p6b -> 0.6b (fireworks sizes)
function pToDot(value) {
  return String(value || '').replace(/(\d)p(\d)/gi, '$1.$2');
}

// Makers are data: the slugs, aliases, family prefixes and series
// tokens live in packages/agent/data/model-makers.json, loaded and validated at require
// time by ./model-makers. Nothing below names a maker.
const { loadMakers, normalizeKey } = require('./model-makers');

const MAKERS = loadMakers();

// Single-vendor DIRECT connector types (never a multi-tenant gateway/catalog):
// the type itself names the maker at confidence 1.0. The map comes from each
// maker's direct_provider_types. Ollama is direct but not single-vendor (any
// local model can be pulled under any owner) so it is not listed there: its
// grammar returns no maker and the shared second stage finds one from the name.
function directMaker(providerType) {
  return MAKERS.directTypes.get(String(providerType || '').toLowerCase()) || null;
}

// Canonical slug for a known maker or alias (connector-namespace tokens:
// bedrock 'anthropic.', openrouter 'mistralai/', path-owner 'deepseek-ai/', ...)
// and null otherwise (an unknown org segment, or a host, is never a maker).
function makerAlias(token) {
  return MAKERS.aliasIndex.get(normalizeKey(token)) || null;
}

// Normalises a free-form maker string from an LLM verdict ('Stability AI',
// 'nous-research', 'Meta-Llama') to a maker slug: lower-kebab; empties ->
// null; a slug or alias hit; else one trailing -(ai|labs|inc|research) stripped
// and retried; else the stripped key when it is at least 3 characters.
function normalizeMakerHint(value) {
  const key = normalizeKey(value);
  if (!key || key === 'unknown' || key === 'null' || key === 'none') return null;
  const known = MAKERS.aliasIndex.get(key);
  if (known) return known;
  const stripped = key.replace(/-(ai|labs|inc|research)$/, '');
  const strippedKnown = MAKERS.aliasIndex.get(stripped);
  if (strippedKnown) return strippedKnown;
  return stripped.length >= 3 ? stripped : key;
}

// A family prefix matches at the START of the name and must end at a token
// boundary: the name ends there, or the next character is not a letter (a
// digit -- 'llama3.1', 'qwen3', 'glm5.2', 'phi4' -- or a separator). So 'phi'
// matches 'phi-3-vision' and 'phi4' but never 'phillip-x', and 'yi' never
// matches 'yield-x'.
function startsAtBoundary(name, prefix) {
  if (!name.startsWith(prefix)) return false;
  const next = name.charAt(prefix.length);
  return !next || !/[a-z]/.test(next);
}

// Name -> maker when the grammar itself carries no maker: (1) a series
// token anywhere in the name (a fine-tune series such as 'capybara' or
// 'hermes': the maker of a fine-tune is the organisation that released it),
// (2) a family prefix (or family pattern) at the start of the name, (3) null.
// The x0.8 confidence penalty is skipped for a hit here: it is deterministic,
// 0.95 (see parseModelId).
function makerFromName(nameLower, tokens) {
  const toks = tokens || String(nameLower || '').split(/[-_]/).filter(Boolean);
  for (const tok of toks) {
    const series = MAKERS.seriesIndex.get(tok);
    if (series) return series;
  }
  const lower = String(nameLower || '');
  const joined = toks.join('-');
  for (const { prefix, slug } of MAKERS.familyPrefixes) {
    if (startsAtBoundary(lower, prefix) || startsAtBoundary(joined, prefix)) return slug;
  }
  for (const { re, slug } of MAKERS.familyPatterns) {
    if (re.test(lower) || re.test(toks[0] || '')) return slug;
  }
  return null;
}

// Modal ids are team/deployment free-form strings the grammar cannot fully
// interpret. Best-effort substring search for a known family token; always
// parsed at confidence 0.6 (never higher) regardless of what this finds —
// every Modal row carries confidence <= 0.6.
// The searchable family words are each maker's modal_search_tokens in the
// makers file; the maker of a hit is whatever the file says. Only
// families whose deployment names fuse a version onto the word are listed: a
// family the fold below cannot version (deepseek-v4, minimax-m2.5) is left to
// the opaque-name path, which keeps the whole name.
const MODAL_FAMILY_TOKEN_RE = new RegExp(`^(${MAKERS.modalSearchTokens.join('|')})(\\d.*)?$`, 'i');

// A token folded into the Modal name after the family token: a numeric minor
// version, or a 'k'-series version ('k2.6') the moonshot direct grammar keeps
// in the family (so kimi-k3 and NV-Eng-Kimi-k2.6 agree with moonshot's own ids).
const MODAL_FOLD_VERSION_RE = /^(?:k)?\d+(?:\.\d+)?$/;

// Best-effort substring search over the whole (`-`/`_`-split) token list for
// a known family token possibly fused with its version (e.g. 'qwen35',
// 'glm5p2'), then greedily folds in immediately-following tokens the shared
// second stage (classifyName) itself would recognise as part of THIS
// identity: a numeric minor-version token, a variant word, or a TIER word.
// Reusing TIER_WORDS/VARIANT_WORD_RE
// here (the shared stage's own recognition sets) rather than a parallel ad
// hoc rule is the point: 'glm-5-3-flash' must keep its 'flash' tier and
// stay a DIFFERENT identity from 'glm-5-3', exactly as classifyName already
// treats a tier word for every non-Modal grammar.
function modalHeuristic(id) {
  const tokens = pToDot(String(id || '').toLowerCase()).split(/[-_]/).filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const m = MODAL_FAMILY_TOKEN_RE.exec(tokens[i]);
    if (!m) continue;
    const family = m[1].toLowerCase();
    const maker = makerFromName(family.toLowerCase(), [family.toLowerCase()]);
    const rest = m[2] || '';
    const nameTokens = [family];
    if (rest) {
      if (/^\d{2}$/.test(rest)) nameTokens.push(rest[0], rest.slice(1)); // qwen35 -> qwen,3,5
      else nameTokens.push(rest);
    }
    let j = i + 1;
    while (j < tokens.length && (MODAL_FOLD_VERSION_RE.test(tokens[j]) || VARIANT_WORD_RE.test(tokens[j]) || TIER_WORDS.has(tokens[j]))) {
      nameTokens.push(tokens[j]);
      j += 1;
    }
    return { maker, name: nameTokens.join('-') };
  }
  // Opaque: no recognisable family token. Singleton identity keyed by the
  // raw id itself (never wrong, only unlinked).
  return { name: String(id || '') };
}

function stripDate(id, re) {
  const m = re.exec(String(id || ''));
  if (!m) return { name: id, revision: null };
  return { name: id.slice(0, m.index), revision: m[1] };
}

// Date-token extraction
// belongs in the SHARED second stage, not only inside the grammars that
// happen to pre-strip one themselves (openai/google/anthropic via their own
// stripDate() calls, bedrock/vertex via their shape's capture group). A
// grammar with no shape gate at all (plain-name, generic) never gets a
// chance to strip a trailing date, so it leaked straight into `family` --
// e.g. a bare 'claude-sonnet-4-5-20250929' on a bedrock row with no dot
// prefix fell through to plain-name and produced a DIFFERENT identity from
// every other Sonnet-4.5 spelling. Tried in order against the trailing
// suffix, longest/most-specific first so a 3-segment date is never
// mis-split by a shorter 2-segment pattern; covers every date shape the
// property test's fuzz generator exercises: -YYYYMMDD,
// -YYYY-MM-DD, -YYYY_MM_DD, -YYYY.MM.DD, -MM-DD-YYYY, -MM-YYYY, -MM-DD,
// -YYMMDD. Only consulted when the grammar's own parse() did not already
// set a revision (never overrides a grammar-specific extraction).
const TRAILING_DATE_PATTERNS = [
  /-(\d{4}-\d{2}-\d{2})$/, // -YYYY-MM-DD
  /-(\d{4}_\d{2}_\d{2})$/, // -YYYY_MM_DD
  /-(\d{4}\.\d{2}\.\d{2})$/, // -YYYY.MM.DD
  /-(\d{2}-\d{2}-\d{4})$/, // -MM-DD-YYYY
  /-(\d{8})$/, // -YYYYMMDD
  /-(\d{2}-\d{4})$/, // -MM-YYYY
  /-(\d{2}-\d{2})$/, // -MM-DD
  /-(\d{6})$/, // -YYMMDD
];

function extractTrailingDate(name) {
  const s = String(name || '');
  for (const re of TRAILING_DATE_PATTERNS) {
    const m = re.exec(s);
    if (m) return { name: s.slice(0, m.index), revision: m[1] };
  }
  return null;
}

// A FUSED trailing 4-digit token
// (no internal separator -- `-MMDD` or `-YYMM`) is ambiguous with a plain
// size/version token (`llama3-70b-8192`, `qwen3-235b-a22b-2507`), so it is
// treated as `revision` ONLY when the already-resolved maker is one of the
// vendors that document these snapshot forms (openai `gpt-4-0613`, google
// `gemini-1.5-pro-preview-0409`, mistral `mistral-large-2407`/
// `ministral-3-8b-instruct-2512`, moonshot `kimi-k2-instruct-0905`) --
// never a guess, and validated as a real calendar token (MM 01-12, DD
// 01-31 for -MMDD; YY 23-29, MM 01-12 for -YYMM) so an unrelated 4-digit
// tail (`8192`, an invalid month `1310`) is left in family/version exactly
// as before. Every other maker keeps today's (conservative) behaviour.

function extractFusedTrailingDate(name) {
  const s = String(name || '');
  const m = /-(\d{2})(\d{2})$/.exec(s);
  if (!m) return null;
  const a = parseInt(m[1], 10);
  const b = parseInt(m[2], 10);
  const isMMDD = a >= 1 && a <= 12 && b >= 1 && b <= 31;
  const isYYMM = a >= 23 && a <= 29 && b >= 1 && b <= 12;
  if (!isMMDD && !isYYMM) return null;
  return { name: s.slice(0, m.index), revision: `${m[1]}${m[2]}` };
}

// The same fused MMDD snapshot in the MIDDLE of the
// name -- `gpt-4-0125-preview`, `gpt-4-1106-vision-preview` -- for a maker with
// the fused_date_snapshots trait. A token is that revision only when it is a
// whole four-digit token that is a valid month and day (MM 01-12, DD 01-31),
// follows a token that carries a digit (the version, or a `4o`-style version),
// and is followed by a tier word (preview, vision, turbo, ...). The tier
// requirement keeps size and context numbers (`-1024-`, `-8192-`, `-2048-`)
// in the name: they are never followed by a tier word in the registry, and a
// four-digit token before a tier word is a snapshot in every id observed.
// Returns the name with that one token removed, or null.
function extractFusedMidDate(name) {
  const s = String(name || '');
  const re = /[-_](\d{2})(\d{2})(?=[-_]([a-z]+)(?:[-_]|$))/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    const mm = parseInt(m[1], 10);
    const dd = parseInt(m[2], 10);
    if (!(mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31)) continue;
    if (!TIER_WORDS.has(m[3].toLowerCase())) continue;
    if (!/\d/.test(s.slice(0, m.index))) continue;
    return { name: s.slice(0, m.index) + s.slice(m.index + m[0].length), revision: `${m[1]}${m[2]}` };
  }
  return null;
}

// Peeks at the maker a fused-date decision needs WITHOUT running the full
// classify pass (which needs the date already stripped to split family
// cleanly) -- mirrors classifyName's own maker resolution (grammar maker,
// else the direct connector type's maker, else makerFromName on the name)
// on the pre-strip name. The family-token lookup is unaffected by
// whether the trailing fused digits are stripped first (the family word is
// always the leading token), so peeking early and stripping early agree
// with what classifyName would resolve anyway.
function resolveMakerHint(parsedMaker, providerType, nameLower) {
  if (parsedMaker) return parsedMaker;
  return directMaker(providerType) || makerFromName(nameLower, nameLower.split(/[-_]/).filter(Boolean));
}

// An org/prefix segment a shape supplied, resolved through makerAlias.
// `unknownOrg` marks a segment that named no known maker: the maker stays
// null and parseModelId caps the row's confidence at 0.8 so the verify job
// sees it.
function orgMaker(segment) {
  const maker = makerAlias(segment);
  return { maker, unknownOrg: !maker };
}

// A dot prefix is a maker only when it is a KNOWN maker: 'anthropic.x'
// splits, 'glm-4.7' and 'llama-3.3-70b' stay whole.
function splitDotPrefix(text) {
  const m = /^([a-z0-9-]+)\.(.+)$/i.exec(text);
  const maker = m ? makerAlias(m[1]) : null;
  return maker ? { maker, name: m[2] } : { maker: null, name: text };
}

// A segment that names the connector's own host (a Fireworks 'accounts/
// fireworks/' path, the provider type itself) is never a maker.
function isHostSegment(segment, providerType) {
  const key = normalizeKey(segment);
  if (key === normalizeKey(providerType)) return true;
  const maker = makerAlias(segment);
  return !!maker && maker === makerAlias(providerType);
}

// --- Grammar table -------------------------------------------------
// Each row: name, select {shape?, type}, parse(id) -> partial fields or null.
// shape+type rows run before type-only rows (array order == precedence).

// A Vertex `alias@target` whose target is a model name: hyphenated tokens starting with a letter.
const VERTEX_TARGET_NAME_RE = /^[a-z][a-z0-9.]*(?:-[a-z0-9.]+)+$/i;

const GRAMMARS = [
  {
    name: 'bedrock',
    types: ['bedrock'],
    // `-v1:0`, and the context-window serving option Bedrock appends to some ids
    // (`-v1:0:128k`, `-v3:0:512`, `-v1:2:8k`): all packaging, never a different model.
    shape: /^(?:(us-gov|us|eu|apac|au|jp|ca|global)\.)?([a-z0-9-]+)\.(.+?)(?:-(\d{8}))?(?:-v(\d+)(?::(\d+))?(?::([a-z0-9]+))?)?$/i,
    parse(_id, m) {
      return {
        region: m[1] || null,
        ...orgMaker(m[2]),
        name: m[3],
        revision: m[4] || null,
        packaging: m[5] ? `v${m[5]}${m[6] ? `:${m[6]}` : ''}${m[7] ? `:${m[7]}` : ''}` : null,
      };
    },
    confidence: 1.0,
  },
  {
    name: 'vertex',
    types: ['vertex-ai', 'anthropic'],
    shape: /^(.+?)(?:-v(\d+))?@(\d{8}|[a-z0-9.-]+)$/i,
    parse(_id, m) {
      const { maker, name } = splitDotPrefix(m[1]);
      if (isDate(m[3])) {
        return { maker, name, revision: m[3], packaging: m[2] ? `v${m[2]}` : null };
      }
      // `llama3-3@llama-3.3-70b-instruct`: the part after @ is another model
      // name (a hyphenated one; `@001`, `@default`, `@latest` are not), and the
      // identity is that model's. The alias word before the @ is the Vertex
      // publisher's handle, not a name.
      if (VERTEX_TARGET_NAME_RE.test(m[3])) {
        const target = splitDotPrefix(m[3]);
        return { maker: target.maker, name: target.name, aliasOf: target.name, kind: 'alias', packaging: m[2] ? `v${m[2]}` : null };
      }
      // -latest / @default / @latest -> alias, revision null.
      return { maker, name, aliasOf: name, kind: 'alias' };
    },
    confidence: 1.0,
  },
  {
    name: 'vertex-maas',
    types: ['vertex-ai', 'google'],
    shape: /^(.+)-maas$/i,
    parse(_id, m) {
      // The whole text before -maas is the name; only a KNOWN maker
      // prefix is split off ('glm-4.7-maas' is glm-4.7, not maker 'glm-4').
      return { ...splitDotPrefix(m[1]), packaging: 'maas' };
    },
    confidence: 1.0,
  },
  {
    name: 'fireworks',
    types: ['fireworks-ai'],
    shape: /^accounts\/([^/]+)\/models\/(.+)$/i,
    parse(_id, m, ctx) {
      const name = pToDot(m[2]);
      // The account is a maker only when it names one ('accounts/stability/');
      // the host's own account ('accounts/fireworks/') is not.
      if (isHostSegment(m[1], ctx.providerType)) return { name };
      return { ...orgMaker(m[1]), name };
    },
    confidence: 1.0,
  },
  {
    name: 'openrouter',
    types: ['openrouter'],
    shape: /^([a-z0-9-]+)\/([^:]+)(?::([a-z0-9-]+))?$/i,
    parse(_id, m) {
      return { ...orgMaker(m[1]), name: m[2], variant: m[3] || null };
    },
    confidence: 1.0,
  },
  {
    name: 'path-owner',
    types: ['google', 'openai', 'anthropic'],
    shape: /^([a-z0-9-]+)\/(.+)$/i,
    parse(_id, m) {
      return { ...orgMaker(m[1]), name: m[2] };
    },
    confidence: 1.0,
  },
  {
    name: 'ollama',
    types: ['ollama'],
    shape: /^([^:]+)(?::(.+))?$/,
    // Ollama is a host, never a maker. The grammar names none; the shared
    // second stage finds it from the name (0.95 for a known family, x0.8 when
    // none is known), and an 'owner/model' segment is split there.
    parse(_id, m) {
      return { maker: null, name: m[1], packaging: m[2] ? `tag:${m[2]}` : null };
    },
    confidence: 1.0,
  },
  {
    name: 'openai',
    types: ['openai'],
    // Controller ruling: single-vendor DIRECT type -> maker = type, 1.0.
    parse(id, _m, ctx) {
      return { maker: directMaker(ctx.providerType), ...stripDate(id, /-(\d{4}-\d{2}-\d{2})$/) };
    },
    confidence: 1.0,
  },
  {
    name: 'google',
    types: ['google'],
    // Controller ruling: single-vendor DIRECT type -> maker = type, 1.0.
    parse(id, _m, ctx) {
      const m1 = /-(\d{2}-\d{4})$/.exec(id) ? stripDate(id, /-(\d{2}-\d{4})$/) : null;
      return { maker: directMaker(ctx.providerType), ...(m1 || stripDate(id, /-(\d{2}-\d{2})$/)) };
    },
    confidence: 1.0,
  },
  {
    name: 'anthropic',
    types: ['anthropic'],
    // Controller ruling: single-vendor DIRECT type -> maker = type, 1.0.
    parse(id, _m, ctx) {
      return { maker: directMaker(ctx.providerType), ...stripDate(id, /-(\d{8})$/) };
    },
    confidence: 1.0,
  },
  {
    name: 'zai',
    types: ['zai'],
    parse(id, _m, ctx) {
      return { maker: directMaker(ctx.providerType), name: pToDot(id) };
    },
    confidence: 1.0,
  },
  {
    name: 'deepseek',
    types: ['deepseek'],
    parse(id, _m, ctx) {
      return { maker: directMaker(ctx.providerType), name: id };
    },
    confidence: 1.0,
  },
  {
    name: 'moonshot',
    types: ['moonshot'],
    parse(id, _m, ctx) {
      return { maker: directMaker(ctx.providerType), name: id };
    },
    confidence: 1.0,
  },
  {
    // A bare name id
    // on a gateway/multi-vendor connector (no vendor prefix, no @date, no
    // -maas, no accounts/.../models/ path -- all of those already matched
    // one of the shaped grammars above, so only a genuinely plain id
    // reaches here) still runs through the normal second stage at base
    // confidence 1.0, instead of falling all the way to 'generic' 0.5.
    // Modal is deliberately absent (its own heuristic caps at 0.6);
    // openai/anthropic are listed for Portkey-fronted rows even though
    // their own catch-all grammars below already claim every id of that
    // type first (this row is unreachable for them, kept for traceability
    // with the ruling's wording).
    name: 'plain-name',
    types: ['vertex-ai', 'bedrock', 'fireworks-ai', 'openrouter', 'openai', 'anthropic'],
    shape: /^[^/@]+$/,
    parse(_id, m) {
      // Some rows still carry a bare `maker.name` dot prefix (the same
      // convention bedrock/vertex parse via their own shapes) without an
      // @date or -maas suffix to trigger those grammars -- e.g.
      // 'anthropic.claude-fable-5' on a vertex-ai row. Strip it when the
      // prefix is a KNOWN alias (never a guess: an unrecognised
      // dot-prefix is left whole rather than mis-split).
      const split = splitDotPrefix(m[0]);
      return split.maker ? split : { name: m[0] };
    },
    confidence: 1.0,
  },
  {
    name: 'modal-freeform',
    types: ['modal'],
    parse(id) {
      return modalHeuristic(id);
    },
    confidence: 0.6,
  },
  {
    name: 'generic',
    types: null, // always eligible, tried last
    parse(id) {
      return { name: id };
    },
    confidence: 0.5,
  },
];

function selectGrammar(rawId, providerType) {
  const type = String(providerType || '').toLowerCase();
  for (const grammar of GRAMMARS) {
    if (grammar.types && !grammar.types.includes(type)) continue;
    if (grammar.shape) {
      const m = grammar.shape.exec(rawId);
      if (!m) continue;
      return { grammar, m };
    }
    return { grammar, m: null };
  }
  return null;
}

// Second stage, common to every grammar: name -> (maker, family, version, tier, variant).
function classifyName(nameRaw, makerHint) {
  const lower = String(nameRaw || '').toLowerCase();
  const tokens = lower.split(/[-_]/).filter(Boolean);
  let maker = makerHint || null;
  let makerFromDefault = false;
  if (!maker) {
    maker = makerFromName(lower, tokens);
    if (maker) makerFromDefault = true;
  }

  let versionIdx = -1;
  let version = '';
  let consumed = 0;
  let lineWordFollows = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (SIZE_TOKEN_RE.test(tok)) continue; // sizes never treated as the version token
    if (/^\d+(\.\d+)?$/.test(tok)) {
      versionIdx = i;
      version = tok;
      consumed = 1;
      const next = tokens[i + 1];
      if (next && /^\d{1,2}$/.test(next) && !TIER_WORDS.has(next) && !VARIANT_WORD_RE.test(next) && !SIZE_TOKEN_RE.test(next)) {
        version = `${tok}.${next}`;
        consumed = 2;
      }
      // line_word_before_version (see swapLineWord): the version sits right
      // after the family word and a plain alphabetic word follows it.
      const following = tokens[i + consumed];
      lineWordFollows = i === 1 && !!following && /^[a-z]+$/.test(following)
        && !SIZE_TOKEN_RE.test(following) && !VARIANT_WORD_RE.test(following);
      break;
    }
  }

  const variantTokens = [];
  const tierTokens = [];
  const familyTokens = [];
  // The tokens that compose the identity id, in RAW order. The version
  // (joined into one dotted token) sits where its first token was; variant
  // tokens are left out, every other token is kept where it stood. The
  // family/version/tier/variant buckets are filled exactly as before.
  const orderedTokens = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (i === versionIdx) { orderedTokens.push(version); i += consumed - 1; continue; }
    const tok = tokens[i];
    if (versionIdx >= 0 && i < versionIdx) { familyTokens.push(tok); orderedTokens.push(tok); continue; }
    if (VARIANT_WORD_RE.test(tok)) { variantTokens.push(tok); continue; }
    if (TIER_WORDS.has(tok)) { tierTokens.push(tok); orderedTokens.push(tok); continue; }
    if (SIZE_TOKEN_RE.test(tok)) { familyTokens.push(tok); orderedTokens.push(tok); continue; }
    // Unclassified extra token (e.g. a stray digit run) — keep it in family
    // rather than silently dropping information.
    familyTokens.push(tok);
    orderedTokens.push(tok);
  }
  // There is deliberately no "no version -> whole name is family"
  // reset here. The loop above already classifies every token exactly
  // once (family, tier, variant or size) regardless of whether a version
  // token was found; re-dumping the full token list into family on top of
  // that classification is what produced the duplicated-tier defects
  // (`gpt-4o-mini-mini`, `kimi-k2-instruct-instruct`, `gemini-exp-exp`,
  // `nova-lite-lite`, ...) — the tier word ended up in both tierTokens
  // (from the loop) and familyTokens (from the reset). Each token belongs
  // to exactly one bucket; buildIdentityId never repeats a token.

  // The whole-name fallback only applies when NOTHING was classified at
  // all (family, tier and variant all empty -- e.g. an empty string).
  // When every token in the name was itself a tier/variant word (a bare
  // 'chat-latest' strips to 'chat'; 'codex-mini-latest' strips to
  // 'codex-mini'), family must stay empty rather than fall back to the
  // full lowered name, or that name is duplicated into both family and
  // tier.
  const family = familyTokens.join('-') || (tierTokens.length || variantTokens.length ? '' : lower);
  // The same whole-name fallback for a name with no id-bearing token at all.
  if (!orderedTokens.length && !variantTokens.length && lower) orderedTokens.push(lower);

  return {
    maker,
    makerFromDefault,
    orderedTokens,
    lineWordFollows,
    family,
    version,
    tier: tierTokens.join('-'),
    variant: variantTokens.join('-'),
  };
}

// '-latest', '@default', '@latest', ':latest' all name
// an alias that tracks the maker's current default, not a distinct
// dateless model. ':latest' never reaches here as literal text -- Ollama's
// own grammar row already splits it into packaging `tag:latest` -- so it is
// matched on packaging instead of the name. '@default'/'@latest' are caught
// by the Vertex grammar's own shape before the shared second stage ever
// runs (parsed.kind is already 'alias' there); the name-suffix regex below
// exists for every other connector that spells the alias as a plain
// trailing '-latest' token (Anthropic/OpenAI/Google direct ids, OpenRouter).
const ALIAS_NAME_SUFFIX_RE = /-latest$/i;

// line_word_before_version trait: for a maker whose current spelling puts the
// line word before the version (`claude-opus-4-5`) and whose older one put it
// after (`claude-3-5-haiku`, `claude-4-opus`), the older order is swapped to the
// current one so one model has one identity. Applies only when the version
// follows the first (family) token directly and a plain word follows the
// version; needs the FINAL maker, so parseModelId/parsePhrase call it.
function swapLineWord(maker, cls) {
  if (!maker || !cls.lineWordFollows || !MAKERS.hasTrait(maker, 'line_word_before_version')) return;
  const t = cls.orderedTokens;
  if (t.length >= 3) [t[1], t[2]] = [t[2], t[1]];
}

// The id is the maker and the name's tokens in raw order (classifyName's
// orderedTokens); nothing is reordered into family/version/tier buckets.
function buildIdentityId(maker, orderedTokens) {
  return `${maker || 'unknown'}/${(orderedTokens || []).join('-')}`;
}

// The display name is derived from the identity's own tokens, in id
// order, never copied from a registry row. The family word (the first token)
// is spelled by the makers file's family_display, else title-cased; a token
// with a digit is kept as written (`5.2`, `4o`, `k2.6`) unless it is a size
// (`70b`, `128k`, `a3b`, `8x7b`), which is upper-cased; any other word is
// title-cased. The maker is not part of the name. Pure.
const DISPLAY_SIZE_RE = /^(?:a?\d+(?:\.\d+)?|\d+x\d+)[bkm]$/i;

function titleCase(word) {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function displayNameForIdentity(_identity, orderedTokens) {
  const tokens = Array.isArray(orderedTokens) ? orderedTokens.filter(Boolean) : [];
  return tokens.map((tok, i) => {
    if (i === 0) return MAKERS.familyDisplay.get(tok.toLowerCase()) || titleCase(tok);
    if (DISPLAY_SIZE_RE.test(tok)) return tok.toUpperCase();
    if (/\d/.test(tok)) return tok;
    return titleCase(tok);
  }).join(' ');
}

/**
 * parseModelId(rawId, { providerType, makerHint? }) ->
 *   { identity: { id, maker, family, version, tier }, variant, revision,
 *     region, packaging, aliasOf, kind, grammar, confidence, evidence }
 */
function parseModelId(rawId, opts = {}) {
  const id = String(rawId == null ? '' : rawId).trim();
  const providerType = opts.providerType || '';
  const selected = selectGrammar(id, providerType) || { grammar: GRAMMARS[GRAMMARS.length - 1], m: null };
  const { grammar, m } = selected;
  let parsed = {};
  try {
    parsed = grammar.parse(id, m, { providerType: providerType.toLowerCase() }) || {};
  } catch (_err) {
    /* expected: a hand-authored grammar regex can legitimately fail to
       capture on a malformed/edge id (empty string, 1KB garbage); fall
       back to treating the whole id as an opaque name rather than throw
       through the caller (property test feeds exactly this). */
    parsed = { name: id };
  }

  const rawVariant = parsed.variant || null;
  let nameForClassify = pToDot(String(parsed.name == null ? id : parsed.name));
  // A leading `<org>/` path segment the shape left in the name (an Ollama
  // 'owner/model', a bare 'nomic-ai/nomic-embed-text-v1') names the uploader.
  // The split is uniform, hinted or not, so a verdict re-parsed with its maker
  // as hint keeps the same name as the row it corrects: a known org is the
  // maker, an unknown one is dropped and the row is capped. A hint only
  // fills a maker that is still null, below.
  if (!parsed.maker) {
    const orgMatch = /^([^/]+)\/(.+)$/.exec(nameForClassify);
    if (orgMatch) {
      Object.assign(parsed, orgMaker(orgMatch[1]));
      nameForClassify = orgMatch[2];
    }
  }
  // Resolve the alias marker before classification so
  // the identity computed below is the DATELESS identity the alias points
  // at (aliasOf), not a bogus identity with 'latest' baked into family/tier.
  let isAlias = parsed.kind === 'alias';
  if (!isAlias) {
    const aliasMatch = ALIAS_NAME_SUFFIX_RE.exec(nameForClassify);
    if (aliasMatch) {
      nameForClassify = nameForClassify.slice(0, aliasMatch.index);
      isAlias = true;
    } else if (parsed.packaging === 'tag:latest') {
      isAlias = true;
    }
  }
  let sharedRevision = parsed.revision || '';
  if (!sharedRevision) {
    const dateHit = extractTrailingDate(nameForClassify);
    if (dateHit) {
      nameForClassify = dateHit.name;
      sharedRevision = dateHit.revision;
    } else {
      const makerHint = resolveMakerHint(parsed.maker || null, providerType, nameForClassify.toLowerCase());
      if (makerHint && MAKERS.hasTrait(makerHint, 'fused_date_snapshots')) {
        const fusedHit = extractFusedTrailingDate(nameForClassify) || extractFusedMidDate(nameForClassify);
        if (fusedHit) {
          nameForClassify = fusedHit.name;
          sharedRevision = fusedHit.revision;
        }
      }
    }
  }
  const cls = classifyName(nameForClassify, parsed.maker || null);

  // A single-vendor DIRECT connector
  // type IS the maker, at confidence 1.0, no matter which grammar row ended
  // up firing (e.g. an Anthropic-direct id spelled in the Vertex @date shape
  // still has maker='anthropic', not a family-inferred guess). The
  // ×0.8 penalty below applies only when neither the grammar's own maker nor
  // this type-identifies-the-maker rule pins one down (gateway/multi-vendor
  // connectors: bedrock/vertex-ai/fireworks-ai/openrouter/modal, and an
  // owner-prefixed ollama id).
  const directSlug = directMaker(providerType);
  if (directSlug && (!cls.maker || cls.makerFromDefault)) {
    cls.maker = directSlug;
    cls.makerFromDefault = false;
  }

  // An explicit caller hint (a verifier's maker) only
  // FILLS a maker the grammar could not name; it never overrides one the
  // grammar or the direct-connector rule already chose. Absent hint = no-op.
  if (!cls.maker && opts.makerHint) {
    const hinted = normalizeMakerHint(opts.makerHint);
    if (hinted) { cls.maker = hinted; cls.makerFromDefault = true; }
  }

  // A family-table hit
  // on a known family token (glm, claude, gpt/o\d/chatgpt/codex, gemini/
  // gemma, deepseek, kimi, qwen, llama, the mistral family, grok, nova/
  // titan, minimax, command, jamba, nemotron) is deterministic, not a
  // guess -- 0.95, not the old x0.8 penalty. The x0.8 penalty now applies
  // ONLY when maker stays null (neither the grammar, the direct-type rule
  // above, nor the makers file identified one).
  let confidence = grammar.confidence;
  if (!cls.maker) confidence *= 0.8;
  else if (cls.makerFromDefault) confidence *= 0.95;
  // The shape supplied an org/prefix segment that named no known maker
  // -- whatever else resolved, the verify job must see the row.
  if (parsed.unknownOrg) confidence = Math.min(confidence, 0.8);

  const variant = [rawVariant, cls.variant].filter(Boolean).join('-') || '';

  let revision = sharedRevision;
  if (!revision && cls.maker && MAKERS.hasTrait(cls.maker, 'versioned_id_revision') && !isAlias) {
    const v = parseFloat(cls.version || '0');
    if (v >= 4.6) revision = id;
  }

  const identityMaker = cls.maker || null;
  swapLineWord(identityMaker, cls);
  const identityId = buildIdentityId(identityMaker, cls.orderedTokens);

  // An alias's identity_id IS the dateless identity it tracks (grouped
  // with it, never a separate bucket) -- revision is always empty (there is
  // no fixed snapshot to record) and aliasOf records the same id explicitly.
  const kind = isAlias ? 'alias' : (parsed.kind || 'model');
  const aliasOf = isAlias ? identityId : (parsed.aliasOf || null);
  if (isAlias) revision = '';

  return {
    identity: {
      id: identityId,
      maker: identityMaker,
      family: cls.family,
      version: cls.version || '',
      tier: cls.tier || '',
    },
    variant,
    revision: revision || '',
    region: parsed.region || '',
    packaging: parsed.packaging || '',
    aliasOf,
    kind,
    grammar: grammar.name,
    confidence: Math.max(0, Math.min(1, confidence)),
    evidence: [{ kind: 'grammar_rule', ref: grammar.name }],
    orderedTokens: cls.orderedTokens,
  };
}

// Splits a token that FUSES a known family word with its version
// with no separator at all (glm5p2 -> pToDot -> 'glm5.2', qwen35 -> 'qwen35')
// into two hyphen-joined tokens ('glm-5.2', 'qwen-35'), leaving every OTHER
// token in the phrase untouched. This is what modalHeuristic's own fusion
// detection does for a single Modal id, but modalHeuristic additionally
// DROPS every token after the first one it doesn't recognise as an
// immediately-following version/variant/tier word -- fatal for a phrase
// like "claude sonnet 4.5", where 'sonnet' is a plain family word that
// modalHeuristic's narrow follow-set does not recognise, so it silently
// discarded 'sonnet-4-5' entirely and left `parsePhrase` resolving to the
// bare 'anthropic/claude' identity (colliding with Bedrock's claude-v1/v2).
// Splitting only the fused token and otherwise leaving every token in
// place lets classifyName -- the SAME per-maker second stage parseModelId
// already uses -- see and classify every word in the phrase, exactly as it
// does for a real registry id.
function splitFusedFamilyTokens(nameWithDots) {
  const tokens = String(nameWithDots || '').split('-');
  const out = [];
  for (const tok of tokens) {
    const m = MODAL_FAMILY_TOKEN_RE.exec(tok);
    if (m && m[2]) {
      out.push(m[1], m[2]);
    } else {
      out.push(tok);
    }
  }
  return out.join('-');
}

/**
 * parsePhrase(phrase) -> same shape as parseModelId, tolerant of spaces,
 * '.', 'p' and case; a trailing ` on <route-id>` names a route.
 */
function parsePhrase(phrase) {
  let text = String(phrase == null ? '' : phrase).trim();
  let route = null;
  const onMatch = / on ([a-z0-9._-]+)\s*$/i.exec(text);
  if (onMatch) {
    route = onMatch[1];
    text = text.slice(0, onMatch.index).trim();
  }
  // Normalise: spaces and dots to hyphens, then re-fold digit.digit pairs
  // that a space/hyphen may have split (glm 5.2 fp8 -> glm-5.2-fp8).
  const normalised = text
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/\.(?=\d)/g, '.') // keep numeric dots
    .replace(/(?<!\d)\.(?!\d)/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  // A bare phrase carries no connector context, so it runs through
  // the SAME per-maker second stage parseModelId itself uses (classifyName),
  // not the Modal free-form heuristic -- modalHeuristic drops every token
  // after the first one outside its own narrow follow-set, which silently
  // discarded whole family words ('sonnet' in "claude sonnet 4.5"). Only the
  // single-token fused-digit tolerance (glm5p2, qwen35) is still needed
  // here, and splitFusedFamilyTokens provides it without dropping anything.
  const dotted = pToDot(normalised);
  const cls = classifyName(splitFusedFamilyTokens(dotted), null);
  swapLineWord(cls.maker, cls);
  const identityId = buildIdentityId(cls.maker, cls.orderedTokens);
  return {
    identity: { id: identityId, maker: cls.maker || null, family: cls.family, version: cls.version || '', tier: cls.tier || '' },
    variant: cls.variant || '',
    revision: '',
    region: '',
    packaging: '',
    aliasOf: null,
    kind: 'model',
    grammar: 'phrase',
    confidence: cls.maker && !cls.makerFromDefault ? 0.7 : 0.5,
    evidence: [{ kind: 'grammar_rule', ref: 'phrase' }],
    route,
    orderedTokens: cls.orderedTokens,
  };
}

module.exports = {
  GRAMMARS,
  TIER_WORDS,
  VARIANT_WORD_RE,
  makerAlias,
  normalizeMakerHint,
  makerFromName,
  isDate,
  pToDot,
  modalHeuristic,
  parseModelId,
  parsePhrase,
  buildIdentityId,
  displayNameForIdentity,
};
