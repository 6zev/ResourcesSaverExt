/**
 * offscreen.js — "động cơ tải nền".
 *
 * Vì sao cần offscreen document:
 *   - service worker MV3 không có DOM/Blob/URL.createObjectURL và có thể bị tắt giữa chừng.
 *   - offscreen document có đủ DOM API, OPFS (navigator.storage) và stream, nên có thể
 *     tải hàng nghìn file song song rồi nén thành một zip lớn mà không tràn RAM.
 *
 * Luồng:
 *   1. Xin hàng đợi từ background (đi qua chrome.storage để tránh giới hạn message).
 *   2. Worker pool tải song song (8 luồng), giữ cookie, tự đoán extension.
 *      Mỗi file được tải qua `lib/download.js` — có trần thời gian, phát hiện server
 *      treo giữa body và chặn file quá lớn; byte được GHI THẲNG xuống OPFS theo luồng
 *      nên không giữ cả file trong RAM.
 *   3. Ghi từng file vào OPFS để giải phóng RAM.
 *   4. Nén zip bằng fflate (streaming), chèn timestamp vào tên file theo quy ước.
 *   5. Ghi zip vào OPFS -> tạo blob URL -> nhờ background gọi chrome.downloads.download.
 *
 * Vì sao không còn `res.arrayBuffer()`:
 *   Bản trước đây gọi `fetchWithTimeout()` (xoá timer ngay khi header về) rồi
 *   `await res.arrayBuffer()`. Khi server ngừng gửi giữa body, lời hứa đó treo VĨNH VIỄN:
 *   tiến trình đứng ở 90-98% file, và vì `running` ở đây không bao giờ được giải phóng,
 *   mọi lần tải lại đều bị từ chối. Xem lib/download.js và tools/test-download.mjs.
 */

import {
  buildTimestamp,
  inferExtensionFromMime,
  inferExtensionFromBytes,
  sanitizePath,
  sanitizeSegment,
  withOrdinal,
  hostLabel,
  dedupeResources,
} from './lib/naming.js';

import { fetchToSink, isRetryableResult, formatBytes, sizeAwareTimeout } from './lib/download.js';
import { buildCaptureReport, buildCaptureCsv } from './lib/capture-report.js';
import { fetchAndExtractSources, extractSourcesFromMap } from './lib/sourcemap.js';

/** Phiên bản extension, đọc 1 lần từ manifest để nhét vào report */
let cachedVersion = '';
function extensionVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    cachedVersion = chrome.runtime.getManifest().version || '';
  } catch {
    cachedVersion = '';
  }
  return cachedVersion;
}

/**
 * Cấp phát tên file KHÔNG kèm timestamp — dùng khi người dùng tắt tuỳ chọn.
 * Vẫn khử trùng tên trong cùng thư mục bằng hậu tố _2, _3…
 */
function createPlainAllocator() {
  const used = new Map();
  return function allocate({ dir = '', filename }) {
    const safeDir = sanitizePath(dir);
    const key = safeDir.toLowerCase();
    if (!used.has(key)) used.set(key, new Map());
    const dirMap = used.get(key);

    const raw = sanitizeSegment(filename || 'file');
    const lower = raw.toLowerCase();
    const count = (dirMap.get(lower) || 0) + 1;
    dirMap.set(lower, count);

    const name = count === 1 ? raw : withOrdinal(raw, count);
    return { dir: safeDir, name, path: safeDir ? `${safeDir}/${name}` : name };
  };
}

/**
 * Số luồng tải song song. 8 là điểm cân bằng tốt: đủ nhanh cho trang vài nghìn file,
 * mà không làm nghẽn kết nối hay khiến server chặn.
 */
const MAX_CONCURRENT = 8;
/**
 * Trần thời gian TỐI THIỂU cho MỘT file (file nhỏ cũng phải có đủ thời gian nối +
 * tải xong), tính cả header lẫn toàn bộ body. Trần THẬT được suy ra theo
 * Content-Length qua sizeAwareTimeout() — xem lib/download.js.
 */
const PER_FILE_TIMEOUT_MS = 45_000;
/** Trần thời gian TỐI ĐA cho một file rất lớn (media vài trăm MB trên mạng chậm) */
const PER_FILE_MAX_TIMEOUT_MS = 600_000;
/** Server không gửi thêm byte nào trong bao lâu thì coi như treo (bơm lại mỗi chunk) */
const STALL_TIMEOUT_MS = 15_000;
/** Số lần thử lại tối đa cho lỗi TẠM THỜI (5xx/429/mạng chập) */
const MAX_RETRIES = 2;
/** Thử lại tối đa khi bị treo/hết thời gian (ngắn hơn, vì mỗi lượt đã tốn 60s) */
const MAX_RETRIES_ON_STALL = 1;
const RETRY_DELAY_MS = 600;
/** File nhỏ hơn ngưỡng này và là văn bản thì mới làm đẹp được (đọc lại từ OPFS) */
const BEAUTIFY_MAX_BYTES = 5 * 1024 * 1024;
/** Số byte đầu dùng để đoán phần mở rộng (magic bytes) trước khi mở file OPFS */
const SNIFF_BYTES = 4096;
/** Giới hạn dung lượng mỗi file, tính bằng MB (0 = không giới hạn) */
const DEFAULT_MAX_FILE_MB = 512;
/** Nhịp tim gửi về background để nó phát hiện offscreen đã chết */
const HEARTBEAT_MS = 4000;

