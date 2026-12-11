'use strict';

// tools/privacy/rules.js — OSS leak prevention: the STRUCTURAL rule templates the generated
// gitleaks config carries.
//
// The eight provider-token rules were deleted (anthropic-key, openai-key, slack-token,
// github-token, private-key-block, jwt-token, google-oauth-client-secret, client-secret-literal)
// by name: gitleaks' own ruleset covers provider shapes, and the generated config sets
// `[extend] useDefault = true`: a custom rule survives only for a shape the pinned binary
// provably misses, and tests/privacy-rules.test.js records the measurement per deleted shape.
//
// What is left is the seven shapes no provider ruleset has: an assigned label with a value, a
// credential in a URL query or in userinfo, an RFC 1918 address, a mDNS `.local` host, a developer
// home directory, and an arbitrary address. Each is a TEMPLATE (a Go RE2 source plus the fields
// that scope it) — gitleaks-config.js renders them to TOML. Nothing here compiles a JS RegExp:
// RE2 has no lookbehind, so every pattern below is RE2-safe by construction (the earlier patterns
// that used `(?<!…)` are rewritten with an explicit leading group).

const LOCAL_FILE_NAMES = ['claude.local', 'settings.local'];

/** Domains that are documentation, a test fixture or a vendor host, never somebody's address. */
const RESERVED_EMAIL_DOMAINS = [
  'b.com', 'domain.co', 'example.com', 'example.net', 'example.org', 'github.com', 'new.com',
  'openai.com', 'saved.example.com', 'test', 'test.com', 'test.org', 'test.invalid', 'vendor.com',
  'localhost',
];

/**
 * Home directory names that are a placeholder, not an account. This list is the PUBLIC DEFAULT and
 * holds only invented placeholders (`user`, `example`, `test`, …): a real account name is private
 * data that must never be committed here, so an operator whose own directory would otherwise read as
 * a finding exempts it locally instead (the `home-path` rule's own finding can be waived per value).
 */
const RESERVED_USER_PATHS = [
  '...', 'Shared', 'example', 'foo', 'me', 'runner', 'someone', 'test', 'tester',
  'u', 'user', 'x', 'you',
];

/**
 * An all-lowercase IDENTIFIER -- words joined by `_`, `-` or `.`. This is the shape of a
 * key name, a setting name or a CSS-ish token (`brain_sync_last_pull_cursor`,
 * `ctm_feature_flag_name_here`), never the mixed-case high-entropy value a credential has. It is
 * the ONE allowlist that keeps `labelled-secret`/`url-query-secret` (and the store's own
 * `WHERE key = '<identifier>'` SQL) from reporting a name as a secret.
 */
const LOWER_IDENTIFIER_PATTERN = '^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$';

/**
 * The context a `.local` hostname is written in. A hostname is preceded by the start of a
 * line, a quote or backtick (a string literal), `//` (a URL authority) an `@` (userinfo) or `=`
 * (an assignment); `\b` alone let a member access (an identifier immediately followed by the mDNS
 * suffix and an operator), a name followed by `||`, and a CSS class opening with the suffix
 * through, because a JS/CSS member access is a word boundary too.
 */
const HOSTNAME_LEAD = '(?:^|["\'`]|//|@|=)';
/** What may follow a `.local` hostname -- end of line, a quote, a path, a port or space. */
const HOSTNAME_TAIL = '(?:$|["\'`/:\\s])';

/**
 * The context a home directory is written in -- the path must START a token. `executable/home/args`
 * and `argv/cwd/home/generation` are prose or a relative path, not a developer's directory.
 */
const HOME_PATH_LEAD = '(?:^|[\\s"\'`(=:,])';

/**
 * The final label of a stack frame or a file name (`Object.get@main-db-census.js`), which the
 * `email` rule would otherwise read as a TLD.
 */
const CODE_FILE_EXTENSIONS = [
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'md', 'sh', 'py', 'go', 'rs', 'html', 'css',
  'yml', 'yaml', 'toml',
];

/** Loopback hosts -- a userinfo URL to one of these is a local fixture, not a credential. */
const LOOPBACK_HOSTS = ['127\\.0\\.0\\.1', 'localhost', '\\[::1\\]'];

/** The placeholder credentials documentation writes to mean "a credential goes here". */
const PLACEHOLDER_USERINFO = ['user:pass', 'user:password', 'username:password'];

/**
 * Documentation/test hosts: RFC 2606/6761 reserve these for documentation and tests. A userinfo URL
 * whose host is `example.test`, `a.invalid` or `api.example.com` is a fixture -- below or under a
 * reserved name -- never somebody's credential. The list is deliberately separate from
 * RESERVED_EMAIL_DOMAINS: the email rule's reserved set carries vendor hosts (`github.com`,
 * `openai.com`) that are NOT reserved for URL userinfo, and the two rules must be free to move
 * independently.
 */
