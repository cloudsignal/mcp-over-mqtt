# @cloudsignal/mcp-over-mqtt — AI Integration Guide

> Model Context Protocol (MCP) tool servers and clients that run over an MQTT 5
> broker instead of stdio or HTTP+SSE. An `MCPServer` exposes named tools (same
> tool schemas, arguments, and responses as Anthropic MCP); an `MCPClient` (an
> agent or LLM runtime) discovers and calls them. The broker enforces a per-tool
> ACL bound to each caller's identity, so a compromised agent can only invoke the
> tools it was authorized for — authorization happens on the wire, not in your
> application code. Use this when AI agents need to call shared tools with
> guaranteed delivery (QoS 1/2), offline recovery, streaming progress, and
> broker-level authorization. It shares a namespace and ACL model with
> `@cloudsignal/agent` (A2A over MQTT), so agent-to-agent messaging and tool
> calls coexist on one broker.

## Install

```bash
npm install @cloudsignal/mcp-over-mqtt @cloudsignal/mqtt-client
```

`@cloudsignal/mqtt-client` (>=2.2.0) is a **peer dependency** — it is not bundled.
You must install it alongside this package or connections will fail to resolve.

## Choose your auth mode — ASK THE USER FIRST

This package connects via the CloudSignal token service (`connectWithToken`), so
both server and client take a `credentials` object. Before writing connection
code, ASK THE USER which mode applies — do not assume:

1. **External identity provider** (Supabase / Clerk / Auth0 / Firebase) — the
   user already has an IdP JWT:
   ```ts
   credentials: {
     orgId: 'org_k7xm4pqr2n5t',
     externalToken: '<IdP JWT>',
     tokenServiceUrl: 'https://auth.cloudsignal.app',
   }
   ```

2. **Secret key** (server-side only — NEVER ship an `sk_...` key to a browser):
   ```ts
   credentials: {
     orgId: 'org_k7xm4pqr2n5t',
     secretKey: 'sk_your_secret_key',
     userEmail: 'mcp-server@gtm.cloudsignal.app',
     tokenServiceUrl: 'https://auth.cloudsignal.app',
   }
   ```

> Note: this package does NOT accept raw `username` / `password` direct
> credentials — it always authenticates through the token service. Provide
> EITHER `externalToken` OR `secretKey` + `userEmail`. `orgId` and
> `tokenServiceUrl` are always required. MCP servers run server-side, so secret
> key (mode 2) is the common choice for a server; agents/clients use whichever
> identity your runtime holds.

## Quick start

### First-time provisioning: assign the `agent_id` claim BEFORE `start()`

A new identity connects successfully but holds **no `agent_id`**, so every ACL
rule with `"binding": "agent_id"` fails closed for it until the claim is
assigned.

`agent_id` used to be filled in automatically from the local part of a
`@gtm.cloudsignal.app` address. That was removed: the address is not proof of
anything, and `agent_id` is a bindable authorization identifier. Deriving one
from an unverified address handed out authorization nobody had granted.
Assignment is now explicit, which also means `scout` and `scout-channel` can be
separate identities instead of collapsing onto one rule.

**`start()` is too late, and it cannot give you what you need anyway.** The
identity row does not exist until a token is created, and `start()` both
creates the token and connects, returning `void`: it never surfaces the MQTT
username the claims API is addressed by. Worse, authorization decisions are
cached for up to five minutes, so an identity that connects before the claim is
written can keep behaving as though it has none long after the PATCH succeeds.

So provision out of band, once per identity, before that identity's first
`start()`.

**Step 1 depends on which auth mode the identity uses, and getting it wrong is
silent.** An identity row is keyed by `(organization, auth provider, provider
user id)`. Secret-key auth keys on the address; external-IdP auth keys on the
IdP's subject. They are **different rows**, so pre-creating with a secret key
and then starting with an IdP token assigns the claim to a row the agent never
connects as. The PATCH returns 200, the agent still fails closed, and nothing
says why.

Common to both branches:

```bash
ORG=org_k7xm4pqr2n5t
SK=sk_your_secret_key
```

**Step 1 — run ONE of these**, matching the `credentials` that identity will
pass to `start()`.

Secret-key identities (`credentials: secretKey + userEmail`):

```bash
CREATED=$(curl -sS -X POST https://auth.cloudsignal.app/v2/tokens/create \
  -H 'Content-Type: application/json' \
  -d "{\"organization_id\":\"${ORG}\",
       \"secret_key\":\"${SK}\",
       \"user_email\":\"scout@gtm.cloudsignal.app\"}")
```

External-IdP identities (`credentials: externalToken`). Use that same
identity's real IdP JWT, the one its runtime will hold at `start()`:

```bash
CREATED=$(curl -sS -X POST https://auth.cloudsignal.app/v2/tokens/exchange \
  -H 'Content-Type: application/json' \
  -d "{\"organization_id\":\"${ORG}\", \"token\":\"${IDP_JWT}\"}")
```

