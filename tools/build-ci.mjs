/**
 * build-ci.mjs — build toàn bộ extension bằng Node API, KHÔNG spawn process con.
 *
 * Vì sao không dùng chuỗi `npm run a && npm run b && ...`:
 * mỗi `npm run` tốn ~300-600ms chỉ để khởi động npm. Với 4 bước lồng nhau là
 * hơn 2 giây lãng phí. Ở đây mọi việc chạy trong cùng một process Node:
 *
 *   1. Xoá unpacked2x/
 *   2. Copy src/static/* → unpacked2x/   (fs.cpSync, song song theo mục)
 *   3. Build bundle DevTools panel bằng esbuild JS API (không spawn CLI)
 *   4. Hoàn tất: sinh styles.css, devtool.app.init.js, devtool.app.html, dọn chunk cũ
 *
 * Chạy: node tools/build-ci.mjs
 *       BUILD_SOURCEMAP=1 node tools/build-ci.mjs   (khi cần map để debug)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'unpacked2x');
const STATIC_DIR = path.join(SRC, 'static');

const WANT_SOURCEMAP = process.env.BUILD_SOURCEMAP === '1';
const timings = [];
let t = Date.now();

const mark = (label) => {
  timings.push({ label, ms: Date.now() - t });
  t = Date.now();
};

function log(msg) {
  console.log(`  ${msg}`);
}

/* ------------------------------------------------------------------ *
 * 1. Dọn thư mục build
 * ------------------------------------------------------------------ */
fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });
mark('Dọn unpacked2x');

/* ------------------------------------------------------------------ *
 * 2. Copy file tĩnh (không qua bundler)
 *    fs.cpSync nhanh hơn spawn `cp -r`, và giữ nguyên được cấu trúc lib/, fonts/…
 * ------------------------------------------------------------------ */
fs.cpSync(STATIC_DIR, DIST, { recursive: true });
mark('Copy src/static');

/* ------------------------------------------------------------------ *
 * 3. Build bundle DevTools panel
 * ------------------------------------------------------------------ */
const buildResult = await esbuild.build({
  entryPoints: [path.join(SRC, 'devtool.app.js')],
  bundle: true,
  outfile: path.join(DIST, 'devtool.app.js'),
  platform: 'browser',
  target: ['chrome100'],
  format: 'iife',
  minify: true,
  sourcemap: WANT_SOURCEMAP,
  legalComments: 'none',
  jsx: 'automatic',
  loader: {
    '.js': 'jsx',
    '.png': 'dataurl',
    '.svg': 'dataurl',
    '.ttf': 'dataurl',
    '.woff': 'dataurl',
    '.woff2': 'dataurl',
    '.eot': 'dataurl',
    '.scss': 'css',
    '.css': 'css',
    '.json': 'json',
  },
  alias: { devtoolApp: path.join(SRC, 'devtoolApp') },
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
  metafile: true,
  plugins: [
    {
      name: 'parcel-root-alias',
      setup(b) {
        // Parcel hiểu "/package.json" là gốc project; esbuild hiểu là gốc hệ thống.
        b.onResolve({ filter: /^\/package\.json$/ }, () => ({ path: path.join(ROOT, 'package.json') }));
      },
    },
  ],
});
mark('Build bundle (esbuild)');

/* ------------------------------------------------------------------ *
 * 4. Hoàn tất: file phụ + devtool.app.html + dọn chunk cũ
 * ------------------------------------------------------------------ */
const { main: finalizeHtml } = await import('./rebuild-html.mjs');
finalizeHtml();
mark('Sinh HTML + file phụ');

/* ------------------------------------------------------------------ *
 * Tổng kết
 * ------------------------------------------------------------------ */
const bundleBytes = Object.entries(buildResult.metafile.outputs)
  .filter(([f]) => f.endsWith('devtool.app.js'))
  .reduce((n, [, i]) => n + i.bytes, 0);

console.log('\n=== Build xong ===');
for (const { label, ms } of timings) {
  console.log(`  ${label.padEnd(26)} ${String(ms).padStart(5)} ms`);
}
console.log(`  ${'TỔNG'.padEnd(26)} ${String(timings.reduce((n, x) => n + x.ms, 0)).padStart(5)} ms`);
console.log(`\n  Bundle: ${(bundleBytes / 1024).toFixed(0)} KB  |  Sourcemap: ${WANT_SOURCEMAP ? 'có' : 'không'}`);