const RESERVED_URL_HOSTS = [
  '[A-Za-z0-9.-]*\\.(?:test|invalid|example|localhost)',
  '(?:[A-Za-z0-9-]+\\.)*example\\.(?:com|net|org)',
];

/** True for a local part that says "do not reply": `noreply`, `no-reply`, `noreply+…`. */
const NOREPLY_PATTERN = '^(?:noreply|no-reply)(?:\\+[^@]*)?@';

const RE_ESCAPE = /[.*+?^${}()|[\]\\]/g;
const escapeRe = (value) => String(value).replace(RE_ESCAPE, '\\$&');
const alternation = (values) => values.map(escapeRe).join('|');

/** The three RFC 1918 blocks, as full four-octet forms (10/8, 172.16/12, 192.168/16). */
const PRIVATE_IPV4 = [
  '10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}',
  '172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}',
  '192\\.168\\.\\d{1,3}\\.\\d{1,3}',
].join('|');

/** A hostname label that never starts or ends on `-`. */
const HOST_LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';

/**
 * The two KINDS a structural rule can have. The kind is the
 * rule's check id: a `credential` finding is a leak EVERYWHERE (it is the one thing that is never
 * published deliberately), a `pii` finding is a leak only on an OSS-routed path. Before, every
 * structural rule reported as `secrets`, so personal-path PII hid inside the credential check and
 * could not be scoped to the paths that are actually published.
 */
const RULE_KINDS = Object.freeze(['credential', 'pii']);

/**
 * The structural rules, in policy order. Each template is
 *   { id, kind, description, regex, secretGroup?, allowlists?: [{ description, regexes }] }
 * and gitleaks-config.js renders it verbatim into `[[rules]]` / `[[rules.allowlists]]`, mapping
 * `kind` to the finding's check id (a rule's kind IS its check id).
 */
