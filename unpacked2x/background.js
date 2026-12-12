/**
 * background.js — MV3 service worker
 *
 * Nhiệm vụ:
 *  1. Capture NGẦM mọi request của mọi tab bằng chrome.webRequest (không cần mở DevTools).
 *  2. Điều phối offscreen document để tải song song + nén zip (offscreen có DOM/Blob/OPFS,
 *     service worker thì không).
 *  3. Ghi file zip ra đĩa qua chrome.downloads.download.
 *  4. Cung cấp API cho popup và devtools panel qua chrome.runtime.onMessage.
 *
 * Không dùng chrome.devtools.* ở đây: service worker không có quyền truy cập API đó.
 */

import { safeFileName } from './lib/naming.js';

const MAX_ENTRIES_PER_TAB = 5000;
const OFFSCREEN_PATH = 'offscreen.html';
const OFFSCREEN_JUSTIFICATION = 'Tải song song và nén ZIP cho tính năng Save All Resources';

/** tabId -> { entries: Map<url, entry>, startedAt: number } */
const tabResources = new Map();
/** tabId -> { url, title, startedAt } — metadata để đặt tên file */
const tabMeta = new Map();
/** id của lần chạy hiện tại (để popup biết đang bận) */
let currentRun = null;
let creatingOffscreen = null;

/**
 * Một lượt tải bị coi là "đã chết" nếu không nhận được nhịp tim nào trong bao lâu.
 *
 * Offscreen gửi nhịp tim mỗi 4 giây (kể cả khi đang tải file lớn) và báo tiến trình
 * theo từng file, nên im lặng lâu thế này gần như chắc chắn là nó đã bị đóng hoặc
 * crash vì hết bộ nhớ. Khi đó phải TỰ ĐỘNG mở khoá: nếu không, `currentRun` kẹt
 * vĩnh viễn và mọi lần tải lại đều bị từ chối bằng "Đang có một lượt tải chạy" —
 * đúng tình trạng người dùng gặp phải khi tải từ một site video bị treo giữa chừng.
 *
 * Để 3 phút (chứ không phải 30-60 giây) vì một file media lớn có thể mất gần 60 giây
 * mới xong, và ta thà chậm mở khoá còn hơn cắt nhầm một lượt đang chạy thật.
 */
const RUN_STALE_MS = 180_000;

/**
 * Trạng thái ghi (issue upstream #45 "Start & stop capturing").
 *
 * Mặc định BẬT để hành vi cũ giữ nguyên: nạp extension là ghi ngay.
 * Người dùng có thể tắt để: (a) điều hướng qua trang khác mà vẫn giữ bộ đệm,
 * (b) tiết kiệm RAM khi không cần, (c) tránh ghi nhận request rác.
 */
let recording = true;

/**
 * Bộ lọc URL (port từ PR upstream #76, có sửa lỗi lưu trữ).
 *
 * Cú pháp: nhiều mẫu phân tách bằng '|'; mẫu bắt đầu bằng '!' là loại trừ.
 *   *.js|*.css|!*min.js
 * Hỗ trợ glob cơ bản (*, ?, **) — tự cài đặt để không phải thêm dependency
 * minimatch vào service worker (bundle size + quyền mạng).
 */
let urlFilter = '';

function globToRegExp(pattern) {
  // Chuyển glob sang regex.
  //
  // LƯU Ý: `*` phải khớp ĐƯỢC cả dấu '/'.
  // Ban đầu tôi viết `*` -> '[^/]*' (kiểu glob shell), nhưng mẫu mà UI quảng cáo
  // là `*.js|*.css` áp lên URL ĐẦY ĐỦ (https://a.com/x.js) — URL luôn có '/' sau
  // host nên '[^/]*' khiến mọi mẫu trượt sạch, bộ lọc xoá hết tài nguyên.
  // Dùng '.*' là đúng cho ngữ cảnh URL.
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '.*')
    .replace(/\u0000/g, '.*')
    .replace(/\?/g, '.');
  try {
    return new RegExp(`^${escaped}$`, 'i');
  } catch {
    return null;
  }
}

/**
 * Một URL có thoả bộ lọc hiện hành không?
 * Bộ lọc rỗng = cho qua tất cả.
 */
