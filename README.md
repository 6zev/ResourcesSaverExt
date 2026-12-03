# Save All Resources — Chrome Extension (v3)

> Tải **toàn bộ** tài nguyên của một trang web (ảnh, CSS, JS, font, JSON, source map…) về máy,
> **giữ nguyên cấu trúc thư mục**, tải **song song ở chế độ nền** và nén thành một file zip duy nhất.

Bản v3 khác biệt hoàn toàn so với v2:

| | v2 (cũ) | **v3 (hiện tại)** |
|---|---|---|
| Cách thu thập | `chrome.devtools.*` — **bắt buộc mở DevTools** | `chrome.webRequest` capture **ngầm 24/7**, không cần DevTools |
| Cách tải | `@zip.js/zip.js` ngay trong panel DevTools, tuần tự | **Offscreen document + OPFS + fflate**, 6 luồng song song |
| Tên file | giữ nguyên tên gốc | **tên file zip có timestamp**, tên file bên trong giữ nguyên |
| Giao diện | chỉ trong tab DevTools | **popup cây thư mục** + panel DevTools (tuỳ chọn) |
| Header | — | **bắt request + response headers** (`Cookie`, `Authorization`, `Content-Type`, `Content-Length`…) |
| Báo cáo | không có | **`capture_*.txt` + `capture_*.csv`** liệt kê mọi request, header, lý do file thiếu |
| Sourcemap | không có | **tái tạo mã nguồn `.ts/.tsx` gốc** từ `sourcesContent` |
| Blob URL | bỏ sót hoàn toàn | **hook `createObjectURL`** ở MAIN world, đọc được cả blob đã revoke |
| Lọc & ghi | không có | **lọc URL glob** (`*.js|!*min.js`), **tạm dừng ghi**, chọn từng file trên cây |
| Khử trùng | trùng lặp nhiều bản | **gộp theo URL canonical**, giữ bản ghi đầy đủ thông tin nhất |
| Tải lại | không có | **thử lại 2 lần** với backoff cho lỗi tạm thời (429/5xx/timeout) |

---

## 1. Cài đặt

Yêu cầu Node.js đúng phiên bản trong `.nvmrc` (v16) và `yarn`.

```bash
yarn            # cài phụ thuộc
yarn build      # build ra unpacked2x/
```

Để dùng trực tiếp không cần build, chọn thư mục `unpacked2x` đã có sẵn trong repo.

**Nạp extension:**

```
Chrome > chrome://extensions > Bật "Chế độ dành cho nhà phát triển"
       > "Tải tiện ích chưa đóng gói" > chọn thư mục unpacked2x
```

> Sau khi nạp, extension **tự động ghi nhận request của mọi tab ngay lập tức** —
> bạn không cần mở DevTools, không cần bật gì thêm.

---

## 2. Sử dụng

### 2.1. Qua popup (khuyến nghị)

Bấm icon extension trên thanh công cụ:

1. Popup hiển thị **cây thư mục theo domain** của tab đang xem.
2. Tick chọn những gì cần tải, hoặc dùng nút lọc nhanh: `Ảnh` `CSS` `JS` `Font` `.MAP`.
3. Chọn tuỳ chọn ở giữa (giữ cấu trúc, bỏ file rỗng, làm đẹp code, hỏi nơi lưu…).
4. Bấm **Tải xuống** → công việc chạy ở nền, popup hiển thị tiến trình realtime.

Nút `⬇` ở mỗi thư mục / mỗi file cho phép tải riêng một nhánh.

> **Lưu ý quan trọng:** nếu vừa nạp extension mà danh sách trống, hãy **F5 trang**
> rồi mở lại popup. Extension chỉ ghi nhận được những request xảy ra *sau* khi nó
> được nạp.

### 2.2. Qua DevTools panel (tuỳ chọn)

`DevTools (F12) > tab ResourcesSaver > Save All Resources`.

Panel hỗ trợ nhập **danh sách URL** để tải lần lượt nhiều trang trong một lần chạy,
xem log chi tiết theo từng file (Success / Fail / No Content).

---

## 3. Quy ước đặt tên file

**Timestamp CHỈ nằm ở tên file zip. Tên file bên trong zip giữ nguyên như trên server.**

### 3.1. Tên file zip

```
<host>_<timestamp>.zip
```

| Ví dụ | Ghi chú |
|---|---|
| `example.com_20261203-131500.zip` | tải cả trang |
| `cdn.example.com_20261203-131500.zip` | bấm `⬇` ở một domain cụ thể |

