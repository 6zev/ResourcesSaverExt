/**
 * content.js — quét tài nguyên từ phía trang (bổ sung cho webRequest ở background).
 *
 * webRequest chỉ thấy những gì ĐÃ được tải. content.js tìm thêm:
 *   - ảnh/stylesheet/script trong DOM (kể cả srcset, lazy-load data-*)
 *   - <audio>/<video> và <source> (issue upstream #54)
 *   - <link rel=preload/prefetch/modulepreload> (tài nguyên chưa kịp tải)
 *   - background-image trong CSSOM, @font-face, @import đệ quy (issue #46)
 *   - tài nguyên trong Performance API
 *   - sourceMappingURL của JS/CSS -> .map
 *   - XUYÊN QUA IFRAME cùng origin và SHADOW DOM (kỹ thuật học từ SingleFile)
 *
 * Chạy ở mọi frame (allFrames: true). Trả về mảng resource cho background.
 */
(function () {
  const seen = new Set();
  const out = [];

  const IMG_EXT = ['jpg', 'jpeg', 'png', 'gif', 'svg', 'webp', 'avif', 'ico', 'bmp'];
  const FONT_EXT = ['woff', 'woff2', 'ttf', 'otf', 'eot'];
  const MEDIA_EXT = ['mp4', 'webm', 'ogg', 'ogv', 'mov', 'm4v', 'mp3', 'wav', 'flac', 'm4a', 'aac'];

  /** Giới hạn đệ quy @import để tránh vòng lặp vô hạn (Site Loader dùng max depth 10) */
  const MAX_IMPORT_DEPTH = 5;

  function absolute(url, base) {
    // Một số thuộc tính trả về SVGAnimatedString
    if (url && typeof url === 'object' && typeof url.baseVal === 'string') url = url.baseVal;
    if (!url || typeof url !== 'string') return null;
    const trimmed = url.trim();
    if (!trimmed) return null;
    // Bỏ qua scheme không tải được. Ghi chú: blob:/data: cần hook createObjectURL
    // ở document_start mới lấy được — xem capture hooks (chưa bật mặc định).
    if (/^(data:|javascript:|mailto:|tel:|about:|chrome|#)/i.test(trimmed)) return null;
    try {
      return new URL(trimmed, base || document.baseURI).href;
    } catch {
      return null;
    }
  }

  /** Trích các URL trong một giá trị CSS, an toàn với url() lồng trong ngoặc/format() */
  function extractCssUrls(value) {
    if (typeof value !== 'string' || !value.includes('url(')) return [];
    const found = [];
    const re = /url\(\s*(?:(['"])((?:(?!\1).)*?)\1|([^)]*?))\s*\)/gi;
    let m;
    while ((m = re.exec(value)) !== null) {
      const candidate = (m[2] ?? m[3] ?? '').trim();
      // Bỏ giá trị rỗng và các trường hợp lồng ngoặc lạ (vd "url('x') format('y')")
      if (!candidate || candidate.includes('(') || candidate.includes(')')) continue;
      found.push(candidate);
    }
    return found;
  }

  function classify(url, hint) {
    const path = (() => {
      try {
        return new URL(url).pathname;
      } catch {
        return url;
      }
    })();
    const base = path.substring(path.lastIndexOf('/') + 1);
    const ext = (base.split('.').pop() || '').toLowerCase();

    if (IMG_EXT.includes(ext)) return 'img';
    if (ext === 'css') return 'css';
    if (ext === 'js' || ext === 'mjs') return 'js';
    if (FONT_EXT.includes(ext)) return 'font';
    if (MEDIA_EXT.includes(ext)) return 'media';
    if (ext === 'map') return 'map';
    if (ext === 'json') return 'json';
    if (ext === 'html' || ext === 'htm') return 'document';

    if (hint) {
      const h = String(hint).toLowerCase();
      if (h === 'audio' || h === 'video' || h === 'media' || h === 'source') return 'media';
      if (h.includes('img') || h.includes('image')) return 'img';
      if (h === 'script' || h === 'js') return 'js';
      if (h === 'stylesheet' || h === 'css') return 'css';
      if (h === 'font') return 'font';
      // <object data> / <embed src> / <iframe src> được add() với hint 'document'
      if (h === 'document' || h === 'iframe' || h === 'frame' || h === 'object' || h === 'embed') return 'document';
      if (h === 'track') return 'other';
    }
    return 'other';
  }

  function add(url, hint, extra) {
    const abs = absolute(url, extra?.base);
    if (!abs || seen.has(abs)) return;
    seen.add(abs);

    let path = '/';
    try {
      path = new URL(abs).pathname || '/';
    } catch {
      /* ignore */
    }
    let filename = '';
    try {
      filename = decodeURIComponent(path.substring(path.lastIndexOf('/') + 1));
    } catch {
      filename = path.substring(path.lastIndexOf('/') + 1);
    }
    if (!filename) filename = 'index.html';

    out.push({
      url: abs,
      filename,
      path: path.endsWith('/') ? path + 'index.html' : path,
      type: classify(abs, hint),
      origin: extra?.origin || 'content',
      // Dùng attribute kèm theo để ưu tiên tải sau (vd ảnh lazy đang ẩn)
      lazy: !!extra?.lazy,
      fromFrame: extra?.fromFrame || null,
    });
  }

  /* ------------------------------------------------------------------ *
   * Duyệt một Document bất kỳ (kể cả document của iframe same-origin)
   * ------------------------------------------------------------------ */

  /** Thu thập mọi root cần quét: document + shadow root lồng nhau */
  function collectRoots(root, acc = [], depth = 0) {
    if (!root || depth > 8) return acc;
    acc.push(root);
    let all = [];
    try {
      all = root.querySelectorAll('*');
    } catch {
      return acc;
    }
    for (const el of all) {
      if (el.shadowRoot) collectRoots(el.shadowRoot, acc, depth + 1);
    }
    return acc;
  }

  function scanRoot(root, ctx) {
    const q = (sel) => {
      try {
        return Array.from(root.querySelectorAll(sel));
      } catch {
        return [];
      }
    };

    /* --- 1. Thẻ có src/href/poster + thuộc tính lazy --- */
    q('[src], [href], [poster], [data-src], [data-original], [data-lazy], [data-bg]').forEach((el) => {
      ['src', 'href', 'poster', 'data-src', 'data-original', 'data-lazy', 'data-bg'].forEach((attr) => {
        const v = el.getAttribute?.(attr);
        if (v) add(v, el.tagName?.toLowerCase(), ctx);
      });
      // srcset: lấy cả 1x/2x/3x vì mỗi biến thể là một file khác nhau
      if (el.srcset) {
        el.srcset.split(',').forEach((entry) => add(entry.trim().split(/\s+/)[0], 'img', ctx));
      }
    });

    /* --- 2. <picture>/<video>/<audio> với <source> --- */
    q('source').forEach((el) => {
      const tag = el.parentElement?.tagName?.toLowerCase();
      const type = tag === 'audio' || tag === 'video' ? 'media' : 'img';
      if (el.getAttribute('src')) add(el.getAttribute('src'), type, ctx);
      if (el.srcset) el.srcset.split(',').forEach((e) => add(e.trim().split(/\s+/)[0], 'img', ctx));
    });

    /* --- 3. <audio>/<video> bản thân (issue #54) --- */
    q('audio, video').forEach((el) => {
      if (el.getAttribute('src')) add(el.getAttribute('src'), 'media', ctx);
      const poster = el.getAttribute('poster');
      if (poster) add(poster, 'img', ctx);
      // track phụ đề
      Array.from(el.querySelectorAll?.('track[src]') || []).forEach((t) =>
        add(t.getAttribute('src'), 'other', ctx)
      );
    });

    /* --- 4. <link> mọi quan hệ, gồm cả preload/prefetch chưa kịp tải --- */
    q('link[href]').forEach((el) => {
      add(el.href, el.getAttribute('rel') || 'css', ctx);
    });

    /* --- 5. <object>/<embed>/<iframe> (iframe same-origin xử lý riêng) --- */
    q('object[data], embed[src]').forEach((el) => {
      const v = el.getAttribute('data') || el.getAttribute('src');
      if (v) add(v, 'document', ctx);
    });

    /* --- 6. style inline + computed background-image --- */
    q('[style]').forEach((el) => {
      extractCssUrls(el.getAttribute('style')).forEach((u) => add(u, 'img', { ...ctx, lazy: true }));
    });

    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walker.currentNode;
      while (node) {
        let bg = '';
        try {
          bg = window.getComputedStyle(node).getPropertyValue('background-image');
        } catch {
          /* ignore */
        }
        extractCssUrls(bg).forEach((u) => add(u, 'img', { ...ctx, lazy: true }));

        if (node.attributes) {
          for (const attr of Array.from(node.attributes)) {
            if (attr.name.startsWith('data-') && /^https?:\/\//i.test(attr.value)) {
              add(attr.value, 'other', { ...ctx, lazy: true });
            }
          }
        }
        node = walker.nextNode();
      }
    } catch {
      /* ignore */
    }

    /* --- 7. CSSOM: @font-face, @import đệ quy, url() trong rule --- */
    const walkStyle = (style) => {
      if (!style) return;
      ['backgroundImage', 'borderImageSource', 'listStyleImage', 'maskImage', 'webkitMaskImage', 'content'].forEach(
        (prop) => {
          extractCssUrls(style[prop]).forEach((u) => add(u, 'img', { ...ctx, lazy: true }));
        }
      );
      // @font-face: src chứa danh sách url() kèm format() — chỉ lấy phần URL
      extractCssUrls(style.src).forEach((u) => add(u, 'font', ctx));
    };

    const walkRules = (list, depth) => {
      if (depth > MAX_IMPORT_DEPTH) return;
      Array.from(list || []).forEach((rule) => {
        if (rule.style) walkStyle(rule.style);
        // @import: tài nguyên CSS lồng nhau
        if (rule.href) add(rule.href, 'css', ctx);
        // @media / @supports lồng nhau
        if (rule.cssRules) walkRules(rule.cssRules, depth + 1);
      });
    };

    try {
      Array.from(root.styleSheets || []).forEach((sheet) => {
        let rules;
        try {
          rules = sheet.cssRules; // cross-origin sẽ throw
        } catch {
          if (sheet.href) add(sheet.href, 'css', ctx);
          return;
        }
        if (sheet.href) add(sheet.href, 'css', ctx);
        walkRules(rules, 0);
      });
    } catch {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------------ *
   * Chạy quét
   * ------------------------------------------------------------------ */

  /* 1. Performance API — những gì đã thực sự được tải (mọi frame đã hợp nhất) */
  try {
    performance.getEntriesByType('resource').forEach((e) => add(e.name, e.initiatorType));
  } catch {
    /* ignore */
  }

  /* 2. Quét document hiện tại + mọi shadow root bên trong */
  collectRoots(document).forEach((root) => scanRoot(root, { origin: 'content' }));

  /* 3. Iframe cùng origin: truy cập contentDocument để quét tiếp */
  try {
    Array.from(document.querySelectorAll('iframe[src], frame[src]')).forEach((fr) => {
      if (fr.getAttribute('src')) add(fr.getAttribute('src'), 'document', { origin: 'content' });
      let doc = null;
      try {
        doc = fr.contentDocument; // null nếu cross-origin
      } catch {
        return;
      }
      if (!doc) return;
      const frameUrl = (() => {
        try {
          return doc.location.href;
        } catch {
          return null;
        }
      })();
      collectRoots(doc).forEach((root) => scanRoot(root, { origin: 'content', fromFrame: frameUrl }));
    });
  } catch {
    /* ignore */
  }

  /* 4. Gợi ý source map — background/offscreen sẽ tự fetch để lấy nội dung */
  const SOURCE_MAP_RE =
    /(?:\/\/[@#][ \t]+sourceMappingURL[ \t]*=[ \t]*([^\s'"]+)[ \t]*$)|(?:\/\*[@#][ \t]+sourceMappingURL[ \t]*=[ \t]*([^*]+?)[ \t]*(?:\*\/))/m;

  const sourceMapTargets = [];
  try {
    collectRoots(document).forEach((root) => {
      (root.querySelectorAll?.('script[src], link[rel="stylesheet"][href]') || []).forEach((el) => {
        const src = el.src || el.href;
        if (src && /^https?:/i.test(src)) sourceMapTargets.push(absolute(src));
      });
    });
  } catch {
    /* ignore */
  }

  /* ------------------------------------------------------------------ *
   * 5. Blob URL do trang tạo (issue #49, #61)
   *
   * blob-hooks.js chạy ở MAIN world và ghi danh sách vào window.__SAVER_BLOBS__.
   * Ở đây ta liệt kê chúng và báo về background kèm metadata. NỘI DUNG blob
   * không lấy ngay (nặng), mà lấy theo yêu cầu khi người dùng chọn tải.
   * ------------------------------------------------------------------ */
  const blobItems = [];
  try {
    const listFn = window.__SAVER_LIST_BLOBS__;
    if (typeof listFn === 'function') {
      for (const b of listFn()) {
        const safeName = b.name || `${b.id}${b.ext ? '.' + b.ext : ''}`;
        blobItems.push({
          url: b.url,
          // blobId là id trong registry của frame này. Vì registry là per-frame,
          // background phải đọc lại ở ĐÚNG frame đã liệt kê — nó lấy frameId thật
          // từ kết quả executeScript (xem saver:scanDom), rồi truyền lại khi đọc.
          blobId: b.id,
          filename: safeName,
          path: `/_blob/${safeName}`,
          type: classifyBlob(b.type),
          origin: 'blob-hook',
          size: b.size,
          mimeType: b.type || null,
          revoked: !!b.revoked,
          capturedAt: b.createdAt || Date.now(),
          isBlob: true,
        });
      }
    }
  } catch (err) {
    console.warn('[SAVER] không đọc được danh sách blob:', err?.message);
  }

  /** Blob thường là ảnh/media/tài liệu — dùng MIME để phân loại chính xác hơn */
  function classifyBlob(mime) {
    const m = String(mime || '').toLowerCase();
    if (m.startsWith('image/')) return 'img';
    if (m.startsWith('video/') || m.startsWith('audio/')) return 'media';
    if (m === 'application/pdf') return 'document';
    if (m.includes('json')) return 'json';
    if (m.includes('javascript')) return 'js';
    if (m.includes('css')) return 'css';
    if (m.startsWith('font/')) return 'font';
    return 'blob';
  }

  window.__SAVER_SOURCE_MAP_RE__ = SOURCE_MAP_RE.source;

  return {
    resources: out.filter((r) => r.url),
    // Tài nguyên blob do trang tạo, kèm id để lấy nội dung sau
    blobs: blobItems,
    // Danh sách file cần dò source map — popup sẽ fetch để tìm .map
    sourceMapTargets: sourceMapTargets.filter(Boolean).slice(0, 200),
    // Thông tin chẩn đoán để đưa vào capture report
    diagnostics: {
      roots: collectRoots(document).length,
      iframes: document.querySelectorAll('iframe').length,
      hasShadowDom: collectRoots(document).length > 1,
      blobs: blobItems.length,
      blobHookActive: typeof window.__SAVER_LIST_BLOBS__ === 'function',
    },
  };
})();
