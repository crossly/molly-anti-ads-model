import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, 'dist');
const MODELS_SRC = path.resolve(__dirname, '../../models');

await fs.mkdir(path.join(DIST, 'rawfile'), { recursive: true });

// 1. Self-contained IIFE script ready for ArkWeb `runJavaScript` / `javaScriptOnDocumentEnd`
await esbuild.build({
  entryPoints: [path.join(__dirname, 'src/arkweb_l4_script.ts')],
  outfile: path.join(DIST, 'rawfile/molly_ai_l4_dom.js'),
  bundle: true,
  format: 'iife',
  target: 'es2020',
  minify: true
});

// 2. ESM module for ArkTS host-side network classifier
await esbuild.build({
  entryPoints: [path.join(__dirname, 'src/MollyAiNetShield.ts')],
  outfile: path.join(DIST, 'MollyAiNetShield.js'),
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2020'
});

for (const fn of ['molly-dom-v1.mollybin', 'molly-net-v1.mollybin']) {
  const src = path.join(MODELS_SRC, fn);
  try {
    await fs.copyFile(src, path.join(DIST, 'rawfile', fn));
  } catch {
    console.warn(`[molly-adapter] Note: ${fn} not yet present in models/.`);
  }
}

console.log('[molly-adapter] Built ArkWeb L4 script + ArkTS NetShield into', DIST);
