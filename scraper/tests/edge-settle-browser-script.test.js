const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildSessionSettleStepExpression,
  buildRoomPlanCoverageExpression,
  createSessionSettleBrowserHelpers
} = require('../src/scraper/edge-capture-modules/session-settle-browser-script');

function createElement({
  tagName = 'DIV',
  text = '',
  className = '',
  attributes = {},
  rect = {},
  scrollHeight = 0,
  clientHeight = 0,
  overflowY = 'visible'
} = {}) {
  const top = Number(rect.top ?? 0);
  const height = Number(rect.height ?? 40);
  const width = Number(rect.width ?? 200);
  const left = Number(rect.left ?? 0);
  return {
    tagName: tagName.toUpperCase(),
    innerText: text,
    textContent: text,
    className,
    onclick: attributes.onclick || null,
    clickCount: 0,
    dispatchedEvents: [],
    scrollHeight,
    clientHeight,
    scrollTop: 0,
    overflowY,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null;
    },
    getBoundingClientRect() {
      return {
        top,
        bottom: top + height,
        left,
        width,
        height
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

function matchesSelector(element, selector) {
  const item = selector.trim();
  if (!item) return false;
  if (item === '*') return true;
  if (item === '[data-saleroom-key]') return element.getAttribute('data-saleroom-key') !== null;
  if (item === '[role="dialog"]') return element.getAttribute('role') === 'dialog';
  const tag = element.tagName.toLowerCase();
  if (/^[a-z][a-z0-9]*$/i.test(item)) {
    return tag === item.toLowerCase();
  }
  const className = String(element.className || '');
  if (item.includes('[class*="close"]')) return className.includes('close');
  if (item.includes('[class*="Close"]')) return className.includes('Close');
  if (item.includes('[class*="overlay"]')) return className.includes('overlay');
  if (item.includes('[class*="Overlay"]')) return className.includes('Overlay');
  if (item.includes('[class*="room"]')) return className.includes('room');
  if (item.includes('[class*="Room"]')) return className.includes('Room');
  if (item.includes('[id*="room"]'))
    return String(element.getAttribute('id') || '').includes('room');
  if (item.includes('[id*="Room"]'))
    return String(element.getAttribute('id') || '').includes('Room');
  if (item === '[role="button"]') return element.getAttribute('role') === 'button';
  if (item === '[role="link"]') return element.getAttribute('role') === 'link';
  if (item === '[aria-expanded]') return element.getAttribute('aria-expanded') !== null;
  if (item === '[data-testid]') return element.getAttribute('data-testid') !== null;
  if (item === '[data-click]') return element.getAttribute('data-click') !== null;
  if (item === '[aria-label="关闭"]') return element.getAttribute('aria-label') === '关闭';
  if (item === '[aria-label="Close"]') return element.getAttribute('aria-label') === 'Close';
  return false;
}

function createFakeBrowser(elements, options = {}) {
  const queryLog = [];
  const bodyText = elements.map((element) => element.innerText || '').join('\n');
  const documentHeight = Number(options.documentHeight || 1600);
  const body = createElement({
    tagName: 'BODY',
    text: bodyText,
    rect: { top: 0, height: documentHeight, width: 1200 },
    scrollHeight: documentHeight,
    clientHeight: 800
  });
  const documentElement = createElement({
    tagName: 'HTML',
    text: bodyText,
    rect: { top: 0, height: documentHeight, width: 1200 },
    scrollHeight: documentHeight,
    clientHeight: 800
  });
  const dispatchedEvents = [];
  const scrollCalls = [];
  const document = {
    body,
    documentElement,
    queryLog,
    dispatchedEvents,
    querySelectorAll(selector) {
      queryLog.push(selector);
      const selectors = selector.split(',').map((item) => item.trim());
      return elements.filter((element) => selectors.some((item) => matchesSelector(element, item)));
    },
    dispatchEvent(event) {
      dispatchedEvents.push(event);
    }
  };
  const window = {
    innerHeight: Number(options.innerHeight || 800),
    innerWidth: Number(options.innerWidth || 1200),
    scrollY: 0,
    pageYOffset: 0,
    scrollCalls,
    scrollTo(target) {
      const top = typeof target === 'object' ? Number(target.top || 0) : Number(target || 0);
      this.scrollY = top;
      this.pageYOffset = top;
      scrollCalls.push(target);
    },
    getComputedStyle(element) {
      return { overflowY: element.overflowY || 'visible' };
    }
  };
  return {
    document,
    window,
    queryLog,
    scrollCalls,
    dispatchedEvents
  };
}

function withBrowserGlobals(browser, callback, roomTarget) {
  const previous = {
    document: global.document,
    window: global.window,
    MutationObserver: global.MutationObserver,
    performance: global.performance,
    MouseEvent: global.MouseEvent,
    KeyboardEvent: global.KeyboardEvent
  };
  global.document = browser.document;
  global.window = browser.window;
  global.MutationObserver = undefined;
  let now = 0;
  global.performance = {
    now: () => {
      now += 3;
      return now;
    }
  };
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
  const restore = () => {
    Object.assign(global, previous);
  };
  try {
    const result = callback(createSessionSettleBrowserHelpers(roomTarget));
    if (result && typeof result.then === 'function') return result.finally(restore);
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

function addMainRoomRoot(browser, elements) {
  const root = createElement({
    text: elements.map((e) => e.innerText).join('\n'),
    rect: { top: 400, height: 400, width: 1000 },
    scrollHeight: 400
  });
  root.closest = () => null;
  root.contains = (element) => elements.includes(element);
  root.querySelectorAll = (selector) =>
    elements.filter((element) =>
      selector.split(',').some((item) => matchesSelector(element, item))
    );
  const query = browser.document.querySelectorAll.bind(browser.document);
  browser.document.querySelectorAll = (selector) =>
    selector.includes('mainRoomList') ? [root] : query(selector);
  return root;
}

test('browser helper locates room section bounds before review content', () => {
  const browser = createFakeBrowser([
    createElement({
      text: '酒店顶部导航',
      rect: { top: 20, height: 40 }
    }),
    createElement({
      className: 'room-card',
      text: '房型 豪华大床房 免费取消 每晚 ¥398 预订',
      rect: { top: 420, height: 120 }
    }),
    createElement({
      className: 'room-card',
      text: '房间 高级双床房 登录看低价 每晚 ¥458 预订',
      rect: { top: 590, height: 120 }
    }),
    createElement({
      text: '住客点评 用户点评',
      rect: { top: 910, height: 80 }
    }),
    createElement({
      text: '附近的酒店 推荐酒店',
      rect: { top: 1160, height: 120 }
    })
  ]);

  withBrowserGlobals(browser, (helpers) => {
    const bounds = helpers.getRoomSectionBounds();
    const stats = helpers.collectStats();

    assert.equal(bounds.detected, true);
    assert.equal(bounds.roomCardCount, 2);
    assert.equal(bounds.nonRoomSectionReachedCount, 1);
    assert.equal(Math.round(bounds.startY), 240);
    assert.equal(Math.round(bounds.endY), 990);
    assert.equal(stats.roomSectionDetectedCount, 1);
    assert.equal(stats.roomCardCount, 2);
  });
});

test('browser helper scans expand buttons only inside the detected room section', () => {
  const insideExpand = createElement({
    tagName: 'BUTTON',
    text: '更多房型价格',
    rect: { top: 500, height: 36, width: 140 }
  });
  const outsideExpand = createElement({
    tagName: 'BUTTON',
    text: '展开全部房型',
    rect: { top: 1180, height: 36, width: 140 }
  });
  const browser = createFakeBrowser([
    createElement({
      className: 'room-card',
      text: '房型 豪华大床房 免费取消 每晚 ¥398 预订',
      rect: { top: 430, height: 100 }
    }),
    insideExpand,
    createElement({
      text: '住客点评 用户点评',
      rect: { top: 860, height: 80 }
    }),
    outsideExpand
  ]);
  addMainRoomRoot(browser, [insideExpand]);

  withBrowserGlobals(browser, (helpers) => {
    const before = helpers.collectStats();
    const stats = helpers.clickExpandButtons();
    const finalStats = helpers.finishStats(before, stats);

    assert.equal(stats.clickedCount, 1);
    assert.equal(stats.explicitCandidateCount, 1);
    assert.equal(stats.fallbackScanCandidateCount, 0);
    assert.equal(stats.genericFallbackScanCount, 0);
    assert.equal(insideExpand.clickCount, 1);
    assert.equal(outsideExpand.clickCount, 0);
    assert.equal(
      browser.queryLog.slice(1).some((selector) => selector.includes('section, article')),
      false
    );
    assert.equal(finalStats.roomSectionDetectedCount, 1);
  });
});

test('an existing dialog prevents room actions without moving the viewport', async () => {
  const dialog = createElement({ attributes: { role: 'dialog' }, text: '房间详情' });
  const button = createElement({ tagName: 'BUTTON', text: '关闭' });
  const browser = createFakeBrowser([dialog, button]);
  browser.window.scrollY = 350;
  await withBrowserGlobals(browser, async () => {
    const expression = buildSessionSettleStepExpression(
      "throw Error('room action ran behind dialog')"
    );
    await eval(expression);
    assert.equal(button.clickCount, 0);
    assert.equal(browser.window.scrollY, 350);
    assert.equal(browser.scrollCalls.length, 0);
  });
});

test('expand dispatches one click and leaves blocked controls eligible for later', () => {
  const button = createElement({ tagName: 'BUTTON', text: '展开全部房型', rect: { top: 400 } });
  const browser = createFakeBrowser([button]);
  addMainRoomRoot(browser, [button]);
  withBrowserGlobals(browser, (helpers) => {
    browser.document.elementFromPoint = () => null;
    button.contains = () => false;
    assert.equal(helpers.clickExpandButtons().clickedCount, 0);
    browser.document.elementFromPoint = () => button;
    button.disabled = true;
    assert.equal(helpers.clickExpandButtons().clickedCount, 0);
    button.disabled = false;
    assert.equal(helpers.clickExpandButtons().clickedCount, 1);
    assert.equal(button.clickCount, 1);
    assert.deepEqual(button.dispatchedEvents, []);
    assert.equal(helpers.clickExpandButtons().clickedCount, 0);
  });
});

test('three expansion types require a visible change and partial rooms are optional', async () => {
  for (const [text, kind, includePartialMatches, expected] of [
    ['展示额外2个房型价格', 'rate_plans', false, 1],
    ['展示其余5个房型', 'remaining_rooms', false, 1],
    ['查看其他房型', 'partial_rooms', false, 0],
    ['查看其他房型', 'partial_rooms', true, 1]
  ]) {
    const button = createElement({ tagName: 'BUTTON', text, rect: { top: 400 } });
    const recommendation = createElement({ tagName: 'BUTTON', text, rect: { top: 400 } });
    const browser = createFakeBrowser([button, recommendation]);
    addMainRoomRoot(browser, [button]);
    button.click = () => {
      button.clickCount++;
      button.innerText = '收起';
    };
    await withBrowserGlobals(browser, async (helpers) => {
      assert.equal(helpers.clickExpandButtons({ includePartialMatches }).clickedCount, expected);
      await helpers.waitForDomIdle(1, 100);
      assert.equal(recommendation.clickCount, 0);
      if (expected)
        assert.deepEqual(browser.window.__ctripExpansionObservations, [{ kind, changed: true }]);
    });
  }
  const unchanged = createElement({
    tagName: 'BUTTON',
    text: '展示其余5个房型',
    rect: { top: 400 }
  });
  const next = createElement({
    tagName: 'BUTTON',
    text: '展示额外2个房型价格',
    rect: { top: 450 }
  });
  const browser = createFakeBrowser([unchanged, next]);
  addMainRoomRoot(browser, [unchanged, next]);
  await withBrowserGlobals(browser, async (helpers) => {
    assert.equal(helpers.clickExpandButtons().clickedCount, 1);
    await helpers.waitForDomIdle(1, 100);
    assert.equal(helpers.clickExpandButtons().clickedCount, 1);
    assert.equal(next.clickCount, 1);
    assert.equal(browser.window.__ctripExpansionObservations[0].changed, false);
  });
});

test('a requested card is expanded first and a sibling update cannot confirm its plans', async () => {
  const button = () =>
    createElement({ tagName: 'BUTTON', text: '展示额外2个房型价格', rect: { top: 460 } });
  const card = (name, key) => {
    const title = createElement({ tagName: 'H3', text: name });
    const toggle = button();
    const keys = [key];
    const node = createElement({ tagName: 'ARTICLE', text: name });
    node.contains = (item) => [title, toggle].includes(item);
    node.querySelectorAll = (selector) =>
      selector === '[data-saleroom-key]'
        ? keys.map((id) => createElement({ attributes: { 'data-saleroom-key': id } }))
        : [];
    toggle.parentElement = node;
    return { node, title, toggle, keys };
  };
  const a = card('云舒大床房', '1');
  const b = card('云居家庭房', '2');
  const c = card('景观家庭房', '3');
  const partial = card('豪华家庭房', '4');
  const marker = createElement({ tagName: 'P', text: '以下房间可满足您的部分要求' });
  marker.compareDocumentPosition = (node) =>
    [partial.title, partial.toggle].includes(node) ? 4 : 2;
  const cards = [a, b, c, partial];
  const elements = [
    a.title,
    a.toggle,
    marker,
    partial.title,
    partial.toggle,
    b.title,
    b.toggle,
    c.title,
    c.toggle
  ];
  const browser = createFakeBrowser(elements);
  const root = addMainRoomRoot(browser, elements);
  root.contains = (item) => elements.includes(item) || cards.some((entry) => entry.node === item);
  cards.forEach(({ node }) => {
    node.parentElement = root;
  });
  await withBrowserGlobals(
    browser,
    async (helpers) => {
      assert.equal(helpers.clickExpandButtons().clickedCount, 1);
      assert.equal(b.toggle.clickCount, 1);
      a.keys.push('5');
      await helpers.waitForDomIdle(1, 100);
      assert.deepEqual(browser.window.__ctripExpansionObservations, [
        { kind: 'rate_plans', changed: false }
      ]);
      assert.equal(helpers.clickExpandButtons().clickedCount, 1);
      assert.equal(c.toggle.clickCount, 1);
      c.keys.push('6');
      await helpers.waitForDomIdle(1, 100);
      assert.equal(browser.window.__ctripExpansionObservations[1].changed, true);
      assert.equal(a.toggle.clickCount + partial.toggle.clickCount, 0);
    },
    { type: '家庭房' }
  );
});

test('a priced offscreen card opens its outstanding ¥485 plan once in its own scroll container', async () => {
  const title = createElement({ tagName: 'H3', text: '豪华双床房（全屋智能+小冰箱）' });
  const target = createElement({ tagName: 'BUTTON', text: '展示额外1个房型价格（¥485起）' });
  const remaining = createElement({ tagName: 'BUTTON', text: '展示其余5个房型' });
  const pane = createElement({
    tagName: 'SECTION',
    overflowY: 'auto',
    clientHeight: 300,
    scrollHeight: 1400,
    rect: { top: 100, height: 300 }
  });
  const plan = (id, text) => createElement({ text, attributes: { 'data-saleroom-key': id } });
  const rows = [plan('11', '无早餐 ¥397 均'), plan('12', '1份早餐 ¥441 均')];
  const elements = [remaining, title, target, pane, ...rows];
  const browser = createFakeBrowser(elements);
  const root = addMainRoomRoot(browser, elements);
  const card = createElement({ tagName: 'ARTICLE' });
  card.contains = (node) => node === target || node === title || rows.includes(node);
  card.querySelectorAll = (selector) => (selector === '[data-saleroom-key]' ? rows : []);
  card.parentElement = pane;
  pane.contains = (node) => node === card || card.contains(node);
  pane.querySelectorAll = () => [];
  pane.parentElement = root;
  root.contains = (node) => node === card || elements.includes(node);
  for (const node of [title, target, ...rows]) node.parentElement = card;
  const rect = target.getBoundingClientRect();
  target.getBoundingClientRect = () => ({ ...rect, top: 1050 - pane.scrollTop });
  target.click = () => {
    target.clickCount++;
    target.innerText = '收起';
    const added = plan('13', '2份早餐 ¥485 均');
    added.parentElement = card;
    rows.push(added);
    elements.push(added);
  };
  const roomTarget = {
    type: '双床房',
    pricedNames: [title.innerText],
    coveredNames: [title.innerText]
  };
  await withBrowserGlobals(
    browser,
    async (helpers) => {
      const observe = () => eval(buildRoomPlanCoverageExpression());
      const expected = (keys, extraPlanCount) => ({
        scope: 'main_room_list',
        ambiguous: false,
        hasRemainingRooms: true,
        remainingRoomCount: 5,
        cards: [
          {
            name: title.innerText,
            visiblePlanCount: keys.length,
            visibleSaleRoomIds: keys,
            extraPlanCount
          }
        ]
      });
      assert.deepEqual(observe(), expected(['11', '12'], 1));
      assert.equal(helpers.clickExpandButtons().clickedCount, 0);
      assert.equal(pane.scrollTop, 0);
      roomTarget.coveredNames = [];
      assert.equal(helpers.clickExpandButtons().clickedCount, 1);
      await helpers.waitForDomIdle(1, 100);
      assert.deepEqual(observe(), expected(['11', '12', '13'], 0));
      assert.deepEqual(browser.window.__ctripExpansionObservations, [
        { kind: 'rate_plans', changed: true }
      ]);
      assert.equal(helpers.clickExpandButtons().clickedCount, 0);
      assert.equal(target.clickCount, 1);
      assert.equal(remaining.clickCount, 0);
      assert.ok(pane.scrollTop > 0);
      assert.equal(browser.scrollCalls.length, 0);
      helpers.restoreRoomView();
      assert.equal(pane.scrollTop, 0);
    },
    roomTarget
  );
});

test('the ¥251 partial room does not add offers or clicks to the ¥358 twin room', async () => {
  const title = createElement({ tagName: 'H3', text: '精品双床房' });
  const row = createElement({ text: '无早餐 ¥358 均', attributes: { 'data-saleroom-key': '21' } });
  const partialHeading = createElement({ tagName: 'P', text: '以下房间仅满足您的部分要求：' });
  const partial = createElement({ tagName: 'H3', text: '标准双人房' });
  const otherRow = createElement({
    text: '无早餐 ¥251 均',
    attributes: { 'data-saleroom-key': '22' }
  });
  const toggle = createElement({ tagName: 'BUTTON', text: '查看其他房型' });
  const elements = [title, row, partialHeading, partial, otherRow, toggle];
  partialHeading.compareDocumentPosition = (node) => (elements.indexOf(node) > 2 ? 4 : 2);
  const browser = createFakeBrowser(elements);
  const root = addMainRoomRoot(browser, elements);
  const card = createElement({ tagName: 'ARTICLE' });
  card.contains = (node) => node === title || node === row;
  card.querySelectorAll = () => [row];
  row.parentElement = card;
  card.parentElement = root;
  await withBrowserGlobals(browser, (helpers) => {
    assert.deepEqual(eval(buildRoomPlanCoverageExpression()), {
      scope: 'main_room_list',
      ambiguous: false,
      cards: [
        {
          name: title.innerText,
          visiblePlanCount: 1,
          visibleSaleRoomIds: ['21'],
          extraPlanCount: 0
        }
      ]
    });
    assert.equal(helpers.clickExpandButtons().clickedCount, 0);
    assert.equal(toggle.clickCount, 0);
    assert.equal(browser.scrollCalls.length, 0);
  });
});

test('remaining rooms is confirmed by a new normal room when the target is absent', async () => {
  const remaining = createElement({
    tagName: 'BUTTON',
    text: '展示其余5个房型',
    rect: { top: 300 }
  });
  const ordinary = createElement({ tagName: 'H3', text: '云舒大床房' });
  const elements = [ordinary, remaining];
  const browser = createFakeBrowser(elements);
  addMainRoomRoot(browser, elements);
  remaining.click = () => {
    remaining.clickCount++;
    elements.push(createElement({ tagName: 'H3', text: '云居家庭房' }));
  };
  await withBrowserGlobals(
    browser,
    async (helpers) => {
      assert.equal(helpers.clickExpandButtons().clickedCount, 1);
      await helpers.waitForDomIdle(1, 100);
      assert.deepEqual(browser.window.__ctripExpansionObservations, [
        { kind: 'remaining_rooms', changed: true }
      ]);
    },
    { type: '家庭房' }
  );
});

test('room scrolling advances by viewport and avoids document bottom', () => {
  const browser = createFakeBrowser([], { documentHeight: 10000 });
  withBrowserGlobals(browser, (helpers) => {
    helpers.scrollRoomViewport();
    assert.equal(browser.window.scrollY, 560);
    helpers.scrollRoomViewport();
    assert.equal(browser.window.scrollY, 1120);
  });
});

test('restore only scrolls back from a position set by the task', () => {
  const browser = createFakeBrowser([], { documentHeight: 10000 });
  browser.window.scrollY = 250;
  withBrowserGlobals(browser, (helpers) => {
    helpers.scrollRoomViewport();
    helpers.restoreRoomView();
    assert.equal(browser.window.scrollY, 250);
    helpers.scrollRoomViewport();
    browser.window.scrollY = 415;
    helpers.restoreRoomView();
    assert.equal(browser.window.scrollY, 415);
  });
});

test('unrelated scroll containers are not used as fallback', () => {
  const unrelated = createElement({
    text: '住客点评列表中的内容',
    overflowY: 'auto',
    scrollHeight: 3000,
    clientHeight: 600
  });
  withBrowserGlobals(createFakeBrowser([unrelated]), (helpers) => {
    assert.deepEqual(helpers.selectLikelyRoomScrollContainers().containers, []);
  });
});

test('first expansion waits for a room offer even when the page shell has stopped changing', async () => {
  const vm = require('node:vm');
  for (const appearsAt of [0, 2100, Infinity]) {
    let elapsed = 0;
    const row = createElement({
      text: '精品双床房 ¥358',
      attributes: { 'data-saleroom-key': '1' }
    });
    const browser = createFakeBrowser([]);
    const root = addMainRoomRoot(browser, []);
    root.querySelectorAll = (selector) =>
      elapsed >= appearsAt && selector === '[data-saleroom-key]' ? [row] : [];
    Object.defineProperty(root, 'innerText', {
      get: () => (elapsed >= appearsAt ? row.innerText : '选择房间')
    });
    const query = browser.document.querySelectorAll.bind(browser.document);
    browser.document.querySelectorAll = (selector) =>
      selector.includes('mainRoomList') && elapsed < Math.min(1000, appearsAt)
        ? []
        : query(selector);
    const expression = buildSessionSettleStepExpression(
      'await waitForDomIdle(180, 3500, { requireRoomContent: true });'
    );
    const result = vm.runInNewContext(expression, {
      document: browser.document,
      window: browser.window,
      Date: { now: () => elapsed },
      setTimeout: (callback, delay) => {
        elapsed += delay;
        queueMicrotask(callback);
      }
    });
    if (Number.isFinite(appearsAt)) {
      await result;
      assert.ok(elapsed >= appearsAt + 180 && elapsed <= appearsAt + 230, String(elapsed));
    } else {
      await assert.rejects(result, /Room settle timeout/);
      assert.equal(elapsed, 3500);
    }
  }
});

test('state wait observes loading completion and delayed room content', async () => {
  const room = createElement({ className: 'room', text: '房型加载中' });
  const browser = createFakeBrowser([room]);
  await withBrowserGlobals(browser, async (helpers) => {
    let loading = true;
    room.getAttribute = (name) => (name === 'aria-busy' && loading ? 'true' : null);
    const timer = setTimeout(() => {
      loading = false;
      room.innerText = '双床房 ¥300';
    }, 60);
    try {
      await helpers.waitForDomIdle(30, 250);
      assert.equal(room.innerText, '双床房 ¥300');
      assert.equal(loading, false);
    } finally {
      clearTimeout(timer);
    }
  });
});

test('permanent loading fails explicitly instead of pretending the page is ready', async () => {
  const room = createElement({ className: 'room', attributes: { 'aria-busy': 'true' } });
  await withBrowserGlobals(createFakeBrowser([room]), async (helpers) => {
    await assert.rejects(helpers.waitForDomIdle(10, 40), /Room settle timeout/);
  });
});

test('room scroll stops at room boundary and does not click below the viewport', () => {
  const room = createElement({ text: '大床房 每晚 ¥300', rect: { top: 500, height: 400 } });
  const button = createElement({ tagName: 'BUTTON', text: '展开全部房型', rect: { top: 1000 } });
  const browser = createFakeBrowser([room, button], { documentHeight: 10000 });
  withBrowserGlobals(browser, (helpers) => {
    assert.equal(helpers.clickExpandButtons().clickedCount, 0);
    helpers.scrollRoomViewport(true);
    assert.equal(browser.window.scrollY, 320);
    // Model fixed document coordinates as a real browser would during scrolling.
    room.getBoundingClientRect = () => ({
      top: 500 - browser.window.scrollY,
      bottom: 900 - browser.window.scrollY,
      width: 200,
      height: 400
    });
    helpers.scrollRoomViewport();
    assert.equal(browser.window.scrollY, 880);
    assert.equal(helpers.scrollRoomViewport(), true);
    assert.equal(browser.window.scrollY, 900);
  });
});

test('serialized browser step leaves collapsed-only controls and navigation untouched', async () => {
  const controls = ['隐藏房型', '收起房型', '服务及设施', '酒店简介'].map((text) =>
    createElement({ tagName: 'BUTTON', text, rect: { top: 400 } })
  );
  await withBrowserGlobals(createFakeBrowser(controls), async () => {
    const expression = buildSessionSettleStepExpression('return clickExpandButtons();');
    const result = await new Function(`return ${expression}`)();
    assert.equal(result.clickedCount, 0);
    assert.ok(controls.every((control) => control.clickCount === 0));
  });
});
