import type { ToolCard } from './types.js';

/**
 * A Tool — definition + handler, registered with an MCPServer.
 */
export interface Tool<TInput = Record<string, unknown>, TOutput = unknown> {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
  supports_streaming?: boolean;
  requires_auth?: boolean;
  allowed_callers?: readonly string[];
  version?: string;
  /** Called when a client invokes this tool. */
  handler: (args: TInput, ctx: ToolContext) => Promise<TOutput>;
}

export interface ToolContext {
  call_id: string;
  client: string;
  /** Emit a streaming partial before the final response (no-op for non-streaming tools). */
  stream?: (content: string | Record<string, unknown>) => Promise<void>;
}

/**
 * Convenience factory — kept lightweight. Users can also construct plain
 * Tool objects; this just gives a nicer call site for inference.
 */
export function defineTool<TInput = Record<string, unknown>, TOutput = unknown>(
  def: Tool<TInput, TOutput>,
): Tool<TInput, TOutput> {
  return def;
}

/**
 * Build a retained ToolCard from a Tool definition + server metadata.
 */
export function buildToolCard(
  tool: Tool,
  serverName: string,
  namespace: string,
  sdkVersion: string,
  status: 'online' | 'offline',
): ToolCard {
  return {
    version: '1',
    tool: tool.name,
    server: serverName,
    namespace,
    description: tool.description,
    input_schema: tool.input_schema,
    output_schema: tool.output_schema,
    supports_streaming: tool.supports_streaming ?? false,
    requires_auth: tool.requires_auth ?? true,
    allowed_callers: tool.allowed_callers,
    version_info: { sdk: sdkVersion, tool: tool.version },
    status,
    last_seen: new Date().toISOString(),
  };
}
