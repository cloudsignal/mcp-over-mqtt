# MCP over MQTT — Draft Protocol Specification

**Status:** DRAFT — v0.1
**Date:** 2026-04-21
**Editor:** CloudSignal
**Companion:** `@cloudsignal/agent` SPEC.md (A2A over MQTT)

This document specifies a protocol for the Model Context Protocol (MCP) over
MQTT 5. It defines topic structure, message envelopes, tool discovery, call
semantics, streaming, and security considerations.

## 1. Scope

MCP as defined by Anthropic uses stdio or HTTP+SSE as transport. Both work,
but neither offers:

- Guaranteed delivery across unreliable networks (QoS 1/2)
- Offline recovery for tool calls
- Broker-level authorization (per-agent ACL on tool access)
- Shared infrastructure with agent-to-agent (A2A) messaging
- Native request/response correlation at the transport layer (MQTT 5 correlationData)

This spec extends MCP to run over MQTT 5, reusing the same primitives the
A2A over MQTT spec uses. Agents can call MCP tools on shared servers,
broker-enforced ACLs restrict which agent can call which tool, and multiple
MCP server instances can load-balance calls via MQTT shared subscriptions.

It is complementary to Anthropic's MCP (stdio / HTTP+SSE transports) — the
same tool schemas, arguments, and responses apply. Only the transport layer
changes.

## 2. Terminology

- **Tool** — a named capability with a JSON schema for arguments, exposed to AI agents (per Anthropic MCP).
- **MCP Server** — a process that serves one or more tools over MCP.
- **MCP Client** — an agent or LLM runtime that calls tools.
- **Tool Card** — retained metadata document describing a tool's identity, schema, and auth requirements. Analogous to A2A's Agent Card.
- **Namespace** — MQTT topic prefix scoping a set of MCP servers and tools. Default: `a2a/v1`, shared with A2A.

## 3. Topic Structure

All topics are prefixed by a namespace. Default: `a2a/v1`. This deliberately
shares the namespace with A2A — agents use both protocols on the same
broker with a single ACL policy.

| Topic | QoS | Retained | Direction | Purpose |
|---|---|---|---|---|
| `{ns}/mcp/servers/{server}/card` | 1 | Yes | Server → Broker | Server catalog (list of tools, versions, auth). LWT-aware. |
| `{ns}/mcp/tools/{tool}/card` | 1 | Yes | Server → Broker | Individual Tool Card (schema, description). |
| `{ns}/mcp/tools/{tool}/call` | 1 | No | Client → Server | Tool invocation request. Correlation via MQTT 5 `correlationData`. |
| `{ns}/mcp/clients/{client_id}/responses` | 1 | No | Server → Client | Responses land here when MQTT 5 `responseTopic` is set. |
| `{ns}/mcp/tools/{tool}/stream/{call_id}` | 0 or 1 | No | Server → Client | Streaming intermediate output (long-running tools). |
| `$share/mcp-tool-{tool}/{ns}/mcp/tools/{tool}/call` | 1 | No | Client → Server | Shared subscription — load-balances across server instances. |

Tool names and server names MUST NOT contain `/`, `+`, or `#`.

## 4. Tool Card

Published to `{ns}/mcp/tools/{tool}/card` as a retained message.

```json
{
  "version": "1",
  "tool": "query_watch_configs",
  "server": "gtm-mcp-server",
  "namespace": "gtm",
  "description": "Query active watch configurations for Scout.",
  "input_schema": {
    "type": "object",
    "properties": {
      "platform": { "type": "string", "enum": ["reddit", "x", "hackernews", "linkedin"] }
    },
    "additionalProperties": false
  },
  "output_schema": {
    "type": "object",
    "properties": {
      "configs": { "type": "array", "items": { "type": "object" } }
    }
  },
  "supports_streaming": false,
  "requires_auth": true,
  "allowed_callers": ["scout", "analyst"],
  "version_info": { "sdk": "0.1.0", "tool": "1.0.0" },
  "status": "online",
  "last_seen": "2026-04-21T10:00:00Z"
}
```

