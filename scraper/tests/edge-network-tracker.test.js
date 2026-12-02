const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createEdgeNetworkResponseTracker
} = require('../src/scraper/edge-capture-modules/network-response-tracker');

function createMockConnection() {
  const listeners = [];
  return {
    listeners,
    send: async () => ({
      body: JSON.stringify({ roomName: '标准大床房' }),
      base64Encoded: false
    }),
    addListener(listener) {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) {
          listeners.splice(index, 1);
        }
      };
    },
    emit(message) {
      for (const listener of [...listeners]) {
        listener(message);
      }
    }
  };
}

test('edge network response tracker records inspectable room responses for one session', () => {
  const connection = createMockConnection();
  const tracker = createEdgeNetworkResponseTracker({ connection, sessionId: 'session-1' });

  tracker.attach();
  tracker.bindNavigation({ frameId: 'main', loaderId: 'doc' });
  connection.emit({
    sessionId: 'session-1',
    method: 'Network.responseReceived',
    params: {
      requestId: 'room-1',
      frameId: 'main',
      loaderId: 'doc',
      response: {
        url: 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList',
        mimeType: 'application/json'
      }
    }
  });
  connection.emit({
    sessionId: 'session-2',
    method: 'Network.responseReceived',
    params: {
      requestId: 'other-session',
      frameId: 'main',
      loaderId: 'doc',
      response: {
        url: 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList',
        mimeType: 'application/json'
      }
    }
  });

  assert.equal(tracker.trackedUrls.size, 1);
  assert.equal(tracker.requestMeta.size, 1);
  assert.equal(tracker.roomRequestMeta.size, 1);
  assert.deepEqual(tracker.getTrackedUrls(), [
    'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList'
  ]);
  assert.equal(tracker.getRoomTrackedUrlCount(), 1);
});

test('edge network response tracker detaches its listener', () => {
  const connection = createMockConnection();
  const tracker = createEdgeNetworkResponseTracker({ connection, sessionId: 'session-1' });

  tracker.attach();
  tracker.bindNavigation({ frameId: 'main', loaderId: 'doc' });
  assert.equal(connection.listeners.length, 1);
  tracker.detach();
  assert.equal(connection.listeners.length, 0);

  connection.emit({
    sessionId: 'session-1',
    method: 'Network.responseReceived',
    params: {
      requestId: 'room-1',
      response: {
        url: 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList',
        mimeType: 'application/json'
      }
    }
  });

  assert.equal(tracker.trackedUrls.size, 0);
  assert.equal(tracker.roomRequestMeta.size, 0);
});

test('edge network response tracker prefetches room response body after loading finishes', async () => {
  const connection = createMockConnection();
  const tracker = createEdgeNetworkResponseTracker({ connection, sessionId: 'session-1' });

  tracker.attach();
  tracker.bindNavigation({ frameId: 'main', loaderId: 'doc' });
  connection.emit({
    sessionId: 'session-1',
    method: 'Network.responseReceived',
    params: {
      requestId: 'room-1',
      frameId: 'main',
      loaderId: 'doc',
      response: {
        url: 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList',
        mimeType: 'application/json'
      }
    }
  });
  connection.emit({
    sessionId: 'session-1',
    method: 'Network.loadingFinished',
    params: {
      requestId: 'room-1'
    }
  });

  const meta = tracker.requestMeta.get('room-1');
  assert.ok(meta.bodyReadPromise);
  const bodyResult = await meta.bodyReadPromise;

  assert.equal(bodyResult.body, JSON.stringify({ roomName: '标准大床房' }));
  assert.equal(meta.cachedBody, JSON.stringify({ roomName: '标准大床房' }));
});

test('reused tabs retain only the navigated document’s prices while access restrictions remain shared', async () => {
  const { attachCtripCdpGuard } = require('../src/scraper/ctrip-cdp-guard');
  const { CtripAccessController } = require('../src/ctrip-access-controller');
  const connection = createMockConnection();
  const controller = new CtripAccessController();
  const detachGuard = attachCtripCdpGuard(connection, 'worker', controller);
  const tracker = createEdgeNetworkResponseTracker({ connection, sessionId: 'worker' });
  tracker.attach();
  const url = 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList';
  const send = (method, params) => connection.emit({ sessionId: 'worker', method, params });
  const response = (requestId, loaderId, frameId = 'main', status = 200) =>
    send('Network.responseReceived', {
      requestId,
      loaderId,
      frameId,
      response: { url, mimeType: 'application/json', status }
    });
  send('Network.requestWillBeSent', {
    requestId: 'old',
    loaderId: 'A',
    frameId: 'main',
    request: { url }
  });
  response('old-early', 'A');
  response('new-early', 'B');
  send('Network.loadingFinished', { requestId: 'new-early' });
  assert.equal(tracker.requestMeta.size, 0);
  tracker.bindNavigation({ frameId: 'main', loaderId: 'B' });
  response('old', 'A', 'main', 403);
  response('unattributed', '');
  response('subframe', 'B', 'child');
  response('new-late', 'B');
  await tracker.waitForPendingBodyReads();
  assert.deepEqual([...tracker.roomRequestMeta.keys()], ['new-early', 'new-late']);
  assert.ok(tracker.requestMeta.get('new-early').cachedBody);
  assert.equal(controller.issue.kind, 'access_denied');
  assert.throws(() => controller.assertAllowed(), { code: 'CTRIP_ACCESS_PAUSED' });
  tracker.detach();
  detachGuard();
});

test('a denied response with an unwritable pause state does not throw out of the socket listener', async (t) => {
  const { attachCtripCdpGuard } = require('../src/scraper/ctrip-cdp-guard');
  const { CtripAccessController } = require('../src/ctrip-access-controller');
  const connection = createMockConnection();
  const controller = new CtripAccessController();
  controller.persist = () => {
    throw new Error('disk full');
  };
  t.after(attachCtripCdpGuard(connection, 'worker', controller));
  let delivered = 0;
  t.after(connection.addListener(() => delivered++));
  connection.emit({
    sessionId: 'worker',
    method: 'Network.responseReceived',
    params: {
      requestId: 'document',
      type: 'Document',
      response: { url: 'https://hotels.ctrip.com/', status: 403 }
    }
  });
  assert.equal(delivered, 1);
  await assert.rejects(connection.send('Page.navigate', {}, 'worker'), (error) => {
    assert.equal(error.code, 'CTRIP_ACCESS_PAUSED');
    assert.equal(error.accessIssue.kind, 'access_denied');
    assert.equal(error.accessIssue.stateSaveFailed, true);
    return true;
  });
});
