const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { TaskCheckpoint, fingerprint } = require('../src/task-checkpoint');
const { reportDigest } = require('../src/utils');
const { getCompareAppStorePath, appendHotelsToStore } = require('../src/compare-app-bridge');
const { removeHotelGroupsFromStore } = require('../src/compare-app/hotel-merge');
const { expandStoredHotels } = require('../../shared/compare-app/hotel-groups');

test('a crash after the atomic price commit preserves later user edits, deletion and recreation on resume', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-commit-boundary-'));
  const previous = process.env.HOTEL_COMPARE_APP_DATA_DIR;
  process.env.HOTEL_COMPARE_APP_DATA_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.HOTEL_COMPARE_APP_DATA_DIR;
    else process.env.HOTEL_COMPARE_APP_DATA_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const storePath = getCompareAppStorePath();
  assert.equal(path.dirname(storePath), directory);
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const prices = () =>
    Object.fromEntries(
      expandStoredHotels(read(storePath).hotels).map((room) => [room.name, room.daily_price])
    );
  const checkpointDir = path.join(directory, 'progress');
  const query = { adults: 3 },
    task = 'isolated',
    items = ['A', 'B', 'C'].map((name, i) => ({
      name,
      website: 'https://hotels.ctrip.com/hotels/detail/?hotelId=' + (i + 1),
      room_count: 3,
      room_type: '家庭房',
      template_id: 1,
      daily_price: 358
    }));
  appendHotelsToStore([items[2]]);
  const checkpoint = new TaskCheckpoint(checkpointDir, task, query, false, {
    storeIdentity: storePath
  });
  checkpoint.beginBatch({ hotelInputs: items.map((room) => ({ url: room.website })) });
  const jobs = items.map((room, i) => {
    const key = fingerprint(room.website);
    const outputPath = path.join(directory, room.name + '.json');
    const payload =
      i < 2
        ? { hotels: [room] }
        : { hotels: [], post_filter: { removedCount: 1 }, filtered_hotel_reference: room };
    const bytes = JSON.stringify(payload),
      outputDigest = reportDigest(bytes);
    fs.writeFileSync(outputPath, bytes);
    checkpoint.record(key, {
      result: {
        success: true,
        resolvedUrl: room.website,
        outputPath,
        outputDigest,
        eligibleCount: payload.hotels.length,
        pageSnapshot: { capture_complete: true }
      }
    });
    return { key, outputPath, outputDigest, deleteFilteredGroup: i === 2 };
  });
  checkpoint.pause(checkpoint.expandedInputs);
  fs.writeFileSync(path.join(directory, 'jobs.json'), JSON.stringify(jobs));
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      `
    const fs=require('fs'),path=require('path');
    const {withStoreTransaction}=require('./shared/compare-app/store-transaction');
    const {applyReviewedOutput}=require('./scraper/src/cli/reviewed-output');
    const {markCheckpointWritten}=require('./scraper/src/task-checkpoint');
    const [dir,store,task]=process.argv.slice(1);
    const jobs=JSON.parse(fs.readFileSync(path.join(dir,'jobs.json')));
    withStoreTransaction(async()=>{
      for(const j of jobs) {
        applyReviewedOutput(j.outputPath,path.join(dir,'latest.json'),new Date().toISOString(),{expectedDigest:j.outputDigest,deleteFilteredGroup:j.deleteFilteredGroup});
        markCheckpointWritten(path.join(dir,'progress'),task,j.key,store,j.outputDigest);
      }
      return {success:true};
    },{onCommitted:()=>process.exit(29)}).catch(error=>{console.error(error);process.exitCode=1});
  `,
      directory,
      storePath,
      task
    ],
    { cwd: path.resolve(__dirname, '../..'), env: process.env }
  );
  assert.equal(child.status, 29, child.stderr.toString());
  assert.deepEqual(prices(), { A: 358, B: 358 });
  assert.equal(Object.keys(read(storePath).pendingCheckpointReceipts).length, 3);
  assert.ok(
    jobs.every(
      (job) => !read(path.join(checkpointDir, task, job.key + '.json')).result.writeCommitted
    )
  );
  appendHotelsToStore(
    [
      { ...items[0], daily_price: 399 },
      { ...items[2], daily_price: 700 }
    ],
    { overwriteExistingGroup: true }
  );
  removeHotelGroupsFromStore(items[1]);
  fs.unlinkSync(jobs[0].outputPath);
  const missingEntry = path.join(checkpointDir, task, jobs[1].key + '.json');
  const original = fs.readFileSync(missingEntry);
  fs.unlinkSync(missingEntry);
  assert.throws(
    () => new TaskCheckpoint(checkpointDir, task, query, true, { storeIdentity: storePath }),
    /进度缺失/
  );
  fs.writeFileSync(missingEntry, original);
  const restored = new TaskCheckpoint(checkpointDir, task, query, true, {
    storeIdentity: storePath,
    requireReport: true
  });
  for (const job of jobs) assert.equal(restored.get(job.key).result.resumedFromCheckpoint, true);
  assert.deepEqual(prices(), { A: 399, C: 700 });
  assert.equal(read(storePath).pendingCheckpointReceipts, undefined);
  const again = new TaskCheckpoint(checkpointDir, task, query, true, {
    storeIdentity: storePath,
    requireReport: true
  });
  assert.ok(jobs.every((job) => again.get(job.key).result.resumedFromCheckpoint));
});

test('the next commit prunes only receipts for sealed tasks in the same data store', async (t) => {
  const {
    withStoreTransaction,
    readCompareStore,
    saveCompareStore
  } = require('../../shared/compare-app/store-transaction');
  const { markCheckpointWritten } = require('../src/task-checkpoint');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-sealed-receipt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = path.join(dir, 'hotel-data.json'),
    key = fingerprint('room');
  const old = { ['finished:' + key]: key, ['paused:' + key]: key, ['otherStore:' + key]: key };
  fs.writeFileSync(store, JSON.stringify({ hotels: [], pendingCheckpointReceipts: old }));
  for (const [id, data] of Object.entries({
    finished: { finished: true, storeIdentity: store },
    paused: { pausedAt: 1, storeIdentity: store },
    otherStore: { finished: true, storeIdentity: 'different' },
    next: { finished: true, storeIdentity: store }
  })) {
    const folder = path.join(dir, id);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify(data));
  }
  await withStoreTransaction(async () => {
    const value = readCompareStore(store);
    saveCompareStore(store, value);
    markCheckpointWritten(dir, 'next', key, store, key);
    return { success: true };
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(store)).pendingCheckpointReceipts, {
    ['paused:' + key]: key,
    ['otherStore:' + key]: key
  });
});
