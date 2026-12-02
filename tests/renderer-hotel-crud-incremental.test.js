const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

globalThis.window = globalThis;
globalThis.performance = { now: () => Date.now() };
globalThis.document = {
  getElementById: (id) => globalThis.__formFields[id] || null,
  activeElement: null
};
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);

let moduleUrl = '';

function writeStub(filePath, content) {
  fs.writeFileSync(filePath, content, 'utf-8');
}

async function loadCrudModule() {
  if (!moduleUrl) {
    // Ensure __testState exists before state.js stub is evaluated
    if (!globalThis.__testState) initTestState([]);

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-crud-incremental-'));
    const sourceDir = path.join(__dirname, '..', 'src', 'renderer', 'modules');

    writeStub(path.join(tempRoot, 'package.json'), '{"type":"module"}\n');

    // Copy the files under test
    fs.copyFileSync(path.join(sourceDir, 'hotel-crud.js'), path.join(tempRoot, 'hotel-crud.js'));
    fs.copyFileSync(
      path.join(sourceDir, 'hotel-state-helpers.js'),
      path.join(tempRoot, 'hotel-state-helpers.js')
    );
    fs.copyFileSync(
      path.join(sourceDir, 'hotel-derived.js'),
      path.join(tempRoot, 'hotel-derived.js')
    );
    fs.copyFileSync(path.join(sourceDir, 'debug-log.js'), path.join(tempRoot, 'debug-log.js'));

    // Stub: state.js
    writeStub(
      path.join(tempRoot, 'state.js'),
      `
      export const state = globalThis.__testState;
      export const TEMPLATE_SELECT_BATCH_SIZE = 180;
      export function setHotels(h) { state.hotels = h; }
      export function setTemplates(t) { state.templates = t; }
      export function setSettings(s) { state.settings = s; }
      export function clearSelectedHotels() { state.selectedHotels.clear(); }
      export function markVisibleHotelsCacheDirty() { state._visibleHotelsDirty = true; }
      export function getLocalHotelsRevision() { return globalThis.__localHotelsRevision ?? null; }
      export function setLocalHotelsRevision(meta) { globalThis.__localHotelsRevision = meta?.revision ?? null; }
      export function markLocalHotelsRevisionUnknown() { globalThis.__localHotelsRevision = null; }
      export function setResourceLoadState(resource, status, error = '') {
        state.resourceLoadStates[resource] = {
          status,
          error: error instanceof Error ? error.message : String(error || '')
        };
        return state.resourceLoadStates[resource];
      }
      export function getResourceLoadState(resource) { return state.resourceLoadStates[resource]; }
      export function beginMutation(key) {
        if (state.pendingMutations.has(key)) return false;
        state.pendingMutations.add(key);
        return true;
      }
      export function endMutation(key) { state.pendingMutations.delete(key); }
      `
    );

    // Stub: dom-helpers.js
    writeStub(
      path.join(tempRoot, 'dom-helpers.js'),
      `
      export const $ = (id) => globalThis.__formFields[id] || null;
      export function getValue(id) {
        const el = $(id);
        return el ? el.value : '';
      }
      export function setValue(id, v) {
        const el = $(id);
        if (el) el.value = v;
      }
      export function idsEqual(a, b) { return String(a) === String(b); }
      export function normalizeIdValue(v) {
        if (v === null || v === undefined || v === '') return null;
        const t = String(v).trim();
        if (t === '') return null;
        return /^-?\\d+$/.test(t) ? Number(t) : t;
      }
      export function getSelectionKey(id) { return String(id); }
      export function hasDisplayValue(v) { return v !== null && v !== undefined && String(v).trim() !== ''; }
      export function escapeHtml(t) { return String(t); }
      export function iconHtml(name, extraClass = '') { return '<span class="app-icon app-icon-' + name + (extraClass ? ' ' + extraClass : '') + '" aria-hidden="true"></span>'; }
      `
    );

    // Stub: notification.js
    writeStub(
      path.join(tempRoot, 'notification.js'),
      `export function showNotification(msg, type) {
        globalThis.__notifications.push({ msg, type });
      }`
    );

    // Stub: perf.js
    writeStub(
      path.join(tempRoot, 'perf.js'),
      `export function perfStart() {}
       export function perfEnd() {}`
    );

    // Stub: ui-utils.js
    writeStub(
      path.join(tempRoot, 'ui-utils.js'),
      `export function setModalActive() {}
       export function resetBatchDeleteConfirmation() {}
       export function startBatchDeleteConfirmation() {}
       export function syncBatchDeleteButton() {}
       export function scheduleHotelModalFocus() {}
       export function clearFormError() {}
       export function showFormError() {}
       export function setActionButtonBusy() {}`
    );

    // Stub: actions.js
    writeStub(
      path.join(tempRoot, 'actions.js'),
      `export const actions = {
        requestHotelListRender() {},
        renderHotelList() {}
      };`
    );

    // Stub: custom-select.js
    writeStub(path.join(tempRoot, 'custom-select.js'), `export function refreshCustomSelects() {}`);

    moduleUrl = pathToFileURL(path.join(tempRoot, 'hotel-crud.js')).href;
    process.on('exit', () => {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    });
  }

  return import(moduleUrl);
}

