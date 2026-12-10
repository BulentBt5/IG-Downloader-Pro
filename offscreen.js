// offscreen.js
// MV3 Service Worker içinde URL.createObjectURL bulunmadığı için medyaları
// fetch -> Blob -> blob: URL'ye dönüştürür. Bu sayede IDM gibi harici indirme
// yöneticileri Chrome indirmesini devralıp iptal edemez.

const activeBlobTimers = new Map();
const BLOB_SAFETY_TTL_MS = 10 * 60 * 1000; // 10 dk güvenlik zaman aşımı
let keepAliveInterval = null;

function startKeepAliveHeartbeat() {
  if (keepAliveInterval) return;
  keepAliveInterval = setInterval(() => {
    try {
      chrome.runtime.sendMessage({ action: 'OFFSCREEN_KEEPALIVE_PING' }, () => {
        void chrome.runtime.lastError;
      });
    } catch (_) {}
  }, 20000); // Her 20 sn'de bir Service Worker'ı canlı tut (30 sn MV3 uyku sınırının altında)
}

function stopKeepAliveHeartbeat() {
  if (keepAliveInterval) {
    clearInterval(keepAliveInterval);
    keepAliveInterval = null;
  }
}

function revokeBlobSafe(blobUrl) {
  if (!blobUrl) return;
  const timer = activeBlobTimers.get(blobUrl);
  if (timer) {
    clearTimeout(timer);
    activeBlobTimers.delete(blobUrl);
  }
  try {
    URL.revokeObjectURL(blobUrl);
  } catch (_) {}
}

function mapHttpError(status) {
  if (status === 403) return 'SERVER_FORBIDDEN';
  if (status === 401) return 'SERVER_UNAUTHORIZED';
  if (status === 404 || status === 410) return 'SERVER_BAD_CONTENT';
  if (status >= 500) return 'SERVER_FAILED';
  return `HTTP_${status}`;
}

function isInvalidHtmlMime(contentType) {
  if (!contentType || typeof contentType !== 'string') return false;
  const m = contentType.toLowerCase().split(';')[0].trim();
  return (
    m === 'text/html' ||
    m === 'application/json' ||
    m === 'text/plain' ||
    m === 'application/xhtml+xml'
  );
}

async function fetchToBlobUrl(url) {
  const controller = new AbortController();
  const fetchTimer = setTimeout(() => controller.abort(), 60000);
  try {
    const res = await fetch(url, { credentials: 'include', signal: controller.signal });
    if (!res.ok) {
      return {
        success: false,
        error: mapHttpError(res.status),
        retryable: true,
        canFallback: false
      };
    }

    const contentType = res.headers.get('content-type') || '';
    if (isInvalidHtmlMime(contentType)) {
      return {
        success: false,
        error: 'SERVER_RETURNED_HTML',
        retryable: true,
        canFallback: false
      };
    }

    const blob = await res.blob();
    if (!blob || blob.size === 0) {
      return {
        success: false,
        error: 'SERVER_BAD_CONTENT',
        retryable: true,
        canFallback: false
      };
    }

    const mime = blob.type || contentType;
    if (isInvalidHtmlMime(mime)) {
      return {
        success: false,
        error: 'SERVER_RETURNED_HTML',
        retryable: true,
        canFallback: false
      };
    }

    const blobUrl = URL.createObjectURL(blob);
    const timer = setTimeout(() => {
      revokeBlobSafe(blobUrl);
    }, BLOB_SAFETY_TTL_MS);
    activeBlobTimers.set(blobUrl, timer);

    return {
      success: true,
      blobUrl,
      mime,
      size: blob.size
    };
  } catch (err) {
    const isTimeout = err && err.name === 'AbortError';
    const msg = String(err && err.message ? err.message : err || 'NETWORK_FAILED');
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    return {
      success: false,
      error: isTimeout ? 'NETWORK_TIMEOUT' : (isOffline ? 'NETWORK_DISCONNECTED' : msg),
      retryable: true,
      canFallback: !isOffline && !isTimeout
    };
  } finally {
    clearTimeout(fetchTimer);
  }
}

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (!request || request.target !== 'offscreen') return;

  if (request.action === 'FETCH_TO_BLOB_URL') {
    fetchToBlobUrl(request.url).then(sendResponse);
    return true;
  }

  if (request.action === 'REVOKE_BLOB_URL') {
    revokeBlobSafe(request.blobUrl);
    sendResponse({ success: true });
    return false;
  }

  if (request.action === 'START_KEEPALIVE') {
    startKeepAliveHeartbeat();
    sendResponse({ ok: true });
    return false;
  }

  if (request.action === 'STOP_KEEPALIVE') {
    stopKeepAliveHeartbeat();
    sendResponse({ ok: true });
    return false;
  }
});
