// Builds EchoLink into dist/:
//   dist/echolink.mjs   – Host Engine (Node ≥18, zero runtime dependencies)
//   dist/public/        – the web app guests and the host open in a browser
import * as esbuild from 'esbuild';
import { cpSync, mkdirSync, rmSync, statSync } from 'node:fs';

const watch = process.argv.includes('--watch');
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/public', { recursive: true });
cpSync('public', 'dist/public', { recursive: true });

const server = {
  entryPoints: ['src/server/index.ts'],
  outfile: 'dist/echolink.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  external: ['bufferutil', 'utf-8-validate'], // optional ws accelerators
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  legalComments: 'none',
  logLevel: 'info',
};

const client = {
  entryPoints: { app: 'src/client/main.tsx' },
  outdir: 'dist/public',
  bundle: true,
  format: 'esm',
  target: ['chrome90', 'safari15', 'firefox90'],
  jsx: 'automatic',
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
  define: { 'process.env.NODE_ENV': JSON.stringify(watch ? 'development' : 'production') },
  legalComments: 'none',
  logLevel: 'info',
};

if (watch) {
  const [a, b] = await Promise.all([esbuild.context(server), esbuild.context(client)]);
  await Promise.all([a.watch(), b.watch()]);
  console.log('Watching for changes…');
} else {
  await Promise.all([esbuild.build(server), esbuild.build(client)]);
  const kb = (f) => (statSync(f).size / 1024).toFixed(0) + ' KB';
  console.log(`\nBuilt dist/echolink.mjs (${kb('dist/echolink.mjs')}), app.js (${kb('dist/public/app.js')}), app.css (${kb('dist/public/app.css')})`);
}