`timestamp` = `YYYYMMDD-HHMMSS` theo **giờ máy bạn**, chốt tại thời điểm bấm Tải xuống.

### 3.2. Tên file bên trong zip

Giữ **nguyên xi** như trên server, kể cả cấu trúc thư mục:

```
example.com_20261203-131500.zip
└── example.com/
    ├── index.html
    ├── assets/
    │   ├── css/
    │   │   └── app.css
    │   └── js/
    │       ├── app.js
    │       └── vendor.js
    ├── _download-manifest_20261203-131500.json   ← thông tin lượt tải
    └── error_20261203-131500.log                 ← chỉ có khi có file lỗi
```

Hai ngoại lệ duy nhất (đều có timestamp, để bạn biết chúng thuộc lượt tải nào):
`_download-manifest_*.json` và `error_*.log`.

### 3.3. Chống trùng tên

Nếu nhiều tài nguyên khác nhau cùng đường dẫn, file thứ hai trở đi được thêm hậu tố
thứ tự — vì tên gốc không thể sửa được:

```
app.js
app_2.js
app_3.js
```

### 3.4. Bổ sung phần mở rộng còn thiếu

File không có đuôi trên URL (vd `/img/logo`) sẽ được suy ra phần mở rộng theo thứ tự:
`Content-Type` → **magic bytes** (đọc vài byte đầu file) → để trống.
Ví dụ `/img/logo` trả `image/png` sẽ thành `logo.png`.

---

## 4. File báo cáo trong zip (mới trong v3.1)

Mỗi file zip chứa thêm **bốn file do extension tự sinh**, để bạn biết chính xác nó đã làm gì:

| File | Nội dung |
|---|---|
| `capture_<ts>.txt` | Báo cáo đầy đủ: trang nào, chạy bao lâu, tuỳ chọn, tổng kết, **danh sách mọi request kèm request/response headers**, lý do từng file bị bỏ qua, và một khối JSON máy đọc được ở cuối |
| `capture_<ts>.csv` | Bảng gọn (STT, URL, Type, Status, MIME, Size, Path) — mở bằng Excel/Sheets để lọc, sắp xếp, thống kê |
| `_download-manifest_<ts>.json` | Metadata lượt tải dạng máy đọc |
| `error_<ts>.log` | Chỉ xuất hiện khi có file tải lỗi |

Ví dụ trích từ `capture_*.txt`:

```
Trang được lưu   : https://example.com/dashboard
Thời gian chạy   : 12.34 giây
Luồng tải song song: 8

Tổng kết:
  Yêu cầu tải          : 128
  Đóng gói thành công  : 121
  Bị bỏ qua            : 2
  Tải thất bại         : 5
  Nguồn tái tạo        : 37 file từ 3 sourcemap

[1] https://example.com/app.js
    Loại tài nguyên : js
    Nguồn capture   : webRequest
    HTTP status     : 200
    Content-Type    : application/javascript
    Request headers:
        user-agent: Mozilla/5.0 …
        cookie: sess…78 (93 ký tự)        ← giá trị nhạy cảm được che
    Response headers:
        cache-control: public, max-age=31536000
```

> **Quyền riêng tư:** giá trị của `Cookie`, `Set-Cookie`, `Authorization`,
> `Proxy-Authorization` **luôn bị che** khi ghi vào báo cáo (chỉ giữ 4 ký tự đầu,
> 2 ký tự cuối và tổng độ dài). Các header khác giữ nguyên.

---

## 5. Tái tạo mã nguồn gốc từ sourcemap (mới trong v3.1)

Đây là thứ bản gốc không làm được. Bật tuỳ chọn **"Tái tạo mã nguồn gốc từ sourcemap"**,
extension sẽ đọc `sourcesContent` trong file `.map` và ghi ra **toàn bộ mã nguồn gốc**
mà tác giả website đã viết:

```
example.com_20261203-131500.zip
└── assets/js/
    ├── app.min.js
    ├── app.min.js.map
    └── _sources/                    ← mã nguồn gốc tái tạo
        └── src/
            ├── App.tsx
            ├── components/Button.tsx
            └── utils/helper.ts
```

Chuẩn hoá đường dẫn được xử lý cho mọi bundler thực tế:

