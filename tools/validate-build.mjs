/**
 * validate-build.mjs — chặn release nếu bản build hỏng.
 *
 * Kiểm tra:
 *   1. Đủ file bắt buộc trong unpacked2x/
 *   2. manifest.json hợp lệ, MV3, version khớp package.json
 *   3. Mọi tham chiếu src/href trong HTML đều tồn tại thật (không có link chết)
 *   4. Cú pháp JS của các file chạy trong extension
 *   5. Bundle DevTools panel chứa đúng API v3, KHÔNG còn API v2 đã bỏ
 *   6. Quy ước đặt tên: timestamp chỉ ở tên zip, không chèn vào tên file trong zip
 *   7. Header capture có đủ listener
 *
 * Chạy: node tools/validate-build.mjs   (exit code 1 nếu có lỗi)
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'unpacked2x');

let pass = 0;
let fail = 0;
const errors = [];

function check(label, condition, detail = '') {
  if (condition) {
    pass++;
  } else {
    fail++;
    errors.push(`${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

/* ---------- 0. thư mục build tồn tại ---------- */
if (!fs.existsSync(DIST)) {
  console.error(`✗ Không thấy thư mục build: ${DIST}`);
  console.error('  Hãy chạy: npm run build:ci');
  process.exit(1);
}

const distFiles = fs.readdirSync(DIST);
const exists = (rel) => fs.existsSync(path.join(DIST, rel));
const read = (rel) => fs.readFileSync(path.join(DIST, rel), 'utf8');

/* ---------- 1. file bắt buộc ---------- */
section('1. File bắt buộc');
const REQUIRED = [
  'manifest.json',
  'background.js',
  'content.js',
  'blob-hooks.js',
  'offscreen.html',
  'offscreen.js',
  'popup.html',
  'popup.js',
  'popup.css',
  'devtool.html',
  'devtool.js',
  'devtool.app.html',
  'devtool.app.js',
  'devtool.app.css',
  'devtool.app.init.js',
  'icon.png',
  'lib/fflate.umd.js',
  'lib/naming.js',
  'lib/capture-report.js',
  'lib/sourcemap.js',
];
let missingFiles = 0;
for (const f of REQUIRED) {
  if (!exists(f)) {
    missingFiles++;
    check(f, false, 'không tìm thấy');
  } else {
    check(f, true);
  }
}
console.log(`  ${REQUIRED.length - missingFiles}/${REQUIRED.length} file có mặt`);

/* ---------- 2. manifest ---------- */
section('2. manifest.json');
const manifest = JSON.parse(read('manifest.json'));
check('manifest_version = 3', manifest.manifest_version === 3);
check('có action.default_popup', !!manifest.action?.default_popup);
check('background.service_worker', !!manifest.background?.service_worker);
check('background.type = module', manifest.background?.type === 'module');
check('có devtools_page', !!manifest.devtools_page);
check('đăng ký blob-hooks ở MAIN world document_start',
  (manifest.content_scripts || []).some((cs) =>
    (cs.js || []).includes('blob-hooks.js') && cs.world === 'MAIN' && cs.run_at === 'document_start'
  ));
for (const perm of ['webRequest', 'offscreen', 'scripting', 'downloads', 'storage', 'tabs', 'declarativeNetRequest']) {
  check(`permission: ${perm}`, (manifest.permissions || []).includes(perm));
}

// version phải khớp package.json — lệch nhau là lỗi hay gặp khi release
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
check(
  `version khớp package.json`,
  manifest.version === pkg.version,
  `manifest=${manifest.version}, package=${pkg.version}`
);

