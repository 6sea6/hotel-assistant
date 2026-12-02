const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { buildCtripListUrl, parseCtripListUrl } = require('../shared/compare-app/ctrip-url-filters');

let taskConsoleModuleUrl = '';
let aiAssistantModuleUrl = '';
let aiAssistantStateModuleUrl = '';
let aiAssistantActionsModuleUrl = '';
let aiTaskPayloadModuleUrl = '';
let listPrefilterModuleUrl = '';
let listPrefilterStateModuleUrl = '';

function readRendererStyles() {
  const rendererDir = path.join(__dirname, '..', 'src', 'renderer');
  const visited = new Set();

  function readCss(relativePath) {
    const normalizedPath = relativePath.replace(/\\/g, '/');
    if (visited.has(normalizedPath)) return '';
    visited.add(normalizedPath);

    const css = fs.readFileSync(path.join(rendererDir, normalizedPath), 'utf8');
    return css.replace(/@import\s+url\('([^']+)'\);/g, (_statement, importPath) =>
      readCss(path.posix.normalize(path.posix.join(path.posix.dirname(normalizedPath), importPath)))
    );
  }

  return readCss('styles.css');
}

async function loadTaskConsoleModule() {
  if (!taskConsoleModuleUrl) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'renderer-ai-task-console-'));
    const sourceDir = path.join(__dirname, '..', 'src', 'renderer', 'modules');
    fs.writeFileSync(path.join(tempRoot, 'package.json'), '{"type":"module"}\n', 'utf-8');
    [
      'ai-task-console.js',
      'ai-task-events.js',
      'ai-task-formatters.js',
      'ai-task-progress.js',
      'ai-task-renderers.js',
      'ai-task-state.js',
      'dom-helpers.js'
    ].forEach((fileName) => {
      fs.copyFileSync(path.join(sourceDir, fileName), path.join(tempRoot, fileName));
    });
    taskConsoleModuleUrl = pathToFileURL(path.join(tempRoot, 'ai-task-console.js')).href;
    process.on('exit', () => {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    });
  }

  return import(taskConsoleModuleUrl);
}

async function loadAiAssistantModules() {
  if (!aiAssistantModuleUrl) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'renderer-ai-assistant-'));
    const sourceDir = path.join(__dirname, '..', 'src', 'renderer', 'modules');
    const sharedDir = path.join(__dirname, '..', 'src', 'shared');
    fs.writeFileSync(path.join(tempRoot, 'package.json'), '{"type":"module"}\n', 'utf-8');
    fs.copyFileSync(
      path.join(sharedDir, 'settings-normalizers.js'),
      path.join(tempRoot, 'settings-normalizers.js')
    );
    [
      'actions.js',
      'ai-assistant.js',
      'ai-task-console.js',
      'ai-task-events.js',
      'ai-task-formatters.js',
      'ai-task-payload.js',
      'ai-task-progress.js',
      'ai-task-queue.js',
      'ai-task-renderers.js',
      'ai-task-state.js',
      'ai-template-picker.js',
      'custom-select.js',
      'dom-helpers.js',
      'notification.js',
      'state.js'
    ].forEach((fileName) => {
      const source = fs
        .readFileSync(path.join(sourceDir, fileName), 'utf8')
        .replace('../../shared/settings-normalizers.js', './settings-normalizers.js');
      fs.writeFileSync(path.join(tempRoot, fileName), source, 'utf8');
    });
    aiAssistantModuleUrl = pathToFileURL(path.join(tempRoot, 'ai-assistant.js')).href;
    aiAssistantStateModuleUrl = pathToFileURL(path.join(tempRoot, 'state.js')).href;
    aiAssistantActionsModuleUrl = pathToFileURL(path.join(tempRoot, 'actions.js')).href;
    aiTaskPayloadModuleUrl = pathToFileURL(path.join(tempRoot, 'ai-task-payload.js')).href;
    process.on('exit', () => {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    });
  }

  const [module, stateModule, actionsModule, payloadModule] = await Promise.all([
    import(aiAssistantModuleUrl),
    import(aiAssistantStateModuleUrl),
    import(aiAssistantActionsModuleUrl),
    import(aiTaskPayloadModuleUrl)
  ]);
  return {
    module,
    state: stateModule.state,
    actions: actionsModule.actions,
    payloadModule
  };
}

async function loadListPrefilterModule() {
  if (!listPrefilterModuleUrl) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'renderer-list-prefilter-'));
    const sourceDir = path.join(__dirname, '..', 'src', 'renderer', 'modules');
    fs.writeFileSync(path.join(tempRoot, 'package.json'), '{"type":"module"}\n', 'utf-8');
    [
      'custom-select.js',
      'dom-helpers.js',
      'list-prefilter-ui.js',
      'modal-templates.js',
      'notification.js',
      'render-scheduler.js',
      'state.js',
      'ui-utils.js'
    ].forEach((fileName) => {
      fs.copyFileSync(path.join(sourceDir, fileName), path.join(tempRoot, fileName));
    });
    listPrefilterModuleUrl = pathToFileURL(path.join(tempRoot, 'list-prefilter-ui.js')).href;
    listPrefilterStateModuleUrl = pathToFileURL(path.join(tempRoot, 'state.js')).href;
    process.on('exit', () => {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    });
  }

  const [module, stateModule] = await Promise.all([
    import(listPrefilterModuleUrl),
    import(listPrefilterStateModuleUrl)
  ]);
  return {
    module,
    state: stateModule.state
  };
}

function createFakeElement(value = '', tagName = 'div') {
  let textContentValue = '';
  const classNames = new Set();
  const element = {
    tagName: tagName.toUpperCase(),
    value,
    checked: false,
    maxLength: 4000,
    children: [],
    attributes: new Map(),
    className: '',
    get innerHTML() {
      return textContentValue
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    },
    set innerHTML(v) {
      textContentValue = v;
      element.children = [];
    },
    get textContent() {
      if (textContentValue) return textContentValue;
      return element.children.map((child) => child.textContent || '').join('');
    },
    set textContent(v) {
      textContentValue = String(v == null ? '' : v);
      element.children = [];
    },
    dataset: {},
    options: [],
    selectedOptions: [],
    classList: {
      add(...names) {
        names.forEach((name) => classNames.add(String(name)));
        element.className = [...classNames].join(' ');
      },
      remove(...names) {
        names.forEach((name) => classNames.delete(String(name)));
        element.className = [...classNames].join(' ');
      },
      toggle(name, force) {
        const normalizedName = String(name);
        const shouldAdd = force === undefined ? !classNames.has(normalizedName) : Boolean(force);
        if (shouldAdd) {
          classNames.add(normalizedName);
        } else {
          classNames.delete(normalizedName);
        }
        element.className = [...classNames].join(' ');
        return shouldAdd;
      },
      contains(name) {
        return classNames.has(String(name));
      }
    },
    setAttribute(name, v) {
      element.attributes.set(name, String(v));
    },
    getAttribute(name) {
      return element.attributes.get(name) || null;
    },
    appendChild(child) {
      element.children.push(child);
      child.parentNode = element;
      return child;
    },
    addEventListener() {},
    querySelector(selector) {
      if (selector.startsWith('.')) {
        const className = selector.slice(1);
        return (
          element.children.find((child) =>
            String(child.className || '')
              .split(/\s+/)
              .includes(className)
          ) || null
        );
      }
      return (
        element.children.find((child) => String(child.tagName || '').toLowerCase() === selector) ||
        null
      );
    },
    remove() {}
  };
  return element;
}

function installAiAssistantDom(inputUrl = '') {
  const elements = new Map();
  [
    'aiHotelUrlInput',
    'aiTemplateSelect',
    'amapApiKeyInput',
    'aiInputCount',
    'aiCtripPriceMin',
    'aiCtripPriceMax',
    'aiCtripSortMode',
    'aiCtripReviewCountMin',
    'aiCtripScoreMin',
    'aiCtripFreeCancel',
    'aiCurrentTaskPanel',
    'aiTaskQueuePanel',
    'aiStartTaskBtn',
    'aiTaskInputLabel',
    'aiTaskInputIcon'
  ].forEach((id) => {
    elements.set(id, createFakeElement(id === 'aiHotelUrlInput' ? inputUrl : ''));
  });

  const starButtons = [2, 3, 4, 5].map((level) => ({
    dataset: { starLevel: String(level) },
    classList: {
      toggle() {}
    },
    setAttribute() {}
  }));
  const setCalls = [];
  const notifications = [];

  global.document = {
    getElementById(id) {
      return elements.get(id) || null;
    },
    querySelectorAll(selector) {
      if (selector === '[data-star-level]') return starButtons;
      return [];
    },
    createElement(tagName) {
      return createFakeElement('', tagName);
    },
    body: {
      appendChild(element) {
        notifications.push(element);
      }
    }
  };
  global.window = {
    setTimeout(callback) {
      queueMicrotask(callback);
      return 1;
    },
    clearTimeout() {},
    electronAPI: {
      setSetting: async (key, value) => {
        setCalls.push([key, value]);
        return { success: true };
      },
      ai: {
        getTaskStatus: async () => ({ running: false, status: 'idle', events: [] }),
        parseCtripListUrl: async (url) => parseCtripListUrl(url),
        buildCtripListUrl: async ({ baseUrl, settings }) => buildCtripListUrl(baseUrl, settings)
      }
    }
  };

  return {
    elements,
    setCalls,
    notifications
  };
}

test('extractCtripUrls reads multiple detail and list URLs from pasted text', async () => {
  const { extractCtripUrls, extractCtripUrl } = await loadTaskConsoleModule();
  const urls = extractCtripUrls(`
    第一家 https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01。
    列表页：https://hotels.ctrip.com/hotels/list?city=2&keyword=test；
    重复 https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01
    非法 https://ctrip.com.evil.example/hotels/list?city=2
  `);

  assert.equal(urls.length, 2);
  assert.match(urls[0], /hotelId=1001/);
  assert.match(urls[1], /hotels\/list/);
  assert.equal(extractCtripUrl(urls.join('\n')), urls[0]);
});

