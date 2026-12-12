# Save All Resources — Chrome Extension (v3)

> Tải **toàn bộ** tài nguyên của một trang web (ảnh, CSS, JS, font, JSON, source map…) về máy,
> **giữ nguyên cấu trúc thư mục**, tải **song song ở chế độ nền** và nén thành một file zip duy nhất.

Bản v3 khác biệt hoàn toàn so với v2:

| | v2 (cũ) | **v3 (hiện tại)** |
|---|---|---|
| Cách thu thập | `chrome.devtools.*` — **bắt buộc mở DevTools** | `chrome.webRequest` capture **ngầm 24/7**, không cần DevTools |
| Cách tải | `@zip.js/zip.js` ngay trong panel DevTools, tuần tự | **Offscreen document + OPFS + fflate**, 8 luồng song song, có trần thời gian cho từng file |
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
3. Chọn tuỳ chọn ở giữa (giữ cấu trúc, bỏ file rỗng, làm đẹp code, hỏi nơi lưu,
   tái tạo mã nguồn từ sourcemap, **giới hạn dung lượng mỗi file**).
4. Bấm **Tải xuống** → công việc chạy ở nền, popup hiển thị tiến trình realtime
   (số file **và** dung lượng đã nhận).
5. Nút **Huỷ** hiện ra trong lúc tải: cắt mọi request đang treo và mở khoá UI ngay.
   Không cần gỡ extension khi một file bị treo giữa chừng.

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
| Không bắt được `blob:` của `MediaSource` | Trình phát video thường làm vậy (`URL.createObjectURL(new MediaSource())`). Đối tượng đó **không phải** `Blob` nên không đọc được — xem mục dưới |

> **Player dùng `MediaSource` (HLS/DASH) thì lấy video bằng cách khác:** video bị cắt
> thành nhiều đoạn và mỗi đoạn là một request HTTP bình thường (`.ts`, `.m4s`, `.mp4`),
> nên `webRequest` **vẫn bắt được** — chúng nằm trong cây thư mục cùng file playlist
> (`.m3u8`, `.mpd`). Tick chọn playlist + các đoạn đó là bạn có trọn video, chỉ khác là
> nó nằm rời thành nhiều file thay vì một file `.mp4` hoàn chỉnh (ghép lại bằng
> `cat part*.ts > video.ts`, hoặc dùng `ffmpeg` nếu muốn chuẩn).

---

## 7. Không còn "treo ở 90-98%" (mới trong v3.3)

Đây là lỗi nặng nhất của bản v3.2 và là lý do chính của bản này.

### Chuyện gì đã xảy ra

Bản cũ tải mỗi file bằng đoạn code sau:

```js
async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }        // ← timer bị xoá NGAY khi header về
}

const res = await fetchWithTimeout(file.url, {}, 45000);
const buf = new Uint8Array(await res.arrayBuffer());   // ← không còn giới hạn thời gian
```

`fetch()` chỉ trả về khi **header** đến — body vẫn đang chảy. Vì `finally` xoá đồng hồ
ngay lúc đó, `res.arrayBuffer()` ở dưới **không còn bất kỳ trần thời gian nào**.

Chỉ cần server ngừng gửi giữa body — rất hay gặp với site video: CDN ngắt kết nối,
stream treo, `Range` không bao giờ kết thúc — thì lời hứa đó không bao giờ settle.
Kéo theo ba hệ quả nối tiếp:

1. Worker đang giữ file đó treo vĩnh viễn → `Promise.all` của nhóm tải không bao giờ xong
   → thanh tiến trình đứng nguyên ở chỗ nó đang ở (thường là **90-98%** vì file media to
   nằm cuối hàng đợi).
2. Cờ `running` trong offscreen và `currentRun` trong background không bao giờ được giải
   phóng.
3. Vì vậy **mọi lần tải lại sau đó đều bị từ chối** bằng "Đang có một lượt tải chạy" —
   đường thoát duy nhất là gỡ extension.

### Đã sửa thế nào

