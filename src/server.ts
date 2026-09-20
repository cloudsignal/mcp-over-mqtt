import type {
  CallRequest,
  CallResponse,
  ServerCard,
  StreamMessage,
  ToolCard,
} from './types.js';
import type { Tool, ToolContext } from './tool.js';
import { buildToolCard } from './tool.js';
import { buildTopics, type Topics } from './topics.js';
import {
  createConnection,
  type MqttClientHandle,
  type MqttCredentials,
} from './transport/connection.js';

const SDK_VERSION = '0.1.0';

export interface MCPServerLogger {
  info: (msg: string, data?: Record<string, unknown>) => void;
  warn: (msg: string, data?: Record<string, unknown>) => void;
  error: (msg: string, data?: Record<string, unknown>) => void;
}

export interface MCPServerOptions {
  name: string;
  namespace?: string;
  tools: Tool[];
  broker: string;
  credentials: MqttCredentials;
  client?: MqttClientHandle;
  logger?: MCPServerLogger;
  clientIdPrefix?: string;
  debug?: boolean;
  /** Whether to use shared subscriptions. Default: true. */
  useSharedSubscription?: boolean;
}

const defaultLogger: MCPServerLogger = {
  info: (msg, data) => console.log(`[mcp-server] ${msg}`, data ?? ''),
  warn: (msg, data) => console.warn(`[mcp-server] ${msg}`, data ?? ''),
  error: (msg, data) => console.error(`[mcp-server] ${msg}`, data ?? ''),
};

export class MCPServer {
  readonly name: string;
  readonly namespace: string;
  readonly topics: Topics;

  private logger: MCPServerLogger;
  private tools: Map<string, Tool>;
  private broker: string;
  private credentials: MqttCredentials;
  private externalClient: MqttClientHandle | undefined;
  private client: MqttClientHandle | null = null;
  private clientId: string;
  private debug: boolean;
  private useShared: boolean;
  private started = false;

  constructor(opts: MCPServerOptions) {
    this.name = opts.name;
    this.namespace = opts.namespace ?? 'a2a/v1';
    this.topics = buildTopics(this.namespace);
    this.logger = opts.logger ?? defaultLogger;
    this.tools = new Map(opts.tools.map((t) => [t.name, t]));
    this.broker = opts.broker;
    this.credentials = opts.credentials;
    this.externalClient = opts.client;
    const prefix =
      opts.clientIdPrefix ?? `${this.namespace.replace(/\//g, '-')}-mcp`;
    this.clientId = `${prefix}-${this.name}-${Math.random().toString(36).slice(2, 8)}`;
    this.debug = opts.debug ?? false;
    this.useShared = opts.useSharedSubscription ?? true;
  }

  get isOnline(): boolean {
    return this.client?.isConnected() ?? false;
  }

  async start(): Promise<void> {
    if (this.started) {
      this.logger.warn('MCPServer.start called twice — ignoring');
      return;
    }

    // Startup jitter (same pattern as agent SDK)
    const jitter = Math.floor(Math.random() * 3000);
    if (jitter > 0) {
      this.logger.info('Startup jitter', { ms: jitter });
      await new Promise((r) => setTimeout(r, jitter));
    }

    // Build LWT for server card (marks offline on unclean disconnect)
    const offlineServerCard: ServerCard = {
      version: '1',
      server: this.name,
      namespace: this.namespace,
      tools: Array.from(this.tools.keys()),
      version_info: { sdk: SDK_VERSION },
      status: 'offline',
      last_seen: new Date().toISOString(),
    };

    if (this.externalClient) {
      this.client = this.externalClient;
    } else {
      this.client = await createConnection({
        name: this.name,
        broker: this.broker,
        clientId: this.clientId,
        credentials: this.credentials,
        will: {
          topic: this.topics.serverCard(this.name),
          message: JSON.stringify(offlineServerCard),
          qos: 1,
          retain: true,
        },
        debug: this.debug,
      });
    }

    // Publish retained Server Card + Tool Cards (online)
    const onlineServerCard: ServerCard = {
      ...offlineServerCard,
      status: 'online',
      last_seen: new Date().toISOString(),
    };
    await this.client.transmit(
      this.topics.serverCard(this.name),
      JSON.stringify(onlineServerCard),
      { qos: 1, retain: true },
    );

    for (const tool of this.tools.values()) {
      const card: ToolCard = buildToolCard(
        tool,
        this.name,
        this.namespace,
        SDK_VERSION,
        'online',
      );
      await this.client.transmit(
        this.topics.toolCard(tool.name),
        JSON.stringify(card),
        { qos: 1, retain: true },
      );
    }

    // Subscribe to each tool's call topic
    for (const tool of this.tools.values()) {
      const topic = this.useShared
        ? this.topics.sharedToolCall(tool.name)
        : this.topics.toolCall(tool.name);

      await this.client.subscribe(topic, {
        qos: 1,
        callback: (_t: string, payload: Buffer, packet: { properties?: Record<string, unknown> }) => {
          this.handleCall(tool, payload, packet).catch((err) => {
            this.logger.error('handleCall failed', {
              tool: tool.name,
              error: String(err),
            });
          });
        },
      });

      this.logger.info('Serving tool', { tool: tool.name, topic });
    }

    this.started = true;
    this.logger.info('MCPServer started', {
      name: this.name,
      namespace: this.namespace,
      tools: Array.from(this.tools.keys()),
    });
  }

