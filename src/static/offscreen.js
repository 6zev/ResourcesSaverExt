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
 *   2. Worker pool tải song song (mặc định 6 luồng), giữ cookie, tự đoán extension.
 *   3. Ghi từng file vào OPFS để giải phóng RAM.
 *   4. Nén zip bằng fflate (streaming), chèn timestamp vào tên file theo quy ước.
 *   5. Ghi zip vào OPFS -> tạo blob URL -> nhờ background gọi chrome.downloads.download.
 */

import {
  buildTimestamp,
  inferExtensionFromMime,
  inferExtensionFromBytes,
  normalizeForPath,
  sanitizePath,
  sanitizeSegment,
  withOrdinal,
  hostLabel,
  dedupeResources,
} from './lib/naming.js';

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
 * Số luồng tải song song. 8 là điểm cân bằng tốt:
 * đủ nhanh cho trang vài nghìn file, mà không làm nghẽn kết nối
 * hay khiến server chặn (issue upstream #47 từng crash vì zip in-memory,
 * nhưng giới hạn thật nằm ở RAM chứ không phải số luồng — ta ghi OPFS nên thoải mái).
 */
const MAX_CONCURRENT = 8;
const PER_FILE_TIMEOUT_MS = 45000;
/** Số lần thử lại khi tải lỗi tạm thời (mạng chập, 429, 5xx) */
const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 600;

let running = false;

const fflateLib = () => {
  const lib = self.fflate || (typeof window !== 'undefined' ? window.fflate : null);
  if (!lib) throw new Error('Không nạp được thư viện nén (fflate). Kiểm tra lib/fflate.umd.js');
  return lib;
};

function report(runId, status, done, total, finished = false) {
  chrome.runtime.sendMessage({ action: 'saver:updateProgress', runId, status, done, total, finished }).catch(() => {});
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tải một tài nguyên và trả về Uint8Array + metadata đã bổ sung.
 *
 * Có thử lại với backoff cho lỗi TẠM THỜI (mạng chập, 429, 5xx, timeout).
 * Không thử lại với lỗi vĩnh viễn (404, 403, 401…) vì chỉ tốn thời gian.
 */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 522, 524]);

function isRetryable(err) {
  if (err?.name === 'AbortError') return true; // timeout
  if (typeof err?.status === 'number') return RETRYABLE_STATUS.has(err.status);
  // Lỗi mạng (TypeError: Failed to fetch) cũng đáng thử lại
  return /network|failed to fetch|load failed/i.test(String(err?.message || ''));
}

