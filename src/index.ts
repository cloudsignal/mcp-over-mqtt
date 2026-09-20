/**
 * @cloudsignal/mcp-over-mqtt — MCP over MQTT reference implementation.
 *
 * See SPEC.md for the draft wire protocol.
 */

export { MCPServer } from './server.js';
export type {
  MCPServerLogger,
  MCPServerOptions,
} from './server.js';

export { MCPClient } from './client.js';
export type {
  MCPClientLogger,
  MCPClientOptions,
  CallOptions,
} from './client.js';

export { defineTool, buildToolCard } from './tool.js';
export type { Tool, ToolContext } from './tool.js';

export { buildTopics, normalizeNamespace } from './topics.js';
export type { Topics } from './topics.js';

export type {
  ToolCard,
  ServerCard,
  CallRequest,
  CallResponse,
  CallStatus,
  CallErrorType,
  StreamMessage,
  StreamMessageType,
} from './types.js';

export const VERSION = '0.1.0';
