/**
 * capture-report.js — sinh file "capture_<ts>.txt" mô tả toàn bộ lượt capture.
 *
 * Mục đích: khi mở zip ra, người dùng (hoặc người debug) cần biết CHÍNH XÁC
 * extension đã thấy gì và đã làm gì, chứ không chỉ có đống file rời.
 * File này trả lời được các câu hỏi:
 *   - Trang nào, capture lúc nào, bằng phiên bản extension nào?
 *   - Mỗi request: URL, method, status, type, kích thước, nguồn (webRequest / DOM),
 *     request headers, response headers?
 *   - Vì sao một số URL không có trong zip (lỗi mạng, 404, quá lớn, bị bỏ chọn)?
 *   - Nội dung nào được lấy từ bộ nhớ panel thay vì tải lại?
 *
 * Định dạng: văn bản thuần, dễ grep, có cả bản JSON máy đọc được ở cuối file.
 * Không phụ thuộc thư viện ngoài để có thể chạy trong offscreen document.
 */

/** Header nhạy cảm: che bớt giá trị, chỉ giữ độ dài + vài ký tự đầu */
const SENSITIVE_HEADERS = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization']);

function maskSensitive(name, value) {
  if (!SENSITIVE_HEADERS.has(String(name).toLowerCase())) return value;
  const s = String(value);
  if (s.length <= 8) return '***';
  return `${s.slice(0, 4)}…${s.slice(-2)} (${s.length} ký tự)`;
}

function formatHeaders(headers) {
  if (!headers) return ['    (không có)'];
  const entries = Object.entries(headers);
  if (!entries.length) return ['    (không có)'];
  return entries.map(([k, v]) => {
    const value = Array.isArray(v) ? v.map((x) => maskSensitive(k, x)).join(' | ') : maskSensitive(k, v);
    return `    ${k}: ${value}`;
  });
}

