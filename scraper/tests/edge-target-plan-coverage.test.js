const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { load } = require('cheerio');
const { runEdgeTargetCapture } = require('../src/scraper/edge-capture-modules/edge-target-capture');
const {
  extractEdgeDomRoomCandidates,
  hasVerifiedTargetQuotes
} = require('../src/scraper/edge-capture-modules/edge-dom-extract');
const { selectMatchingRooms } = require('../src/scraper/room-logic');
const { buildEligibleRoomRecords } = require('../src/hotel-record');
const { assertSafeWriteResult } = require('../../src/main/ai/scraper-task-input');

const twinA = '豪华双床房（全屋智能+小冰箱）';
const twinB = '精品双床房';

// The physical bed labels, sale occupancy and displayed prices below come from the
// December 2 main-list cards. API field names, IDs and HTML are local test adapters.
const observedBeds = { [twinA]: '2张1.5米双人床', [twinB]: '1张双人床 及 1张单人床' };
const breakfasts = ['无早餐', '1份早餐', '2份早餐'];

function roomResponse(
  name,
  prices,
  { apiBed = '', apiOccupancy = 2, partial = false, offerFields } = {}
) {
  const result = {
    data: {
      roomCount: prices.length,
      roomList: [{ key: '1', subRoomList: prices.map((_, i) => ({ skey: String(i + 1) })) }],
      physicRoomMap: { 1: { id: 1, name, bedInfo: { title: apiBed } } },
      saleRoomMap: Object.fromEntries(
        prices.map((averagePrice, i) => [
          String(i + 1),
          {
            id: i + 1,
            averagePrice,
            guestCount: apiOccupancy,
            mealInfo: { title: breakfasts[i] },
            ...offerFields
          }
        ])
      )
    }
  };
  if (partial) {
    const data = result.data;
    data.compensatedRooms = { roomList: [{ key: '9', subRoomList: [{ skey: '9' }] }] };
    data.physicRoomMap[9] = { id: 9, name: '标准双人房', bedInfo: { title: '2张1.2米单人床' } };
    data.saleRoomMap[9] = {
      id: 9,
      physicalRoomId: 9,
      averagePrice: 251,
      guestCount: 2,
      is_notsatisfied: 'T'
    };
    data.roomCount += 1;
  }
  return result;
}

