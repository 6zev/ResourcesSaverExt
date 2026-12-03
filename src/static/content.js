/**
 * content.js — quét tài nguyên từ phía trang (bổ sung cho webRequest ở background).
 *
 * webRequest chỉ thấy những gì ĐÃ được tải. content.js tìm thêm:
 *   - ảnh/stylesheet/script trong DOM (kể cả srcset, lazy-load data-*)
 *   - background-image trong CSSOM (kể cả file CSS cross-origin đã đọc được)
 *   - tài nguyên trong Performance API
 *   - sourceMappingURL của JS/CSS -> .map
 *
 * Chạy ở mọi frame (allFrames: true). Trả về mảng resource cho background.
 */
(function () {
  const seen = new Set();
  const out = [];

  const IMG_EXT = ['jpg', 'jpeg', 'png', 'gif', 'svg', 'webp', 'avif', 'ico', 'bmp'];
  const FONT_EXT = ['woff', 'woff2', 'ttf', 'otf', 'eot'];

  function absolute(url) {
    // Một số thuộc tính trả về SVGAnimatedString
    if (url && typeof url === 'object' && typeof url.baseVal === 'string') url = url.baseVal;
    if (!url || typeof url !== 'string') return null;
    const trimmed = url.trim();
    if (!trimmed) return null;
    if (/^(data:|blob:|javascript:|mailto:|tel:|about:|chrome|#)/i.test(trimmed)) return null;
    try {
      return new URL(trimmed, document.baseURI).href;
    } catch {
      return null;
    }
  }

  /** Trích các URL trong một giá trị CSS, an toàn với url() lồng trong ngoặc/format() */
  function extractCssUrls(value) {
    if (typeof value !== 'string' || !value.includes('url(')) return [];
    const found = [];
    // Bắt url(...) với nội dung có thể được bao bởi ' " hoặc trần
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
    if (ext === 'map') return 'map';
    if (ext === 'json') return 'json';
    if (ext === 'html' || ext === 'htm') return 'document';

    if (hint) {
      const h = String(hint).toLowerCase();
      if (h.includes('img') || h.includes('image') || h === 'css' || h === 'js') {
        return h === 'image' ? 'img' : h === 'script' ? 'js' : h === 'stylesheet' ? 'css' : h;
      }
    }
    return 'other';
  }

  function add(url, hint, extra) {
    const abs = absolute(url);
    if (!abs || seen.has(abs)) return;
    seen.add(abs);

    let path = '/';
    try {
      path = new URL(abs).pathname || '/';
    } catch {
      /* ignore */
    }
    const filename = decodeURIComponent(path.substring(path.lastIndexOf('/') + 1)) || 'index.html';

    out.push({
      url: abs,
      filename,
      path: path.endsWith('/') ? path + 'index.html' : path,
      type: classify(abs, hint),
      origin: extra?.origin || 'content',
      // Dùng attribute kèm theo để ưu tiên tải sau (vd ảnh lazy đang ẩn)
      lazy: !!extra?.lazy,
    });
  }

  /* 1. Performance API — những gì đã thực sự được tải */
  try {
    performance.getEntriesByType('resource').forEach((e) => add(e.name, e.initiatorType));
  } catch {
    /* ignore */
  }

  /* 2. Quét DOM cơ bản */
  try {
    document.querySelectorAll('[src], [href], [poster], [data-src], [data-original], [data-lazy]').forEach((el) => {
      ['src', 'href', 'poster', 'data-src', 'data-original', 'data-lazy'].forEach((attr) => {
        const v = el.getAttribute?.(attr);
        if (v) add(v, el.tagName?.toLowerCase());
      });
      if (el.srcset) {
        el.srcset.split(',').forEach((entry) => add(entry.trim().split(/\s+/)[0], 'img'));
      }
    });

    // Thẻ <source> trong <picture>/<video>
    document.querySelectorAll('source[src], source[srcset]').forEach((el) => {
      if (el.src) add(el.src, 'media');
      if (el.srcset) el.srcset.split(',').forEach((e) => add(e.trim().split(/\s+/)[0], 'img'));
    });

    // Thẻ <link> với mọi quan hệ
    document.querySelectorAll('link[href]').forEach((el) => {
      add(el.href, el.getAttribute('rel') || 'css');
    });
  } catch {
    /* ignore */
  }

  /* 3. TreeWalker — background-image inline và thuộc tính data-* chứa URL */
  try {
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT);
    let node = walker.currentNode;
    while (node) {
      let bg = '';
      try {
        bg = window.getComputedStyle(node).getPropertyValue('background-image');
      } catch {
        /* ignore */
      }
      extractCssUrls(bg).forEach((u) => add(u, 'img', { lazy: true }));
      if (node.attributes) {
        for (const attr of Array.from(node.attributes)) {
          if (attr.name.startsWith('data-') && /^https?:\/\//i.test(attr.value)) {
            add(attr.value, 'other', { lazy: true });
          }
        }
      }
      node = walker.nextNode();
    }
  } catch {
    /* ignore */
  }

  /* 4. CSSOM — @font-face, @import, url() trong rule (đọc xuyên file CSS đã load) */
  try {
    const walkStyle = (style) => {
      if (!style) return;
      ['backgroundImage', 'borderImageSource', 'listStyleImage', 'maskImage', 'webkitMaskImage', 'content'].forEach(
        (prop) => {
          extractCssUrls(style[prop]).forEach((u) => add(u, 'img', { lazy: true }));
        }
      );
      // @font-face: src chứa danh sách url() kèm format() — chỉ lấy phần URL
      extractCssUrls(style.src).forEach((u) => add(u, 'font'));
    };

    Array.from(document.styleSheets).forEach((sheet) => {
      let rules;
      try {
        rules = sheet.cssRules; // cross-origin sẽ throw
      } catch {
        add(sheet.href, 'css');
        return;
      }
      if (sheet.href) add(sheet.href, 'css');
      const walkRules = (list) => {
        Array.from(list || []).forEach((rule) => {
          if (rule.style) walkStyle(rule.style);
          if (rule.cssRules) walkRules(rule.cssRules);
          if (rule.href) add(rule.href, 'css');
        });
      };
      walkRules(rules);
    });
  } catch {
    /* ignore */
  }

  /* 5. Source maps — chỉ báo cho background biết URL, việc fetch do offscreen làm */
  const SOURCE_MAP_RE =
    /(?:\/\/[@#][ \t]+sourceMappingURL[ \t]*=[ \t]*([^\s'"]+)[ \t]*$)|(?:\/\*[@#][ \t]+sourceMappingURL[ \t]*=[ \t]*([^*]+?)[ \t]*(?:\*\/))/m;

  try {
    document.querySelectorAll('script[src], link[rel="stylesheet"][href]').forEach((el) => {
      const src = el.src || el.href;
      if (src && /^https?:/i.test(src)) {
        out.push({ hintSourceMapOf: absolute(src) });
      }
    });
  } catch {
    /* ignore */
  }

  window.__SAVER_SOURCE_MAP_RE__ = SOURCE_MAP_RE.source;

  // Chỉ trả về entry có url thật (bỏ các entry chỉ mang hint nội bộ)
  return out.filter((r) => r && r.url);
})();
