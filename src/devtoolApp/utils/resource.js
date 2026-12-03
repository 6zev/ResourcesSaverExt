import * as networkResourceActions from 'devtoolApp/store/networkResource';
import * as staticResourceActions from 'devtoolApp/store/staticResource';
import { flashStatus } from 'devtoolApp/store/ui';
import { resolveURLToPath } from './url';
import { debounce, logIfDev } from './general';
import * as downloadLogActions from '../store/downloadLog';

export const SOURCES = {
  STATIC: 'STATIC',
  NETWORK: 'NETWORK',
};

export const flashStatusDebounced = debounce((dispatch, message, timeout = 1000) => {
  logIfDev(`[FLASH STATUS]: ${message}`);
  dispatch(flashStatus(message, timeout));
}, 50);

/**
 * v3: chuẩn hoá một "entry" bất kỳ về resource item của store.
 *
 * Chấp nhận 2 hình dạng:
 *  A. Entry từ chrome.devtools.network (HAR) — có getContent() và request/response
 *  B. Entry từ background chrome.webRequest — { url, type, statusCode, capturedAt }
 */
export const processNetworkResourceToStore = (dispatch, res) => {
  // --- Dạng B: entry capture ngầm từ background ---
  if (!res?.getContent) {
    const url = res?.url;
    if (!url || /^(debugger:|chrome-extension:|ws:)/.test(url)) return;
    const type = res?.type;
    dispatch(
      networkResourceActions.addNetworkResource({
        source: SOURCES.NETWORK,
        url,
        type,
        content: null,
        encoding: null,
        statusCode: res?.statusCode ?? null,
        capturedAt: res?.capturedAt || Date.now(),
        saveAs: resolveURLToPath(url, type, null),
      })
    );
    return;
  }

  // --- Dạng A: entry HAR của DevTools ---
  flashStatusDebounced(dispatch, `[NETWORK] Processing: ${res.request?.url || `No Url`}`);
  if (res.request?.url && !res.request.url.match(`^(debugger:|chrome-extension:|ws:)`)) {
    res.getContent((content, encoding) => {
      const uriDataTypeMatches = res.request.url.match(/^data:(?<dataType>.*?);/);
      const uriDataType = uriDataTypeMatches?.groups?.dataType;
      const mimeType = res.response?.content?.mimeType;
      const contentTypeHeader = res.response?.headers?.find((i) => i.name.toLowerCase().includes('content-type'));
      const contentTypeMatches = contentTypeHeader?.value?.match(/^(?<contentType>.*?);/);
      const contentType = contentTypeMatches?.groups?.contentType;
      const type = uriDataType || mimeType || contentType;
      dispatch(
        networkResourceActions.addNetworkResource({
          source: SOURCES.NETWORK,
          url: res.request.url,
          type,
          content,
          encoding,
          statusCode: res.response?.status ?? null,
          capturedAt: Date.now(),
          origin: res,
          saveAs: resolveURLToPath(res.request.url, type, content),
        })
      );
    });
  }
};

/**
 * v3: nhận 2 dạng item:
 *  A. chrome.devtools.inspectedWindow resource — có getContent()
 *  B. item thô từ content.js — { url, filename, path, type }
 */
export const processStaticResourceToStore = (dispatch, res) => {
  // --- Dạng B: kết quả quét DOM từ content.js ---
  if (!res?.getContent) {
    const url = res?.url;
    if (!url || /^(debugger:|chrome-extension:|ws:)/.test(url)) return;
    const type = res?.type;
    dispatch(
      staticResourceActions.addStaticResource({
        source: SOURCES.STATIC,
        url,
        type,
        content: null,
        encoding: null,
        fromContentScript: true,
        saveAs: resolveURLToPath(url, type, null),
      })
    );
    return;
  }

  // --- Dạng A: resource của DevTools ---
  if (!res.url.match(`^(debugger:|chrome-extension:|ws:)`)) {
    flashStatusDebounced(dispatch, `[STATIC] Processing a resource: ${res.url || `No Url`}`);
    res.getContent(async (content, encoding) => {
      const meta = {
        source: SOURCES.STATIC,
        url: res.url,
        type: res.type,
        content,
        encoding,
        origin: res,
        saveAs: resolveURLToPath(res.url, res.type, content),
      };
      if (content?.then) {
        try {
          meta.content = await content;
        } catch {
          meta.content = null;
          meta.failed = true;
        }
      }
      if (!meta.content && res.url.startsWith('http')) {
        console.debug(`[STATIC] ${res.url} No content from memory, try to fetch content directly: `, res.url);
        fetch(res.url)
          .then(async (retryRequest) => {
            if (retryRequest.ok) {
              meta.content = await retryRequest.blob();
            } else {
              meta.failed = true;
            }
            dispatch(staticResourceActions.addStaticResource(meta));
          })
          .catch((err) => {
            console.log(`[STATIC]: Error ${res.url}`, err);
            meta.failed = true;
            dispatch(staticResourceActions.addStaticResource(meta));
          });
      } else {
        dispatch(staticResourceActions.addStaticResource(meta));
      }
    });
  }
};

export const logResourceByUrl = (dispatch, url, resources) => {
  console.debug(`[ALL] Now log resource state from url: `, url);
  dispatch(
    downloadLogActions.addLogItem({
      url: url,
      logs: resources.map((i) => ({
        failed: i.failed,
        hasContent: !!i.content,
        url: i.url,
        saveAs: i.saveAs,
      })),
    })
  );
};