| Nguồn trong `.map` | Ghi ra tại |
|---|---|
| `webpack://myapp/./src/Button.tsx` | `_sources/src/Button.tsx` |
| `ng://MyModule/src/app.ts` | `_sources/src/app.ts` |
| `/home/user/proj/src/index.ts` | `_sources/home/user/proj/src/index.ts` |
| `C:\proj\src\a.ts` | `_sources/proj/src/a.ts` |
| `../src/util.ts` | `_sources/src/util.ts` |
| `src/my%20file.ts` | `_sources/src/my file.ts` |
| `../../../etc/passwd` | `_sources/etc/passwd` (chặn thoát thư mục) |

Nếu `.map` không chứa `sourcesContent` (nhiều site bỏ đi cho nhẹ), số mục bị bỏ qua
được báo rõ trong `capture_*.txt`.

---

## 6. Bắt `blob:` URL do trang tự tạo (mới trong v3.2)

Trang web hiện đại hay tạo ảnh/video bằng `URL.createObjectURL(blob)` rồi gán vào DOM.
URL dạng `blob:https://site.com/<uuid>` **không thể fetch lại** — nó gắn với origin +
session của tab và thường đã bị `revokeObjectURL` gọi. webRequest thấy URL nhưng
không lấy được nội dung, nên bản gốc chỉ có thể bỏ sót.

Extension chèn một hook vào **đầu trang, ở world MAIN**, bọc `URL.createObjectURL`
trước khi trang kịp gọi. Mỗi blob được giữ tham chiếu gốc — thứ không bị thu hồi khỏi
bộ nhớ JS — nên đọc được nội dung **kể cả sau khi trang đã revoke URL**.

```
example.com_20261203-131500.zip
└── _blob/
    ├── photo.jpg          ← từ URL.createObjectURL
    └── clip.mp4
```

File có tên gốc (khi trang dùng `File`) sẽ giữ đúng tên đó; blob thuần được đặt tên
theo UUID và ghép đuôi từ MIME.

### Giới hạn cần biết

| Giới hạn | Chi tiết |
|---|---|
| Chỉ blob tạo SAU khi hook cài | Hook chạy ở `document_start` nên gần như luôn bắt được |
| Tối đa 300 blob / frame | Vượt thì **loại blob cũ nhất**, giữ blob mới (trang lazy-load vô hạn) |
| Tối đa 64 MB / blob | Lớn hơn sẽ báo lỗi và bỏ qua |
| Không bắt được blob từ Worker | Worker có realm riêng, hook không với tới |
| Tốn RAM của tab | Blob được giữ trong bộ nhớ trang cho tới khi bạn tải xong |

---

## 7. Bắt header (mới trong v3)

Extension ghi nhận **cả request headers lẫn response headers** cho mỗi request:

| Loại | Ví dụ header | Lấy từ |
|---|---|---|
| Request | `Cookie`, `Authorization`, `Referer`, `User-Agent`, `Accept`, `Range` | `chrome.webRequest.onBeforeSendHeaders` |
| Response | `Content-Type`, `Content-Length`, `Cache-Control`, `Set-Cookie`, `Server` | `onHeadersReceived` + `onCompleted` |
| Khác | `ip` (IP máy chủ), `fromCache`, `statusCode`, thời điểm hoàn tất | `onCompleted` |

Ngoài ra bản ghi còn lưu `mimeType` và `contentLength` đã tách sẵn để dùng ngay.

### Lấy nội dung (body) của một tài nguyên

```js
chrome.runtime.sendMessage({
  action: 'saver:getResourceDetail',
  tabId: 123,
  url: 'https://example.com/api/data.json',
  withBody: true,      // bỏ qua nếu chỉ cần header
  maxBytes: 262144,    // cắt bớt để tránh tràn bộ nhớ
});
```

**Cảnh báo:** body được lấy bằng `fetch` từ service worker — dùng cookie của
**extension**, không phải cookie phiên của tab. Với tài nguyên cần đăng nhập, cách
này có thể trả `403`. Muốn chắc chắn có body, hãy để **offscreen tải** (offscreen
dùng `credentials: 'include'`, kế thừa phiên đăng nhập của trình duyệt).

### Giới hạn cần biết

- `webRequest` là API **chỉ quan sát**, không đọc được body response. Nội dung file
  luôn phải tải lại bằng `fetch` (offscreen làm việc này).
- Header `Cookie` chỉ trả về khi extension có host permission tương ứng với domain đó.
- Chỉ ghi nhận request **GET** — request `POST`/`PUT` bị bỏ qua để tránh rác.

---

## 8. Kiến trúc

