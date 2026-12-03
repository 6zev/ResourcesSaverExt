/**
 * devtool.js — đăng ký panel cho DevTools.
 *
 * v3: panel là TUỲ CHỌN. Toàn bộ khả năng capture + tải nằm ở background và popup,
 * nên nếu không mở DevTools thì mọi thứ vẫn chạy bình thường.
 */
const PANELS = [
  { version: '3', title: 'ResourcesSaver', icon: 'icon.gif', page: 'devtool.app.html' },
  { version: '2', title: 'ResourcesSaver (v2)', icon: 'icon.gif', page: 'legacy/2/devtool.app.html' },
  { version: '0.1.9', title: 'ResourcesSaver (0.1.9)', icon: 'icon.gif', page: 'legacy/0.1.9/devtool.app.html' },
  { version: '0.1.8', title: 'ResourcesSaver (0.1.8)', icon: 'icon.gif', page: 'legacy/0.1.8/devtool.app.html' },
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