test('extractCtripUrls trims prose after a pasted list URL', async () => {
  const { extractCtripUrls, extractCtripUrl } = await loadTaskConsoleModule();
  const text =
    'https://hotels.ctrip.com/hotels/list?cityId=477&checkin=2026-06-01&checkout=2026-06-02&listFilters=29~1*29*1~3&locale=zh-CN,我将链接输入后显示解析错误';
  const urls = extractCtripUrls(text);

  assert.equal(urls.length, 1);
  assert.equal(
    urls[0],
    'https://hotels.ctrip.com/hotels/list?cityId=477&checkin=2026-06-01&checkout=2026-06-02&listFilters=29~1*29*1~3&locale=zh-CN'
  );
  assert.equal(extractCtripUrl(text), urls[0]);
});

test('AI task event render scheduler batches console renders with requestAnimationFrame', async (t) => {
  const { createRafRenderScheduler } = await loadTaskConsoleModule();
  const originalRequestAnimationFrame = global.requestAnimationFrame;
  const originalCancelAnimationFrame = global.cancelAnimationFrame;
  const callbacks = [];
  let renderCount = 0;

  global.requestAnimationFrame = (callback) => {
    callbacks.push(callback);
    return callbacks.length;
  };
  global.cancelAnimationFrame = () => {};
  t.after(() => {
    global.requestAnimationFrame = originalRequestAnimationFrame;
    global.cancelAnimationFrame = originalCancelAnimationFrame;
  });

  const scheduleRender = createRafRenderScheduler(() => {
    renderCount += 1;
  });

  scheduleRender();
  scheduleRender();
  scheduleRender();
  assert.equal(callbacks.length, 1);
  assert.equal(renderCount, 0);

  callbacks.shift()(123);
  assert.equal(renderCount, 1);
});

test('hasWriteResult understands batch apply summaries', async () => {
  const { hasWriteResult } = await loadTaskConsoleModule();

  assert.equal(
    hasWriteResult({
      batchMode: true,
      appliedCount: 0,
      skippedCount: 2,
      items: []
    }),
    false
  );
  assert.equal(
    hasWriteResult({
      batchMode: true,
      appliedCount: 1,
      skippedCount: 1,
      items: []
    }),
    true
  );
  assert.equal(
    hasWriteResult({
      batchMode: true,
      appliedCount: 0,
      items: [
        {
          writeResult: {
            operation: 'inserted'
          }
        }
      ]
    }),
    true
  );
  assert.equal(
    hasWriteResult([
      {
        itemIndex: 1,
        result: [{ operation: 'skipped' }]
      }
    ]),
    false
  );
  assert.equal(
    hasWriteResult([
      {
        itemIndex: 1,
        result: [{ operation: 'updated' }]
      }
    ]),
    true
  );
});

test('normalizeTaskState keeps batch result display compatible with old fields', async () => {
  const { normalizeTaskState } = await loadTaskConsoleModule();
  const taskState = normalizeTaskState({
    task: {
      submitted: true,
      taskId: 'batch-task-1',
      templateLabel: '武汉模板',
      hotelUrl: 'https://hotels.ctrip.com/hotels/list?city=2',
      result: {
        success: true
      },
      collectResult: {
        success: true,
        batchMode: true,
        batchStats: {
          expandedHotelCount: 3
        },
        hotelName: '第一家酒店',
        eligibleCount: 4,
        eligibleRoomTypes: [
          {
            roomType: '家庭房',
            dailyPrice: 300,
            totalPrice: 900
          }
        ],
        writeResult: {
          batchMode: true,
          appliedCount: 2,
          skippedCount: 1
        }
      }
    },
    events: [],
    inProgress: false
  });

  assert.equal(taskState.status, 'success');
  assert.equal(taskState.result.hotelName, '批量 3 家，本次最终写入 2 家宾馆，4 种房型');
  assert.equal(taskState.result.actualResultText, '批量 3 家，本次最终写入 2 家宾馆，4 种房型');
  assert.equal(taskState.result.isBatchResult, true);
  assert.doesNotMatch(taskState.result.actualResultText, /第一家酒店/);
  assert.doesNotMatch(taskState.result.actualResultText, /可用房型/);
  assert.doesNotMatch(taskState.result.actualResultText, /价格/);
  assert.equal(taskState.result.eligibleCount, 4);
  assert.equal(taskState.result.writeBackStatus, '已写入数据');
});

test('normalizeTaskState renders empty list prefilter as a completed empty result', async () => {
  const { normalizeTaskState } = await loadTaskConsoleModule();
  const taskState = normalizeTaskState({
    task: {
      submitted: true,
      taskId: 'empty-list-task',
      templateLabel: 'cj · 外滩 · 2026-07-30 至 2026-08-02 · 3人',
      result: {
        success: true
      },
      collectResult: {
        success: true,
        batchMode: true,
        emptyListResult: true,
        emptyReason: '未筛选到宾馆，请放宽列表页前筛条件后重试。',
        hotelName: '未筛选到宾馆',
        eligibleCount: 0,
        writeSkipped: true,
        writeSkipReason: '未筛选到宾馆，请放宽列表页前筛条件后重试。',
        batchSummary: {
          inputMode: 'list',
          expandedHotelCount: 0,
          emptyReason: '未筛选到宾馆，请放宽列表页前筛条件后重试。'
        }
      }
    },
    events: [],
    inProgress: false
  });

  assert.equal(taskState.status, 'success');
  assert.equal(taskState.result.hotelName, '未筛选到宾馆');
  assert.equal(taskState.result.actualResultText, '未筛选到宾馆');
  assert.equal(taskState.result.summary, '未筛选到宾馆，请放宽列表页前筛条件后重试。');
  assert.equal(taskState.result.writeBackStatus, '未写入数据');
});

test('normalizeTaskState counts full batch item room types before apply-output summaries', async () => {
  const { normalizeTaskState } = await loadTaskConsoleModule();
  const taskState = normalizeTaskState({
    task: {
      submitted: true,
      taskId: 'batch-task-room-count',
      collectResult: {
        success: true,
        batchMode: true,
        batchStats: {
          expandedHotelCount: 3
        },
        items: [
          {
            index: 1,
            success: true,
            eligibleCount: 2,
            eligibleRoomTypes: [{ roomType: 'A' }, { roomType: 'B' }]
          },
          {
            index: 2,
            success: true,
            eligibleCount: 3,
            eligibleRoomTypes: [{ roomType: 'C' }, { roomType: 'D' }, { roomType: 'E' }]
          },
          {
            index: 3,
            success: true,
            eligibleCount: 4,
            eligibleRoomTypes: [
              { roomType: 'F' },
              { roomType: 'G' },
              { roomType: 'H' },
              { roomType: 'I' }
            ]
          }
        ],
        writeResult: {
          batchMode: true,
          appliedCount: 2,
          skippedCount: 1,
          items: [
            {
              item: {
                index: 1,
                eligibleCount: 2,
                eligibleRoomTypes: [{ roomType: 'A' }, { roomType: 'B' }]
              },
              skipped: false,
              latestApplyResult: {
                eligibleCount: 1,
                eligibleRoomTypes: [{ roomType: 'A' }],
                writeResult: [{ operation: 'inserted' }]
              }
            },
            {
              item: {
                index: 2,
                eligibleCount: 3,
                eligibleRoomTypes: [{ roomType: 'C' }, { roomType: 'D' }, { roomType: 'E' }]
              },
              skipped: false,
              latestApplyResult: {
                eligibleCount: 1,
                eligibleRoomTypes: [{ roomType: 'C' }],
                writeResult: [{ operation: 'inserted' }]
              }
            },
            {
              item: {
                index: 3,
                eligibleCount: 4,
                eligibleRoomTypes: [
                  { roomType: 'F' },
                  { roomType: 'G' },
                  { roomType: 'H' },
                  { roomType: 'I' }
                ]
              },
              skipped: true,
              reason: '未写入'
            }
          ]
        }
      }
    },
    events: [],
    inProgress: false
  });

  assert.equal(taskState.result.actualResultText, '批量 3 家，本次最终写入 2 家宾馆，5 种房型');
});

test('normalizeTaskState exposes skipped batch hotel reasons', async () => {
  const { normalizeTaskState } = await loadTaskConsoleModule();
  const taskState = normalizeTaskState({
    task: {
      submitted: true,
      taskId: 'batch-task-skipped-reasons',
      templateLabel: '武汉模板',
      collectResult: {
        success: true,
        batchMode: true,
        batchStats: {
          expandedHotelCount: 2
        },
        eligibleCount: 3,
        writeResult: {
          batchMode: true,
          appliedCount: 1,
          skippedCount: 1,
          items: [
            {
              item: {
                hotelName: '酒店A',
                eligibleCount: 3
              },
              skipped: false,
              latestApplyResult: {
                writeResult: [{ operation: 'inserted' }]
              }
            },
            {
              item: {
                hotelName: '酒店B'
              },
              skipped: true,
              reason: '所有候选房型都不可取消。'
            }
          ]
        }
      }
    },
    events: [],
    inProgress: false
  });

  assert.equal(taskState.result.skipReasonText, '酒店B：所有候选房型都不可取消');
});

test('normalizeTaskState hides soft Ctrip login prompts after successful collection', async () => {
  const { normalizeTaskState } = await loadTaskConsoleModule();
  const taskState = normalizeTaskState({
    task: {
      submitted: true,
      taskId: 'soft-login-warning-success',
      templateLabel: '实验 · 上海 · 2026-08-01 至 2026-08-02 · 2人',
      startedAt: '2026-06-17T11:16:33.000Z',
      endedAt: '2026-06-17T11:17:10.000Z',
      result: { success: true },
      collectResult: {
        success: true,
        batchMode: true,
        batchStats: { expandedHotelCount: 5 },
        eligibleCount: 30,
        writeResult: {
          batchMode: true,
          appliedCount: 4,
          skippedCount: 1
        }
      }
    },
    events: [
      { type: 'task:start', at: '2026-06-17T11:16:33.000Z' },
      { type: 'template:start', at: '2026-06-17T11:16:33.000Z' },
      { type: 'edge:start', at: '2026-06-17T11:16:33.000Z' },
      {
        type: 'edge:login-required',
        message: '检测到携程登录提示，采集仍会继续尝试',
        details: {
          actionRequired: false,
          reason: '页面出现登录提示',
          instruction: '当前采集浏览器登录态可能无效；请在采集浏览器中登录携程后重新采集。'
        },
        at: '2026-06-17T11:16:49.000Z'
      },
      { type: 'batch:item-done', at: '2026-06-17T11:17:04.000Z' },
      { type: 'transit:done', at: '2026-06-17T11:16:53.000Z' },
      { type: 'write:done', at: '2026-06-17T11:17:10.000Z' },
      { type: 'task:done', at: '2026-06-17T11:17:10.000Z' }
    ],
    inProgress: false
  });

  assert.equal(taskState.status, 'success');
  assert.equal(
    taskState.steps.some((step) => step.key === 'login'),
    false
  );
  assert.equal(
    taskState.steps.some((step) => /登录态可能无效|重新采集/.test(step.detail || '')),
    false
  );
});

