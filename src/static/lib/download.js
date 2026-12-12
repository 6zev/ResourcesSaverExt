/**
 * download.js — tải MỘT tài nguyên về dưới dạng LUỒNG, có kiểm soát thời gian.
 *
 * VÌ SAO PHẢI TÁCH RIÊNG MODULE NÀY (bug "treo ở 90-98%"):
 *
 * Bản cũ trong offscreen.js viết:
 *
 *     async function fetchWithTimeout(url, options, timeoutMs) {
 *       const controller = new AbortController();
 *       const timer = setTimeout(() => controller.abort(), timeoutMs);
 *       try { return await fetch(url, {...options, signal: controller.signal}); }
 *       finally { clearTimeout(timer); }        // <-- chết ở đây
 *     }
 *     ...
 *     const res = await fetchWithTimeout(...);   // timer bị xoá NGAY khi có header
 *     const buf = new Uint8Array(await res.arrayBuffer());   // <-- KHÔNG có timeout
 *
 * `fetch()` chỉ resolve khi **header** về, còn body vẫn đang chảy. Vì `finally`
 * xoá timer ngay lúc đó, `res.arrayBuffer()` ở dưới chạy KHÔNG có bất kỳ giới hạn
 * thời gian nào. Chỉ cần server ngừng gửi giữa body (rất hay gặp với site video:
 * CDN ngắt kết nối, stream treo, `Range` không bao giờ kết thúc) thì lời hứa đó
 * **không bao giờ settle**: worker của nhóm tải treo vĩnh viễn, `Promise.all` không
 * bao giờ xong, tiến trình đứng ở đúng chỗ nó đang ở, và vì `running` trong
 * offscreen + `currentRun` trong background không bao giờ được giải phóng nên
 * **mọi lần thử lại sau đó đều bị từ chối** ("Đang có một lượt tải chạy").
 *
 * Module này thay thế bằng 3 lớp chốt, và cả 3 đều được test trong
 * tools/test-download.mjs bằng server cố tình treo:
 *
 *   1. `totalTimeoutMs`  — trần thời gian cho CẢ header + toàn bộ body.
 *   2. `stallTimeoutMs`  — nếu không nhận thêm byte nào trong X giây thì cắt.
 *                          Đồng hồ này được BƠM LẠI sau mỗi chunk, nên tài nguyên
 *                          lớn nhưng chảy đều vẫn tải được.
 *   3. `maxContentLength` / `maxBytes` — chặn file quá lớn TRƯỚC khi kéo về,
 *                          dựa trên header `Content-Length`, và cắt ngay giữa
 *                          luồng nếu server không khai báo độ dài.
 *
 * Hàm này KHÔNG phụ thuộc chrome.* / DOM nên chạy được trong offscreen document
 * VÀ trong Node (để test). Người gọi tự quyết định ghi byte đi đâu qua `onChunk`.
 */

/** Trần thời gian mặc định cho một file (header + body) */
export const DEFAULT_TOTAL_TIMEOUT_MS = 90_000;
/** Không nhận thêm byte nào trong bao lâu thì coi như server treo */
export const DEFAULT_STALL_TIMEOUT_MS = 15_000;
/** Trần cho giai đoạn "chờ nối + chờ header" khi trần thật còn phụ thuộc kích thước */
export const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;

/**
 * Trần thời gian suy ra từ kích thước file.
 *
 * Vì sao không dùng một con số cứng: 60 giây là quá chặt cho một file 300 MB trên
 * đường truyền chậm (sẽ bị cắt oan), nhưng lại quá rộng cho file 20 KB (treo lâu
 * mới phát hiện). Nên đo theo kích thước thật mà server khai báo, giả định tốc độ
 * tối thiểu chấp nhận được là 256 KB/s, kẹp trong [45s, 10 phút].
 * Khi server không khai báo độ dài thì dùng 3 phút và trông cậy vào `stallTimeoutMs`.
 *
 * @param {number|null} contentLength
 * @param {number} [minMs]
 * @param {number} [maxMs]
 * @returns {number}
 */
export function sizeAwareTimeout(contentLength, minMs = 45_000, maxMs = 600_000) {
  if (!contentLength || !Number.isFinite(contentLength) || contentLength <= 0) return 180_000;
  const ASSUMED_BYTES_PER_SEC = 256 * 1024;
  const needed = (contentLength / ASSUMED_BYTES_PER_SEC) * 1000;
  return Math.min(maxMs, Math.max(minMs, needed));
}