function matchesFilter(url) {
  const raw = (urlFilter || '').trim();
  if (!raw) return true;
  if (!url) return false;

  const parts = raw
    .split('|')
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return true;

  const positive = [];
  const negative = [];
  for (const p of parts) {
    if (p.startsWith('!')) negative.push(p.slice(1));
    else positive.push(p);
  }

  /**
   * Một mẫu "khớp" nếu trúng URL đầy đủ, hoặc trúng pathname (có/không có '/' đầu).
   * Phải thử cả pathname vì mẫu ngắn kiểu `*min.js` khi so với
   * `https://a.com/app.min.js` sẽ khớp nhờ `.*`, nhưng mẫu `x.js` (không wildcard)
   * chỉ khớp khi so với phần path.
   */
  const hit = (p) => {
    const re = globToRegExp(p);
    if (!re) return false;
    if (re.test(url)) return true;
    try {
      const pathname = new URL(url).pathname;
      return re.test(pathname) || re.test(pathname.replace(/^\//, ''));
    } catch {
      return false;
    }
  };

  const positiveOk = positive.length === 0 || positive.some(hit);
  if (!positiveOk) return false;
  return !negative.some(hit);
}

/* ------------------------------------------------------------------ *
 * 1. CAPTURE NGẦM
 * ------------------------------------------------------------------ */

const IGNORED_PROTOCOL = /^(chrome-extension:|chrome:|devtools:|edge:|about:|moz-extension:|ws:|wss:|data:|blob:)/i;

function ensureBucket(tabId) {
  let bucket = tabResources.get(tabId);
  if (!bucket) {
    bucket = { entries: new Map(), startedAt: Date.now() };
    tabResources.set(tabId, bucket);
  }
  return bucket;
}

function isIgnoredUrl(url) {
  return !url || IGNORED_PROTOCOL.test(url);
}

/**
 * Ghi nhận một request đã hoàn tất. Chỉ nhận GET để tránh rác,
 * và bỏ qua các resource type không phải tài nguyên tĩnh.
 */
/**
 * Gom header thành object phẳng: { 'content-type': '...', 'cache-control': '...' }
 * Nhiều header cùng tên (vd set-cookie) thì gộp thành mảng.
 */
function headersToObject(headers = []) {
  const out = {};
  for (const h of headers) {
    if (!h?.name) continue;
    const key = h.name.toLowerCase();
    if (out[key] === undefined) {
      out[key] = h.value ?? '';
    } else if (Array.isArray(out[key])) {
      out[key].push(h.value ?? '');
    } else {
      out[key] = [out[key], h.value ?? ''];
    }
  }
  return out;
}

function recordEntry(details) {
  const { tabId, url, type, method, statusCode, requestId, responseHeaders, ip, fromCache, timeStamp } = details;
  if (!recording) return;
  if (tabId < 0 || method !== 'GET' || isIgnoredUrl(url)) return;
  if (!matchesFilter(url)) return;

  const bucket = ensureBucket(tabId);
  if (bucket.entries.size >= MAX_ENTRIES_PER_TAB && !bucket.entries.has(url)) return;

  const existing = bucket.entries.get(url);
  const headers = headersToObject(responseHeaders);

  // Giữ bản ghi mới nhất (status/headers có thể đổi sau redirect),
  // nhưng phải bảo toàn requestHeaders đã bắt ở onBeforeSendHeaders —
  // nếu không, bản ghi mới sẽ xoá mất dữ liệu đó.
  //
  // Về `type`: onBeforeSendHeaders/onHeadersReceived chạy TRƯỚC onCompleted và có
  // thể đã tạo entry với type 'other'. Nếu chỉ dùng `existing?.type ||` thì giá trị
  // 'other' đó thắng vĩnh viễn, khiến script/style bị phân loại sai. Vì vậy chỉ giữ
  // type cũ khi nó ĐÃ CỤ THỂ (khác 'other').
  const incomingType = normalizeType(type);
  const keptType = existing?.type && existing.type !== 'other' ? existing.type : incomingType;

  bucket.entries.set(url, {
    ...(existing || {}),
    url,
    type: keptType,
    statusCode: statusCode ?? existing?.statusCode ?? null,
    requestId: requestId || existing?.requestId || null,
    capturedAt: Date.now(),
    source: 'webRequest',
    // --- Metadata phản hồi (không chứa body) ---
    responseHeaders: Object.keys(headers).length ? headers : existing?.responseHeaders || null,
    mimeType: headers['content-type'] || existing?.mimeType || null,
    contentLength: headers['content-length'] ? Number(headers['content-length']) : existing?.contentLength ?? null,
    fromCache: fromCache ?? existing?.fromCache ?? null,
    ip: ip || existing?.ip || null,
    completedAt: timeStamp ? new Date(timeStamp).toISOString() : existing?.completedAt || null,
  });
}

function normalizeType(chromeType) {
  switch (chromeType) {
    case 'image':
      return 'img';
    case 'stylesheet':
      return 'css';
    case 'script':
      return 'js';
    case 'document':
      return 'document';
    case 'font':
      return 'font';
    case 'media':
      return 'media';
    case 'xhr':
      return 'xhr';
    case 'fetch':
      return 'fetch';
    default:
      return chromeType || 'other';
  }
}

chrome.webRequest.onCompleted.addListener(
  (details) => {
    try {
      recordEntry(details);
    } catch (err) {
      console.warn('[SAVER] recordEntry failed:', err);
    }
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

/**
 * Bắt REQUEST headers (những gì trình duyệt gửi đi): Cookie, Authorization,
 * Referer, User-Agent, Range… — hữu ích khi cần dựng lại request thủ công.
 *
 * Lưu ý: header nhạy cảm như Cookie chỉ được trả về khi extension có
 * host permission tương ứng (xem host_permissions trong manifest).
 */
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    try {
      const { tabId, url, method, requestHeaders } = details;
      if (!recording) return;
      if (tabId < 0 || method !== 'GET' || isIgnoredUrl(url)) return;
      if (!matchesFilter(url)) return;
      const bucket = ensureBucket(tabId);
      const existing = bucket.entries.get(url) || { url, type: normalizeType(details.type), source: 'webRequest' };
      existing.requestHeaders = headersToObject(requestHeaders);
      existing.capturedAt = existing.capturedAt || Date.now();
      bucket.entries.set(url, existing);
    } catch (err) {
      console.warn('[SAVER] onBeforeSendHeaders failed:', err);
    }
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders', 'extraHeaders']
);

/**
 * Bắt header ngay khi vừa nhận được (trước khi trình duyệt xử lý redirect),
 * bổ sung những header mà onCompleted có thể đã bỏ qua.
 */
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    try {
      const { tabId, url, method, statusCode, responseHeaders } = details;
      if (!recording) return;
      if (tabId < 0 || method !== 'GET' || isIgnoredUrl(url)) return;
      if (!matchesFilter(url)) return;
      const bucket = ensureBucket(tabId);
      const existing = bucket.entries.get(url) || { url, type: normalizeType(details.type), source: 'webRequest' };
      const headers = headersToObject(responseHeaders);
      existing.responseHeaders = { ...(existing.responseHeaders || {}), ...headers };
      existing.mimeType = headers['content-type'] || existing.mimeType || null;
      existing.statusCode = statusCode ?? existing.statusCode ?? null;
      bucket.entries.set(url, existing);
    } catch (err) {
      console.warn('[SAVER] onHeadersReceived failed:', err);
    }
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders', 'extraHeaders']
);

// Giữ lại cả trường hợp request bị chặn / lỗi để đưa vào error log
chrome.webRequest.onErrorOccurred.addListener(
  (details) => {
    const { tabId, url, method, error } = details;
    if (!recording) return;
    if (tabId < 0 || method !== 'GET' || isIgnoredUrl(url)) return;
    if (!matchesFilter(url)) return;
    const bucket = ensureBucket(tabId);
    const existing = bucket.entries.get(url);
    bucket.entries.set(url, {
      ...(existing || {}),
      url,
      type: existing?.type || 'other',
      statusCode: null,
      capturedAt: Date.now(),
      source: 'webRequest',
      error,
    });
  },
  { urls: ['<all_urls>'] }
);

// Theo dõi tab để biết URL/title phục vụ đặt tên file
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading' && changeInfo.url) {
    // Điều hướng sang document mới => reset bộ đệm của tab đó
    tabResources.set(tabId, { entries: new Map(), startedAt: Date.now() });
  }
  if (changeInfo.status === 'complete' || changeInfo.title || changeInfo.url) {
    tabMeta.set(tabId, {
      url: changeInfo.url || tab?.url || tabMeta.get(tabId)?.url || '',
      title: changeInfo.title || tab?.title || tabMeta.get(tabId)?.title || '',
      updatedAt: Date.now(),
    });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabResources.delete(tabId);
  tabMeta.delete(tabId);
});