test('normalizeTaskState hides edge parallel-disabled detail text', async () => {
  const { normalizeTaskState } = await loadTaskConsoleModule();
  const message =
    '浏览器登录资料正在被 Edge 占用，无法复制并发采集用的临时资料：state/edge-profile/Default/Network/Cookies；本次已改为单浏览器顺序采集。';
  const taskState = normalizeTaskState({
    task: {
      submitted: true,
      taskId: 'parallel-disabled-detail-hidden',
      templateLabel: '实验 · 上海 · 2026-08-01 至 2026-08-02 · 2人',
      startedAt: '2026-06-17T11:16:33.000Z'
    },
    events: [
      { type: 'task:start', at: '2026-06-17T11:16:33.000Z' },
      {
        type: 'edge:parallel-disabled',
        message,
        details: {
          reason: message,
          error: 'EBUSY: resource busy or locked'
        },
        at: '2026-06-17T11:16:34.000Z'
      }
    ],
    inProgress: true
  });

  const edgeStep = taskState.steps.find((step) => step.key === 'edge');
  assert.equal(edgeStep.title, message);
  assert.equal(edgeStep.detail, '');
});

test('renderSummaryCards replaces write status row with skipped hotel reasons only when needed', async () => {
  const { normalizeTaskState, renderSummaryCards } = await loadTaskConsoleModule();
  const originalDocument = global.document;
  global.document = {
    createElement(tagName) {
      return createFakeElement('', tagName);
    }
  };
  try {
    const baseTask = {
      submitted: true,
      taskId: 'batch-task-render-skips',
      templateLabel: '武汉模板',
      collectResult: {
        success: true,
        batchMode: true,
        batchStats: {
          expandedHotelCount: 1
        },
        eligibleCount: 2,
        writeResult: {
          batchMode: true,
          appliedCount: 1,
          skippedCount: 0,
          items: [
            {
              item: {
                hotelName: '酒店A',
                eligibleCount: 2
              },
              skipped: false,
              latestApplyResult: {
                writeResult: [{ operation: 'inserted' }]
              }
            }
          ]
        }
      }
    };
    const noSkipState = normalizeTaskState({
      task: baseTask,
      events: [],
      inProgress: false
    });
    const noSkipHtml = renderSummaryCards(noSkipState, 'success', 'collect');

    assert.doesNotMatch(noSkipHtml, /写入状态/);
    assert.doesNotMatch(noSkipHtml, /跳过原因/);

    const skippedState = normalizeTaskState({
      task: {
        ...baseTask,
        collectResult: {
          ...baseTask.collectResult,
          batchStats: {
            expandedHotelCount: 2
          },
          writeResult: {
            batchMode: true,
            appliedCount: 1,
            skippedCount: 1,
            items: [
              ...baseTask.collectResult.writeResult.items,
              {
                item: {
                  hotelName: '酒店B'
                },
                skipped: true,
                reason: '不符合模板规则。'
              }
            ]
          }
        }
      },
      events: [],
      inProgress: false
    });
    const skippedHtml = renderSummaryCards(skippedState, 'success', 'collect');

    assert.doesNotMatch(skippedHtml, /写入状态/);
    assert.match(skippedHtml, /跳过原因/);
    assert.match(skippedHtml, /酒店B：不符合模板规则/);
    assert.doesNotMatch(skippedHtml, /不符合模板规则。/);
  } finally {
    global.document = originalDocument;
  }
});

test('normalizeTaskState does not expose AI review controls for collection results', async () => {
  const { normalizeTaskState } = await loadTaskConsoleModule();

  const singleTaskState = normalizeTaskState({
    task: {
      submitted: true,
      taskId: 'single-task-1',
      collectResult: {
        success: true,
        batchMode: false,
        hotelName: '测试酒店',
        eligibleCount: 1,
        eligibleRoomTypes: [
          {
            roomType: '家庭房',
            dailyPrice: 300,
            totalPrice: 300
          }
        ],
        writeResult: {
          operation: 'inserted'
        }
      }
    },
    events: [],
    inProgress: false
  });

  const batchTaskState = normalizeTaskState({
    task: {
      submitted: true,
      taskId: 'batch-task-2',
      collectResult: {
        success: true,
        batchMode: true,
        batchStats: {
          expandedHotelCount: 2
        },
        writeResult: {
          batchMode: true,
          appliedCount: 2
        }
      }
    },
    events: [],
    inProgress: false
  });

  assert.equal('canReview' in singleTaskState, false);
  assert.equal('review' in singleTaskState, false);
  assert.equal(singleTaskState.result.actualResultText, '测试酒店，可用房型 1 个');
  assert.doesNotMatch(singleTaskState.result.actualResultText, /价格|总价|¥|300/);
  assert.equal('canReview' in batchTaskState, false);
});

test('normalizeTaskState renders cancelled tasks as cancelled instead of failed', async () => {
  const { normalizeTaskState } = await loadTaskConsoleModule();
  const taskState = normalizeTaskState({
    task: {
      submitted: true,
      taskId: 'cancel-task-1',
      templateLabel: '武汉模板',
      startedAt: '2026-06-01T10:00:00.000Z',
      endedAt: '2026-06-01T10:00:05.000Z',
      cancelled: true,
      error: '任务已取消'
    },
    events: [
      {
        type: 'task:cancel',
        message: '任务已取消',
        at: '2026-06-01T10:00:05.000Z'
      }
    ],
    inProgress: false
  });

  assert.equal(taskState.status, 'cancelled');
  assert.equal(taskState.error.message, '任务已取消');
  assert.deepEqual(taskState.error.suggestions, ['当前采集已中止，本次取消会撤销已经写回的数据。']);
  assert.ok(taskState.steps.some((step) => step.key === 'cancel' && step.title === '任务已取消'));
});

test('normalizeTaskState derives running batch progress stats from events', async () => {
  const { normalizeTaskState } = await loadTaskConsoleModule();
  const events = [
    {
      type: 'batch:start',
      message: '正在批量采集携程酒店页面',
      details: {
        summary: '模式=list，输入URL=1，展开酒店=32'
      }
    },
    ...Array.from({ length: 8 }, (_, index) => ({
      type: 'batch:item-done',
      message: `第 ${index + 1} 家酒店采集完成`,
      details: {}
    })),
    {
      type: 'batch:item-start',
      message: '正在采集第 9/32 家酒店',
      details: {}
    }
  ];

  const taskState = normalizeTaskState({
    task: {
      submitted: true,
      templateLabel: '实验 · 武汉 · 2026-06-01 至 2026-06-02 · 3人',
      hotelUrl: 'https://hotels.ctrip.com/hotels/list?city=477',
      startedAt: '2026-05-16T11:56:34.000Z'
    },
    events,
    inProgress: true
  });

  assert.deepEqual(taskState.progressStats, {
    total: 32,
    completed: 8,
    running: 1,
    pending: 23
  });
});

test('batch progress stat icons use svg and animate the running icon', () => {
  const moduleSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'modules', 'ai-task-renderers.js'),
    'utf8'
  );
  const css = readRendererStyles();

  assert.match(moduleSource, /<svg class="task-progress-stat-icon task-progress-stat-icon-hotel"/);
  assert.match(moduleSource, /<svg class="task-progress-stat-icon task-progress-stat-icon-done"/);
  assert.match(
    moduleSource,
    /<svg class="task-progress-stat-icon task-progress-stat-icon-running loading-icon"/
  );
  assert.match(
    moduleSource,
    /<svg class="task-progress-stat-icon task-progress-stat-icon-pending"/
  );
  assert.match(css, /\.loading-icon\s*\{[\s\S]*animation:\s*spin 1s linear infinite/);
  assert.match(css, /\.task-progress-stat-icon\s*\{[\s\S]*width:\s*22px;[\s\S]*height:\s*22px;/);
});

test('Ctrip list URL reverse sync does not clear saved filters for unknown native listFilters', async () => {
  const inputUrl =
    'https://hotels.ctrip.com/hotels/list?cityId=477&listFilters=29~1*29*1~3*2&locale=zh-CN';
  const { elements, setCalls } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  state.settings = {
    aiCtripPriceMin: 50,
    aiCtripPriceMax: 200,
    aiCtripStarLevels: [4],
    aiCtripSortMode: '',
    aiCtripFreeCancel: false,
    aiCtripReviewCountMin: '',
    aiCtripScoreMin: '',
    aiListDesiredHotelCount: 10
  };

  await module.syncCtripListUrlSettingsFromInput();

  assert.equal(state.settings.aiCtripPriceMin, 50);
  assert.equal(state.settings.aiCtripPriceMax, 200);
  assert.deepEqual(state.settings.aiCtripStarLevels, [4]);
  assert.deepEqual(setCalls, []);
  assert.equal(elements.get('aiCtripPriceMin').value, 50);
});

test('Ctrip list URL reverse sync does not overwrite saved filters with pasted URL filters', async () => {
  const inputUrl =
    'https://hotels.ctrip.com/hotels/list?cityId=477&listFilters=15~Range*15*900~max,16~5*16*5&locale=zh-CN';
  const { elements, setCalls } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  state.settings = {
    aiCtripPriceMin: 600,
    aiCtripPriceMax: 'max',
    aiCtripStarLevels: [4],
    aiCtripSortMode: '',
    aiCtripFreeCancel: false,
    aiCtripReviewCountMin: '',
    aiCtripScoreMin: '',
    aiListDesiredHotelCount: 20
  };

  await module.syncCtripListUrlSettingsFromInput();

  assert.equal(state.settings.aiCtripPriceMin, 600);
  assert.equal(state.settings.aiCtripPriceMax, 'max');
  assert.deepEqual(state.settings.aiCtripStarLevels, [4]);
  assert.deepEqual(setCalls, []);
  assert.equal(elements.get('aiCtripPriceMin').value, 600);
  assert.equal(elements.get('aiCtripPriceMax').value, 'max');
});

