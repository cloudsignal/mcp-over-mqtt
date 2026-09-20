import type { CallRequest, CallResponse, ToolCard } from './types.js';
import { buildTopics, type Topics } from './topics.js';
import {
  createConnection,
  type MqttClientHandle,
  type MqttCredentials,
} from './transport/connection.js';

export interface MCPClientLogger {
  info: (msg: string, data?: Record<string, unknown>) => void;
  warn: (msg: string, data?: Record<string, unknown>) => void;
  error: (msg: string, data?: Record<string, unknown>) => void;
}

export interface MCPClientOptions {
  clientId: string;
  namespace?: string;
  broker: string;
  credentials: MqttCredentials;
  client?: MqttClientHandle;
  logger?: MCPClientLogger;
  debug?: boolean;
  /** Default call timeout in ms. Default 30000. */
  defaultTimeoutMs?: number;
}

export interface CallOptions {
  timeoutMs?: number;
  onStream?: (content: string | Record<string, unknown>) => void;
}

const defaultLogger: MCPClientLogger = {
  info: (msg, data) => console.log(`[mcp-client] ${msg}`, data ?? ''),
  warn: (msg, data) => console.warn(`[mcp-client] ${msg}`, data ?? ''),
  error: (msg, data) => console.error(`[mcp-client] ${msg}`, data ?? ''),
};

function randomCallId(): string {
  return `call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export class MCPClient {
  readonly clientId: string;
  readonly namespace: string;
  readonly topics: Topics;

  private logger: MCPClientLogger;
  private broker: string;
  private credentials: MqttCredentials;
  private externalClient: MqttClientHandle | undefined;
  private client: MqttClientHandle | null = null;
  private debug: boolean;
  private defaultTimeoutMs: number;
  private pending = new Map<
    string,
    {
      resolve: (r: CallResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private started = false;

  constructor(opts: MCPClientOptions) {
    this.clientId = opts.clientId;
    this.namespace = opts.namespace ?? 'a2a/v1';
    this.topics = buildTopics(this.namespace);
    this.logger = opts.logger ?? defaultLogger;
    this.broker = opts.broker;
    this.credentials = opts.credentials;
    this.externalClient = opts.client;
    this.debug = opts.debug ?? false;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 30_000;
  }

  async start(): Promise<void> {
    if (this.started) {
      this.logger.warn('MCPClient.start called twice — ignoring');
      return;
    }

    if (this.externalClient) {
      this.client = this.externalClient;
    } else {
      this.client = await createConnection({
        name: this.clientId,
        broker: this.broker,
        clientId: this.clientId,
        credentials: this.credentials,
        debug: this.debug,
      });
    }

    // Subscribe to our response topic
    const responseTopic = this.topics.clientResponses(this.clientId);
    await this.client.subscribe(responseTopic, {
      qos: 1,
      callback: (_t: string, payload: Buffer) => {
        this.handleResponse(payload);
      },
    });

    this.started = true;
    this.logger.info('MCPClient started', {
      clientId: this.clientId,
      namespace: this.namespace,
    });
  }

  async stop(): Promise<void> {
    if (!this.client) return;

    // Reject any outstanding calls
    for (const [callId, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`MCPClient stopping; call ${callId} abandoned`));
    }
    this.pending.clear();

    if (!this.externalClient) {
      try {
        await this.client.disconnect();
      } catch (err) {
        this.logger.warn('MQTT disconnect failed on stop', {
          error: String(err),
        });
      }
    }

    this.client = null;
    this.started = false;
  }

  /**
   * Call a tool and await the response.
   */
  async call<TResult = unknown>(
    toolName: string,
    args: Record<string, unknown>,
    opts: CallOptions = {},
  ): Promise<TResult> {
    if (!this.client) throw new Error('MCPClient not started');

    const call_id = randomCallId();
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;

    const request: CallRequest = {
      call_id,
      arguments: args,
      client: this.clientId,
      timestamp: new Date().toISOString(),
      response_topic: this.topics.clientResponses(this.clientId),
    };

    // Optional stream subscription
    if (opts.onStream) {
      const streamTopic = this.topics.toolStream(toolName, call_id);
      await this.client.subscribe(streamTopic, {
        qos: 0,
        callback: (_t: string, payload: Buffer) => {
          try {
            const msg = JSON.parse(payload.toString()) as {
              type: string;
              content?: string;
              data?: Record<string, unknown>;
            };
            if (msg.content !== undefined) opts.onStream!(msg.content);
            else if (msg.data !== undefined) opts.onStream!(msg.data);
          } catch {
            // ignore malformed stream message
          }
        },
      });
    }

    const publishOpts: Record<string, unknown> = {
      qos: 1,
      properties: {
        responseTopic: this.topics.clientResponses(this.clientId),
        correlationData: new TextEncoder().encode(call_id),
      },
    };

    const responsePromise = new Promise<CallResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(call_id);
        reject(new Error(`MCPClient.call timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(call_id, { resolve, reject, timer });
    });

    await this.client.transmit(
      this.topics.toolCall(toolName),
      JSON.stringify(request),
      publishOpts,
    );

    const response = await responsePromise;

    if (opts.onStream) {
      await this.client
        .unsubscribe(this.topics.toolStream(toolName, call_id))
        .catch(() => {});
    }

    if (response.status === 'error') {
      const err = response.error;
      throw new Error(
        `MCP tool "${toolName}" failed (${err?.type ?? 'unknown'}): ${err?.message ?? 'no message'}`,
      );
    }

    return response.result as TResult;
  }

  /**
   * Fetch a specific Tool Card by name (retained, exact topic).
   */
  async getToolCard(
    toolName: string,
    timeoutMs = 2000,
  ): Promise<ToolCard | null> {
    if (!this.client) throw new Error('MCPClient not started');
    const topic = this.topics.toolCard(toolName);

    return new Promise((resolve) => {
      let resolved = false;
      const timer = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        this.client?.unsubscribe(topic).catch(() => {});
        resolve(null);
      }, timeoutMs);

      this.client!
        .subscribe(topic, {
          qos: 0,
          callback: (_t: string, payload: Buffer) => {
            if (resolved) return;
            resolved = true;
            clearTimeout(timer);
            this.client?.unsubscribe(topic).catch(() => {});
            try {
              resolve(JSON.parse(payload.toString()) as ToolCard);
            } catch {
              resolve(null);
            }
          },
        })
        .catch(() => {
          if (resolved) return;
          resolved = true;
          clearTimeout(timer);
          resolve(null);
        });
    });
  }

  // --------------------------------------------------------------------------
  // Internals
  // --------------------------------------------------------------------------

  private handleResponse(payload: Buffer): void {
    let response: CallResponse;
    try {
      response = JSON.parse(payload.toString()) as CallResponse;
    } catch (err) {
      this.logger.error('Malformed response payload', { error: String(err) });
      return;
    }

    const pending = this.pending.get(response.call_id);
    if (!pending) {
      // Could be a late response after timeout; drop silently
      return;
    }

    clearTimeout(pending.timer);
    this.pending.delete(response.call_id);
    pending.resolve(response);
  }
}
