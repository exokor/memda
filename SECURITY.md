# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately. Do not open a public issue, pull request or discussion
for them, and do not post proof-of-concept details publicly before a fix is available.

Send the report through GitHub private vulnerability reporting at
**https://github.com/exokor/memda/security/advisories/new** (enable it from the repository's
Security tab if the link does not open a form).

Include, where you can:

- the affected component (CTM server, Memda daemon, MCP server, installer, a bundled skill) and version or
  commit (`package.json` `version`, `git rev-parse HEAD`);
- the macOS and Node.js versions;
- steps to reproduce, the impact you expect, and whether it needs a local process, a paired remote device,
  or no access at all;
- any logs, with secrets and personal data removed.

We aim to acknowledge a report within a few working days. We will keep you informed while we confirm and fix the
issue, and we credit reporters in the release notes unless you prefer not to be named.

## Supported versions

The project is pre-1.0. Security fixes are made on `main` and released in the latest published version
(see [`CHANGELOG.md`](CHANGELOG.md)). Older releases do not get backports; update to the latest version.

## What is in scope

CTM and Memda are local tools that run on your own machine, with your own user's privileges, and drive coding
agents that can run commands. In scope, for example:

- an authentication or authorization bypass on a non-loopback request (a remote device reaching an API
  without being paired, a missing scope check, a skipped Origin check);
- a way for a web page or another local user to reach the loopback APIs (DNS rebinding, cross-site requests);
- leaking secrets (provider keys, tokens) into logs, the dashboard, sessions or MCP responses;
- the approval and shell-parsing layers approving something their rules say they would block;
- server-side request forgery through a Memda fetch or ingestion path;
- path traversal or arbitrary file write in an API, in the installer, or in a plugin or skill loader.

Out of scope: an attacker who already runs code as your user, or who can already read your home directory
(local SQLite databases and `.env` are readable by that user by design); the behavior of the third-party agent
CLIs and model providers CTM launches; findings that need you to expose the service on an untrusted network
against the guidance below.

## Security-relevant design

These are properties of the code at the time of writing. If one of them does not hold, that is a bug to
report.

