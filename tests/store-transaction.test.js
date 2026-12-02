const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  readCompareStore,
  saveCompareStore,
  withStoreTransaction,
  afterStoreCommit
} = require('../shared/compare-app/store-transaction');
const { expandStoredHotels } = require('../shared/compare-app/hotel-groups');
const { writeJsonAtomic, readStoreFile } = require('../shared/compare-app/atomic-json');
const { createAiService } = require('../src/main/services/ai-service');
const { createHotelRepository } = require('../src/main/repositories/hotel-repository');
const { normalizeHotelPayload } = require('../src/main/domain/hotel-normalizer');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-transaction-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'hotel-data.json');
  writeJsonAtomic(file, {
    hotels: [{ id: 1, name: 'A', total_price: 100 }],
    templates: [],
    settings: { theme: 'old' }
  });
  return { directory, file };
}

function stagedPrice(file, price) {
  const draft = readCompareStore(file);
  draft.hotels = expandStoredHotels(draft.hotels);
  draft.hotels[0].total_price = price;
  saveCompareStore(file, draft);
}

test('task stages writes, then merges unrelated manual additions and settings', async (t) => {
  const { file } = fixture(t);
  await withStoreTransaction(async () => {
    stagedPrice(file, 200);
    assert.equal(readStoreFile(file).hotels[0].total_price, 100);
    const manual = readStoreFile(file);
    manual.hotels.push({ id: 2, name: 'manual B' });
    manual.settings.theme = 'new';
    writeJsonAtomic(file, manual);
  });
  const actual = readStoreFile(file);
  assert.deepEqual(
    expandStoredHotels(actual.hotels).map((h) => [h.id, h.total_price]),
    [
      [1, 200],
      [2, undefined]
    ]
  );
  assert.equal(actual.settings.theme, 'new');
});

test('cancelled task preserves edits and never writes progress commit markers', async (t) => {
  const { file } = fixture(t);
  const controller = new AbortController();
  let marker = false;
  await assert.rejects(
    withStoreTransaction(
      async () => {
        stagedPrice(file, 200);
        afterStoreCommit(() => {
          marker = true;
        });
        const manual = readStoreFile(file);
        manual.hotels.push({ id: 2, name: 'manual' });
        writeJsonAtomic(file, manual);
        controller.abort();
      },
      { signal: controller.signal }
    ),
    { name: 'AbortError' }
  );
  assert.equal(marker, false);
  assert.equal(readStoreFile(file).hotels.length, 2);
  assert.equal(readStoreFile(file).hotels[0].total_price, 100);
});

for (const change of ['edit', 'delete']) {
  test(`concurrent ${change} of a task record rejects the whole commit`, async (t) => {
    const { file } = fixture(t);
    await assert.rejects(
      withStoreTransaction(async () => {
        stagedPrice(file, 200);
        const draft = readCompareStore(file);
        draft.hotels.push({ id: 3, name: 'must not leak' });
        saveCompareStore(file, draft);
        const manual = readStoreFile(file);
        if (change === 'edit') manual.hotels[0].name = 'manual';
        else manual.hotels = [];
        writeJsonAtomic(file, manual);
      }),
      { code: 'STORE_WRITE_CONFLICT' }
    );
    const hotels = expandStoredHotels(readStoreFile(file).hotels);
    assert.equal(
      hotels.some((h) => h.id === 3),
      false
    );
    assert.equal(hotels.length, change === 'edit' ? 1 : 0);
    if (change === 'edit') assert.equal(hotels[0].name, 'manual');
  });
}

