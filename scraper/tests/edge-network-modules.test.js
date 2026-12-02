const assert = require('assert');
const test = require('node:test');

const {
  isRoomListNetworkResponse,
  buildEdgeResponseReadPlan,
  getEdgeNetworkWaitOptions
} = require('../src/scraper/edge-capture-modules/network-response-classifier');
const {
  decodeEdgeResponseBody,
  readEdgeResponseBodyWithRetry,
  withTimeout
} = require('../src/scraper/edge-capture-modules/response-body-reader');
const {
  buildResponseEntryDiagnostics,
  parseEdgeNetworkResponses
} = require('../src/scraper/edge-capture-modules/response-parser');
const {
  buildEdgeDomExtractExpression,
  buildLightweightEdgeDomExtractExpression
} = require('../src/scraper/edge-capture-modules/dom-extract-browser-script');
const {
  isEdgeDebugLoggingEnabled,
  logEdgeDebug
} = require('../src/scraper/edge-capture-modules/debug');
const {
  detectCtripLoginPromptFromText
} = require('../src/scraper/edge-capture-modules/login-detection');

test('network response classifier detects Ctrip room list API URLs', () => {
  assert.equal(
    isRoomListNetworkResponse('https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList'),
    true
  );
  assert.equal(isRoomListNetworkResponse('https://example.test/api/hotelRoomPriceInfo'), true);
  assert.equal(isRoomListNetworkResponse('https://example.test/log.json'), false);
});

