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
      physicRoomMap: { p: {} }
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
