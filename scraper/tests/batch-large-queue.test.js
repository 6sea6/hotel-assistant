const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { AdaptiveDetailScheduler } = require('../src/adaptive-detail-scheduler');
const { BatchOrchestrator } = require('../src/batch-orchestrator');
const { detailCheckpointKey } = require('../src/task-capture-cache');
const { TaskCheckpoint } = require('../src/task-checkpoint');
const { BatchStats } = require('../src/runtime/file-perf');

function batchFixture(count, runner, checkpoint) {
  const items = Array.from({ length: count }, (_, offset) => ({
    hotelId: String(offset + 1),
    url: 'https://example.invalid/hotels/' + (offset + 1)
  }));
  const perf = {
    event() {},
    child() {
      return this;
    }
  };
  const context = {
    taskId: 'offline',
    emit() {},
    effectiveTemplate: {},
    compareAppSettings: {},
    args: { 'auto-edge': true },
    expandedInputs: { hotelInputs: items },
    perf,
    checkpoint
  };
  const batch = new BatchOrchestrator(context, { singleDetailRunner: runner });
  let virtualMs = 0;
  batch.detailScheduler = new AdaptiveDetailScheduler({
    maxConcurrency: 3,
    now: () => virtualMs,
    delay: async (ms) => {
      virtualMs += ms;
    }
  });
  const batchStats = new BatchStats(null, {});
  const run = (concurrency) =>
    batch.runPreparedBatchItems({
      concurrency,
      effectiveConcurrency: concurrency,
      batchOptions: {},
      batchPerf: perf,
      batchStats,
      reportDisabled: true,
      edgeWorkers: []
    });
  return { batch, batchStats, items, run, time: () => virtualMs };
}

function result() {
  return {
    result: {
      success: true,
      eligibleCount: 1,
      pageSnapshot: {
        room_price_visible: true,
        capture_complete: true
      }
    }
  };
}

test('99 restored hotels retain input order without using a start interval or warming the scheduler', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-queue-resume-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const saved = new TaskCheckpoint(directory, 'hundred', {});
  const inputs = batchFixture(100, {}).items;
  for (const item of inputs.slice(0, -1)) {
    const key = detailCheckpointKey(item.url, { edge_target_id: 'previous-worker' }, {});
    const entry = result();
    entry.result.resolvedUrl = item.url;
    saved.record(key, entry);
  }
  // A different rule for the last hotel cannot satisfy the current template.
  saved.record(detailCheckpointKey(inputs.at(-1).url, { room_count: 2 }, {}), result());
  saved.pause({ hotelInputs: inputs });
  for (const concurrency of [1, 3]) {
    const checkpoint = new TaskCheckpoint(directory, 'hundred', {}, true);
    const starts = [];
    const onCollect = (context) => {
      starts.push([
        context.hotelInput.hotelId,
        batchFixtureRun.time(),
        batchFixtureRun.batch.detailScheduler.mode
      ]);
      return result();
    };
    const runner = {
      run: onCollect,
      collectPreparedScrape: async (context) => ({ scraped: {}, result: onCollect(context) }),
      completePreparedScrape: async (prepared) => prepared.result
    };
    const batchFixtureRun = batchFixture(100, runner, checkpoint);
    const { items, run, batch } = batchFixtureRun;
    const output = await run(concurrency);
    assert.deepEqual(starts, [['100', 0, 'warmup']]);
    assert.equal(batch.detailScheduler.completedCount, 1);
    assert.equal(output.results.filter((r) => r.childResult.restoredFromCheckpoint).length, 99);
    assert.deepEqual(
      output.results.map((r) => r.childResult.hotelId),
      items.map((item) => item.hotelId)
    );
  }
});

for (const stop of [false, true])
  test(`a full three-worker queue stays bounded and ${stop ? 'propagates an access pause' : 'resumes in order'}`, async () => {
    const gate = Promise.withResolvers();
    const firstSix = Promise.withResolvers();
    let collected = 0,
      processing = 0,
      complete = 0,
      peak = 0;
    const runner = {
      async collectPreparedScrape() {
        collected++;
        peak = Math.max(peak, collected - complete);
        if (collected === 6) firstSix.resolve();
        return { scraped: {} };
      },
      async completePreparedScrape() {
        processing++;
        await gate.promise;
        complete++;
        return result();
      }
    };
    const { run } = batchFixture(100, runner);
    const output = run(3);
    await firstSix.promise;
    await new Promise((resolve) => setImmediate(resolve));
    const beforeRelease = { collected, processing, complete };
    assert.deepEqual(beforeRelease, { collected: 6, processing: 3, complete: 0 });
    if (stop) {
      const error = Object.assign(new Error('access paused'), { accessIssue: { kind: 'login' } });
      gate.reject(error);
      await assert.rejects(output, (caught) => caught === error);
      assert.deepEqual({ collected, processing, complete }, beforeRelease);
      return;
    }
    gate.resolve();
    const { results } = await output;
    assert.ok(peak <= 6);
    assert.deepEqual(
      results.map((row) => row.index),
      Array.from({ length: 100 }, (_, offset) => offset + 1)
    );
  });

test('elapsed time for a failed hotel reaches the same batch distribution as successful items', async () => {
  const { batch, batchStats, items } = batchFixture(2, {});
  batchStats.recordTask({ elapsedMs: 4000, status: 'success', index: 1 });
  const mapped = await batch.mapPreparedBatchError({
    error: new Error('page timed out'),
    index: 2,
    total: 2,
    meta: { itemStartedAt: Date.now() - 11000, hotelInput: items[1] },
    batchStats
  });
  assert.ok(mapped.failedItem.durationMs >= 11000);
  const summary = batchStats.summary();
  assert.equal(summary.failed_count, 1);
  assert.equal(summary.max_item_ms, mapped.durationMs);
  assert.equal(summary.p90_item_ms, mapped.durationMs);
  assert.equal(summary.average_item_ms, (4000 + mapped.durationMs) / 2);
});