function formatBytes(n) {
  if (n == null || Number.isNaN(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function padRight(s, n) {
  const str = String(s ?? '');
  return str.length >= n ? str : str + ' '.repeat(n - str.length);
}

/**
 * @param {object} ctx
 * @param {Array} ctx.requested    danh sách file được yêu cầu tải (từ hàng đợi)
 * @param {Array} ctx.packed       những file đã đóng gói thành công
 * @param {Array} ctx.skipped      file bị bỏ qua (kèm lý do)
 * @param {Array} ctx.errors       lỗi khi tải
 * @param {Array} ctx.domResources tài nguyên do content.js quét được (nếu có)
 * @param {object} ctx.options     tuỳ chọn lượt tải (keepStructure, beautify…)
 * @param {string} ctx.zipName     tên file zip cuối cùng
 * @param {string} ctx.batchTimestamp timestamp của lượt tải
 * @param {string} ctx.pageUrl     URL trang được lưu
 * @param {string} ctx.extensionVersion
 * @param {number} ctx.startedAt
 * @param {number} ctx.finishedAt
 * @param {number} ctx.concurrency
 */
export function buildCaptureReport(ctx) {
  const {
    requested = [],
    packed = [],
    skipped = [],
    errors = [],
    domResources = [],
    options = {},
    zipName = '',
    batchTimestamp = '',
    pageUrl = '',
    extensionVersion = '',
    startedAt = 0,
    finishedAt = Date.now(),
    concurrency = 0,
    sourceStats = null,
  } = ctx;

  const durationMs = startedAt ? finishedAt - startedAt : 0;
  const L = [];
  const rule = (ch = '=') => ch.repeat(78);

  /* ---------------- Phần đầu: tổng quan ---------------- */
  L.push(rule());
  L.push('SAVE ALL RESOURCES — CAPTURE REQUEST REPORT');
  L.push(rule());
  L.push('');
  L.push(`Trang được lưu   : ${pageUrl || '(không rõ)'}`);
  L.push(`Thời điểm capture: ${batchTimestamp}`);
  L.push(`File zip         : ${zipName}`);
  L.push(`Phiên bản ext    : ${extensionVersion || '(không rõ)'}`);
  L.push(`Thời gian chạy   : ${(durationMs / 1000).toFixed(2)} giây`);
  L.push(`Luồng tải song song: ${concurrency || '—'}`);
  L.push('');
  L.push('Tuỳ chọn:');
  L.push(`  Giữ cấu trúc thư mục : ${options.keepStructure ? 'có' : 'không'}`);
  L.push(`  Làm đẹp code         : ${options.beautify ? 'có' : 'không'}`);
  L.push(`  Bỏ qua file rỗng     : ${options.ignoreNoContent ? 'có' : 'không'}`);
  L.push(`  Hỏi nơi lưu          : ${options.saveAs ? 'có' : 'không'}`);
  L.push(`  Tái tạo mã nguồn     : ${options.extractSources ? 'có' : 'không'}`);
  L.push('');
  L.push('Tổng kết:');
  L.push(`  Yêu cầu tải          : ${requested.length}`);
  L.push(`  Đóng gói thành công  : ${packed.length}`);
  L.push(`  Bị bỏ qua            : ${skipped.length}`);
  L.push(`  Tải thất bại         : ${errors.length}`);
  if (domResources.length) L.push(`  Tài nguyên quét từ DOM: ${domResources.length}`);
  if (sourceStats && sourceStats.files) {
    L.push(
      `  Nguồn tái tạo        : ${sourceStats.files} file từ ${sourceStats.maps} sourcemap` +
        (sourceStats.skipped ? ` (bỏ qua ${sourceStats.skipped} mục không có nội dung)` : '')
    );
  }
  L.push('');

  /* ---------------- Danh sách file đã đóng gói ---------------- */
  L.push(rule('-'));
  L.push(`DANH SÁCH FILE TRONG ZIP (${packed.length})`);
  L.push(rule('-'));
  L.push('');
  if (!packed.length) {
    L.push('  (không có file nào)');
    L.push('');
  } else {
    L.push(`  ${padRight('#', 5)} ${padRight('KÍCH THƯỚC', 11)} ${padRight('LOẠI', 10)} ${padRight('STATUS', 7)} ĐƯỜNG DẪN TRONG ZIP`);
    L.push(`  ${'-'.repeat(5)} ${'-'.repeat(11)} ${'-'.repeat(10)} ${'-'.repeat(7)} ${'-'.repeat(30)}`);
    packed.forEach((item, i) => {
      L.push(
        `  ${padRight(i + 1, 5)} ${padRight(formatBytes(item.bytes), 11)} ${padRight(item.type || '?', 10)} ` +
          `${padRight(item.statusCode ?? '—', 7)} ${item.path}`
      );
    });
    L.push('');
  }

  /* ---------------- Bảng request đầy đủ: URL + header ---------------- */
  L.push(rule('-'));
  L.push(`CHI TIẾT REQUEST ĐÃ CAPTURE (${requested.length})`);
  L.push(rule('-'));
  L.push('');

  if (!requested.length) {
    L.push('  (không có request nào)');
    L.push('');
  }

  requested.forEach((f, i) => {
    L.push(`[${i + 1}] ${f.url}`);
    L.push(`    Loại tài nguyên : ${f.type || '(không rõ)'}`);
    L.push(`    Nguồn capture   : ${f.source || 'webRequest'}`);
    if (f.statusCode != null) L.push(`    HTTP status     : ${f.statusCode}`);
    if (f.mimeType) L.push(`    Content-Type    : ${f.mimeType}`);
    if (f.contentLength != null) L.push(`    Content-Length  : ${formatBytes(f.contentLength)}`);
    if (f.ip) L.push(`    IP máy chủ      : ${f.ip}`);
    if (f.fromCache != null) L.push(`    Từ cache        : ${f.fromCache ? 'có' : 'không'}`);
    if (f.capturedAt) L.push(`    Bắt lúc         : ${new Date(f.capturedAt).toISOString()}`);
    if (f.completedAt) L.push(`    Hoàn tất lúc    : ${f.completedAt}`);
    if (f.path) L.push(`    Lưu vào zip tại : ${f.path}`);
    if (f.result) L.push(`    Kết quả         : ${f.result}${f.resultNote ? ` (${f.resultNote})` : ''}`);

    if (f.requestHeaders) {
      L.push('    Request headers:');
      formatHeaders(f.requestHeaders).forEach((l) => L.push(l));
    }
    if (f.responseHeaders) {
      L.push('    Response headers:');
      formatHeaders(f.responseHeaders).forEach((l) => L.push(l));
    }
    L.push('');
  });

  /* ---------------- Danh sách bỏ qua ---------------- */
  if (skipped.length) {
    L.push(rule('-'));
    L.push(`FILE BỊ BỎ QUA (${skipped.length})`);
    L.push(rule('-'));
    L.push('');
    skipped.forEach((s) => {
      L.push(`  ${s.url}`);
      L.push(`    Lý do: ${s.reason}`);
      L.push('');
    });
  }

  /* ---------------- Lỗi ---------------- */
  if (errors.length) {
    L.push(rule('-'));
    L.push(`LỖI KHI TẢI (${errors.length})`);
    L.push(rule('-'));
    L.push('');
    errors.forEach((e) => {
      L.push(`  ${e.url}`);
      L.push(`    Lỗi       : ${e.reason}`);
      L.push(`    Thời điểm : ${e.at}`);
      L.push('');
    });
  }

  /* ---------------- Tài nguyên quét từ DOM nhưng chưa tải ---------------- */
  if (domResources.length) {
    L.push(rule('-'));
    L.push(`TÀI NGUYÊN QUÉT TỪ DOM (${domResources.length})`);
    L.push('(những URL content.js tìm thấy trong DOM/CSSOM — có thể chưa nằm trong zip)');
    L.push(rule('-'));
    L.push('');
    domResources.forEach((r) => {
      L.push(`  [${r.type || 'other'}] ${r.url}`);
    });
    L.push('');
  }

  /* ---------------- Phần máy đọc được ---------------- */
  L.push(rule('-'));
  L.push('MACHINE-READABLE SUMMARY (JSON)');
  L.push(rule('-'));
  L.push('');
  L.push(
    JSON.stringify(
      {
        generator: `Save All Resources v${extensionVersion || '?'}`,
        capturedAt: batchTimestamp,
        pageUrl,
        zipName,
        options,
        concurrency,
        durationMs,
        sourceStats: sourceStats || null,
        counts: {
          requested: requested.length,
          packed: packed.length,
          skipped: skipped.length,
          failed: errors.length,
          domScanned: domResources.length,
        },
        files: packed.map((p) => ({
          path: p.path,
          url: p.url,
          bytes: p.bytes,
          type: p.type,
          statusCode: p.statusCode ?? null,
          source: p.source || null,
          fromMemory: !!p.fromMemory,
        })),
        skipped: skipped.map((s) => ({ url: s.url, reason: s.reason })),
        errors: errors.map((e) => ({ url: e.url, reason: e.reason, at: e.at })),
        // Header cũng có trong JSON nhưng đã che giá trị nhạy cảm
        requests: requested.map((f) => ({
          url: f.url,
          type: f.type,
          source: f.source,
          statusCode: f.statusCode ?? null,
          mimeType: f.mimeType || null,
          contentLength: f.contentLength ?? null,
          ip: f.ip || null,
          path: f.path || null,
          result: f.result || null,
          requestHeaders: f.requestHeaders
            ? Object.fromEntries(
                Object.entries(f.requestHeaders).map(([k, v]) => [
                  k,
                  Array.isArray(v) ? v.map((x) => maskSensitive(k, x)) : maskSensitive(k, v),
                ])
              )
            : null,
          responseHeaders: f.responseHeaders
            ? Object.fromEntries(
                Object.entries(f.responseHeaders).map(([k, v]) => [
                  k,
                  Array.isArray(v) ? v.map((x) => maskSensitive(k, x)) : maskSensitive(k, v),
                ])
              )
            : null,
        })),
      },
      null,
      2
    )
  );
  L.push('');

  return L.join('\n');
}

/**
 * Sinh bản CSV gọn để mở bằng Excel/Google Sheets — tiện lọc và thống kê.
 */
export function buildCaptureCsv(requested = []) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ['STT', 'URL', 'Type', 'Source', 'Status', 'MimeType', 'ContentLength', 'IP', 'PathInZip', 'Result'];
  const rows = requested.map((f, i) => [
    i + 1,
    f.url,
    f.type || '',
    f.source || '',
    f.statusCode ?? '',
    f.mimeType || '',
    f.contentLength ?? '',
    f.ip || '',
    f.path || '',
    f.result || '',
  ]);
  return [header, ...rows].map((r) => r.map(esc).join(',')).join('\n');
}