### Fields

- `version` — Tool Card schema version. v0.1 uses `"1"`.
- `tool` — Canonical tool name within the namespace.
- `server` — Parent MCP server name (for server-level grouping and ACL).
- `namespace` — Redundant with topic, useful for flat-subscriber scenarios.
- `description` — Human-readable description (passed to the LLM).
- `input_schema` — JSON Schema for call arguments. Same format as Anthropic MCP.
- `output_schema` — Optional JSON Schema for the response payload.
- `supports_streaming` — True if the tool emits intermediate output on `stream/{call_id}` before the final response.
- `requires_auth` — Informational; actual enforcement is at broker ACL.
- `allowed_callers` — Informational hint for documentation; actual enforcement is at broker ACL. Useful for the LLM's self-awareness ("this tool is for scouts only").
- `version_info.sdk` — Matching `@cloudsignal/mcp-over-mqtt` version.
- `version_info.tool` — Tool implementation version.
- `status` — `"online"` on publish, `"offline"` on LWT or graceful shutdown.
- `last_seen` — ISO 8601 timestamp.

### Server Card

Published to `{ns}/mcp/servers/{server}/card`. Aggregates tool identities:

```json
{
  "version": "1",
  "server": "gtm-mcp-server",
  "namespace": "gtm",
  "tools": ["query_watch_configs", "query_features", "query_pricing"],
  "version_info": { "sdk": "0.1.0" },
  "status": "online",
  "last_seen": "2026-04-21T10:00:00Z"
}
```

Clients subscribe to `{ns}/mcp/servers/+/card` (wildcards required) for server discovery. Subscribe to `{ns}/mcp/tools/+/card` for tool enumeration.

## 5. Call / Response

### Request: publish to `{ns}/mcp/tools/{tool}/call`

Payload:

```json
{
  "call_id": "uuid-v4",
  "arguments": { "platform": "reddit" },
  "client": "scout",
  "timestamp": "2026-04-21T10:00:05.123Z"
}
```

MQTT 5 properties:

- `correlationData` — binary representation of `call_id` (or a distinct correlation token)
- `responseTopic` — `{ns}/mcp/clients/{client_id}/responses`
- `contentType` — `application/json`

### Response: publish to client's response topic

Payload:

```json
{
  "call_id": "uuid-v4",
  "status": "ok",
  "result": { "configs": [ /* ... */ ] },
  "elapsed_ms": 187
}
```

On failure:

```json
{
  "call_id": "uuid-v4",
  "status": "error",
  "error": {
    "type": "tool_error",
    "message": "Database unavailable",
    "code": "E_DB_TIMEOUT"
  },
  "elapsed_ms": 30000
}
```

Error types (enum):

- `invalid_arguments` — input failed schema validation
- `unauthorized` — broker allowed publish but tool rejected (secondary check)
- `tool_error` — tool executed but raised an exception
- `timeout` — tool didn't respond within configured timeout
- `unavailable` — no MCP server instance online

### Correlation

Clients match responses to calls via `call_id` carried in the payload AND in MQTT 5 `correlationData`. MQTT 3.1.1 clients use JSON-only correlation.

### Streaming

For tools with `supports_streaming: true`:

- Server publishes intermediate updates to `{ns}/mcp/tools/{tool}/stream/{call_id}`
- Client SHOULD subscribe to that topic before or after issuing the call
- Final response still lands on the client's response topic
- Stream messages MAY use QoS 0 for low-latency best-effort delivery

Stream payload:

```json
{
  "call_id": "uuid-v4",
  "seq": 3,
  "type": "partial",
  "content": "Analyzing 15 of 42 subreddits..."
}
```

Last stream message SHOULD carry `"type": "done"` before the final response publishes. Implementations MUST tolerate out-of-order `seq` values (rare but possible on broker redelivery).