/* ------------------------------------------------------------------ *
 * 2. OFFSCREEN DOCUMENT
 * ------------------------------------------------------------------ */

async function hasOffscreenDocument(path) {
  if (!chrome.runtime.getContexts) return false;
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(path)],
  });
  return contexts.length > 0;
}

async function setupOffscreenDocument(path) {
  if (await hasOffscreenDocument(path)) return;
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = chrome.offscreen.createDocument({
    url: path,
    reasons: ['BLOBS', 'WORKERS'],
    justification: OFFSCREEN_JUSTIFICATION,
  });
  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

async function closeOffscreenDocument() {
  try {
    if (await hasOffscreenDocument(OFFSCREEN_PATH)) {
      await chrome.offscreen.closeDocument();
    }
  } catch (err) {
    console.warn('[SAVER] closeOffscreenDocument:', err);
  }
}

/**
 * Giải phóng lượt tải đang kẹt (không còn nhịp tim, hoặc offscreen đã biến mất).
 * Trả về true nếu vừa mở khoá. Đây là lưới an toàn để lần tải sau luôn chạy được.
 *
 * Cố tình DÈ DẶT: chỉ kết luận khi có bằng chứng rõ, vì nếu ta xoá nhầm một lượt
 * đang chạy thì người dùng có thể khởi động lượt thứ hai chồng lên lượt thứ nhất.
 */
async function releaseStaleRun() {
  if (!currentRun) return false;

  const silentFor = Date.now() - (currentRun.lastProgressAt || currentRun.startedAt || 0);

  // 'unknown' khi trình duyệt không có chrome.runtime.getContexts.
  let offscreenState = 'unknown';
  try {
    offscreenState = (await hasOffscreenDocument(OFFSCREEN_PATH)) ? 'alive' : 'gone';
  } catch {
    offscreenState = 'unknown';
  }

  // (a) Im lặng rất lâu: chắc chắn chết (nhịp tim là 4s, tiến trình báo theo file).
  const longSilence = silentFor >= RUN_STALE_MS;
  // (b) Offscreen đã biến mất VÀ im lặng một lúc: crash/OOM.
  const goneAndQuiet = offscreenState === 'gone' && silentFor >= 30_000;
  if (!longSilence && !goneAndQuiet) return false;

  const runId = currentRun.runId;
  currentRun = null;
  console.warn(
    `[SAVER] lượt tải ${runId} không còn phản hồi ` +
      `(im lặng ${Math.round(silentFor / 1000)}s, offscreen: ${offscreenState}) — đã mở khoá.`
  );
  broadcast({
    action: 'saver:progress',
    runId,
    status: 'Lượt tải trước đã dừng đột ngột. Đã mở khoá — bạn có thể tải lại.',
    done: 0,
    total: 0,
    finished: true,
  });
  return true;
}

/* ------------------------------------------------------------------ *
 * 3. ĐIỀU PHỐI TẢI XUỐNG
 * ------------------------------------------------------------------ */

function broadcast(message) {
  // Popup có thể đã đóng -> nuốt lỗi "Receiving end does not exist"
  chrome.runtime.sendMessage(message).catch(() => {});
}

/**
 * Bắt đầu một lượt tải: đẩy danh sách file vào storage (tránh tràn message),
 * bật offscreen document rồi giao việc.
 *
 * LƯU Ý CHO NGƯỜI SỬA SAU — mọi tuỳ chọn mà UI gửi lên PHẢI được ghi vào
 * `downloadQueue` ở dưới. Đã từng có bug: popup gửi `keepAllVersions`,
 * `extractSources`, `domScanned` nhưng hàm này chỉ destructure một phần rồi ghi
 * object mới, nên 3 tuỳ chọn đó bị nuốt mất; offscreen đọc lại với giá trị mặc
 * định `false` nên tính năng "tái tạo mã nguồn gốc từ sourcemap" không bao giờ
 * chạy dù người dùng đã tick. Nay có tools/validate-build.mjs kiểm tra lại việc này.
 */
async function startDownload({
  files,
  zipName,
  keepStructure,
  beautify,
  ignoreNoContent,
  saveAs = true,
  batchTimestamp,
  tabId = null,
  keepAllVersions = false,
  extractSources = false,
  maxFileMB = null,
  domScanned = null,
}) {
  // Lượt trước có thể đã chết mà không ai dọn (offscreen crash) → mở khoá trước khi chặn
  await releaseStaleRun();

  if (currentRun) {
    return { success: false, message: 'Đang có một lượt tải chạy. Vui lòng đợi.' };
  }
  if (!files || !files.length) {
    return { success: false, message: 'Không có file nào được chọn.' };
  }

  const runId = `run_${Date.now()}`;
  currentRun = {
    runId,
    startedAt: Date.now(),
    lastProgressAt: Date.now(),
    status: 'Chuẩn bị…',
    total: files.length,
    done: 0,
    bytes: 0,
  };

  await chrome.storage.local.set({
    downloadQueue: {
      runId,
      files,
      zipName,
      keepStructure: !!keepStructure,
      beautify: !!beautify,
      ignoreNoContent: !!ignoreNoContent,
      saveAs,
      // Nếu panel đã chốt timestamp cho tên zip thì tôn trọng, không thì lấy giờ hiện tại
      batchTimestamp: batchTimestamp || null,
      // tabId để offscreen nhờ đọc blob từ đúng tab
      tabId,
      // --- Các tuỳ chọn dưới đây từng bị nuốt mất (xem ghi chú ở đầu hàm) ---
      keepAllVersions: !!keepAllVersions,
      extractSources: !!extractSources,
      // Giới hạn dung lượng mỗi file (MB); null/0 = không giới hạn
      maxFileMB: Number.isFinite(Number(maxFileMB)) ? Number(maxFileMB) : null,
      // Tài nguyên quét từ DOM, để capture report liệt kê được cả những URL chưa tải
      domScanned: Array.isArray(domScanned) ? domScanned : null,
      queuedAt: Date.now(),
    },
  });

  await setupOffscreenDocument(OFFSCREEN_PATH);
  broadcast({ action: 'saver:progress', runId, status: 'Chuẩn bị…', done: 0, total: files.length });

  // Gửi sang offscreen (không await kết quả tải, chỉ await việc nhận việc)
  chrome.runtime.sendMessage({ action: 'saver:runOffscreenZip', runId }).catch(() => {});

  return { success: true, runId };
}

function updateRun(runId, status, done, total, finished, bytes) {
  if (currentRun && currentRun.runId === runId) {
    currentRun.status = status;
    currentRun.lastProgressAt = Date.now(); // nhịp tim: dùng để phát hiện lượt chết
    if (typeof done === 'number') currentRun.done = done;
    if (typeof total === 'number') currentRun.total = total;
    if (typeof bytes === 'number') currentRun.bytes = bytes;
    if (finished) currentRun = null;
  }
  broadcast({ action: 'saver:progress', runId, status, done, total, bytes, finished: !!finished });
}

/* ------------------------------------------------------------------ *
 * 4. MESSAGE ROUTER
 * ------------------------------------------------------------------ */

const handlers = {
  /** Popup / DevTools panel hỏi danh sách tài nguyên đã capture ngầm của 1 tab */
  'saver:getTabResources': async ({ tabId }) => {
    const bucket = tabResources.get(tabId);
    const meta = tabMeta.get(tabId) || {};
    return {
      success: true,
      tabId,
      url: meta.url || '',
      title: meta.title || '',
      startedAt: bucket?.startedAt || null,
      resources: bucket ? Array.from(bucket.entries.values()) : [],
    };
  },

  /**
   * Lấy CHI TIẾT một tài nguyên: request headers, response headers,
   * và (tuỳ chọn) body thật của response.
   *
   * Về cookie: fetch ở đây dùng `credentials: 'include'` từ service worker, tức là
   * vẫn đi kèm cookie của CHÍNH origin đích (kho cookie của Chrome là dùng chung),
   * nhưng KHÔNG có Referer/session gắn với tab đang xem. Vì vậy tài nguyên sau
   * đăng nhập hoặc chống hotlink có thể trả 403 ở đây — trường hợp đó hãy để
   * offscreen tải (nó cũng dùng `credentials: 'include'` và có rule Referer qua
   * declarativeNetRequest), hoặc bật nội dung từ panel DevTools.
   */
  'saver:getResourceDetail': async ({ tabId, url, withBody = false, maxBytes = 262144 }) => {
    const bucket = tabResources.get(tabId);
    const entry = bucket?.entries.get(url);
    if (!entry) return { success: false, message: 'Không tìm thấy tài nguyên trong bộ đệm.' };

    const detail = { ...entry, bodyKind: 'chưa lấy' };
    if (!withBody) return { success: true, detail };

    try {
      const res = await fetch(url, { credentials: 'include', redirect: 'follow' });
      const buf = new Uint8Array((await res.arrayBuffer()).slice(0, maxBytes));
      const contentType = res.headers.get('content-type') || '';

      if (/^(text|application\/(json|javascript|xml|xhtml))/i.test(contentType)) {
        detail.body = new TextDecoder('utf-8', { fatal: false }).decode(buf);
        detail.bodyKind = 'text';
      } else {
        detail.bodyKind = 'binary';
      }
      detail.bodyBytes = buf.length;
      detail.truncated = buf.length >= maxBytes;
      detail.fetchedStatus = res.status;
    } catch (err) {
      detail.bodyKind = 'error';
      detail.bodyError = String(err?.message || err);
    }

    return { success: true, detail };
  },

  /** Bật/tắt ghi nhận (issue #45). Tắt ghi thì bộ đệm hiện có vẫn giữ nguyên. */
  'saver:setRecording': async ({ value }) => {
    recording = !!value;
    broadcast({ action: 'saver:recordingChanged', recording });
    return { success: true, recording };
  },

  'saver:getRecording': async () => ({ success: true, recording }),

  /**
   * Đặt bộ lọc URL (port PR upstream #76).
   * Cú pháp: '*.js|*.css|!*min.js' — '|' phân tách, '!' là loại trừ.
   * Bộ lọc áp ngay từ lúc ghi, nên request không khớp sẽ không vào bộ đệm.
   */
  'saver:setUrlFilter': async ({ filter }) => {
    urlFilter = String(filter || '');
    return { success: true, filter: urlFilter };
  },

  'saver:getUrlFilter': async () => ({ success: true, filter: urlFilter }),

  /** Kiểm tra một URL có thoả bộ lọc hiện hành không (dùng cho preview ở popup) */
  'saver:testUrlFilter': async ({ url, filter }) => {
    const saved = urlFilter;
    if (typeof filter === 'string') urlFilter = filter;
    const result = matchesFilter(url);
    urlFilter = saved;
    return { success: true, matches: result };
  },

  /** Áp bộ lọc lên toàn bộ bộ đệm hiện có, trả về danh sách URL không khớp */
  'saver:filterTabResources': async ({ tabId, filter }) => {
    const saved = urlFilter;
    if (typeof filter === 'string') urlFilter = filter;
    const bucket = tabResources.get(tabId);
    const kept = [];
    const dropped = [];
    if (bucket) {
      for (const [url, entry] of bucket.entries) {
        if (matchesFilter(url)) kept.push(entry);
        else dropped.push(url);
      }
    }
    urlFilter = saved;
    return { success: true, kept, dropped };
  },

  /**
   * Lấy NỘI DUNG của một blob URL (issue #49, #61).
   *
   * Không thể fetch `blob:` trực tiếp từ background/offscreen — blob gắn với
   * realm của tab. Phải nhờ content.js (chạy trong tab) gọi hàm hook ở MAIN world.
   *
   * Luồng: background -> content.js (executeScript) -> window.__SAVER_READ_BLOB__
   *        -> postMessage -> content.js -> trả về base64 -> background.
   *
   * Về `frameId`: blobId chỉ là uuid cuối URL, KHÔNG duy nhất giữa các frame.
   * Nếu để allFrames và lấy kết quả đầu tiên, ta có thể đọc blob của iframe
   * (quảng cáo chẳng hạn) thay vì frame chính. Vì vậy content.js gắn frameId vào
   * id (`<uuid>@<frameId>`) và ở đây ta dùng frameIds để giới hạn đúng frame.
   */
  'saver:readBlob': async ({ tabId, blobId, frameId = null }) => {
    try {
      const target = { tabId };
      if (frameId !== null && frameId !== undefined) target.frameIds = [frameId];

      const results = await chrome.scripting.executeScript({
        target,
        func: readBlobInPage,
        args: [blobId],
      });

      const hit = (results || []).find((r) => r?.result?.ok);
      if (hit) return { success: true, ...hit.result };

      const firstErr = (results || []).map((r) => r?.result?.error).find(Boolean);
      return { success: false, message: firstErr || 'không đọc được blob trong tab' };
    } catch (err) {
      return { success: false, message: String(err?.message || err) };
    }
  },

  /** Xoá bộ đệm capture của 1 tab (nút Reset) */
  'saver:clearTabResources': async ({ tabId }) => {
    tabResources.set(tabId, { entries: new Map(), startedAt: Date.now() });
    return { success: true };
  },

  /** Quét DOM/CSSOM/Performance trên tab đang xem (bổ sung cho webRequest) */
  'saver:scanDom': async ({ tabId }) => {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ['content.js'],
      });

      // content.js trả về OBJECT {resources, blobs, sourceMapTargets, diagnostics}.
      // Phải gom theo từng trường — nếu chỉ kiểm `Array.isArray(frame.result)` thì
      // MỌI frame đều bị loại và kết quả luôn rỗng.
      const resources = [];
      const blobs = [];
      const sourceMapTargets = [];
      const diagnostics = [];

      for (const frame of results || []) {
        const r = frame?.result;
        if (!r) continue;

        // Tương thích ngược: bản content.js cũ trả về mảng thuần
        if (Array.isArray(r)) {
          resources.push(...r);
          continue;
        }

        if (Array.isArray(r.resources)) resources.push(...r.resources);

        // Gắn frameId THẬT (từ chrome.scripting) vào từng blob. Registry blob là
        // per-frame, nên khi đọc lại phải nhắm đúng frame — nếu để allFrames và
        // lấy kết quả đầu tiên, ta có thể đọc blob của iframe (quảng cáo) thay vì
        // của frame chính.
        if (Array.isArray(r.blobs)) {
          for (const b of r.blobs) blobs.push({ ...b, frameId: frame.frameId ?? 0 });
        }

        if (Array.isArray(r.sourceMapTargets)) sourceMapTargets.push(...r.sourceMapTargets);
        if (r.diagnostics) diagnostics.push(r.diagnostics);
      }

      return {
        success: true,
        resources,
        blobs,
        // Gộp và khử trùng danh sách cần dò source map giữa các frame
        sourceMapTargets: Array.from(new Set(sourceMapTargets)),
        diagnostics: diagnostics.length === 1 ? diagnostics[0] : diagnostics,
      };
    } catch (err) {
      return {
        success: false,
        message: String(err?.message || err),
        resources: [],
        blobs: [],
        sourceMapTargets: [],
        diagnostics: null,
      };
    }
  },

  'saver:startDownload': startDownload,

  'saver:getDownloadState': async () => {
    const staleCleared = await releaseStaleRun();
    const alive = await hasOffscreenDocument(OFFSCREEN_PATH).catch(() => false);
    return {
      success: true,
      isDownloading: !!currentRun,
      status: currentRun?.status || 'Sẵn sàng',
      runId: currentRun?.runId || null,
      done: currentRun?.done || 0,
      total: currentRun?.total || 0,
      bytes: currentRun?.bytes || 0,
      offscreenAlive: alive,
      staleCleared,
    };
  },

  /**
   * Huỷ lượt tải đang chạy (nút "Huỷ" ở popup).
   *
   * Vì sao cần: nếu một file treo (trước đây là treo vĩnh viễn), người dùng không có
   * cách nào thoát ngoài việc gỡ extension. Nay chỉ cần cắt request đang treo ở
   * offscreen rồi giải phóng trạng thái ở đây.
   */
  'saver:cancelDownload': async () => {
    const runId = currentRun?.runId || null;
    // Bảo offscreen cắt mọi request đang treo rồi để nhóm worker tự thoát
    chrome.runtime.sendMessage({ action: 'saver:abortRun' }).catch(() => {});
    currentRun = null;
    broadcast({
      action: 'saver:progress',
      runId,
      status: 'Đã huỷ lượt tải.',
      done: 0,
      total: 0,
      finished: true,
    });
    // Lưới an toàn: nếu offscreen không tự đóng sau khi thoát thì đóng hộ nó.
    // (Đóng ngay sẽ bỏ dở bước dọn OPFS của nó, nên chờ một nhịp.)
    setTimeout(() => {
      closeOffscreenDocument();
    }, 8000);
    return { success: true, runId };
  },

  /** offscreen báo tiến trình (kèm nhịp tim, xem updateRun) */
  'saver:updateProgress': async ({ runId, status, done, total, finished, bytes }) => {
    updateRun(runId, status, done, total, finished, bytes);
    if (finished) {
      // KHÔNG đóng offscreen ngay: blob URL của file zip thuộc về realm của nó, mà
      // chrome.downloads.download mới chỉ BẮT ĐẦU đọc — đóng sớm là download hỏng.
      // Nó cũng còn một hẹn giờ 15s để dọn thư mục tạm trong OPFS.
      setTimeout(() => {
        closeOffscreenDocument();
      }, 30_000);
    }
    return { success: true };
  },

  /** offscreen nhờ service worker ghi file zip ra đĩa */
  'saver:triggerFinalDownload': async ({ blobUrl, filename, saveAs }) => {
    return new Promise((resolve) => {
      chrome.downloads.download(
        { url: blobUrl, filename: safeFileName(filename), saveAs: !!saveAs },
        (downloadId) => {
          const err = chrome.runtime.lastError;
          if (err) {
            resolve({ success: false, message: err.message });
          } else {
            resolve({ success: true, downloadId });
          }
        }
      );
    });
  },

  /** offscreen lấy dữ liệu hàng đợi (đẩy qua storage để không tràn message) */
  'saver:getStorageData': async () => {
    const data = await chrome.storage.local.get('downloadQueue');
    return { success: true, payload: data.downloadQueue || null };
  },

  /** đổi Referer để vượt hotlink-protection khi fetch lại tài nguyên */
  'saver:setReferer': async ({ referer }) => {
    if (!referer || !/^https?:/i.test(referer)) return { success: false };
    const origin = new URL(referer).origin + '/*';
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [1],
        addRules: [
          {
            id: 1,
            priority: 1,
            action: {
              type: 'modifyHeaders',
              requestHeaders: [
                { header: 'Referer', operation: 'set', value: referer },
                { header: 'Origin', operation: 'set', value: new URL(referer).origin },
              ],
            },
            condition: {
              resourceTypes: ['xmlhttprequest', 'other'],
              initiatorDomains: [chrome.runtime.id],
            },
          },
        ],
      });
      return { success: true, rule: origin };
    } catch (err) {
      return { success: false, message: String(err?.message || err) };
    }
  },
};

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  const handler = handlers[request?.action];
  if (!handler) return false;
  Promise.resolve(handler(request, sender))
    .then((result) => sendResponse(result))
    .catch((err) => sendResponse({ success: false, message: String(err?.message || err) }));
  return true; // giữ kênh mở cho phản hồi bất đồng bộ
});

