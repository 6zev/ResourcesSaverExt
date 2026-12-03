/**
 * naming.js — quy ước đặt tên file DUY NHẤT cho toàn extension.
 *
 * QUY ƯỚC HIỆN HÀNH (v3.1):
 *
 *   1) Tên file zip  : <host>_<timestamp>.zip
 *      vd: example.com_20261203-131500.zip
 *
 *   2) Timestamp CHỈ nằm ở tên file zip. Tên file bên trong zip giữ NGUYÊN XI
 *      như trên server:  app.js -> app.js,  style.min.css -> style.min.css
 *
 *   3) Nếu nhiều tài nguyên khác nhau cùng đường dẫn, file thứ hai trở đi được
 *      thêm hậu tố thứ tự:  app.js, app_2.js, app_3.js
 *
 *   4) Hai file do extension tự sinh vẫn có timestamp để biết thuộc lượt tải nào:
 *      _download-manifest_<ts>.json, error_<ts>.log, capture_<ts>.txt
 *
 * Ghi chú lịch sử: bản v3 đầu tiên từng chèn timestamp vào cả tên file bên trong
 * zip (injectTimestamp). Cách đó đã bị bỏ theo yêu cầu người dùng. Hàm
 * injectTimestamp() và createNameAllocator() vẫn được giữ lại trong file này
 * để tái dùng nếu sau này cần, nhưng offscreen.js KHÔNG gọi chúng nữa —
 * nó dùng createPlainAllocator() để giữ nguyên tên gốc.
 */

const PAD = (n, len = 2) => String(n).padStart(len, '0');

/**
 * Sinh timestamp dạng YYYYMMDD-HHMMSS (giờ máy người dùng).
 * @param {number|Date} [when]
 * @returns {string}
 */
export function buildTimestamp(when = Date.now()) {
  const d = when instanceof Date ? when : new Date(when);
  return (
    `${d.getFullYear()}${PAD(d.getMonth() + 1)}${PAD(d.getDate())}` +
    `-${PAD(d.getHours())}${PAD(d.getMinutes())}${PAD(d.getSeconds())}`
  );
}

/** Bản ngắn gọn cho tên file: YYYYMMDD (dùng khi muốn tên gọn) */
export function buildDateStamp(when = Date.now()) {
  const d = when instanceof Date ? when : new Date(when);
  return `${d.getFullYear()}${PAD(d.getMonth() + 1)}${PAD(d.getDate())}`;
}

/**
 * Chèn timestamp vào tên file, ngay trước phần mở rộng cuối cùng.
 *   injectTimestamp('app.js', '20261203-131500') -> 'app_20261203-131500.js'
 *   injectTimestamp('.env',  '20261203-131500') -> '.env_20261203-131500'
 *   injectTimestamp('data.tar.gz', 'T')         -> 'data.tar_T.gz'
 */
export function injectTimestamp(filename, timestamp) {
  if (!filename) return `file_${timestamp}`;
  const ts = `_${timestamp}`;

  // File ẩn kiểu .gitignore: không có "extension" theo nghĩa thông thường
  if (/^\.[^.]/.test(filename) && filename.indexOf('.', 1) === -1) {
    return `${filename}${ts}`;
  }

  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return `${filename}${ts}`;
  return `${filename.slice(0, dot)}${ts}${filename.slice(dot)}`;
}

/**
 * Thêm hậu tố thứ tự: name.js -> name_2.js (chèn trước phần mở rộng)
 */
export function withOrdinal(filename, ordinal) {
  if (ordinal <= 1) return filename;
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return `${filename}_${ordinal}`;
  return `${filename.slice(0, dot)}_${ordinal}${filename.slice(dot)}`;
}

/**
 * Làm sạch tên file / đoạn path để an toàn trên mọi hệ điều hành.
 *
 * Xử lý cả trường hợp percent-encoding (issue upstream #40: URL có %20, %2F
 * khiến tên file bị lệch so với thực tế). Giải mã trước, rồi mới loại ký tự cấm.
 */
