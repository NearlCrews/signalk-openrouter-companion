import { build } from 'esbuild';
import { backendExternals } from './scripts/repository.mjs';

await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: 'dist/index.js',
  external: backendExternals,
  sourcemap: false,
  logLevel: 'info',
});
