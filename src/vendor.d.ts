/**
 * Ambient module declaration for @cloudsignal/mqtt-client.
 * The package ships without TypeScript declarations; we use unknown here and
 * cast to our narrow MqttClientHandle in transport/connection.ts.
 */
declare module '@cloudsignal/mqtt-client' {
  const content: unknown;
  export = content;
}
