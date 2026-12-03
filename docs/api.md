# API reference

Everything consumers use. All endpoints except `/api/health` take a keyhall token:

```
Authorization: Bearer kh_...
```

| Status | Meaning |
|---|---|
| `401` | No token. On `/mcp`, also an invalid, expired or revoked token: sign in again (OAuth clients do it on their own) or paste a new token. |
| `403` | On the REST endpoints (`/api/proxy`, `/api/secrets`), an invalid, expired or revoked token: create a new token. On every endpoint, a token over its rate limit (600 requests per minute) or an operation outside the token's reach: retrying with the same token won't help. |
| `404` | The connection or secret doesn't exist within the token's reach. |
| `409` | Ambiguous name: the same secret name exists in several reachable projects. Add the project. |

The panel's own API (`/api/admin/*`, `/api/auth/*`, `/api/setup`) is internal and may change
between versions.

## MCP

```
POST https://<host>/mcp
```

[Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http),
stateless. Supports `initialize`, `tools/list` and `tools/call`.

Tool names are `<connection>__<tool>`, or `<project>__<connection>__<tool>` when the token reaches
more than one project. Names longer than 50 characters are shortened to fit clients that cap
tool names at 64 characters (including their own prefix); keyhall maps them back on
`tools/call`.

When the token reaches secrets marked "Readable by agents", two more tools appear:

| Tool | Arguments | Returns |
|---|---|---|
| `keyhall__list_secrets` | none | Names, projects and descriptions of readable secrets (no values). |
| `keyhall__get_secret` | `name`, plus `project` when the token reaches several projects | The current value. The read is logged. |

The connection name `keyhall` is reserved for these.

### Signing in by OAuth

Clients that speak the [MCP authorization spec](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization)
(agentes.chat, Claude, Cursor and others) can connect with just the URL, no token pasted:

1. Without a token, `/mcp` answers `401` with
   `WWW-Authenticate: Bearer resource_metadata="https://<host>/.well-known/oauth-protected-resource/mcp"`.
2. The client reads the resource metadata and the server metadata
   (`/.well-known/oauth-authorization-server`), registers itself at `/oauth/register` (dynamic
   client registration, public clients only) and opens `/oauth/authorize` with PKCE S256.
3. You sign in to the panel (password or Google) and choose what the client reaches, like a
   token: a scope, a project or the organization, and the tool mode.
4. The client exchanges the code at `/oauth/token` and gets a regular keyhall token named
   `<client> (OAuth)`. It shows on the Tokens page; revoking it there makes the client sign in
   again (an invalid token on `/mcp` answers `401` with `error="invalid_token"`).

The authorization page is always the panel's address (`BETTER_AUTH_URL`). If clients reach
`/mcp` through another address (e.g. a public host that only forwards `/mcp`), that host must
also forward `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`,
`/oauth/register` and `/oauth/token`; the panel itself can stay private, as long as the browser
that approves can reach it.

### Code Mode

Tokens in Code Mode list two tools instead:

| Tool | Arguments | Returns |
|---|---|---|
| `search` | `query`, optional `limit` (default 10, max 50) | Matching tools: name, description, and input (and output, when known) as TypeScript types. A connection prefix as `query` lists that connection's tools. Ranking is by matching words, so a tool named unlike the query can be missed; `tools()` covers that. |
| `execute` | `code` | The JSON of the value the code returns, followed by its `console.log` output. |

`code` is the body of an async function. `await call("<tool name>", { ...input })` calls a tool
and returns its result: structured content when the tool gives it, otherwise its text, parsed as
JSON when possible. A failed call throws an `Error`.

```js
const apps = await call("dokploy__application-search", { name: "web" })
const stopped = apps.items.filter((a) => a.applicationStatus !== "running")
for (const a of stopped) await call("dokploy__application-start", { applicationId: a.applicationId })
return stopped.map((a) => a.name)
```

`await tools(prefix?)` returns the whole catalog the token reaches, or the tools whose name
starts with `prefix`, as `{ name, description, input }` with `input` as a TypeScript type. The
code filters it by its own criteria, and only what it returns reaches the model:

```js
return (await tools()).filter((t) => /mail|send/i.test(`${t.name} ${t.description}`)).map((t) => t.name)
```

