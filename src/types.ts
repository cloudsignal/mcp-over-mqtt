/**
 * Core types for @cloudsignal/mcp-over-mqtt.
 * These form the wire protocol contract — see SPEC.md for the full definition.
 */

// ============================================================================
// Tool + Server Cards (retained discovery metadata)
// ============================================================================

export interface ToolCard {
  version: '1';
  tool: string;
  server: string;
  namespace: string;
  description: string;
  input_schema: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
  supports_streaming: boolean;
  requires_auth: boolean;
  allowed_callers?: readonly string[];
  version_info?: { sdk: string; tool?: string };
  status: 'online' | 'offline';
  last_seen: string;
}

export interface ServerCard {
  version: '1';
  server: string;
  namespace: string;
  tools: readonly string[];
  version_info?: { sdk: string };
  status: 'online' | 'offline';
  last_seen: string;
}

// ============================================================================
// Call envelope
// ============================================================================

export interface CallRequest {
  call_id: string;
  arguments: Record<string, unknown>;
  client: string;
  timestamp: string;
  /** MQTT 3.1.1 fallback — when correlationData/responseTopic properties aren't available */
  response_topic?: string;
}

export type CallStatus = 'ok' | 'error';

export type CallErrorType =
  | 'invalid_arguments'
  | 'unauthorized'
  | 'tool_error'
  | 'timeout'
  | 'unavailable';

export interface CallResponse {
  call_id: string;
  status: CallStatus;
  result?: unknown;
  error?: {
    type: CallErrorType;
    message: string;
    code?: string;
  };
  elapsed_ms?: number;
}

// ============================================================================
// Streaming
// ============================================================================

export type StreamMessageType = 'partial' | 'done';

export interface StreamMessage {
  call_id: string;
  seq: number;
  type: StreamMessageType;
  content?: string;
  data?: unknown;
}