  async stop(): Promise<void> {
    if (!this.client) return;

    // Publish offline cards
    const offlineServerCard: ServerCard = {
      version: '1',
      server: this.name,
      namespace: this.namespace,
      tools: Array.from(this.tools.keys()),
      version_info: { sdk: SDK_VERSION },
      status: 'offline',
      last_seen: new Date().toISOString(),
    };

    try {
      await this.client.transmit(
        this.topics.serverCard(this.name),
        JSON.stringify(offlineServerCard),
        { qos: 1, retain: true },
      );
      for (const tool of this.tools.values()) {
        const card = buildToolCard(
          tool,
          this.name,
          this.namespace,
          SDK_VERSION,
          'offline',
        );
        await this.client.transmit(
          this.topics.toolCard(tool.name),
          JSON.stringify(card),
          { qos: 1, retain: true },
        );
      }
    } catch (err) {
      this.logger.warn('Offline publish failed on stop', { error: String(err) });
    }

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

  // --------------------------------------------------------------------------
  // Internals
  // --------------------------------------------------------------------------

  private async handleCall(
    tool: Tool,
    payload: Buffer,
    packet: { properties?: Record<string, unknown> },
  ): Promise<void> {
    const startedAt = Date.now();
    let request: CallRequest;

    try {
      request = JSON.parse(payload.toString()) as CallRequest;
    } catch (err) {
      this.logger.error('Malformed call payload', {
        tool: tool.name,
        error: String(err),
      });
      return;
    }

    if (!request.call_id) {
      this.logger.error('Call missing call_id', { tool: tool.name });
      return;
    }

    const properties = packet?.properties ?? {};
    const responseTopic =
      (properties.responseTopic as string | undefined) ??
      request.response_topic ??
      this.topics.clientResponses(request.client || 'unknown');
    const correlationData = properties.correlationData as
      | Uint8Array
      | undefined;

    const ctx: ToolContext = {
      call_id: request.call_id,
      client: request.client,
      stream: tool.supports_streaming
        ? (content) => {
            const msg: StreamMessage = {
              call_id: request.call_id,
              seq: Date.now(),
              type: 'partial',
              content: typeof content === 'string' ? content : undefined,
              data: typeof content === 'object' ? content : undefined,
            };
            return this.client!.transmit(
              this.topics.toolStream(tool.name, request.call_id),
              JSON.stringify(msg),
              { qos: 0 },
            );
          }
        : undefined,
    };

    let response: CallResponse;
    try {
      const result = await tool.handler(request.arguments ?? {}, ctx);
      response = {
        call_id: request.call_id,
        status: 'ok',
        result,
        elapsed_ms: Date.now() - startedAt,
      };
    } catch (err) {
      response = {
        call_id: request.call_id,
        status: 'error',
        error: {
          type: 'tool_error',
          message: err instanceof Error ? err.message : String(err),
        },
        elapsed_ms: Date.now() - startedAt,
      };
    }

    const publishOpts: Record<string, unknown> = { qos: 1 };
    if (correlationData) {
      publishOpts.properties = { correlationData };
    }

    try {
      await this.client!.transmit(
        responseTopic,
        JSON.stringify(response),
        publishOpts,
      );
    } catch (err) {
      this.logger.error('Failed to publish response', {
        tool: tool.name,
        call_id: request.call_id,
        error: String(err),
      });
    }
  }
}
