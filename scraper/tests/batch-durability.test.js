const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { TaskCheckpoint, fingerprint, markCheckpointWritten } = require('../src/task-checkpoint');
const { writeJsonFileAsync } = require('../src/utils');
const { applyReviewedOutput } = require('../src/cli/reviewed-output');
const { assertSafeWriteResult } = require('../../src/main/ai/scraper-task-input');
const { getCompareAppStorePath } = require('../src/compare-app-bridge');
const { checkpointSelection } = require('../src/task-checkpoint');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-durable-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function complete(fields = {}) {
  return { success: true, pageSnapshot: { capture_complete: true }, ...fields };
}

test('resume binds normalized URL filters, all URL inputs, price limits and address, and migrates only proven legacy results', (t) => {
  const directory = fixture(t);
  const url = 'https://hotels.ctrip.com/hotels/detail/?hotelId=100';
  const selection = (args) =>
    checkpointSelection(args, {}, args.addressQuery || args['address-query'] || '');
  const baseline = selection({
    listUrl: url,
    listUrlFilters: { priceMax: 600 },
    perPersonDailyPriceMax: '200',
    addressQuery: '外滩'
  });
  assert.deepEqual(
    baseline,
    selection({
      inputText: url,
      priceMax: 600,
      'per-person-daily-price-max': 200,
      'address-query': '外滩'
    })
  );
  const saved = new TaskCheckpoint(directory, 'policy', {}, false, { selection: baseline });
  saved.beginBatch({ hotelInputs: [] });
  saved.endRun();
  for (const changed of [
    { ...baseline, priceLimit: 150 },
    { ...baseline, listUrlFilters: null },
    { ...baseline, address: '虹桥' },
    { ...baseline, urls: [] }
  ]) {
    assert.throws(
      () => new TaskCheckpoint(directory, 'policy', {}, true, { selection: changed }),
      /筛选条件/
    );
  }
  const old = new TaskCheckpoint(directory, 'legacy', {}),
    a = fingerprint('A'),
    b = fingerprint('B');
  old.record(a, {
    result: complete({ postFilter: { active: false, perPersonDailyPriceMax: null } })
  });
  old.record(b, {
    result: complete({ postFilter: { active: true, removedCount: 1, perPersonDailyPriceMax: 100 } })
  });
  old.pause({ hotelInputs: [], requestedUrls: [url] });
  const manifestFile = path.join(old.directory, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  delete manifest.version;
  manifest.completedKeys = [a, b];
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const orphan = fingerprint('orphan');
  fs.copyFileSync(
    path.join(old.directory, a + '.json'),
    path.join(old.directory, orphan + '.json')
  );
  const policy = selection({ url });
  const recover = () => new TaskCheckpoint(directory, 'legacy', {}, true, { selection: policy });
  const resume = recover();
  assert.ok(resume.get(a));
  assert.equal(resume.get(b), null);
  resume.beginBatch(resume.expandedInputs);
  resume.endRun();
  assert.equal(recover().get(b), null);
  assert.equal(recover().get(orphan), null);
});

test('abrupt first-run exit leaves the frozen queue and only complete items recoverable', (t) => {
  const directory = fixture(t);
  const modulePath = require.resolve('../src/task-checkpoint');
  const script = `
    const {TaskCheckpoint, fingerprint} = require(process.argv[1]);
    const checkpoint = new TaskCheckpoint(process.argv[2],'first',{adults:3});
    checkpoint.beginBatch({hotelInputs:[{url:'A'},{url:'B'}]});
    for (const url of ['A','B'])
      checkpoint.record(fingerprint(url), {result:{success:true,resolvedUrl:url,reportLevel:'off',
        pageSnapshot:{capture_complete:url==='A'},templateSnapshot:{effectiveTemplate:{room_count:3}}}});
    process.exit(19);
  `;
  const child = spawnSync(process.execPath, ['-e', script, modulePath, directory]);
  assert.equal(child.status, 19, child.stderr.toString());
  const query = { adults: 3 };
  const restored = new TaskCheckpoint(directory, 'first', query, true);
  assert.deepEqual(
    restored.expandedInputs.hotelInputs.map((item) => item.url),
    ['A', 'B']
  );
  assert.equal(restored.get(fingerprint('A')).result.restoredFromCheckpoint, true);
  assert.equal(restored.get(fingerprint('B')), null);
  assert.throws(() => new TaskCheckpoint(directory, 'first', { adults: 2 }, true), /查询条件/);
  assert.throws(() => new TaskCheckpoint(directory, 'first', query).beginBatch({}), /exist/i);
  assert.equal(
    new TaskCheckpoint(directory, 'first', query, true, { requireReport: true }).get(
      fingerprint('A')
    ),
    null
  );
  restored.finishBatch();
  const finished = [];
  assert.throws(
    () =>
      new TaskCheckpoint(directory, 'first', query, true, {
        onFinished: (id) => finished.push(id)
      }),
    /已经结束/
  );
  assert.deepEqual(finished, ['first']);
});

test('legacy recovery writes its original quote after another task replaced the public report', (t) => {
  const directory = fixture(t);
  const previous = process.env.HOTEL_COMPARE_APP_DATA_DIR;
  process.env.HOTEL_COMPARE_APP_DATA_DIR = path.join(directory, 'compare');
  t.after(() => {
    if (previous === undefined) delete process.env.HOTEL_COMPARE_APP_DATA_DIR;
    else process.env.HOTEL_COMPARE_APP_DATA_DIR = previous;
  });
  const query = { adults: 3 },
    key = fingerprint('A');
  const taskDir = path.join(directory, 'first');
  fs.mkdirSync(taskDir);
  const sharedPath = path.join(directory, 'batch-item-001-A.json');
  const room = {
    id: 1,
    name: '测试酒店',
    website: 'https://example.invalid/A',
    template_id: 1,
    room_count: 3,
    room_type: '家庭房',
    daily_price: 111
  };
  const original = { hotels: [room] };
  const changed = { hotels: [{ ...room, template_id: 2, daily_price: 222 }] };
  const save = (file, object) => fs.writeFileSync(file, JSON.stringify(object));
  save(sharedPath, changed);
  const legacy = {
    result: complete({
      outputPath: sharedPath,
      eligibleHotels: [room],
      eligibleCount: 1,
      dailyPrice: 111
    }),
    outputPayload: original
  };
  save(path.join(taskDir, key + '.json'), legacy);
  const other = fingerprint('B');
  save(path.join(taskDir, other + '.json'), { result: legacy.result });
  save(path.join(taskDir, 'manifest.json'), {
    queryHash: fingerprint(query),
    completedKeys: [key, other]
  });
  const recovered = new TaskCheckpoint(directory, 'first', query, true, { requireReport: true });
  assert.equal(recovered.get(other), null);
  const item = recovered.get(key).result;
  assert.equal(assertSafeWriteResult(item).ok, true);
  assert.notEqual(item.outputPath, sharedPath);
  const store = getCompareAppStorePath();
  assert.equal(path.dirname(store), process.env.HOTEL_COMPARE_APP_DATA_DIR);
  const latest = path.join(directory, 'latest.json');
  applyReviewedOutput(item.outputPath, latest, new Date().toISOString(), {
    expectedDigest: item.outputDigest
  });
  const stored = JSON.parse(fs.readFileSync(store)).hotels[0];
  assert.equal(stored.rooms[0].daily_price, 111);
  assert.equal(stored.rooms[0].template_id ?? stored.shared.template_id, 1);
  save(item.outputPath, changed);
  assert.throws(
    () =>
      applyReviewedOutput(item.outputPath, latest, new Date().toISOString(), {
        expectedDigest: item.outputDigest
      }),
    /报告已发生变化/
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(sharedPath)), changed);
});

