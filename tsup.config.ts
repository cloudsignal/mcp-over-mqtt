import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: false,
  clean: true,
  minify: false,
  treeshake: true,
  target: 'es2022',
  platform: 'node',
  external: ['@cloudsignal/mqtt-client', 'mqtt'],
  outExtension({ format }) {
    return format === 'esm' ? { js: '.js' } : { js: '.cjs' };
  },
  banner: {
    js: `/**
 * @cloudsignal/mcp-over-mqtt v0.1.0
 * Model Context Protocol over MQTT 5 — reference implementation + draft spec
 * https://cloudsignal.io
 * MIT License
 */`,
  },
});