## 6. Discovery

### Enumerate servers

Subscribe to `{ns}/mcp/servers/+/card` (wildcards required). Retained Server Cards deliver within a 1-3 second window. Filter for `status: online`.

### Enumerate tools

Subscribe to `{ns}/mcp/tools/+/card`. Filter by server, capability, or allowed_callers.

### Look up a specific tool

Subscribe to `{ns}/mcp/tools/{tool}/card` (exact, works without wildcard ACL). Retained Tool Card delivers immediately. Unsubscribe.

## 7. Load balancing with shared subscriptions

Multiple MCP server instances can serve the same tool concurrently. Each instance subscribes using MQTT shared subscriptions:

```
$share/mcp-tool-{tool}/{ns}/mcp/tools/{tool}/call
```

The broker round-robins (or hashes, per broker) incoming calls across subscribers. This works on EMQX, HiveMQ, Mosquitto, and CloudSignal.

Retained Tool Cards should be published by ONE instance (designated as the catalog leader via external coordination) to avoid flapping. A v0.2 convention: the first server to successfully publish retained card becomes the leader; offline replacement uses LWT.

## 8. Security model

### Identity

Each MCP server connects with a unique MQTT client identity. Each client (typically an agent running `@cloudsignal/agent`) connects with its own identity. The broker's ACL v2 binds identities to topic permissions.

### Minimum ACL policy

For an MCP server serving tools in namespace `gtm`:

```
PUBLISH (server):
  gtm/mcp/servers/{server}/card
  gtm/mcp/tools/{tool}/card           (per tool owned)
  gtm/mcp/clients/+/responses          (responds to any client's response topic)
  gtm/mcp/tools/{tool}/stream/+        (streaming intermediate output)

SUBSCRIBE (server):
  $share/mcp-tool-{tool}/{ns}/mcp/tools/{tool}/call   (per tool owned)
```

For a client (agent) calling tools:

```
PUBLISH (client):
  gtm/mcp/tools/{allowed_tool}/call   (per tool this agent may call)

SUBSCRIBE (client):
  gtm/mcp/clients/{$self}/responses
  gtm/mcp/servers/+/card              (discovery)
  gtm/mcp/tools/+/card                (tool enumeration)
  gtm/mcp/tools/{tool}/stream/+        (for streaming tools, while waiting)
```

### The security story

The unique value vs HTTP/stdio MCP:

```json
{
  "version": "2",
  "default": "deny",
  "rules": [
    { "topic": "gtm/mcp/tools/query_watch_configs/call",  "action": "pub", "binding": "agent_id", "agents": ["scout", "analyst"] },
    { "topic": "gtm/mcp/tools/create_social_post/call",   "action": "pub", "binding": "agent_id", "agents": ["operator"] },
    { "topic": "gtm/mcp/tools/send_outreach/call",        "action": "pub", "binding": "agent_id", "agents": ["operator"] }
  ]
}
```

`binding: agent_id` resolves against the identity's `agent_id` claim. That claim
is assigned explicitly, once per identity, via
`PATCH /v2/users/{mqtt_username}/claims` with `{"agent_id": "scout"}`. It is
never derived from the email address: an address is not proof of identity, and
`agent_id` decides what the identity may publish. An identity with no `agent_id`
fails closed on every rule above.

- Scout CAN'T call `create_social_post` — the broker rejects the publish at CONNECT-level ACL. No application-layer trust required.
- An exploited agent can only exfiltrate via tools it's already authorized for.
- Revoking access is an ACL update — no code change, no redeploy.

This is the positioning vs LangChain / AutoGen / CrewAI / Google A2A:

> Every other framework trusts application code. We trust the broker.

## 9. MQTT protocol compatibility

- **MQTT 5** — Required for full feature set (correlationData, responseTopic, user properties, shared subscriptions, message expiry).
- **MQTT 3.1.1** — Supported with limitations:
  - Correlation via JSON `call_id` only (no MQTT property)
  - Response topic embedded in call payload (`response_topic` field)
  - No native shared subscriptions (degraded to single-server-per-tool)

