import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, 'dist');
const MODELS_SRC = path.resolve(__dirname, '../../models');

await fs.mkdir(path.join(DIST, 'models'), { recursive: true });

await esbuild.build({
  entryPoints: [
    path.join(__dirname, 'src/content.ts'),
    path.join(__dirname, 'src/background.ts'),
    path.join(__dirname, 'src/popup.ts')
  ],
  outdir: DIST,
  bundle: true,
  format: 'esm',
  target: 'chrome120',
  minify: true
});

await fs.copyFile(path.join(__dirname, 'manifest.json'), path.join(DIST, 'manifest.json'));
await fs.copyFile(path.join(__dirname, 'popup.html'), path.join(DIST, 'popup.html'));

for (const fn of ['molly-dom-v1.mollybin', 'molly-net-v1.mollybin']) {
  const src = path.join(MODELS_SRC, fn);
  try {
    await fs.copyFile(src, path.join(DIST, 'models', fn));
  } catch {
    console.warn(`[chrome-ext] Note: ${fn} not yet present in models/ (will be copied after training).`);
  }
}

console.log('[chrome-ext] Built unpacked MV3 extension into', DIST);
