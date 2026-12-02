const test = require('node:test');
const assert = require('node:assert/strict');

const { acquireEdgeTarget } = require('../src/scraper/edge-capture-modules/edge-target-session');

function createPerf() {
  return {
    phase() {
      return {
        end() {},
        error() {}
      };
    }
  };
}

test('detail navigation preserves and checks the requested hotel, stay and offer', () => {
  const { buildDesktopUrl } = require('../src/ctrip-url');
  const { assertCapturedDetailUrl } = require('../src/scraper/edge-capture-modules/target-reuse');
  const card =
    'https://hotels.ctrip.com/hotels/12345.html?checkin=2026-12-10&checkout=2026-12-12&adult=3&crn=2&roomQuantity=2&detailFilters=family&curr=CNY&barcurr=CNY';
  const detail = buildDesktopUrl(card);
  assert.equal(new URL(detail).searchParams.get('detailFilters'), 'family');
  assert.equal(new URL(detail).searchParams.get('crn'), '2');
  assert.equal(new URL(detail).searchParams.get('barcurr'), 'CNY');
  assert.doesNotThrow(() => assertCapturedDetailUrl(card, detail));
  for (const other of [
    detail.replace('hotels.ctrip.com', 'example.org'),
    detail.replace('/hotels/detail/', '/hotels/list'),
    detail.replace('/hotels/detail/', '/hotels/56789.html'),
    detail + '&hotelid=56789'
  ]) {
    assert.throws(() => assertCapturedDetailUrl(other, detail), { code: 'DETAIL_QUERY_MISMATCH' });
  }
  for (const [key, value] of [
    ['hotelId', '56789'],
    ['checkOut', '2026-12-13'],
    ['adult', '2'],
    ['crn', '1'],
    ['roomQuantity', '1'],
    ['detailFilters', ''],
    ['curr', 'USD']
  ]) {
    const other = new URL(detail);
    other.searchParams.set(key, value);
    assert.throws(() => assertCapturedDetailUrl(other.href, detail), {
      code: 'DETAIL_QUERY_MISMATCH'
    });
  }
});

test(
  'an unavailable signal is returned only after the final detail snapshot is verified',
  {
    skip: process.platform !== 'win32'
  },
  async (t) => {
    const url = 'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&crn=2';
    const session = require('../src/scraper/edge-capture-modules/edge-target-session');
    const target = require('../src/scraper/edge-capture-modules/edge-target-capture');
    const dom = require('../src/scraper/edge-capture-modules/edge-dom-extract');
    const modulePath = require.resolve('../src/scraper/edge-capture-modules/network-capture');
    const saved = require.cache[modulePath];
    t.after(() => {
      if (saved) require.cache[modulePath] = saved;
      else delete require.cache[modulePath];
    });
    let finalLoader, snapshot;
    const connection = {
      async send(method) {
        if (method === 'Page.getFrameTree')
          return { frameTree: { frame: { id: 'main', loaderId: finalLoader } } };
        if (method === 'Runtime.evaluate') {
          if (snapshot instanceof Error) throw snapshot;
          return { result: { value: snapshot } };
        }
        return {};
      }
    };
    t.mock.method(session, 'getEdgeWebSocket', () => ({}));
    t.mock.method(session, 'connectEdgeDebugger', async () => ({ connection }));
    t.mock.method(session, 'acquireEdgeTarget', async () => ({ sessionId: 'fixture' }));
    t.mock.method(session, 'cleanupEdgeTargetSession', async () => {});
    t.mock.method(target, 'runEdgeTargetCapture', async ({ networkTracker }) => {
      networkTracker.bindNavigation({ frameId: 'main', loaderId: 'initial' });
      return {};
    });
    t.mock.method(dom, 'extractEdgeDomRoomCandidates', async () => ({
      bookingUnavailable: true,
      bookingUnavailableReason: '已售罄'
    }));
    delete require.cache[modulePath];
    const { captureRoomCandidatesWithEdge } = require(modulePath);
    for ([snapshot, finalLoader] of [
      [{ url, html: '' }, 'initial'],
      [{ url, html: '' }, 'reloaded'],
      [{ url: url.replace('crn=2', 'crn=1'), html: '' }, 'initial'],
      [new Error('页面已切换'), 'initial']
    ]) {
      const result = await captureRoomCandidatesWithEdge(url, {}, { debuggerUrl: 'ws://fixture' });
      const verified = snapshot.url === url && finalLoader === 'initial';
      assert.equal(result.bookingUnavailable, verified, result.error);
      if (!verified) assert.equal(result.bookingUnavailableReason, '');
    }
  }
);