async function attemptFetch(file, timeoutMs) {
  const res = await fetchWithTimeout(
    file.url,
    { credentials: 'include', redirect: 'follow', cache: 'force-cache' },
    timeoutMs
  );

  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${res.statusText}`);
    err.status = res.status;
    throw err;
  }

  const buf = new Uint8Array(await res.arrayBuffer());
  const contentType = res.headers.get('content-type') || '';

  // Bổ sung extension nếu tên file không có đuôi
  let filename = sanitizeSegment(file.filename || '');
  const hasExt = /\.[A-Za-z0-9]{1,6}$/.test(filename) && !/^\.[^.]/.test(filename);
  if (!hasExt) {
    const ext = inferExtensionFromMime(contentType) || inferExtensionFromBytes(buf);
    if (ext) filename = `${filename || 'file'}.${ext}`;
  }

  return { bytes: buf, filename, contentType, status: res.status, retries: 0 };
}

async function downloadOne(file, timeoutMs) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const result = await attemptFetch(file, timeoutMs);
      result.retries = attempt;
      return result;
    } catch (err) {
      lastErr = err;
      if (attempt === MAX_RETRIES || !isRetryable(err)) throw err;
      // Backoff tuyến tính nhẹ, tránh dồn dập vào server
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * (attempt + 1)));
    }
  }
  throw lastErr;
}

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

async function handleBackgroundDownload(runId) {
  if (running) {
    report(runId, 'Đang có một lượt tải khác chạy.', 0, 0, true);
    return;
  }
  running = true;

  let tempDirName = null;
  const opfsRoot = await navigator.storage.getDirectory();

  try {
    const storage = await chrome.runtime.sendMessage({ action: 'saver:getStorageData' });
    const payload = storage?.payload;
    if (!payload?.files?.length) throw new Error('Hàng đợi rỗng — không có gì để tải.');

    const { files: rawFiles, zipName, keepStructure, beautify, ignoreNoContent, saveAs, batchTimestamp: givenStamp, queuedAt, domScanned, keepAllVersions = false, extractSources = false, tabId: blobTabId = null } = payload;
    if (!rawFiles?.length) throw new Error('Hàng đợi rỗng — không có gì để tải.');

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
    const MAX_BYTES_PER_FILE = 512 * 1024 * 1024;

    tempDirName = await allocateTempDir();
    const tempDir = await opfsRoot.getDirectoryHandle(tempDirName, { create: true });

    /* ---------------- GIAI ĐOẠN 1: tải song song vào OPFS ---------------- */
    report(runId, `Giai đoạn 1/3: tải ${total} file (${MAX_CONCURRENT} luồng)…`, 0, total);

    const results = new Array(total).fill(null);
    const errors = [];
    /** Những file bị bỏ qua kèm lý do (rỗng, quá lớn, lỗi) — phục vụ capture report */
    const skipped = [];
    let cursor = 0;
    let finishedCount = 0;
    const runStartedAt = Date.now();

    async function writeToOpfs(dirPath, name, bytes) {
      let dir = tempDir;
      for (const part of sanitizePath(dirPath).split('/').filter(Boolean)) {
        dir = await dir.getDirectoryHandle(part, { create: true });
      }
      const handle = await dir.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      return { dir, handle };
    }

    /**
     * Nếu panel DevTools đã có sẵn nội dung trong bộ nhớ thì dùng luôn,
     * tránh tải lại; nếu không thì fetch từ mạng.
     */
    async function resolveContent(file) {
      if (typeof file.inline === 'string' && file.inline.length && !file.inlineEncoding) {
        const bytes = new TextEncoder().encode(file.inline);
        return { bytes, filename: file.filename, contentType: '', status: 200, fromMemory: true };
      }
      if (typeof file.inline === 'string' && file.inlineEncoding === 'base64') {
        const bin = atob(file.inline);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return { bytes, filename: file.filename, contentType: '', status: 200, fromMemory: true };
      }

      // Blob URL: KHÔNG fetch được từ đây (blob gắn với realm của tab).
      // Phải nhờ background gọi content.js đọc qua hook ở MAIN world.
      if (file.isBlob || String(file.url || '').startsWith('blob:')) {
        return resolveBlobContent(file);
      }

      return downloadOne(file, PER_FILE_TIMEOUT_MS);
    }

    /**
     * Lấy nội dung blob qua cầu nối background -> content.js -> MAIN world.
     * Trả về cùng hình dạng với downloadOne() để phần còn lại không cần biết.
     */
    async function resolveBlobContent(file) {
      let res;
      try {
        res = await chrome.runtime.sendMessage({
          action: 'saver:readBlob',
          tabId: blobTabId,
          blobId: file.blobId || String(file.url).split('/').pop(),
          // Giới hạn đúng frame đã liệt kê blob, tránh đọc nhầm blob của iframe
          frameId: file.frameId ?? null,
        });
      } catch (err) {
        // sendMessage có thể reject (tab đã đóng, không có receiver...).
        // Phải gắn cờ ở đây nữa, nếu không capture report phân loại nhầm
        // thành lỗi mạng chung thay vì lỗi đọc blob.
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
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

      // Tên file: ưu tiên tên gốc của File, rồi ghép đuôi từ MIME
      let filename = sanitizeSegment(res.name || file.filename || 'blob');
      if (!/\.[A-Za-z0-9]{1,6}$/.test(filename) && res.ext) filename = `${filename}.${res.ext}`;

      return {
        bytes,
        filename,
        contentType: res.type || '',
        status: 200,
        fromBlobHook: true,
        blobRevoked: !!res.revoked,
      };
    }

    async function worker() {
      while (cursor < total) {
        const index = cursor++;
        const file = files[index];
        try {
          const dl = await resolveContent(file);

          if (ignoreNoContent && dl.bytes.length === 0) {
            skipped.push({ url: file.url, reason: 'File rỗng (0 byte) và đã bật "Bỏ qua file rỗng"' });
            results[index] = { status: 'no-content', url: file.url };
            continue;
          }
          if (dl.bytes.length > MAX_BYTES_PER_FILE) {
            skipped.push({
              url: file.url,
              reason: `Quá lớn: ${(dl.bytes.length / 1024 / 1024).toFixed(1)} MB (giới hạn ${MAX_BYTES_PER_FILE / 1024 / 1024} MB)`,
            });
            results[index] = { status: 'too-large', url: file.url, bytes: dl.bytes.length };
            continue;
          }

          // Làm đẹp file text nhỏ nếu người dùng bật tuỳ chọn
          if (beautify && dl.bytes.length > 0 && dl.bytes.length < 5 * 1024 * 1024) {
            const isTexty =
              /^(text|application\/(json|javascript|xml|manifest))/i.test(dl.contentType || '') ||
              /\.(js|mjs|css|html|htm|json|xml|svg|txt)$/i.test(dl.filename || '');
            if (isTexty) {
              const original = new TextDecoder('utf-8', { fatal: false }).decode(dl.bytes);
              const pretty = beautifyContent(original, dl.filename);
              if (pretty && pretty !== original) dl.bytes = new TextEncoder().encode(pretty);
            }
          }

          // Tên file cuối cùng: ưu tiên tên đã được bổ sung extension ở downloadOne()
          // (file.filename gốc có thể thiếu đuôi, vd "/img/logo" -> "logo.png")
          const resolvedName = sanitizeSegment(dl.filename || file.filename || 'file');

          // Quyết định thư mục lưu: giữ cấu trúc gốc hay dồn phẳng
          let dirPath = '';
          if (keepStructure && file.path) {
            dirPath = file.path.replace(/\/[^/]*$/, '');
          }
          const nameSeed = resolvedName;

          const allocated = allocate({ dir: dirPath, filename: nameSeed, capturedAt: file.capturedAt });
          const { handle } = await writeToOpfs(allocated.dir, allocated.name, dl.bytes);

          results[index] = {
            status: 'ok',
            url: file.url,
            dir: allocated.dir,
            name: allocated.name,
            path: allocated.path,
            bytes: dl.bytes.length,
            mime: dl.contentType,
            handle,
            source: file.source || 'webRequest',
            statusCode: file.statusCode ?? null,
            type: file.type || null,
            fromMemory: !!dl.fromMemory,
            fromBlobHook: !!dl.fromBlobHook,
            retries: dl.retries || 0,
            requestHeaders: file.requestHeaders || null,
            responseHeaders: file.responseHeaders || null,
            ip: file.ip || null,
            capturedAt: file.capturedAt || null,
          };
        } catch (err) {
          const reason = err?.name === 'AbortError' ? `Timeout sau ${PER_FILE_TIMEOUT_MS / 1000}s` : String(err?.message || err);
          errors.push({
            url: file.url,
            reason,
            at: new Date().toISOString(),
          });
          results[index] = { status: 'error', url: file.url };
        } finally {
          finishedCount++;
          if (finishedCount % 3 === 0 || finishedCount === total) {
            report(runId, `Giai đoạn 1/3: tải ${finishedCount}/${total}…`, finishedCount, total);
          }
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, total) }, worker));

    const okItems = results.filter((r) => r && r.status === 'ok');
    if (!okItems.length) {
      throw new Error(`Tất cả ${total} tài nguyên đều tải thất bại. Xem error.log trong zip (nếu có).`);
    }

    /* ---------------- GIAI ĐOẠN 2: nén zip ---------------- */
    report(runId, `Giai đoạn 2/3: nén ${okItems.length} file…`, okItems.length, okItems.length);

    const { Zip, ZipPassThrough } = fflateLib();
    const zipFileName = `__build_${batchTimestamp}.zip`;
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

    for (const item of okItems) {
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
        report(runId, `Tái tạo mã nguồn từ ${mapItems.length} sourcemap…`, okItems.length, okItems.length);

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
      options: { keepStructure, beautify, ignoreNoContent, saveAs, extractSources },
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
    report(runId, 'Giai đoạn 3/3: xuất file zip…', okItems.length, okItems.length);

    const builtFile = await zipHandle.getFile();
    const blobUrl = URL.createObjectURL(builtFile);

    const res = await chrome.runtime.sendMessage({
      action: 'saver:triggerFinalDownload',
      blobUrl,
      filename: finalZipName,
      saveAs: saveAs !== false,
    });

    if (!res?.success) throw new Error(`Không ghi được file: ${res?.message || 'unknown error'}`);

    report(runId, `Hoàn tất: ${finalZipName} (${okItems.length}/${total} file)`, total, total, true);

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
    report(runId, `Lỗi: ${String(error?.message || error)}`, 0, 0, true);
    try {
      if (tempDirName) await opfsRoot.removeEntry(tempDirName, { recursive: true });
    } catch {
      /* ignore */
    }
  } finally {
    running = false;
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
  return false;
});