// CDP evaluates the production expressions against this local page. Each scenario has
// its own page, clock and response map. Only the layout and the site's I/O are simulated.
async function captureHotel(
  name,
  thirdPlanState,
  {
    soldOutRoomList = null,
    hasAdditionalRoom = false,
    card = null,
    html,
    payload,
    additionalResponse,
    finalNotification = false,
    template = { room_type: '双床房', room_count: 2 },
    matchingOptions = {}
  } = {}
) {
  const isA = name === twinA;
  const prices = isA ? [397, 441] : [358];
  const rowKey = (id) => (card ? `visible-${id}` : String(id));
  const response = (ratePrices) => roomResponse(name, ratePrices, card || undefined);
  const url = 'https://hotels.ctrip.com/hotels/detail/?hotelId=' + (isA ? '98397233' : '480053');
  const requests = new Map();
  const publish = (payload, endpoint = 'roomPrice') =>
    requests.set(String(requests.size + 1), {
      url: 'https://example.invalid/' + endpoint,
      status: 200,
      cachedBodyResult: { body: JSON.stringify(payload) }
    });
  if (soldOutRoomList === null)
    publish(payload ?? response(thirdPlanState === 'preloaded' ? [...prices, 485] : prices));
  else
    publish({
      data: {
        roomCount: 0,
        isRoomListSoldOut: true,
        roomList: [],
        saleRoomMap: {},
        physicRoomMap: {}
      }
    });
  const $ = load(
    html ??
      (soldOutRoomList === null
        ? `<section aria-label="hotelRoomList">
    <article><h3>${name}</h3><span>${card?.visibleBed || ''}</span>${prices
      .map(
        (p, i) =>
          `<div data-saleroom-key="${rowKey(i + 1)}"><span>${breakfasts[i]}</span>${card?.visibleOccupancy ? `<span>这间客房最多可容纳${card.visibleOccupancy}位客人，适合您的团队入住</span>` : ''}
       <span aria-label="Current price ¥${p}">¥${p}</span> 均 </div>`
      )
      .join('')}
    ${isA ? `<div data-saleroom-key="${rowKey(3)}" hidden>2份早餐 ¥485 均</div><button>展示额外1个房型价格（¥485起）</button>` : ''}</article>
    ${hasAdditionalRoom ? '<button>展示其余1个房型</button>' : ''}
    <p>以下房间可满足您的部分要求：</p>
    <article><h3>标准双人房</h3><div data-saleroom-key="${rowKey(9)}">¥251 均</div><button>查看其他房型</button></article>
    </section>`
        : `<section aria-label="hotelRoomList">${soldOutRoomList}</section>`)
  );
  if (additionalResponse) publish(additionalResponse.payload, additionalResponse.endpoint);
  const elements = $('*').toArray();
  const actions = [];
  for (const node of elements) {
    const el = $(node);
    Object.defineProperty(node, 'innerText', { get: () => el.text() });
    node.parentElement = node.parent;
    node.getAttribute = (key) => el.attr(key) ?? null;
    node.querySelectorAll = (selector) => el.find(selector).toArray();
    node.querySelector = (selector) => el.find(selector).get(0) || null;
    node.closest = (selector) => el.closest(selector).get(0);
    node.contains = (child) => child === node || $.contains(node, child);
    node.compareDocumentPosition = (other) =>
      elements.indexOf(node) < elements.indexOf(other) ? 4 : 2;
    node.getBoundingClientRect = () => ({
      left: 10,
      top: 100,
      bottom: 130,
      width: el.attr('data-width') == null ? 180 : Number(el.attr('data-width')),
      height: el.closest('[hidden]').length ? 0 : 30
    });
    node.click = () => {
      actions.push(el.text());
      if (!isA || !el.text().includes('展示额外')) return;
      el.text('收起');
      if (thirdPlanState !== 'pending') {
        $(`[data-saleroom-key="${rowKey(3)}"]`).removeAttr('hidden');
        if (thirdPlanState === 'priced') publish(response([...prices, 485]));
      }
    };
  }
  let now = 0;
  const context = vm.createContext({
    location: { href: url },
    document: {
      body: $('body').get(0),
      documentElement: $('html').get(0),
      readyState: 'complete',
      querySelectorAll: (selector) => $(selector).toArray()
    },
    window: {
      innerWidth: 1200,
      innerHeight: 800,
      scrollY: 0,
      getComputedStyle: () => ({}),
      scrollTo: () => actions.push('scroll')
    },
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    setTimeout: (callback, delay) => {
      now += delay;
      queueMicrotask(callback);
    }
  });
  const rooms = [];
  const notificationReads = [];
  const connection = {
    async send(method, params) {
      if (method === 'Network.getResponseBody' && params.requestId === 'notice') {
        notificationReads.push(params.requestId);
        return { body: '{"data":{}}' };
      }
      if (method === 'Runtime.evaluate')
        return { result: { value: await vm.runInContext(params.expression, context) } };
      assert.ok(['Network.setCacheDisabled', 'Page.navigate'].includes(method), method);
      return {};
    }
  };
  const { edgeParseStats, settleStats } = await runEdgeTargetCapture({
    url,
    template,
    matchingOptions,
    roomBlocks: rooms,
    spiderErrorCodes: new Set(),
    requestMeta: requests,
    roomRequestMeta: requests,
    trackedUrls: new Set(),
    sessionId: 'fixture',
    networkTracker: {
      attach: () => () => {
        if (finalNotification)
          requests.set('notice', {
            url: 'https://telemetry.example.test/log.json',
            mimeType: 'application/json',
            status: 200
          });
      },
      bindNavigation() {}
    },
    perf: { phase: () => ({ end() {}, error() {} }) },
    connection
  });
  if (card)
    await extractEdgeDomRoomCandidates({
      connection,
      sessionId: 'fixture',
      url,
      roomBlocks: rooms,
      template,
      matchingOptions,
      apiCaptureComplete: edgeParseStats.fastPathComplete,
      enableAvailabilityScan: true
    });
  return { actions, rooms, edgeParseStats, settleStats, notificationReads };
}

test('target capture reconciles the advertised A plans and stops immediately on complete B', async () => {
  // These two-person synthetic rates isolate plan coverage from three-person bed eligibility.
  for (const [name, thirdPlanState, expectedPrices, complete] of [
    [twinA, 'pending', [397, 441], false],
    [twinA, 'visible', [397, 441], false],
    [twinA, 'priced', [397, 441, 485], true],
    [twinA, 'preloaded', [397, 441, 485], true],
    [twinB, 'pending', [358], true]
  ]) {
    const { actions, rooms, edgeParseStats, settleStats } = await captureHotel(
      name,
      thirdPlanState
    );
    assert.deepEqual(
      actions,
      name === twinA && thirdPlanState !== 'preloaded' ? ['展示额外1个房型价格（¥485起）'] : []
    );
    assert.equal(settleStats.clickedCount, actions.length);
    assert.deepEqual([...new Set(rooms.map((room) => room.price))], expectedPrices);
    assert.equal(edgeParseStats.fastPathComplete, complete);
    assert.equal(edgeParseStats.targetComplete, complete);
    assert.equal(edgeParseStats.captureComplete, complete);
  }
});