test('Ctrip list URL reverse sync does not import pasted known filters when settings are empty', async () => {
  const inputUrl =
    'https://hotels.ctrip.com/hotels/list?cityId=477&listFilters=15~Range*15*900~2400,16~5*16*5,17~6*17*6&locale=zh-CN';
  const { elements, setCalls } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  state.settings = {
    aiCtripPriceMin: '',
    aiCtripPriceMax: '',
    aiCtripStarLevels: [],
    aiCtripSortMode: '',
    aiCtripFreeCancel: false,
    aiCtripReviewCountMin: '',
    aiCtripScoreMin: '',
    aiListDesiredHotelCount: 20
  };

  await module.syncCtripListUrlSettingsFromInput();

  assert.equal(state.settings.aiCtripPriceMin, '');
  assert.equal(state.settings.aiCtripPriceMax, '');
  assert.deepEqual(state.settings.aiCtripStarLevels, []);
  assert.equal(state.settings.aiCtripSortMode, '');
  assert.deepEqual(setCalls, []);
  assert.equal(elements.get('aiCtripPriceMin').value, '');
  assert.equal(elements.get('aiCtripPriceMax').value, '');
  assert.equal(elements.get('aiCtripSortMode').value, '');
});

test('active Ctrip URL filters are merged into list URL without dropping unknown filters', async () => {
  const inputUrl =
    'https://hotels.ctrip.com/hotels/list?cityId=477&listFilters=29~1*29*1~3*2&locale=zh-CN';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  state.settings = {
    aiCtripPriceMin: 50,
    aiCtripPriceMax: 200,
    aiCtripStarLevels: [4],
    aiCtripSortMode: '',
    aiCtripFreeCancel: false,
    aiCtripReviewCountMin: '',
    aiCtripScoreMin: '',
    aiListDesiredHotelCount: 10
  };

  const activeFilters = module.readCtripUrlFilterSettings({ activeOnly: true });
  await module.syncAiCtripListUrlFromSettings();
  const parsed = parseCtripListUrl(elements.get('aiHotelUrlInput').value);

  assert.deepEqual(activeFilters, {
    priceMin: 50,
    priceMax: 200,
    starLevels: [4]
  });
  assert.ok(parsed.listFilterParts.includes('29~1*29*1~3*2'));
  assert.ok(parsed.listFilterParts.includes('15~Range*15*50~200'));
  assert.ok(parsed.listFilterParts.includes('16~4*16*4'));
});

