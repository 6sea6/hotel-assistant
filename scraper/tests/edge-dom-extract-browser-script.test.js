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
    marker.innerText = '以下房间仅满足您的部分要求：';
    const expression = buildSalePlanVerificationExpression();
    assert.deepEqual(
      eval(expression).saleRows.map((row) => row.matchStatus),
      ['full', 'partial', 'partial']
    );
    assert.doesNotMatch(expression, /\.click\(|cookie|Escape|data-.*(?:encoded|notsatisfied)/);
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