test('complete room cards carry their verified coverage into the final network pass', async () => {
  const result = await captureHotel(twinB, 'pending', { finalNotification: true });
  assert.equal(result.edgeParseStats.skippedAncillaryResponseCount, 1);
  assert.equal(result.edgeParseStats.fallbackFullParseUsed, false);
  assert.deepEqual(result.notificationReads, []);
  assert.ok(result.edgeParseStats.captureComplete);
  assert.deepEqual(
    result.rooms.map((room) => room.price),
    [358]
  );
});

test('sold-out inventory requires no contradictory ordinary offer on the page', async () => {
  for (const [cardHtml, complete] of [
    ['<h3>电竞主题房</h3><div data-saleroom-key="17">3人入住 ¥397 均</div>', false],
    ['<h3>当前日期暂无可订房型</h3><div data-saleroom-key="17"></div>', true]
  ]) {
    const { edgeParseStats } = await captureHotel(twinB, 'pending', {
      soldOutRoomList: `<article>${cardHtml}</article>`
    });
    assert.equal(edgeParseStats.observedNormalOffers, !complete);
    assert.equal(edgeParseStats.targetComplete, complete);
    assert.equal(edgeParseStats.captureComplete, complete);
  }
});

test('an outstanding physical room keeps inventory incomplete without reopening a covered rate card', async () => {
  const { actions, edgeParseStats } = await captureHotel(twinA, 'preloaded', {
    hasAdditionalRoom: true
  });
  assert.deepEqual(actions, ['展示其余1个房型']);
  assert.equal(edgeParseStats.captureComplete, false);
});

async function collectRecords(name, roomType, cardOverrides = {}, matchingOptions = {}) {
  const template = {
    room_count: 3,
    room_type: roomType,
    check_in_date: '2026-12-10',
    check_out_date: '2026-12-12'
  };
  const card = {
    visibleBed: observedBeds[name],
    visibleOccupancy: 3,
    apiBed: observedBeds[name],
    apiOccupancy: 3,
    partial: name === twinB,
    ...cardOverrides
  };
  const capture = await captureHotel(name, 'pending', { card, template, matchingOptions });
  const eligible = selectMatchingRooms(capture.rooms, template, matchingOptions);
  const records = buildEligibleRoomRecords(
    template,
    {
      hotel_name:
        name === twinA ? '桔子上海银都路地铁站酒店' : '杨建华大酒店(沪南路芳华路地铁站店)',
      eligible_rooms: eligible
    },
    {},
    template
  );
  const gate = assertSafeWriteResult({
    success: true,
    eligibleCount: records.length,
    eligibleHotels: records,
    pageSnapshot: { capture_complete: capture.edgeParseStats.targetComplete }
  });
  return { ...capture, records, gate };
}