**Step 2** — both branches return the same shape. The claims API takes the BARE
username, so strip the `@<org>` suffix from `mqtt_credentials.username`
(`"<generated>@org_k7xm4pqr2n5t"`):

```bash
USERNAME=$(echo "$CREATED" | jq -r '.mqtt_credentials.username' | sed "s/@${ORG}\$//")
```

**Step 3** — assign the claim. Use an administrative credential here; this
example uses the organization secret key. The claims API accepts an `sk_` (or
legacy `cs_`) key or a dashboard session for an organization you are a member
of. It does **not** accept the end user's IdP token, so an external-IdP identity
still needs an administrative credential for this step even though step 1 used
its JWT:

```bash
curl -sS -X PATCH \
  "https://api.cloudsignal.app/v2/users/${USERNAME}/claims" \
  -H "Authorization: Bearer ${SK}" \
  -H 'Content-Type: application/json' \
  -d '{"agent_id": "scout"}'
```

Step 3 returns the identity's full claim set. **Confirm `agent_id` is present
before starting the agent** -- a silent 404 here means the username was not
stripped correctly, and the agent would then start with no claim and fail closed
on every rule.

Whichever branch you used, step 1 already issued a live credential for that
identity. `start()` reissues rather than creating a second row, so the claim
carries over: the refresh fills only keys the row lacks and never replaces one
it holds.

Then `client.start()` as usual. Reissuance preserves the claim: the credential
refresh fills only keys the row lacks and never replaces one it holds, so the
assignment survives every later `start()` and every token rotation. Provision
once, not per run.

The value is what the `agents` list in your ACL rules matches on, so it must
equal the name used there (`scout`, `analyst`, `operator` in the examples
below). Other claims are untouched by the merge;
`DELETE /v2/users/{username}/claims/agent_id` removes one.

One claim per identity. If a channel bridge needs its own rule, give it its own
`agent_id` rather than reusing the agent's.

### Server — define and serve tools

```ts
import { MCPServer, defineTool } from '@cloudsignal/mcp-over-mqtt';

const queryWatchConfigs = defineTool({
  name: 'query_watch_configs',
  description: 'List active watch configurations',
  input_schema: {
    type: 'object',
    properties: { platform: { type: 'string' } },
    additionalProperties: false,
  },
  allowed_callers: ['scout', 'analyst'], // advisory; the broker ACL enforces it
  handler: async (args, ctx) => {
    // ctx.call_id and ctx.client identify the caller
    console.log(`[${ctx.client}] querying with`, args);
    return { configs: [] }; // return real data from your DB
  },
});

const server = new MCPServer({
  name: 'gtm-mcp-server',
  namespace: 'gtm',               // optional; default 'a2a/v1' (shared with A2A)
  tools: [queryWatchConfigs],
  broker: 'mqtts://connect.cloudsignal.app:8883',
  credentials: {
    orgId: 'org_k7xm4pqr2n5t',
    secretKey: 'sk_your_secret_key',
    userEmail: 'mcp-server@gtm.cloudsignal.app',
    tokenServiceUrl: 'https://auth.cloudsignal.app',
  },
});

await server.start();
// ... later, on shutdown:
// await server.stop();
```

### Client — call a tool

```ts
import { MCPClient } from '@cloudsignal/mcp-over-mqtt';

const client = new MCPClient({
  clientId: 'scout',              // this identity is what the broker ACL binds to
  namespace: 'gtm',               // must match the server's namespace
  broker: 'mqtts://connect.cloudsignal.app:8883',
  credentials: {
    orgId: 'org_k7xm4pqr2n5t',
    secretKey: 'sk_your_secret_key',
    userEmail: 'scout@gtm.cloudsignal.app',
    tokenServiceUrl: 'https://auth.cloudsignal.app',
  },
});

await client.start();

const result = await client.call('query_watch_configs', { platform: 'reddit' });
console.log(result);

// await client.stop();
```

### Streaming tool

A tool opts into streaming with `supports_streaming: true` and emits partials via
`ctx.stream`. The client passes `onStream`:

```ts
const crawl = defineTool({
  name: 'crawl_site',
  description: 'Crawl a website, emitting progress',
  supports_streaming: true,
  input_schema: { type: 'object', properties: { url: { type: 'string' } } },
  handler: async ({ url }, ctx) => {
    for (let i = 0; i < 10; i++) {
      await ctx.stream?.(`Crawled ${i * 10}%`);
      await new Promise((r) => setTimeout(r, 500));
    }
    return { url, pages_scraped: 42 };
  },
});

// client side:
const final = await client.call('crawl_site', { url: 'https://example.com' }, {
  onStream: (partial) => console.log('progress:', partial),
  timeoutMs: 120_000,
});
```

## API

All exports from `@cloudsignal/mcp-over-mqtt`:

