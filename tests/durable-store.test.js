const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron')
    return {
      app: { getPath: () => os.tmpdir(), getVersion: () => '8.9.3' },
      ipcMain: { on() {} }
    };
  return originalLoad.call(this, request, parent, isMain);
};
const DurableStore = require('../src/main/durable-store');
Module._load = originalLoad;
const registerHotelHandlers = require('../src/main/ipc-handlers/hotel-handlers');
const { createHotelRepository } = require('../src/main/repositories/hotel-repository');
const { normalizeHotelPayload } = require('../src/main/domain/hotel-normalizer');
const { readStoreFile, recoverStoreFile } = require('../shared/compare-app/atomic-json');
const { expandStoredHotels } = require('../shared/compare-app/hotel-groups');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-hotel-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new DurableStore({ cwd: directory, name: 'hotel-data', defaults: { hotels: [] } });
  const repo = createHotelRepository({ store, normalizeHotelPayload });
  return { directory, store, repo };
}

test('real electron-store writes durable records before returning and survives reopening', (t) => {
  const { directory, store, repo } = fixture(t);
  const added = repo.add({ name: 'durable hotel' });
  assert.equal(expandStoredHotels(readStoreFile(store.path).hotels)[0].id, added.id);
  assert.equal(repo.getMeta().dirty, false);
  const reopened = new DurableStore({ cwd: directory, name: 'hotel-data' });
  assert.equal(expandStoredHotels(reopened.get('hotels'))[0].name, 'durable hotel');
  assert.ok(fs.existsSync(`${store.path}.bak`));
});

for (const action of [
  'add',
  'update',
  'deleteById',
  'replaceAll',
  'addMany',
  'updateMany',
  'upsertMany',
  'deleteMany'
]) {
  test(`${action} persistence failure restores cache and does not increment revision`, (t) => {
    const { store, repo } = fixture(t);
    const added = repo.add({ name: 'original' });
    const revision = repo.getRevision();
    const original = fs.readFileSync(store.path, 'utf8');
    fs.unlinkSync(`${store.path}.bak`);
    fs.mkdirSync(`${store.path}.bak`);
    const payload = {
      add: { name: 'new' },
      update: { id: added.id, name: 'changed' },
      deleteById: added.id,
      replaceAll: [{ id: 99, name: 'replacement' }],
      addMany: [{ name: 'new' }],
      updateMany: [{ id: added.id, name: 'changed' }],
      upsertMany: [{ id: added.id, name: 'changed' }],
      deleteMany: [added.id]
    }[action];
    assert.throws(() => repo[action](payload));
    assert.equal(fs.readFileSync(store.path, 'utf8'), original);
    assert.equal(repo.getRevision(), revision);
    assert.deepEqual(
      repo.getAll().map((h) => h.name),
      ['original']
    );
    assert.equal(repo.getMeta().dirty, false);
    fs.rmdirSync(`${store.path}.bak`);
    const retried = repo.add({ name: 'retry' });
    assert.ok(repo.getById(retried.id));
  });
}

test('IPC returns a save error instead of a successful record when disk write fails', (t) => {
  const { store, repo } = fixture(t);
  repo.add({ name: 'original' });
  fs.unlinkSync(`${store.path}.bak`);
  fs.mkdirSync(`${store.path}.bak`);
  const handlers = {};
  registerHotelHandlers({
    ipcMain: {
      handle: (channel, handler) => {
        handlers[channel] = handler;
      }
    },
    services: { dataService: { getStore: () => store } }
  });
  const result = handlers['hotel:add'](
    { senderFrame: { url: 'file:///trusted/index.html' } },
    { name: 'unsaved' }
  );
  assert.equal(result.success, false);
  assert.ok(result.error);
  assert.deepEqual(
    repo.getAll().map((h) => h.name),
    ['original']
  );
});

test('recovered JSON can be reopened by actual electron-store', (t) => {
  const { store, directory, repo } = fixture(t);
  repo.add({ name: 'last valid backup' });
  store.set('settings', { theme: 'new' });
  fs.writeFileSync(store.path, '{truncated');
  const recovery = recoverStoreFile(store.path);
  assert.ok(recovery.damagedPath);
  const reopened = new DurableStore({ cwd: directory, name: 'hotel-data' });
  assert.equal(expandStoredHotels(reopened.get('hotels'))[0].name, 'last valid backup');
});

for (const cancel of [false, true]) {
  test(`actual scraper bridge and desktop store preserve manual edits (cancel=${cancel})`, async (t) => {
    const { store, directory, repo } = fixture(t);
    const { createAiService } = require('../src/main/services/ai-service');
    const { appendHotelsToStore } = require('../scraper/src/compare-app-bridge');
    repo.add({ name: 'original' });
    let ready;
    const staged = new Promise((resolve) => {
      ready = resolve;
    });
    let finish;
    const continued = new Promise((resolve) => {
      finish = resolve;
    });
    const service = createAiService({
      dataService: { getStore: () => store, getDataFolderPath: () => directory },
      hotelTaskRunner: async () => {
        const operations = appendHotelsToStore([{ id: 'collected', name: 'collected hotel' }], {
          env: { HOTEL_COMPARE_APP_DATA_DIR: directory }
        });
        ready();
        await continued;
        return { success: true, writeResult: operations };
      }
    });
    const running = service.startTask({});
    await staged;
    assert.equal(
      expandStoredHotels(store.get('hotels')).some((h) => h.id === 'collected'),
      false
    );
    repo.add({ name: 'manual addition' });
    store.set('settings', { ...store.get('settings'), theme: 'manual theme' });
    if (cancel) service.cancelTask();
    finish();
    if (cancel) await assert.rejects(running, { name: 'AbortError' });
    else await running;
    const hotels = repo.getAll();
    assert.ok(hotels.some((h) => h.name === 'manual addition'));
    assert.equal(
      hotels.some((h) => h.id === 'collected'),
      !cancel
    );
    assert.equal(store.get('settings').theme, 'manual theme');
  });
}
