const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createEdgeDomExtractBrowserHelpers,
  collectVisibleSalePlanRows,
  buildSalePlanVerificationExpression
} = require('../src/scraper/edge-capture-modules/dom-extract-browser-script');

function createElement({
  tagName = 'DIV',
  text = '',
  rect = {},
  visible = true,
  className = ''
} = {}) {
  const top = Number(rect.top ?? 0);
  const height = Number(rect.height ?? 40);
  const width = Number(rect.width ?? 240);
  return {
    tagName: tagName.toUpperCase(),
    innerText: text,
    textContent: text,
    className,
    clickCount: 0,
    dispatchedEvents: [],
    getBoundingClientRect() {
      return {
        top,
        left: 0,
        bottom: top + height,
        width: visible ? width : 0,
        height: visible ? height : 0
      };
    },
    click() {
      this.clickCount += 1;
    },
    dispatchEvent(event) {
      this.dispatchedEvents.push(event.type);
    }
  };
}

function createFakeBrowser(elements, bodyText = '') {
  const queryLog = [];
  return {
    queryLog,
    document: {
      body: {
        innerText: bodyText,
        textContent: bodyText
      },
      dispatchEvent() {},
      querySelectorAll(selector) {
        queryLog.push(selector);
        const tags = selector.split(',').map((item) => item.trim().toUpperCase());
        return elements.filter((element) => tags.includes(element.tagName));
      }
    },
    window: {
      getComputedStyle() {
        return { display: '', visibility: '', opacity: '1' };
      }
    }
  };
}

async function withBrowserGlobals(browser, callback) {
  const previous = {
    document: global.document,
    window: global.window,
    Element: global.Element,
    MouseEvent: global.MouseEvent,
    KeyboardEvent: global.KeyboardEvent
  };
  global.document = browser.document;
  global.window = browser.window;
  global.Element = Object;
  global.MouseEvent = class MouseEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  global.KeyboardEvent = class KeyboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  try {
    return await callback(createEdgeDomExtractBrowserHelpers());
  } finally {
    global.document = previous.document;
    global.window = previous.window;
    global.Element = previous.Element;
    global.MouseEvent = previous.MouseEvent;
    global.KeyboardEvent = previous.KeyboardEvent;
  }
}

test('edge DOM browser helper extracts only the room section', () => {
  const helpers = createEdgeDomExtractBrowserHelpers();
  const text = [
    '酒店顶部介绍',
    '选择房间',
    '豪华大床房 2人入住 每晚 ¥388 免费取消',
    '高级双床房 2人入住 每晚 ¥428 预订',
    '酒店政策',
    '入住时间 14:00 后'
  ].join('\n');

  const section = helpers.extractRoomSection(text);

  assert.match(section, /豪华大床房/);
  assert.match(section, /高级双床房/);
  assert.doesNotMatch(section, /酒店政策/);
});

test('sale row can supply missing plan capacity but cannot override its own limit or a different physical card', () => {
  const { verifySalePlanRows } = require('../src/scraper/edge-capture-modules/edge-dom-extract');
  const { normalizeRoomCandidate } = require('../src/scraper/room-logic');
  const makeRoom = () =>
    normalizeRoomCandidate({
      title: '精品双床房',
      price: 358,
      occupancy: 2,
      occupancy_source: 'inferred',
      sale_plan: { physicalRoomId: '8', saleRoomId: '7' }
    });
  const row = {
    saleRoomKey: '7',
    cardName: '精品双床房',
    bedSummary: '1张双人床及1张单人床',
    occupancy: 3,
    current: 358,
    matchStatus: 'full'
  };
  const supplemented = makeRoom();
  verifySalePlanRows([supplemented], { saleRows: [row] });
  assert.deepEqual(
    [supplemented.standard_title, supplemented.occupancy, supplemented.occupancy_source],
    ['家庭房', 3, 'dom']
  );

  for (const [changes, rowChanges, conflict] of [
    [{ occupancy_source: 'sale' }, {}, 'occupancy'],
    [{}, { cardName: '其他房卡' }, 'physical_room'],
    [{ bed_summary: '2张1.5米双人床' }, {}, 'physical_beds']
  ]) {
    const room = normalizeRoomCandidate({ ...makeRoom(), ...changes });
    verifySalePlanRows([room], { saleRows: [{ ...row, ...rowChanges }] });
    assert.ok(room.dom_verification.conflicts.includes(conflict));
    assert.equal(room.occupancy, 2);
  }

  const ambiguous = makeRoom();
  verifySalePlanRows([ambiguous], { saleRows: [row] }, [
    ambiguous,
    { ...ambiguous, sale_plan: { physicalRoomId: '9', saleRoomId: '7' } }
  ]);
  assert.equal(ambiguous.dom_verification.reason, 'ambiguous_plan_key');
  assert.equal(ambiguous.occupancy, 2);
});