### `defineTool(def): Tool`
Identity factory for type inference. Fields:
- `name: string` — tool name (no `/`, `+`, or `#`).
- `description: string`
- `input_schema: Record<string, unknown>` — JSON Schema for arguments.
- `output_schema?: Record<string, unknown>`
- `supports_streaming?: boolean` — default `false`. Enables `ctx.stream`.
- `requires_auth?: boolean` — default `true`.
- `allowed_callers?: readonly string[]` — advisory hint published on the Tool
  Card; actual enforcement is the broker ACL.
- `version?: string`
- `handler: (args, ctx: ToolContext) => Promise<unknown>`

`ToolContext` = `{ call_id: string; client: string; stream?: (content: string | Record<string, unknown>) => Promise<void> }`.

### `new MCPServer(opts)`
`MCPServerOptions`: `name`, `namespace?` (default `'a2a/v1'`), `tools: Tool[]`,
`broker`, `credentials`, `client?` (reuse an existing connection handle),
`logger?`, `clientIdPrefix?`, `debug?`, `useSharedSubscription?` (default `true`
— load-balances calls across server instances via MQTT shared subscriptions).
- `await server.start()` — connects, publishes retained Server Card + Tool Cards,
  subscribes to each tool's call topic. Idempotent (warns on double-start).
- `await server.stop()` — publishes offline cards and disconnects.
- `server.isOnline: boolean`, `server.name`, `server.namespace`, `server.topics`.

### `new MCPClient(opts)`
`MCPClientOptions`: `clientId`, `namespace?` (default `'a2a/v1'`), `broker`,
`credentials`, `client?`, `logger?`, `debug?`, `defaultTimeoutMs?` (default
`30000`).
- `await client.start()` — connects and subscribes to its response topic.
- `await client.call<T>(toolName, args, opts?): Promise<T>` — invokes a tool and
  resolves with its `result`. On a tool error it throws. `CallOptions`:
  `{ timeoutMs?: number; onStream?: (content) => void }`.
- `await client.getToolCard(toolName, timeoutMs?): Promise<ToolCard | null>` —
  fetch a retained Tool Card for discovery.
- `await client.stop()` — rejects outstanding calls and disconnects.
- `client.clientId`, `client.namespace`, `client.topics`.

### `credentials` (`MqttCredentials`)
`{ orgId: string; secretKey?: string; userEmail?: string; externalToken?: string; tokenServiceUrl: string }`.
Provide EITHER `externalToken` OR `secretKey` + `userEmail`.

### Helpers & types
- `buildTopics(namespace)` → topic builder (`toolCall`, `toolCard`, `serverCard`,
  `clientResponses`, `toolStream`, `sharedToolCall`, …).
- `normalizeNamespace(ns)` → trimmed namespace string.
- `buildToolCard(tool, serverName, namespace, sdkVersion, status)` → `ToolCard`.
- `VERSION` constant.
- Types: `Tool`, `ToolContext`, `ToolCard`, `ServerCard`, `CallRequest`,
  `CallResponse`, `CallStatus`, `CallErrorType`, `StreamMessage`,
  `StreamMessageType`, `Topics`, `MCPServerOptions`, `MCPClientOptions`,
  `CallOptions`, `MCPServerLogger`, `MCPClientLogger`.

## Rules for AI code generation

1. **Ask the user for the auth mode first** (external IdP token vs. secret key)
   before writing any connection code. Do not guess.
2. **Never ship an `sk_...` secret key to the browser.** MCP servers are
   server-side processes; keep secret keys on the server. For browser clients,
   use an external IdP `externalToken`.
3. **Install the peer dependency.** Always include `@cloudsignal/mqtt-client`
   (>=2.2.0) in the install line — it is not bundled and connections fail
   without it.
4. **Use the real API.** Import `MCPServer`, `MCPClient`, and `defineTool` from
   `@cloudsignal/mcp-over-mqtt`. Do NOT use raw `mqtt.js` (`mqtt.connect`,
   `client.on('message')`, `client.publish`). Tools are defined with
   `defineTool` and served via `new MCPServer({ tools }).start()`; calls go
   through `client.call(name, args)`.
5. **Credentials use `orgId` (not `organizationId`) and require
   `tokenServiceUrl`.** Provide EITHER `externalToken` OR `secretKey` +
   `userEmail`. There is no raw username/password path in this package.
6. **Match namespaces.** Client and server must share the same `namespace` to
   talk; default is `'a2a/v1'`.
7. **Use canonical CloudSignal hosts** (below). There is no `cloudsignal.com`.
   Org ids are `org_` + 12 chars (e.g. `org_k7xm4pqr2n5t`).
8. **Streaming requires both sides.** Set `supports_streaming: true` on the tool
   and pass `onStream` in `client.call(...)`.

## Hosts

- **Native MQTT-over-TLS broker** (servers and Node clients): `mqtts://connect.cloudsignal.app:8883`
- **Browser / WebSocket broker**: `wss://connect.cloudsignal.app:18885/` (trailing slash required)
- **Token service** (`tokenServiceUrl`, all `/v2/tokens/*`): `https://auth.cloudsignal.app`
- **Management API**: `https://api.cloudsignal.app`
- **REST publish**: `https://rest-publisher.cloudsignal.app`
