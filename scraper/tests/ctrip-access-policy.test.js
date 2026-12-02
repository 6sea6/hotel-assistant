const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  CtripAccessController,
  classifyAccessIssue,
  retryAfterMs,
  wait
} = require('../src/ctrip-access-controller');
const { TaskCaptureCache, captureKey } = require('../src/task-capture-cache');
const { TaskCheckpoint } = require('../src/task-checkpoint');
const { attachCtripCdpGuard } = require('../src/scraper/ctrip-cdp-guard');
const { isCompleteRoomPayload } = require('../src/scraper/room-response-completeness');

test('HTTP and business codes remain separate; no rooms is not an access issue', () => {
  assert.equal(classifyAccessIssue({ httpStatus: 203 }), null);
  assert.equal(classifyAccessIssue({ businessCode: 203 }).kind, 'risk_control');
  assert.equal(classifyAccessIssue({ httpStatus: 403 }).kind, 'access_denied');
  assert.equal(classifyAccessIssue({ httpStatus: 429 }).kind, 'rate_limited');
  assert.equal(classifyAccessIssue({ login: true }).kind, 'login_required');
  assert.equal(classifyAccessIssue({ businessCode: 0 }), null);
});

test('Retry-After honors seconds and HTTP date beyond local backoff cap', () => {
  const now = Date.parse('2026-09-29T00:00:00Z');
  assert.equal(retryAfterMs({ 'Retry-After': '120' }, now), 120000);
  assert.equal(retryAfterMs({ 'retry-after': 'Tue, 29 Sep 2026 00:02:00 GMT' }, now), 120000);
  assert.equal(retryAfterMs({ 'Retry-After': 'invalid' }, now), null);
  assert.ok(Number.isFinite(retryAfterMs({ 'Retry-After': '9'.repeat(400) }, now)));
  assert.equal(classifyAccessIssue({ httpStatus: 429, headers: {} }, now).resumeAt, now + 60000);
});

test('risk with visible prices persists across controller instances and requires two confirmations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-test-'));
  const statePath = path.join(dir, 'access.json');
  try {
    const controller = new CtripAccessController({ statePath });
    let count = 0;
    await assert.rejects(
      controller.run(async () => {
        count += 1;
        controller.report({ businessCode: 203 });
        return { price: 200 };
      }),
      { code: 'CTRIP_ACCESS_PAUSED' }
    );
    const restarted = new CtripAccessController({ statePath });
    await assert.rejects(
      restarted.run(() => {
        count += 1;
      }),
      { code: 'CTRIP_ACCESS_PAUSED' }
    );
    assert.equal(count, 1);
    assert.equal(restarted.confirmRecovery({ userConfirmed: false, pageVerified: true }), false);
    assert.equal(restarted.confirmRecovery({ userConfirmed: true, pageVerified: false }), false);
    assert.equal(restarted.confirmRecovery({ userConfirmed: true, pageVerified: true }), true);
    assert.equal(await restarted.run(async () => 'ok'), 'ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shared cooldown allows one recovery attempt, repeated limit becomes manual', async () => {
  let now = 0;
  const waits = [];
  const controller = new CtripAccessController({
    now: () => now,
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    }
  });
  let attempts = 0;
  await assert.rejects(
    controller.run(async () => {
      attempts += 1;
      controller.report({ httpStatus: 429, headers: { 'Retry-After': '120' } });
      controller.assertAllowed();
    }),
    { code: 'CTRIP_ACCESS_PAUSED' }
  );
  assert.equal(attempts, 2);
  assert.deepEqual(waits, [60000, 60000]);
  assert.equal(controller.issue.requiresUserAction, true);
  await assert.rejects(
    controller.run(async () => {
      attempts += 1;
    }),
    { code: 'CTRIP_ACCESS_PAUSED' }
  );
  assert.equal(attempts, 2);
});

