/**
 * blob-hooks.js — bắt nội dung của các URL `blob:` (issue upstream #49, #61).
 *
 * VẤN ĐỀ:
 * Trang web hiện đại hay tạo ảnh/video/tài liệu bằng `URL.createObjectURL(blob)`
 * rồi gán vào DOM. URL dạng `blob:https://site.com/<uuid>` KHÔNG thể fetch lại
 * sau đó: nó gắn với origin + session của tab, và thường đã bị `revokeObjectURL`.
 * Vì vậy webRequest lẫn việc fetch lại đều thất bại — bản gốc chỉ có thể bỏ sót.
 *
 * LỜI GIẢI (kỹ thuật Content Hooks, học từ SingleFile):
 * Chèn script này vào ĐẦU trang, ở world MAIN (cùng thế giới JS với trang), nên
 * nó bọc được `URL.createObjectURL` TRƯỚC khi trang kịp gọi. Mỗi lần trang tạo
 * blob URL, ta giữ tham chiếu tới đối tượng Blob gốc — thứ không bao giờ bị thu hồi
 * khỏi bộ nhớ JS — rồi đọc nội dung qua `blob.arrayBuffer()` khi cần.
 *
 * GIỚI HẠN ĐÃ BIẾT:
 *   - Chỉ bắt được blob tạo SAU khi hook cài xong. Nếu trang tạo blob trước đó
 *     (hiếm, vì ta chạy ở document_start), ta không thấy.
 *   - Chỉ giữ tối đa MAX_ENTRIES blob; trang tạo hàng nghìn blob sẽ bị cắt bớt.
 *   - Blob giữ trong RAM tab. Trang phát video dài có thể tốn bộ nhớ đáng kể.
 *   - Không lấy được blob do Worker tạo (worker có realm riêng).
 *
 * GIAO TIẾP: script MAIN world không gọi được chrome.*. Nó ghi vào
 * `window.__SAVER_BLOBS__`; content.js (world ISOLATED) đọc biến đó và chuyển
 * tiếp về background.
 */
