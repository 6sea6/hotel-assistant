const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function installMock(modulePath, exports) {
  const resolvedPath = require.resolve(modulePath);
  const original = require.cache[resolvedPath];
  require.cache[resolvedPath] = {
    id: resolvedPath,
    filename: resolvedPath,
    loaded: true,
    exports
  };
  return { resolvedPath, original };
}

function restoreMock(mock) {
  if (!mock) return;
  if (mock.original) {
    require.cache[mock.resolvedPath] = mock.original;
  } else {
    delete require.cache[mock.resolvedPath];
  }
}

test('structured pauses keep the checkpoint when a login hint precedes the access error', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scraper-structured-pause-'));
  const runnerPath = require.resolve('../src/main/ai/scraper-runner');
  const previousRunner = require.cache[runnerPath];
  delete require.cache[runnerPath];
  const accessIssue = { kind: 'risk_control', requiresUserAction: true };
  const doneUrl = 'https://hotels.ctrip.com/hotels/101.html';
  const pendingUrl = 'https://hotels.ctrip.com/hotels/202.html?checkIn=2026-12-04';
  const checkpointModule = require('../scraper/src/task-checkpoint');
  let openedUrl = '';
  let calls = 0;
  const paths = installMock('../src/main/ai/scraper-paths', {
    resolveScraperPath: () => dir,
    resolveScraperWorkDir: () => dir,
    resolveRootPerfLogDir: () => dir,
    ensureScraperRuntimeDirs() {},
    withScraperEnvironment: (_data, _scraper, task) => task(),
    async loadScraperModule(_path, name) {
      if (name === 'task-checkpoint.js') return checkpointModule;
      if (name === 'cli/auto-edge.js')
        return {
          runInteractiveEdgeLoginPrep: async ({ url }) => {
            openedUrl = url;
            return { loginConfirmed: false };
          }
        };
      assert.equal(name, 'task-runner.js');
      return {
        async runHotelImportTask(_args, { onEvent }) {
          calls++;
          onEvent({ type: 'edge:login-required', details: { actionRequired: true } });
          onEvent({ type: 'task:paused', details: { accessIssue, resumeTaskId: 'saved-batch' } });
          throw Object.assign(new Error('携程要求验证'), { accessIssue });
        }
      };
    }
  });
  t.after(() => {
    restoreMock(paths);
    restoreMock({ resolvedPath: runnerPath, original: previousRunner });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { collectAndWriteCtripHotel } = require('../src/main/ai/scraper-runner');
  const result = await collectAndWriteCtripHotel(
    { url: 'https://hotels.ctrip.com/hotels/list', templateName: '测试' },
    { dataFolderPath: dir }
  );
  assert.equal(calls, 1);
  assert.equal(result.status, 'paused');
  assert.deepEqual(result.accessIssue, accessIssue);
  assert.equal(result.resumeTaskId, 'saved-batch');
  const checkpoint = new checkpointModule.TaskCheckpoint(
    path.join(dir, 'output', 'task-progress'),
    result.resumeTaskId,
    {}
  );
  checkpoint.record('a'.repeat(64), {
    result: {
      success: true,
      resolvedUrl: doneUrl,
      pageSnapshot: { capture_complete: true }
    }
  });
  checkpoint.pause({ hotelInputs: [{ url: doneUrl }, { url: pendingUrl }] });
  const resumed = await collectAndWriteCtripHotel(
    {
      url: doneUrl,
      templateName: '测试',
      resumeTaskId: result.resumeTaskId,
      confirmLoginRecovery: true
    },
    { dataFolderPath: dir }
  );
  assert.equal(openedUrl, pendingUrl);
  const {
    matchesConfirmationPage,
    isConfirmedRoomDocument
  } = require('../scraper/src/cli/login-confirmation');
  assert.equal(matchesConfirmationPage(doneUrl, pendingUrl), false);
  assert.equal(matchesConfirmationPage(pendingUrl.replace('12-04', '12-05'), pendingUrl), false);
  assert.equal(matchesConfirmationPage(pendingUrl, pendingUrl), true);
  const page = { id: 'main', loaderId: 'B', url: pendingUrl };
  assert.equal(
    isConfirmedRoomDocument({ loaderId: 'A', frameId: 'main' }, page, pendingUrl),
    false
  );
  assert.equal(isConfirmedRoomDocument({ loaderId: 'B', frameId: 'main' }, page, pendingUrl), true);
  assert.equal(resumed.status, 'paused');
  assert.equal(calls, 1);
});

test('collect runner aborts first batch as soon as hard Ctrip login lock is detected', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scraper-login-abort-'));
  const scraperRunnerPath = require.resolve('../src/main/ai/scraper-runner');
  const scraperPathsPath = '../src/main/ai/scraper-paths';
  const originalRunner = require.cache[scraperRunnerPath];
  delete require.cache[scraperRunnerPath];

  const events = [];
  const calls = {
    collect: 0,
    apply: 0,
    loginPrep: 0,
    loginPrepUrl: ''
  };
  let firstCollectSignal = null;

  const scraperPathsMock = installMock(scraperPathsPath, {
    ensureScraperRuntimeDirs() {},
    resolveRootPerfLogDir() {
      return path.join(tempDir, 'logs', 'perf');
    },
    resolveScraperPath() {
      return path.join(tempDir, 'scraper');
    },
    resolveScraperWorkDir() {
      return tempDir;
    },
    async withScraperEnvironment(_dataFolderPath, _scraperPath, task) {
      return task();
    },
    async loadScraperModule(_scraperPath, moduleFile) {
      if (moduleFile === 'cli/auto-edge.js') {
        return {
          runInteractiveEdgeLoginPrep: async (options = {}) => {
            calls.loginPrep += 1;
            calls.loginPrepUrl = options.url;
            return { loginConfirmed: true, userConfirmed: true, pageVerified: true };
          }
        };
      }

      if (moduleFile === 'task-runner.js') {
        return {
          runHotelImportTask: async (args, options = {}) => {
            if (args['apply-output']) {
              calls.apply += 1;
              return { writeResult: { operation: 'inserted' } };
            }

            calls.collect += 1;
            if (calls.collect === 1) {
              firstCollectSignal = options.signal;
              options.onEvent({
                type: 'batch:start',
                message: '正在批量采集携程酒店页面',
                details: {
                  summary: '模式=list，输入URL=1，展开酒店=44',
                  effectiveConcurrency: 3
                }
              });
              options.onEvent({
                type: 'edge:login-required',
                message: '检测到携程登录提示，需要重新登录后继续采集',
                details: {
                  actionRequired: true,
                  url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=first-failed',
                  reason: '携程页面提示登录后才能查看价格或优惠。',
                  instruction: '当前采集浏览器登录态可能无效；请在可见浏览器中登录携程后继续。'
                }
              });
              assert.equal(firstCollectSignal.aborted, true);
              const error = new Error('任务已取消');
              error.name = 'AbortError';
              throw error;
            }

            return {
              success: true,
              batchMode: false,
              hotelName: '重试成功酒店',
              eligibleCount: 1,
              eligibleRoomTypes: [{ dailyPrice: 300, totalPrice: 300 }],
              roomPrices: [300],
              totalPrice: 300,
              outputPath: path.join(tempDir, 'retry-output.json'),
              pageSnapshot: {
                room_candidates_count: 1,
                room_price_visible: true,
                sources: []
              }
            };
          }
        };
      }

      if (moduleFile === 'compare-app-bridge.js') {
        return {
          getCompareAppStorePath() {
            return path.join(tempDir, 'hotel-data.json');
          }
        };
      }

      throw new Error(`Unexpected module request: ${moduleFile}`);
    }
  });

  try {
    const { collectAndWriteCtripHotel } = require('../src/main/ai/scraper-runner');
    const result = await collectAndWriteCtripHotel(
      {
        url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=1',
        templateName: '测试模板'
      },
      {
        taskId: 'task-login-abort',
        dataFolderPath: path.join(tempDir, 'data'),
        signal: new AbortController().signal,
        onEvent(event) {
          events.push(event);
        }
      }
    );

    assert.equal(calls.collect, 2);
    assert.equal(calls.loginPrep, 1);
    assert.equal(calls.apply, 1);
    assert.equal(result.hotelName, '重试成功酒店');
    assert.equal(result.loginRetry.attempted, true);
    assert.equal(
      calls.loginPrepUrl,
      'https://hotels.ctrip.com/hotels/detail/?hotelId=first-failed'
    );
    assert.equal(firstCollectSignal.aborted, true);
    assert.deepEqual(
      events.map((event) => event.type),
      ['batch:start', 'edge:login-required', 'edge:login-window', 'edge:login-done', 'scrape:retry']
    );
    assert.equal(events.filter((event) => event.type === 'edge:login-required').length, 1);
  } finally {
    restoreMock(scraperPathsMock);
    if (originalRunner) {
      require.cache[scraperRunnerPath] = originalRunner;
    } else {
      delete require.cache[scraperRunnerPath];
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('collect runner aborts retry instead of scanning full batch when Ctrip 203 persists', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scraper-login-retry-abort-'));
  const scraperRunnerPath = require.resolve('../src/main/ai/scraper-runner');
  const scraperPathsPath = '../src/main/ai/scraper-paths';
  const originalRunner = require.cache[scraperRunnerPath];
  delete require.cache[scraperRunnerPath];

  const events = [];
  const calls = {
    collect: 0,
    apply: 0,
    loginPrep: 0,
    loginPrepUrl: ''
  };
  let secondCollectSignal = null;

  const scraperPathsMock = installMock(scraperPathsPath, {
    ensureScraperRuntimeDirs() {},
    resolveRootPerfLogDir() {
      return path.join(tempDir, 'logs', 'perf');
    },
    resolveScraperPath() {
      return path.join(tempDir, 'scraper');
    },
    resolveScraperWorkDir() {
      return tempDir;
    },
    async withScraperEnvironment(_dataFolderPath, _scraperPath, task) {
      return task();
    },
    async loadScraperModule(_scraperPath, moduleFile) {
      if (moduleFile === 'cli/auto-edge.js') {
        return {
          runInteractiveEdgeLoginPrep: async (options = {}) => {
            calls.loginPrep += 1;
            calls.loginPrepUrl = options.url;
            return { loginConfirmed: true, userConfirmed: true, pageVerified: true };
          }
        };
      }

      if (moduleFile === 'task-runner.js') {
        return {
          runHotelImportTask: async (args, options = {}) => {
            if (args['apply-output']) {
              calls.apply += 1;
              return { writeResult: { operation: 'inserted' } };
            }

            calls.collect += 1;
            const failedUrl =
              calls.collect === 1
                ? 'https://hotels.ctrip.com/hotels/detail/?hotelId=first-failed'
                : 'https://hotels.ctrip.com/hotels/detail/?hotelId=still-blocked';
            if (calls.collect === 2) {
              secondCollectSignal = options.signal;
            }
            options.onEvent({
              type: 'edge:login-required',
              message: '检测到携程价格访问受限，需要可见浏览器确认后继续采集',
              details: {
                actionRequired: true,
                url: failedUrl,
                reason:
                  '携程房价接口返回 203。若可见浏览器已确认登录但房型仍没有价格，说明当前账号或访问环境被携程风控；将继续使用稳定浏览器资料，请暂停采集并人工确认账号恢复后再试。',
                instruction:
                  '当前采集浏览器可能未登录或遇到携程验证；请在可见浏览器中确认已登录且酒店页能看到价格后继续。'
              }
            });
            assert.equal(options.signal.aborted, true);
            const error = new Error('任务已取消');
            error.name = 'AbortError';
            throw error;
          }
        };
      }

      if (moduleFile === 'compare-app-bridge.js') {
        return {
          getCompareAppStorePath() {
            return path.join(tempDir, 'hotel-data.json');
          }
        };
      }

      throw new Error(`Unexpected module request: ${moduleFile}`);
    }
  });

  try {
    const { collectAndWriteCtripHotel } = require('../src/main/ai/scraper-runner');
    const result = await collectAndWriteCtripHotel(
      {
        url: 'https://hotels.ctrip.com/hotels/list?cityName=上海',
        templateName: '测试模板'
      },
      {
        taskId: 'task-login-retry-abort',
        dataFolderPath: path.join(tempDir, 'data'),
        signal: new AbortController().signal,
        onEvent(event) {
          events.push(event);
        }
      }
    );

    assert.equal(calls.collect, 2);
    assert.equal(calls.loginPrep, 1);
    assert.equal(calls.apply, 0);
    assert.equal(
      calls.loginPrepUrl,
      'https://hotels.ctrip.com/hotels/detail/?hotelId=first-failed'
    );
    assert.equal(secondCollectSignal.aborted, true);
    assert.equal(result.writeSkipped, true);
    assert.match(result.writeSkipReason, /203|验证|房价接口/);
    assert.equal(result.writeResult, null);
    assert.deepEqual(
      events.map((event) => event.type),
      [
        'edge:login-required',
        'edge:login-window',
        'edge:login-done',
        'scrape:retry',
        'edge:login-required'
      ]
    );
  } finally {
    restoreMock(scraperPathsMock);
    if (originalRunner) {
      require.cache[scraperRunnerPath] = originalRunner;
    } else {
      delete require.cache[scraperRunnerPath];
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