export function sanitizeSegment(segment) {
  let s = String(segment);
  // Giải mã percent-encoding nếu có; thất bại thì giữ nguyên bản gốc
  if (s.includes('%')) {
    try {
      s = decodeURIComponent(s);
    } catch {
      /* giữ nguyên */
    }
  }
  return s
    .replace(/[\u0000-\u001f<>:"|?*\\]/g, '')
    .replace(/^\.+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Làm sạch một path đầy đủ (giữ dấu /) */
export function sanitizePath(path) {
  return String(path || '')
    .split('/')
    .map((seg) => sanitizeSegment(seg))
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
}

/** Tên file an toàn cho chrome.downloads.download */
export function safeFileName(name) {
  const cleaned = String(name || 'resources.zip').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
  return cleaned.replace(/^\.+/, '_').slice(0, 200);
}

/** Làm sạch hostname thành nhãn file: www.a-b.com -> www.a-b.com */
export function hostLabel(url) {
  try {
    return new URL(url).hostname.replace(/[^A-Za-z0-9.-]/g, '_');
  } catch {
    return 'resources';
  }
}

const MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'text/css': 'css',
  'text/html': 'html',
  'text/plain': 'txt',
  'text/javascript': 'js',
  'application/javascript': 'js',
  'application/x-javascript': 'js',
  'application/json': 'json',
  'application/manifest+json': 'json',
  'application/ld+json': 'json',
  'application/xml': 'xml',
  'text/xml': 'xml',
  'application/pdf': 'pdf',
  'font/woff': 'woff',
  'font/woff2': 'woff2',
  'font/ttf': 'ttf',
  'font/otf': 'otf',
  'application/font-woff': 'woff',
  'application/font-woff2': 'woff2',
  'application/vnd.ms-fontobject': 'eot',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
};

/** Suy ra extension từ Content-Type khi URL không có đuôi */
export function inferExtensionFromMime(mimeType) {
  if (!mimeType) return null;
  const clean = String(mimeType).split(';')[0].trim().toLowerCase();
  if (MIME_EXT[clean]) return MIME_EXT[clean];
  const tail = clean.split('/')[1];
  if (!tail) return null;
  if (tail.includes('+')) return tail.split('+')[1] || tail.split('+')[0];
  return /^[a-z0-9]{2,5}$/.test(tail) ? tail : null;
}

/** Suy ra extension từ vài byte đầu (magic number) — dự phòng cuối cùng */
export function inferExtensionFromBytes(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const hex = Array.from(u.slice(0, 12))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  if (hex.startsWith('ffd8ff')) return 'jpg';
  if (hex.startsWith('89504e47')) return 'png';
  if (hex.startsWith('47494638')) return 'gif';
  if (hex.startsWith('52494646') && hex.slice(16, 24) === '57454250') return 'webp';
  if (hex.startsWith('25504446')) return 'pdf';
  if (hex.startsWith('1f8b')) return 'gz';
  if (hex.startsWith('504b0304')) return 'zip';
  if (hex.startsWith('00000020') && hex.slice(8, 16) === '66747970') return 'mp4';
  if (hex.startsWith('494433')) return 'mp3';
  const head = new TextDecoder('utf-8', { fatal: false }).decode(u.slice(0, 64)).trimStart();
  if (head.startsWith('<!DOCTYPE') || head.startsWith('<html') || head.startsWith('<HTML')) return 'html';
  if (head.startsWith('<?xml')) return 'xml';
  if (head.startsWith('<svg')) return 'svg';
  if (head.startsWith('{') || head.startsWith('[')) return 'json';
  return null;
}

/** Chuẩn hoá path dùng cho việc giữ cấu trúc thư mục */
export function normalizeForPath(url) {
  try {
    const u = new URL(url);
    let p = decodeURIComponent(u.pathname);
    if (p.endsWith('/')) p += 'index.html';
    return p;
  } catch {
    return '/' + String(url).replace(/[?#].*$/, '');
  }
}

/**
 * Khoá định danh cho một URL — dùng để khử trùng lặp.
 *
 * Vì sao cần: cùng một tài nguyên thường bị bắt nhiều lần (webRequest + content.js,
 * hoặc trang tải lại). Nếu không gom, zip sẽ có nhiều bản sao giống hệt nhau
 * (issue upstream #66: "Lots of duplicated files in zip").
 *
 * Quy tắc:
 *   - Bỏ fragment (#hash) vì không ảnh hưởng nội dung tài nguyên
 *   - Bỏ tham số tracking phổ biến (utm_*, fbclid, gclid…) — nhưng GIỮ các tham số
 *     còn lại, vì nhiều site phục vụ nội dung khác nhau theo query (issue #20)
 *   - Chuẩn hoá scheme/host về chữ thường
 *   - Giữ nguyên path (phân biệt hoa/thường vì server có thể phân biệt)
 *
 * @param {string} url
 * @param {boolean} [stripTracking=true]
 * @returns {string} khoá định danh
 */
export function canonicalUrlKey(url, stripTracking = true) {
  try {
    const u = new URL(url);
    u.hash = '';
    if (stripTracking) {
      const junk = /^(utm_|fbclid|gclid|dclid|msclkid|_ga|ref_?$|mc_|igshid|yclid)/i;
      const keep = [];
      for (const [k, v] of u.searchParams.entries()) {
        if (!junk.test(k)) keep.push([k, v]);
      }
      // Sắp xếp để ?a=1&b=2 và ?b=2&a=1 coi là cùng một tài nguyên
      keep.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      const search = keep.map(([k, v]) => `${k}=${v}`).join('&');
      u.search = search ? `?${search}` : '';
    }
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase();
    return u.href;
  } catch {
    // URL không hợp lệ (data:, blob:, webpack://) → dùng chuỗi thô đã bỏ fragment
    return String(url).split('#')[0];
  }
}

/**
 * Khử trùng lặp danh sách tài nguyên theo URL canonical, giữ bản ghi "tốt nhất".
 *
 * "Tốt nhất" theo thứ tự ưu tiên:
 *   1. Bản có statusCode thành công (2xx/3xx) hơn bản lỗi
 *   2. Bản có nhiều thông tin hơn: responseHeaders > requestHeaders > type cụ thể
 *   3. Bản được bắt sớm hơn (giữ nguyên lần xuất hiện đầu)
 *
 * @param {Array} list
 * @param {object} [options]
 * @param {boolean} [options.keepAllVersions=false] true = không gộp, giữ mọi bản
 * @returns {{items: Array, duplicates: number}} danh sách đã gộp + số bản bị gộp
 */
export function dedupeResources(list = [], { keepAllVersions = false } = {}) {
  if (keepAllVersions) return { items: list.slice(), duplicates: 0 };

  const byKey = new Map();
  let duplicates = 0;

  const score = (r) => {
    let s = 0;
    const code = r?.statusCode;
    if (code == null) s += 1;
    else if (code >= 200 && code < 400) s += 3;
    else s -= 1;
    if (r?.responseHeaders) s += 2;
    if (r?.requestHeaders) s += 1;
    if (r?.mimeType) s += 1;
    if (r?.type && r.type !== 'other') s += 1;
    if (r?.contentLength != null) s += 1;
    if (r?.ip) s += 1;
    return s;
  };

  for (const item of list) {
    if (!item?.url) continue;
    const key = canonicalUrlKey(item.url);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, item);
      continue;
    }
    duplicates++;
    // Thay bằng bản có điểm cao hơn, nhưng bù các trường còn thiếu từ bản cũ
    const better = score(item) > score(existing) ? item : existing;
    const worse = better === item ? existing : item;
    for (const [k, v] of Object.entries(worse)) {
      if (better[k] === undefined || better[k] === null) better[k] = v;
    }
    byKey.set(key, better);
  }

  return { items: Array.from(byKey.values()), duplicates };
}

/**
 * Bộ cấp phát tên file: đảm bảo không trùng trong cùng một thư mục,
 * đồng thời áp timestamp theo quy ước.
 *
 * @param {string} timestampOfBatch timestamp dùng chung cho cả lượt tải
 * @param {boolean} perFileTimestamp true = mỗi file một timestamp riêng (giờ tải thật)
 */
export function createNameAllocator({ timestampOfBatch, perFileTimestamp = false }) {
  /** dirPath -> Map<lowercasedName, count> */
  const used = new Map();

  return function allocate({ dir = '', filename, capturedAt }) {
    const safeDir = sanitizePath(dir);
    const stamp = perFileTimestamp ? buildTimestamp(capturedAt || Date.now()) : timestampOfBatch;

    const rawName = sanitizeSegment(filename || 'file');
    const stamped = injectTimestamp(rawName || `file_${stamp}`, stamp);

    const key = safeDir.toLowerCase();
    if (!used.has(key)) used.set(key, new Map());
    const dirMap = used.get(key);

    const lower = stamped.toLowerCase();
    const count = (dirMap.get(lower) || 0) + 1;
    dirMap.set(lower, count);

    const finalName = withOrdinal(stamped, count);
    return { dir: safeDir, name: finalName, path: safeDir ? `${safeDir}/${finalName}` : finalName };
  };
}