## 10. Interop with A2A over MQTT

MCP over MQTT and A2A over MQTT are designed to run side by side in the
same namespace. A common pattern:

1. Agent A delegates a task to Agent B via A2A (`{ns}/tasks/B/inbox`)
2. Agent B reads the task, determines it needs a tool
3. Agent B calls the MCP tool via `{ns}/mcp/tools/{tool}/call`
4. MCP server responds on `{ns}/mcp/clients/B/responses`
5. Agent B completes the A2A task, appending the tool result to the thread

Same MQTT connection, same client identity, same ACL policy. The only
difference between the two protocols is topic layout and envelope shape —
semantics and security flow identically.

## 11. References

- Anthropic Model Context Protocol — https://modelcontextprotocol.io/
- A2A over MQTT — `@cloudsignal/agent` SPEC.md
- EMQX MCP over MQTT — https://www.emqx.com/en/mqtt-for-ai (announced, no shipped spec)
- MQTT 5.0 — https://docs.oasis-open.org/mqtt/mqtt/v5.0/
- MQTT Shared Subscriptions — MQTT 5.0 §4.8.2
- CloudSignal ACL v2 — see project documentation

## 12. Changelog

- **v0.1 (2026-04-21):** Initial draft. Reference implementation target: `@cloudsignal/mcp-over-mqtt@0.1.0`.

## Appendix A — Sample session

### 1. MCP server starts

Publishes retained:
- `gtm/mcp/servers/gtm-mcp-server/card` — list of 3 tools
- `gtm/mcp/tools/query_watch_configs/card` — schema + metadata
- `gtm/mcp/tools/query_features/card`
- `gtm/mcp/tools/query_pricing/card`

Subscribes to:
- `$share/mcp-tool-query_watch_configs/gtm/mcp/tools/query_watch_configs/call`
- (same for each tool it serves)

### 2. Scout calls query_watch_configs

Publishes to `gtm/mcp/tools/query_watch_configs/call`:
```json
{
  "call_id": "abc-123",
  "arguments": { "platform": "reddit" },
  "client": "scout",
  "timestamp": "2026-04-21T10:00:05.123Z"
}
```

With MQTT 5 properties:
- `correlationData`: bytes(abc-123)
- `responseTopic`: `gtm/mcp/clients/scout/responses`

### 3. MCP server (via shared subscription) receives the call, executes, responds

Publishes to `gtm/mcp/clients/scout/responses`:
```json
{
  "call_id": "abc-123",
  "status": "ok",
  "result": { "configs": [ ... ] },
  "elapsed_ms": 187
}
```

With MQTT 5 `correlationData: bytes(abc-123)` for client-side correlation.

### 4. Scout matches the correlation, returns result to its caller

Total round trip: ~200ms. Server-side load balanced across N instances. Broker enforces that only `scout` and `analyst` could have made that call.

## Appendix B — Comparison table

| Capability | HTTP/SSE MCP | stdio MCP | MCP over MQTT (this spec) |
|---|---|---|---|
| Transport security | TLS | OS pipe | TLS (mqtts) |
| Delivery guarantee | TCP only | OS buffer | QoS 0/1/2 |
| Offline recovery | None | None | Offline queue + retained |
| Native correlation | HTTP req/res | N/A | MQTT 5 correlationData |
| Discovery | Out-of-band | Hardcoded | Retained Tool Cards |
| Auth | HTTP headers / mTLS | Process boundary | Broker ACL v2 (identity-bound) |
| Load balancing | External LB | N/A | MQTT shared subscriptions |
| Multi-agent sharing | Per-connection | Per-process | Native (pub/sub) |
| Streaming | SSE | stdio | Stream topic |
| Standard | MCP spec | MCP spec | MCP spec + this spec |