test(
  'a room-settle timeout checks the current page once for a late login or challenge',
  {
    skip: process.platform !== 'win32'
  },
  async (t) => {
    const session = require('../src/scraper/edge-capture-modules/edge-target-session');
    const { CtripAccessController } = require('../src/ctrip-access-controller');
    const modulePath = require.resolve('../src/scraper/edge-capture-modules/network-capture');
    const saved = require.cache[modulePath];
    t.after(() => {
      if (saved) require.cache[modulePath] = saved;
      else delete require.cache[modulePath];
    });
    const url = 'https://hotels.ctrip.com/hotels/detail/?hotelId=480053';
    const timeout = new Error(
      'Error: Room settle timeout: content or loading state did not stabilize'
    );
    let lateText, timedOut, checks, navigations;
    const connection = {
      addListener: () => () => {},
      async send(method, { expression } = {}) {
        if (method === 'Page.navigate') {
          navigations += 1;
          return { frameId: 'main', loaderId: 'current' };
        }
        if (method !== 'Runtime.evaluate') return {};
        if (expression.includes('const initialExpandFastPathCount = clickStats.clickedCount')) {
          timedOut = true;
          throw timeout;
        }
        if (expression.includes('const snippets = []')) {
          checks += 1;
          return { result: { value: JSON.stringify({ bodyText: timedOut ? lateText : '' }) } };
        }
        return { result: { value: expression === 'location.href' ? url : true } };
      }
    };
    t.mock.method(session, 'connectEdgeDebugger', async () => ({ connection }));
    t.mock.method(session, 'acquireEdgeTarget', async () => ({ sessionId: 'fixture' }));
    t.mock.method(session, 'cleanupEdgeTargetSession', async () => {});
    delete require.cache[modulePath];
    const { captureRoomCandidatesWithEdge } = require(modulePath);
    for (const [text, kind] of [
      ['登录看低价', 'login_required'],
      ['请完成安全验证', 'risk_control'],
      ['正在加载房型', null]
    ]) {
      lateText = text;
      timedOut = false;
      checks = navigations = 0;
      const accessController = new CtripAccessController();
      const attempt = captureRoomCandidatesWithEdge(
        url,
        {},
        { debuggerUrl: 'ws://fixture' },
        { accessController }
      );
      if (kind) await assert.rejects(attempt, (error) => error.accessIssue?.kind === kind);
      else assert.equal((await attempt).error, timeout.message);
      assert.equal(checks, 2);
      assert.equal(navigations, 1);
    }
  }
);

test('edge capture attaches to its persistent batch worker target', async () => {
  const calls = [];
  const connection = {
    async send(method, params = {}) {
      calls.push({ method, params });
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            { targetId: 'worker-1', type: 'page', url: 'about:blank' },
            { targetId: 'worker-2', type: 'page', url: 'about:blank' }
          ]
        };
      }
      if (method === 'Target.attachToTarget') {
        return { sessionId: 'session-worker-2' };
      }
      if (method === 'Target.createTarget') {
        throw new Error('persistent worker target should be reused');
      }
      return {};
    }
  };

  const result = await acquireEdgeTarget({
    connection,
    url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=2',
    captureMethod: 'html_then_edge_cdp',
    preferredTargetId: 'worker-2',
    perf: createPerf()
  });

  assert.equal(result.targetId, 'worker-2');
  assert.equal(result.sessionId, 'session-worker-2');
  assert.equal(result.targetMode, 'reused-worker');
  assert.equal(result.shouldCloseTarget, false);
  assert.equal(
    calls.some((call) => call.method === 'Target.createTarget'),
    false
  );
});

function options(connection, extra = {}) {
  return {
    connection,
    url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=2',
    captureMethod: 'html_then_edge_cdp',
    perf: createPerf(),
    ...extra
  };
}

test('failed target discovery does not create or attach speculative tabs', async () => {
  const calls = [];
  const connection = {
    async send(method) {
      calls.push(method);
      throw Object.assign(new Error('CDP timed out'), { code: 'CDP_TIMEOUT' });
    }
  };
  await assert.rejects(acquireEdgeTarget(options(connection)), /timed out/);
  assert.deepEqual(calls, ['Target.getTargets']);
});

test('hidden target timeout is not retried as another create operation', async () => {
  const calls = [];
  const connection = {
    async send(method) {
      calls.push(method);
      if (method === 'Target.getTargets') return { targetInfos: [] };
      throw new Error('CDP timed out');
    }
  };
  await assert.rejects(acquireEdgeTarget(options(connection)), /timed out/);
  assert.deepEqual(calls, ['Target.getTargets', 'Target.createTarget']);
});