// Must be called once before any test to set the initial reference.
// Subsequent calls mutate the same object so ES module bindings stay valid.
function initTestState(hotels = []) {
  if (!globalThis.__testState) {
    globalThis.__testState = {
      hotels: [],
      templates: [],
      settings: {},
      selectedHotels: new Set(),
      currentFilters: {},
      lastEditedPriceField: null,
      hotelTemplateSelectRenderVersion: 0,
      _visibleHotelsDirty: false,
      resourceLoadStates: {
        hotels: { status: 'idle', error: '' },
        templates: { status: 'idle', error: '' },
        settings: { status: 'idle', error: '' }
      },
      pendingMutations: new Set()
    };
  }
  const s = globalThis.__testState;
  s.hotels = hotels.map((h) => ({ ...h }));
  s.templates = [];
  s.settings = {};
  s.selectedHotels = new Set();
  s.currentFilters = {};
  s.lastEditedPriceField = null;
  s.hotelTemplateSelectRenderVersion = 0;
  s._visibleHotelsDirty = false;
  s.resourceLoadStates = {
    hotels: { status: 'idle', error: '' },
    templates: { status: 'idle', error: '' },
    settings: { status: 'idle', error: '' }
  };
  s.pendingMutations = new Set();
  globalThis.__localHotelsRevision = null;
  globalThis.__formFields = {};
  globalThis.__notifications = [];
}

function setFormField(id, value) {
  globalThis.__formFields[id] = { value };
}

