import { sanitizeSegment, sanitizePath } from '../../static/lib/naming.js';

/**
 * resolveURLToPath — ánh xạ URL thành đường dẫn lưu file.
 *
 * v3.1: quy ước đặt tên — timestamp CHỈ áp cho tên file zip,
 * còn tên file bên trong zip giữ nguyên như trên server.
 * Hàm này vì vậy không chèn timestamp nữa, chỉ chuẩn hoá đường dẫn.
 *
 * @param {string} cUrl   URL tài nguyên
 * @param {string} cType  MIME/loại tài nguyên
 * @param {string} cContent nội dung (dùng để đoán extension ảnh base64)
 */
export const resolveURLToPath = (cUrl, cType, cContent) => {
  let filepath;
  let filename;
  let isDataURI;
  const foundIndex = cUrl.search(/:\/\//);

  if (foundIndex === -1 || foundIndex >= 10) {
    isDataURI = true;
    console.log('[DEVTOOL]', 'Data URI Detected!!!!!');
    if (cUrl.indexOf('data:') === 0) {
      const dataURIInfo = cUrl
        .split(';')[0]
        .split(',')[0]
        .substring(0, 30)
        .replace(/[^A-Za-z0-9]/g, '.');
      filename = dataURIInfo + '.' + Math.random().toString(16).substring(2) + '.txt';
    } else {
      filename = 'data.' + Math.random().toString(16).substring(2) + '.txt';
    }
    filepath = '_DataURI/' + filename;
  } else {
    isDataURI = false;
    if (cUrl.split('://')[0].includes('http')) {
      filepath = cUrl.split('://')[1].split('?')[0];
    } else {
      filepath = cUrl.replace('://', '---').split('?')[0];
    }
    if (filepath.charAt(filepath.length - 1) === '/') {
      filepath = filepath + 'index.html';
    }
    filename = filepath.substring(filepath.lastIndexOf('/') + 1);
  }

  filename = filename.split(';')[0];
  filepath = filepath.substring(0, filepath.lastIndexOf('/') + 1) + filename;

  const noExtension = filename.search(/\./) === -1;
  if (noExtension) {
    let haveExtension = null;
    if (cType && cContent) {
      if (cType.indexOf('image') !== -1) {
        if (cContent.charAt(0) === '/') {
          filepath += '.jpg';
          haveExtension = 'jpg';
        }
        if (cContent.charAt(0) === 'R') {
          filepath += '.gif';
          haveExtension = 'gif';
        }
        if (cContent.charAt(0) === 'i') {
          filepath += '.png';
          haveExtension = 'png';
        }
        if (cContent.charAt(0) === 'U') {
          filepath += '.webp';
          haveExtension = 'webp';
        }
      }
      if (cType.indexOf('stylesheet') !== -1 || cType.indexOf('css') !== -1) {
        filepath += '.css';
        haveExtension = 'css';
      }
      if (cType.indexOf('json') !== -1) {
        filepath += '.json';
        haveExtension = 'json';
      }
      if (cType.indexOf('javascript') !== -1) {
        filepath += '.js';
        haveExtension = 'js';
      }
      if (cType.indexOf('html') !== -1) {
        filepath += '.html';
        haveExtension = 'html';
      }
      if (!haveExtension) {
        filepath += '.html';
        haveExtension = 'html';
      }
    } else {
      filepath += '.html';
      haveExtension = 'html';
    }
    console.log(
      '[DEVTOOL]',
      'File without extension: ',
      filename,
      'Will process as: ',
      filename + '.' + haveExtension,
      filepath
    );
    filename = filename + '.' + haveExtension;
  }

  // Loại bỏ ký tự không hợp lệ trên đường dẫn
  filepath = filepath
    .replace(/:|\\|=|\*|\.$|"|'|\?|~|\||<|>/g, '')
    .replace(/\/\//g, '/')
    .replace(/(\s|\.)\//g, '/')
    .replace(/\/(\s|\.)/g, '/');

  filename = filename.replace(/:|\\|=|\*|\.$|"|'|\?|~|\||<|>/g, '');

  // Giải mã URI
  if (filepath.indexOf('%') !== -1) {
    try {
      filepath = decodeURIComponent(filepath);
      filename = decodeURIComponent(filename);
    } catch (err) {
      console.log('[DEVTOOL]', err);
    }
  }

  while (filepath.includes('//')) {
    filepath = filepath.replace('//', '/');
  }

  if (filepath.charAt(0) === '/') {
    filepath = filepath.slice(1);
  }

  return {
    path: sanitizePath(filepath) || sanitizeSegment(filename || 'file'),
    name: sanitizeSegment(filename) || 'file',
    dataURI: isDataURI && cUrl,
  };
};