test('B verifies the displayed family quote across sibling sections without caching the extra dictionary rate', async () => {
  const template = { room_count: 3, check_in_date: '2026-12-10', check_out_date: '2026-12-12' };
  const payload = roomResponse(twinB, [358], {
    apiBed: observedBeds[twinB],
    apiOccupancy: 3,
    partial: true
  });
  const data = payload.data;
  data.roomCount = 1;
  delete data.saleRoomMap[1].averagePrice;
  data.saleRoomMap[1].priceInfo = { displayPrice: '¥358' };
  data.saleRoomMap[1].totalPriceInfo = { total: 715 };
  // December 3 counts and visible layout, with local IDs substituted for upstream keys.
  const morePartial = [
    ['商务大床房', 285],
    ['精品大床房', 389]
  ];
  for (const [index, [name, price]] of morePartial.entries()) {
    const key = String(index + 10);
    data.compensatedRooms.roomList.push({ key, subRoomList: [{ skey: key }] });
    data.physicRoomMap[key] = { id: key, name };
    data.saleRoomMap[key] = {
      id: key,
      physicalRoomId: key,
      guestCount: 2,
      priceInfo: { displayPrice: price }
    };
  }
  data.physicRoomMap[12] = { id: 12, name: '未展示房型' };
  data.saleRoomMap[12] = { id: 12, physicalRoomId: 12, priceInfo: { displayPrice: 220 } };
  const html = `<div id="hotelRoomList"><div data-test-id="mainRoomList" data-width="0">
    <article><h3>${twinB}</h3><span>${observedBeds[twinB]}</span><div data-saleroom-key="visible-normal">
    无早餐 这间客房最多可容纳3位客人 <span aria-label="Current price ¥358">¥358</span> 均</div></article></div>
    <div data-test-id="compensateRoomList" data-width="0"><p>以下房间可满足您的部分要求：</p>
    <article><h3>标准双人房</h3><div data-saleroom-key="partial-9">¥251</div></article>
    ${morePartial.map(([name, price]) => `<article hidden><h3>${name}</h3><div data-saleroom-key="partial-${price}">¥${price}</div></article>`).join('')}
    </div></div>`;
  const result = await captureHotel(twinB, 'pending', {
    template,
    card: {},
    payload,
    html,
    additionalResponse: {
      endpoint: 'getHotelRoomPopInfoPCOnline',
      payload: { data: { facilityList: [] } }
    }
  });
  assert.equal(result.edgeParseStats.targetComplete, true);
  assert.equal(result.edgeParseStats.captureComplete, false);
  const eligible = selectMatchingRooms(result.rooms, template);
  assert.equal(hasVerifiedTargetQuotes(result.rooms, template), true);
  assert.equal(
    hasVerifiedTargetQuotes(
      eligible.map((room) => ({
        ...room,
        dom_verification: { status: 'unverified', reason: 'visible_plan_not_found' }
      })),
      template
    ),
    false
  );
  assert.deepEqual(
    eligible.map((r) => [r.standard_title, r.occupancy, r.price, r.dom_verification?.status]),
    [['家庭房', 3, 358, 'corroborated']]
  );
});

test('three-person batch skips the equal-bed A card without expanding its remaining prices', async () => {
  for (const apiBed of [observedBeds[twinA], '']) {
    const result = await collectRecords(twinA, '', { apiBed });
    assert.deepEqual(
      result.rooms.map((room) => room.price),
      [397, 441]
    );
    assert.deepEqual(result.records, []);
    assert.equal(result.gate.ok, false);
    assert.deepEqual(result.actions, []);
    assert.equal(result.edgeParseStats.targetComplete, true);
    assert.equal(result.edgeParseStats.soldOut, false);
  }
});

test('B mixed beds and the three-guest sale are writable only for matching templates', async () => {
  for (const roomType of ['', '家庭房', '双床房']) {
    const result = await collectRecords(twinB, roomType);
    const expectMatch = roomType !== '双床房';
    assert.equal(result.gate.ok, expectMatch, roomType);
    assert.deepEqual(
      result.records.map((r) => [r.original_room_type, r.room_type, r.room_count, r.daily_price]),
      expectMatch ? [[twinB, '家庭房', 3, 358]] : [],
      roomType
    );
    assert.ok(
      result.rooms.some((room) => room.price === 251 && room.match_details.status === 'partial')
    );
  }
});

test('B can qualify from the physical card and its unique sale row when the response omits both facts', async () => {
  const result = await collectRecords(twinB, '家庭房', { apiBed: '', apiOccupancy: null });
  assert.equal(result.gate.ok, true);
  assert.equal(result.records[0].dom_verification.method, 'visible_card_price_breakfast');
  assert.deepEqual(
    result.records.map((r) => [r.original_room_type, r.room_type, r.room_count, r.daily_price]),
    [[twinB, '家庭房', 3, 358]]
  );
});

test('three-person eligibility still respects sale capacity, alternative beds and absent bed details', async () => {
  // Counterfactual variants of B. Each case changes one kind of evidence.
  for (const overrides of [
    { apiOccupancy: 2 },
    {
      visibleOccupancy: 2,
      offerFields: { is_notsatisfied: 'F', tagInfoList: [{ title: '会员专享' }] }
    },
    { visibleBed: observedBeds[twinA] },
    { apiBed: '1张大床或2张单人床', visibleBed: '1张大床或2张单人床' },
    { apiBed: '', visibleBed: '' }
  ]) {
    const result = await collectRecords(twinB, '', overrides);
    assert.deepEqual(result.records, [], JSON.stringify(overrides));
    assert.equal(result.gate.ok, false);
  }
  const fourPerson = { apiOccupancy: 4, visibleOccupancy: 4 };
  const strict = await collectRecords(twinB, '', fourPerson);
  const relaxed = await collectRecords(twinB, '', fourPerson, {
    includeFourPersonRoomsForThreePersonTemplate: true
  });
  assert.deepEqual(strict.records, []);
  assert.deepEqual(
    relaxed.records.map((r) => r.room_count),
    [4]
  );
  assert.equal(relaxed.gate.ok, true);
});