- **Loopback by default.** CTM binds to `127.0.0.1` and Memda to `127.0.0.1` (`MEMDA_HOST`). CTM accepts
  `CTM_HOST` only when it is a loopback address, `localhost`, or a specific Tailscale address
  (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`); a wildcard bind (`0.0.0.0`, `::`) is refused and CTM falls back to
  loopback (`packages/ctm/lib/transport-security.js`, `packages/ctm/lib/server-config.js`).
  The browser talks only to CTM, which proxies `/api/memda/*` to the Memda daemon.
- **Local versus remote requests.** A request counts as local only when the peer is loopback, no proxy or
  tunnel forwarding header is present, and any `Origin` and `Host` are loopback too
  (`packages/shared/request-provenance.js`). Requests through a tunnel (Microsoft Dev Tunnels, Cloudflare Tunnel,
  Tailscale) are therefore treated as remote even though the socket peer is local.
- **Remote access needs a paired device.** Non-local requests to CTM need a device token (header, cookie or
  WebSocket ticket) issued by QR-code pairing, are scoped, rate limited, and require a step-up for mutating
  routes (`packages/ctm/server/http/auth.js`). The Cloudflare Tunnel option can additionally verify a Cloudflare
  Access JWT (`packages/ctm/lib/cloudflare-access.js`). Expose the service to a network only through one of
  these paths, never by port-forwarding the raw listener.
- **Memda API.** Local requests are accepted; anything else needs `Authorization: Bearer $MEMDA_API_TOKEN`,
  except a short list of public ingress routes (health, webhook, feedback and telemetry ingest). A present but
  invalid `Origin` is rejected before any auth or routing (`packages/agent/http/auth.js`).
- **Secrets stay local.** Provider keys and settings from the setup page are written to `.env` at the repository
  root (see `.env.example`), databases and logs go to `~/.memda/data`. Worker sessions launched by CTM have the
  CTM and Memda API tokens stripped from their environment (`WORKER_STRIPPED_TOKEN_KEYS` in
  `packages/ctm/lib/agent-presets.js`). Network traffic goes only to the LLM providers and integrations you
  configure.
- **Approvals.** Permission prompts from agent CLIs are surfaced for you to answer. The optional Shadow Approver
  parses Bash commands with tree-sitter, carries risk levels and a blocklist, and writes an audit ledger; it is
  an assistance layer, not a sandbox. Review what you let it auto-answer.
- **Outbound fetches.** The agent's `http_fetch` skill tool (`packages/agent/skills/tool-executor.js`)
  fetches through `createSafeFetch` in `packages/agent/security/ssrf.js` with a DNS resolver: it refuses,
  before sending anything, a URL whose host is or resolves to a loopback, RFC 1918, link-local (including
  `169.254.169.254`), `100.64.0.0/10` or `0.0.0.0/8` address, `::`, an IPv6 loopback, unique-local
  (`fc00::/7`) or link-local (`fe80::/10`) address, an IPv4 address carried inside IPv6 (mapped,
  compatible or NAT64) that is any of these, or `localhost` / `*.localhost`, and it re-checks every
  redirect hop. The check resolves the name and then lets the fetch resolve it again, so a host that
  answers DNS differently between the two lookups is not covered. The `shell_exec` skill tool runs only
  `ls`, `cat`, `head`, `tail`, `grep`, `wc`, `date`, `echo` and `jq`, each from a fixed absolute
  path, refuses a command given as a path, and does not offer `curl` or `find`.
  The `web_fetch` tool (`packages/agent/tools/web-fetch-guard.js`) applies the same private-address
  check on every hop (unless `CTM_NETWORK_PRIVATE_GRANTS` names that exact `host:port`) and pins the checked
  address for the connection. Separately, an opt-in network
  policy (`CTM_NETWORK_MODE=local-only|allowlist|audit`; the default is unrestricted) restricts egress
  by host: the in-process guard in `packages/shared/network/external-network-guard.js` patches Node's
  `net`/`http`/`tls`/`fetch`, and `assertUrlAllowedByNetworkPolicy` in
  `packages/agent/tools/local-tools.js` applies the same policy to `web_fetch`, `web_search` and
  `open_url`. Other Memda URL fetching (configured providers, integrations, MCP servers) is not filtered
  by private address range.
- **Plugins and skills run with your privileges.** Plugins listed in `~/.memda/config.json` or `MEMDA_PLUGINS`,
  and skills (`SKILL.md` directories), execute code on your machine. Install only ones you trust.
- **Project skills need approval.** A command a repository defines in its own `.memda/skills.json` does not
  run until you approve it through the permission prompt, which shows the command. The approval is bound to
  that exact definition (name, command, working directory and environment): if any of them changes, you
  are asked again. The check is repeated right before the command runs, so a definition edited after you
  approved it is not run. A definition with `confirm: true` asks every time. Bundled skills and your own
  skill directories are not affected (`packages/agent/tools/project-skill-approval.js`).
- **LAN listener.** When a machine holds a pool credential (it has joined a machine pool), CTM also
  serves https on its private IPv4 addresses for pool members only, on the primary port + 10
  (`CTM_LAN_PORT` overrides it). This is on by default; set `CTM_LAN_DIRECT=0` (or `false`, `no`,
  `off`) to open no LAN listener (`packages/ctm/lib/lan-direct-flag.js`, `packages/ctm/lib/lan-listener.js`).
- **Location.** Memda does not look up your location from your IP address unless you set
  `MEMDA_IP_LOCATION_LOOKUP=1`. When it is on, a location question with no known location sends your
  public IP to third-party geolocation services (ipinfo.io, ipwho.is, ipapi.co, api.ipwho.org, or
  `MEMDA_IP_LOCATION_URL`); when it is off, no such request is made.
- **Telemetry server.** A Memda instance run as a telemetry server (`MEMDA_TELEMETRY_SERVER=1`) requires
  `MEMDA_TELEMETRY_SECRET` for its read and admin routes (summary, feedback, events, storage, cleanup):
  they answer 503 when no secret is configured and 401 for a wrong key, and the key is compared in
  constant time. Ingest and feedback upload stay public.
- **Client configuration.** On first run Memda registers itself as an MCP server with the coding clients it finds and
  adds a short memory-routing block to `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. Set
  `MEMDA_MCP_AUTO_CONFIG=0` to opt out.

## Hardening tips

- Keep `CTM_HOST` at its default. If you need access from a phone, use the built-in pairing with Tailscale or a
  tunnel, and revoke devices you no longer use.
- Set `MEMDA_API_TOKEN` if you expose the Memda listener to anything other than the local CTM.
- Do not share `~/.memda/data`, `.env` or session transcripts: they contain your conversations and keys.
- Run `npm audit` and keep Node.js current; the installer's `doctor` command checks the basics.
