/**
 * test-download.mjs — test hồi quy cho bug "treo ở 90-98% file".
 *
 * Cách chạy:  node tools/test-download.mjs      (hoặc npm run test:download)
 *
 * Test này dựng một HTTP server CỤC BỘ cố tình hành xử giống CDN của site video:
 * gửi header rồi gửi được một đoạn body và sau đó **im lặng mãi mãi** (không kết
 * thúc response, cũng không đóng socket).
 *
 *   - Case `legacy-stall` dựng lại ĐÚNG logic cũ trong offscreen.js
 *     (`fetchWithTimeout` xoá timer ngay khi có header + `res.arrayBuffer()`
 *     không có timeout) và CHỨNG MINH nó treo vô hạn. Đây là nguyên nhân làm
 *     tiến trình đứng ở 90-98%, kéo theo `running` trong offscreen và `currentRun`
 *     trong background không bao giờ được giải phóng → mọi lần tải lại đều bị
 *     từ chối.
 *   - Các case còn lại kiểm tra `lib/download.js` mới: cắt được khi stall, cắt
 *     được khi hết trần thời gian, chặn file quá lớn trước và giữa luồng, và vẫn
 *     tải bình thường với file lớn nhưng chảy đều (đồng hồ stall được bơm lại).
 *
 * Server luôn tắt ở cuối (closeAllConnections) nên process thoát được.
 *
 * Ghi chú: lib/download.js là ESM nhưng package.json của repo không khai báo
 * "type": "module" (vì auto.js chạy qua babel-node theo kiểu cũ), nên Node in ra
 * cảnh báo MODULE_TYPELESS_PACKAGE_JSON. npm script chạy kèm --no-warnings để
 * log test sạch; chạy trực tiếp `node tools/test-download.mjs` vẫn hoạt động.
 */
import http from 'node:http';
import { fetchToSink, isRetryableResult, formatBytes, sizeAwareTimeout } from '../src/static/lib/download.js';

const KB = 1024;

let pass = 0;
const failures = [];

function check(label, condition, detail = '') {
  if (condition) {
    pass++;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const elapsed = (from) => Date.now() - from;

/* ------------------------------------------------------------------ *
 * Server cục bộ mô phỏng các kiểu hành vi thật
 * ------------------------------------------------------------------ */
const CHUNK = 64 * KB;

function createServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const openEnded = new Set(); // giữ socket mở cho các route "treo"

    switch (url.pathname) {
      // 1. Bình thường: khai báo độ dài, gửi đủ
      case '/ok': {
        const body = Buffer.alloc(256 * KB, 0x41);
        res.writeHead(200, { 'content-type': 'application/javascript', 'content-length': String(body.length) });
        // gửi làm 4 nhịp để onChunk được gọi nhiều lần
        for (let i = 0; i < 4; i++) res.write(body.subarray(i * 64 * KB, (i + 1) * 64 * KB));
        res.end();
        break;
      }

      // 2. Treo giữa body: có header, có 64KB, rồi im lặng vĩnh viễn
      case '/stall': {
        res.writeHead(200, {
          'content-type': 'video/mp4',
          'content-length': String(5 * 1024 * KB),
        });
        res.write(Buffer.alloc(CHUNK, 0x42));
        openEnded.add(res); // KHÔNG gọi res.end()
        break;
      }

      // 3. Khai báo file khổng lồ ngay từ header
      case '/declared-huge': {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(800 * 1024 * KB) });
        res.write(Buffer.alloc(CHUNK, 0x43));
        openEnded.add(res);
        break;
      }

      // 4. Không khai báo độ dài, chảy mãi (chunked) — phải cắt giữa luồng
      case '/endless-chunked': {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) return clearInterval(timer);
          res.write(Buffer.alloc(CHUNK, 0x44));
        }, 5);
        res.on('close', () => clearInterval(timer));
        openEnded.add(res);
        break;
      }

      // 5. Chảy chậm nhưng KHÔNG chết (mỗi 300ms một chunk) — không được cắt oan
      case '/slow-but-alive': {
        let sent = 0;
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(5 * CHUNK) });
        const timer = setInterval(() => {
          if (res.destroyed || res.writableEnded) return clearInterval(timer);
          res.write(Buffer.alloc(CHUNK, 0x45));
          sent++;
          if (sent >= 5) {
            clearInterval(timer);
            res.end();
          }
        }, 300);
        break;
      }

      // 6. Stream dài để test huỷ từ bên ngoài
      case '/for-cancel': {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        const timer = setInterval(() => {
          if (res.destroyed || res.writableEnded) return clearInterval(timer);
          res.write(Buffer.alloc(CHUNK, 0x46));
        }, 10);
        res.on('close', () => clearInterval(timer));
        openEnded.add(res);
        break;
      }

      default:
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
    }
  });

  server.on('clientError', () => {});
  return server;
}