(function () {
  // Chống cài đặt trùng (script có thể bị chèn lại khi tab điều hướng)
  if (window.__SAVER_BLOB_HOOKS_INSTALLED__) return;
  window.__SAVER_BLOB_HOOKS_INSTALLED__ = true;

  /** Giới hạn để không ăn hết RAM của tab */
  const MAX_ENTRIES = 300;
  /** Bỏ qua blob lớn hơn ngưỡng này khi đọc nội dung (mặc định 64MB) */
  const MAX_BLOB_BYTES = 64 * 1024 * 1024;

  /** blobId (uuid trong URL) -> { url, blob, type, size, createdAt, revoked } */
  const registry = new Map();

  // Biến chia sẻ giữa MAIN world và content.js
  window.__SAVER_BLOBS__ = registry;

  const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
  const nativeRevokeObjectURL = URL.revokeObjectURL.bind(URL);

  /** Lấy id cuối cùng của blob URL: blob:https://host/uuid -> uuid */
  function blobIdOf(blobUrl) {
    const s = String(blobUrl);
    const idx = s.lastIndexOf('/');
    return idx >= 0 ? s.slice(idx + 1) : s;
  }

  /** Đoán phần mở rộng từ MIME để đặt tên file sau này */
  function extFromMime(mime) {
    const map = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/gif': 'gif',
      'image/webp': 'webp',
      'image/avif': 'avif',
      'image/svg+xml': 'svg',
      'image/bmp': 'bmp',
      'image/x-icon': 'ico',
      'video/mp4': 'mp4',
      'video/webm': 'webm',
      'video/quicktime': 'mov',
      'audio/mpeg': 'mp3',
      'audio/mp4': 'm4a',
      'audio/ogg': 'ogg',
      'audio/wav': 'wav',
      'application/pdf': 'pdf',
      'application/json': 'json',
      'application/zip': 'zip',
      'text/plain': 'txt',
      'text/csv': 'csv',
      'text/html': 'html',
      'text/css': 'css',
      'application/javascript': 'js',
    };
    if (!mime) return '';
    const clean = String(mime).split(';')[0].trim().toLowerCase();
    return map[clean] || '';
  }

  /** Bộ đếm cho trường hợp nhiều blob dùng chung một URL id */
  let dupCounter = 0;
  /** Đảm bảo cảnh báo giới hạn chỉ in một lần */
  let warnedAboutLimit = false;

  /** Bọc createObjectURL để ghi lại Blob gốc */
  URL.createObjectURL = function (obj) {
    const url = nativeCreateObjectURL(obj);
    try {
      // Chỉ quan tâm Blob/File; MediaSource và các loại khác không đọc được
      if (obj instanceof Blob) {
        let id = blobIdOf(url);

        // Trường hợp nhiều blob khác nhau dùng cùng URL id (site uuid tất định,
        // polyfill, hoặc worker cùng cấp URL): nếu ghi đè, blob đầu MẤT ÂM THẦM.
        // Thêm hậu tố để giữ cả hai.
        if (registry.has(id)) {
          id = `${id}#${++dupCounter}`;
        }

        // FIFO khi đầy: loại blob CŨ NHẤT, không loại blob mới.
        // Trang lazy-load vô hạn thì blob người dùng vừa thấy mới là cái cần lưu.
        if (registry.size >= MAX_ENTRIES) {
          const oldestKey = registry.keys().next().value;
          if (oldestKey !== undefined) {
            registry.delete(oldestKey);
            // Chỉ cảnh báo một lần cho mỗi phiên để không làm ngập console
            if (!warnedAboutLimit) {
              warnedAboutLimit = true;
              console.warn(
                `[SAVER][blob-hook] đã đạt giới hạn ${MAX_ENTRIES} blob — ` +
                  `từ giờ sẽ loại blob cũ nhất để giữ blob mới. ` +
                  `Blob cũ vẫn nằm trong zip nếu bạn đã chọn tải nó.`
              );
            }
          }
        }

        registry.set(id, {
          url,
          blob: obj,
          type: obj.type || '',
          size: typeof obj.size === 'number' ? obj.size : null,
          ext: extFromMime(obj.type),
          createdAt: Date.now(),
          revoked: false,
          // File có tên gốc — dùng luôn làm tên file khi lưu
          name: obj instanceof File && obj.name ? obj.name : null,
          source: 'createObjectURL',
        });
      }
    } catch (err) {
      console.warn('[SAVER][blob-hook] không ghi được blob:', err?.message);
    }
    return url;
  };

  /**
   * Đánh dấu revoked nhưng KHÔNG xoá khỏi registry.
   *
   * Đây là điểm mấu chốt: trang thường giải phóng blob ngay sau khi ảnh tải xong.
   * Ta vẫn giữ tham chiếu Blob nên vẫn đọc được nội dung về sau — thuộc tính
   * `revoked` chỉ để báo cáo biết rằng URL gốc đã chết.
   */
  URL.revokeObjectURL = function (url) {
    try {
      const entry = registry.get(blobIdOf(url));
      if (entry) entry.revoked = true;
    } catch {
      /* ignore */
    }
    return nativeRevokeObjectURL(url);
  };

  /**
   * API cho content.js (world ISOLATED) đọc nội dung blob.
   *
   * Vì sao để hàm ở đây thay vì để content.js tự đọc: đối tượng Blob nằm trong
   * realm MAIN world, chỉ hàm trong cùng realm mới đọc được.
   *
   * Trả về thông tin qua window.postMessage vì không thể trả trực tiếp cho
   * extension context. content.js sẽ chờ message.
   */
  window.__SAVER_READ_BLOB__ = async function (blobId, requestId) {
    const entry = registry.get(blobId);
    const reply = (payload) => {
      try {
        window.postMessage({ __saverBlobReply: true, requestId, blobId, ...payload }, '*');
      } catch (err) {
        console.warn('[SAVER][blob-hook] postMessage lỗi:', err?.message);
      }
    };

    if (!entry || !entry.blob) {
      reply({ ok: false, error: 'không tìm thấy blob' });
      return;
    }
    if (entry.size != null && entry.size > MAX_BLOB_BYTES) {
      reply({ ok: false, error: `blob quá lớn (${entry.size} bytes)` });
      return;
    }

    try {
      const buf = await entry.blob.arrayBuffer();
      // Chuyển sang base64 để đi qua ranh giới world/message
      const bytes = new Uint8Array(buf);
      let binary = '';
      const CHUNK = 0x8000;
      for (let i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
      }
      reply({
        ok: true,
        base64: btoa(binary),
        size: bytes.length,
        type: entry.type || '',
        name: entry.name || null,
        ext: entry.ext || '',
        revoked: !!entry.revoked,
      });
    } catch (err) {
      reply({ ok: false, error: String(err?.message || err) });
    }
  };

  /**
   * Danh sách blob id hiện có, kèm metadata — để content.js biết cần đọc gì.
   */
  window.__SAVER_LIST_BLOBS__ = function () {
    const out = [];
    for (const [id, entry] of registry.entries()) {
      out.push({
        id,
        url: entry.url,
        type: entry.type || '',
        size: entry.size,
        ext: entry.ext || '',
        name: entry.name || null,
        revoked: !!entry.revoked,
        createdAt: entry.createdAt,
      });
    }
    return out;
  };
})();
