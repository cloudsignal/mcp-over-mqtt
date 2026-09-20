/**
 * Thin wrapper around @cloudsignal/mqtt-client with MCP-friendly defaults.
 *
 * ESM/CJS interop: resolves `CloudSignalClient` across both `type: module`
 * (default is the class itself) and legacy CJS (default is an object that
 * carries the named exports). Same pattern as @cloudsignal/agent's transport.
 */

import * as mqttPkg from '@cloudsignal/mqtt-client';

export type MqttCredentials = {
  orgId: string;
  secretKey?: string;
  userEmail?: string;
  externalToken?: string;
  tokenServiceUrl: string;
};

export type ConnectOptions = {
  name: string;
  broker: string;
  clientId: string;
  credentials: MqttCredentials;
  will?: {
    topic: string;
    message: string;
    qos?: 0 | 1 | 2;
    retain?: boolean;
  };
  debug?: boolean;
};

export type MqttClientHandle = {
  transmit: (
    topic: string,
    message: string,
    options?: Record<string, unknown>,
  ) => Promise<void>;
  subscribe: (
    topic: string,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
  unsubscribe: (topic: string) => Promise<unknown>;
  disconnect: (force?: boolean) => Promise<void>;
  isConnected: () => boolean;
};

// See @cloudsignal/agent transport/connection.ts for the same defensive
// resolver. Naive `default ?? mqttPkg` fails on ESM mqtt-client because
// `mqttPkg.default` is the class itself, so destructuring it yields undefined.
const mqttDefault = (mqttPkg as { default?: unknown }).default;
const mqttNs =
  mqttDefault && typeof mqttDefault === 'object' && 'CloudSignalClient' in mqttDefault
    ? (mqttDefault as Record<string, unknown>)
    : (mqttPkg as unknown as Record<string, unknown>);
const { CloudSignalClient } = mqttNs as unknown as {
  CloudSignalClient: new (opts: Record<string, unknown>) => MqttClientHandle;
};

export async function createConnection(
  opts: ConnectOptions,
): Promise<MqttClientHandle> {
  const client = new CloudSignalClient({
    preset: 'agent',
    tokenServiceUrl: opts.credentials.tokenServiceUrl,
    debug: !!opts.debug,
  });

  const connectConfig: Record<string, unknown> = {
    host: opts.broker,
    organizationId: opts.credentials.orgId,
    clientId: opts.clientId,
  };

  if (opts.credentials.externalToken) {
    connectConfig.externalToken = opts.credentials.externalToken;
  } else if (opts.credentials.secretKey && opts.credentials.userEmail) {
    connectConfig.secretKey = opts.credentials.secretKey;
    connectConfig.userEmail = opts.credentials.userEmail;
  } else {
    throw new Error(
      'Invalid credentials: provide either externalToken or secretKey+userEmail',
    );
  }

  if (opts.will) {
    connectConfig.willTopic = opts.will.topic;
    connectConfig.willMessage = opts.will.message;
    connectConfig.willQos = opts.will.qos ?? 1;
    connectConfig.willRetain = opts.will.retain ?? true;
  }

  // @ts-expect-error — connectWithToken is on the real client but not in our narrow type
  await client.connectWithToken(connectConfig);

  return client;
}
