/**
 * sourcemap.js — tái tạo mã nguồn gốc từ file .map.
 *
 * VÌ SAO ĐÂY LÀ TÍNH NĂNG ĂN TIỀN:
 * Upstream chỉ tải được bundle đã minify. Người dùng hỏi nhiều lần (issue #72
 * "Download .ts webpack", #75 "Not working in latest Chromium", #25) rằng họ cần
 * file .ts/.tsx GỐC chứ không phải app.min.js. Upstream không giải quyết được vì
 * phụ thuộc chrome.devtools.inspectedWindow, vốn trả rỗng cho virtual resource.
 *
 * Với kiến trúc webRequest của bản fork, ta bắt được .map thật từ mạng. Mà file .map
 * theo chuẩn source map v3 thường chứa `sourcesContent[]` — TOÀN BỘ mã nguồn gốc
 * nhúng sẵn. Nghĩa là ta có thể ghi ra đúng cây thư mục .ts/.tsx như tác giả viết.
 *
 * Module này chỉ phụ thuộc TextEncoder/JSON nên chạy được trong offscreen document.
 */

/** Giới hạn an toàn: sourcemap quá lớn dễ làm treo offscreen */
const MAX_MAP_BYTES = 40 * 1024 * 1024;
/** Giới hạn số file nguồn ghi ra từ một map (tránh map 10k file làm ngập zip) */
const MAX_SOURCES_PER_MAP = 3000;

/**
 * Phân tích một file .map (đã parse JSON) và trả về danh sách {path, content}.
 *
 * Xử lý các biến thể thực tế:
 *   - sourcesContent có giá trị null (nhiều bundler bỏ nội dung để nhẹ map)
 *   - sources chứa scheme ảo: webpack://, ng://, vite://, rollup://
 *   - sourceRoot làm tiền tố đường dẫn
 *   - đường dẫn tuyệt đối kiểu /src/app.ts hoặc ../src/app.ts
 *   - tên file trùng nhau sau khi chuẩn hoá
 *
 * @param {object} map  đối tượng JSON của sourcemap
 * @param {string} mapUrl URL của file .map (để suy thư mục gốc)
 * @param {string} bundlePath đường dẫn của bundle trong zip (để đặt thư mục nguồn cạnh nó)
 * @param {Function} sanitizeSegment hàm làm sạch tên file
 * @returns {{files: Array<{path: string, content: string}>, skipped: number}}
 */
export function extractSourcesFromMap(map, mapUrl, bundlePath, sanitizeSegment) {
  const result = { files: [], skipped: 0 };
  if (!map || !Array.isArray(map.sources)) return result;

  const sources = map.sources;
  const contents = Array.isArray(map.sourcesContent) ? map.sourcesContent : [];
  const sourceRoot = typeof map.sourceRoot === 'string' ? map.sourceRoot : '';

  // Thư mục gốc để đặt nguồn: cạnh bundle, trong thư mục con _sources/
  // Lưu ý: nếu bundlePath là tên file trần (không có '/'), thì nó KHÔNG có thư mục
  // cha — phải trả về '' chứ không phải chính tên file, nếu không baseDir sẽ thành
  // "app.min.js/_sources/..." (sai).
  const bundleStr = String(bundlePath || '');
  const bundleDir = bundleStr.includes('/') ? bundleStr.replace(/\/[^/]*$/, '') : '';
  const baseDir = bundleDir ? `${bundleDir}/_sources` : '_sources';

  /** Khử trùng đường dẫn sau chuẩn hoá */
  const used = new Set();

  const limit = Math.min(sources.length, MAX_SOURCES_PER_MAP);

  for (let i = 0; i < limit; i++) {
    const rawSource = sources[i];
    if (typeof rawSource !== 'string') {
      result.skipped++;
      continue;
    }

    // Chỉ ghi file có nội dung: nhiều map bỏ sourcesContent để nhẹ
    const content = contents[i];
    if (typeof content !== 'string' || !content) {
      result.skipped++;
      continue;
    }

    const relPath = normalizeSourcePath(rawSource, sourceRoot, mapUrl, sanitizeSegment);
    if (!relPath) {
      result.skipped++;
      continue;
    }

    // Khử trùng: cùng đường dẫn xuất hiện nhiều lần trong sources
    let finalPath = `${baseDir}/${relPath}`;
    if (used.has(finalPath)) {
      const dot = finalPath.lastIndexOf('.');
      const stamp = `_${i + 1}`;
      finalPath = dot > 0 ? `${finalPath.slice(0, dot)}${stamp}${finalPath.slice(dot)}` : `${finalPath}${stamp}`;
    }
    used.add(finalPath);

    result.files.push({ path: finalPath, content });
  }

  if (sources.length > limit) result.skipped += sources.length - limit;
  return result;
}

