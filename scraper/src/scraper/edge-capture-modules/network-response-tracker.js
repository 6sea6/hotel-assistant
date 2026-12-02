const { shouldInspectNetworkResponse } = require('../api-replay');
const { isRoomListNetworkResponse } = require('./network-response-classifier');
const { readEdgeResponseBodyWithRetry } = require('./response-body-reader');

const ROOM_RESPONSE_PREFETCH_TIMEOUT_MS = 2500;
const ROOM_RESPONSE_PREFETCH_MAX_ATTEMPTS = 2;
const DOCUMENT_EVENTS = new Set([
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished'
]);

function createEdgeNetworkResponseTracker({
  connection = null,
  sessionId = '',
  signal = null
} = {}) {
  const requestMeta = new Map();
  const roomRequestMeta = new Map();
  const trackedUrls = new Set();
  const finishedRequestIds = new Set();
  let navigation = null;
  let earlyEvents = [];
  let removeListener = null;

  const prefetchRoomResponseBody = (requestId, meta) => {
    if (!requestId || !meta || meta.bodyReadPromise || !connection) {
      return;
    }
    if (!isRoomListNetworkResponse(meta.url)) {
      return;
    }

    meta.bodyReadPromise = readEdgeResponseBodyWithRetry({
      connection,
      sessionId,
      requestId,
      isRoomResponse: true,
      timeoutMs: ROOM_RESPONSE_PREFETCH_TIMEOUT_MS,
      maxAttempts: ROOM_RESPONSE_PREFETCH_MAX_ATTEMPTS,
      signal
    })
      .then((result) => {
        meta.cachedBodyResult = result;
        if (result && result.body) {
          meta.cachedBody = result.body;
        } else if (result && result.error) {
          meta.cachedBodyError = result.error.message || String(result.error);
        }
        return result;
      })
      .catch((error) => {
        const result = {
          body: '',
          retryCount: 0,
          timeoutCount: 0,
          elapsedMs: 0,
          error
        };
        meta.cachedBodyResult = result;
        meta.cachedBodyError = error && error.message ? error.message : String(error);
        return result;
      });
  };

  const handleResponseReceived = (message = {}) => {
    if (message.sessionId !== sessionId || message.method !== 'Network.responseReceived') {
      return;
    }

    const params = message.params || {};
    const response = params.response || {};
    const requestId = params.requestId;
    const responseUrl = response.url;
    if (!requestId || !responseUrl) {
      return;
    }
    if (!shouldInspectNetworkResponse(responseUrl, response.mimeType)) {
      return;
    }

    const nextMeta = { url: responseUrl, mimeType: response.mimeType, status: response.status };
    trackedUrls.add(responseUrl);
    requestMeta.set(requestId, nextMeta);
    if (isRoomListNetworkResponse(responseUrl)) {
      roomRequestMeta.set(requestId, nextMeta);
      if (finishedRequestIds.has(requestId)) {
        prefetchRoomResponseBody(requestId, nextMeta);
      }
    }
  };

  const handleLoadingFinished = (message = {}) => {
    if (message.sessionId !== sessionId || message.method !== 'Network.loadingFinished') {
      return;
    }

    const requestId = message.params && message.params.requestId;
    if (!requestId) {
      return;
    }
    finishedRequestIds.add(requestId);
    const meta = requestMeta.get(requestId);
    if (meta) {
      prefetchRoomResponseBody(requestId, meta);
    }
  };

  const processDocumentEvent = (message) => {
    const { requestId, loaderId, frameId } = message.params || {};
    if (message.method === 'Network.loadingFinished') {
      // The completion event carries only the request ID.
      if (requestMeta.has(requestId)) handleLoadingFinished(message);
      return;
    }
    if (loaderId !== navigation.loaderId || (frameId && frameId !== navigation.frameId)) return;
    if (message.method === 'Network.requestWillBeSent') {
      const { request } = message.params;
      if (requestId && isRoomListNetworkResponse(request?.url || '')) {
        const meta = { url: request.url, mimeType: '', pending: true };
        requestMeta.set(requestId, meta);
        roomRequestMeta.set(requestId, meta);
        trackedUrls.add(request.url);
      }
      return;
    }
    handleResponseReceived(message);
  };

  const handleNetworkEvent = (message = {}) => {
    if (message.sessionId !== sessionId || !DOCUMENT_EVENTS.has(message.method)) return;
    if (navigation) processDocumentEvent(message);
    else earlyEvents.push(message);
  };

  const bindNavigation = ({ loaderId, frameId, errorText } = {}) => {
    if (!loaderId || !frameId || errorText) {
      throw new Error('无法确认本次酒店导航的主文档，已保留原有报价。');
    }
    navigation = { loaderId, frameId };
    // CDP may deliver the new document's requests before resolving Page.navigate.
    for (const message of earlyEvents) processDocumentEvent(message);
    earlyEvents = [];
  };

  const assertCurrentFrame = (frame) => {
    if (
      !navigation ||
      frame?.id !== navigation.frameId ||
      frame?.loaderId !== navigation.loaderId
    ) {
      throw new Error('采集期间酒店主文档发生变化，已保留原有报价。');
    }
  };

  const attach = () => {
    if (removeListener) {
      return removeListener;
    }
    if (!connection || typeof connection.addListener !== 'function') {
      removeListener = () => {};
      return removeListener;
    }
    removeListener = connection.addListener(handleNetworkEvent);
    return removeListener;
  };

  const detach = () => {
    if (typeof removeListener === 'function') {
      removeListener();
    }
    removeListener = null;
  };

  return {
    requestMeta,
    roomRequestMeta,
    trackedUrls,
    bindNavigation,
    assertCurrentFrame,
    handleResponseReceived: handleNetworkEvent,
    handleLoadingFinished: handleNetworkEvent,
    handleNetworkEvent,
    attach,
    detach,
    getTrackedUrlCount() {
      return trackedUrls.size;
    },
    getRoomTrackedUrlCount() {
      return roomRequestMeta.size;
    },
    getTrackedUrls() {
      return [...trackedUrls];
    },
    getPendingBodyReadPromises() {
      return [...requestMeta.values()].map((meta) => meta && meta.bodyReadPromise).filter(Boolean);
    },
    waitForPendingBodyReads() {
      return Promise.allSettled(this.getPendingBodyReadPromises());
    }
  };
}

module.exports = {
  createEdgeNetworkResponseTracker
};