/* ------------------------------------------------------------------ *
 * Logic CŨ — dựng lại y nguyên để chứng minh nó treo
 * ------------------------------------------------------------------ */
async function legacyFetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer); // <-- xoá timer ngay khi header về
  }
}

async function legacyDownload(url, { timeoutMs, signal }) {
  const res = await legacyFetchWithTimeout(url, { signal }, timeoutMs);
  const buf = new Uint8Array(await res.arrayBuffer()); // <-- không có timeout
  return buf.length;
}

/* ------------------------------------------------------------------ *
 * Chạy test
 * ------------------------------------------------------------------ */
async function main() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  console.log(`Server test: ${base}`);

  let legacyAbort = null;

  try {
    /* ---------- 1. Chứng minh bug cũ ---------- */
    section('1. Logic CŨ (trước khi sửa) trên route treo giữa body');
    {
      const controller = new AbortController();
      legacyAbort = controller;
      const started = Date.now();
      const outcome = await Promise.race([
        legacyDownload(`${base}/stall`, { timeoutMs: 1000, signal: controller.signal })
          .then(() => 'settled')
          .catch((e) => `rejected:${e?.name}`),
        sleep(4000).then(() => 'hung'),
      ]);
      console.log(`  → kết quả sau ${elapsed(started)} ms: ${outcome}`);
      check(
        'logic cũ TREO vô hạn dù đã đặt timeout 1s (đúng như bug 90-98%)',
        outcome === 'hung',
        `thực tế: ${outcome}`
      );
    }

    /* ---------- 2. Logic mới: stall ---------- */
    section('2. Logic MỚI — server treo giữa body');
    {
      const started = Date.now();
      const res = await fetchToSink(`${base}/stall`, { stallTimeoutMs: 1200, totalTimeoutMs: 30000 });
      const ms = elapsed(started);
      console.log(`  → ${ms} ms | ok=${res.ok} stalled=${res.stalled} bytes=${formatBytes(res.bytes)} | ${res.reason}`);
      check('không treo: hàm settle và trả lỗi', res.ok === false);
      check('đánh dấu stalled', res.stalled === true);
      check('đã nhận được phần body trước khi treo', res.bytes >= CHUNK, `bytes=${res.bytes}`);
      check('cắt trong khoảng hợp lý (< 6s)', ms < 6000, `${ms} ms`);
      check('reason đọc được cho người dùng', /ngừng gửi dữ liệu/.test(res.reason), res.reason);
      check('coi là lỗi tạm thời → có thử lại', isRetryableResult(res) === true);
    }

    /* ---------- 3. Logic mới: file khai báo quá lớn ---------- */
    section('3. Logic MỚI — file khai báo 800 MB, giới hạn 10 MB');
    {
      const started = Date.now();
      const res = await fetchToSink(`${base}/declared-huge`, {
        maxContentLength: 10 * 1024 * KB,
        stallTimeoutMs: 3000,
      });
      const ms = elapsed(started);
      console.log(`  → ${ms} ms | ok=${res.ok} tooLarge=${res.tooLarge} bytes=${formatBytes(res.bytes)} | ${res.reason}`);
      check('bỏ qua ngay, không kéo body', res.tooLarge === true && res.bytes === 0, `bytes=${res.bytes}`);
      check('rất nhanh (< 1s)', ms < 1000, `${ms} ms`);
      check('KHÔNG thử lại file quá lớn', isRetryableResult(res) === false);
      check('reason nêu rõ giới hạn', /giới hạn/.test(res.reason), res.reason);
    }

    /* ---------- 4. Logic mới: stream vô tận không khai báo độ dài ---------- */
    section('4. Logic MỚI — stream chunked vô tận, giới hạn 2 MB');
    {
      const res = await fetchToSink(`${base}/endless-chunked`, {
        maxBytes: 2 * 1024 * KB,
        stallTimeoutMs: 3000,
        totalTimeoutMs: 30000,
      });
      console.log(`  → ok=${res.ok} tooLarge=${res.tooLarge} bytes=${formatBytes(res.bytes)} | ${res.reason}`);
      check('cắt giữa luồng khi vượt maxBytes', res.tooLarge === true);
      check('dừng gần ngưỡng (không vượt quá 1 chunk)', res.bytes >= 2 * 1024 * KB && res.bytes < 2 * 1024 * KB + CHUNK, `${res.bytes}`);
      check('KHÔNG thử lại', isRetryableResult(res) === false);
    }

    /* ---------- 5. Logic mới: chảy chậm nhưng còn sống ---------- */
    section('5. Logic MỚI — chảy chậm 300 ms/chunk, stallTimeout 1s');
    {
      const started = Date.now();
      const res = await fetchToSink(`${base}/slow-but-alive`, { stallTimeoutMs: 1000, totalTimeoutMs: 30000 });
      const ms = elapsed(started);
      console.log(`  → ${ms} ms | ok=${res.ok} bytes=${formatBytes(res.bytes)}`);
      check('KHÔNG cắt oan (đồng hồ stall được bơm lại mỗi chunk)', res.ok === true && res.stalled === false);
      check('nhận đủ 5 chunk', res.bytes === 5 * CHUNK, `${res.bytes}`);
    }

    /* ---------- 6. Logic mới: huỷ từ bên ngoài ---------- */
    section('6. Logic MỚI — người dùng bấm Huỷ (AbortSignal)');
    {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 250);
      const started = Date.now();
      const res = await fetchToSink(`${base}/for-cancel`, {
        signal: controller.signal,
        stallTimeoutMs: 5000,
        totalTimeoutMs: 30000,
      });
      const ms = elapsed(started);
      console.log(`  → ${ms} ms | ok=${res.ok} cancelled=${res.cancelled} bytes=${formatBytes(res.bytes)}`);
      check('dừng ngay khi bị huỷ', res.cancelled === true && res.ok === false);
      check('thoát nhanh (< 2s)', ms < 2000, `${ms} ms`);
    }

    /* ---------- 7. Logic mới: onStart + onChunk ---------- */
    section('7. Logic MỚI — hook onStart/onChunk dùng cho OPFS');
    {
      const chunks = [];
      let startInfo = null;
      let bytesSoFar = 0;
      const res = await fetchToSink(`${base}/ok`, {
        onStart: (info) => {
          startInfo = { status: info.status, contentType: info.contentType, contentLength: info.contentLength };
        },
        onChunk: (chunk, total) => {
          chunks.push(chunk.length);
          bytesSoFar = total;
        },
      });
      console.log(`  → start=${JSON.stringify(startInfo)} chunks=${chunks.join('+')} bytesSoFar=${bytesSoFar}`);
      check('onStart có content-type + content-length trước khi đọc body', startInfo?.contentType === 'application/javascript' && startInfo?.contentLength === 256 * KB);
      // Số nhịp KHÔNG cố định: tầng TCP/HTTP tự gộp/tách chunk của server,
      // điều cần đảm bảo là onChunk được gọi theo luồng (>= 2 nhịp) và tổng byte khớp.
      check('onChunk được gọi theo luồng (>= 2 nhịp)', chunks.length >= 2, `${chunks.length}`);
      check('tổng byte khớp body', res.bytes === 256 * KB && bytesSoFar === 256 * KB);
      check('kết quả ok', res.ok === true && res.status === 200);
    }

    /* ---------- 8. Trần thời gian động theo kích thước ---------- */
    section('8. Trần thời gian động theo Content-Length');
    {
      // /slow-but-alive: 5 chunk × 300 ms ≈ 1,5 s, Content-Length 320 KB.
      // Truyền hàm 800 ms -> phải được áp NGAY SAU khi biết độ dài (trước đó chỉ có
      // trần tạm cho giai đoạn nối).
      const started = Date.now();
      const res = await fetchToSink(`${base}/slow-but-alive`, {
        totalTimeoutMs: () => 800,
        stallTimeoutMs: 5000,
      });
      const ms = elapsed(started);
      console.log(`  → ${ms} ms | timedOut=${res.timedOut} bytes=${formatBytes(res.bytes)} | ${res.reason}`);
      check('hàm totalTimeoutMs được áp theo Content-Length', res.timedOut === true);
      check('cắt quanh mốc 800 ms', ms >= 700 && ms < 3000, `${ms} ms`);

      // sizeAwareTimeout: rộng cho file lớn, chặt cho file nhỏ, có kẹp hai đầu
      check('sizeAwareTimeout: file nhỏ dùng trần tối thiểu', sizeAwareTimeout(100 * KB, 45_000, 600_000) === 45_000);
      check(
        'sizeAwareTimeout: 300 MB vẫn đủ thời gian cho mạng 256 KB/s',
        sizeAwareTimeout(300 * 1024 * KB) > 60_000,
        `${sizeAwareTimeout(300 * 1024 * KB)}`
      );
      check('sizeAwareTimeout: bị kẹp bởi trần tối đa', sizeAwareTimeout(5 * 1024 * 1024 * KB) === 600_000);
      check('sizeAwareTimeout: không rõ độ dài -> 3 phút', sizeAwareTimeout(null) === 180_000);
    }
  } finally {
    /* Dọn dẹp: huỷ request treo của test logic cũ + đóng server */
    try {
      legacyAbort?.abort();
    } catch {
      /* ignore */
    }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await sleep(50);
  }

  section('Kết quả');
  console.log(`  ${pass} pass, ${failures.length} fail`);
  if (failures.length) {
    console.error('\n✗ Không đạt:');
    for (const f of failures) console.error(`   - ${f}`);
    process.exit(1);
  }
  console.log('\n✓ Chốt thời gian hoạt động đúng: server treo không còn làm kẹt lượt tải.');
}

main().catch((err) => {
  console.error('✗ Test lỗi:', err);
  process.exit(1);
});