test('active Ctrip URL price filters convert per-person daily price to nightly per-room price by room count only', async () => {
  const inputUrl =
    'https://hotels.ctrip.com/hotels/list?cityId=477&listFilters=29~1*29*1~3*2&locale=zh-CN';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  const template = {
    id: 'tpl-1',
    name: '三晚模板',
    check_in_date: '2026-06-01',
    check_out_date: '2026-06-04',
    room_count: 2
  };
  state.templates = [template];
  state.settings = {
    aiCtripPriceMin: 60,
    aiCtripPriceMax: 300,
    aiCtripStarLevels: [],
    aiCtripSortMode: '',
    aiCtripFreeCancel: false,
    aiCtripReviewCountMin: '',
    aiCtripScoreMin: '',
    aiListDesiredHotelCount: 10
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';

  const activeFilters = module.readCtripUrlFilterSettings({ activeOnly: true, template });
  await module.syncAiCtripListUrlFromSettings({ activeOnly: true, template });
  const parsed = parseCtripListUrl(elements.get('aiHotelUrlInput').value);

  assert.deepEqual(activeFilters, {
    priceMin: 120,
    priceMax: 600
  });
  assert.ok(parsed.listFilterParts.includes('15~Range*15*120~600'));
});

test('active Ctrip URL price max keeps max when converting per-person daily price', async () => {
  const inputUrl = 'https://hotels.ctrip.com/hotels/list?cityId=477&locale=zh-CN';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  const template = {
    id: 'tpl-1',
    name: '三晚模板',
    check_in_date: '2026-06-01',
    check_out_date: '2026-06-04',
    room_count: 2
  };
  state.templates = [template];
  state.settings = {
    aiCtripPriceMin: 60,
    aiCtripPriceMax: 'max',
    aiCtripStarLevels: [],
    aiCtripSortMode: '',
    aiCtripFreeCancel: false,
    aiCtripReviewCountMin: '',
    aiCtripScoreMin: '',
    aiListDesiredHotelCount: 10
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';

  const activeFilters = module.readCtripUrlFilterSettings({ activeOnly: true, template });
  await module.syncAiCtripListUrlFromSettings({ template });
  const parsed = parseCtripListUrl(elements.get('aiHotelUrlInput').value);

  assert.deepEqual(activeFilters, {
    priceMin: 120,
    priceMax: 'max'
  });
  assert.ok(parsed.listFilterParts.includes('15~Range*15*120~max'));
});

test('active Ctrip list URL filters include accommodation, room and theme selections', async () => {
  const inputUrl =
    'https://hotels.ctrip.com/hotels/list?cityId=477&listFilters=29~1*29*1~3*2&locale=zh-CN';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  state.settings = {
    aiCtripPriceMin: '',
    aiCtripPriceMax: '',
    aiCtripStarLevels: [],
    aiCtripSortMode: '',
    aiCtripFreeCancel: false,
    aiCtripReviewCountMin: '',
    aiCtripScoreMin: '',
    aiCtripAccommodationTypeMode: 'exclude',
    aiCtripAccommodationTypes: ['民宿', '公寓'],
    aiCtripRoomTypes: ['双床房'],
    aiCtripRoomFeatures: ['家庭房'],
    aiCtripFeatureThemes: ['电竞酒店'],
    aiListDesiredHotelCount: 10
  };

  const activeFilters = module.readCtripUrlFilterSettings({ activeOnly: true });
  await module.syncAiCtripListUrlFromSettings({ activeOnly: true });
  const parsed = parseCtripListUrl(elements.get('aiHotelUrlInput').value);

  assert.deepEqual(activeFilters, {
    accommodationTypeMode: 'exclude',
    accommodationTypes: ['民宿', '公寓'],
    roomTypes: ['双床房'],
    roomFeatures: ['家庭房'],
    featureThemes: ['电竞酒店']
  });
  assert.ok(parsed.listFilterParts.includes('29~1*29*1~3*2'));
  assert.equal(parsed.listFilterParts.includes('75~TAG_510*75*510'), false);
  assert.equal(parsed.listFilterParts.includes('75~TAG_513*75*513'), false);
  assert.ok(parsed.listFilterParts.includes('75~TAG_495*75*495'));
  assert.ok(parsed.listFilterParts.includes('4~2*4*2'));
  assert.ok(parsed.listFilterParts.includes('81~1188*81*1188'));
  assert.ok(parsed.listFilterParts.includes('1~771*1*771'));
});

test('list prefilter save reads accommodation mode from selected DOM control', async () => {
  const { module, state } = await loadListPrefilterModule();
  const elements = new Map();
  [
    'aiCtripPriceMin',
    'aiCtripPriceMax',
    'aiCtripSortMode',
    'aiCtripReviewCountMin',
    'aiCtripScoreMin',
    'aiCtripFreeCancel',
    'aiListDesiredHotelCount'
  ].forEach((id) => {
    elements.set(id, createFakeElement(''));
  });
  elements.get('aiListDesiredHotelCount').value = '20';
  const includeButton = createFakeElement('', 'button');
  includeButton.dataset.accommodationTypeMode = 'include';
  includeButton.setAttribute('aria-pressed', 'false');
  const excludeButton = createFakeElement('', 'button');
  excludeButton.dataset.accommodationTypeMode = 'exclude';
  excludeButton.classList.add('is-selected');
  excludeButton.setAttribute('aria-pressed', 'true');
  const hotelOption = createFakeElement('', 'button');
  hotelOption.dataset.settingKey = 'aiCtripAccommodationTypes';
  hotelOption.dataset.optionValue = '酒店';
  hotelOption.classList.add('is-selected');
  const setCalls = [];

  state.settings = {
    aiCtripAccommodationTypeMode: 'include',
    aiCtripAccommodationTypes: ['酒店'],
    aiListDesiredHotelCount: 20
  };
  global.document = {
    getElementById(id) {
      return elements.get(id) || null;
    },
    querySelector(selector) {
      if (selector.includes('[data-accommodation-type-mode]')) {
        return excludeButton;
      }
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '[data-accommodation-type-mode]') {
        return [includeButton, excludeButton];
      }
      if (selector === '[data-star-level].is-selected' || selector === '[data-star-level]') {
        return [];
      }
      if (
        selector === '[data-setting-key="aiCtripAccommodationTypes"][data-option-value].is-selected'
      ) {
        return [hotelOption];
      }
      if (selector.includes('[data-setting-key=')) {
        return [];
      }
      return [];
    },
    createElement(tagName) {
      return createFakeElement('', tagName);
    },
    body: { appendChild() {} }
  };
  global.window = {
    electronAPI: {
      setSetting: async (key, value) => {
        setCalls.push([key, value]);
        return { success: true };
      }
    }
  };

  await module.saveAiListPrefilterSettings();

  assert.deepEqual(
    setCalls.find(([key]) => key === 'aiCtripAccommodationTypeMode'),
    ['aiCtripAccommodationTypeMode', 'exclude']
  );
  assert.equal(state.settings.aiCtripAccommodationTypeMode, 'exclude');
});

test('Ctrip URL sync clears pasted known filters when app prefilters are empty', async () => {
  const inputUrl =
    'https://hotels.ctrip.com/hotels/list?cityId=477&listFilters=29~1*29*1~3*2,15~Range*15*900~2400,16~5*16*5,17~6*17*6,23~10*23*10,25~7*25*500,6~4*6*4,75~TAG_495*75*495,4~2*4*2,81~1188*81*1188,1~771*1*771&locale=zh-CN';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  state.settings = {
    aiCtripPriceMin: '',
    aiCtripPriceMax: '',
    aiCtripStarLevels: [],
    aiCtripSortMode: '',
    aiCtripFreeCancel: false,
    aiCtripReviewCountMin: '',
    aiCtripScoreMin: '',
    aiCtripAccommodationTypeMode: 'include',
    aiCtripAccommodationTypes: [],
    aiCtripRoomTypes: [],
    aiCtripRoomFeatures: [],
    aiCtripFeatureThemes: [],
    aiListDesiredHotelCount: 10
  };

  await module.syncAiCtripListUrlFromSettings();
  const parsed = parseCtripListUrl(elements.get('aiHotelUrlInput').value);

  assert.deepEqual(module.readCtripUrlFilterSettings({ activeOnly: true }), {});
  assert.ok(parsed.listFilterParts.includes('29~1*29*1~3*2'));
  assert.deepEqual(parsed.detectedKnownFilterKeys, []);
  for (const oldFilter of [
    '15~Range*15*900~2400',
    '16~5*16*5',
    '17~6*17*6',
    '23~10*23*10',
    '25~7*25*500',
    '6~4*6*4',
    '75~TAG_495*75*495',
    '4~2*4*2',
    '81~1188*81*1188',
    '1~771*1*771'
  ]) {
    assert.equal(parsed.listFilterParts.includes(oldFilter), false);
  }
});

test('cancelled collection only shows one cancellation notification', async () => {
  const inputUrl = 'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01';
  const { elements, notifications } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  let rejectStartTask = null;

  state.templates = [{ id: 'tpl-1', name: '武汉模板' }];
  state.settings = {};
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async () =>
    new Promise((_resolve, reject) => {
      rejectStartTask = reject;
    });
  global.window.electronAPI.ai.cancelTask = async () => ({ success: true });

  await module.enqueueAiCollectTask();
  await module.cancelAiTask();
  rejectStartTask(new Error('任务已取消'));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const getNotificationMessage = (item) =>
    item.querySelector?.('.notification-message')?.textContent || item.textContent;
  const cancelNotifications = notifications.filter(
    (item) => getNotificationMessage(item) === '采集任务已取消'
  );
  assert.equal(cancelNotifications.length, 1);
  assert.equal(state.aiTaskQueue[0].status, 'cancelled');
});

test('Ctrip login-required event keeps one notification until login is confirmed', async () => {
  const { notifications } = installAiAssistantDom(
    'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01'
  );
  const { module } = await loadAiAssistantModules();
  const queueTask = { id: 'queue-task-1' };

  module.handleCtripLoginNotificationEvent(
    {
      type: 'edge:login-required',
      message: '需要重新登录携程后继续采集',
      details: {
        instruction: '请在窗口中登录携程，完成后关闭窗口。'
      },
      taskId: 'backend-task-1',
      at: '2026-06-12T00:00:00.000Z'
    },
    queueTask
  );
  module.handleCtripLoginNotificationEvent(
    {
      type: 'edge:login-required',
      message: '需要重新登录携程后继续采集',
      details: {
        instruction: '请在窗口中登录携程，完成后关闭窗口。'
      },
      taskId: 'backend-task-1',
      at: '2026-06-12T00:00:01.000Z'
    },
    queueTask
  );
  module.handleCtripLoginNotificationEvent(
    {
      type: 'edge:login-window',
      message: '已打开浏览器登录窗口，等待你完成登录',
      taskId: 'backend-task-1'
    },
    queueTask
  );

  const messages = notifications.map(
    (item) => item.querySelector?.('.notification-message')?.textContent || item.textContent
  );
  const loginNotifications = messages.filter((message) => /完成登录或验证/.test(message));

  assert.equal(loginNotifications.length, 1);
  assert.equal(
    loginNotifications[0],
    '请在采集浏览器中完成登录或验证，确认酒店房价可见后点击“恢复采集”。'
  );
  assert.equal(notifications[0].dataset.dismissed, undefined);
  assert.equal(queueTask.loginNoticeShown, true);

  module.handleCtripLoginNotificationEvent(
    {
      type: 'edge:login-done',
      message: '携程登录窗口已关闭，继续后台采集',
      taskId: 'backend-task-1'
    },
    queueTask
  );

  assert.equal(notifications[0].dataset.dismissed, 'true');
  assert.equal(queueTask.loginNoticeShown, false);
});

test('Ctrip browser preparation event without login instruction does not show login notification', async () => {
  const { notifications } = installAiAssistantDom(
    'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01'
  );
  const { module } = await loadAiAssistantModules();

  module.handleCtripLoginNotificationEvent({
    type: 'edge:login-required',
    message: '正在准备浏览器登录态',
    taskId: 'backend-task-prepare'
  });

  assert.equal(notifications.length, 0);
});

test('Ctrip login-required after locked profile fallback does not show login notification', async () => {
  const { notifications } = installAiAssistantDom(
    'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01'
  );
  const { module } = await loadAiAssistantModules();
  const queueTask = {
    id: 'queue-task-locked-profile',
    events: [
      {
        type: 'edge:parallel-disabled',
        message: '浏览器登录资料正在被 Edge 占用，本次已改为单浏览器顺序采集。'
      }
    ]
  };

  module.handleCtripLoginNotificationEvent(
    {
      type: 'edge:login-required',
      message: '首次采集需要登录携程后继续',
      details: {
        instruction: '请在窗口中登录携程，完成后关闭窗口。'
      },
      taskId: 'backend-task-locked-profile'
    },
    queueTask
  );

  assert.equal(notifications.length, 0);
  assert.equal(queueTask.loginNoticeShown, undefined);
});

test('soft Ctrip login prompt does not show manual login notification', async () => {
  const { notifications } = installAiAssistantDom(
    'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01'
  );
  const { module } = await loadAiAssistantModules();

  module.handleCtripLoginNotificationEvent({
    type: 'edge:login-required',
    message: '检测到携程登录提示，采集仍会继续尝试',
    details: {
      actionRequired: false,
      instruction: '当前采集浏览器登录态可能无效；请在采集浏览器中登录携程后重新采集。'
    },
    taskId: 'backend-task-soft-login'
  });

  assert.equal(notifications.length, 0);
});

test('legacy soft Ctrip login prompt text does not show manual login notification', async () => {
  const { notifications } = installAiAssistantDom(
    'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01'
  );
  const { module } = await loadAiAssistantModules();

  module.handleCtripLoginNotificationEvent({
    type: 'edge:login-required',
    message: '检测到携程登录提示，采集仍会继续尝试',
    details: {
      instruction: '当前采集浏览器登录态可能无效；请在采集浏览器中登录携程后重新采集。'
    },
    taskId: 'backend-task-legacy-soft-login'
  });

  assert.equal(notifications.length, 0);
});

test('clearing records after cancellation leaves the console idle without restarting task', async () => {
  const inputUrl = 'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  let startTaskCallCount = 0;

  state.templates = [{ id: 'tpl-1', name: '武汉模板' }];
  state.settings = {};
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async () => {
    startTaskCallCount += 1;
    return new Promise(() => {});
  };
  global.window.electronAPI.ai.cancelTask = async () => ({ success: true });

  await module.enqueueAiCollectTask();
  await module.cancelAiTask();
  module.clearAiTaskRecords();

  assert.equal(startTaskCallCount, 1);
  assert.equal(state.aiTaskQueue.length, 0);
  assert.equal(state.aiSelectedQueueTaskId, '');
  assert.match(elements.get('aiCurrentTaskPanel').innerHTML, /等待开始任务/);
  assert.doesNotMatch(elements.get('aiCurrentTaskPanel').innerHTML, /正在采集/);
});

test('new task waits during backend shutdown and starts after cancelled task settles', async () => {
  const inputUrl = 'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01';
  const nextUrl = 'https://hotels.ctrip.com/hotels/detail/?hotelId=2002&checkIn=2026-06-01';
  const { elements, notifications } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  let startTaskCallCount = 0;
  let rejectFirstTask = null;
  let backendClosed = false;

  state.templates = [{ id: 'tpl-1', name: '武汉模板' }];
  state.settings = {};
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async () => {
    startTaskCallCount += 1;
    if (startTaskCallCount === 1) {
      return new Promise((_resolve, reject) => {
        rejectFirstTask = reject;
      });
    }
    if (!backendClosed) {
      throw new Error('已有 AI 采集任务正在运行，请等待完成后再开始新任务。');
    }
    return new Promise(() => {});
  };
  global.window.electronAPI.ai.cancelTask = async () => ({ success: true });

  await module.enqueueAiCollectTask();
  await module.cancelAiTask();
  module.clearAiTaskRecords();
  elements.get('aiHotelUrlInput').value = nextUrl;
  await module.enqueueAiCollectTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(state.aiTaskQueue.length, 1);
  assert.equal(state.aiTaskQueue[0].url, nextUrl);
  assert.equal(state.aiTaskQueue[0].status, 'waiting');
  assert.equal(
    notifications.some((item) => /已有 AI 采集任务正在运行/.test(item.textContent || '')),
    false
  );
  assert.doesNotMatch(elements.get('aiCurrentTaskPanel').innerHTML, /任务执行失败/);

  backendClosed = true;
  rejectFirstTask(new Error('任务已取消'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.ok(startTaskCallCount >= 3);
  assert.equal(state.aiTaskQueue[0].status, 'running');
  assert.match(elements.get('aiCurrentTaskPanel').innerHTML, /正在采集/);
});

test('waiting task does not flash running view while backend reports previous task running', async () => {
  const inputUrl = 'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01';
  const nextUrl = 'https://hotels.ctrip.com/hotels/detail/?hotelId=2002&checkIn=2026-06-01';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  let startTaskCallCount = 0;
  let rejectFirstTask = null;
  let backendRunning = false;
  let sawRunningViewDuringBackendBusyAttempt = false;

  state.templates = [{ id: 'tpl-1', name: '武汉模板' }];
  state.settings = {};
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.getTaskStatus = async () => ({
    running: backendRunning,
    status: backendRunning ? 'running' : 'idle',
    events: []
  });
  global.window.electronAPI.ai.startTask = async () => {
    startTaskCallCount += 1;
    if (startTaskCallCount > 1) {
      sawRunningViewDuringBackendBusyAttempt =
        sawRunningViewDuringBackendBusyAttempt ||
        /正在采集/.test(elements.get('aiCurrentTaskPanel').innerHTML);
    }
    return new Promise((_resolve, reject) => {
      if (!rejectFirstTask) rejectFirstTask = reject;
    });
  };
  global.window.electronAPI.ai.cancelTask = async () => ({ success: true });

  await module.enqueueAiCollectTask();
  backendRunning = true;
  await module.cancelAiTask();
  module.clearAiTaskRecords();
  elements.get('aiHotelUrlInput').value = nextUrl;
  await module.enqueueAiCollectTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(startTaskCallCount, 1);
  assert.equal(state.aiTaskQueue.length, 1);
  assert.equal(state.aiTaskQueue[0].status, 'waiting');
  assert.equal(sawRunningViewDuringBackendBusyAttempt, false);
  assert.doesNotMatch(elements.get('aiCurrentTaskPanel').innerHTML, /正在采集/);

  backendRunning = false;
  rejectFirstTask(new Error('任务已取消'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(startTaskCallCount, 2);
  assert.equal(state.aiTaskQueue[0].status, 'running');
  assert.match(elements.get('aiCurrentTaskPanel').innerHTML, /正在采集/);
});

test('AI collect task payload includes saved AMap API key', async () => {
  const inputUrl = 'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  let capturedPayload = null;

  state.templates = [{ id: 'tpl-1', name: '武汉模板' }];
  state.settings = {
    amapApiKey: 'amap-custom-key'
  };
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async (payload) => {
    capturedPayload = payload;
    return {
      message: '采集任务完成',
      collectResult: {
        success: true,
        hotelName: '测试酒店',
        eligibleCount: 0,
        writeResult: null
      },
      taskStatus: {}
    };
  };

  await module.enqueueAiCollectTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(capturedPayload.amapKey, 'amap-custom-key');
});

test('AI collect task treats success:false IPC result as failed queue item', async (t) => {
  const inputUrl = 'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  const originalConsoleError = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = originalConsoleError;
  });

  state.templates = [{ id: 'tpl-1', name: '武汉模板' }];
  state.settings = {};
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async () => ({
    success: false,
    error: 'EPERM: operation not permitted, copyfile CrashpadMetrics.pma'
  });

  await module.enqueueAiCollectTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(state.aiTaskQueue[0].status, 'failed');
  assert.match(state.aiTaskQueue[0].errorMessage, /CrashpadMetrics\.pma/);
  assert.match(elements.get('aiCurrentTaskPanel').innerHTML, /任务执行失败/);
});

test('AI collect task payload includes saved batch concurrency setting', async () => {
  const inputUrl = 'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  let capturedPayload = null;

  state.templates = [{ id: 'tpl-1', name: '武汉模板' }];
  state.settings = {
    collectBrowser: '360',
    collectBatchConcurrency: 3,
    aiCtripPriceMax: 150
  };
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async (payload) => {
    capturedPayload = payload;
    return {
      message: '采集任务完成',
      collectResult: {
        success: true,
        hotelName: '测试酒店',
        eligibleCount: 0,
        writeResult: null
      },
      taskStatus: {}
    };
  };

  await module.enqueueAiCollectTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(capturedPayload.collectBrowser, '360');
  assert.equal(capturedPayload.batchConcurrency, 3);
  assert.equal(capturedPayload.perPersonDailyPriceMax, 150);
});

test('AI collect task auto-detects plain text as address query with active prefilters', async () => {
  const { elements } = installAiAssistantDom('国家会展中心');
  const { module, state } = await loadAiAssistantModules();
  let capturedPayload = null;

  state.templates = [{ id: 'tpl-1', name: '上海模板' }];
  state.settings = {
    aiListDesiredHotelCount: '5',
    aiCtripPriceMin: 200,
    aiCtripStarLevels: [4, 5],
    collectBatchConcurrency: 2
  };
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async (payload) => {
    capturedPayload = payload;
    return {
      message: '采集任务完成',
      collectResult: {
        success: true,
        hotelName: '测试酒店',
        eligibleCount: 0,
        writeResult: null
      },
      taskStatus: {}
    };
  };

  await module.enqueueAiCollectTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(capturedPayload.inputMode, 'address');
  assert.equal(capturedPayload.addressQuery, '国家会展中心');
  assert.equal(capturedPayload.url, undefined);
  assert.equal(capturedPayload.desiredHotelCount, 5);
  assert.deepEqual(capturedPayload.listUrlFilters, {
    priceMin: 200,
    starLevels: [4, 5]
  });
  assert.equal(capturedPayload.batchConcurrency, 2);
  assert.equal(state.aiTaskQueue[0].inputMode, 'address');
  assert.equal(state.aiTaskQueue[0].addressQuery, '国家会展中心');
  assert.match(state.aiTaskQueue[0].title, /国家会展中心/);
  assert.equal(elements.get('aiHotelUrlInput').value, '');
});

test('AI collect task sends per-person daily list prefilter prices as stay total prices', async () => {
  const { elements } = installAiAssistantDom('国家会展中心');
  const { module, state } = await loadAiAssistantModules();
  let capturedPayload = null;

  state.templates = [
    {
      id: 'tpl-1',
      name: '上海三晚模板',
      check_in_date: '2026-06-01',
      check_out_date: '2026-06-04',
      room_count: 2
    }
  ];
  state.settings = {
    aiListDesiredHotelCount: '5',
    aiCtripPriceMin: 60,
    aiCtripPriceMax: 300
  };
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async (payload) => {
    capturedPayload = payload;
    return {
      message: '采集任务完成',
      collectResult: {
        success: true,
        hotelName: '测试酒店',
        eligibleCount: 0,
        writeResult: null
      },
      taskStatus: {}
    };
  };

  await module.enqueueAiCollectTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(capturedPayload.listUrlFilters, {
    priceMin: 120,
    priceMax: 600
  });
  assert.equal(capturedPayload.priceMin, 120);
  assert.equal(capturedPayload.priceMax, 600);
  assert.equal(capturedPayload.perPersonDailyPriceMax, 300);
});

test('queued task keeps its frozen per-person ceiling after settings change', async () => {
  const { state, payloadModule } = await loadAiAssistantModules();
  state.settings = {
    aiCtripPriceMax: 220,
    collectBatchConcurrency: 1,
    collectBrowser: 'edge'
  };
  const payload = payloadModule.buildTaskPayload({
    templateId: 'tpl-1',
    templateName: '快照模板',
    template: { id: 'tpl-1', room_count: 2 },
    listUrlFilters: { priceMax: 300 },
    collectionPolicy: { perPersonDailyPriceMax: 150 },
    url: 'https://hotels.ctrip.com/hotels/123.html'
  });

  assert.equal(payload.priceMax, 300);
  assert.equal(payload.perPersonDailyPriceMax, 150);

  const noLimitPayload = payloadModule.buildTaskPayload({
    templateId: 'tpl-2',
    template: { id: 'tpl-2', room_count: 2 },
    listUrlFilters: {},
    collectionPolicy: { perPersonDailyPriceMax: null },
    url: 'https://hotels.ctrip.com/hotels/456.html'
  });
  assert.equal(noLimitPayload.perPersonDailyPriceMax, undefined);
});

test('retrying a paused task opens manual confirmation only when required', async () => {
  installAiAssistantDom('');
  const { module, state } = await loadAiAssistantModules();
  state.aiTaskInProgress = true;
  try {
    for (const requiresUserAction of [false, true]) {
      state.aiTaskQueue = [
        { id: 'busy', status: 'running' },
        {
          id: 'paused',
          status: 'paused',
          template: { id: 't', name: '测试' },
          url: 'https://hotels.ctrip.com/hotels/101.html',
          console: { collectResult: { resumeTaskId: 'saved', accessIssue: { requiresUserAction } } }
        }
      ];
      module.retryAiQueueTask('paused');
      assert.equal(state.aiTaskQueue.at(-1).resumeTaskId, 'saved');
      assert.equal(state.aiTaskQueue.at(-1).confirmLoginRecovery, requiresUserAction);
    }
  } finally {
    state.aiTaskInProgress = false;
    state.aiTaskQueue = [];
  }
});

test('desktop reopen offers the saved batch only in its data folder and resumes on request', async () => {
  const url = 'https://hotels.ctrip.com/hotels/list?city=2';
  const { elements } = installAiAssistantDom(url);
  const { module, state } = await loadAiAssistantModules();
  const data = new Map();
  window.localStorage = {
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i],
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key)
  };
  let folder = 'folder-1',
    eventHandler;
  const dispatched = [];
  window.electronAPI.getDataPath = async () => folder;
  window.electronAPI.ai.onTaskEvent = (fn) => {
    eventHandler = fn;
    return () => {};
  };
  window.electronAPI.ai.startTask = async (payload) => {
    dispatched.push(payload);
    if (dispatched.length === 1) return new Promise(() => {});
    return { success: true, collectResult: { status: 'completed' } };
  };
  state.templates = [{ id: 'tpl-1', name: '三人模板' }];
  state.settings = { amapApiKey: 'local-secret-for-this-test' };
  state.aiTemplatePickerBound = true;
  state.aiAssistantInitialized = false;
  state.aiTaskInProgress = false;
  state.aiTaskQueue = [];
  await module.openAiAssistant();
  elements.get('aiTemplateSelect').value = 'tpl-1';
  await module.enqueueAiCollectTask();
  eventHandler({
    type: 'task:checkpoint-ready',
    taskId: 'run-1',
    details: { resumeTaskId: 'run-1' }
  });
  assert.equal(data.size, 1);
  assert.doesNotMatch([...data.values()][0], /local-secret-for-this-test/);
  state.aiTaskQueue = [];
  state.aiTaskInProgress = false;
  folder = 'folder-2';
  await module.openAiAssistant();
  assert.equal(state.aiTaskQueue.length, 0);
  folder = 'folder-1';
  await module.openAiAssistant();
  assert.equal(state.aiTaskQueue.length, 1);
  assert.equal(state.aiTaskQueue[0].status, 'paused');
  assert.equal(dispatched.length, 1);
  module.retryAiQueueTask(state.aiTaskQueue[0].id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(dispatched[1].resumeTaskId, 'run-1');
  assert.equal(dispatched[1].confirmLoginRecovery, undefined);
  assert.equal(data.size, 0);
  state.aiTaskQueue = [];

  // Refresh can pause before the ordinary batch emits its first checkpoint event.
  window.electronAPI.ai.refreshHotelData = async () => ({
    collectResult: {
      status: 'paused',
      resumeTaskId: 'refresh-1',
      accessIssue: { requiresUserAction: true }
    }
  });
  const { actions } = await loadAiAssistantModules();
  const previousReload = actions.reloadAllData;
  const previousFilter = actions.updateTemplateFilter;
  const previousRender = actions.renderHotelList;
  try {
    actions.reloadAllData = async () => {};
    actions.updateTemplateFilter = actions.renderHotelList = () => {};
    await module.enqueueRefreshHotelDataTask();
    await new Promise((resolve) => setImmediate(resolve));
    state.aiTaskQueue = [];
    await module.openAiAssistant();
    assert.equal(state.aiTaskQueue[0].taskKind, 'refresh-data');
    assert.equal(state.aiTaskQueue[0].resumeTaskId, 'refresh-1');
    assert.equal(state.aiTaskQueue[0].console.collectResult.accessIssue.requiresUserAction, true);
    module.clearAiTaskQueue();
    assert.equal(data.size, 0);
  } finally {
    for (const [key, original] of Object.entries({
      reloadAllData: previousReload,
      updateTemplateFilter: previousFilter,
      renderHotelList: previousRender
    })) {
      if (original) actions[key] = original;
      else delete actions[key];
    }
  }
});

test('AI collect task auto-detects Ctrip URL inside mixed text as URL input', async () => {
  const inputUrl =
    '请采集 https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01 外滩';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  let capturedPayload = null;

  state.templates = [{ id: 'tpl-1', name: '上海模板' }];
  state.settings = {};
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async (payload) => {
    capturedPayload = payload;
    return {
      message: '采集任务完成',
      collectResult: {
        success: true,
        hotelName: '测试酒店',
        eligibleCount: 0,
        writeResult: null
      },
      taskStatus: {}
    };
  };

  await module.enqueueAiCollectTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(capturedPayload.inputMode, undefined);
  assert.equal(capturedPayload.addressQuery, undefined);
  assert.equal(
    capturedPayload.url,
    'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01'
  );
  assert.equal(state.aiTaskQueue[0].inputMode, 'url');
  assert.equal(state.aiTaskQueue[0].url, capturedPayload.url);
});

test('AI collect task rejects non-Ctrip URL instead of treating it as address', async () => {
  const { elements, notifications } = installAiAssistantDom('https://example.com/hotels/1001');
  const { module, state } = await loadAiAssistantModules();
  let startTaskCallCount = 0;

  state.templates = [{ id: 'tpl-1', name: '上海模板' }];
  state.settings = {};
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async () => {
    startTaskCallCount += 1;
    return {};
  };

  await module.enqueueAiCollectTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(startTaskCallCount, 0);
  assert.equal(state.aiTaskQueue.length, 0);
  assert.equal(
    notifications.some((item) => /请粘贴携程酒店详情页或列表页链接/.test(item.textContent || '')),
    true
  );
});

test('AI collect task prompts for Ctrip URL or address when input is empty', async () => {
  const { elements, notifications } = installAiAssistantDom('   ');
  const { module, state } = await loadAiAssistantModules();
  let startTaskCallCount = 0;

  state.templates = [{ id: 'tpl-1', name: '上海模板' }];
  state.settings = {};
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async () => {
    startTaskCallCount += 1;
    return {};
  };

  await module.enqueueAiCollectTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(startTaskCallCount, 0);
  assert.equal(state.aiTaskQueue.length, 0);
  assert.equal(
    notifications.some((item) => /请输入携程链接或宾馆地址/.test(item.textContent || '')),
    true
  );
});

test('AI collect task rerun reuses address query instead of requiring the input field', async () => {
  const { notifications } = installAiAssistantDom('');
  const { module, state } = await loadAiAssistantModules();
  const template = { id: 'tpl-1', name: '上海模板' };
  let capturedPayload = null;

  state.templates = [template];
  state.settings = {
    collectBatchConcurrency: 2
  };
  state.aiTaskQueueCounter = 1;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: true,
    template,
    templateLabel: '上海模板',
    hotelUrl: '外滩',
    startedAt: '2026-06-19T10:00:00.000+08:00',
    endedAt: '2026-06-19T10:01:00.000+08:00',
    result: { success: true },
    collectResult: { success: true, eligibleCount: 0, writeResult: null },
    error: null,
    reply: ''
  };
  state.aiTaskQueue = [
    {
      id: 'queue-address-done',
      displayIndex: '01',
      url: '',
      templateId: 'tpl-1',
      templateName: '上海模板',
      templateLabel: '上海模板',
      title: '上海模板 · 外滩',
      template,
      inputMode: 'address',
      addressQuery: '外滩',
      listFilters: { desiredHotelCount: 4 },
      listUrlFilters: { priceMax: 800 },
      taskKind: 'collect',
      status: 'completed',
      currentStep: '',
      createdAt: '2026-06-19T10:00:00.000+08:00',
      startedAt: '2026-06-19T10:00:00.000+08:00',
      finishedAt: '2026-06-19T10:01:00.000+08:00',
      backendTaskId: 'backend-1',
      errorMessage: '',
      resultSummary: '采集任务完成',
      events: [],
      console: state.aiTaskConsole,
      cancelNoticeShown: false
    }
  ];
  state.aiSelectedQueueTaskId = 'queue-address-done';
  state.aiQueueSelectionPinned = true;
  global.window.electronAPI.ai.startTask = async (payload) => {
    capturedPayload = payload;
    return {
      message: '采集任务完成',
      collectResult: {
        success: true,
        hotelName: '测试酒店',
        eligibleCount: 0,
        writeResult: null
      },
      taskStatus: {}
    };
  };

  module.rerunCurrentAiTask();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(capturedPayload.inputMode, 'address');
  assert.equal(capturedPayload.addressQuery, '外滩');
  assert.equal(capturedPayload.url, undefined);
  assert.deepEqual(capturedPayload.listFilters, { desiredHotelCount: 4 });
  assert.deepEqual(capturedPayload.listUrlFilters, { priceMax: 800 });
  assert.equal(capturedPayload.batchConcurrency, 2);
  assert.equal(state.aiTaskQueue.length, 2);
  assert.equal(state.aiTaskQueue[1].inputMode, 'address');
  assert.equal(state.aiTaskQueue[1].addressQuery, '外滩');
  assert.equal(
    notifications.some((item) => /请输入携程链接或宾馆地址/.test(item.textContent || '')),
    false
  );
});

test('AI collect task falls back unsupported saved batch concurrency to default maximum three', async () => {
  const inputUrl = 'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  let capturedPayload = null;

  state.templates = [{ id: 'tpl-1', name: '武汉模板' }];
  state.settings = {
    collectBatchConcurrency: 6
  };
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async (payload) => {
    capturedPayload = payload;
    return {
      message: '采集任务完成',
      collectResult: {
        success: true,
        hotelName: '测试酒店',
        eligibleCount: 0,
        writeResult: null
      },
      taskStatus: {}
    };
  };

  await module.enqueueAiCollectTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(capturedPayload.batchConcurrency, 3);
});

test('AI refresh task payload includes saved batch concurrency setting', async () => {
  installAiAssistantDom('');
  const { module, state, actions } = await loadAiAssistantModules();
  let capturedPayload = null;

  state.settings = {
    collectBrowser: '360',
    collectBatchConcurrency: 3,
    aiCtripPriceMax: 150
  };
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  actions.reloadAllData = async () => ({
    hotelsCount: 0,
    templatesCount: 0,
    settingsLoaded: true
  });
  actions.updateTemplateFilter = () => {};
  actions.requestHotelListRender = () => {};
  actions.renderHotelList = () => {};
  global.window.electronAPI.ai.refreshHotelData = async (payload) => {
    capturedPayload = payload;
    return {
      message: '更新完成',
      collectResult: {
        success: true,
        totalHotelCount: 0,
        updatedHotelCount: 0,
        updatedRoomTypeCount: 0,
        deletedRoomTypeCount: 0,
        skippedHotelCount: 0,
        writeResult: null
      },
      taskStatus: {}
    };
  };

  await module.enqueueRefreshHotelDataTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(capturedPayload.collectBrowser, '360');
  assert.equal(capturedPayload.batchConcurrency, 3);
  assert.equal(capturedPayload.perPersonDailyPriceMax, undefined);
});

test('AI collect enqueue uses saved list prefilter settings instead of stale list URL filters', async () => {
  const inputUrl =
    'https://hotels.ctrip.com/hotels/list?cityId=477&listFilters=16~5*16*5&locale=zh-CN';
  const { elements } = installAiAssistantDom(inputUrl);
  const { module, state } = await loadAiAssistantModules();
  let capturedPayload = null;

  state.templates = [{ id: 'tpl-1', name: '武汉模板' }];
  state.settings = {
    aiCtripPriceMin: '',
    aiCtripPriceMax: '',
    aiCtripStarLevels: [3],
    aiCtripSortMode: '',
    aiCtripFreeCancel: false,
    aiCtripReviewCountMin: '',
    aiCtripScoreMin: '',
    aiCtripAccommodationTypeMode: 'include',
    aiCtripAccommodationTypes: ['酒店'],
    aiCtripRoomTypes: ['双床房'],
    aiCtripRoomFeatures: ['家庭房'],
    aiCtripFeatureThemes: ['电竞酒店'],
    aiListDesiredHotelCount: 5
  };
  state.aiTaskQueue = [];
  state.aiTaskQueueCounter = 0;
  state.aiSelectedQueueTaskId = '';
  state.aiQueueSelectionPinned = false;
  state.aiTaskInProgress = false;
  state.aiTaskEvents = [];
  state.aiTaskConsole = {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: ''
  };
  elements.get('aiTemplateSelect').value = 'tpl-1';
  global.window.electronAPI.ai.startTask = async (payload) => {
    capturedPayload = payload;
    return {
      message: '采集任务完成',
      collectResult: {
        success: true,
        hotelName: '测试酒店',
        eligibleCount: 0,
        writeResult: null
      },
      taskStatus: {}
    };
  };

  await module.enqueueAiCollectTask();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(capturedPayload.listUrlFilters.starLevels, [3]);
  assert.deepEqual(capturedPayload.listUrlFilters.accommodationTypes, ['酒店']);
  assert.deepEqual(capturedPayload.listUrlFilters.roomTypes, ['双床房']);
  assert.deepEqual(capturedPayload.listUrlFilters.roomFeatures, ['家庭房']);
  assert.deepEqual(capturedPayload.listUrlFilters.featureThemes, ['电竞酒店']);
  assert.equal(capturedPayload.desiredHotelCount, 5);
  for (const optionalField of [
    'priceMin',
    'priceMax',
    'sortMode',
    'freeCancel',
    'reviewCountMin',
    'ctripScoreMin'
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(capturedPayload, optionalField),
      false,
      `${optionalField} should be omitted when inactive`
    );
  }
  const parsedUrl = parseCtripListUrl(capturedPayload.url);
  assert.ok(parsedUrl.listFilterParts.includes('16~3*16*3'));
  assert.ok(parsedUrl.listFilterParts.includes('75~TAG_495*75*495'));
  assert.ok(parsedUrl.listFilterParts.includes('4~2*4*2'));
  assert.ok(parsedUrl.listFilterParts.includes('81~1188*81*1188'));
  assert.ok(parsedUrl.listFilterParts.includes('1~771*1*771'));
  assert.equal(parsedUrl.listFilterParts.includes('16~5*16*5'), false);
});

test('list prefilter controls live in a dedicated assistant modal', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
  const startBarMatch = html.match(/<section class="task-start-card"[\s\S]*?<\/section>/);
  const settingsMatch = html.match(/<div id="settingsModal"[\s\S]*?<div id="personalizationModal"/);
  const prefilterMatch = html.match(/<div id="listPrefilterModal"[\s\S]*?<div id="settingsModal"/);
  const currentTaskHeaderMatch = html.match(
    /<section class="current-task-card"[\s\S]*?<div id="aiCurrentTaskPanel"/
  );
  const startBarHtml = startBarMatch ? startBarMatch[0] : '';
  const settingsHtml = settingsMatch ? settingsMatch[0] : '';
  const prefilterHtml = prefilterMatch ? prefilterMatch[0] : '';
  const currentTaskHeaderHtml = currentTaskHeaderMatch ? currentTaskHeaderMatch[0] : '';

  assert.doesNotMatch(startBarHtml, /列表页前筛/);
  assert.doesNotMatch(startBarHtml, /aiListDesiredHotelCount/);
  assert.doesNotMatch(settingsHtml, /列表页前筛/);
  assert.doesNotMatch(settingsHtml, /aiCtripPriceMin/);
  assert.match(settingsHtml, /amapApiKeyInput/);
  assert.match(settingsHtml, /高德 API Key/);
  assert.match(settingsHtml, /save-amap-api-key/);
  assert.match(settingsHtml, /collectBrowser/);
  assert.match(settingsHtml, /携程采集浏览器/);
  assert.match(settingsHtml, /collectBatchConcurrency/);
  assert.match(settingsHtml, /并发采集数/);
  assert.match(settingsHtml, /<option value="3">3 - 并发采集<\/option>/);
  assert.doesNotMatch(settingsHtml, /<option value="6">6 - 并发采集<\/option>/);
  assert.match(currentTaskHeaderHtml, /open-list-prefilter-settings/);
  assert.match(currentTaskHeaderHtml, /前筛设置/);
  assert.match(prefilterHtml, /列表页前筛/);
  assert.match(prefilterHtml, /每日人均价格下限/);
  assert.match(prefilterHtml, /每日人均价格上限/);
  assert.doesNotMatch(prefilterHtml, /日均价格下限/);
  assert.doesNotMatch(prefilterHtml, /日均价格上限/);
  assert.doesNotMatch(prefilterHtml, /携程前筛/);
  assert.doesNotMatch(prefilterHtml, /携程价格下限/);
  assert.doesNotMatch(prefilterHtml, /携程价格上限/);
  assert.doesNotMatch(prefilterHtml, /list-prefilter-card/);
  assert.doesNotMatch(prefilterHtml, /list-prefilter-section-header/);
  assert.match(prefilterHtml, /aiCtripPriceMin/);
  assert.match(prefilterHtml, /aiCtripPriceMax/);
  assert.doesNotMatch(prefilterHtml, /<select id="aiCtripStarLevels"/);
  assert.match(prefilterHtml, /aiCtripStarLevelPills/);
  assert.match(prefilterHtml, /data-star-level="2"/);
  assert.match(prefilterHtml, /两星及以下/);
  assert.match(prefilterHtml, /三星/);
  assert.match(prefilterHtml, /四星/);
  assert.match(prefilterHtml, /五星/);
  assert.match(prefilterHtml, /aiCtripSortMode/);
  assert.match(prefilterHtml, /欢迎度排序/);
  assert.match(prefilterHtml, /aiCtripFreeCancel/);
  assert.doesNotMatch(prefilterHtml, /data-action="toggle-ai-ctrip-free-cancel"/);
  assert.match(prefilterHtml, /aiCtripReviewCountMin/);
  assert.match(prefilterHtml, /aiCtripScoreMin/);
  assert.match(prefilterHtml, /aiCtripAccommodationTypeModeControl/);
  assert.match(prefilterHtml, /包含所选/);
  assert.match(prefilterHtml, /排除所选/);
  assert.match(prefilterHtml, /aiCtripAccommodationTypeOptions/);
  assert.match(prefilterHtml, /aiCtripRoomTypeOptions/);
  assert.match(prefilterHtml, /aiCtripRoomFeatureOptions/);
  assert.match(prefilterHtml, /aiCtripFeatureThemeOptions/);
  assert.match(prefilterHtml, /客房特色/);
  assert.match(prefilterHtml, /特色主题/);
  assert.match(prefilterHtml, /aiListDesiredHotelCount/);
  assert.match(prefilterHtml, /目标宾馆数/);
  assert.doesNotMatch(prefilterHtml, /本地目标宾馆数/);
  assert.doesNotMatch(prefilterHtml, /aiListMinScore/);
  assert.doesNotMatch(prefilterHtml, /aiListExcludeKeywords/);
  assert.doesNotMatch(prefilterHtml, /本地最低评分/);
  assert.doesNotMatch(prefilterHtml, /本地排除关键词/);
  assert.doesNotMatch(prefilterHtml, /aiListMaxPages/);
  assert.doesNotMatch(prefilterHtml, /URL 预览/);
  assert.doesNotMatch(prefilterHtml, /复制 URL/);
  assert.doesNotMatch(startBarHtml, /可一次粘贴多个/);
});

