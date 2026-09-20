/**
 * Namespace-aware MQTT topic builder for MCP-over-MQTT protocol.
 * Default namespace: "a2a/v1" (shared with the A2A over MQTT spec).
 */

export function normalizeNamespace(ns: string | undefined): string {
  const raw = ns?.trim() || 'a2a/v1';
  return raw.replace(/^\/+|\/+$/g, '');
}

export function buildTopics(namespace: string | undefined) {
  const ns = normalizeNamespace(namespace);
  return {
    namespace: ns,

    // Server + Tool Cards (retained)
    serverCard: (server: string) => `${ns}/mcp/servers/${server}/card`,
    serverCardWildcard: () => `${ns}/mcp/servers/+/card`,
    toolCard: (tool: string) => `${ns}/mcp/tools/${tool}/card`,
    toolCardWildcard: () => `${ns}/mcp/tools/+/card`,

    // Call / response
    toolCall: (tool: string) => `${ns}/mcp/tools/${tool}/call`,
    clientResponses: (clientId: string) =>
      `${ns}/mcp/clients/${clientId}/responses`,

    // Streaming
    toolStream: (tool: string, callId: string) =>
      `${ns}/mcp/tools/${tool}/stream/${callId}`,

    // Shared subscription for load-balanced servers
    sharedToolCall: (tool: string) =>
      `$share/mcp-tool-${tool}/${ns}/mcp/tools/${tool}/call`,
  };
}

export type Topics = ReturnType<typeof buildTopics>;
