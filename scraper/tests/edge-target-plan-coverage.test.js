const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { load } = require('cheerio');
const { runEdgeTargetCapture } = require('../src/scraper/edge-capture-modules/edge-target-capture');

const twinA = '豪华双床房（全屋智能+小冰箱）';
const twinB = '精品双床房';

function roomResponse(name, prices) {
  return {
    data: {
      roomCount: prices.length,
      roomList: [{ key: '1', subRoomList: prices.map((_, i) => ({ skey: String(i + 1) })) }],
      physicRoomMap: { 1: { id: 1, name, occupancy: 3 } },
      saleRoomMap: Object.fromEntries(
        prices.map((averagePrice, i) => [
          String(i + 1),
          { id: i + 1, averagePrice, mealInfo: { title: ['无早餐', '1份早餐', '2份早餐'][i] } }
        ])
      )
    }
  };
}

// CDP evaluates the production expressions against this local page. Each scenario has
// its own page, clock and response map. Only the layout and the site's I/O are simulated.
async function captureHotel(
  name,
  thirdPlanState,
  { soldOutRoomList = null, hasAdditionalRoom = false } = {}
) {
  const isA = name === twinA;
  const prices = isA ? [397, 441] : [358];
  const url = 'https://hotels.ctrip.com/hotels/detail/?hotelId=' + (isA ? '98397233' : '480053');
  const requests = new Map();
  const publish = (payload) =>
    requests.set(String(requests.size + 1), {
      url: 'https://example.invalid/roomPrice',
      cachedBodyResult: { body: JSON.stringify(payload) }
    });
  if (soldOutRoomList === null)
    publish(roomResponse(name, thirdPlanState === 'preloaded' ? [...prices, 485] : prices));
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
    soldOutRoomList === null
      ? `<section aria-label="hotelRoomList">
    <article><h3>${name}</h3>${prices.map((p, i) => `<div data-saleroom-key="${i + 1}">¥${p} 均</div>`).join('')}
    ${isA ? '<div data-saleroom-key="3" hidden>2份早餐 ¥485 均</div><button>展示额外1个房型价格（¥485起）</button>' : ''}</article>
    ${hasAdditionalRoom ? '<button>展示其余1个房型</button>' : ''}
    <p>以下房间可满足您的部分要求：</p>
    <article><h3>标准双人房</h3><div data-saleroom-key="9">¥251 均</div><button>查看其他房型</button></article>
    </section>`
      : `<section aria-label="hotelRoomList">${soldOutRoomList}</section>`
  );
  const elements = $('*').toArray();
  const actions = [];
  for (const node of elements) {
    const el = $(node);
    Object.defineProperty(node, 'innerText', { get: () => el.text() });
    node.parentElement = node.parent;
    node.getAttribute = (key) => el.attr(key) ?? null;
    node.querySelectorAll = (selector) => el.find(selector).toArray();
    node.closest = (selector) => el.closest(selector).get(0);
    node.contains = (child) => child === node || $.contains(node, child);
    node.compareDocumentPosition = (other) =>
      elements.indexOf(node) < elements.indexOf(other) ? 4 : 2;
    node.getBoundingClientRect = () => ({
      left: 10,
      top: 100,
      bottom: 130,
      width: 180,
      height: el.is('[hidden]') ? 0 : 30
    });
    node.click = () => {
      actions.push(el.text());
      if (!isA || !el.text().includes('展示额外')) return;
      el.text('收起');
      if (thirdPlanState !== 'pending') {
        $('[data-saleroom-key="3"]').removeAttr('hidden');
        if (thirdPlanState === 'priced') publish(roomResponse(name, [...prices, 485]));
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
  const { edgeParseStats, settleStats } = await runEdgeTargetCapture({
    url,
    template: { room_type: '双床房', room_count: 3 },
    roomBlocks: rooms,
    spiderErrorCodes: new Set(),
    requestMeta: requests,
    roomRequestMeta: requests,
    trackedUrls: new Set(),
    sessionId: 'fixture',
    networkTracker: { attach: () => () => {}, bindNavigation() {} },
    perf: { phase: () => ({ end() {}, error() {} }) },
    connection: {
      async send(method, params) {
        if (method === 'Runtime.evaluate')
          return { result: { value: await vm.runInContext(params.expression, context) } };
        assert.ok(['Network.setCacheDisabled', 'Page.navigate'].includes(method), method);
        return {};
      }
    }
  });
  return { actions, rooms, edgeParseStats, settleStats };
}

test('target capture reconciles the advertised A plans and stops immediately on complete B', async () => {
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