test('list prefilter styles inherit global personalization theme variables', () => {
  const css = readRendererStyles();
  const taskButtonStart = css.indexOf('.task-prefilter-button {');
  const taskButtonEnd = css.indexOf('.task-prefilter-button svg');
  const modalStart = css.indexOf('.list-prefilter-modal-content');
  const modalEnd = css.indexOf('.ai-config-grid');
  const prefilterCss =
    css.slice(taskButtonStart, taskButtonEnd) + '\n' + css.slice(modalStart, modalEnd);

  assert.ok(taskButtonStart >= 0, 'task prefilter button styles should exist');
  assert.ok(taskButtonEnd > taskButtonStart, 'task prefilter button styles should be extracted');
  assert.ok(modalStart >= 0, 'list prefilter modal styles should exist');
  assert.ok(modalEnd > modalStart, 'list prefilter modal styles should be extracted');
  assert.match(prefilterCss, /var\(--primary-color\)/);
  assert.match(prefilterCss, /var\(--bg-primary\)/);
  assert.match(prefilterCss, /var\(--text-primary\)/);
  assert.doesNotMatch(
    prefilterCss,
    /#(?:2563eb|1d4ed8|eff6ff|93b4e8|f6f8fb|e5eaf2|d8e1ed|172033|1e293b|334155|64748b|475569|94a3b8|a7b3c3|0891b2|e6fffb|b7eef0|afc0d5|f8fafc)\b|rgba\((?:37,\s*99,\s*235|36,\s*49,\s*64|15,\s*23,\s*42)/
  );
});