| Thay đổi | Chi tiết |
|---|---|
| Trần thời gian phủ CẢ body | [lib/download.js](<src/static/lib/download.js>) bật đồng hồ trước `fetch()` và chỉ tắt khi đã đọc hết body |
| Trần thời gian theo kích thước file | Suy từ `Content-Length`, giả định tối thiểu **256 KB/s**, kẹp trong `[45 giây, 10 phút]` — file 5 MB có ~45s, file 300 MB có tối đa 10 phút, server không khai báo độ dài thì 3 phút |
| Phát hiện server "đứng im" | Không nhận thêm byte nào trong **15 giây** thì cắt. Đồng hồ này **bơm lại sau mỗi chunk**, nên file vài trăm MB chảy đều vẫn tải được |
| Ghi thẳng xuống OPFS theo luồng | Không còn `arrayBuffer()`: byte về tới đâu ghi xuống đĩa tới đó, RAM chỉ giữ vài KB đầu để đoán phần mở rộng |
| Chặn file quá lớn TRƯỚC khi tải | Đọc `Content-Length`; vượt giới hạn thì bỏ qua ngay (không kéo 800 MB về rồi mới vứt), và cắt ngay giữa luồng nếu server không khai báo độ dài |
| Nút **Huỷ** | Hiện ra khi có lượt tải chạy: cắt mọi request đang treo, đóng khoá UI ngay |
| Tự mở khoá khi lượt tải chết | offscreen gửi nhịp tim 4 giây; background thấy im lặng quá lâu (hoặc offscreen đã biến mất) thì tự giải phóng `currentRun` và báo *"Lượt tải trước đã dừng đột ngột. Đã mở khoá — hãy tải lại."* |
| Giới hạn dung lượng mỗi file | Tuỳ chọn `512 MB / 200 MB / 100 MB / 50 MB / 20 MB / không giới hạn` — lý do bỏ qua được ghi rõ trong `capture_*.txt` |
| Giữ offscreen thêm 30 giây sau khi xong | Blob URL của file zip thuộc về offscreen; đóng ngay lúc `chrome.downloads` mới bắt đầu đọc có thể làm hỏng file tải về |

Chính sách thử lại cũng được siết lại: lỗi **tạm thời** (mạng chập, 429, 5xx, treo, hết
thời gian) mới thử lại — tối đa 2 lần cho lỗi HTTP, **1 lần** cho treo/hết thời gian
(mỗi lượt đã tốn 60 giây); file quá lớn hoặc bị người dùng huỷ thì không thử lại.

### Kiểm chứng bằng test tự động

```bash
npm run test:download      # 22 phép kiểm, chạy vài giây, không cần mạng ngoài
```

[tools/test-download.mjs](<tools/test-download.mjs>) dựng một HTTP server cục bộ cố tình
gửi header + một đoạn body rồi **im lặng mãi mãi**, và:

- dựng lại đúng đoạn code cũ để **chứng minh nó treo vô hạn** (case `legacy-stall`);
- kiểm tra bản mới cắt được lượt treo trong ~1,2 giây và trả về lý do đọc được;
- kiểm tra bỏ qua file khai báo 800 MB trong 7 ms (không kéo body);
- kiểm tra cắt stream `chunked` vô tận ngay khi vượt giới hạn;
- kiểm tra **không cắt oan** file chảy chậm 300 ms/chunk;
- kiểm tra huỷ từ bên ngoài, và hook `onStart`/`onChunk` dùng cho OPFS.

---

## 8. Bắt header (mới trong v3)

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

## 9. Kiến trúc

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
                                              │  • 8 luồng song song  │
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

## 10. Cấu trúc mã nguồn