test('three-person opaque rows use a complete card and a unique visible quote, independent of occupancy', () => {
  const { verifySalePlanRows } = require('../src/scraper/edge-capture-modules/edge-dom-extract');
  const { normalizeRoomCandidate } = require('../src/scraper/room-logic');
  const cardName = '云居家庭房';
  const makeRoom = (id, price, breakfast) =>
    normalizeRoomCandidate({
      title: cardName,
      price,
      occupancy: 2,
      occupancy_source: 'inferred',
      bed_summary: '1张单人床及1张双人床',
      sale_plan: { physicalRoomId: '1', saleRoomId: id, breakfast },
      match_details: { partition: 'roomList', status: 'unknown' }
    });
  const makeRow = (current, breakfast, occupancy) => ({
    keyKind: 'opaque',
    cardName,
    current,
    breakfast,
    occupancy,
    matchStatus: 'full'
  });
  const rooms = [makeRoom('1', 403, '无早餐'), makeRoom('2', 445, '2份早餐')];
  const rows = [makeRow(445, '2份早餐', 2), makeRow(403, '无早餐', 3)];
  const payload = { saleRows: rows, completeOpaqueCards: [cardName], scope: 'main_room_list' };
  assert.equal(verifySalePlanRows(rooms, payload, rooms, true), 2);
  assert.deepEqual(
    rooms.map((room) => room.occupancy),
    [3, 2]
  );
  assert.ok(rooms.every((room) => room.dom_verification.method === 'visible_card_price_breakfast'));

  const conflict = { ...makeRoom('1', 403, '无早餐'), occupancy: 3, occupancy_source: 'sale' };
  verifySalePlanRows(
    [conflict],
    { ...payload, saleRows: [makeRow(403, '无早餐', 2)] },
    [conflict],
    true
  );
  assert.ok(conflict.dom_verification.conflicts.includes('occupancy'));

  for (const [peers, visible, complete] of [
    [[makeRoom('2', 403, '无早餐')], [rows[1], { ...rows[1], occupancy: 2 }], true],
    [[makeRoom('2', 403, '')], [rows[1], makeRow(403, '2份早餐', 2)], true],
    [[], [rows[1]], false],
    [[], [{ ...rows[1], matchStatus: 'unknown' }], true],
    [[], [makeRow(404, '无早餐', 3)], true],
    [
      [
        {
          ...makeRoom('2', 445, '2份早餐'),
          sale_plan: { physicalRoomId: '9', saleRoomId: '2', breakfast: '2份早餐' }
        }
      ],
      rows,
      true
    ]
  ]) {
    const target = makeRoom('1', 403, '无早餐');
    assert.equal(
      verifySalePlanRows(
        [target],
        { ...payload, saleRows: visible, completeOpaqueCards: complete ? [cardName] : [] },
        [target, ...peers],
        true
      ),
      0
    );
    assert.equal(target.dom_verification.requires_occupancy_review, true);
  }
});