/* ---------- 3. tham chiếu trong HTML ---------- */
section('3. Tham chiếu HTML');
for (const file of distFiles.filter((f) => f.endsWith('.html'))) {
  const html = read(file);
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  const missing = refs.filter(
    (r) => !/^https?:/.test(r) && !r.startsWith('//') && !exists(r.replace(/^\//, ''))
  );
  check(`${file} (${refs.length} tham chiếu)`, missing.length === 0, missing.join(', '));
}

/* ---------- 4. cú pháp JS ---------- */
section('4. Cú pháp JS');
for (const f of ['background.js', 'content.js', 'offscreen.js', 'popup.js', 'devtool.js', 'lib/naming.js']) {
  try {
    const code = read(f);
    // Bỏ dòng import/export vì vm.Script không hiểu module
    const stripped = code
      .replace(/^\s*import\s+[^;]+;?\s*$/gm, '')
      .replace(/^\s*export\s+/gm, '')
      .replace(/^\s*export\s*\{[^}]*\}\s*;?\s*$/gm, '');
    new vm.Script(stripped, { filename: f });
    check(f, true);
  } catch (err) {
    check(f, false, err.message);
  }
}

/* ---------- 5. bundle DevTools panel ---------- */
section('5. Bundle DevTools panel');
const bundle = read('devtool.app.js');
check('dùng capture ngầm (saver:getTabResources)', bundle.includes('saver:getTabResources'));
check('quét DOM qua background (saver:scanDom)', bundle.includes('saver:scanDom'));
check('giao tải cho background (saver:startDownload)', bundle.includes('saver:startDownload'));
check('KHÔNG chèn timestamp vào tên file trong zip', !bundle.includes('injectTimestamp'));
check('kích thước bundle hợp lý (>500KB)', bundle.length > 500_000, `${(bundle.length / 1024).toFixed(0)} KB`);

/* ---------- 6. quy ước đặt tên ---------- */
section('6. Quy ước đặt tên');
const offscreen = read('offscreen.js');
const background = read('background.js');
const naming = read('lib/naming.js');
check('naming.js có buildTimestamp', naming.includes('buildTimestamp'));
check('offscreen dùng allocator giữ tên gốc', offscreen.includes('createPlainAllocator'));
check('offscreen KHÔNG gọi createNameAllocator', !offscreen.includes('createNameAllocator('));
check(
  'tên zip có timestamp',
  /\$\{label\}_\$\{batchTimestamp\}\.zip/.test(offscreen),
  'không tìm thấy mẫu tên zip'
);
check('zip có file manifest', offscreen.includes('_download-manifest_'));
check('zip có error log', offscreen.includes('error_'));
check('zip có capture report .txt', offscreen.includes('capture_') && offscreen.includes('buildCaptureReport'));
check('zip có capture report .csv', offscreen.includes('buildCaptureCsv'));
check('có khử trùng URL (dedupeResources)', offscreen.includes('dedupeResources'));
check(
  'có hook blob ở MAIN world',
  background.includes('readBlobInPage') && background.includes('saver:readBlob')
);
check('offscreen xử lý blob riêng', offscreen.includes('resolveBlobContent'));
check('có retry khi tải lỗi', offscreen.includes('MAX_RETRIES') && offscreen.includes('isRetryable'));
check('có tái tạo mã nguồn từ sourcemap', offscreen.includes('extractSourcesFromMap'));
check('khử trùng đường dẫn nguồn giữa các map', offscreen.includes('usedSourcePaths'));

/* ---------- 7. header capture ---------- */
section('7. Bắt header');
check('có onBeforeSendHeaders', background.includes('onBeforeSendHeaders'));
check('có onHeadersReceived', background.includes('onHeadersReceived'));
check('có headersToObject', background.includes('headersToObject'));
check('dùng extraHeaders', background.includes('extraHeaders'));
check('có API getResourceDetail', background.includes('saver:getResourceDetail'));
check('có bật/tắt ghi nhận', background.includes('saver:setRecording'));
check('có bộ lọc URL', background.includes('matchesFilter') && background.includes('saver:setUrlFilter'));

/* ---------- kết quả ---------- */
section('Kết quả');
console.log(`  ${pass} pass, ${fail} fail`);
if (fail) {
  console.error('\n✗ Các mục không đạt:');
  for (const e of errors) console.error(`   - ${e}`);
  process.exit(1);
}
console.log('\n✓ Bản build hợp lệ, sẵn sàng đóng gói.');