test('network response classifier prioritizes latest room responses before other entries', () => {
  const entries = [
    ['room-old', { url: 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList' }],
    ['analytics', { url: 'https://example.test/log.json' }],
    ['room-new', { url: 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList' }],
    ['room-pop', { url: 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomPopInfo' }]
  ];

  assert.deepEqual(
    buildEdgeResponseReadPlan(entries).map(([requestId]) => requestId),
    ['room-new', 'room-old', 'room-pop', 'analytics']
  );
});

test('network wait uses short confirmation once a room response body is readable', () => {
  const roomMeta = {
    url: 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList',
    cachedBody: '{"rooms":[{"name":"标准大床房"}]}'
  };
  const requestMeta = new Map([['room', roomMeta]]);
  const roomRequestMeta = new Map([['room', roomMeta]]);

  const options = getEdgeNetworkWaitOptions(roomRequestMeta, requestMeta, {
    readableRoomResponseCount: 1
  });

  assert.equal(options.waitMode, 'readable_room_response');
  assert.equal(options.stableMs, 120);
  assert.equal(options.intervalMs, 60);
  assert.equal(options.maxWaitMs, 1500);
});

test('response body reader decodes base64 bodies and tracks timeout retry stats', async () => {
  assert.equal(
    decodeEdgeResponseBody({
      body: Buffer.from('{"rooms":[]}', 'utf8').toString('base64'),
      base64Encoded: true
    }),
    '{"rooms":[]}'
  );

  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 5),
    (error) => error && error.code === 'EDGE_RESPONSE_BODY_TIMEOUT'
  );

  let attemptCount = 0;
  const result = await readEdgeResponseBodyWithRetry({
    connection: {
      send: async () => {
        attemptCount += 1;
        if (attemptCount === 1) {
          return new Promise(() => {});
        }
        return { body: '{"ok":true}', base64Encoded: false };
      }
    },
    sessionId: 'session-1',
    requestId: 'request-1',
    isRoomResponse: true,
    timeoutMs: 5,
    maxAttempts: 2
  });

  assert.equal(result.body, '{"ok":true}');
  assert.equal(result.retryCount, 1);
  assert.equal(result.timeoutCount, 1);
  assert.equal(result.error, null);
});

test('response parser diagnostics counts room, non-room, duplicate, and unique URLs', () => {
  const diagnostics = buildResponseEntryDiagnostics([
    ['room-a', { url: 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList' }],
    ['room-b', { url: 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList' }],
    ['other', { url: 'https://example.test/log.json' }]
  ]);

  assert.equal(diagnostics.responseParseEntryCount, 3);
  assert.equal(diagnostics.roomResponseEntryCount, 2);
  assert.equal(diagnostics.nonRoomResponseEntryCount, 1);
  assert.equal(diagnostics.uniqueResponseUrlCount, 2);
  assert.equal(diagnostics.duplicateResponseUrlCount, 1);
});

test('response parser applies a global body read budget before non-room responses', async () => {
  const requestMeta = new Map([
    [
      'room',
      {
        url: 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList',
        cachedBody: JSON.stringify({ data: { hotelRoomList: [] } })
      }
    ],
    [
      'analytics',
      {
        url: 'https://example.test/log.json'
      }
    ]
  ]);
  const connection = {
    send: async () => {
      throw new Error('non-room body should not be read after budget is exhausted');
    }
  };
  const roomBlocks = [];
  const spiderErrorCodes = new Set();

  const stats = await parseEdgeNetworkResponses({
    connection,
    sessionId: 'session-1',
    requestMeta,
    template: {},
    roomBlocks,
    spiderErrorCodes,
    responseBodyReadBudgetMs: 0
  });

  assert.equal(stats.roomResponseBodyReadCount, 1);
  assert.equal(stats.nonRoomResponseBodyReadCount, 0);
  assert.equal(stats.responseBodyReadBudgetSkippedCount, 1);
  assert.equal(stats.responseParseStoppedReason, 'response_body_read_budget');
});

test('final parsing skips ancillary bodies only while the verified room inventory still applies', async () => {
  const inventory = {
    roomCount: 1,
    roomList: [{ key: '1', subRoomList: [{ skey: '1' }] }],
    physicRoomMap: { 1: { id: 1, name: '标准双床房', bedInfo: { title: '2张单人床' } } },
    saleRoomMap: { 1: { id: 1, averagePrice: 358, guestCount: 2 } }
  };
  const roomUrl = 'https://m.ctrip.com/restapi/soa2/1/getHotelRoomList';
  const noticeUrl = 'https://telemetry.example.test/notifications/1';
  for (const scenario of [
    'complete',
    'dom-incomplete',
    'template-changed',
    'new-page',
    'unread',
    'access'
  ]) {
    const cache = (data) => ({
      url: roomUrl,
      status: 200,
      cachedBodyResult: { body: JSON.stringify({ data }) }
    });
    const requestMeta = new Map([['room', cache(inventory)]]);
    const read = [];
    const context = {
      requestMeta,
      template: { room_count: 2, room_type: '双床房' },
      roomBlocks: [],
      processedRequestIds: new Set(),
      spiderErrorCodes: new Set(),
      sessionId: 'fixture',
      connection: {
        async send(_method, { requestId }) {
          read.push(requestId);
          if (requestId === 'pending') return { body: '' };
          return {
            body: JSON.stringify({
              data:
                scenario === 'access' && requestId === 'business'
                  ? { htlSpiderActionErrorCode: 203 }
                  : {}
            })
          };
        }
      }
    };
    const previousPageCoverage = await parseEdgeNetworkResponses({ ...context, incremental: true });
    assert.ok(previousPageCoverage.captureComplete && previousPageCoverage.fastPathComplete);
    if (scenario === 'dom-incomplete') previousPageCoverage.captureComplete = false;
    if (scenario === 'template-changed') context.template = { room_count: 3 };
    if (scenario === 'new-page') requestMeta.set('late', cache({ ...inventory, hasMore: true }));
    if (scenario === 'unread') requestMeta.set('pending', { url: roomUrl, status: 200 });
    requestMeta.set('notice', { url: noticeUrl, mimeType: 'application/json', status: 200 });
    // Even if the previous room/DOM totals agree, these bodies can carry useful
    // fallback data or an access decision. HTTP failures must remain observable.
    requestMeta.set('business', {
      url: 'https://m.ctrip.com/restapi/soa2/1/getDetail',
      status: 200
    });
    requestMeta.set('unknown', { url: 'https://example.test/product-data', status: 200 });
    requestMeta.set('failed', { url: noticeUrl, status: 403 });
    const result = await parseEdgeNetworkResponses({ ...context, previousPageCoverage });
    const skipNotice = scenario === 'complete' || scenario === 'access';
    assert.equal(read.includes('notice'), !skipNotice, scenario);
    assert.equal(result.skippedAncillaryResponseCount, Number(skipNotice), scenario);
    for (const id of ['business', 'unknown', 'failed'])
      assert.ok(read.includes(id), scenario + ': ' + id);
    if (scenario === 'access') assert.ok(context.spiderErrorCodes.has(203));
    if (['unread', 'new-page', 'access'].includes(scenario))
      assert.equal(result.targetComplete, false, scenario);
    if (scenario === 'complete') {
      assert.equal(result.fastPathComplete, true);
      assert.deepEqual(
        context.roomBlocks.map((room) => room.price),
        [358]
      );
    }
  }
});

test('login detection identifies Ctrip login prompts without matching normal room text', () => {
  assert.equal(detectCtripLoginPromptFromText('扫码登录 手机号登录 登录后查看低价').detected, true);
  assert.equal(
    detectCtripLoginPromptFromText('首页 立即登录 会员中心', { allowGenericLogin: false }).detected,
    false
  );
  assert.equal(
    detectCtripLoginPromptFromText('房型 登录看低价 每晚 ¥288', { allowGenericLogin: false })
      .detected,
    true
  );
  assert.equal(detectCtripLoginPromptFromText('武汉酒店 房型 每晚 ¥288').detected, false);
});

test('DOM extract script builders return room-oriented JavaScript strings', () => {
  const fullExpression = buildEdgeDomExtractExpression();
  const lightweightExpression = buildLightweightEdgeDomExtractExpression();

  assert.equal(typeof fullExpression, 'string');
  assert.equal(typeof lightweightExpression, 'string');
  assert.match(fullExpression, /大床房/);
  assert.doesNotMatch(fullExpression, /\.click\(|MouseEvent|Escape/);
  assert.match(lightweightExpression, /大床房/);
  assert.match(lightweightExpression, /JSON\.stringify/);
});

test('edge debug logging is silent by default and opt-in through debug env', () => {
  const previousEnv = {
    HOTEL_DEBUG_EDGE_CAPTURE: process.env.HOTEL_DEBUG_EDGE_CAPTURE,
    HOTEL_DEBUG_EDGE_CAPTURE_DIR: process.env.HOTEL_DEBUG_EDGE_CAPTURE_DIR
  };
  const originalLog = console.log;
  const logs = [];
  console.log = (...args) => logs.push(args.join(' '));

  try {
    delete process.env.HOTEL_DEBUG_EDGE_CAPTURE;
    delete process.env.HOTEL_DEBUG_EDGE_CAPTURE_DIR;
    assert.equal(isEdgeDebugLoggingEnabled(), false);
    logEdgeDebug('hidden');
    assert.deepEqual(logs, []);

    process.env.HOTEL_DEBUG_EDGE_CAPTURE = '1';
    assert.equal(isEdgeDebugLoggingEnabled(), true);
    logEdgeDebug('visible');
    assert.deepEqual(logs, ['visible']);
  } finally {
    console.log = originalLog;
    if (previousEnv.HOTEL_DEBUG_EDGE_CAPTURE === undefined) {
      delete process.env.HOTEL_DEBUG_EDGE_CAPTURE;
    } else {
      process.env.HOTEL_DEBUG_EDGE_CAPTURE = previousEnv.HOTEL_DEBUG_EDGE_CAPTURE;
    }
    if (previousEnv.HOTEL_DEBUG_EDGE_CAPTURE_DIR === undefined) {
      delete process.env.HOTEL_DEBUG_EDGE_CAPTURE_DIR;
    } else {
      process.env.HOTEL_DEBUG_EDGE_CAPTURE_DIR = previousEnv.HOTEL_DEBUG_EDGE_CAPTURE_DIR;
    }
  }
});
