/**
 * Build thủ công bundle cho DevTools panel khi Parcel không chạy được
 * (Parcel cần @parcel/watcher native – không có prebuild cho linux-arm64).
 *
 * Kết quả tương đương `yarn build` nhưng chỉ cho devtool.app.js.
 */
import { build } from 'esbuild';
import path from 'node:path';
import fs from 'node:fs';

import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const result = await build({
  entryPoints: [path.join(ROOT, 'src/devtool.app.js')],
  bundle: true,
  outfile: path.join(ROOT, 'unpacked2x/devtool.app.js'),
  platform: 'browser',
  target: ['chrome100'],
  format: 'iife',
  minify: false,
  sourcemap: true,
  jsx: 'automatic',
  loader: {
    '.js': 'jsx',
    '.png': 'dataurl',
    '.svg': 'dataurl',
    '.ttf': 'dataurl',
    '.woff': 'dataurl',
    '.eot': 'dataurl',
    '.scss': 'css',
    '.css': 'css',
    '.json': 'json',
  },
  alias: {
    devtoolApp: path.join(ROOT, 'src/devtoolApp'),
  },
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  logLevel: 'info',
  metafile: true,
  plugins: [
    {
      name: 'parcel-root-alias',
      setup(b) {
        // Parcel hiểu "/package.json" là gốc project; esbuild hiểu là gốc hệ thống.
        b.onResolve({ filter: /^\/package\.json$/ }, () => ({
          path: path.join(ROOT, 'package.json'),
        }));
      },
    },
  ],
});

console.log('\n=== Kích thước output ===');
for (const [f, info] of Object.entries(result.metafile.outputs)) {
  console.log(`  ${path.basename(f)}  ${(info.bytes / 1024).toFixed(0)} KB`);
}
