/**
 * build-devtool.mjs — build bundle DevTools panel bằng esbuild.
 *
 * Dùng thay Parcel vì @parcel/watcher không có prebuild cho linux-arm64
 * (và mọi môi trường khác ngoài 4 nền tảng họ phát hành).
 *
 * Tối ưu tốc độ:
 *   - Minify: bundle nhỏ hơn ~2.5 lần, Chrome parse nhanh hơn khi mở panel.
 *   - Sourcemap: TẮT mặc định (esbuild mất nhiều thời gian sinh map cho bundle 2MB).
 *     Bật lại khi cần debug:  BUILD_SOURCEMAP=1 node tools/build-devtool.mjs
 *   - Ghi trực tiếp ra đĩa, không qua bước trung gian.
 *
 * Biến môi trường:
 *   BUILD_SOURCEMAP=1   sinh sourcemap (chậm hơn, chỉ dùng khi debug)
 *   BUILD_WATCH=1       watch mode
 */
import esbuild from 'esbuild';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'unpacked2x');
const WANT_SOURCEMAP = process.env.BUILD_SOURCEMAP === '1';
const WANT_WATCH = process.env.BUILD_WATCH === '1';

if (!fs.existsSync(OUT_DIR)) {
  console.error(`✗ Chưa có ${OUT_DIR}. Hãy chạy bước copy src/static trước.`);
  process.exit(1);
}

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: [path.join(ROOT, 'src/devtool.app.js')],
  bundle: true,
  outfile: path.join(OUT_DIR, 'devtool.app.js'),
  platform: 'browser',
  target: ['chrome100'],
  format: 'iife',
  // Minify: giảm ~2.5x kích thước. Tắt để debug dễ hơn: BUILD_NOMINIFY=1
  minify: process.env.BUILD_NOMINIFY !== '1',
  // Sourcemap tốn thời gian nhất với bundle lớn → chỉ bật khi cần
  sourcemap: WANT_SOURCEMAP,
  legalComments: 'none',
  jsx: 'automatic',
  // Dùng esbuild để xử lý CSS thay vì để nó đi qua loader 'css' rồi tách file riêng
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
  alias: {
    devtoolApp: path.join(ROOT, 'src/devtoolApp'),
  },
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  logLevel: 'warning',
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
};

function report(result, elapsedMs) {
  console.log('\n=== Bundle DevTools panel ===');
  for (const [f, info] of Object.entries(result.metafile.outputs)) {
    const name = path.basename(f);
    const kb = (info.bytes / 1024).toFixed(0);
    // Bỏ qua file .map ở bảng tóm tắt cho gọn
    if (name.endsWith('.map')) continue;
    console.log(`  ${name}  ${kb} KB`);
  }
  console.log(`  Thời gian: ${elapsedMs} ms`);
  console.log(`  Sourcemap: ${WANT_SOURCEMAP ? 'có' : 'không'}  |  Minify: ${options.minify ? 'có' : 'không'}`);
}

const started = Date.now();

if (WANT_WATCH) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log('👀 Đang theo dõi thay đổi… (Ctrl+C để dừng)');
} else {
  const result = await esbuild.build(options);
  report(result, Date.now() - started);
}
