# @cloudsignal/mcp-over-mqtt

**MCP over MQTT** — a reference implementation of the Model Context Protocol
using MQTT 5 as the transport, with a draft protocol spec. Ships with
broker-enforced per-tool ACL (identity-bound) so a compromised agent can
only call tools it's authorized for — enforcement is at the wire, not in
application code.

- **Protocol-first:** [SPEC.md](./SPEC.md) defines the wire protocol.
- **Production-validated:** running in the CloudSignal GTM agent system.
- **Broker-agnostic API:** designed for any MQTT 5 broker. v1.0 will verify EMQX, HiveMQ, Mosquitto.
- **Companion to `@cloudsignal/agent`:** shares the same namespace and ACL model — A2A + MCP on a single broker.

## Install

```bash
npm install @cloudsignal/mcp-over-mqtt @cloudsignal/mqtt-client
```

## Before your first `start()`: assign `agent_id`

Every identity needs an `agent_id` claim assigned **before it first connects**,
or it fails closed on every ACL rule that binds to one. `start()` cannot do this
for you and the claim is never inferred from the email address. It is a one-time
step per identity, and the pre-connect call differs between secret-key and
external-IdP identities. Full recipe: [PROMPT.md](./PROMPT.md#first-time-provisioning-assign-the-agent_id-claim-before-start).

Both quickstarts below call `start()` directly, so read them as the shape of the
code and not as a first run.

## Quickstart — server

```ts
import { MCPServer, defineTool } from '@cloudsignal/mcp-over-mqtt';

const queryWatchConfigs = defineTool({
  name: 'query_watch_configs',
  description: 'List active watch configurations',
  input_schema: {
    type: 'object',
    properties: {
      platform: { type: 'string' },
    },
    additionalProperties: false,
  },
  allowed_callers: ['scout', 'analyst'],
  handler: async (args, ctx) => {
    console.log(`[${ctx.client}] querying with`, args);
    // return real data from your DB
    return { configs: [] };
  },
});

const server = new MCPServer({
  name: 'gtm-mcp-server',
  namespace: 'gtm',
  tools: [queryWatchConfigs],
  broker: 'mqtts://connect.cloudsignal.app:8883',
  credentials: {
    orgId: 'org_...',
    secretKey: 'sk_...',
    userEmail: 'mcp-server@gtm.cloudsignal.app',
    tokenServiceUrl: 'https://auth.cloudsignal.app',
  },
});

await server.start();
```

## Quickstart — client

```ts
import { MCPClient } from '@cloudsignal/mcp-over-mqtt';

const client = new MCPClient({
  clientId: 'scout',
  namespace: 'gtm',
  broker: 'mqtts://connect.cloudsignal.app:8883',
  credentials: { /* same shape as server */ },
});

await client.start();

const result = await client.call('query_watch_configs', { platform: 'reddit' });
console.log(result);
```

## Streaming

Tools that want to emit intermediate output:

```ts
const longRunning = defineTool({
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
```

Client subscribes to the stream:

```ts
const result = await client.call('crawl_site', { url: 'https://example.com' }, {
  onStream: (partial) => console.log('progress:', partial),
  timeoutMs: 120_000,
});
```

## Security — the real story

The unique value: broker-level per-tool ACL. ACL v2 policy example:

```json
{
  "rules": [
    { "topic": "gtm/mcp/tools/query_watch_configs/call",
      "action": "pub", "binding": "agent_id",
      "agents": ["scout", "analyst"] },
    { "topic": "gtm/mcp/tools/create_social_post/call",
      "action": "pub", "binding": "agent_id",
      "agents": ["operator"] },
    { "topic": "gtm/mcp/clients/{$self}/responses",
      "action": "sub", "binding": "agent_id" }
  ]
}
```

Scout CANNOT call `create_social_post` — the broker rejects the publish.

`binding: agent_id` matches against the identity's `agent_id` claim, which you
assign explicitly once per identity, **before its first `start()`**:

```bash
# Pre-create the identity first, using the mode it will connect with:
#   secret key  -> POST /v2/tokens/create   {organization_id, secret_key, user_email}
#   external IdP-> POST /v2/tokens/exchange {organization_id, token}
# These key different rows, so the wrong one assigns the claim to a row the
# agent never connects as. Both return mqtt_credentials.username as
# "<generated>@org_k7xm4pqr2n5t"; the claims API takes the BARE username, so
# strip the "@<orgId>" suffix first.
curl -X PATCH "https://api.cloudsignal.app/v2/users/${MQTT_USERNAME}/claims" \
  -H "Authorization: Bearer sk_your_secret_key" \
  -H "Content-Type: application/json" \
  -d '{"agent_id": "scout"}'
```

An identity with no `agent_id` fails closed on every rule above, which is the
intended default. The claim is never inferred from the email address: an
address is not proof of identity, and `agent_id` decides what the identity may
publish. Assign it before connecting, not after: authorization decisions are
cached for up to five minutes. Reissuance preserves the claim, so this is a
one-time step per identity, not per run. Full flow: see PROMPT.md.
No application-layer trust needed. An exploited agent can only touch tools
it was authorized for.

## Protocol

See [SPEC.md](./SPEC.md) — topic structure, Tool Card schema, call/response
envelopes, security model, MQTT 3.1.1 compatibility, interop with A2A over MQTT.

DRAFT spec, v0.1. Stabilized in v1.0.

## License

MIT