/* ------------------------------------------------------------------ *
 * Hàm chạy TRONG TAB (được executeScript tuần tự hoá)
 * ------------------------------------------------------------------ */

/**
 * Đọc nội dung một blob qua cầu nối MAIN world <-> ISOLATED world.
 *
 * Hàm này chạy ở world ISOLATED (mặc định của executeScript). Nó không truy cập
 * được đối tượng Blob trong MAIN world, nên phải:
 *   1. Gọi `window.__SAVER_READ_BLOB__` — hàm do blob-hooks.js cài ở MAIN world,
 *      nhưng ở ISOLATED world `window` là proxy nên gọi được hàm đó.
 *   2. Hàm hook trả kết quả bằng `window.postMessage`; ở đây ta lắng nghe.
 *
 * Lưu ý: HÀM NÀY PHẢI TỰ CHỨA — executeScript chạy nó ở tab, không có closure
 * của background.js. Vì vậy mọi thứ cần thiết đều khai báo bên trong.
 */
function readBlobInPage(blobId) {
  return new Promise((resolve) => {
    const requestId = `rb_${Date.now()}_${Math.random().toString(16).slice(2)}`;

    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(value);
    };

    function onMessage(event) {
      // Chỉ nhận message của chính trang này (không nhận từ iframe khác origin)
      if (event.source !== window) return;
      const d = event.data;
      if (!d || !d.__saverBlobReply || d.requestId !== requestId) return;
      done({
        ok: !!d.ok,
        base64: d.base64 || null,
        size: d.size ?? null,
        type: d.type || '',
        name: d.name || null,
        ext: d.ext || '',
        revoked: !!d.revoked,
        error: d.error || null,
      });
    }

    window.addEventListener('message', onMessage);

    const timer = setTimeout(() => {
      done({ ok: false, error: 'hết thời gian chờ đọc blob' });
    }, 20000);

    // Kích hoạt hàm hook ở MAIN world
    try {
      if (typeof window.__SAVER_READ_BLOB__ !== 'function') {
        done({ ok: false, error: 'blob hook chưa được cài trong trang này' });
        return;
      }
      // Không await: hook tự postMessage kết quả về
      window.__SAVER_READ_BLOB__(blobId, requestId);
    } catch (err) {
      done({ ok: false, error: String(err?.message || err) });
    }
  });
}

/* ------------------------------------------------------------------ *
 * 5. TIỆN ÍCH DÙNG CHUNG CHO OFFSCREEN / UI
 * ------------------------------------------------------------------ */

chrome.runtime.onInstalled.addListener(() => {
  // Lấy version từ manifest, KHÔNG hardcode — tránh lệch như bản cũ (log ghi 3.0.0
  // trong khi manifest đã 3.2.0).
  let version = '?';
  try {
    version = chrome.runtime.getManifest().version;
  } catch {
    /* ignore */
  }
  console.log(`[SAVER] Save All Resources ${version} — capture ngầm đã sẵn sàng.`);
});
