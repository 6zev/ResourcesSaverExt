import { useCallback, useEffect, useRef } from 'react';
import * as uiActions from '../store/ui';
import { resolveDuplicatedResources } from '../utils/file';
import { buildTimestamp } from '../../static/lib/naming.js';
import { resetNetworkResource } from '../store/networkResource';
import { resetStaticResource } from '../store/staticResource';
import { INITIAL_STATE as UI_INITIAL_STATE } from '../store/ui';
import useStore from '../store';

/**
 * v3: panel DevTools giờ giao việc tải cho background + offscreen document.
 *
 * Trước đây panel tự nén zip bằng @zip.js/zip.js rồi tạo <a download> —
 * cách đó bị giới hạn RAM và không vượt được rào tải của trình duyệt.
 * Nay: dữ liệu đi qua background → offscreen (OPFS + fflate + worker pool),
 * vừa tải song song nhanh hơn, vừa không chặn UI panel.
 */
export const useAppSaveAllResource = () => {
  const { state, dispatch } = useStore();
  const { networkResource, staticResource } = state;
  const networkResourceRef = useRef(networkResource);
  const staticResourceRef = useRef(staticResource);
  const {
    downloadList,
    option: { ignoreNoContentFile, beautifyFile },
    ui: { tab },
  } = state;

  useEffect(() => {
    networkResourceRef.current = networkResource;
  }, [networkResource]);

  useEffect(() => {
    staticResourceRef.current = staticResource;
  }, [staticResource]);

  const handleOnSave = useCallback(async () => {
    dispatch(uiActions.setIsSaving(true));
    // Timestamp chỉ dùng cho TÊN FILE ZIP, không đụng tới tên file bên trong.
    const batchTimestamp = buildTimestamp();

    for (let i = 0; i < downloadList.length; i++) {
      const downloadItem = downloadList[i];
      dispatch(uiActions.setSavingIndex(i));

      // Điều hướng tab đang kiểm tra tới URL mục tiêu và đợi trang load xong
      await new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          chrome.tabs.onUpdated.removeListener(handler);
          resolve(value);
        };

        const handler = (tabId, changeInfo) => {
          if (tabId !== chrome.devtools.inspectedWindow.tabId || !changeInfo?.status) return;
          if (changeInfo.status === 'complete') {
            setTimeout(() => finish(true), 2000);
          }
        };

        chrome.tabs.onUpdated.addListener(handler);
        setTimeout(() => {
          dispatch(uiActions.setTab({ url: downloadItem.url }));
          chrome.tabs.update(chrome.devtools.inspectedWindow.tabId, { url: downloadItem.url });
        }, 500);
        // Chốt an toàn để không treo panel
        setTimeout(() => finish(false), 45000);
      });

      const toDownload = resolveDuplicatedResources([
        ...(networkResourceRef.current || []),
        ...(staticResourceRef.current || []),
      ]);

      if (!toDownload.length) continue;

      dispatch(uiActions.setStatus(`Đẩy ${toDownload.length} tài nguyên sang hàng đợi nền…`));

      // Ghi nội dung đã thu được vào storage để offscreen có thể dùng trực tiếp
      const files = toDownload.map((item) => ({
        url: item.url,
        filename: item.saveAs?.name || 'file',
        path: item.saveAs?.path || '',
        type: item.type,
        capturedAt: item.capturedAt || Date.now(),
        pageUrl: downloadItem.url,
        // Nội dung đã có sẵn trong panel (không cần tải lại)
        inline: typeof item.content === 'string' ? item.content : null,
        inlineEncoding: item.encoding || null,
      }));

      const result = await chrome.runtime.sendMessage({
        action: 'saver:startDownload',
        files,
        zipName: downloadItem.url,
        keepStructure: true,
        beautify: beautifyFile,
        ignoreNoContent: ignoreNoContentFile,
        saveAs: true,
        batchTimestamp,
      });

      if (!result?.success) {
        dispatch(uiActions.setStatus(`Không khởi động được: ${result?.message || 'lỗi không rõ'}`));
      } else {
        // Đợi lượt tải nền hoàn tất trước khi sang URL kế tiếp
        await new Promise((resolve) => {
          const listener = (msg) => {
            if (msg?.action === 'saver:progress' && msg.finished) {
              chrome.runtime.onMessage.removeListener(listener);
              resolve();
            }
          };
          chrome.runtime.onMessage.addListener(listener);
          setTimeout(() => {
            chrome.runtime.onMessage.removeListener(listener);
            resolve();
          }, 600000);
        });
      }

      // Xoá bộ đệm nguồn để lượt sau không lẫn dữ liệu của URL trước
      if (i + 1 !== downloadList.length) {
        dispatch(resetNetworkResource());
        dispatch(resetStaticResource());
      }
    }

    dispatch(uiActions.setStatus(UI_INITIAL_STATE.status));
    dispatch(uiActions.setIsSaving(false));
  }, [state, dispatch, tab]);

  return { handleOnSave };
};