/** 1 KB dưới dạng người đọc được — dùng cho thông báo lý do bỏ qua */
export function formatBytes(n) {
  if (n == null || Number.isNaN(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** Kết quả rỗng, mọi nhánh trả về đều đi qua đây để hình dạng luôn giống nhau */
function createResult(url) {
  return {
    ok: false,
    status: 0,
    url,
    finalUrl: url,
    bytes: 0,
    contentType: '',
    contentLength: null,
    /** Vượt giới hạn kích thước (chặn trước hoặc giữa luồng) */
    tooLarge: false,
    /** Server ngừng gửi dữ liệu */
    stalled: false,
    /** Hết trần thời gian tổng */
    timedOut: false,
    /** Người dùng bấm Huỷ */
    cancelled: false,
    error: null,
    /** Câu giải thích tiếng Việt, đưa thẳng vào capture report */
    reason: '',
  };
}

/**
 * Tải `url` và đẩy từng chunk cho `onChunk`.
 *
 * @param {string} url
 * @param {object} [options]
 * @param {number|Function} [options.totalTimeoutMs] trần thời gian cho cả lượt tải file;
 *        truyền hàm `(contentLength) => ms` để suy ra theo kích thước thật
 *        (xem sizeAwareTimeout) — hữu ích để không cắt oan file lớn mà vẫn siết file nhỏ
 * @param {number} [options.stallTimeoutMs]    ngưỡng "server đứng im"
 * @param {number} [options.maxBytes]          cắt giữa luồng nếu vượt (Infinity = không giới hạn)
 * @param {number} [options.maxContentLength]  bỏ qua ngay nếu Content-Length vượt (Infinity = không)
 * @param {RequestCredentials} [options.credentials]
 * @param {RequestCache} [options.cache]
 * @param {RequestRedirect} [options.redirect]
 * @param {object|null} [options.headers]
 * @param {AbortSignal|null} [options.signal]  huỷ từ bên ngoài (nút Huỷ của popup)
 * @param {Function} [options.onStart]  gọi sau khi có header, nhận chính object kết quả
 * @param {Function} [options.onChunk]  gọi cho mỗi chunk: (Uint8Array, bytesSoFar)
 * @param {Function} [options.fetchImpl] bơm fetch giả khi test
 * @returns {Promise<object>} kết quả + cờ lý do (xem createResult)
 */
export async function fetchToSink(url, options = {}) {
  const {
    totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS,
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
    maxBytes = Infinity,
    maxContentLength = Infinity,
    credentials = 'include',
    cache = 'force-cache',
    redirect = 'follow',
    headers = null,
    signal = null,
    onStart = null,
    onChunk = null,
    fetchImpl = fetch,
  } = options;

  const result = createResult(url);
  const flags = { stalled: false, timedOut: false, cancelled: false };
  const controller = new AbortController();

  // `totalTimeoutMs` có thể là số, hoặc hàm nhận Content-Length (suy ra trần theo
  // kích thước thật — xem sizeAwareTimeout). Khi là hàm, trước lúc có header ta dùng
  // trần tạm cho giai đoạn nối, rồi CHỈNH LẠI ngay sau khi đọc được Content-Length.
  const timeoutSpec = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const timeoutIsFn = typeof timeoutSpec === 'function';
  let totalMs = timeoutIsFn ? DEFAULT_CONNECT_TIMEOUT_MS : timeoutSpec;

  let totalTimer = null;
  let stallTimer = null;
  let reader = null;

  const clearTimers = () => {
    if (totalTimer) clearTimeout(totalTimer);
    if (stallTimer) clearTimeout(stallTimer);
    totalTimer = null;
    stallTimer = null;
  };

  /** Bật lại trần thời gian tổng với giá trị hiện hành của `totalMs` */
  const armTotal = () => {
    if (totalTimer) clearTimeout(totalTimer);
    totalTimer = setTimeout(() => {
      flags.timedOut = true;
      controller.abort();
    }, totalMs);
  };

  /** Đồng hồ "server đứng im" — bơm lại sau mỗi chunk nhận được */
  const armStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      flags.stalled = true;
      controller.abort();
    }, stallTimeoutMs);
  };

  const onExternalAbort = () => {
    flags.cancelled = true;
    controller.abort();
  };

  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  /** Gắn cờ lý do + câu giải thích. Gọi sau khi mọi thứ đã dừng. */
  const finalize = () => {
    clearTimers();
    if (signal) signal.removeEventListener('abort', onExternalAbort);

    if (result.tooLarge) {
      // reason đã đặt ở nơi phát hiện
    } else if (flags.cancelled) {
      result.cancelled = true;
      result.reason = 'đã huỷ theo yêu cầu';
    } else if (flags.timedOut) {
      result.timedOut = true;
      result.reason = `quá thời gian ${(totalMs / 1000).toFixed(0)}s (đã nhận ${formatBytes(result.bytes)})`;
    } else if (flags.stalled) {
      result.stalled = true;
      result.reason = `server ngừng gửi dữ liệu > ${(stallTimeoutMs / 1000).toFixed(0)}s (dừng ở ${formatBytes(result.bytes)})`;
    }

    result.ok =
      !result.tooLarge &&
      !result.cancelled &&
      !result.timedOut &&
      !result.stalled &&
      !result.error &&
      result.status >= 200 &&
      result.status < 300;
    if (!result.ok && !result.reason) result.reason = result.error || `HTTP ${result.status || '?'}`;
    return result;
  };

  try {
    // Trần thời gian được bật TRƯỚC fetch và chỉ tắt khi body đã đọc xong —
    // đây chính là chỗ bản cũ sai.
    armTotal();

    const res = await fetchImpl(url, {
      credentials,
      cache,
      redirect,
      headers: headers || undefined,
      signal: controller.signal,
    });

    result.status = res.status;
    result.finalUrl = res.url || url;
    result.contentType = res.headers?.get?.('content-type') || '';

    const rawLength = res.headers?.get?.('content-length');
    result.contentLength = rawLength != null && rawLength !== '' && !Number.isNaN(Number(rawLength)) ? Number(rawLength) : null;

    // Đã có Content-Length: chốt trần thời gian thật theo kích thước file
    if (timeoutIsFn) {
      const computed = timeoutSpec(result.contentLength);
      totalMs = Number.isFinite(computed) && computed > 0 ? computed : DEFAULT_TOTAL_TIMEOUT_MS;
      armTotal();
    }

    if (!res.ok) {
      result.error = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      return finalize();
    }

    // Chốt sớm: biết trước file quá lớn thì không cần kéo về rồi mới vứt.
    // Đây là điều kiện sống còn với site video (1 file có thể vài trăm MB).
    if (maxContentLength !== Infinity && result.contentLength != null && result.contentLength > maxContentLength) {
      result.tooLarge = true;
      result.reason = `quá lớn: ${formatBytes(result.contentLength)} (giới hạn ${formatBytes(maxContentLength)})`;
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      return finalize();
    }

    if (onStart) await onStart(result);

    if (!res.body) {
      // Hiếm: môi trường không có ReadableStream. Vẫn nằm trong trần thời gian
      // vì controller được truyền cho request.
      const buf = new Uint8Array(await res.arrayBuffer());
      result.bytes = buf.length;
      if (onChunk && buf.length) await onChunk(buf, buf.length);
      return finalize();
    }

    reader = res.body.getReader();
    armStall();

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.length) continue;

      armStall(); // còn dữ liệu về => server chưa treo

      result.bytes += value.length;
      if (result.bytes > maxBytes) {
        result.tooLarge = true;
        result.reason = `quá lớn: đã nhận ${formatBytes(result.bytes)}, vượt giới hạn ${formatBytes(maxBytes)}`;
        await abortQuietly(reader, controller);
        return finalize();
      }
      if (onChunk) await onChunk(value, result.bytes);
    }

    return finalize();
  } catch (err) {
    // AbortError là đường đi BÌNH THƯỜNG ở đây: nó là cách chốt thời gian cắt
    // một request đang treo. Các lỗi khác mới là lỗi thật.
    const name = err?.name || '';
    if (name !== 'AbortError') {
      result.error = String(err?.message || err);
    } else if (!flags.stalled && !flags.timedOut && !flags.cancelled) {
      result.error = 'request bị huỷ (AbortError)';
    }
    return finalize();
  } finally {
    try {
      reader?.releaseLock?.();
    } catch {
      /* ignore */
    }
  }
}

/** Cắt luồng rồi huỷ request mà không để lộ lỗi ra ngoài */
async function abortQuietly(reader, controller) {
  try {
    await reader?.cancel?.();
  } catch {
    /* ignore */
  }
  try {
    controller.abort();
  } catch {
    /* ignore */
  }
}

/**
 * Tài nguyên này có đáng thử lại không?
 * Lỗi TẠM THỜI (mạng chập, 429, 5xx, quá thời gian, server đứng im) thì thử lại;
 * lỗi VĨNH VIỄN (404/403/401, quá lớn, bị huỷ) thì không, chỉ tốn thời gian.
 */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 507, 522, 524]);

export function isRetryableResult(result) {
  if (!result) return false;
  if (result.cancelled || result.tooLarge) return false;
  if (result.stalled || result.timedOut) return true;
  if (result.status && RETRYABLE_STATUS.has(result.status)) return true;
  if (!result.status) return true; // lỗi mạng: không có mã trả về
  return /network|failed to fetch|load failed/i.test(String(result.error || ''));
}