```
┌──────────────┐   webRequest (ngầm, mọi tab)   ┌──────────────────┐
│  Trang web   │ ─────────────────────────────► │  background.js   │
└──────────────┘                                │ (service worker) │
        │ content.js (DOM/CSSOM/Performance)    └────────┬─────────┘
        └──────────────────────────────────────────────► │
                                                          │ chrome.storage
┌──────────────┐   danh sách + tuỳ chọn                    │
│   popup.js   │ ─────────────────────────────────────────┤
│ (cây thư mục)│ ◄──────── tiến trình ────────────────────┤
└──────────────┘                                          │
                                                          ▼
                                              ┌───────────────────────┐
                                              │  offscreen.html/.js   │
                                              │  • 6 luồng song song  │
                                              │  • ghi OPFS (đĩa ảo)  │
                                              │  • nén fflate stream  │
                                              └───────────┬───────────┘
                                                          │ blob URL
                                                          ▼
                                              chrome.downloads.download
```

### Vì sao phải có offscreen document?

Service worker MV3 **không có DOM**, không có `Blob`/`URL.createObjectURL`, và bị
Chrome tắt sau ~30 giây rảnh. Với vài nghìn file thì không thể nén trong đó.
Offscreen document là một trang HTML ẩn, có đầy đủ DOM API + OPFS + Streams, chạy
độc lập với việc popup/DevTools có đang mở hay không.

### Vì sao dùng OPFS thay vì giữ trong RAM?

Mỗi file được ghi xuống **Origin Private File System** ngay khi tải xong, rồi giải
phóng khỏi RAM. Giai đoạn nén đọc lại từ OPFS theo luồng (stream), nên tổng dung
lượng tải được chỉ phụ thuộc dung lượng đĩa, không phụ thuộc RAM.

---

## 9. Cấu trúc mã nguồn

```
src/
├── static/                     # copy thẳng vào bản build, không qua bundler
│   ├── manifest.json           # MV3: webRequest/offscreen/scripting/storage/downloads
│   ├── background.js           # capture ngầm + bắt header + điều phối
│   ├── content.js              # quét DOM/CSSOM/Performance/source map
│   ├── offscreen.html/.js      # động cơ tải + nén
│   ├── popup.html/.css/.js     # giao diện popup
│   ├── devtool.js              # đăng ký panel DevTools
│   └── lib/
│       ├── naming.js           # quy ước đặt tên (timestamp cho tên zip)
│       └── fflate.umd.js       # thư viện nén zip
├── devtoolApp/                 # panel DevTools (React)
│   ├── hooks/                  # ghi nhận tài nguyên, thực thi tải
│   ├── store/                  # store tự viết (reducer + thunk)
│   ├── utils/url.js            # URL → đường dẫn
│   └── components/
└── legacy/                     # bản cũ 0.1.8 / 0.1.9 giữ để đối chiếu

tools/
├── build-devtool.mjs           # build bundle panel bằng esbuild (không cần Parcel)
├── rebuild-html.mjs            # dựng lại devtool.app.html + file phụ, dọn chunk cũ
└── validate-build.mjs          # kiểm tra bản build trước khi release

.github/workflows/
└── build-release.yml           # CI: build + release tự động
```

### Ý nghĩa các permission

| Permission | Dùng để làm gì |
|---|---|
| `webRequest` | capture ngầm request + header, kể cả khi không mở DevTools |
| `offscreen` | tạo trang ẩn chạy việc tải + nén zip |
| `scripting` | chèn `content.js` để quét DOM/CSSOM |
| `downloads` | ghi file zip ra đĩa |
| `storage` | chuyển hàng đợi file lớn mà không tràn message |
| `declarativeNetRequest` | ghi đè `Referer` để vượt chặn hotlink |
| `tabs` | biết tab nào đang mở trang nào |

---

## 10. Phát triển

```bash
yarn dev              # watch mode
yarn build            # build production ra unpacked2x/ (cần Parcel)
yarn build:ci         # build KHÔNG cần Parcel — dùng cho CI (xem mục 9)
yarn build:devtool    # build riêng bundle React của DevTools panel
yarn auto             # chạy puppeteer theo danh sách URL trong auto.json (không cần UI)
yarn format           # prettier
```

Sau khi sửa file trong `src/static/`, chỉ cần bấm **Reload** ở `chrome://extensions`.

### Ghi chú về `yarn build:devtool`