```
src/
├── static/                     # copy thẳng vào bản build, không qua bundler
│   ├── manifest.json           # MV3: webRequest/offscreen/scripting/storage/downloads
│   ├── background.js           # capture ngầm + bắt header + điều phối + mở khoá lượt chết
│   ├── content.js              # quét DOM/CSSOM/Performance/source map
│   ├── blob-hooks.js           # hook createObjectURL ở MAIN world (bắt blob URL)
│   ├── offscreen.html/.js      # động cơ tải (luồng → OPFS) + nén zip
│   ├── popup.html/.css/.js     # giao diện popup (cây thư mục, Huỷ, giới hạn file)
│   ├── devtool.js              # đăng ký panel DevTools
│   └── lib/
│       ├── download.js         # tải một file: trần thời gian, phát hiện treo, chặn file lớn
│       ├── naming.js           # quy ước đặt tên (timestamp cho tên zip) + khử trùng URL
│       ├── capture-report.js   # sinh capture_*.txt (có che header nhạy cảm) + .csv
│       ├── sourcemap.js        # tái tạo mã nguồn .ts/.tsx từ sourcesContent
│       └── fflate.umd.js       # thư viện nén zip
├── devtoolApp/                 # panel DevTools (React)
│   ├── hooks/                  # ghi nhận tài nguyên, thực thi tải
│   ├── store/                  # store tự viết (reducer + thunk)
│   ├── utils/url.js            # URL → đường dẫn
│   └── components/
└── legacy/                     # bản cũ 0.1.8 / 0.1.9 giữ để đối chiếu

tools/
├── build-ci.mjs                # build toàn bộ trong 1 process Node (không cần Parcel)
├── build-devtool.mjs           # build riêng bundle panel bằng esbuild
├── rebuild-html.mjs            # dựng lại devtool.app.html + file phụ, dọn chunk cũ
├── test-download.mjs           # test hồi quy: server treo giữa body, file quá lớn, huỷ
└── validate-build.mjs          # 107 điều kiện kiểm tra bản build trước khi release

.github/workflows/
└── build-release.yml           # CI: test + build + validate + release tự động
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

## 11. Phát triển

```bash
yarn dev              # watch mode
yarn build            # build production ra unpacked2x/ (cần Parcel)
yarn build:ci         # build KHÔNG cần Parcel — dùng cho CI (xem mục 10)
yarn build:devtool    # build riêng bundle React của DevTools panel
yarn test:download    # test hồi quy "server treo giữa body" (không cần mạng ngoài)
yarn verify           # 107 điều kiện kiểm tra bản build trước khi release
yarn check            # chạy test + verify
yarn auto             # chạy puppeteer theo danh sách URL trong auto.json (không cần UI)
yarn format           # prettier
```

Sau khi sửa file trong `src/static/`, chỉ cần bấm **Reload** ở `chrome://extensions`.
Sau khi sửa file trong `src/devtoolApp/` (panel DevTools), phải chạy `yarn build:ci`
hoặc `yarn build:devtool` rồi mới Reload — panel là bundle đã đóng gói.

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

## 12. Khắc phục sự cố

| Hiện tượng | Nguyên nhân & cách xử lý |
|---|---|
| Danh sách trống | Extension chỉ thấy request **sau khi được nạp** → F5 trang rồi mở lại popup |
| Không nạp được ở trang `chrome://` | Chrome chặn chèn script vào trang hệ thống — chỉ dùng được dữ liệu đã capture |
| Vài file báo lỗi | Mở `error_*.log` trong zip; thường do chặn hotlink hoặc cần cookie đăng nhập |
| Zip rỗng với vài chục file | Trang dùng blob/stream không cho đọc lại — thử bật "Bỏ qua file rỗng" |
| ~~Treo ở 90-98%, tải lại bị từ chối~~ | **Đã sửa ở v3.3** (mục 7). Nếu vẫn gặp: bấm **Huỷ**, hạ "Giới hạn mỗi file" xuống 100 MB rồi tải lại; lý do bỏ qua nằm trong `capture_*.txt` |
| File media lớn bị bỏ qua | Vượt "Giới hạn mỗi file" → đổi sang `không giới hạn`, nhưng nhớ rằng file vài GB sẽ tốn thời gian và dung lượng đĩa |
| Vẫn thấy "Đang có một lượt tải chạy" | Chờ tối đa 3 phút — background tự mở khoá khi lượt cũ hết nhịp tim; hoặc bấm **Huỷ** để mở ngay |
| Treo ở "Giai đoạn 2/3" (nén zip) | Nén một zip vài GB là việc của CPU/đĩa; theo dõi dòng "nén i/N file" và chờ, hoặc bấm **Huỷ** |
| Không thấy header `Cookie` | Kiểm tra `host_permissions` có bao trùm domain đó không |
| Cần mở lại extension sau khi sửa code | Bấm **Reload** ở `chrome://extensions` — bản build `unpacked2x/` phải khớp `src/static/` |

---

## 13. CI/CD — Build & Release tự động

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

`tools/validate-build.mjs` kiểm tra **107 điều kiện** trước khi cho phép release:
đủ file bắt buộc, manifest hợp lệ + version khớp `package.json`, không có tham
chiếu HTML hỏng, cú pháp JS đúng, bundle có đúng API v3 (và **không** còn API v2),
quy ước đặt tên đúng (timestamp chỉ ở tên zip), đủ listener bắt header, **mọi panel
DevTools trỏ tới file có thật**, mọi tuỳ chọn của popup đi hết được tới offscreen,
và các chốt chống treo (dùng `lib/download.js`, không đọc body bằng `.arrayBuffer()`,
có nhịp tim, có nút Huỷ, có test hồi quy) vẫn còn nguyên.
Bất kỳ mục nào fail → workflow dừng, **không có release rác**.

---

## 14. Giấy phép

GPL-3.0+ — xem [LICENSE](LICENSE).

Dựa trên dự án gốc [up209d/ResourcesSaverExt](https://github.com/up209d/ResourcesSaverExt).