test('a cached three-person capture cannot revive a conflicting or ambiguous family quote', async () => {
  const {
    extractEdgeDomRoomCandidates
  } = require('../src/scraper/edge-capture-modules/edge-dom-extract');
  const {
    normalizeRoomCandidate,
    mergeRoomCandidates,
    selectMatchingRooms
  } = require('../src/scraper/room-logic');
  const { TaskCaptureCache, rawCaptureKey, captureKey } = require('../src/task-capture-cache');
  const name = '精品双床房';
  const url = 'https://example.invalid/hotel/480053';
  const first = { room_count: 3, room_type: '三人间' };
  const family = { ...first, room_type: '家庭房' };
  const row = {
    keyKind: 'opaque',
    cardName: name,
    current: 358,
    breakfast: '无早餐',
    occupancy: 2,
    matchStatus: 'full'
  };
  const payload = { scope: 'main_room_list', completeOpaqueCards: [name], saleRows: [row] };
  const room = normalizeRoomCandidate({
    title: name,
    bed_summary: '1张双人床及1张单人床',
    occupancy: 3,
    occupancy_source: 'sale',
    price: 358,
    match_details: { partition: 'roomList', status: 'full' },
    sale_plan: { physicalRoomId: '1', saleRoomId: '8', breakfast: '无早餐' }
  });
  for (const count of [1, 2]) {
    const cache = new TaskCaptureCache();
    const rawKey = rawCaptureKey(url, first);
    const rooms = Array.from({ length: count }, () => structuredClone(room));
    await cache.getOrCollect(
      rawKey,
      async () => {
        await extractEdgeDomRoomCandidates({
          connection: { send: async () => ({ result: { value: payload } }) },
          roomBlocks: rooms,
          apiCaptureComplete: true,
          template: first
        });
        // Exercise the same-occupancy cross-type reuse even with complete inventory.
        return {
          raw_room_candidates: mergeRoomCandidates(rooms),
          page_snapshot: { raw_capture_complete: true }
        };
      },
      captureKey(url, first)
    );
    const reused = await cache.getOrCollect(
      rawCaptureKey(url, family),
      () => assert.fail('expected reuse'),
      captureKey(url, family)
    );
    assert.deepEqual(selectMatchingRooms(reused.raw_room_candidates, family), []);
    assert.ok(
      reused.raw_room_candidates.every(
        (candidate) =>
          candidate.dom_verification?.status === 'conflict' ||
          candidate.dom_verification?.requires_occupancy_review
      )
    );
  }
});