test('transient failure retries once and cancellation interrupts waits', async () => {
  const waits = [];
  const controller = new CtripAccessController({
    random: () => 0.5,
    sleep: async (ms) => waits.push(ms)
  });
  let attempts = 0;
  await assert.rejects(
    controller.run(async () => {
      attempts += 1;
      throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
    }),
    /timeout/
  );
  assert.equal(attempts, 2);
  assert.deepEqual(waits, [1500]);
  const abort = new AbortController();
  const pending = wait(60000, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('other business operations wait until the single rate-limit recovery probe succeeds', async () => {
  const controller = new CtripAccessController();
  let release;
  let enteredProbe;
  const probeStarted = new Promise((resolve) => {
    enteredProbe = resolve;
  });
  const probeGate = new Promise((resolve) => {
    release = resolve;
  });
  let attempts = 0;
  const first = controller.run(async () => {
    attempts += 1;
    if (attempts === 1) {
      controller.report({ httpStatus: 429, headers: { 'Retry-After': '0' } });
      controller.assertAllowed();
    }
    enteredProbe();
    await probeGate;
    return 'recovered';
  });
  await probeStarted;
  let secondStarted = false;
  const second = controller.run(async () => {
    secondStarted = true;
    return 'next';
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondStarted, false);
  release();
  assert.deepEqual(await Promise.all([first, second]), ['recovered', 'next']);
  assert.equal(controller.metrics.recoveries, 1);
});

test('task cache merges in-flight work and separates dates, occupants, rooms and sessions', async () => {
  const cache = new TaskCaptureCache();
  const template = { check_in_date: '2026-10-01', room_count: 1, adults: 2, children: [4] };
  const url = 'https://hotels.ctrip.com/hotels/123.html';
  const key = captureKey(url, template);
  for (const change of [
    { check_in_date: '2026-10-02' },
    { room_count: 2 },
    { adults: 3 },
    { children: [5] }
  ]) {
    assert.notEqual(key, captureKey(url, { ...template, ...change }));
  }
  assert.notEqual(key, captureKey(url, template, 1));
  let calls = 0;
  const collect = async () => {
    calls += 1;
    return { page_snapshot: { capture_complete: true }, rooms: [100, 90] };
  };
  const values = await Promise.all([
    cache.getOrCollect(key, collect),
    cache.getOrCollect(key, collect)
  ]);
  assert.equal(calls, 1);
  values[0].rooms[0] = 999;
  assert.equal(values[1].rooms[0], 100);
  cache.clear();
  await cache.getOrCollect(key, collect);
  assert.equal(calls, 2);
  const incomplete = async () => {
    calls += 1;
    return { page_snapshot: { capture_complete: false } };
  };
  await cache.getOrCollect('partial', incomplete);
  await cache.getOrCollect('partial', incomplete);
  assert.equal(calls, 4);
});

test('complete room data requires every sale reference, no pagination and no risk', () => {
  const payload = {
    data: {
      roomCount: 2,
      roomList: [{ key: 'p', subRoomList: [{ skey: 'a' }, { skey: 'b' }] }],
      saleRoomMap: { a: { price: 200 }, b: { price: 100 } },
      physicRoomMap: { p: { name: '双床房' } }
    }
  };
  assert.equal(isCompleteRoomPayload(payload), true);
  for (const patch of [
    { hasMore: true },
    { htlSpiderActionErrorCode: 203 },
    { roomCount: 3 },
    { saleRoomMap: { a: {} } }
  ]) {
    assert.equal(isCompleteRoomPayload({ data: { ...payload.data, ...patch } }), false);
  }
  assert.equal(isCompleteRoomPayload({ roomName: 'priced room', price: 100 }), false);
});

test('partial target captures are reused only by the same room rule', async () => {
  const cache = new TaskCaptureCache();
  const calls = [];
  function collect(rule, raw) {
    return async () => {
      calls.push(rule);
      return { rule, page_snapshot: { capture_complete: true, raw_capture_complete: raw } };
    };
  }
  const results = await Promise.all([
    cache.getOrCollect('hotel', collect('twin', false), 'twin'),
    cache.getOrCollect('hotel', collect('family', false), 'family'),
    cache.getOrCollect('hotel', collect('family', false), 'family')
  ]);
  assert.deepEqual(
    results.map((r) => r.rule),
    ['twin', 'family', 'family']
  );
  assert.deepEqual(calls, ['twin', 'family']);
  assert.equal(
    (await cache.getOrCollect('hotel', collect('unexpected', false), 'twin')).rule,
    'twin'
  );
  await Promise.all([
    cache.getOrCollect('hotel', collect('all', true), 'all'),
    cache.getOrCollect('hotel', collect('unexpected', false), 'queen')
  ]);
  assert.deepEqual(calls, ['twin', 'family', 'all']);
});

test('an unindexed sale only permits a separate indexed scope when its physical room is accounted for', () => {
  const {
    inspectRoomPayload,
    summarizeRoomCoverage
  } = require('../src/scraper/room-response-completeness');
  const template = { room_count: 3 };
  const data = {
    roomCount: 1,
    roomList: [{ key: '1', subRoomList: [{ skey: 'a' }] }],
    compensatedRooms: { roomList: [{ key: '2', subRoomList: [{ skey: 'b' }] }] },
    physicRoomMap: { 1: { id: 1, name: '精品双床房' }, 2: { id: 2 }, 3: { id: 3 } },
    saleRoomMap: {
      a: { averagePrice: 358 },
      b: { averagePrice: 251 },
      c: { physicalRoomId: 3, averagePrice: 99 }
    }
  };
  const inspect = (value) => inspectRoomPayload({ data: value }, template);
  const original = inspect(data);
  assert.deepEqual([...original.indexedNormalRooms], [['精品双床房', 1]]);
  assert.equal(original.inventoryComplete, false);
  assert.equal(summarizeRoomCoverage([original]).targetComplete, false);
  for (const alter of [
    (d) => {
      d.saleRoomMap.c.physicalRoomId = 1;
    },
    (d) => {
      delete d.saleRoomMap.c.physicalRoomId;
    },
    (d) => {
      d.roomCount = 2;
    },
    (d) => {
      d.hasMore = true;
    },
    (d) => {
      delete d.saleRoomMap.a.averagePrice;
    },
    (d) => {
      d.roomList[0].subRoomList.push({ skey: 'missing' });
    },
    (d) => {
      d.roomList[0].subRoomList.push({ skey: 'a' });
    }
  ]) {
    const changed = structuredClone(data);
    alter(changed);
    const next = inspect(changed);
    assert.equal(next.indexedNormalRooms, null);
    assert.equal(summarizeRoomCoverage([original, next]).indexedNormalRooms, null);
  }
});

test('only successful supplementary room details can follow an inventory without superseding it', async () => {
  const {
    parseEdgeNetworkResponses
  } = require('../src/scraper/edge-capture-modules/response-parser');
  const inventory = {
    data: {
      roomCount: 1,
      roomList: [{ key: '1', subRoomList: [{ skey: 'a' }] }],
      physicRoomMap: {
        1: { id: 1, name: '精品双床房', bedInfo: { title: '1张双人床及1张单人床' } }
      },
      saleRoomMap: { a: { id: 7, guestCount: 3, averagePrice: 358 } }
    }
  };
  const pop = 'getHotelRoomPopInfoPCOnline';
  for (const [path, status, body, expected] of [
    [pop, 200, { data: {} }, true],
    [pop, 200, { ResponseStatus: { Ack: 'Success' }, data: { roomPopInfo: {} } }, true],
    [pop, 200, { ResponseStatus: { Ack: 'Success' }, data: { unknownSection: {} } }, false],
    [pop, undefined, { data: { facilityList: [] } }, false],
    [pop, 200, { data: { facilityList: [] }, ResponseStatus: { Ack: 'Failure' } }, false],
    [pop, 403, { data: { facilityList: [] } }, false],
    [pop, 200, { data: { facilityList: [], isLogin: false } }, false],
    [pop, 200, { data: { ...inventory.data, hasMore: true } }, false],
    ['getHotelRoomListInland', 200, { data: {} }, false],
    [pop, 200, null, false]
  ]) {
    const url = 'https://example.invalid/';
    const requestMeta = new Map([
      [
        'inventory',
        {
          url: url + 'getHotelRoomListInland',
          status: 200,
          cachedBodyResult: { body: JSON.stringify(inventory) }
        }
      ],
      [
        'next',
        {
          url: url + path,
          status,
          ...(body && { cachedBodyResult: { body: JSON.stringify(body) } })
        }
      ]
    ]);
    const stats = await parseEdgeNetworkResponses({
      roomBlocks: [],
      template: { room_count: 3 },
      spiderErrorCodes: new Set(),
      requestMeta,
      incremental: true
    });
    assert.equal(stats.captureComplete, expected, JSON.stringify([path, status, body]));
  }
});

test('room response coverage follows each referenced offer across incremental reads', async () => {
  const {
    parseEdgeNetworkResponses
  } = require('../src/scraper/edge-capture-modules/response-parser');
  const data = {
    roomCount: 3,
    roomList: [{ key: '1', subRoomList: ['1', '2', '3'].map((skey) => ({ skey })) }],
    physicRoomMap: {
      1: { id: 1, name: '豪华双床房', bedInfo: { title: '1张双人床及1张单人床' } },
      2: { id: 2, name: '标准大床房', bedInfo: { title: '1张大床' } }
    },
    saleRoomMap: {
      1: { id: 1, occupancy: 3, averagePrice: 397 },
      2: { id: 2, occupancy: 3, averagePrice: 441 },
      3: { id: 3, occupancy: 3, mealInfo: { title: '2份早餐' } },
      4: { id: 4 }
    },
    compensatedRooms: { roomList: [{ key: '2', subRoomList: [{ skey: '4' }] }] }
  };
  const requestMeta = new Map();
  const roomBlocks = [];
  const context = {
    requestMeta,
    roomBlocks,
    processedRequestIds: new Set(),
    incremental: true,
    template: { room_type: '家庭房', room_count: 3 },
    spiderErrorCodes: new Set()
  };
  function addResponse() {
    requestMeta.set(String(requestMeta.size + 1), {
      url: 'https://example.invalid/roomPrice',
      cachedBodyResult: { body: JSON.stringify({ data }) }
    });
    return parseEdgeNetworkResponses(context);
  }
  let stats = await addResponse();
  assert.deepEqual(
    roomBlocks.map((room) => room.price),
    [397, 441]
  );
  assert.deepEqual(stats.incompleteRoomNames, ['豪华双床房']);
  assert.equal(stats.targetComplete, false);
  assert.equal(stats.fastPathComplete, false);
  assert.equal(stats.captureComplete, false);

  data.saleRoomMap[3].averagePrice = 485;
  stats = await addResponse();
  assert.ok(roomBlocks.some((room) => room.price === 485));
  assert.equal(stats.targetComplete, true);
  assert.equal(stats.fastPathComplete, true);
  assert.equal(stats.captureComplete, true);

  data.roomList.push({ key: '2', subRoomList: [{ skey: '5' }] });
  data.saleRoomMap[5] = { id: 5 };
  data.roomCount = 4;
  stats = await addResponse();
  assert.equal(stats.fastPathComplete, true);
  assert.equal(stats.captureComplete, false);
  data.saleRoomMap[5].bookingStatusInfo = { isFullRoom: true };
  stats = await addResponse();
  assert.equal(stats.captureComplete, true);

  data.roomList[0].subRoomList[2].isFold = 1;
  stats = await addResponse();
  assert.equal(stats.targetComplete, false);
  assert.equal(stats.fastPathComplete, false);
  assert.ok(!roomBlocks.some((room) => room.price === 485));
  delete data.roomList[0].subRoomList[2].isFold;
  data.saleRoomMap[3].bookingStatusInfo = { isFullRoom: true };
  data.saleRoomMap[2].is_notsatisfied = 'T';
  data.saleRoomMap[1].averagePrice = 400;
  stats = await addResponse();
  assert.equal(stats.targetComplete, true);
  assert.deepEqual(
    roomBlocks.filter((room) => room.match_details.status !== 'partial').map((room) => room.price),
    [400]
  );
  Object.assign(data, {
    roomList: [],
    compensatedRooms: {},
    roomCount: 0,
    isRoomListSoldOut: true,
    saleRoomMap: {}
  });
  stats = await addResponse();
  assert.equal(stats.targetComplete, true);
  assert.equal(stats.captureComplete, true);
  assert.deepEqual(roomBlocks, []);
});

test('CDP guard shares body reads and prevents automatic actions after mixed price and 203', async () => {
  const listeners = new Set();
  const calls = [];
  const controller = new CtripAccessController();
  const connection = {
    addListener(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(method) {
      calls.push(method);
      return { body: JSON.stringify({ data: { htlSpiderActionErrorCode: 203, price: 100 } }) };
    }
  };
  const detach = attachCtripCdpGuard(connection, 's', controller);
  for (const listener of listeners)
    listener({
      sessionId: 's',
      method: 'Network.responseReceived',
      params: {
        requestId: 'r',
        response: { url: 'https://m.ctrip.com/restapi/soa2/30103/getHotelRoomList', status: 200 }
      }
    });
  await Promise.all(
    [1, 2].map(() =>
      assert.rejects(connection.send('Network.getResponseBody', { requestId: 'r' }, 's'), {
        code: 'CTRIP_ACCESS_PAUSED'
      })
    )
  );
  await assert.rejects(
    connection.send('Page.navigate', { url: 'https://hotels.ctrip.com/' }, 's'),
    { code: 'CTRIP_ACCESS_PAUSED' }
  );
  assert.equal(calls.filter((value) => value === 'Network.getResponseBody').length, 1);
  assert.equal(calls.includes('Page.navigate'), false);
  assert.equal(calls.includes('Page.stopLoading'), true);
  detach();
});

test('checkpoint preserves complete results and rejects changed query', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-test-'));
  try {
    const key = 'a'.repeat(64);
    const checkpoint = new TaskCheckpoint(dir, 'test', { date: '2026-10-01' });
    checkpoint.record(key, {
      result: { success: true, pageSnapshot: { capture_complete: false } }
    });
    assert.equal(checkpoint.get(key), null);
    checkpoint.record(key, {
      result: { success: true, collectedAt: 'original', pageSnapshot: { capture_complete: true } }
    });
    checkpoint.markWritten(key);
    checkpoint.pause({ hotelInputs: [{ url: 'public' }] });
    const restored = new TaskCheckpoint(dir, 'test', { date: '2026-10-01' }, true);
    assert.equal(restored.get(key).result.collectedAt, 'original');
    assert.equal(restored.get(key).result.resumedFromCheckpoint, true);
    assert.throws(() => new TaskCheckpoint(dir, 'test', { date: '2026-10-02' }, true), /查询条件/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resume rechecks only uncommitted three-person results from before quote verification', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-beds-'));
  try {
    const checkpoint = new TaskCheckpoint(dir, 'beds', {});
    const urls = ['new', 'committed', 'old'];
    const keys = ['a', 'b', 'c'].map((letter) => letter.repeat(64));
    urls.forEach((url, i) =>
      checkpoint.record(keys[i], {
        result: {
          success: true,
          resolvedUrl: url,
          writeCommitted: i === 1,
          pageSnapshot: { capture_complete: true },
          templateSnapshot: { effectiveTemplate: { room_count: 3 } }
        }
      })
    );
    checkpoint.pause({ hotelInputs: urls.map((url) => ({ url })) });
    for (const key of keys.slice(1)) {
      const file = path.join(checkpoint.directory, key + '.json');
      const old = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete old.threePersonQuoteChecked;
      old.threePersonBeddingChecked = true;
      fs.writeFileSync(file, JSON.stringify(old));
    }
    const restored = new TaskCheckpoint(dir, 'beds', {}, true);
    assert.deepEqual([...restored.completed.keys()], keys.slice(0, 2));
    assert.equal(require('../src/task-checkpoint').readPendingDetailUrl(dir, 'beds'), 'old');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('batch writeback excludes incomplete and risk results even without reports', () => {
  const { prepareBatchCollections } = require('../src/batch-artifact-writer');
  for (const reportDisabled of [false, true]) {
    const itemResults = [
      { capture_complete: false },
      { capture_complete: true, spider_error_codes: [203] },
      { capture_complete: true }
    ].map((pageSnapshot, index) => ({
      index,
      childResult: { success: true, pageSnapshot, eligibleHotels: [{ id: index }] },
      childPayload: { hotels: [{ id: index }] }
    }));
    const result = prepareBatchCollections({ itemResults, reportDisabled });
    assert.deepEqual(result.allHotels, [{ id: 2 }]);
    assert.equal(result.resultPayloads.length, 1);
    assert.equal(result.childResults.length, 3);
  }
});

test('desktop timing includes cleanup, writeback and pauses without double subtracting manual time', () => {
  const { finishDesktopCaptureTiming } = require('../../src/main/ai/capture-timing');
  const result = finishDesktopCaptureTiming(
    {
      performance: {
        startedAtMs: 100,
        measuredAtMs: 900,
        totalMs: 800,
        pausedMs: 500,
        checkpointPauseInterval: [100, 600],
        manualWaitMs: 20,
        cooldownMs: 30
      }
    },
    400,
    [[450, 650]],
    1000
  );
  assert.equal(result.performance.totalMs, 900);
  assert.equal(result.performance.manualWaitMs, 220);
  assert.equal(result.performance.activeMs, 300);
});

test('concurrent rate-limit reports preserve the longest server cooldown', () => {
  let now = 1000;
  const controller = new CtripAccessController({ now: () => now });
  controller.report({ httpStatus: 429, headers: { 'Retry-After': '120' } });
  now += 1000;
  controller.report({ httpStatus: 429, headers: { 'Retry-After': '1' } });
  assert.equal(controller.issue.resumeAt, 121000);
  controller.report({ httpStatus: 429, headers: { 'Retry-After': '240' } });
  assert.equal(controller.issue.resumeAt, 242000);
});

test('manual confirmation preserves the server deadline across signals and restarts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctrip-mixed-pause-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const limit = { httpStatus: 429, headers: { 'Retry-After': '15' } };
  for (const [index, signals] of [
    [limit, { login: true }],
    [{ challenge: true }, limit],
    [{ ...limit, businessCode: 203 }]
  ].entries()) {
    let now = 1000;
    const config = {
      statePath: path.join(dir, String(index)),
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      }
    };
    const original = new CtripAccessController(config);
    for (const signal of signals) original.report(signal);
    original.report({ httpStatus: 429, headers: { 'Retry-After': '3' } });
    const paused = new CtripAccessController(config);
    assert.equal(paused.issue.requiresUserAction, true);
    assert.equal(paused.issue.resumeAt, 16000);
    assert.equal(paused.confirmRecovery({ userConfirmed: true, pageVerified: true }), true);
    assert.equal(paused.metrics.recoveries, 0);
    assert.throws(() => paused.assertAllowed(), { code: 'CTRIP_ACCESS_PAUSED' });
    const resumed = new CtripAccessController(config);
    await Promise.all(
      [0, 1].map(() =>
        resumed.run(async () => {
          assert.equal(now, 16000);
        })
      )
    );
    assert.equal(resumed.metrics.recoveries, 1);
    const finished = new CtripAccessController(config);
    assert.equal(finished.rateLimitUntil, null);
    assert.equal(finished.issue, null);
  }
});

test('the manual browser waits for a legacy 429 and any extension before opening', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctrip-legacy-pause-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'state.json');
  const limit = { httpStatus: 429, headers: { 'Retry-After': '10' } };
  fs.writeFileSync(statePath, JSON.stringify({ accessIssue: classifyAccessIssue(limit, 0) }));
  const waits = [];
  let now = 0;
  const controller = new CtripAccessController({
    statePath,
    now: () => now,
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
      if (waits.length === 1) controller.report(limit);
    }
  });
  await controller.waitForInteractiveVisit();
  assert.deepEqual(waits, [10000, 10000]);
  assert.equal(now, 20000);
  assert.equal(controller.issue.kind, 'rate_limited');
  assert.equal(controller.metrics.recoveries, 0);
});

test('a late successful browser result is rejected after user cancellation', async () => {
  const controller = new CtripAccessController();
  const abort = new AbortController();
  await assert.rejects(
    controller.run(
      async () => {
        abort.abort();
        return { price: 300 };
      },
      { signal: abort.signal }
    ),
    { name: 'AbortError' }
  );
  assert.equal(controller.metrics.recoveries, 0);
  assert.equal(controller.listeners.size, 0);
});

test('failed probe persistence leaves no lock and blocks later operations', async () => {
  const controller = new CtripAccessController();
  controller.report({ httpStatus: 429, headers: { 'Retry-After': '0' } });
  controller.persist = () => {
    throw new Error('disk full');
  };
  let calls = 0;
  await assert.rejects(
    controller.run(async () => {
      calls += 1;
    }),
    /disk full/
  );
  assert.equal(controller.probing, false);
  assert.equal(controller.issue.requiresUserAction, true);
  assert.throws(
    () => controller.confirmRecovery({ userConfirmed: true, pageVerified: true }),
    /disk full/
  );
  await assert.rejects(
    controller.run(async () => {
      calls += 1;
    }),
    { code: 'CTRIP_ACCESS_PAUSED' }
  );
  assert.equal(calls, 0);
});

test('probe cancellation releases waiting callers even when saving state fails', async () => {
  const controller = new CtripAccessController();
  controller.report({ httpStatus: 429, headers: { 'Retry-After': '0' } });
  const abort = new AbortController();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const first = controller.run(
    async () => {
      await gate;
      return 'late';
    },
    { signal: abort.signal }
  );
  let nextCalls = 0;
  const second = controller.run(async () => {
    nextCalls += 1;
  });
  const firstRejected = assert.rejects(first, /disk full/);
  const secondRejected = assert.rejects(second, { code: 'CTRIP_ACCESS_PAUSED' });
  controller.persist = () => {
    throw new Error('disk full');
  };
  abort.abort();
  release();
  await Promise.all([firstRejected, secondRejected]);
  assert.equal(controller.probing, false);
  assert.equal(nextCalls, 0);
  assert.equal(controller.listeners.size, 0);
});

test('cancellation at the end of cooldown prevents the recovery probe', async () => {
  const abort = new AbortController();
  let now = 0;
  const controller = new CtripAccessController({
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      abort.abort();
    }
  });
  controller.report({ httpStatus: 429, headers: { 'Retry-After': '1' } });
  let calls = 0;
  await assert.rejects(
    controller.run(
      async () => {
        calls += 1;
      },
      { signal: abort.signal }
    ),
    { name: 'AbortError' }
  );
  assert.equal(calls, 0);
  assert.equal(controller.probing, false);
  assert.equal(controller.issue.probeAttempted, undefined);
});

test('a failed pause-state write still stops active workers and blocks new visits', async () => {
  const controller = new CtripAccessController({ now: () => 1000 });
  const signals = [];
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const active = [1, 2].map(() =>
    controller.run(async (signal) => {
      signals.push(signal);
      await gate;
      return 'late price';
    })
  );
  const outcomes = Promise.allSettled(active);
  const diskError = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  controller.persist = () => {
    throw diskError;
  };
  try {
    assert.throws(
      () => controller.report({ httpStatus: 429, headers: { 'Retry-After': '0' } }),
      (error) => error.code === 'CTRIP_ACCESS_PAUSED' && error.cause === diskError
    );
    assert.equal(signals.length, 2);
    assert.ok(signals.every((signal) => signal.aborted));
    assert.equal(controller.issue.requiresUserAction, true);
    assert.equal(controller.issue.stateSaveFailed, true);
    let visits = 0;
    await assert.rejects(
      controller.run(() => ++visits),
      { code: 'CTRIP_ACCESS_PAUSED' }
    );
    assert.equal(visits, 0);
    let savedIssue;
    controller.persist = () => {
      savedIssue = { ...controller.issue };
    };
    controller.report({ httpStatus: 429, headers: { 'Retry-After': '0' } });
    assert.equal(savedIssue.requiresUserAction, true);
    assert.equal(savedIssue.stateSaveFailed, undefined);
  } finally {
    finish();
  }
  assert.ok((await outcomes).every((item) => item.reason?.code === 'CTRIP_ACCESS_PAUSED'));
});

test('a hard denial interrupts an active rate-limit countdown without starting a visit', async () => {
  const controller = new CtripAccessController();
  let releaseTimer;
  controller.sleep = (_ms, signal) =>
    new Promise((resolve, reject) => {
      releaseTimer = resolve;
      signal?.addEventListener('abort', () => reject(new Error('countdown interrupted')), {
        once: true
      });
    });
  controller.report({ httpStatus: 429, headers: { 'Retry-After': '120' } });
  let visits = 0;
  let stopped = false;
  const task = controller
    .run(() => ++visits)
    .catch((error) => {
      stopped = true;
      return error;
    });
  try {
    controller.report({ httpStatus: 403 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stopped, true);
    assert.equal(visits, 0);
    assert.equal((await task).accessIssue.kind, 'access_denied');
  } finally {
    releaseTimer();
  }
});