const STRUCTURAL_RULES = [
  {
    // MEASURED on the pinned binary (8.30.1): gitleaks' own `openai-api-key`
    // rule needs the legacy `T3BlbkFJ` marker (`sk-(?:proj|svcacct|admin)-(…{74}|…{58})T3BlbkFJ…`),
    // so a modern `sk-proj-<random>` value is NOT reported by the default ruleset. This is the one
    // provider shape the pinned binary provably misses, so it keeps a custom rule.
    id: 'openai-project-key',
    kind: 'credential',
    description: 'an OpenAI project, service-account or admin API key',
    regex: '\\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}\\b',
  },
  {
    // MEASURED: the pinned binary has no Google OAuth client-secret rule at all (its Google
    // rules are `gcp-api-key`/AIza… and `google-api-key`), so `GOCSPX-…` keeps a custom rule too.
    id: 'google-oauth-client-secret',
    kind: 'credential',
    description: 'a Google OAuth client secret',
    regex: '\\bGOCSPX-[A-Za-z0-9_-]+',
  },
  {
    id: 'labelled-secret',
    kind: 'credential',
    description: 'a token, secret, key or Bearer credential assigned to a label',
    // The value must END at a quote, whitespace, `;`, `,` or end of line -- an ASSIGNMENT
    // carries a literal, an identifier CALL (`const token = resolveRuntimeGoalToken(env);`) carries
    // a name. RE2 has no lookahead, so the boundary is a consumed group rather than an assertion:
    // `(` is not in the class, so the call form cannot complete the match at any length.
    regex: '(?i)(\\b(?:token|secret|key)[ \\t]*=[ \\t]*|\\b(?:auth[ \\t]+token|api[ \\t]+key)[ \\t]*:[ \\t]*|\\bBearer[ \\t]+)(["\']?)([A-Za-z0-9_-]{20,})(["\'\\s;,]|$)',
    secretGroup: 3,
    // An all-lowercase identifier is a key NAME (`WHERE key = 'brain_sync_last_pull_cursor'`,
    // `var key = 'ctm_feature_flag_name_here'`), not a credential. The value class has no dots, so
    // only the `_`/`-` separators can occur here.
    allowlists: [{
      description: 'a lowercase identifier is a key or setting name, not a credential',
      regexes: [LOWER_IDENTIFIER_PATTERN],
    }],
  },
  {
    id: 'url-query-secret',
    kind: 'credential',
    description: 'a credential carried in a URL query string',
    regex: '(?i)[?&](?:token|key|secret|sig|auth)=([A-Za-z0-9._~-]{16,})',
    secretGroup: 1,
    // `?key=some_setting_name` carries a setting name, not a credential.
    allowlists: [{
      description: 'a lowercase identifier is a key or setting name, not a credential',
      regexes: [LOWER_IDENTIFIER_PATTERN],
    }],
  },
  {
    id: 'url-userinfo',
    kind: 'credential',
    description: 'a credential in URL userinfo',
    regex: '(?i)[a-z][a-z0-9+.-]*://[^\\s/:@]+:[^\\s/@]+@[^\\s/]+',
    // A loopback dev fixture (`postgresql://dev:dev@127.0.0.1:55432/postgres`) and the
    // PROSE placeholder (`http://user:pass@host`, written to mean "a credential goes here") are not
    // leaks. The host is anchored with a following `:`/`/`/end so `@localhost.evil.example` -- which
    // is a different host -- cannot slip through the loopback entry.
    allowlists: [
      {
        description: 'a loopback host is a local fixture, not somebody else',
        regexes: [`(?i)@(?:${LOOPBACK_HOSTS.join('|')})(?::|/|$)`],
      },
      {
        description: 'the documented placeholder credential',
        regexes: [`(?i)^[a-z][a-z0-9+.-]*://(?:${alternation(PLACEHOLDER_USERINFO)})@`],
      },
      {
        // A reserved documentation/test host (RFC 2606/6761) is a fixture. The host
        // must END right after the reserved suffix -- `@x.test.evil.com` is a different host and is
        // NOT exempted. gitleaks' `url-userinfo` has no trailing boundary class, so the secret runs
        // to the next whitespace or `/` and may carry the closing punctuation of a JS string literal
        // -- hence "any character a hostname cannot continue with" rather than the loopback entry's
        // `:`/`/`/end alone.
        description: 'a reserved documentation or test host is a fixture, not somebody else',
        regexes: [`(?i)@(?:${RESERVED_URL_HOSTS.join('|')})(?:[^\\w.-]|$)`],
      },
    ],
  },
  {
    // RE2 has no lookbehind, so "not preceded by a digit or dot" is an explicit leading
    // alternative. The value is the whole match: an address right after `//` inside a URL, or an
    // address followed by a port (the port is what says "endpoint", so a bare address in prose is
    // not a finding -- which is why this comment spells no address of its own).
    id: 'private-ipv4',
    kind: 'pii',
    description: 'an RFC 1918 address as a URL host or with a port',
    regex: `(?://(?:${PRIVATE_IPV4}))|(?:(?:^|[^0-9.])(?:${PRIVATE_IPV4}):\\d{1,5}\\b)`,
  },
  {
    id: 'local-hostname',
    kind: 'pii',
    description: 'an mDNS .local hostname',
    // The hostname must be WRITTEN as one. `\\b` alone matched a member access (an identifier
    // immediately followed by the mDNS suffix and `===`), a name followed by `||`, and a CSS class
    // opening with the suffix, because `_`-less identifiers have a word boundary there too. `(?m)`
    // makes `^`/`$` line anchors (gitleaks compiles the pattern with Go RE2, where they are otherwise
    // text anchors), so a bare hostname line is a hostname and a selector opening with the suffix is
    // not. `secretGroup` keeps the finding's secret the bare hostname, so the settings-file allowlist
    // below still matches on it.
    regex: `(?im)${HOSTNAME_LEAD}([a-z0-9-]+\\.local)${HOSTNAME_TAIL}`,
    secretGroup: 1,
    allowlists: [{
      description: 'editor settings files are files, not hosts',
      regexes: [`(?i)^(?:${LOCAL_FILE_NAMES.map(escapeRe).join('|')})$`],
    }],
  },
  {
    id: 'home-path',
    kind: 'pii',
    description: 'a developer home directory',
    // The path must START a token. `executable/home/args` and `argv/cwd/home/generation` are
    // prose and a relative path; the old bare `/home/<x>` read both as somebody's directory.
    regex: `${HOME_PATH_LEAD}/(?:Users|home)/([A-Za-z0-9._][A-Za-z0-9._-]*)`,
    secretGroup: 1,
    allowlists: [{
      description: 'a placeholder account, not somebody',
      regexes: [`^(?:${alternation(RESERVED_USER_PATHS)})$`, '^example-.*$'],
    }],
  },
  {
    id: 'email',
    kind: 'pii',
    description: 'an address whose TLD is alphabetic',
    regex: `(?:^|[^A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+@(?:${HOST_LABEL}\\.)+[A-Za-z]{2,24})\\b`,
    secretGroup: 1,
    allowlists: [{
      description: 'a reserved domain or a do-not-reply local part',
      regexes: [
        NOREPLY_PATTERN,
        `(?i)@(?:${alternation(RESERVED_EMAIL_DOMAINS)})$`,
        // RFC 2606 / RFC 6761 reserve the whole .test/.invalid/.example/.localhost TLDs for documentation and testing
        // (the fixture rewrites use <name>@example.test), so an address under any of them is never somebody's.
        '(?i)@[A-Za-z0-9.-]*\\.(?:test|invalid|example|localhost)$',
        '(?i)@[A-Za-z0-9.-]*\\.example\\.(?:com|net|org)$',
        // A stack frame or a file name (`Object.get@main-db-census.js`, `run@session-jobs.js`)
        // has a code/file extension where an address has a TLD.
        `(?i)@[A-Za-z0-9.-]*\\.(?:${CODE_FILE_EXTENSIONS.join('|')})$`,
        // A systemd per-user manager unit (`user@501.service` in a cgroup path such as
        // `/user.slice/user-501.slice/user@501.service/app.slice`): the "local part" is the literal
        // template name `user` and the "domain" a numeric uid, never a mailbox.
        '^user@[0-9]+\\.service$',
      ],
    }],
  },
];