/**
 * Chuẩn hoá đường dẫn nguồn thành đường dẫn tương đối an toàn.
 *
 * Ví dụ:
 *   "webpack://myapp/./src/components/Button.tsx"  -> "src/components/Button.tsx"
 *   "ng://MyModule/src/app.ts"                     -> "src/app.ts"
 *   "/home/user/proj/src/index.ts"                 -> "home/user/proj/src/index.ts"
 *   "../src/util.ts"                               -> "src/util.ts"
 */
function normalizeSourcePath(rawSource, sourceRoot, mapUrl, sanitizeSegment) {
  let p = rawSource.trim();
  if (!p) return null;

  // Bỏ scheme ảo của bundler: giữ phần sau host
  const schemeMatch = p.match(/^([a-z][a-z0-9+.-]*):\/\/([^/]*)\/?(.*)$/i);
  if (schemeMatch) {
    const [, scheme, host, rest] = schemeMatch;
    // webpack:///./src/app.ts  (host rỗng)  vs  webpack://app/./src/app.ts
    p = rest || host || '';
    // Với scheme lạ, ghép thêm tên host nếu nó giống tên thư mục gốc
    if (!p && host) p = host;
    if (scheme.toLowerCase() === 'webpack' && host && host.includes('.') && !rest) {
      p = host;
    }
  }

  // Ghép sourceRoot nếu có và đường dẫn còn tương đối
  if (sourceRoot && !/^[a-z][a-z0-9+.-]*:\/\//i.test(sourceRoot) && !p.startsWith('/')) {
    const root = sourceRoot.replace(/\/+$/, '');
    if (root && !p.startsWith(root + '/')) p = `${root}/${p}`;
  }

  // Bỏ tiền tố ổ đĩa Windows: C:\proj\src\a.ts
  p = p.replace(/^[a-zA-Z]:[\\/]/, '');

  // Chuẩn hoá dấu gạch chéo và giải quyết . và ..
  p = p.replace(/\\/g, '/');
  const segments = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      segments.pop();
      continue;
    }
    segments.push(seg);
  }
  if (!segments.length) return null;

  // Giải mã percent-encoding và làm sạch từng đoạn
  const safe = segments
    .map((seg) => {
      let s = seg;
      if (s.includes('%')) {
        try {
          s = decodeURIComponent(s);
        } catch {
          /* giữ nguyên */
        }
      }
      return sanitizeSegment ? sanitizeSegment(s) : s;
    })
    .filter(Boolean);

  if (!safe.length) return null;
  return safe.join('/');
}

/**
 * Tải và phân tích một file .map, trả về danh sách file nguồn.
 *
 * @param {string} mapUrl
 * @param {Function} fetchImpl hàm fetch (để test có thể bơm vào)
 * @param {object} opts { bundlePath, sanitizeSegment, timeoutMs }
 */
export async function fetchAndExtractSources(mapUrl, fetchImpl, opts = {}) {
  const { bundlePath = '', sanitizeSegment, timeoutMs = 30000 } = opts;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(mapUrl, { credentials: 'include', signal: controller.signal });
    if (!res.ok) return { files: [], skipped: 0, error: `HTTP ${res.status}` };

    const text = await res.text();
    if (text.length > MAX_MAP_BYTES) {
      return { files: [], skipped: 0, error: `map quá lớn (${(text.length / 1048576).toFixed(1)} MB)` };
    }

    let map;
    try {
      map = JSON.parse(text);
    } catch {
      // Có map bị bọc trong `)]}'` (JSON hijacking guard) — thử cắt
      const cleaned = text.replace(/^[^\{\[]*/, '');
      try {
        map = JSON.parse(cleaned);
      } catch {
        return { files: [], skipped: 0, error: 'JSON không hợp lệ' };
      }
    }

    const extracted = extractSourcesFromMap(map, mapUrl, bundlePath, sanitizeSegment);
    return { ...extracted, error: null };
  } catch (err) {
    return { files: [], skipped: 0, error: String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}