test('task console section headings do not show English eyebrow labels', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
  const taskConsoleSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'modules', 'ai-task-renderers.js'),
    'utf8'
  );

  assert.doesNotMatch(html, /CURRENT TASK|TASK START BAR/);
  assert.doesNotMatch(taskConsoleSource, /TASK QUEUE/);
  assert.match(html, /当前任务/);
  assert.match(html, /任务启动栏/);
  assert.match(taskConsoleSource, /任务队列/);
});

test('settings modal does not expose AI interface config wiring', () => {
  const settingsUiSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'modules', 'settings-ui.js'),
    'utf8'
  );
  const appModuleSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'app.module.js'),
    'utf8'
  );

  assert.doesNotMatch(settingsUiSource, /setAiConfigLoader/);
  assert.doesNotMatch(settingsUiSource, /loadAiInterfaceSettings/);
  assert.doesNotMatch(appModuleSource, /setAiConfigLoader/);
  assert.doesNotMatch(appModuleSource, /save-ai-config/);
  assert.doesNotMatch(appModuleSource, /test-ai-connection/);
});

test('completed task summary card shows execution elapsed time between end time and status', async () => {
  installAiAssistantDom();
  const { renderAiTaskConsole } = await loadTaskConsoleModule();

  const state = {
    aiTaskQueue: [],
    aiTaskQueueCounter: 0,
    aiSelectedQueueTaskId: '',
    aiQueueSelectionPinned: false,
    aiTaskInProgress: false,
    aiTaskEvents: [],
    aiTaskConsole: {
      submitted: true,
      template: { id: 'tpl-1' },
      templateLabel: '武汉模板',
      hotelUrl: 'https://hotels.ctrip.com/hotels/detail/?hotelId=1001',
      startedAt: '2026-06-01T01:24:39.000+08:00',
      endedAt: '2026-06-01T01:25:39.000+08:00',
      result: {
        success: true,
        hotelName: '测试酒店',
        eligibleCount: 1,
        eligibleRoomTypes: [{ roomType: '大床房', dailyPrice: 300, totalPrice: 300 }],
        writeResult: { operation: 'inserted' }
      },
      error: null,
      reply: ''
    }
  };

  const taskState = renderAiTaskConsole(state);
  assert.equal(taskState.status, 'success');

  const panel = global.document.getElementById('aiCurrentTaskPanel');
  const html = panel.innerHTML;

  assert.ok(html.includes('执行时间'), 'should contain elapsed time label');
  assert.ok(html.includes('00:01:00'), 'should show 1 minute elapsed');

  const endTimeIndex = html.indexOf('完成时间');
  const elapsedIndex = html.indexOf('执行时间');
  const statusIndex = html.indexOf('执行状态');
  assert.ok(endTimeIndex > 0, 'should have end time label');
  assert.ok(elapsedIndex > endTimeIndex, 'elapsed time should appear after end time');
  assert.ok(statusIndex > elapsedIndex, 'execution status should appear after elapsed time');
});