test('read-only DOM verification reads scoped sale rows and ignores reference and discount amounts', async () => {
  const sample = require('../../docs/ctrip-logged-in-sample.json');
  const nodes = sample.rows.map((row) => {
    const node = createElement({ text: row.displayText });
    node.closest = () => null;
    node.getAttribute = (name) => (name === 'data-saleroom-key' ? String(row.saleRoomId) : null);
    node.partial = row.partialMatch === 'T';
    node.querySelectorAll = (selector) =>
      selector === '[class~="ic-adult"]'
        ? Array.from({ length: row.adultIcons }, () => createElement())
        : row.conditions
            .filter((text) => /^(?:Current|Original) price/.test(text))
            .map((text) => {
              const price = createElement({ text });
              price.getAttribute = () => text;
              return price;
            });
    return node;
  });
  const marker = createElement({ text: '以下房间可满足您的部分要求：' });
  marker.compareDocumentPosition = (row) => (row.partial ? 4 : 2);
  const root = createElement();
  root.closest = () => null;
  root.querySelectorAll = (selector) => (selector === '[data-saleroom-key]' ? nodes : [marker]);
  const browser = createFakeBrowser([]);
  browser.document.querySelectorAll = (selector) => {
    assert.match(selector, /mainRoomList/);
    return [root];
  };
  Object.defineProperty(browser.document, 'cookie', {
    get() {
      throw new Error('cookie access forbidden');
    }
  });
  await withBrowserGlobals(browser, () => {
    const payload = collectVisibleSalePlanRows(sample.rows.map((row) => String(row.saleRoomId)));
    assert.deepEqual(
      payload.saleRows.map((row) => row.current),
      [276, 319, 205, 226]
    );
    assert.deepEqual(
      payload.saleRows.map((row) => row.original),
      [369, 427, 274, 303]
    );
    assert.deepEqual(
      payload.saleRows.map((row) => row.occupancy),
      [3, 3, 1, 1]
    );
    assert.deepEqual(
      payload.saleRows.map((row) => row.matchStatus),
      ['full', 'full', 'partial', 'partial']
    );
    assert.ok(payload.saleRows.every((row) => row.basis === 'nightly_average'));
    assert.ok(nodes.every((node) => node.clickCount === 0));
    nodes[0].getAttribute = (name) =>
      name === 'data-saleroom-key' ? String(sample.rows[0].saleRoomId) + '_opaque-fixture' : null;
    const unsupported = collectVisibleSalePlanRows(
      sample.rows.map((row) => String(row.saleRoomId))
    );
    assert.equal(unsupported.unsupportedKeyCount, 1);
    assert.equal(unsupported.saleRows.length, 3);
    assert.doesNotMatch(JSON.stringify(unsupported), /opaque-fixture/);
    const name = '样本家庭房';
    const card = { node: root, name };
    const withCard = collectVisibleSalePlanRows([], undefined, {
      hasTargetNames: true,
      getMainRoomRoot: () => root,
      visibleSaleRow: () => true,
      readRoomLayout: () => ({ hasPartialBoundary: true, isPartial: (row) => row.partial }),
      getRoomCard: () => card,
      matchesTargetName: (cardName) => cardName === name,
      readCardBedSummary: () => '1张单人床及1张双人床',
      readRoomPlanCoverage: () => ({ cards: [{ name, visiblePlanCount: 2, extraPlanCount: 0 }] })
    });
    assert.deepEqual(withCard.completeOpaqueCards, [name]);
    assert.equal(withCard.saleRows[0].keyKind, 'opaque');
    assert.equal(withCard.saleRows[0].current, 276);
    assert.equal(withCard.saleRows[0].occupancy, 3);
    assert.doesNotMatch(JSON.stringify(withCard), /opaque-fixture/);
    marker.innerText = '以下房间仅满足您的部分要求：';
    const expression = buildSalePlanVerificationExpression();
    assert.deepEqual(
      eval(expression).saleRows.map((row) => row.matchStatus),
      ['full', 'partial', 'partial']
    );
    assert.doesNotMatch(expression, /\.click\(|cookie|Escape|data-.*(?:encoded|notsatisfied)/);
  });
});

test('a painted rate in a zero-width normal list uses only its own confirmed sibling partition', async () => {
  const { load } = require('cheerio');
  const {
    buildRoomPlanCoverageExpression
  } = require('../src/scraper/edge-capture-modules/room-card-layout');
  const $ = load(`<div id="hotelRoomList"><div data-test-id="mainRoomList" data-width="0">
    <article><h3>精品双床房</h3><span>1张双人床及1张单人床</span>
    <div data-saleroom-key="local-b">无早餐 3人入住 <span aria-label="Current price ¥358">¥358</span></div>
    </article></div><div data-test-id="compensateRoomList" data-width="0"><span class="divider">以下房间可满足您的部分要求：</span>
    <div data-saleroom-key="local-partial">无早餐 2人入住 <span aria-label="Current price ¥251">¥251</span></div>
    </div></div><div data-test-id="mainRoomList" class="duplicate" hidden></div>`);
  const elements = $('*').toArray();
  for (const node of elements) {
    const el = $(node);
    node.parentElement = node.parent?.type === 'tag' ? node.parent : null;
    Object.defineProperty(node, 'innerText', { get: () => el.text() });
    node.getAttribute = (key) => el.attr(key) ?? null;
    node.querySelectorAll = (selector) => el.find(selector).toArray();
    node.querySelector = (selector) => el.find(selector)[0];
    node.closest = (selector) => el.closest(selector)[0];
    node.contains = (other) => node === other || $.contains(node, other);
    node.getBoundingClientRect = () => ({
      width: Number(el.attr('data-width') ?? 200),
      height: 32
    });
    node.compareDocumentPosition = (other) =>
      elements.indexOf(node) < elements.indexOf(other) ? 4 : 2;
  }
  const document = { querySelectorAll: (selector) => $(selector).toArray() };
  const window = { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) };
  const target = { names: ['精品双床房'] };
  const rows = () => eval(buildSalePlanVerificationExpression([], target.names));
  const coverage = () => eval(buildRoomPlanCoverageExpression(target));
  await withBrowserGlobals({ document, window }, () => {
    assert.deepEqual(
      coverage().cards.map((c) => [c.name, c.visiblePlanCount]),
      [['精品双床房', 1]]
    );
    assert.deepEqual(
      rows().saleRows.map((r) => [r.current, r.matchStatus]),
      [[358, 'full']]
    );
    const divider = $('.divider');
    divider.attr('hidden', '');
    assert.equal(rows().saleRows[0].matchStatus, 'unknown');
    divider.removeAttr('hidden');
    $('#hotelRoomList').removeAttr('id');
    assert.equal(rows().saleRows[0].matchStatus, 'unknown');
    $('.duplicate').removeAttr('hidden');
    assert.equal(coverage().scope, 'main_room_list_missing');
    $('.duplicate').attr('hidden', '');
    $('[data-saleroom-key="local-b"]').attr('hidden', '');
    assert.equal(rows().scope, 'main_room_list_missing');
  });
});

