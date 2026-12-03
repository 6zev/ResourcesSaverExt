import { useEffect } from 'react';
import { processNetworkResourceToStore } from '../utils/resource';
import * as networkResourceActions from '../store/networkResource';
import useStore from '../store';

/**
 * v3: panel DevTools KHÔNG còn dùng chrome.devtools.network nữa.
 *
 * Lý do: chrome.devtools.network chỉ hoạt động khi panel đang mở — nghĩa là
 * người dùng phải bật DevTools thì mới thu được request. Từ v3, background
 * service worker dùng chrome.webRequest để capture NGẦM 24/7 cho mọi tab,
 * không cần DevTools. Hook này chỉ đọc lại bộ đệm đó và đồng bộ vào store.
 */
export const useAppRecordingNetworkResource = (tabId) => {
  const { dispatch } = useStore();

  useEffect(() => {
    if (!tabId) return undefined;
    let cancelled = false;

    const sync = async () => {
      try {
        const res = await chrome.runtime.sendMessage({ action: 'saver:getTabResources', tabId });
        if (cancelled || !res?.resources) return;
        res.resources.forEach((entry) => processNetworkResourceToStore(dispatch, entry));
      } catch (err) {
        console.warn('[DEVTOOL] không đọc được capture ngầm:', err);
      }
    };

    sync();
    const timer = setInterval(sync, 2000);

    // Cũng lấy thêm những gì tab hiện tại đã tải (tức thời, chính xác hơn)
    const harRefresh = () => {
      if (!chrome.devtools?.network?.getHAR) return;
      chrome.devtools.network.getHAR((logInfo) => {
        if (cancelled) return;
        (logInfo?.entries || []).forEach((req) => processNetworkResourceToStore(dispatch, req));
      });
    };
    harRefresh();

    return () => {
      cancelled = true;
      clearInterval(timer);
      dispatch(networkResourceActions.resetNetworkResource());
    };
  }, [dispatch, tabId]);
};