test('another query cannot replace an active manifest before its first visit and concurrent recovery cannot share a writer', (t) => {
  const directory = fixture(t);
  const a = new TaskCheckpoint(directory, 'same', { template: 'a' });
  a.beginBatch({ hotelInputs: [{ url: 'A' }] });
  const manifest = path.join(a.directory, 'manifest.json');
  const before = fs.readFileSync(manifest);
  assert.throws(
    () =>
      new TaskCheckpoint(directory, 'same', { template: 'b' }).pause({
        hotelInputs: [{ url: 'B' }]
      }),
    /exist/i
  );
  assert.throws(
    () => new TaskCheckpoint(directory, 'same', { template: 'a' }, true, { exclusiveResume: true }),
    /正在执行/
  );
  assert.deepEqual(fs.readFileSync(manifest), before);
  a.endRun();
  const resumed = new TaskCheckpoint(directory, 'same', { template: 'a' }, true, {
    exclusiveResume: true
  });
  assert.equal(resumed.expandedInputs.hotelInputs[0].url, 'A');
  resumed.endRun();
});

test('corrupt or missing reports affect only uncommitted items and compact checkpoints omit copied reports', async (t) => {
  const directory = fixture(t);
  const first = new TaskCheckpoint(directory, 'batch', {});
  first.beginBatch({ hotelInputs: [] });
  const cases = ['normal', 'full', 'committed', 'bad-json'];
  for (const name of cases) {
    const key = fingerprint(name);
    const outputPath = path.join(directory, name + '.json');
    const outputPayload = { hotels: [], debug: { text: 'report-only-value' } };
    const measure = await writeJsonFileAsync(outputPath, outputPayload, {
      measure: true,
      pretty: name === 'full',
      digest: true
    });
    first.record(key, {
      result: complete({ outputPath, outputDigest: measure.digest }),
      outputPayload
    });
    const savedEntry = fs.readFileSync(path.join(first.directory, key + '.json'), 'utf8');
    assert.ok(!savedEntry.includes('report-only-value'));
    if (name === 'full') fs.writeFileSync(outputPath, '{}');
    if (name === 'committed') {
      markCheckpointWritten(directory, 'batch', key);
      fs.unlinkSync(outputPath);
    }
    if (name === 'bad-json') fs.writeFileSync(path.join(first.directory, key + '.json'), '{');
  }
  const reopened = new TaskCheckpoint(directory, 'batch', {}, true);
  assert.equal(reopened.get(fingerprint('normal')).outputPayload.debug.text, 'report-only-value');
  assert.equal(reopened.get(fingerprint('full')), null);
  assert.equal(reopened.get(fingerprint('committed')).result.resumedFromCheckpoint, true);
  assert.equal(reopened.get(fingerprint('bad-json')), null);
});
