import { useEffect } from 'react';
import { processStaticResourceToStore } from '../utils/resource';
import * as staticResourceActions from '../store/staticResource';
import useStore from '../store';

/**
 * v3: nguồn tài nguyên tĩnh chuyển sang chrome.scripting.executeScript + content.js
 * chạy trên tab được kiểm tra. Cách này KHÔNG cần DevTools panel đang mở,
 * và đọc được cả DOM, CSSOM, tree-walker, srcset, ảnh lazy.
 *
 * chrome.devtools.inspectedWindow.getResources vẫn được gọi như lớp bổ sung
 * nếu panel đang mở (cho những tài nguyên mà content script không thấy được).
 */
export const useAppRecordingStaticResource = (tabId) => {
  const { dispatch } = useStore();

  useEffect(() => {
    if (!tabId) return undefined;
    let cancelled = false;

    const scan = async () => {
      try {
        const res = await chrome.runtime.sendMessage({ action: 'saver:scanDom', tabId });
        if (cancelled || !res?.resources) return;
        res.resources.filter((r) => r.url).forEach((item) => processStaticResourceToStore(dispatch, item));
      } catch (err) {
        console.warn('[DEVTOOL] DOM scan lỗi:', err);
      }
    };

    scan();
    const timer = setInterval(scan, 3000);

    // Lớp bổ sung: chỉ có tác dụng khi DevTools panel đang mở
    const legacyScan = () => {
      if (!chrome.devtools?.inspectedWindow?.getResources) return;
      chrome.devtools.inspectedWindow.getResources((resources) => {
        if (cancelled) return;
        (resources || []).forEach((res) => processStaticResourceToStore(dispatch, res));
      });
    };
    legacyScan();

    return () => {
      cancelled = true;
      clearInterval(timer);
      dispatch(staticResourceActions.resetStaticResource());
    };
  }, [dispatch, tabId]);
};