test('edge DOM browser helper collects full payload without keeping full page HTML', async () => {
  const trigger = createElement({ tagName: 'BUTTON', text: '更多房型' });
  const roomNode = createElement({
    tagName: 'DIV',
    text: '豪华大床房 2人入住 每晚 ¥388 免费取消 预订',
    rect: { top: 200, height: 80 }
  });
  const bodyText = ['选择房间', '豪华大床房 2人入住 每晚 ¥388 免费取消 预订', '酒店政策'].join(
    '\n'
  );
  const browser = createFakeBrowser([trigger, roomNode], bodyText);

  await withBrowserGlobals(browser, async (helpers) => {
    const payload = await helpers.collectFullDomExtractPayload({ triggerWaitMs: 0 });

    assert.equal(trigger.clickCount, 0);
    assert.equal(payload.bodyHtml, '');
    assert.ok(payload.snippets.some((snippet) => snippet.includes('豪华大床房')));
    assert.equal(browser.queryLog.includes('button, a, div, span'), false);
    assert.equal(browser.queryLog.includes('div, li, section, article'), true);
  });
});

test('edge DOM browser helper collects lightweight title windows from room section', async () => {
  const bodyText = [
    '顶部内容',
    '选择房间',
    '行政大床房 2人入住 每晚 ¥588 免费取消',
    '商务双床房 2人入住 每晚 ¥688 预订',
    '附近的酒店',
    '附近酒店不应进入'
  ].join('\n');
  const browser = createFakeBrowser([], bodyText);

  await withBrowserGlobals(browser, async (helpers) => {
    const payload = helpers.collectLightweightDomExtractPayload();

    assert.match(payload.bodyText, /行政大床房/);
    assert.doesNotMatch(payload.bodyText, /附近酒店不应进入/);
    assert.deepEqual(
      payload.snippets.map((snippet) => /大床房|双床房/.exec(snippet)?.[0]).filter(Boolean),
      ['大床房', '双床房']
    );
  });
});