function setFormCheckbox(id, checked) {
  globalThis.__formFields[id] = { value: checked ? 'on' : '', checked };
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('saveHotel persistence error preserves form input and permits retry', async () => {
  const { saveHotel } = await loadCrudModule();
  initTestState([]);
  setFormField('hotelName', '待保存宾馆');
  setFormField('notes', '不要丢失输入');
  let attempts = 0;
  window.electronAPI = {
    addHotel: async (hotel) => {
      attempts++;
      return attempts === 1
        ? { success: false, error: 'ENOSPC: 磁盘空间不足' }
        : { ...hotel, id: 123 };
    }
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    await saveHotel();
    assert.equal(globalThis.__testState.hotels.length, 0);
    assert.equal(globalThis.__formFields.hotelName.value, '待保存宾馆');
    assert.equal(globalThis.__formFields.notes.value, '不要丢失输入');
    assert.equal(globalThis.__testState.pendingMutations.size, 0);
    assert.ok(globalThis.__notifications.some((n) => n.type === 'error' && /ENOSPC/.test(n.msg)));
    await saveHotel();
    assert.equal(attempts, 2);
    assert.equal(globalThis.__testState.hotels[0].id, 123);
  } finally {
    console.error = originalError;
  }
});

/* ---- loadHotels ---- */

test('loadHotels reuses unchanged revision without console debug by default', async () => {
  const { loadHotels } = await loadCrudModule();
  initTestState([{ id: 1, name: '缓存宾馆', is_favorite: 0 }]);
  globalThis.__localHotelsRevision = 7;

  const originalDebug = console.debug;
  const debugLogs = [];
  let metaCallCount = 0;
  let getAllWithMetaCallCount = 0;

  window.electronAPI = {
    getHotelsMeta: async () => {
      metaCallCount += 1;
      return { revision: 7, count: 1 };
    },
    getAllHotelsWithMeta: async () => {
      getAllWithMetaCallCount += 1;
      return { hotels: [], revision: 8, count: 0 };
    },
    getAllHotels: async () => []
  };
  console.debug = (...args) => debugLogs.push(args);

  try {
    const hotels = await loadHotels();

    assert.equal(metaCallCount, 1);
    assert.equal(getAllWithMetaCallCount, 0);
    assert.equal(hotels, globalThis.__testState.hotels);
    assert.deepEqual(debugLogs, []);
  } finally {
    console.debug = originalDebug;
  }
});

test('loadHotels keeps existing data and exposes error state when both APIs fail', async () => {
  const { loadHotels } = await loadCrudModule();
  initTestState([{ id: 1, name: '保留宾馆', is_favorite: 0 }]);

  window.electronAPI = {
    getHotelsMeta: async () => {
      throw new Error('meta failed');
    },
    getAllHotelsWithMeta: async () => {
      throw new Error('primary failed');
    },
    getAllHotels: async () => {
      throw new Error('fallback failed');
    }
  };

  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    const hotels = await loadHotels();
    assert.equal(hotels, globalThis.__testState.hotels);
    assert.equal(hotels[0].name, '保留宾馆');
    assert.equal(globalThis.__testState.resourceLoadStates.hotels.status, 'error');
    assert.match(globalThis.__testState.resourceLoadStates.hotels.error, /fallback failed/);
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
});

/* ---- saveHotel ---- */

test('saveHotel add success does not call getAllHotels', async () => {
  const { saveHotel } = await loadCrudModule();
  initTestState([]);
  globalThis.__testState.templates = [];

  setFormField('hotelId', '');
  setFormField('hotelName', '新宾馆');
  setFormField('hotelTemplateSelect', '');
  setFormField('hotelAddress', '');
  setFormField('hotelWebsite', '');
  setFormField('totalPrice', '');
  setFormField('dailyPrice', '');
  setFormField('checkInDate', '');
  setFormField('checkOutDate', '');
  setFormField('days', '');
  setFormField('ctripScore', '');
  setFormField('ctripDiamondLevel', '2');
  setFormField('destination', '');
  setFormField('distance', '');
  setFormField('subwayStation', '');
  setFormField('subwayDistance', '');
  setFormField('transportTime', '');
  setFormField('busRoute', '');
  setFormField('roomType', '');
  setFormField('originalRoomType', '');
  setFormField('roomCount', '1');
  setFormField('roomArea', '');
  setFormField('notes', '');
  setFormCheckbox('isFavorite', false);

  const addedHotel = { id: 100, name: '新宾馆', is_favorite: 0 };
  let addCallCount = 0;
  let getAllCallCount = 0;
  let addedPayload = null;

  window.electronAPI = {
    addHotel: async (hotel) => {
      addCallCount++;
      addedPayload = hotel;
      return addedHotel;
    },
    updateHotel: async () => null,
    deleteHotel: async () => ({ success: true }),
    getAllHotels: async () => {
      getAllCallCount++;
      return [];
    }
  };

  await saveHotel();
  await flushMicrotasks();

  assert.equal(addCallCount, 1);
  assert.equal(addedPayload.ctrip_diamond_level, 2);
  assert.equal(getAllCallCount, 0, 'getAllHotels should not be called on success');
  assert.equal(globalThis.__testState.hotels.length, 1);
  assert.equal(globalThis.__testState.hotels[0].name, '新宾馆');
});

test('saveHotel update success does not call getAllHotels', async () => {
  const { saveHotel } = await loadCrudModule();
  initTestState([{ id: 1, name: '旧名', is_favorite: 0 }]);

  setFormField('hotelId', '1');
  setFormField('hotelName', '新名');
  setFormField('hotelTemplateSelect', '');
  setFormField('hotelAddress', '');
  setFormField('hotelWebsite', '');
  setFormField('totalPrice', '');
  setFormField('dailyPrice', '');
  setFormField('checkInDate', '');
  setFormField('checkOutDate', '');
  setFormField('days', '');
  setFormField('ctripScore', '');
  setFormField('destination', '');
  setFormField('distance', '');
  setFormField('subwayStation', '');
  setFormField('subwayDistance', '');
  setFormField('transportTime', '');
  setFormField('busRoute', '');
  setFormField('roomType', '');
  setFormField('originalRoomType', '');
  setFormField('roomCount', '1');
  setFormField('roomArea', '');
  setFormField('notes', '');
  setFormCheckbox('isFavorite', false);

  const updatedHotel = { id: 1, name: '新名', is_favorite: 0 };
  let updateCallCount = 0;
  let getAllCallCount = 0;

  window.electronAPI = {
    addHotel: async () => null,
    updateHotel: async () => {
      updateCallCount++;
      return updatedHotel;
    },
    deleteHotel: async () => ({ success: true }),
    getAllHotels: async () => {
      getAllCallCount++;
      return [];
    }
  };

  await saveHotel();
  await flushMicrotasks();

  assert.equal(updateCallCount, 1);
  assert.equal(getAllCallCount, 0, 'getAllHotels should not be called on success');
  assert.equal(globalThis.__testState.hotels.length, 1);
  assert.equal(globalThis.__testState.hotels[0].name, '新名');
});

test('editing an unverified quote retains its evidence until a nightly rate is entered', async () => {
  const { editHotel, saveHotel, calculateTotalPrice } = await loadCrudModule();
  const { normalizeHotelPayload } = require('../src/main/domain/hotel-normalizer');
  const quote = { basis: 'display_unknown', current: 380 };
  let saved = normalizeHotelPayload({ id: 7, name: '测试酒店', days: 2, price_details: quote });
  initTestState([saved]);
  for (const id of ['hotelId', 'hotelName', 'days', 'dailyPrice', 'totalPrice', 'notes']) {
    setFormField(id, '');
  }
  window.electronAPI = {
    updateHotel: async (payload) => (saved = normalizeHotelPayload(payload, saved))
  };

  editHotel(7);
  setFormField('notes', '只修改备注');
  await saveHotel();
  assert.equal(saved.notes, '只修改备注');
  assert.equal(saved.daily_price, null);
  assert.deepEqual(saved.price_details, quote);

  editHotel(7);
  setFormField('dailyPrice', '290');
  calculateTotalPrice();
  await saveHotel();
  assert.equal(saved.daily_price, 290);
  assert.equal(saved.total_price, 580);
  assert.equal(saved.price_details, null);
  assert.equal(globalThis.__testState.hotels[0]._derived.dailyPriceNumber, 290);
});

test('saveHotel { success:false } does not pollute state.hotels', async () => {
  const { saveHotel } = await loadCrudModule();
  const original = { id: 1, name: '原始', is_favorite: 0 };
  initTestState([original]);

  setFormField('hotelId', '1');
  setFormField('hotelName', '尝试修改');
  setFormField('hotelTemplateSelect', '');
  setFormField('hotelAddress', '');
  setFormField('hotelWebsite', '');
  setFormField('totalPrice', '');
  setFormField('dailyPrice', '');
  setFormField('checkInDate', '');
  setFormField('checkOutDate', '');
  setFormField('days', '');
  setFormField('ctripScore', '');
  setFormField('destination', '');
  setFormField('distance', '');
  setFormField('subwayStation', '');
  setFormField('subwayDistance', '');
  setFormField('transportTime', '');
  setFormField('busRoute', '');
  setFormField('roomType', '');
  setFormField('originalRoomType', '');
  setFormField('roomCount', '1');
  setFormField('roomArea', '');
  setFormField('notes', '');
  setFormCheckbox('isFavorite', false);

  window.electronAPI = {
    addHotel: async () => null,
    updateHotel: async () => ({ success: false, error: '无效的宾馆 ID' }),
    deleteHotel: async () => ({ success: true }),
    getAllHotels: async () => []
  };

  await saveHotel();
  await flushMicrotasks();

  assert.equal(globalThis.__testState.hotels.length, 1);
  assert.equal(globalThis.__testState.hotels[0].name, '原始');
  const hasSuccessFalse = globalThis.__testState.hotels.some((h) => h.success === false);
  assert.equal(hasSuccessFalse, false, 'state.hotels must not contain { success:false } objects');
  const errNotification = globalThis.__notifications.find((n) => n.type === 'error');
  assert.ok(errNotification, 'should show error notification');
});

/* ---- toggleFavorite ---- */

test('toggleFavorite success does not call getAllHotels', async () => {
  const { toggleFavorite } = await loadCrudModule();
  initTestState([{ id: 1, name: 'A', is_favorite: 0 }]);

  const savedHotel = { id: 1, name: 'A', is_favorite: 1 };
  let updateCallCount = 0;
  let getAllCallCount = 0;

  window.electronAPI = {
    addHotel: async () => null,
    updateHotel: async () => {
      updateCallCount++;
      return savedHotel;
    },
    deleteHotel: async () => ({ success: true }),
    getAllHotels: async () => {
      getAllCallCount++;
      return [];
    }
  };

  await toggleFavorite(1, 0);
  await flushMicrotasks();

  assert.equal(updateCallCount, 1);
  assert.equal(getAllCallCount, 0, 'getAllHotels should not be called on success');
  assert.equal(globalThis.__testState.hotels[0].is_favorite, 1);
});

test('toggleFavorite { success:false } rolls back to previousHotels', async () => {
  const { toggleFavorite } = await loadCrudModule();
  initTestState([{ id: 1, name: 'A', is_favorite: 0 }]);

  window.electronAPI = {
    addHotel: async () => null,
    updateHotel: async () => ({ success: false, error: '失败' }),
    deleteHotel: async () => ({ success: true }),
    getAllHotels: async () => []
  };

  await toggleFavorite(1, 0);
  await flushMicrotasks();

  assert.equal(globalThis.__testState.hotels[0].is_favorite, 0, 'should roll back to original');
  const hasSuccessFalse = globalThis.__testState.hotels.some((h) => h.success === false);
  assert.equal(hasSuccessFalse, false, 'state.hotels must not contain { success:false } objects');
  const errNotification = globalThis.__notifications.find((n) => n.type === 'error');
  assert.ok(errNotification, 'should show error notification');
});

test('toggleFavorite failure restores only favorite and preserves concurrent fields', async () => {
  const { toggleFavorite } = await loadCrudModule();
  initTestState([{ id: 1, name: 'A', notes: '旧备注', is_favorite: 0 }]);

  let rejectUpdate;
  window.electronAPI = {
    updateHotel: () =>
      new Promise((_resolve, reject) => {
        rejectUpdate = reject;
      })
  };

  const pending = toggleFavorite(1, 0);
  await flushMicrotasks();
  globalThis.__testState.hotels[0] = {
    ...globalThis.__testState.hotels[0],
    notes: '并发保存的新备注'
  };
  rejectUpdate(new Error('保存失败'));
  await pending;

  assert.equal(globalThis.__testState.hotels[0].is_favorite, 0);
  assert.equal(globalThis.__testState.hotels[0].notes, '并发保存的新备注');
});

/* ---- deleteHotel ---- */

test('deleteHotel success does not call getAllHotels', async () => {
  const { deleteHotel } = await loadCrudModule();
  initTestState([
    { id: 1, name: 'A', is_favorite: 0 },
    { id: 2, name: 'B', is_favorite: 0 }
  ]);

  let deleteCallCount = 0;
  let getAllCallCount = 0;

  window.electronAPI = {
    addHotel: async () => null,
    updateHotel: async () => null,
    deleteHotel: async () => {
      deleteCallCount++;
      return { success: true, deletedCount: 1 };
    },
    getAllHotels: async () => {
      getAllCallCount++;
      return [];
    }
  };

  await deleteHotel(1);
  await flushMicrotasks();

  assert.equal(deleteCallCount, 1);
  assert.equal(getAllCallCount, 0, 'getAllHotels should not be called on success');
  assert.equal(globalThis.__testState.hotels.length, 1);
  assert.equal(globalThis.__testState.hotels[0].id, 2);
});

test('deleteHotel failure restores deleted row without overwriting concurrent changes', async () => {
  const { deleteHotel } = await loadCrudModule();
  initTestState([
    { id: 1, name: 'A', is_favorite: 0 },
    { id: 2, name: 'B', notes: '旧备注', is_favorite: 0 }
  ]);

  let rejectDelete;
  window.electronAPI = {
    deleteHotel: () =>
      new Promise((_resolve, reject) => {
        rejectDelete = reject;
      })
  };

  const pending = deleteHotel(1);
  await flushMicrotasks();
  globalThis.__testState.hotels[0] = {
    ...globalThis.__testState.hotels[0],
    notes: '并发保存的新备注'
  };
  rejectDelete(new Error('删除失败'));
  await pending;

  assert.deepEqual(
    globalThis.__testState.hotels.map((hotel) => hotel.id),
    [1, 2]
  );
  assert.equal(globalThis.__testState.hotels[1].notes, '并发保存的新备注');
});
