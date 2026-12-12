/**
 * file.js — tiện ích xử lý tài nguyên cho panel DevTools.
 *
 * Sau v3, panel KHÔNG còn tự nén zip: nó nhận danh sách tài nguyên rồi đẩy sang
 * background → offscreen (OPFS + fflate, 8 luồng). Vì vậy toàn bộ đường code v2
 * (prettier để làm đẹp, @zip.js/zip.js, <a download>) đã bị xoá khỏi đây:
 *
 *   - làm đẹp: offscreen.js tự làm (beautifyContent), không kéo Prettier vào tab
 *   - nén zip: offscreen.js dùng fflate, ghi thẳng ra OPFS nên không giới hạn RAM
 *   - ghi file: chrome.downloads qua background (khớp quyền đã khai trong manifest)
 *
 * Giữ lại đúng thứ còn dùng: khử trùng đường dẫn trước khi gửi sang hàng đợi.
 */

/**
 * Nhiều tài nguyên khác nguồn có thể cùng đổ về một đường dẫn (vd hai CDN cùng
 * phục vụ /js/app.js). Hàm này gom nhóm theo `saveAs.path`, giữ bản đầu tiên và
 * thêm hậu tố `(2)`, `(3)`… cho các bản sau, để không file nào bị ghi đè im lặng.
 */
export const resolveDuplicatedResources = (resourceList = []) => {
  const resolvedListByKey = {};
  const result = [];
  const resourceListUniqByUrl = Object.values(
    resourceList.reduce(
      (list, res) => ({
        ...list,
        ...(!list[res.url] || !list[res.url].content || res.content
          ? {
              [res.url]: res,
            }
          : {}),
      }),
      {}
    )
  );
  resourceListUniqByUrl
    .filter((r) => r && r.saveAs && r.saveAs.path && r.saveAs.name)
    .sort((rA, rB) => rA.saveAs.path.localeCompare(rB.saveAs.path))
    .forEach((r) => {
      resolvedListByKey[r.saveAs.path] = (resolvedListByKey[r.saveAs.path] || []).concat([r]);
    });
  Object.values(resolvedListByKey).forEach((rGroup) => {
    result.push(
      ...(rGroup.length < 2
        ? rGroup
        : rGroup.map((r, rIndex) =>
            rIndex === 0
              ? r
              : {
                  ...r,
                  saveAs: {
                    ...r.saveAs,
                    name: r.saveAs.name.replace(/(\.)(?!.*\.)/g, ` (${rIndex}).`),
                    path: r.saveAs.path.replace(/(\.)(?!.*\.)/g, ` (${rIndex}).`),
                  },
                }
          ))
    );
  });
  return result;
};
