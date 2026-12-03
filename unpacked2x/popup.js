/**
 * popup.js — UI điều khiển của Save All Resources v3.
 *
 * Popup KHÔNG tự tải gì cả: nó chỉ
 *   1. Hỏi background danh sách tài nguyên đã capture ngầm cho tab hiện tại.
 *   2. Tuỳ chọn gọi background quét thêm DOM (chrome.scripting.executeScript → content.js).
 *   3. Hiển thị cây thư mục theo domain, cho tick chọn, filter theo loại.
 *   4. Đẩy danh sách được chọn sang background → offscreen tải song song + nén zip.
 */

const els = {
  status: document.getElementById('status'),
  tree: document.getElementById('tree-container'),
  counter: document.getElementById('counter'),
  download: document.getElementById('btn-download'),
  clear: document.getElementById('btn-clear'),
  rescan: document.getElementById('btn-rescan'),
  progressWrap: document.getElementById('progress-wrap'),
  progressFill: document.getElementById('progress-fill'),
  chkStructure: document.getElementById('chk-structure'),
  chkNoContent: document.getElementById('chk-nocontent'),
  chkBeautify: document.getElementById('chk-beautify'),
  chkSaveAs: document.getElementById('chk-saveas'),
  chkKeepVersions: document.getElementById('chk-keepversions'),
  chkSources: document.getElementById('chk-sources'),
  record: document.getElementById('btn-record'),
  urlFilter: document.getElementById('url-filter'),
  filterCount: document.getElementById('filter-count'),
};

const OPTION_KEYS = {
  structure: 'saver.opt.structure',
  nocontent: 'saver.opt.nocontent',
  beautify: 'saver.opt.beautify',
  saveas: 'saver.opt.saveas',
  keepversions: 'saver.opt.keepversions',
  sources: 'saver.opt.sources',
};

let allResources = [];
let currentTab = null;
let isDownloading = false;
/** Chẩn đoán từ content.js (số shadow root, iframe…) — đưa vào capture report */
let scanDiagnostics = null;
/** File cần dò source map, do content.js gợi ý */
let sourceMapTargets = [];

/* ------------------------------------------------------------------ *
 * Tiện ích
 * ------------------------------------------------------------------ */

async function send(message) {
  return chrome.runtime.sendMessage(message);
}

