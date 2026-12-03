/**
 * rebuild-html.mjs — hoàn tất bản build sau khi esbuild sinh bundle.
 *
 * Vì sao cần: Parcel sinh ra devtool.app.html với tên chunk băm (vd devtool.app.6fb73acd.js)
 * và kèm vài file phụ (styles.css từ global.scss, devtool.app.init.js copy từ src).
 * Khi build bằng esbuild (tools/build-devtool.mjs) thì không có các bước đó, nên file này
 * dựng lại đủ để panel DevTools không trắng trang và không có tham chiếu hỏng.
 *
 * Việc làm, theo thứ tự:
 *   1. Tạo styles.css (từ src/global.scss) và devtool.app.init.js nếu thiếu
 *   2. Bổ sung file tĩnh cấp gốc từ src/static nếu bước copy bỏ sót
 *   3. Ghi lại devtool.app.html trỏ đúng vào devtool.app.js / .css
 *   4. Dọn các chunk cũ của Parcel
 *   5. Kiểm tra mọi tham chiếu src/href trong HTML đều tồn tại (exit 1 nếu hỏng)
 *
 * Chạy: node tools/rebuild-html.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'unpacked2x');

/** Chunk cũ do Parcel sinh, không còn dùng khi build bằng esbuild */
const STALE_CHUNKS = ['devtool.app.d.js', 'devtool.app.d.js.map'];

function ensureDist() {
  if (!fs.existsSync(DIST)) {
    console.error(`✗ Không thấy ${DIST}. Hãy chạy bước copy src/static trước.`);
    process.exit(1);
  }
}

/** Nén CSS tối thiểu, tương tự output của Parcel */
function minifyCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s*{\s*/g, '{')
    .replace(/\s*}\s*/g, '}')
    .replace(/\s*:\s*/g, ':')
    .replace(/\s*;\s*/g, ';')
    .replace(/;}/g, '}')
    .trim();
}

/** Lấy khối CSS trong thẻ <style> đầu tiên của file HTML nguồn */
function extractInlineStyle(html) {
  const match = html.match(/<style>([\s\S]*?)<\/style>/i);
  return match ? match[1] : '';
}

/**
 * Parcel thường sinh thêm 2 file mà esbuild không tạo:
 *   - styles.css          : từ src/global.scss
 *   - devtool.app.init.js : bản copy của src/devtool.app.init.js
 * devtool.app.html trỏ vào cả hai, nếu thiếu thì panel sẽ trắng/lỗi.
 */
function ensureSupportFiles() {
  const initSrc = path.join(SRC, 'devtool.app.init.js');
  const initDest = path.join(DIST, 'devtool.app.init.js');
  if (fs.existsSync(initSrc) && !fs.existsSync(initDest)) {
    fs.copyFileSync(initSrc, initDest);
    console.log('✓ Đã tạo devtool.app.init.js');
  }

  // global.scss ở dự án này là CSS thuần (không biến/mixin), nên chỉ cần nén
  const scssSrc = path.join(SRC, 'global.scss');
  const cssDest = path.join(DIST, 'styles.css');
  if (fs.existsSync(scssSrc) && !fs.existsSync(cssDest)) {
    fs.writeFileSync(cssDest, minifyCss(fs.readFileSync(scssSrc, 'utf8')));
    console.log('✓ Đã tạo styles.css từ global.scss');
  }
}

/**
 * Bổ sung các file tĩnh cấp gốc từ src/static nếu bước copy bỏ sót.
 * Không ghi đè file đã có (devtool.app.js do esbuild sinh).
 */
function ensureStaticSynced() {
  const staticDir = path.join(SRC, 'static');
  const copied = [];
  for (const entry of fs.readdirSync(staticDir)) {
    const src = path.join(staticDir, entry);
    if (fs.statSync(src).isDirectory()) continue;
    const dest = path.join(DIST, entry);
    if (!fs.existsSync(dest)) {
      fs.copyFileSync(src, dest);
      copied.push(entry);
    }
  }
  if (copied.length) console.log(`✓ Đã bổ sung file tĩnh: ${copied.join(', ')}`);
}

function rebuildDevtoolHtml() {
  const srcHtmlPath = path.join(SRC, 'devtool.app.html');
  if (!fs.existsSync(srcHtmlPath)) {
    console.warn('⚠ Không thấy src/devtool.app.html — bỏ qua.');
    return false;
  }

  const srcHtml = fs.readFileSync(srcHtmlPath, 'utf8');
  const inlineStyle = minifyCss(extractInlineStyle(srcHtml));

  const out = [
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">',
    '<meta content="UP" name="UP">',
    '<meta content="width=device-width, initial-scale=1" name="viewport">',
    '<meta content="IE=edge" http-equiv="X-UA-Compatible">',
    '<title>Resource Saver Extension</title>',
    inlineStyle ? `<style>${inlineStyle}</style>` : '',
    '<link href="/styles.css" rel="stylesheet" type="text/css">',
    '</head><body> ',
    '<div id="root"></div> ',
    '<div id="preload"></div> ',
    '<script src="/devtool.app.init.js"></script>',
    '<script defer src="/devtool.app.js"></script>',
    '</body></html>',
  ].join('');

  fs.writeFileSync(path.join(DIST, 'devtool.app.html'), out);
  console.log('✓ Đã tạo lại devtool.app.html');
  return true;
}

function cleanStaleChunks() {
  let removed = 0;
  for (const name of STALE_CHUNKS) {
    const p = path.join(DIST, name);
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
      removed++;
    }
  }
  // Xoá mọi chunk dạng devtool.app.<hash>.js còn sót
  for (const f of fs.readdirSync(DIST)) {
    if (/^devtool\.app\.[0-9a-f]{8}\.js(\.map)?$/.test(f)) {
      fs.unlinkSync(path.join(DIST, f));
      removed++;
    }
  }
  if (removed) console.log(`✓ Đã xoá ${removed} file chunk cũ`);
}

function verifyHtmlReferences() {
  let broken = 0;
  const htmlFiles = fs.readdirSync(DIST).filter((f) => f.endsWith('.html'));
  for (const file of htmlFiles) {
    const html = fs.readFileSync(path.join(DIST, file), 'utf8');
    const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    for (const ref of refs) {
      if (/^https?:/.test(ref) || ref.startsWith('//')) continue;
      const target = path.join(DIST, ref.replace(/^\//, ''));
      if (!fs.existsSync(target)) {
        console.error(`✗ ${file} trỏ tới file không tồn tại: ${ref}`);
        broken++;
      }
    }
  }
  if (broken) {
    console.error(`✗ Có ${broken} tham chiếu hỏng.`);
    process.exit(1);
  }
  console.log(`✓ Đã kiểm tra ${htmlFiles.length} file HTML, không có tham chiếu hỏng`);
}

function main() {
  ensureDist();
  ensureSupportFiles();
  ensureStaticSynced();
  if (!rebuildDevtoolHtml()) process.exit(1);
  cleanStaleChunks();
  verifyHtmlReferences();

  const files = fs.readdirSync(DIST).filter((f) => fs.statSync(path.join(DIST, f)).isFile());
  console.log(`✓ unpacked2x/ có ${files.length} file ở tầng gốc.`);
}

export { main };

// Chỉ tự chạy khi gọi trực tiếp `node tools/rebuild-html.mjs`.
// Khi được import (vd từ build-ci.mjs) thì để bên gọi quyết định.
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) main();