Parcel 2 dùng `@parcel/watcher` — gói này chỉ phát hành prebuild cho `linux-x64`,
`darwin-x64`, `darwin-arm64`, `win32-x64`. Trên máy **linux-arm64** (hoặc Node quá mới
như v24), `yarn install` sẽ cố biên dịch native module và thất bại:

```
gyp ERR! build error
make: *** [watcher.target.mk:127: Release/obj.target/watcher/src/binding.o] Error 1
```

Khi đó dùng `yarn build:devtool` — script này gọi trực tiếp **esbuild** để tạo
`unpacked2x/devtool.app.js` + `.css` mà không cần Parcel. Các file trong `src/static/`
vẫn được copy thủ công sang `unpacked2x/` vì chúng không qua bundler.

Với Node đúng phiên bản (`.nvmrc` = v16) thì `yarn build` chạy bình thường.

---

## 11. Khắc phục sự cố

| Hiện tượng | Nguyên nhân & cách xử lý |
|---|---|
| Danh sách trống | Extension chỉ thấy request **sau khi được nạp** → F5 trang rồi mở lại popup |
| Không nạp được ở trang `chrome://` | Chrome chặn chèn script vào trang hệ thống — chỉ dùng được dữ liệu đã capture |
| Vài file báo lỗi | Mở `error_*.log` trong zip; thường do chặn hotlink hoặc cần cookie đăng nhập |
| Zip rỗng với vài chục file | Trang dùng blob/stream không cho đọc lại — thử bật "Bỏ qua file rỗng" |
| Treo ở "Giai đoạn 2/3" | Tắt bớt file lớn (>512MB bị loại tự động), hoặc giảm `MAX_CONCURRENT` trong `offscreen.js` |
| Không thấy header `Cookie` | Kiểm tra `host_permissions` có bao trùm domain đó không |

---

## 12. CI/CD — Build & Release tự động

Workflow: [`.github/workflows/build-release.yml`](.github/workflows/build-release.yml)

> Sản phẩm build **chỉ phân phối qua GitHub Release Assets** — workflow không dùng
> `upload-artifact`, nên không có file rác tồn đọng trong tab Actions.

### Khi nào chạy

| Sự kiện | Hành vi |
|---|---|
| Push tag `v*` (vd `v3.0.1`) | Build → validate → **tạo GitHub Release** kèm file `.zip` trong Assets |
| Push lên `master` / `main` | Chỉ build + validate, ghi tóm tắt vào Summary (không release) |
| Pull request | Build + validate (không release) — chặn merge nếu hỏng |
| Chạy tay (workflow_dispatch) | Tuỳ chọn: tick "Tạo GitHub Release" và/hoặc nhập tag |

### Phát hành phiên bản mới

```bash
# 1. Cập nhật version ở CẢ HAI nơi (workflow sẽ chặn nếu lệch nhau)
#    - src/static/manifest.json  -> "version"
#    - package.json              -> "version"

# 2. Commit rồi tạo tag
git add -A
git commit -m "release: v3.0.1"
git tag v3.0.1
git push origin master
git push origin v3.0.1
```

Sau khoảng 1 phút, vào tab **Releases** của repo sẽ thấy bản phát hành kèm
`save-all-resources-v3.0.1.zip` — người dùng tải về, giải nén, rồi bấm
"Tải tiện ích chưa đóng gói" trong `chrome://extensions`.

### Workflow làm gì

Một job duy nhất (không truyền file qua artifact giữa các job):

```
checkout → setup Node 20 → install deps
    → npm run build:ci        (không cần Parcel, xem mục 7)
    → đọc version từ manifest
    → node tools/validate-build.mjs    ← chặn release nếu hỏng
    → zip toàn bộ unpacked2x/
    → [nếu có tag / chọn release] tạo GitHub Release + đính kèm zip
```

### Rào chắn chất lượng

`tools/validate-build.mjs` kiểm tra **56 điều kiện** trước khi cho phép release:
đủ file bắt buộc, manifest hợp lệ + version khớp `package.json`, không có tham
chiếu HTML hỏng, cú pháp JS đúng, bundle có đúng API v3 (và **không** còn API v2),
quy ước đặt tên đúng (timestamp chỉ ở tên zip), và đủ listener bắt header.
Bất kỳ mục nào fail → workflow dừng, **không có release rác**.

---

## 13. Giấy phép

GPL-3.0+ — xem [LICENSE](LICENSE).

Dựa trên dự án gốc [up209d/ResourcesSaverExt](https://github.com/up209d/ResourcesSaverExt).