let running = false;
/** Lượt tải đang chạy: { controller, cancelled } — dùng cho nút Huỷ */
let activeRun = null;

const fflateLib = () => {
  const lib = self.fflate || (typeof window !== 'undefined' ? window.fflate : null);
  if (!lib) throw new Error('Không nạp được thư viện nén (fflate). Kiểm tra lib/fflate.umd.js');
  return lib;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ *
 * Làm đẹp mã nguồn (không kéo Prettier vào offscreen)
 * ------------------------------------------------------------------ */

/**
 * Làm đẹp nhẹ nhàng cho HTML/CSS/JS/JSON mà không cần kéo cả Prettier vào offscreen
 * (offscreen chỉ nạp script tĩnh, không qua bundler nên không import được module npm).
 *
 * - JSON : JSON.stringify với 2 space.
 * - CSS  : thụt lề theo dấu { } ; giữ nguyên nội dung khai báo.
 * - JS   : chuẩn hoá xuống dòng, thụt lề theo { } ( ) [ ] ; không đổi ngữ nghĩa.
 * - HTML : thụt lề theo thẻ mở/đóng, giữ nguyên nội dung <pre>/<textarea>/<script>/<style>.
 */
function beautifyContent(text, filename) {
  if (typeof text !== 'string' || !text) return text;
  const ext = (filename.match(/\.([A-Za-z0-9]+)$/) || [, ''])[1].toLowerCase();
  try {
    if (ext === 'json') return JSON.stringify(JSON.parse(text), null, 2);
    if (ext === 'css') return beautifyBraces(text);
    if (ext === 'js' || ext === 'mjs') return beautifyBraces(text);
    if (ext === 'html' || ext === 'htm') return beautifyHtml(text);
  } catch (err) {
    console.warn('[SAVER] beautify bỏ qua', filename, err?.message);
  }
  return text;
}

function beautifyBraces(src) {
  let out = '';
  let indent = 0;
  let inStr = null;
  let inLineComment = false;
  let inBlockComment = false;
  const pad = () => '  '.repeat(Math.max(0, indent));

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLineComment) {
      out += ch;
      if (ch === '\n') {
        inLineComment = false;
        out += pad();
      }
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += next;
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (inStr) {
      out += ch;
      if (ch === '\\') {
        out += src[i + 1] ?? '';
        i++;
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += ch + next;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch;
      out += ch;
      continue;
    }

    if (ch === '{') {
      indent++;
      out += '{\n' + pad();
      continue;
    }
    if (ch === '}') {
      indent = Math.max(0, indent - 1);
      out = out.replace(/[ \t]+$/, '');
      out += '\n' + pad() + '}';
      if (next === ';') continue;
      out += '\n' + pad();
      continue;
    }
    if (ch === ';') {
      out += ';\n' + pad();
      continue;
    }
    if (ch === '\n') {
      out = out.replace(/[ \t]+$/, '');
      out += '\n' + pad();
      continue;
    }
    out += ch;
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

const HTML_VERBATIM = /^(pre|textarea|script|style)$/i;

function beautifyHtml(src) {
  const tokens = src.split(/(<[^>]+>)/).filter((t) => t !== '');
  let out = '';
  let indent = 0;
  let verbatimTag = null;

  for (const token of tokens) {
    if (token.startsWith('<')) {
      const nameMatch = token.match(/^<\/?\s*([a-zA-Z0-9:-]+)/);
      const name = nameMatch ? nameMatch[1] : '';
      const isClosing = /^<\//.test(token);
      const isSelfClosing = /\/>$/.test(token) || /^<(br|hr|img|input|meta|link|source|area|base|col|embed|track|wbr)\b/i.test(token);
      const isDecl = /^<[!?]/.test(token);

      if (!isClosing && !isSelfClosing && !isDecl) {
        if (verbatimTag === null && HTML_VERBATIM.test(name)) {
          verbatimTag = name.toLowerCase();
          out += '  '.repeat(indent) + token;
          continue;
        }
        out += '  '.repeat(indent) + token + '\n';
        indent++;
        continue;
      }
      if (isClosing) {
        if (verbatimTag && name.toLowerCase() === verbatimTag) {
          verbatimTag = null;
          out += '\n' + '  '.repeat(indent) + token + '\n';
          continue;
        }
        indent = Math.max(0, indent - 1);
        out += '  '.repeat(indent) + token + '\n';
        continue;
      }
      out += '  '.repeat(indent) + token + '\n';
      continue;
    }

    if (verbatimTag) {
      out += token;
      continue;
    }
    const text = token.trim();
    if (text) out += '  '.repeat(indent) + text + '\n';
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/* ------------------------------------------------------------------ *
 * Tải một file: LUỒNG -> OPFS
 * ------------------------------------------------------------------ */

/** Ghép các mẩu đã hứng để đoán phần mở rộng */
function concatSniff(parts, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Mở (và tạo) file trong OPFS theo đường dẫn tương đối */
async function openOpfsFile(tempDir, dirPath, name) {
  let dir = tempDir;
  for (const part of sanitizePath(dirPath).split('/').filter(Boolean)) {
    dir = await dir.getDirectoryHandle(part, { create: true });
  }
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  return { dir, handle, writable };
}

/** Xoá file dở trong OPFS (nuốt lỗi — file có thể chưa từng được tạo) */
async function removeQuietly(dir, name) {
  if (!dir || !name) return;
  try {
    await dir.removeEntry(name);
  } catch {
    /* ignore */
  }
}

/**
 * Tài nguyên KHÔNG tải bằng mạng được: nội dung panel DevTools đã có sẵn trong
 * bộ nhớ (`inline`), hoặc `blob:` do trang tự tạo (phải nhờ background đọc qua hook
 * ở MAIN world vì blob gắn với realm của tab, không fetch lại được).
 *
 * Không thử lại: nguồn đã ở ngoài tầm kiểm soát của mạng.
 */
async function attemptLocalFile(file, tempDir, opt) {
  const { keepStructure, preferred } = opt;
  const dirPath = keepStructure && file.path ? file.path.replace(/\/[^/]*$/, '') : '';

  let bytes = null;
  let contentType = '';
  let nameHint = file.filename || '';
  let fromMemory = false;
  let fromBlobHook = false;

  try {
    if (typeof file.inline === 'string' && file.inline.length) {
      if (file.inlineEncoding === 'base64') {
        const bin = atob(file.inline);
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } else {
        bytes = new TextEncoder().encode(file.inline);
      }
      fromMemory = true;
    } else {
      let res;
      try {
        res = await chrome.runtime.sendMessage({
          action: 'saver:readBlob',
          tabId: opt.blobTabId,
          blobId: file.blobId || String(file.url).split('/').pop(),
          // Giới hạn đúng frame đã liệt kê blob, tránh đọc nhầm blob của iframe
          frameId: file.frameId ?? null,
        });
      } catch (err) {
        const wrapped = new Error(`không gọi được cầu nối blob: ${err?.message || err}`);
        wrapped.isBlobError = true;
        throw wrapped;
      }

      // Dùng `== null` chứ không `!res.base64`: blob 0 byte có base64 là chuỗi rỗng
      // và vẫn là nội dung HỢP LỆ.
      if (!res?.success || res.base64 == null) {
        const err = new Error(res?.message || 'không đọc được nội dung blob');
        err.isBlobError = true;
        throw err;
      }

      const bin = atob(res.base64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      contentType = res.type || '';
      if (res.name) nameHint = res.name;
      fromBlobHook = true;
      if (res.ext && !/\.[A-Za-z0-9]{1,6}$/.test(nameHint)) nameHint = `${nameHint}.${res.ext}`;
    }
  } catch (err) {
    const message = String(err?.message || err);
    return {
      ok: false,
      bytes: 0,
      allocated: null,
      failure: {
        ok: false,
        cancelled: false,
        tooLarge: false,
        error: message,
        reason: err?.isBlobError ? `Không đọc được blob: ${message}` : message,
      },
    };
  }

  let name = sanitizeSegment(nameHint || 'file');
  const hasExt = /\.[A-Za-z0-9]{1,6}$/.test(name) && !/^\.[^.]/.test(name);
  if (!hasExt) {
    const ext = inferExtensionFromMime(contentType) || inferExtensionFromBytes(bytes);
    if (ext) name = `${name || 'file'}.${ext}`;
  }

  const allocated = preferred || opt.allocate({ dir: dirPath, filename: name });
  let opened = null;
  try {
    opened = await openOpfsFile(tempDir, allocated.dir, allocated.name);
    if (bytes.length) await opened.writable.write(bytes);
    await opened.writable.close();
    return {
      ok: true,
      bytes: bytes.length,
      name: allocated.name,
      dir: allocated.dir,
      path: allocated.path,
      handle: opened.handle,
      dirHandle: opened.dir,
      mime: contentType,
      status: 200,
      retries: 0,
      fromMemory,
      fromBlobHook,
    };
  } catch (err) {
    const message = String(err?.message || err);
    await removeQuietly(opened?.dir, allocated.name);
    return {
      ok: false,
      bytes: 0,
      allocated,
      failure: { ok: false, cancelled: false, tooLarge: false, error: message, reason: `Lỗi ghi OPFS: ${message}` },
    };
  }
}

/**
 * MỘT lượt tải một file (không thử lại — việc thử lại do fetchFile lo).
 *
 * Byte được ghi xuống OPFS ngay khi về tới, nên RAM chỉ giữ tối đa vài KB đầu
 * (để đoán phần mở rộng) thay vì cả file — đây là điều kiện để tải được media
 * vài trăm MB mà không làm nổ bộ nhớ của tab.
 */
async function attemptDownload(file, tempDir, opt) {
  const { keepStructure, maxBytes, run, preferred } = opt;

  const dirPath = keepStructure && file.path ? file.path.replace(/\/[^/]*$/, '') : '';
  let contentType = '';
  let dir = null;
  let handle = null;
  let writable = null;
  let allocated = preferred || null;
  let written = 0;
  let sniffParts = [];
  let sniffLen = 0;

  /** Mở file OPFS ngay khi biết đủ thông tin (hoặc khi hết luồng) */
  const ensureOpen = async () => {
    if (writable) return;
    let name = sanitizeSegment(file.filename || '');
    const hasExt = /\.[A-Za-z0-9]{1,6}$/.test(name) && !/^\.[^.]/.test(name);
    if (!hasExt) {
      const ext = inferExtensionFromMime(contentType) || inferExtensionFromBytes(concatSniff(sniffParts, sniffLen));
      if (ext) name = `${name || 'file'}.${ext}`;
    }
    if (allocated) {
      // Thử lại sau khi hỏng dở: dùng lại đúng tên cũ (file dở đã bị xoá khỏi OPFS),
      // nhờ vậy tên file trong zip không bị đánh số _2 vô cớ chỉ vì một lần mạng chập.
    } else {
      allocated = opt.allocate({ dir: dirPath, filename: name });
    }
    const opened = await openOpfsFile(tempDir, allocated.dir, allocated.name);
    dir = opened.dir;
    handle = opened.handle;
    writable = opened.writable;
    if (sniffLen) {
      await writable.write(concatSniff(sniffParts, sniffLen));
      written += sniffLen;
      sniffParts = [];
      sniffLen = 0;
    }
  };

  const onChunk = async (chunk) => {
    if (!writable && sniffLen < SNIFF_BYTES) {
      sniffParts.push(chunk);
      sniffLen += chunk.length;
      if (sniffLen < SNIFF_BYTES) return; // còn chờ thêm để đoán đuôi
      await ensureOpen();
      return;
    }
    await ensureOpen();
    await writable.write(chunk);
    written += chunk.length;
  };

  const result = await fetchToSink(file.url, {
    // Trần thời gian suy ra từ Content-Length: file 5 MB có ~64s, file 300 MB có
    // ~10 phút, còn server không khai báo độ dài thì 3 phút + lưới stall 15s.
    totalTimeoutMs: (contentLength) => sizeAwareTimeout(contentLength, PER_FILE_TIMEOUT_MS, PER_FILE_MAX_TIMEOUT_MS),
    stallTimeoutMs: STALL_TIMEOUT_MS,
    maxBytes,
    maxContentLength: maxBytes,
    signal: run.controller.signal,
    onStart: (info) => {
      contentType = info.contentType || '';
    },
    onChunk,
  });

  // Hết luồng mà file chưa được mở (file rất nhỏ) -> mở và ghi nốt
  if (result.ok && !writable && sniffLen) await ensureOpen();

  if (!result.ok) {
    if (writable) {
      try {
        await writable.close();
      } catch {
        /* ignore */
      }
      await removeQuietly(dir, allocated?.name);
    }
    return { ok: false, failure: result, allocated, bytes: written };
  }

  if (writable) {
    try {
      await writable.close();
    } catch (err) {
      return {
        ok: false,
        failure: { ...result, ok: false, error: `không ghi được vào OPFS: ${err?.message || err}`, reason: 'lỗi ghi OPFS' },
        allocated,
        bytes: written,
      };
    }
  }

  return {
    ok: true,
    bytes: written,
    name: allocated?.name || 'file',
    dir: allocated?.dir || '',
    path: allocated?.path || allocated?.name || 'file',
    handle,
    dirHandle: dir,
    mime: contentType,
    status: result.status,
  };
}

/** Số lần được phép thử lại cho một kiểu lỗi */
function retryBudget(failure) {
  if (!failure) return 0;
  if (failure.cancelled || failure.tooLarge) return 0; // vô nghĩa, chỉ tốn thời gian
  if (failure.stalled || failure.timedOut) return MAX_RETRIES_ON_STALL;
  return isRetryableResult(failure) ? MAX_RETRIES : 0;
}

/**
 * Tài nguyên này lấy từ bộ nhớ (panel DevTools) hay từ cầu nối blob, thay vì tải mạng?
 */
function isLocalResource(file) {
  if (typeof file?.inline === 'string' && file.inline.length) return true;
  if (file?.isBlob) return true;
  return String(file?.url || '').startsWith('blob:');
}

/** Tải một file kèm thử lại có backoff; luôn kết thúc (không bao giờ treo) */
async function fetchFile(file, tempDir, opt) {
  // Nguồn tại chỗ (inline / blob) không có gì để thử lại
  if (isLocalResource(file)) return attemptLocalFile(file, tempDir, opt);

  let last = null;
  let preferred = null;
  for (let attempt = 0; ; attempt++) {
    const outcome = await attemptDownload(file, tempDir, { ...opt, preferred });
    if (outcome.ok) {
      outcome.retries = attempt;
      return outcome;
    }
    last = outcome;
    preferred = outcome.allocated || preferred; // giữ tên đã cấp để không sinh ra _2 vô cớ
    if (attempt >= retryBudget(outcome.failure)) return outcome;
    await sleep(RETRY_DELAY_MS * (attempt + 1));
  }
}

/* ------------------------------------------------------------------ *
 * Lượt tải
 * ------------------------------------------------------------------ */

async function handleBackgroundDownload(runId) {
  if (running) {
    // KHÔNG gửi finished:true ở đây — nếu gửi, background sẽ tưởng lượt đang chạy đã
    // xong, mở khoá UI và đóng offscreen ngay giữa chừng.
    chrome.runtime
      .sendMessage({
        action: 'saver:updateProgress',
        runId,
        status: 'Đang có một lượt tải khác chạy.',
        done: 0,
        total: 0,
        finished: false,
      })
      .catch(() => {});
    return;
  }
  running = true;

  const run = { controller: new AbortController(), cancelled: false };
  activeRun = run;

  let tempDirName = null;
  let zipFileName = null;
  const opfsRoot = await navigator.storage.getDirectory();

  /* ---- Báo tiến trình + nhịp tim ----
   * Nhịp tim 4s giúp background phát hiện offscreen đã chết (OOM, bị đóng) mà đặt
   * lại trạng thái, nhờ đó lần tải sau KHÔNG bị chặn bởi "đang có lượt tải chạy". */
  let lastStatus = 'Chuẩn bị…';
  let lastDone = 0;
  let lastTotal = 0;
  let totalBytes = 0;
  const report = (status, done = lastDone, total = lastTotal, finished = false) => {
    lastStatus = status;
    lastDone = done;
    lastTotal = total;
    chrome.runtime
      .sendMessage({
        action: 'saver:updateProgress',
        runId,
        status,
        done,
        total,
        bytes: totalBytes,
        finished,
      })
      .catch(() => {});
  };
  const heartbeat = setInterval(() => report(lastStatus), HEARTBEAT_MS);

  try {
    const storage = await chrome.runtime.sendMessage({ action: 'saver:getStorageData' });
    const payload = storage?.payload;
    if (!payload?.files?.length) throw new Error('Hàng đợi rỗng — không có gì để tải.');

    const {
      files: rawFiles,
      zipName,
      keepStructure,
      beautify,
      ignoreNoContent,
      saveAs,
      batchTimestamp: givenStamp,
      queuedAt,
      domScanned,
      keepAllVersions = false,
      extractSources = false,
      tabId: blobTabId = null,
      maxFileMB: rawMaxFileMB,
    } = payload;
    if (!rawFiles?.length) throw new Error('Hàng đợi rỗng — không có gì để tải.');

    // Giới hạn dung lượng mỗi file (0 hoặc không hợp lệ = không giới hạn)
    const parsedMaxFileMB = Number(rawMaxFileMB);
    const maxFileMB = Number.isFinite(parsedMaxFileMB) ? parsedMaxFileMB : DEFAULT_MAX_FILE_MB;
    const maxBytes = maxFileMB > 0 ? maxFileMB * 1024 * 1024 : Infinity;

    // Khử trùng theo URL canonical (issue upstream #66: zip đầy file trùng lặp).
    // Mặc định gộp; đặt keepAllVersions=true nếu muốn giữ mọi phiên bản (?v=1, ?v=2…).
    const { items: files, duplicates } = dedupeResources(rawFiles, { keepAllVersions });
    if (duplicates) console.log(`[SAVER] đã gộp ${duplicates} bản ghi trùng URL`);

    const batchTimestamp = givenStamp || buildTimestamp(queuedAt || Date.now());

    // QUY ƯỚC v3.1: timestamp CHỈ nằm ở tên file zip.
    // Tên file bên trong zip giữ nguyên như trên server (chỉ khử trùng bằng _2, _3…).
    const allocate = createPlainAllocator();

    // Tên zip: <host>_<timestamp>.zip
    const domain = hostLabel(files[0]?.url || '');
    const label = sanitizeSegment(zipName || domain || 'resources');
    const finalZipName = `${label}_${batchTimestamp}.zip`;

    const total = files.length;

    tempDirName = await allocateTempDir();
    const tempDir = await opfsRoot.getDirectoryHandle(tempDirName, { create: true });

    /* ---------------- GIAI ĐOẠN 1: tải song song vào OPFS ---------------- */
    const limitNote = maxBytes === Infinity ? 'không giới hạn' : `${maxFileMB} MB/file`;
    report(`Giai đoạn 1/3: tải ${total} file (${MAX_CONCURRENT} luồng, tối đa ${limitNote})…`, 0, total);

    const results = new Array(total).fill(null);
    const errors = [];
    /** Những file bị bỏ qua kèm lý do (rỗng, quá lớn, lỗi) — phục vụ capture report */
    const skipped = [];
    let cursor = 0;
    let finishedCount = 0;
    const runStartedAt = Date.now();

    async function worker() {
      while (cursor < total && !run.cancelled) {
        const index = cursor++;
        const file = files[index];
        try {
          const outcome = await fetchFile(file, tempDir, {
            keepStructure,
            maxBytes,
            run,
            allocate,
            blobTabId,
          });

          if (!outcome.ok) {
            const failure = outcome.failure || {};
            const reason = failure.reason || failure.error || 'lỗi không rõ';
            if (failure.tooLarge) {
              skipped.push({ url: file.url, reason: `Quá lớn: ${reason}` });
              results[index] = { status: 'too-large', url: file.url, bytes: outcome.bytes };
            } else if (failure.cancelled) {
              skipped.push({ url: file.url, reason: 'Đã huỷ theo yêu cầu' });
              results[index] = { status: 'cancelled', url: file.url };
            } else {
              errors.push({ url: file.url, reason, at: new Date().toISOString() });
              results[index] = { status: 'error', url: file.url };
            }
            continue;
          }

          if (!outcome.bytes) {
            if (ignoreNoContent) {
              skipped.push({ url: file.url, reason: 'File rỗng (0 byte) và đã bật "Bỏ qua file rỗng"' });
            }
            results[index] = { status: 'no-content', url: file.url };
            // Dọn file rỗng khỏi OPFS để zip không chứa rác
            await removeQuietly(outcome.dirHandle, outcome.name);
            continue;
          }

          // Làm đẹp file text nhỏ: đọc lại từ OPFS rồi ghi đè (không giữ file trong RAM)
          if (beautify && outcome.bytes < BEAUTIFY_MAX_BYTES) {
            const isTexty =
              /^(text|application\/(json|javascript|xml|manifest))/i.test(outcome.mime || '') ||
              /\.(js|mjs|css|html|htm|json|xml|svg|txt)$/i.test(outcome.name || '');
            if (isTexty) {
              try {
                const f = await outcome.handle.getFile();
                const original = await f.text();
                const pretty = beautifyContent(original, outcome.name);
                if (pretty && pretty !== original) {
                  const w = await outcome.handle.createWritable();
                  await w.write(new TextEncoder().encode(pretty));
                  await w.close();
                  outcome.bytes = pretty.length;
                }
              } catch (err) {
                console.warn('[SAVER] beautify lỗi (bỏ qua):', outcome.name, err?.message);
              }
            }
          }

          totalBytes += outcome.bytes;
          results[index] = {
            status: 'ok',
            url: file.url,
            dir: outcome.dir,
            name: outcome.name,
            path: outcome.path,
            bytes: outcome.bytes,
            mime: outcome.mime,
            handle: outcome.handle,
            source: file.source || 'webRequest',
            statusCode: file.statusCode ?? null,
            type: file.type || null,
            fromMemory: !!outcome.fromMemory,
            fromBlobHook: !!outcome.fromBlobHook,
            retries: outcome.retries || 0,
            requestHeaders: file.requestHeaders || null,
            responseHeaders: file.responseHeaders || null,
            ip: file.ip || null,
            capturedAt: file.capturedAt || null,
          };
        } catch (err) {
          errors.push({
            url: file.url,
            reason: String(err?.message || err),
            at: new Date().toISOString(),
          });
          results[index] = { status: 'error', url: file.url };
        } finally {
          finishedCount++;
          if (finishedCount % 3 === 0 || finishedCount === total) {
            report(
              `Giai đoạn 1/3: tải ${finishedCount}/${total} (${formatBytes(totalBytes)})…`,
              finishedCount,
              total
            );
          }
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, total) }, worker));

    if (run.cancelled) throw new Error('Đã huỷ theo yêu cầu.');

    const okItems = results.filter((r) => r && r.status === 'ok');
    if (!okItems.length) {
      const failedNote = errors.length ? ` Xem error.log trong zip (nếu có).` : '';
      throw new Error(`Tất cả ${total} tài nguyên đều tải thất bại.${failedNote}`);
    }

    /* ---------------- GIAI ĐOẠN 2: nén zip ---------------- */
    report(`Giai đoạn 2/3: nén ${okItems.length} file (${formatBytes(totalBytes)})…`, okItems.length, okItems.length);

    const { Zip, ZipPassThrough } = fflateLib();
    zipFileName = `__build_${batchTimestamp}.zip`;
    const zipHandle = await opfsRoot.getFileHandle(zipFileName, { create: true });
    const zipWritable = await zipHandle.createWritable();

    let writeChain = Promise.resolve();
    const queueWrite = (chunk) => {
      if (!chunk || !chunk.length) return;
      const copy = chunk.slice(); // fflate tái sử dụng buffer
      writeChain = writeChain.then(() => zipWritable.write(copy));
    };

    let zipDone;
    const zipDonePromise = new Promise((resolve, reject) => {
      zipDone = { resolve, reject };
    });

    const zip = new Zip((err, chunk, final) => {
      if (err) {
        zipDone.reject(err);
        return;
      }
      if (chunk) queueWrite(chunk);
      if (final) {
        writeChain = writeChain.then(() => zipWritable.close()).then(() => zipDone.resolve());
      }
    });

    // Ghi kèm manifest để biết zip này sinh lúc nào, từ trang nào
    const manifestText = JSON.stringify(
      {
        generator: `Save All Resources v${extensionVersion()}`,
        capturedAt: batchTimestamp,
        pageUrl: files[0]?.pageUrl || '',
        keepStructure: !!keepStructure,
        maxFileMB,
        totalRequested: total,
        totalPacked: okItems.length,
        totalFailed: errors.length,
      },
      null,
      2
    );
    const manifestBytes = new TextEncoder().encode(manifestText);
    const manifestEntry = new ZipPassThrough(`_download-manifest_${batchTimestamp}.json`);
    zip.add(manifestEntry);
    manifestEntry.push(manifestBytes, true);

    for (let i = 0; i < okItems.length; i++) {
      const item = okItems[i];
      const fileHandle = await item.handle.getFile();
      const entry = new ZipPassThrough(item.path);
      zip.add(entry);

      const reader = fileHandle.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          entry.push(new Uint8Array(0), true);
          break;
        }
        entry.push(value, false);
        await writeChain;
      }
      await writeChain;

      // Báo tiến trình theo SỐ FILE (không chỉ theo đồng hồ): giai đoạn nén một zip
      // vài GB có thể chạy lâu hơn nhịp tim, mà tin nhắn theo sự kiện thì không bị
      // Chrome hãm tiết lưu như setTimeout ở trang ẩn.
      if (i % 25 === 0 || i === okItems.length - 1) {
        report(`Giai đoạn 2/3: nén ${i + 1}/${okItems.length} file…`, okItems.length, okItems.length);
      }
    }

    /* ---------------- Tái tạo mã nguồn gốc từ sourcemap ---------------- *
     * Đây là điểm khác biệt so với upstream: file .map theo chuẩn v3 thường
     * nhúng sẵn sourcesContent — toàn bộ mã nguồn .ts/.tsx gốc. Ta ghi ra
     * cây thư mục như tác giả viết, thứ mà bản cũ không làm được.
     */
    const sourceStats = { maps: 0, files: 0, skipped: 0, failed: 0, bytes: 0 };

    if (extractSources) {
      const mapItems = okItems.filter((it) => /\.map$/i.test(it.path || ''));
      if (mapItems.length) {
        report(`Tái tạo mã nguồn từ ${mapItems.length} sourcemap…`, okItems.length, okItems.length);

        // Tập đường dẫn đã dùng trong zip, gồm cả entry bundle chính. Phải ở ngoài
        // vòng lặp map: nếu hai bundle khác nhau cùng thư mục và cùng có map, mỗi map
        // sẽ sinh ra cùng cây `_sources/...` → fflate ghi đè im lặng, mất file.
        const usedSourcePaths = new Set(okItems.map((it) => it.path));
        let ordinal = 0;

        for (const mapItem of mapItems) {
          try {
            const mapFile = await mapItem.handle.getFile();
            const text = await mapFile.text();

            let map;
            try {
              map = JSON.parse(text);
            } catch {
              // Một số server bọc map trong `)]}'` để chống JSON hijacking
              map = JSON.parse(text.replace(/^[^\{\[]*/, ''));
            }

            const extracted = extractSourcesFromMap(map, mapItem.url, mapItem.path, sanitizeSegment);

            // Cộng số liệu TRƯỚC khi rẽ nhánh, nếu không map không có sourcesContent
            // sẽ bị đếm nhầm là "bỏ qua 0".
            sourceStats.maps++;
            sourceStats.skipped += extracted.skipped;

            for (const src of extracted.files) {
              // Khử trùng đường dẫn nguồn trên toàn lượt tải
              let finalPath = src.path;
              if (usedSourcePaths.has(finalPath)) {
                ordinal++;
                const dot = finalPath.lastIndexOf('.');
                finalPath =
                  dot > 0
                    ? `${finalPath.slice(0, dot)}_${ordinal}${finalPath.slice(dot)}`
                    : `${finalPath}_${ordinal}`;
              }
              usedSourcePaths.add(finalPath);

              const entry = new ZipPassThrough(finalPath);
              zip.add(entry);
              const bytes = new TextEncoder().encode(src.content);
              entry.push(bytes, true);
              await writeChain;
              sourceStats.files++;
              sourceStats.bytes += bytes.length;
            }
          } catch (err) {
            sourceStats.failed++;
            console.warn('[SAVER] tái tạo nguồn lỗi:', mapItem.url, err?.message);
          }
        }
      }
    }

    if (errors.length) {
      const logLines = [
        `===== SAVE ALL RESOURCES — ERROR LOG =====`,
        `Thời điểm chạy : ${batchTimestamp}`,
        `Tổng yêu cầu   : ${total}`,
        `Thành công     : ${okItems.length}`,
        `Thất bại       : ${errors.length}`,
        `==========================================`,
        '',
        ...errors.map((e) => `[${e.at}] ${e.url}\n  -> ${e.reason}\n`),
      ];
      const logBytes = new TextEncoder().encode(logLines.join('\n'));
      const logEntry = new ZipPassThrough(`error_${batchTimestamp}.log`);
      zip.add(logEntry);
      logEntry.push(logBytes, true);
      await writeChain;
    }

    /* ---------------- capture_<ts>.txt: báo cáo chi tiết lượt capture ---------------- */
    // Gộp thông tin từ hàng đợi (header, status, nguồn) với kết quả đóng gói
    const packedByUrl = new Map(okItems.map((it) => [it.url, it]));
    const skippedByUrl = new Map(skipped.map((s) => [s.url, s]));
    const errorByUrl = new Map(errors.map((e) => [e.url, e]));

    const requestedDetail = files.map((f) => {
      const packed = packedByUrl.get(f.url);
      const skip = skippedByUrl.get(f.url);
      const err = errorByUrl.get(f.url);
      return {
        url: f.url,
        type: f.type,
        source: f.source || 'webRequest',
        statusCode: f.statusCode ?? null,
        mimeType: f.mimeType || (packed ? packed.mime : null),
        contentLength: f.contentLength ?? null,
        ip: f.ip || null,
        path: packed ? packed.path : f.path || null,
        capturedAt: f.capturedAt || null,
        completedAt: f.completedAt || null,
        requestHeaders: f.requestHeaders || null,
        responseHeaders: f.responseHeaders || null,
        result: packed ? 'OK' : err ? 'LỖI' : skip ? 'BỎ QUA' : 'KHÔNG RÕ',
        resultNote: err ? err.reason : skip ? skip.reason : packed?.fromMemory ? 'lấy từ bộ nhớ panel' : '',
      };
    });

    const captureText = buildCaptureReport({
      requested: requestedDetail,
      packed: okItems.map((it) => ({
        path: it.path,
        url: it.url,
        bytes: it.bytes,
        type: it.type,
        statusCode: it.statusCode,
        source: it.source,
        fromMemory: it.fromMemory,
      })),
      skipped,
      errors,
      domResources: domScanned || [],
      options: { keepStructure, beautify, ignoreNoContent, saveAs, extractSources, maxFileMB, keepAllVersions },
      sourceStats,
      zipName: finalZipName,
      batchTimestamp,
      pageUrl: files[0]?.pageUrl || '',
      extensionVersion: extensionVersion(),
      startedAt: runStartedAt,
      finishedAt: Date.now(),
      concurrency: MAX_CONCURRENT,
    });
    const captureBytes = new TextEncoder().encode(captureText);
    const captureEntry = new ZipPassThrough(`capture_${batchTimestamp}.txt`);
    zip.add(captureEntry);
    captureEntry.push(captureBytes, true);
    await writeChain;

    // Bản CSV để mở bằng Excel — tiện lọc/thống kê hàng nghìn dòng
    const csvBytes = new TextEncoder().encode(buildCaptureCsv(requestedDetail));
    const csvEntry = new ZipPassThrough(`capture_${batchTimestamp}.csv`);
    zip.add(csvEntry);
    csvEntry.push(csvBytes, true);
    await writeChain;

    zip.end();
    await zipDonePromise;
    await writeChain;

    /* ---------------- GIAI ĐOẠN 3: xuất file ---------------- */
    report('Giai đoạn 3/3: xuất file zip…', okItems.length, okItems.length);

    const builtFile = await zipHandle.getFile();
    const blobUrl = URL.createObjectURL(builtFile);

    const res = await chrome.runtime.sendMessage({
      action: 'saver:triggerFinalDownload',
      blobUrl,
      filename: finalZipName,
      saveAs: saveAs !== false,
    });

    if (!res?.success) throw new Error(`Không ghi được file: ${res?.message || 'unknown error'}`);

    report(`Hoàn tất: ${finalZipName} (${okItems.length}/${total} file · ${formatBytes(totalBytes)})`, total, total, true);

    // Dọn dẹp OPFS sau khi Chrome đã kịp đọc xong blob
    setTimeout(async () => {
      try {
        URL.revokeObjectURL(blobUrl);
        await opfsRoot.removeEntry(tempDirName, { recursive: true });
        await opfsRoot.removeEntry(zipFileName);
      } catch (e) {
        console.warn('[SAVER] dọn OPFS:', e);
      }
    }, 15000);
  } catch (error) {
    console.error('[SAVER] offscreen error:', error);
    const cancelled = run.cancelled;
    report(
      cancelled ? 'Đã huỷ lượt tải.' : `Lỗi: ${String(error?.message || error)}`,
      lastDone,
      lastTotal,
      true
    );
    try {
      if (tempDirName) await opfsRoot.removeEntry(tempDirName, { recursive: true });
    } catch {
      /* ignore */
    }
    // File zip dở cũng phải đi, nếu không lần sau sẽ ghi đè vào đúng tên đó
    if (zipFileName) {
      try {
        await opfsRoot.removeEntry(zipFileName);
      } catch {
        /* ignore */
      }
    }
  } finally {
    clearInterval(heartbeat);
    activeRun = null;
    running = false; // LUÔN mở khoá để lần tải sau không bị từ chối
  }
}

async function allocateTempDir() {
  return `DL_${Date.now()}`;
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request?.action === 'saver:runOffscreenZip') {
    handleBackgroundDownload(request.runId);
    sendResponse({ success: true });
    return false;
  }

  // Nút "Huỷ" ở popup: cắt mọi request đang treo rồi để nhóm worker tự thoát
  if (request?.action === 'saver:abortRun') {
    if (activeRun && !activeRun.cancelled) {
      activeRun.cancelled = true;
      try {
        activeRun.controller.abort();
      } catch {
        /* ignore */
      }
    }
    sendResponse({ success: true, wasRunning: !!activeRun });
    return false;
  }

  if (request?.action === 'saver:pingOffscreen') {
    sendResponse({ success: true, running, cancelled: !!activeRun?.cancelled });
    return false;
  }

  return false;
});
