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
} from './lib/naming.js';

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

const MAX_CONCURRENT = 6;
const PER_FILE_TIMEOUT_MS = 60000;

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
 */
async function downloadOne(file, timeoutMs) {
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

  return { bytes: buf, filename, contentType, status: res.status };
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

    const { files, zipName, keepStructure, beautify, ignoreNoContent, saveAs, batchTimestamp: givenStamp, queuedAt } = payload;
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
    let cursor = 0;
    let finishedCount = 0;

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
        return { bytes, filename: file.filename, contentType: '', status: 200 };
      }
      if (typeof file.inline === 'string' && file.inlineEncoding === 'base64') {
        const bin = atob(file.inline);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return { bytes, filename: file.filename, contentType: '', status: 200 };
      }
      return downloadOne(file, PER_FILE_TIMEOUT_MS);
    }

    async function worker() {
      while (cursor < total) {
        const index = cursor++;
        const file = files[index];
        try {
          const dl = await resolveContent(file);

          if (ignoreNoContent && dl.bytes.length === 0) {
            results[index] = { status: 'no-content', url: file.url };
            continue;
          }
          if (dl.bytes.length > MAX_BYTES_PER_FILE) {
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
          };
        } catch (err) {
          errors.push({
            url: file.url,
            reason: err?.name === 'AbortError' ? 'Timeout' : String(err?.message || err),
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
        generator: 'Save All Resources v3.0.0',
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