test('unsupported hidden target parameter falls back once and attaches', async () => {
  let creates = 0;
  const connection = {
    async send(method) {
      if (method === 'Target.getTargets') return { targetInfos: [] };
      if (method === 'Target.createTarget') {
        if (++creates === 1) throw new Error('Invalid parameters: hidden');
        return { targetId: 'owned' };
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'session' };
      return {};
    }
  };
  const result = await acquireEdgeTarget(options(connection));
  assert.equal(creates, 2);
  assert.equal(result.shouldCloseTarget, true);
});

test('attach failure releases newly created tab but never closes reused user tab', async () => {
  for (const reuse of [false, true]) {
    const closed = [];
    const connection = {
      async send(method, params) {
        if (method === 'Target.getTargets')
          return {
            targetInfos: reuse ? [{ type: 'page', targetId: 'user', url: 'about:blank' }] : []
          };
        if (method === 'Target.createTarget') return { targetId: 'owned' };
        if (method === 'Target.attachToTarget') throw new Error('Attach failed');
        if (method === 'Target.closeTarget') closed.push(params.targetId);
        return {};
      }
    };
    await assert.rejects(acquireEdgeTarget(options(connection)), /Attach failed/);
    assert.deepEqual(closed, reuse ? [] : ['owned']);
  }
});

test('cancellation after creation cleans up without attaching or retrying', async () => {
  const controller = new AbortController();
  const calls = [];
  const connection = {
    async send(method) {
      calls.push(method);
      if (method === 'Target.getTargets') return { targetInfos: [] };
      if (method === 'Target.createTarget') {
        controller.abort();
        return { targetId: 'owned' };
      }
      return {};
    }
  };
  await assert.rejects(acquireEdgeTarget(options(connection, { signal: controller.signal })), {
    name: 'AbortError'
  });
  assert.deepEqual(calls, ['Target.getTargets', 'Target.createTarget', 'Target.closeTarget']);
});

test('debugger connection failure does not relaunch an existing browser', async () => {
  const dependencyPath = require.resolve('../src/scraper/cdp-utils');
  const modulePath = require.resolve('../src/scraper/edge-capture-modules/edge-target-session');
  const savedDependency = require.cache[dependencyPath];
  const savedModule = require.cache[modulePath];
  let launched = 0;
  require.cache[dependencyPath] = {
    ...savedDependency,
    exports: {
      ...savedDependency.exports,
      waitForDebuggerEndpoint: async () => 'ws://existing',
      connectToDebugger: async () => {
        throw new Error('WebSocket disconnected');
      },
      launchManagedEdgeSession: async () => {
        launched += 1;
        throw new Error('Unexpected launch');
      }
    }
  };
  delete require.cache[modulePath];
  try {
    const { connectEdgeDebugger } = require(modulePath);
    await assert.rejects(
      connectEdgeDebugger({
        edgeSessionOptions: { debuggingPort: 9222 },
        edgeExecutable: 'edge',
        perf: { ...createPerf(), runPhase: async (_name, _fields, action) => action() }
      }),
      /WebSocket disconnected/
    );
    assert.equal(launched, 0);
  } finally {
    require.cache[dependencyPath] = savedDependency;
    require.cache[modulePath] = savedModule;
  }
});

test('failed connection releases the browser launched before ownership reached the caller', async () => {
  const dependencyPath = require.resolve('../src/scraper/cdp-utils');
  const processPath = require.resolve('../src/scraper/process-utils');
  const modulePath = require.resolve('../src/scraper/edge-capture-modules/edge-target-session');
  const saved = [dependencyPath, processPath, modulePath].map((key) => [key, require.cache[key]]);
  const killed = [];
  require.cache[dependencyPath] = {
    ...require.cache[dependencyPath],
    exports: {
      ...require.cache[dependencyPath].exports,
      launchManagedEdgeSession: async () => ({
        browser: { pid: 4242 },
        debuggerUrl: 'ws://new',
        userDataDir: '',
        shouldCleanupUserDataDir: false
      }),
      connectToDebugger: async () => {
        throw new Error('Connect failed');
      }
    }
  };
  require.cache[processPath] = {
    ...require.cache[processPath],
    exports: {
      ...require.cache[processPath].exports,
      killProcessTree: (pid) => killed.push(pid),
      killBrowserProcessesByCommandLine: () => {}
    }
  };
  delete require.cache[modulePath];
  try {
    const { connectEdgeDebugger } = require(modulePath);
    await assert.rejects(
      connectEdgeDebugger({
        edgeExecutable: 'edge',
        edgeSessionOptions: {},
        perf: { ...createPerf(), runPhase: async (_name, _fields, action) => action() }
      }),
      /Connect failed/
    );
    assert.deepEqual(killed, [4242]);
  } finally {
    for (const [key, value] of saved) require.cache[key] = value;
  }
});
