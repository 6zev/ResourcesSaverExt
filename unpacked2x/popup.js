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
};

const OPTION_KEYS = {
  structure: 'saver.opt.structure',
  nocontent: 'saver.opt.nocontent',
  beautify: 'saver.opt.beautify',
  saveas: 'saver.opt.saveas',
};

let allResources = [];
let currentTab = null;
let isDownloading = false;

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
  ]);
}

/* ------------------------------------------------------------------ *
 * Quét & tổng hợp tài nguyên
 * ------------------------------------------------------------------ */

function isRestrictedUrl(url) {
  return /^(chrome|edge|about|devtools|chrome-extension|moz-extension|view-source):/i.test(url || '');
}

/** Gộp kết quả webRequest + DOM, khử trùng theo URL */
function mergeResources(networkItems, domItems) {
  const seen = new Set();
  const merged = [];
  let id = 0;

  const push = (item) => {
    if (!item || !item.url) return;
    if (/^(data:|blob:|chrome-extension:|javascript:)/i.test(item.url)) return;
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
      try {
        const u = new URL(item.url);
        path = u.pathname || '/';
        filename = decodeURIComponent(path.substring(path.lastIndexOf('/') + 1)) || 'index.html';
      } catch {
        filename = 'unknown';
        path = '/';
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
    });
  };

  (networkItems || []).forEach(push);
  (domItems || []).forEach(push);
  return merged;
}

/** Tìm source map cho các file JS/CSS đã chọn */
async function findSourceMaps(resources) {
  const targets = resources.filter((r) => (r.type === 'js' || r.type === 'css') && r.ok);
  if (!targets.length) return [];

  const SOURCE_MAP_RE =
    /(?:\/\/[@#][ \t]+sourceMappingURL[ \t]*=[ \t]*([^\s'"]+)[ \t]*$)|(?:\/\*[@#][ \t]+sourceMappingURL[ \t]*=[ \t]*([^*]+?)[ \t]*(?:\*\/))/m;

  const known = new Set(resources.map((r) => r.url));
  const maps = [];
  let nextId = resources.length;

  await Promise.allSettled(
    targets.slice(0, 60).map(async (file) => {
      try {
        const res = await fetch(file.url, { credentials: 'omit' });
        if (!res.ok) return;
        const text = await res.text();
        const match = text.match(SOURCE_MAP_RE);
        if (!match) return;
        const raw = match[1] || match[2];
        if (!raw) return;
        const mapUrl = new URL(raw.trim(), file.url).href;
        if (known.has(mapUrl)) return;
        known.add(mapUrl);
        maps.push({
          id: nextId++,
          url: mapUrl,
          filename: decodeURIComponent(mapUrl.split('/').pop().split(/[?#]/)[0] || 'unknown.map'),
          path: file.path,
          type: 'map',
          statusCode: null,
          capturedAt: Date.now(),
          source: 'sourcemap',
          ok: true,
        });
      } catch {
        /* bỏ qua */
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
  const domItems = (domResult?.resources || []).filter((r) => r.url);

  allResources = mergeResources(netItems, domItems);
  render(allResources);

  setStatus(
    `Capture ngầm: ${netItems.length} request · DOM: ${domItems.length} · Tổng: ${allResources.length} tài nguyên`
  );

  if (allResources.length) {
    setStatus(`Đang dò source map… (${allResources.length} tài nguyên)`);
    const maps = await findSourceMaps(allResources);
    if (maps.length) {
      allResources = allResources.concat(maps);
      render(allResources);
    }
    setStatus(`Sẵn sàng: ${allResources.length} tài nguyên (gồm ${maps.length} source map)`);
  } else {
    els.tree.innerHTML =
      '<div class="placeholder">Chưa có tài nguyên nào.<br/>Hãy tải lại trang (F5) rồi mở lại popup — extension ghi nhận request ngầm ngay cả khi không mở DevTools.</div>';
  }
  updateCounter();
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
  }));

  const res = await sendWithRetry({
    action: 'saver:startDownload',
    files: payloadFiles,
    zipName: hint,
    keepStructure: els.chkStructure.checked,
    beautify: els.chkBeautify.checked,
    ignoreNoContent: els.chkNoContent.checked,
    saveAs: els.chkSaveAs.checked,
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
  document.getElementById('btn-map').onclick = () => toggleByType('map');
  els.rescan.onclick = () => {
    sendWithRetry({ action: 'saver:clearTabResources', tabId: currentTab?.id }).then(() => scanCurrentPage());
  };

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