test('failure after multiple staged writes leaves all original data unchanged', async (t) => {
  const { file } = fixture(t);
  const original = fs.readFileSync(file, 'utf8');
  await assert.rejects(
    withStoreTransaction(async () => {
      stagedPrice(file, 200);
      stagedPrice(file, 300);
      throw new Error('collection failed');
    }),
    /collection failed/
  );
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('an explicit failed result discards staged writes like a thrown error', async (t) => {
  const { file } = fixture(t);
  const result = await withStoreTransaction(async () => {
    stagedPrice(file, 200);
    return { success: false, status: 'failed', error: 'collection failed' };
  });
  assert.equal(result.status, 'failed');
  assert.equal(readStoreFile(file).hotels[0].total_price, 100);
});

test('paused task commits completed results before marking progress', async (t) => {
  const { file } = fixture(t);
  let markers = 0;
  const result = await withStoreTransaction(async () => {
    stagedPrice(file, 200);
    afterStoreCommit(() => {
      assert.equal(expandStoredHotels(readStoreFile(file).hotels)[0].total_price, 200);
      markers++;
    });
    return { status: 'paused' };
  });
  assert.equal(result.status, 'paused');
  assert.equal(markers, 1);
});

test('commit failure leaves progress uncommitted and existing JSON intact', async (t) => {
  const { file } = fixture(t);
  // A directory at the backup destination causes atomic rename to fail on every platform.
  fs.mkdirSync(`${file}.bak`);
  let marker = false;
  await assert.rejects(
    withStoreTransaction(async () => {
      stagedPrice(file, 200);
      afterStoreCommit(() => {
        marker = true;
      });
    })
  );
  assert.equal(marker, false);
  assert.equal(readStoreFile(file).hotels[0].total_price, 100);
});

test('desktop service invalidates cached records immediately after durable commit', async (t) => {
  const { file, directory } = fixture(t);
  const store = {
    path: file,
    get: (key) => readStoreFile(file)[key],
    set: (key, value) => writeJsonAtomic(file, { ...readStoreFile(file), [key]: value })
  };
  const repo = createHotelRepository({ store, normalizeHotelPayload });
  repo.getAll();
  let collected;
  const ready = new Promise((resolve) => {
    collected = resolve;
  });
  let resume;
  const wait = new Promise((resolve) => {
    resume = resolve;
  });
  const service = createAiService({
    dataService: { getStore: () => store, getDataFolderPath: () => directory },
    hotelTaskRunner: async () => {
      stagedPrice(file, 200);
      collected();
      await wait;
      return { success: true, writeResult: { operation: 'updated' } };
    }
  });
  const running = service.startTask({});
  await ready;
  const manual = repo.add({ name: 'manual B' });
  resume();
  await running;
  assert.equal(repo.getById(1).total_price, 200);
  repo.update({ id: manual.id, notes: 'another edit' });
  assert.equal(
    expandStoredHotels(readStoreFile(file).hotels).find((h) => h.id === 1).total_price,
    200
  );
});

test('desktop service rejects a changed data directory before writing', async (t) => {
  const { file, directory } = fixture(t);
  let current = directory;
  const service = createAiService({
    dataService: { getDataFolderPath: () => current },
    hotelTaskRunner: async () => {
      stagedPrice(file, 200);
      current = `${directory}-moved`;
      return { success: true };
    }
  });
  await assert.rejects(service.startTask({}), /数据目录已变化/);
  assert.equal(readStoreFile(file).hotels[0].total_price, 100);
  assert.equal(service.getTaskStatus().status, 'failed');
});

test('repeated standalone saves retain changes merged from another writer', (t) => {
  const { file } = fixture(t);
  const draft = readCompareStore(file);
  const manual = readStoreFile(file);
  manual.hotels.push({ id: 2, name: 'manual' });
  writeJsonAtomic(file, manual);
  draft.hotels[0].total_price = 200;
  saveCompareStore(file, draft);
  draft.hotels = expandStoredHotels(draft.hotels);
  draft.hotels[0].total_price = 300;
  saveCompareStore(file, draft);
  assert.equal(expandStoredHotels(readStoreFile(file).hotels).length, 2);
});

test('discarded transaction cannot recreate a data file removed during collection', async (t) => {
  const { file } = fixture(t);
  await assert.rejects(
    withStoreTransaction(async () => {
      stagedPrice(file, 200);
      fs.unlinkSync(file);
    }),
    { code: 'STORE_WRITE_CONFLICT' }
  );
  assert.equal(fs.existsSync(file), false);
});

test('refresh resumes the pending hotel after a committed removal without collecting newly added hotels', async (t) => {
  const { directory, file } = fixture(t);
  const { TaskCheckpoint, fingerprint } = require('../scraper/src/task-checkpoint');
  const a = { url: 'https://hotels.ctrip.com/hotels/101.html', checkIn: '2026-12-10' };
  const b = { url: 'https://hotels.ctrip.com/hotels/102.html', checkIn: '2026-12-11' };
  const added = { url: 'https://hotels.ctrip.com/hotels/103.html', checkIn: '2026-12-11' };
  const query = { kind: 'refresh', settings: {}, queries: [a, b] };
  const checkpoint = new TaskCheckpoint(directory, 'refresh', query);
  checkpoint.record(fingerprint(a), {
    result: { requestedUrl: a.url, success: true, pageSnapshot: { capture_complete: true } }
  });
  await withStoreTransaction(async () => {
    const draft = readCompareStore(file);
    draft.hotels = [];
    saveCompareStore(file, draft);
    checkpoint.markWritten(fingerprint(a));
    checkpoint.pause();
  });
  const resume = new TaskCheckpoint(directory, 'refresh', { ...query, queries: [b, added] }, true);
  const work = resume.getRefreshWork([b, added]);
  assert.deepEqual(work.pendingUrls, [b.url]);
  assert.deepEqual(
    work.committedResults.map((entry) => entry.requestedUrl),
    [a.url]
  );
  assert.throws(() => resume.getRefreshWork([{ ...b, checkIn: '2026-12-15' }]), /查询条件已变化/);
  resume.pause();
  assert.deepEqual(
    new TaskCheckpoint(directory, 'refresh', { ...query, queries: [b] }, true).getRefreshWork([b])
      .pendingUrls,
    [b.url]
  );
});

for (const cancelled of [false, true]) {
  test(`checkpoint flags reflect durable commit (cancelled=${cancelled})`, async (t) => {
    const { file, directory } = fixture(t);
    const {
      TaskCheckpoint,
      fingerprint,
      markCheckpointWritten
    } = require('../scraper/src/task-checkpoint');
    const key = fingerprint('hotel');
    const query = { url: 'sample' };
    const checkpoint = new TaskCheckpoint(directory, 'task', query);
    checkpoint.record(key, { result: { success: true, pageSnapshot: { capture_complete: true } } });
    checkpoint.pause();
    const controller = new AbortController();
    const running = withStoreTransaction(
      async () => {
        stagedPrice(file, 200);
        checkpoint.markWritten(key);
        markCheckpointWritten(directory, 'task', key);
        const pending = new TaskCheckpoint(directory, 'task', query, true);
        assert.equal(pending.get(key).result.resumedFromCheckpoint, false);
        if (cancelled) controller.abort();
      },
      { signal: controller.signal }
    );
    if (cancelled) await assert.rejects(running, { name: 'AbortError' });
    else await running;
    const reopened = new TaskCheckpoint(directory, 'task', query, true);
    assert.equal(reopened.get(key).result.resumedFromCheckpoint, !cancelled);
  });
}