Each call goes through the same checks as a direct `tools/call`. The code runs in QuickJS
compiled to WebAssembly, with no network, file system, timers or process access: `call()` is
its only way out, besides reading the catalog with `tools()`. Limits per run: 60 seconds, 100 calls
(`tools()` doesn't count), 128 MB of memory, 4 runs at a time;
output over 24,000 characters is cut.

`/mcp/<scope-slug>` is still accepted for consumers configured with older versions. The token
must belong to that scope. The slug `admin` is reserved for `/mcp/admin`.

## Admin MCP (`/mcp/admin`)

```
POST https://<host>/mcp/admin
```

Stateless Streamable HTTP control-plane endpoint for **Admin MCP tokens** (created from **Tokens**
with type **Admin MCP** or via OAuth with scope `mcp:admin` and resource metadata at
`/.well-known/oauth-protected-resource/mcp/admin`).

| Tool | Purpose | Governance (`provisioner` / `direct`) |
|---|---|---|
| `admin__list_projects` | List projects reachable by the token | Read-only |
| `admin__list_catalog` | Search the built-in catalog by `query` / `category` | Read-only |
| `admin__list_connections` | List sanitized connections (never reveals secret values) | Read-only |
| `admin__list_scopes` | List reachable scopes with connections and `allowedTools` | Read-only |
| `admin__create_connection` | Create catalog MCP, custom MCP/API (SSRF-checked), `stdio` (when enabled), or pending handoff (`credentialsPending: true`) | Catalog MCP: immediate · Custom URL: approval / direct · `stdio`: always approval |
| `admin__validate_connection` | Connect & verify a connection (`connected`, `authorize`, `awaiting_credentials`, or `error`) | Read/connect (SSRF-checked) |
| `admin__list_connection_tools` | List tools exposed by a reachable connection | Read-only |
| `admin__update_scope_connections` | Replace a scope's connections and per-connection `allowedTools` (preserving secrets and skills) | Approval / direct |
| `admin__delete_connection` | Delete a reachable connection (stopping `stdio` if running) | Approval / direct |

### Out-of-band credentials handoff

Pass `credentialsPending: true` (and optional `notify: true | false`, defaulting to `true` for
`provisioner`) to `admin__create_connection` when the required API key, header, `stdio` secret, or
native OAuth client is not yet in the vault. KeyHall creates the connection in `pending` state,
returns `{ connection, status: "awaiting_credentials", setupUrl }`, and optionally sends a
`connection.credentials_needed` notification (with no secret values) to enabled channels. Opening
`setupUrl` (`/#connections?setup=<id>`) as an admin opens the credential dialog, saves the secret
encrypted in the project's vault via `{{secret:NAME}}`, and connects automatically.

## Secrets

Reads secrets reachable by the token: those of its organization, of its project, or picked in
its scope. Every read is logged in the secret's history with the token's name.

### List

```bash
curl https://<host>/api/secrets -H "Authorization: Bearer kh_..."
```

```json
[{ "name": "STRIPE_KEY", "project": "shop", "description": "Live key", "version": 3 }]
```

Filter by project with `?project=<slug>`.

### Read one

```bash
curl https://<host>/api/secrets/STRIPE_KEY -H "Authorization: Bearer kh_..."
curl https://<host>/api/secrets/shop/STRIPE_KEY -H "Authorization: Bearer kh_..."
```

```json
{ "name": "STRIPE_KEY", "project": "shop", "version": 3, "value": "sk_live_..." }
```

### All of them as environment variables

`?format=env` returns `NAME='value'` lines, shell-quoted:

```bash
# load into the current shell
set -a; source <(curl -fsS "https://<host>/api/secrets?format=env" -H "Authorization: Bearer $KEYHALL_TOKEN"); set +a

# or into a file for docker --env-file / systemd
curl -fsS "https://<host>/api/secrets?format=env&project=shop" \
  -H "Authorization: Bearer $KEYHALL_TOKEN" > .env
```

Combine with `?project=` when the same name exists in several projects (otherwise `409`).

## Proxy

Calls an **HTTP API connection** with keyhall injecting the stored key:

```
<METHOD> https://<host>/api/proxy/<project>/<connection>/<path>?<query>
```

```bash
curl https://<host>/api/proxy/shop/stripe/v1/customers?limit=3 \
  -H "Authorization: Bearer kh_..."
```

- Method, query string, body, `content-type` and `accept` are forwarded; the response status,
  `content-type` and body come back.
- With an OpenAPI spec, only operations in the spec pass, and only those allowed in the token's
  scope. Without a spec, the scope must include the connection with all tools.
- Paths that would escape the connection's base URL are refused. Requests time out after 30
  seconds.

## Health

```bash
curl https://<host>/api/health
```

```json
{ "ok": true, "version": "0.1.0" }
```

No authentication. Use it for uptime checks and load balancers.