/**
 * A commit-message Split-File trailer LINE, whole: `Split-File: <entry path> plan=<64 hex sha256>`.
 * A split commit's message ends with one such line per part file (and users type them verbatim), and
 * a path carrying `auth`/`api` makes gitleaks' default generic-api-key read the plan digest as a
 * credential.
 *
 * Duplicated FROM tools/check-isolated-commit.js's `SPLIT_TRAILER` (its line 354), which is the
 * authority for what a valid trailer is. Kept as one duplicated line rather than a shared require:
 * this module deliberately requires nothing but itself (it is the lowest layer the generated
 * gitleaks config is built from), and reusing it would add an edge to a 1200-line checker for a
 * single literal. Keep the two in step -- same shape, no capture groups (an allowlist only tests
 * for a match).
 *
 * The leading `\s*` is NOT cosmetic: gitleaks 8.30.1 hands `regexTarget = "line"` a subject that
 * STARTS WITH A NEWLINE (measured on the pinned binary: `^\nSplit-File:` matches, `^Split-File:`
 * does not), so a bare `^Split-File:` anchor never fires -- the sibling digest allowlist
 * above only works because its own `^\s*` swallows the same newline. Everything after it is still
 * anchored to the whole line, so a real key on the same line (`api_key = <hex>`, an appended
 * `token=<hex>`) leaves the line unmatched and still fires.
 */
const SPLIT_TRAILER_LINE = '^\\s*Split-File:\\s+\\S+\\s+plan=[0-9a-f]{64}\\s*$';

// Allowlists for gitleaks' OWN default rules (top-level `[[allowlists]]` with `targetRules`; measured
// on the pinned 8.30.1). Each entry matches the finding's LINE or the isolated
// finding SECRET, so a value shape alone never exempts anything. generic-api-key fires on a generated
// JSON ledger line that maps a FILE PATH to its sha1/sha256 content digest (`"…/20-api-session.js":
// "<sha256>",` in the closure policy's sourceBindings). Only that exact line shape is exempt:
// `api_key = "<64 hex>"` or `SECRET=<40 hex>` still fire (pinned in tests/privacy-rules).
//
// The value-shape and vendored-path globals are retired: a global allowlist matches
// the LINE only, never a bare value shape or a path; the findings they covered are per-value waivers.
const DEFAULT_RULE_ALLOWLISTS = [
  {
    description: 'a generated JSON ledger line mapping a file path to its sha1/sha256 content digest',
    targetRules: ['generic-api-key'],
    regexTarget: 'line',
    regexes: ['^\\s*"[^"\\s]+\\.(?:js|mjs|cjs|json|sh|md|html|css)"\\s*:\\s*"(?:[0-9a-f]{40}|[0-9a-f]{64})"\\s*,?\\s*$'],
  },
  {
    // The whole LINE must be the trailer, so any other text (a real `api_key = <hex>` on the same
    // line, or an appended `token=<hex>`) leaves it unmatched and still fires.
    description: 'a commit-message Split-File trailer line whose plan= digest is a manifest hash, not a credential',
    targetRules: ['generic-api-key'],
    regexTarget: 'line',
    regexes: [SPLIT_TRAILER_LINE],
  },
];

module.exports = {
  STRUCTURAL_RULES, RULE_KINDS, DEFAULT_RULE_ALLOWLISTS, RESERVED_EMAIL_DOMAINS, RESERVED_USER_PATHS, LOCAL_FILE_NAMES,
  SPLIT_TRAILER_LINE,
};
