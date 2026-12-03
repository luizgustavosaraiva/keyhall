# Security model

keyhall concentrates credentials, so it's worth knowing exactly what it protects and what it
doesn't. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## What is encrypted

| Data | How it's stored |
|---|---|
| OAuth tokens, client registrations and fixed headers of remote MCP connections | AES-256-GCM |
| Keys of HTTP API connections | AES-256-GCM |
| `env` of local (command) connections | AES-256-GCM |
| Secrets | Envelope encryption: each version has its own random data key (AES-256-GCM), and that key is encrypted with the master key |
| keyhall tokens (`kh_…`) | Hash only; shown once at creation |
| Passwords | Hash only (Better Auth's scrypt) |

Every encrypted value has its own random IV and an authentication tag, so tampering is detected.
The master key is `KEYHALL_ENCRYPTION_KEY`, which lives only in the environment, never in the
database. A copy of the database alone reveals no credential.

## What is not encrypted

Names, URLs, commands and command **arguments**, scope definitions, and audit data (who read
which secret, when). Don't put keys in a local connection's `args`: put them in `env`, or
reference a secret.

## Who can do what

- **The administrator** (panel account) can see and change everything, including revealing
  secrets. Sign-up is closed after the first account; the only way in from outside is an invitation link.
- **A member** (invited from **Team**) sees only what an admin granted, by name, and can't
  edit or reveal anything. Their tokens reach only those grants, checked on every call. An
  invitation link is the only credential until it's accepted: it works once, for 7 days, and
  keyhall stores only its hash, so send it over a channel you trust.
- **A token** reaches only its organization, project or scope (a member's: their grants). Within that reach, it can call
  tools, use the proxy for API connections (subject to the same operation allow-list and approval rules as MCP), and read
  secrets according to its **audience** (`mcp`, `rest`, or `both`):
  - Both OAuth MCP tokens and newly created manual tokens default to `audience: "mcp"` and are rejected (`403`) on
    `/api/secrets`; they can only read secrets marked **"Readable by agents"** through MCP tools.
  - Tokens with `audience: "rest"` can read all reachable secrets via `/api/secrets` (for CI/scripts) and are rejected
    (`403`) on `/mcp`. Only grant `rest` or `both` to trusted automation, not interactive AI agents.
- **Upstream credentials never reach consumers.** A consumer sees tool names and results, not
  the OAuth token or API key keyhall used. API requests and `/api/proxy` follow only same-origin
  redirects so custom auth headers (such as `X-API-Key`) never leak to another origin.

Tokens are rate-limited to 600 requests per minute each.

Tools marked for [approval](concepts.md#approval) run only after an admin approves that exact
call in the panel; the request, its arguments and the decision are kept. [Notification
channels](concepts.md#notifications) send who asked and which tool, and the arguments only where
you turn that on; their bot tokens and webhook URLs are encrypted with the master key.

### Code Mode

A token in Code Mode runs agent-written JavaScript inside keyhall, so the code runs isolated:

- in QuickJS compiled to WebAssembly, with a fresh memory per run;
- with no network, file system, timers, `process`, `require` or `WebAssembly`;
- with a single way out, `call()`, which goes through the same scope checks as a direct tool call.

Each run is limited to 60 seconds, 100 calls and 128 MB, and at most 4 run at a time.

Code Mode doesn't widen what a token reaches, but it lets an agent chain tools in one step. A
token that reaches both a secret readable by agents and a tool that sends data out (mail, an
HTTP API) could pass one to the other without the model seeing it. That's possible in the
other mode too, one call at a time. Keep those apart with scopes.

### Signing in on a phone

The account menu's **Sign in on a phone** shows a QR code. Scanning it opens the panel on the
phone with a session of its own. The code:

- can only be created by a signed-in administrator;
- works once and expires after 60 seconds;
- is stored only as a SHA-256 hash.

Attempts are limited to 10 per minute. The same dialog lists every signed-in device, and each one
can be signed out on its own. The QR code carries a sign-in link, so show it only to your own
camera.

## Local connections

A local connection runs a command you configure (`npx -y package`) **inside the keyhall
container** (or on the host, from source) as the unprivileged `node` user. The child process
gets only a minimal environment (`PATH`, `HOME` and similar) plus the `env` you set. However,
on Linux any process running under the same UID (`node`) can read the container's filesystem
(including the database file), reach the network, and inspect `/proc/1/environ` (where initial
process environment variables remain visible even after `process.env` is cleared at startup).

If you run local connections, prefer supplying `KEYHALL_ENCRYPTION_KEY_FILE` and
`BETTER_AUTH_SECRET_FILE` (e.g. Docker secrets) so keys do not appear in `/proc/1/environ`.
Note that because the child process runs under the same UID (`node`), it can still read files
accessible to `node` (including mounted key files and `keyhall.db`). Complete isolation requires
running `stdio` servers under a separate UID or container; otherwise treat adding a local
connection like installing software on the server and use only packages you trust. If you don't
need local connections, disable them with `KEYHALL_ALLOW_STDIO=false`.

## Admin MCP (`/mcp/admin`) guardrails

Control-plane tokens have dedicated security boundaries:

- **Control/data plane separation**: Admin MCP tokens require `permissions.admin` (`org:<id>` or
  `project:<id>`), and the owning account is checked on every request (`role === "admin"` and not
  banned). Data tokens cannot reach `/mcp/admin` (`403`), and Admin MCP tokens cannot reach `/mcp`,
  `/api/proxy/*`, or `/api/secrets/*` (`403`). The scope slug `admin` is reserved.
- **No plaintext credentials**: `/mcp/admin` rejects plaintext API keys, headers, and sensitive
  `stdio` env variables; only vault references (`{{secret:NAME}}`) or out-of-band handoff
  (`credentialsPending: true` → `/#connections?setup=<id>`) are accepted.
- **Anti-SSRF protection**: every custom URL (`mcp` or `api` endpoint and OpenAPI `specUrl`) is
  validated before creating, opening approvals, or connecting:
  - requires `https:` (allow `http:` only with `KEYHALL_ALLOW_INSECURE_CUSTOM_URLS=true`);
  - resolves DNS (`dns.lookup(..., { all: true })`) and blocks loopback (`127.0.0.0/8`, `::1`),
    RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), link-local/cloud metadata (`169.254/16`,
    `fe80::/10`), ULA (`fc00::/7`), CGNAT/Tailscale (`100.64/10`), and IPv4-mapped IPv6 addresses
    unless explicitly allowlisted in `KEYHALL_SSRF_ALLOW_HOSTS` (comma-separated hostnames).
- **Human approvals & auditability**: `stdio` connections always require human approval (and fail
  immediately when `KEYHALL_ALLOW_STDIO=false` without opening an approval). Under the
  `provisioner` policy, custom URLs, scope changes, and connection deletions also require single-use
  human approval bound to the canonical call arguments (`callKey`). Every request, decision,
  execution, and credential handoff is recorded in the Audit Log.
- **Safe OAuth callback & login redirects**: `/api/oauth/callback` still requires an authenticated
  admin session plus matching `oauthState` to exchange tokens (members always get `403`). When
  opened without a session, a valid `state` redirects to `/login?next=/api/oauth/callback?...`; the
  login page accepts only internal relative paths starting with `/` (never `//`, schemes, or
  external hosts) to prevent open redirects.

## Exposure

keyhall is designed to be safe on the internet (closed sign-up, setup code, hashed tokens, rate
limits). Still, the fewer places can reach it, the better. Prefer, in this order:

1. a private network (VPN, [Tailscale](deploy/tailscale.md));
2. a public HTTPS endpoint with a firewall allow-list;
3. a public HTTPS endpoint.

Never run it on the public internet without HTTPS.

## Keys and backups

- Lose `KEYHALL_ENCRYPTION_KEY` and every stored credential is gone. Keep a copy outside the
  server.
- Leak it together with a database copy and everything is exposed:
  [rotate it](operations.md#rotating-the-encryption-key) and rotate the upstream credentials.
- `BETTER_AUTH_SECRET` signs sessions. If it leaks, change it (everyone is signed out).