async function sendWithRetry(message, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await send(message);
      if (res !== undefined) return res;
    } catch (err) {
      if (i === retries - 1) throw err;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

function setStatus(text) {
  els.status.textContent = text;
  els.status.title = text;
}

function setProgress(done, total) {
  if (!total) {
    els.progressWrap.hidden = true;
    return;
  }
  els.progressWrap.hidden = false;
  const pct = Math.min(100, Math.round((done / total) * 100));
  els.progressFill.style.width = `${pct}%`;
}

function updateCounter() {
  const n = getCheckedResources().length;
  els.counter.textContent = `${n} / ${allResources.length} file được chọn`;
  els.download.disabled = isDownloading || n === 0;
}

function lockUI(message) {
  isDownloading = true;
  els.download.disabled = true;
  if (message) setStatus(message);
}

function unlockUI(message) {
  isDownloading = false;
  updateCounter();
  if (message) setStatus(message);
}

/* ------------------------------------------------------------------ *
 * Lưu / khôi phục tuỳ chọn
 * ------------------------------------------------------------------ */

async function bindPersistedCheckbox(el, key, fallback) {
  // Áp giá trị mặc định từ HTML trước, để UI không nhấp nháy
  el.checked = fallback;
  const data = await chrome.storage.local.get(key);
  const hasValue = Object.prototype.hasOwnProperty.call(data, key) && data[key] !== undefined;
  if (hasValue) el.checked = !!data[key];
  el.addEventListener('change', () => chrome.storage.local.set({ [key]: el.checked }));
}

async function initOptions() {
  // Chờ nạp xong toàn bộ tuỳ chọn trước khi cho phép tải,
  // nếu không `handleDownload` sẽ đọc phải giá trị mặc định của HTML.
  await Promise.all([
    bindPersistedCheckbox(els.chkStructure, OPTION_KEYS.structure, true),
    bindPersistedCheckbox(els.chkNoContent, OPTION_KEYS.nocontent, false),
    bindPersistedCheckbox(els.chkBeautify, OPTION_KEYS.beautify, false),
    bindPersistedCheckbox(els.chkSaveAs, OPTION_KEYS.saveas, true),
    bindPersistedCheckbox(els.chkKeepVersions, OPTION_KEYS.keepversions, false),
    bindPersistedCheckbox(els.chkSources, OPTION_KEYS.sources, false),
  ]);
}

/* ------------------------------------------------------------------ *
 * Quét & tổng hợp tài nguyên
 * ------------------------------------------------------------------ */

function isRestrictedUrl(url) {
  return /^(chrome|edge|about|devtools|chrome-extension|moz-extension|view-source):/i.test(url || '');
}

/** Gộp kết quả webRequest + DOM + blob hook, khử trùng theo URL */
function mergeResources(networkItems, domItems, blobItems = []) {
  const seen = new Set();
  const merged = [];
  let id = 0;

  const push = (item) => {
    if (!item || !item.url) return;
    // blob: chỉ bỏ khi KHÔNG phải blob do hook bắt được (blob-hook có isBlob + blobId
    // nên nội dung lấy được qua cầu nối; còn blob: xuất hiện lẻ trong webRequest thì
    // không đọc được, giữ lại cũng vô nghĩa).
    const isHookedBlob = !!item.isBlob && !!item.blobId;
    if (!isHookedBlob && /^(data:|blob:|chrome-extension:|javascript:)/i.test(item.url)) return;
    if (seen.has(item.url)) {
      // Nếu bản ghi cũ chưa rõ loại mà bản mới rõ hơn thì bổ sung
      const prev = merged.find((r) => r.url === item.url);
      if (prev && (prev.type === 'other' || !prev.type) && item.type && item.type !== 'other') {
        prev.type = item.type;
      }
      return;
    }
    seen.add(item.url);

    let filename = item.filename || '';
    let path = item.path || '';
    if (!filename) {
      if (isHookedBlob) {
        filename = item.blobId;
        path = `/_blob/${filename}`;
      } else {
        try {
          const u = new URL(item.url);
          path = u.pathname || '/';
          filename = decodeURIComponent(path.substring(path.lastIndexOf('/') + 1)) || 'index.html';
        } catch {
          filename = 'unknown';
          path = '/';
        }
      }
    }
    if (path.endsWith('/')) path += 'index.html';

    merged.push({
      id: id++,
      url: item.url,
      filename,
      path,
      type: item.type || 'other',
      statusCode: item.statusCode ?? null,
      capturedAt: item.capturedAt || Date.now(),
      source: item.source || 'dom',
      ok: item.statusCode == null ? true : item.statusCode >= 200 && item.statusCode < 400,
      // Trường dành riêng cho blob do hook bắt
      isBlob: isHookedBlob || undefined,
      blobId: item.blobId || undefined,
      frameId: item.frameId ?? undefined,
      revoked: item.revoked || undefined,
      mimeType: item.mimeType || undefined,
      size: item.size ?? undefined,
    });
  };

  (networkItems || []).forEach(push);
  (domItems || []).forEach(push);
  (blobItems || []).forEach(push);
  return merged;
}

/** Tìm source map cho các file JS/CSS đã chọn */
async function findSourceMaps(resources) {
  const SOURCE_MAP_RE =
    /(?:\/\/[@#][ \t]+sourceMappingURL[ \t]*=[ \t]*([^\s'"]+)[ \t]*$)|(?:\/\*[@#][ \t]+sourceMappingURL[ \t]*=[ \t]*([^*]+?)[ \t]*(?:\*\/))/m;

  const known = new Set(resources.map((r) => r.url));
  const maps = [];
  let nextId = resources.length;

  // Ưu tiên danh sách gợi ý từ content.js (đã lọc đúng script/link thật trong DOM),
  // sau đó bổ sung các file JS/CSS bắt được qua webRequest.
  const fromDom = sourceMapTargets.map((url) => ({ url, path: null }));
  const fromNet = resources
    .filter((r) => (r.type === 'js' || r.type === 'css') && r.ok)
    .map((r) => ({ url: r.url, path: r.path }));

  const seenTarget = new Set();
  const targets = [...fromDom, ...fromNet].filter((t) => {
    if (!t.url || seenTarget.has(t.url)) return false;
    seenTarget.add(t.url);
    return true;
  });

  if (!targets.length) return [];

  // Giới hạn số lượng fetch song song để không làm nghẽn tab đang xem
  const MAX_TARGETS = 120;
  const CONCURRENCY = 8;
  const queue = targets.slice(0, MAX_TARGETS);
  let cursor = 0;

  async function probe(file) {
    try {
      const res = await fetch(file.url, { credentials: 'omit' });
      if (!res.ok) return;
      // Chỉ đọc phần đầu file: sourceMappingURL luôn nằm ở cuối, nhưng với file
      // rất lớn ta cắt bớt để tiết kiệm băng thông; 2MB là đủ cho hầu hết bundle.
      const text = await res.text();
      const tail = text.length > 2_000_000 ? text.slice(-2_000_000) : text;
      const match = tail.match(SOURCE_MAP_RE);
      if (!match) return;
      const raw = match[1] || match[2];
      if (!raw) return;

      let mapUrl;
      try {
        mapUrl = new URL(raw.trim(), file.url).href;
      } catch {
        return;
      }
      if (known.has(mapUrl)) return;
      known.add(mapUrl);

      let name = 'unknown.map';
      try {
        name = decodeURIComponent(mapUrl.split('/').pop().split(/[?#]/)[0] || 'unknown.map');
      } catch {
        name = mapUrl.split('/').pop().split(/[?#]/)[0] || 'unknown.map';
      }

      maps.push({
        id: nextId++,
        url: mapUrl,
        filename: name,
        path: file.path || new URL(file.url).pathname,
        type: 'map',
        statusCode: null,
        capturedAt: Date.now(),
        source: 'sourcemap',
        ok: true,
      });
    } catch {
      /* bỏ qua file không đọc được */
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      while (cursor < queue.length) {
        const file = queue[cursor++];
        await probe(file);
      }
    })
  );

  return maps;
}

async function scanCurrentPage({ scanDom = true } = {}) {
  setStatus('Đang đọc dữ liệu capture ngầm…');
  els.tree.innerHTML = '<div class="placeholder">Đang đọc dữ liệu đã capture ngầm…</div>';

  let tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tabs?.length) tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  currentTab = tabs?.[0];
  if (!currentTab?.id) {
    // Quan trọng: phải XOÁ currentTab, không chỉ return. Nếu giữ giá trị cũ,
    // payload tải sau đó sẽ mang tabId của tab trước → offscreen đọc blob nhầm tab.
    currentTab = null;
    els.tree.innerHTML = '<div class="placeholder">Không xác định được tab đang xem.</div>';
    return;
  }

  const restricted = isRestrictedUrl(currentTab.url);
  if (restricted) {
    setStatus('Trang hệ thống — chỉ dùng dữ liệu đã capture.');
  }

  // Đặt Referer để tài nguyên chống hotlink vẫn tải được
  if (!restricted) {
    sendWithRetry({ action: 'saver:setReferer', referer: currentTab.url }).catch(() => {});
  }

  const [captured, domResult] = await Promise.all([
    sendWithRetry({ action: 'saver:getTabResources', tabId: currentTab.id }),
    scanDom && !restricted
      ? sendWithRetry({ action: 'saver:scanDom', tabId: currentTab.id }).catch(() => ({ resources: [] }))
      : Promise.resolve({ resources: [] }),
  ]);

  const netItems = captured?.resources || [];
  // content.js trả { resources, sourceMapTargets, diagnostics } — chấp nhận cả
  // dạng mảng cũ để không vỡ nếu content script phiên bản cũ còn sót.
  const domPayload = Array.isArray(domResult) ? { resources: domResult } : domResult || {};
  const domItems = (domPayload.resources || []).filter((r) => r.url);
  scanDiagnostics = domPayload.diagnostics || null;
  sourceMapTargets = (domPayload.sourceMapTargets || []).filter(Boolean);

  const blobItems = (domPayload.blobs || []).filter((b) => b.url);
  allResources = mergeResources(netItems, domItems, blobItems);
  render(allResources);

  const shadowNote = scanDiagnostics?.hasShadowDom ? ' · có Shadow DOM' : '';
  const blobNote = blobItems.length ? ` · ${blobItems.length} blob` : '';
  setStatus(
    `Capture ngầm: ${netItems.length} request · DOM: ${domItems.length} · Tổng: ${allResources.length} tài nguyên${shadowNote}${blobNote}`
  );

  if (allResources.length) {
    setStatus(`Đang dò source map… (${allResources.length} tài nguyên)`);
    const maps = await findSourceMaps(allResources);
    if (maps.length) {
      allResources = allResources.concat(maps);
      render(allResources);
    }
    // Rebuild lại cây để màu file .map hiển thị đúng
    render(allResources);
    setStatus(`Sẵn sàng: ${allResources.length} tài nguyên (gồm ${maps.length} source map)`);
  } else {
    els.tree.innerHTML =
      '<div class="placeholder">Chưa có tài nguyên nào.<br/>Hãy tải lại trang (F5) rồi mở lại popup — extension ghi nhận request ngầm ngay cả khi không mở DevTools.</div>';
  }
  updateCounter();
}

/* ------------------------------------------------------------------ *
 * Ghi nhận (Start/Stop) + lọc URL
 * ------------------------------------------------------------------ */

let isRecording = true;

function renderRecordingState() {
  if (!els.record) return;
  els.record.textContent = isRecording ? '⏺ Đang ghi' : '⏸ Tạm dừng';
  els.record.classList.toggle('paused', !isRecording);
  els.record.title = isRecording
    ? 'Đang ghi nhận request. Bấm để tạm dừng.'
    : 'Đã tạm dừng ghi. Bấm để tiếp tục.';
}

async function initRecording() {
  try {
    const res = await sendWithRetry({ action: 'saver:getRecording' });
    if (res && typeof res.recording === 'boolean') isRecording = res.recording;
  } catch {
    /* giữ mặc định */
  }
  renderRecordingState();
}

async function toggleRecording() {
  isRecording = !isRecording;
  renderRecordingState();
  await sendWithRetry({ action: 'saver:setRecording', value: isRecording });
  setStatus(isRecording ? 'Đã bật ghi nhận request.' : 'Đã tạm dừng ghi nhận. Bộ đệm hiện có vẫn giữ.');
}

/**
 * Lọc danh sách hiển thị theo ô nhập URL filter.
 * Khác PR upstream #76: lọc ngay trên UI nên thấy được kết quả trước khi tải,
 * và không đụng tới bộ đệm gốc.
 */
function applyUrlFilter() {
  const raw = (els.urlFilter?.value || '').trim();
  if (!raw) {
    render(allResources);
    if (els.filterCount) {
      els.filterCount.textContent = '';
      els.filterCount.classList.remove('is-filtering');
    }
    updateCounter();
    return;
  }

  const parts = raw
    .split('|')
    .map((p) => p.trim())
    .filter(Boolean);
  const positive = parts.filter((p) => !p.startsWith('!'));
  const negative = parts.filter((p) => p.startsWith('!')).map((p) => p.slice(1));

  const match = (pattern, url) => {
    const re = globToRegExp(pattern);
    if (!re) return false;
    if (re.test(url)) return true;
    try {
      const pathname = new URL(url).pathname;
      return re.test(pathname) || re.test(pathname.replace(/^\//, ''));
    } catch {
      return false;
    }
  };

  const filtered = allResources.filter((r) => {
    const posOk = positive.length === 0 || positive.some((p) => match(p, r.url));
    if (!posOk) return false;
    return !negative.some((p) => match(p, r.url));
  });

  // Nếu bộ lọc không hợp lệ (không khớp gì) thì báo đỏ để người dùng biết
  if (!filtered.length && positive.length) {
    els.urlFilter.classList.add('is-error');
  } else {
    els.urlFilter.classList.remove('is-error');
  }

  render(filtered);
  if (els.filterCount) {
    els.filterCount.textContent = `${filtered.length}/${allResources.length}`;
    els.filterCount.classList.toggle('is-filtering', true);
  }
  updateCounter();
  if (filtered.length) {
    setStatus(`Bộ lọc: ${filtered.length}/${allResources.length} tài nguyên khớp.`);
  } else {
    setStatus('Bộ lọc không khớp tài nguyên nào.');
  }
}

/**
 * Chuyển glob sang RegExp — PHẢI giống hệt background.js.
 *
 * `*` khớp cả '/' vì mẫu người dùng nhập (`*.js`) được áp lên URL đầy đủ;
 * nếu dùng '[^/]*' thì mọi URL đều trượt và bộ lọc xoá sạch danh sách.
 */
function globToRegExp(pattern) {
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

/* ------------------------------------------------------------------ *
 * Render cây
 * ------------------------------------------------------------------ */

const TYPE_ICONS = {
  img: '🖼',
  css: '🎨',
  js: '📜',
  font: '🔤',
  map: '🗺',
  blob: '🫧',
  json: '🧾',
  document: '📄',
  xhr: '🔌',
  fetch: '🔌',
  media: '🎬',
  other: '📦',
};

function render(resources) {
  if (!resources.length) return;
  els.tree.innerHTML = '';

  const byDomain = new Map();
  resources.forEach((r) => {
    let domain = 'unknown';
    try {
      domain = new URL(r.url).hostname;
    } catch {
      /* ignore */
    }
    if (!byDomain.has(domain)) byDomain.set(domain, []);
    byDomain.get(domain).push(r);
  });

  [...byDomain.keys()].sort().forEach((domain) => {
    const files = byDomain.get(domain);

    const group = document.createElement('div');
    group.className = 'domain-group';

    const header = document.createElement('div');
    header.className = 'domain-header';

    const titleWrap = document.createElement('div');
    const title = document.createElement('span');
    title.className = 'domain-title';
    title.textContent = domain;
    const count = document.createElement('span');
    count.className = 'domain-count';
    count.textContent = ` (${files.length})`;
    titleWrap.append(title, count);

    header.append(titleWrap, miniDownload(() => downloadFiles(files, domain)));
    group.appendChild(header);

    group.appendChild(buildList(buildTree(files)));
    els.tree.appendChild(group);
  });
}

function buildTree(files) {
  const root = {};
  files.forEach((res) => {
    const parts = (res.path || `/${res.filename}`).split('/').filter(Boolean);
    if (!parts.length) parts.push(res.filename);
    let level = root;
    parts.forEach((part, idx) => {
      if (idx === parts.length - 1) {
        level._files = level._files || [];
        level._files.push(res);
      } else {
        level[part] = level[part] || {};
        level = level[part];
      }
    });
  });
  return root;
}

function buildList(node) {
  const ul = document.createElement('ul');

  Object.keys(node)
    .filter((k) => k !== '_files')
    .sort()
    .forEach((key) => {
      const li = document.createElement('li');
      const row = document.createElement('div');

      const icon = document.createElement('span');
      icon.textContent = '📂 ';
      const folder = document.createElement('span');
      folder.className = 'folder';
      folder.textContent = key;
      const spacer = document.createElement('span');
      spacer.className = 'spacer';

      row.append(icon, folder, spacer, miniDownload(() => downloadFiles(collect(node[key]), key)));
      li.appendChild(row);

      const sub = buildList(node[key]);
      li.appendChild(sub);
      ul.appendChild(li);

      folder.onclick = () => {
        const hidden = sub.style.display === 'none';
        sub.style.display = hidden ? 'block' : 'none';
        icon.textContent = hidden ? '📂 ' : '📁 ';
      };
    });

  (node._files || []).forEach((file) => {
    const li = document.createElement('li');
    li.className = 'file';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = true;
    cb.value = String(file.id);
    cb.dataset.type = file.type;
    cb.addEventListener('change', updateCounter);

    const label = document.createElement('span');
    label.className = `filename${file.type === 'map' ? ' is-map' : ''}`;
    label.textContent = `${TYPE_ICONS[file.type] || TYPE_ICONS.other} ${file.filename}`;
    label.title = `${file.url}\nHTTP ${file.statusCode ?? '—'} · nguồn: ${file.source}`;
    label.onclick = () => {
      cb.checked = !cb.checked;
      updateCounter();
    };

    if (!file.ok) {
      label.style.textDecoration = 'line-through';
      label.style.opacity = '0.6';
    }

    const spacer = document.createElement('span');
    spacer.className = 'spacer';

    li.append(cb, label, spacer, miniDownload(() => downloadFiles([file], file.filename, false)));
    ul.appendChild(li);
  });

  return ul;
}

function miniDownload(action) {
  const btn = document.createElement('button');
  btn.className = 'btn-mini-download';
  btn.textContent = '⬇';
  btn.title = 'Tải riêng mục này';
  btn.onclick = (e) => {
    e.stopPropagation();
    action();
  };
  return btn;
}

function collect(node) {
  let files = (node._files || []).slice();
  Object.keys(node)
    .filter((k) => k !== '_files')
    .forEach((k) => {
      files = files.concat(collect(node[k]));
    });
  return files;
}

/* ------------------------------------------------------------------ *
 * Chọn / tải
 * ------------------------------------------------------------------ */

function getCheckedResources() {
  const ids = new Set(
    Array.from(els.tree.querySelectorAll('input[type="checkbox"]:checked')).map((cb) => Number(cb.value))
  );
  return allResources.filter((r) => ids.has(r.id));
}

function toggleAll(state) {
  els.tree.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    cb.checked = state;
  });
  updateCounter();
}

function toggleByType(type) {
  els.tree.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    cb.checked = cb.dataset.type === type;
  });
  updateCounter();
}

async function downloadFiles(files, hint) {
  if (isDownloading) return;
  if (!files?.length) {
    setStatus('Không có file nào để tải.');
    return;
  }

  const list = files;
  const hasInline = list.some((f) => typeof f.inline === 'string' && f.inline.length);

  // 1 file duy nhất và KHÔNG có nội dung sẵn: tải thẳng, không cần zip
  if (list.length === 1 && !hasInline) {
    chrome.downloads.download({ url: list[0].url, saveAs: els.chkSaveAs.checked }, () => {
      const err = chrome.runtime.lastError;
      setStatus(err ? `Không tải được: ${err.message}` : `Đã tải: ${list[0].filename}`);
    });
    return;
  }

  lockUI('Đang chuẩn bị hàng đợi…');

  const payloadFiles = list.map((r) => ({
    url: r.url,
    filename: r.filename,
    path: r.path,
    type: r.type,
    capturedAt: r.capturedAt,
    pageUrl: currentTab?.url || '',
    // Header đi kèm để capture report ghi lại đầy đủ
    statusCode: r.statusCode ?? null,
    source: r.source || 'dom',
    requestHeaders: r.requestHeaders || null,
    responseHeaders: r.responseHeaders || null,
    mimeType: r.mimeType || null,
    contentLength: r.contentLength ?? null,
    ip: r.ip || null,
    completedAt: r.completedAt || null,
    // Blob do hook bắt: offscreen phải nhờ background đọc nội dung, không fetch
    isBlob: r.isBlob || undefined,
    blobId: r.blobId || undefined,
    frameId: r.frameId ?? undefined,
  }));

  const res = await sendWithRetry({
    action: 'saver:startDownload',
    files: payloadFiles,
    zipName: hint,
    keepStructure: els.chkStructure.checked,
    beautify: els.chkBeautify.checked,
    ignoreNoContent: els.chkNoContent.checked,
    saveAs: els.chkSaveAs.checked,
    tabId: currentTab?.id || null,
    keepAllVersions: !!els.chkKeepVersions?.checked,
    extractSources: !!els.chkSources?.checked,
    // Đưa chẩn đoán quét DOM vào capture report
    domScanned: list
      .filter((r) => r.source === 'dom' || r.source === 'content')
      .map((r) => ({ url: r.url, type: r.type })),
  });

  if (!res?.success) {
    unlockUI(`Không khởi động được: ${res?.message || 'lỗi không rõ'}`);
    return;
  }

  chrome.storage.local.set({ 'saver.lastSaveAs': els.chkSaveAs.checked });
  setStatus('Đang chạy nền…');
}

/* ------------------------------------------------------------------ *
 * Kênh tiến trình từ background
 * ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((request) => {
  if (request?.action !== 'saver:progress') return;
  setStatus(request.status || '…');
  setProgress(request.done || 0, request.total || 0);
  if (request.finished) {
    unlockUI(request.status);
    setTimeout(() => setProgress(0, 0), 4000);
  }
});

/* ------------------------------------------------------------------ *
 * Khởi động
 * ------------------------------------------------------------------ */

async function init() {
  await initOptions();

  document.getElementById('btn-all').onclick = () => toggleAll(true);
  document.getElementById('btn-none').onclick = () => toggleAll(false);
  document.getElementById('btn-img').onclick = () => toggleByType('img');
  document.getElementById('btn-css').onclick = () => toggleByType('css');
  document.getElementById('btn-js').onclick = () => toggleByType('js');
  document.getElementById('btn-font').onclick = () => toggleByType('font');
  document.getElementById('btn-media').onclick = () => toggleByType('media');
  document.getElementById('btn-map').onclick = () => toggleByType('map');
  els.rescan.onclick = () => {
    sendWithRetry({ action: 'saver:clearTabResources', tabId: currentTab?.id }).then(() => scanCurrentPage());
  };

  // Ghi nhận: nút bật/tắt
  els.record.onclick = toggleRecording;
  await initRecording();

  // Lọc URL: debounce để không lọc lại liên tục khi đang gõ
  if (els.urlFilter) {
    let filterTimer = null;
    els.urlFilter.addEventListener('input', () => {
      clearTimeout(filterTimer);
      filterTimer = setTimeout(() => {
        applyUrlFilter();
        // Nhớ bộ lọc cho lần mở popup sau
        chrome.storage.local.set({ 'saver.opt.urlFilter': els.urlFilter.value });
      }, 250);
    });
    const saved = await chrome.storage.local.get('saver.opt.urlFilter');
    if (saved['saver.opt.urlFilter']) {
      els.urlFilter.value = saved['saver.opt.urlFilter'];
    }
  }

  els.clear.onclick = async () => {
    if (!currentTab?.id) return;
    await sendWithRetry({ action: 'saver:clearTabResources', tabId: currentTab.id });
    allResources = [];
    els.tree.innerHTML = '<div class="placeholder">Đã xoá bộ đệm. Tải lại trang rồi quét lại.</div>';
    updateCounter();
    setStatus('Đã xoá bộ đệm capture.');
  };

  els.download.onclick = () => {
    let hint = 'resources';
    try {
      hint = new URL(currentTab?.url || '').hostname;
    } catch {
      /* giữ mặc định */
    }
    downloadFiles(getCheckedResources(), hint);
  };

  // Cho người dùng biết quy ước đặt tên ngay trên nút tải
  els.download.title = 'File zip sẽ có dạng <host>_YYYYMMDD-HHMMSS.zip (tên file bên trong giữ nguyên)';

  const state = await sendWithRetry({ action: 'saver:getDownloadState' });
  if (state?.isDownloading) {
    lockUI(state.status || 'Đang có lượt tải chạy…');
    setProgress(state.done || 0, state.total || 0);
  }

  await scanCurrentPage();
}

document.addEventListener('DOMContentLoaded', init);
