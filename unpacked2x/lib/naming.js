/**
 * naming.js — quy ước đặt tên file DUY NHẤT cho toàn extension.
 *
 * QUY ƯỚC MỚI (v3):
 *
 *   1) Tên file zip  : <host>_<timestamp>.zip
 *      vd: example.com_20261203-131500.zip
 *      Có tuỳ chọn thêm nhãn tự đặt: <host>_<nhãn>_<timestamp>.zip
 *
 *   2) File bên trong zip: giữ nguyên tên gốc, CHÈN timestamp ngay TRƯỚC phần mở rộng
 *      vd: app.js       -> app_20261203-131500.js
 *          style.min.css-> style.min_20261203-131500.css
 *          avatar (không đuôi) -> avatar_20261203-131500
 *
 *   3) Nếu trong cùng một thư mục có nhiều file trùng tên gốc, thêm hậu tố thứ tự
 *      ngay sau timestamp:  app_20261203-131500.js, app_20261203-131500_2.js
 *
 *   4) File CSS/JS dùng chung 1 timestamp của CẢ LƯỢT TẢI (batch timestamp)
 *      để dễ nhận biết chúng thuộc cùng một lần lưu. Có thể bật chế độ
 *      "mỗi file một timestamp riêng" nếu muốn giữ đúng giờ tải từng file.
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
 */
export function sanitizeSegment(segment) {
  return String(segment)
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
