/**
 * devtool.js — đăng ký panel cho DevTools.
 *
 * v3: panel là TUỲ CHỌN. Toàn bộ khả năng capture + tải nằm ở background và popup,
 * nên nếu không mở DevTools thì mọi thứ vẫn chạy bình thường.
 *
 * LƯU Ý: mọi `page` và `icon` ở đây PHẢI tồn tại thật trong bản build
 * (tools/validate-build.mjs kiểm tra việc này — trước đây bản v2 trỏ tới
 * 'legacy/2/devtool.app.html' không hề tồn tại nên panel mở ra trắng trang,
 * và icon 'icon.gif' không có ở gốc build nên icon panel bị hỏng).
 */
const PANELS = [
  { version: '3', title: 'ResourcesSaver', icon: 'icon.png', page: 'devtool.app.html' },
  { version: '0.1.9', title: 'ResourcesSaver (0.1.9)', icon: 'legacy/0.1.9/icon.gif', page: 'legacy/0.1.9/devtool.app.html' },
  { version: '0.1.8', title: 'ResourcesSaver (0.1.8)', icon: 'legacy/0.1.8/icon.gif', page: 'legacy/0.1.8/devtool.app.html' },
];

const createPanel = ({ title, icon, page }) =>
  chrome.devtools.panels.create(title, icon, page, () => {
    console.log(`[DEVTOOL] Panel "${title}" đã nạp (${page}).`);
  });

const init = () => {
  try {
    const stored = localStorage.getItem('resources-saver-version');
    const target = PANELS.find((p) => p.version === stored);
    // Mặc định v3 cho mọi trường hợp chưa chọn hoặc chọn giá trị lạ
    return createPanel(target || PANELS[0]);
  } catch (err) {
    return createPanel(PANELS[0]);
  }
};

init();
