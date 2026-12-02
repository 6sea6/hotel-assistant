const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const taskRunnerRelatedModules = [
  '../src/task-runner',
  '../src/task-context',
  '../src/task-events',
  '../src/task-writeback',
  '../src/batch-artifact-writer',
  '../src/batch-result-builder',
  '../src/scraper/list-page-address-search',
  '../src/single-detail-runner',
  '../src/batch-orchestrator',
  '../src/batch-edge-worker-pool'
].map((modulePath) => require.resolve(modulePath));

function clearTaskRunnerModules() {
  for (const modulePath of taskRunnerRelatedModules) {
    delete require.cache[modulePath];
  }
}

function installMock(modulePath, exports) {
  clearTaskRunnerModules();
  const resolvedPath = require.resolve(modulePath);
  require.cache[resolvedPath] = {
    id: resolvedPath,
    filename: resolvedPath,
    loaded: true,
    exports
  };
  return resolvedPath;
}

function clearModules(paths) {
  for (const modulePath of paths) {
    delete require.cache[modulePath];
  }
  if (paths.some((modulePath) => taskRunnerRelatedModules.includes(modulePath))) {
    clearTaskRunnerModules();
  }
}

function installFastModeTaskRunnerMocks(tempDir, options = {}) {
  const hotelInputs = options.hotelInputs || [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=fast1',
      hotelId: 'fast1',
      source: 'detail-input'
    }
  ];
  const calls = {
    appendHotelsToStore: 0,
    appendedHotels: [],
    expandedArgs: [],
    expandedOptions: [],
    order: [],
    edgeWorkerPool: 0,
    scrape: 0,
    scrapeOptions: [],
    transit: 0
  };
  const mockedPaths = [];

  mockedPaths.push(
    installMock('../src/compare-app-bridge', {
      appendHotelsToStore: (hotels) => {
        calls.appendHotelsToStore += 1;
        calls.appendedHotels.push(hotels);
        calls.order.push('append');
        return { operation: 'append', count: hotels.length };
      },
      findTemplateInStore: () => ({
        template_id: 'tpl-fast',
        template_name: '极速模板',
        destination: '武汉站'
      }),
      getCompareAppStorePath: () => path.join(tempDir, 'hotel-data.json'),
      loadCompareAppStore: () => ({
        settings: {},
        templates: []
      })
    })
  );
  mockedPaths.push(
    installMock('../src/ctrip-list', {
      buildListResultsSummary: () => [],
      describeExpandedInput: () =>
        hotelInputs.length > 1
          ? `模式=multi-detail，展开酒店=${hotelInputs.length}`
          : '模式=detail，展开酒店=1',
      expandCtripHotelInputs: async (rawInput, _template, _filters, expandOptions = {}) => {
        calls.expandedArgs.push(rawInput);
        calls.expandedOptions.push(expandOptions);
        return {
          inputMode: hotelInputs.length > 1 ? 'multi-detail' : 'detail',
          requestedUrls: hotelInputs.map((item) => item.url),
          hotelInputs,
          listResults: [],
          skippedUrls: [],
          performance: { totalMs: 1, listCollectMs: 0, lists: [] },
          summary: {
            inputMode: hotelInputs.length > 1 ? 'multi-detail' : 'detail',
            requestedUrlCount: hotelInputs.length,
            detailInputCount: hotelInputs.length,
            listInputCount: 0,
            expandedHotelCount: hotelInputs.length,
            filters: {},
            performance: { totalMs: 1, listCollectMs: 0, lists: [] }
          }
        };
      },
      normalizeListFiltersFromArgs: () => ({})
    })
  );
  mockedPaths.push(
    installMock('../src/cli/auto-edge', {
      closeAutoEdge: (pid) => {
        calls.order.push(`close-edge:${pid}`);
      },
      hasReusableEdgeProfile:
        options.autoEdgeMock && options.autoEdgeMock.hasReusableEdgeProfile
          ? options.autoEdgeMock.hasReusableEdgeProfile
          : () => true,
      ...(options.autoEdgeMock && options.autoEdgeMock.inspectReusableEdgeProfile
        ? {
            inspectReusableEdgeProfile: options.autoEdgeMock.inspectReusableEdgeProfile
          }
        : {}),
      launchAndWaitForEdge:
        options.autoEdgeMock && options.autoEdgeMock.launchAndWaitForEdge
          ? options.autoEdgeMock.launchAndWaitForEdge
          : async (edgeOptions = {}) => ({
              pid: Number(edgeOptions.port || 9222) + 10000,
              port: Number(edgeOptions.port || 9222)
            }),
      resolveAutoEdgeRuntime:
        options.autoEdgeMock && options.autoEdgeMock.resolveAutoEdgeRuntime
          ? options.autoEdgeMock.resolveAutoEdgeRuntime
          : (edgeOptions = {}) => ({
              browserExecutable: 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
              browserName: 'Edge',
              userDataDir: edgeOptions.userDataDir,
              profileDirectory: edgeOptions.profileDirectory || 'Default',
              usingSeparate360Profile: false
            }),
      runInteractiveEdgeLoginPrep:
        options.autoEdgeMock && options.autoEdgeMock.runInteractiveEdgeLoginPrep
          ? options.autoEdgeMock.runInteractiveEdgeLoginPrep
          : async () => undefined
    })
  );
  const realAdaptiveScheduler = require('../src/adaptive-detail-scheduler');
  mockedPaths.push(
    installMock('../src/adaptive-detail-scheduler', {
      ...realAdaptiveScheduler,
      AdaptiveDetailScheduler: class FastTestAdaptiveDetailScheduler
        extends realAdaptiveScheduler.AdaptiveDetailScheduler
      {
        constructor(schedulerOptions = {}) {
          super({
            ...schedulerOptions,
            detailStartIntervalMs: 0,
            degradedStartIntervalMs: 0,
            warmupHotelCount: 0
          });
        }
      }
    })
  );
  mockedPaths.push(
    installMock('../src/ctrip-scraper', {
      scrapeCtripHotel: async (url, _template, scrapeOptions = {}) => {
        calls.scrape += 1;
        calls.scrapeOptions.push(scrapeOptions);
        if (typeof options.onScrapeOptions === 'function') {
          options.onScrapeOptions(scrapeOptions, url);
        }
        const hotelInput = hotelInputs.find((item) => item.url === url) || hotelInputs[0];
        calls.order.push(`scrape:${hotelInput.hotelId}`);
        if (typeof options.scrapeResultForHotelInput === 'function') {
          return options.scrapeResultForHotelInput(hotelInput, url, scrapeOptions);
        }
        return {
          hotel_name: `极速酒店${hotelInput.hotelId}`,
          address: `极速地址${hotelInput.hotelId}`,
          ctrip_score: 4.8,
          geo: { location: '114.1,30.1' },
          room: { title: '大床房', price: 188, prices: [188], occupancy: 2 },
          room_candidates: [{ title: '大床房', price: 188 }],
          raw_room_candidates: [{ title: '大床房', price: 188, raw: true }],
          eligible_rooms: [{ title: '大床房', price: 188, occupancy: 2 }],
          room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
          page_snapshot: {
            source_url: url,
            saved_html_files: [],
            room_candidates_count: 1,
            room_price_visible: true,
            capture_method: 'html_only',
            wait_reason: ''
          },
          performance: {
            totalMs: 3,
            htmlMs: 1,
            directReplayMs: 0,
            edgeCaptureMs: 0,
            waitDataMs: 1
          }
        };
      }
    })
  );
  mockedPaths.push(
    installMock('../src/amap', {
      getTransitInfo: async (...transitArgs) => {
        calls.transit += 1;
        calls.order.push('transit');
        if (typeof options.getTransitInfo === 'function') {
          return options.getTransitInfo(...transitArgs);
        }
        return {
          route: { durationMinutes: 20 },
          nearestSubway: { name: '测试站', distanceKm: 0.6 }
        };
      }
    })
  );
  mockedPaths.push(
    installMock('../src/hotel-record', {
      buildHotelRecord: (template, scraped) => ({
        template_id: template.template_id,
        name: scraped.hotel_name,
        room_type:
          scraped.room && (scraped.room.standard_title || scraped.room.title)
            ? scraped.room.standard_title || scraped.room.title
            : '大床房',
        total_price: scraped.room && scraped.room.price != null ? scraped.room.price : null,
        ctrip_score: scraped.ctrip_score,
        subway_distance: '0.6',
        transport_time: '20',
        bus_route: '测试路线'
      }),
      buildEligibleRoomRecords: (template, scraped) => {
        const eligibleRooms = Array.isArray(scraped.eligible_rooms) ? scraped.eligible_rooms : [];
        return eligibleRooms.map((room) => ({
          template_id: template.template_id,
          name: scraped.hotel_name,
          room_type: room.standard_title || room.title || '大床房',
          original_room_type: room.title || room.standard_title || '大床房',
          daily_price: room.price ?? 188,
          total_price: room.price ?? 188,
          ctrip_score: scraped.ctrip_score,
          subway_distance: '0.6',
          transport_time: '20',
          bus_route: '测试路线'
        }));
      }
    })
  );
  mockedPaths.push(
    installMock('../src/template-loader', {
      applyMatchedTemplate: (template, matchedTemplate) => ({
        ...template,
        ...matchedTemplate,
        template_id: 'tpl-fast',
        template_name: '极速模板',
        destination: '武汉站',
        check_in_date: '2026-06-01',
        check_out_date: '2026-06-02',
        room_count: 1
      }),
      loadTemplate: () => ({}),
      mergeTemplateWithArgs: (_templateFromFile, args) => ({
        template_id: args.templateId || 'tpl-fast',
        template_name: args.templateName || '极速模板',
        ctrip_url: args.url,
        destination: '武汉站',
        check_in_date: '2026-06-01',
        check_out_date: '2026-06-02',
        room_count: 1
      }),
      validateTemplate: () => undefined
    })
  );
  // installMock clears task-runner-related modules each time, so keep this
  // dependency last to ensure the task runner observes the shared-tab pool.
  mockedPaths.push(
    installMock('../src/batch-edge-worker-pool', {
      cleanupBatchEdgeWorkerProfileClones: () => undefined,
      createBatchEdgeWorkerPool: async ({ effectiveTemplate = {}, concurrency = 1 } = {}) => {
        calls.edgeWorkerPool += 1;
        return {
          workers: Array.from({ length: concurrency }, (_item, index) => ({
            id: index + 1,
            targetId: `test-worker-${index + 1}`,
            effectiveTemplate: {
              ...effectiveTemplate,
              edge_target_id: `test-worker-${index + 1}`
            }
          })),
          async close() {}
        };
      }
    })
  );

  return { calls, mockedPaths };
}

test('runHotelImportTask resolves address before expanding Ctrip inputs', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-address-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir);
  const resolvedUrl =
    'https://hotels.ctrip.com/hotels/list?cityId=2&searchWord=%E5%9B%BD%E5%AE%B6%E4%BC%9A%E5%B1%95%E4%B8%AD%E5%BF%83';
  const events = [];
  const addressCalls = [];

  mockedPaths.push(
    installMock('../src/scraper/list-page-address-search', {
      resolveCtripListUrlFromAddress: async (addressQuery, template, options) => {
        addressCalls.push({ addressQuery, template, options });
        return resolvedUrl;
      }
    })
  );

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    await runHotelImportTask(
      {
        inputMode: 'address',
        addressQuery: '国家会展中心',
        templateId: 'tpl-fast',
        latestRun: latestRunPath,
        'auto-edge': true
      },
      {
        workingDirectory: tempDir,
        onEvent(event) {
          events.push(event);
        }
      }
    );

    assert.equal(addressCalls.length, 1);
    assert.equal(addressCalls[0].addressQuery, '国家会展中心');
    assert.equal(calls.expandedArgs.length, 1);
    assert.equal(calls.expandedArgs[0].url, resolvedUrl);
    assert.equal(calls.expandedArgs[0].inputMode, 'address');
    assert.deepEqual(
      events
        .filter((event) =>
          ['address-search:start', 'address-search:done', 'list:start'].includes(event.type)
        )
        .map((event) => event.type),
      ['address-search:start', 'address-search:done', 'list:start']
    );
  } finally {
    clearModules(mockedPaths);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('address batch keeps its queue and committed hotel across repeated pauses', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-batch-resume-'));
  const hotelInputs = ['101', '102'].map((hotelId) => ({
    hotelId,
    url: `https://hotels.ctrip.com/hotels/${hotelId}.html`,
    source: 'list-prefilter'
  }));
  let limited = true;
  let searches = 0;
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(directory, {
    hotelInputs,
    scrapeResultForHotelInput(hotel) {
      if (limited && hotel.hotelId === '102') {
        throw Object.assign(new Error('暂停'), {
          accessIssue: { kind: 'rate_limited', requiresUserAction: true }
        });
      }
      const room = { title: '大床房', standard_title: '大床房', occupancy: 1, price: 200 };
      return {
        hotel_name: hotel.hotelId,
        room,
        room_candidates: [room],
        eligible_rooms: [room],
        page_snapshot: {
          capture_complete: true,
          source_url: hotel.url,
          room_price_visible: true,
          saved_html_files: []
        }
      };
    }
  });
  mockedPaths.push(
    installMock('../src/scraper/list-page-address-search', {
      async resolveCtripListUrlFromAddress() {
        searches++;
        return 'https://hotels.ctrip.com/hotels/list?cityId=2';
      }
    })
  );
  t.after(() => {
    clearModules(mockedPaths);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const { runHotelImportTask } = require('../src/task-runner');
  const { markCheckpointWritten } = require('../src/task-checkpoint');
  const args = {
    inputMode: 'address',
    addressQuery: '测试地址',
    templateId: 'tpl-fast',
    'skip-transit': true,
    'batch-concurrency': 1,
    'report-level': 'off'
  };
  const run = (resumeTaskId) =>
    runHotelImportTask({ ...args, resumeTaskId }, { taskId: 'batch', workingDirectory: directory });
  const first = await run();
  assert.equal(first.status, 'paused');
  assert.equal(first.items.length, 1);
  const [a] = first.items;
  markCheckpointWritten(
    path.join(directory, 'output', 'task-progress'),
    first.resumeTaskId,
    a.checkpointKey
  );
  const second = await run(first.resumeTaskId);
  assert.equal(second.status, 'paused');
  assert.equal(second.items[0].resumedFromCheckpoint, true);
  limited = false;
  const final = await run(second.resumeTaskId);
  assert.equal(final.success, true);
  assert.equal(final.items[0].resumedFromCheckpoint, true);
  assert.deepEqual(
    calls.order.filter((entry) => entry.startsWith('scrape:')),
    ['scrape:101', 'scrape:102', 'scrape:102', 'scrape:102']
  );
  assert.equal(searches, 1);
  assert.equal(calls.expandedArgs.length, 1);
});

test('runHotelImportTask marks apply-output perf records as apply_output task kind', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  const perfPath = require.resolve('../src/runtime/perf');
  const devPerfPath = require.resolve('../../devtools/perf-log');
  const previousEnv = {
    HOTEL_COLLECTOR_ENV: process.env.HOTEL_COLLECTOR_ENV,
    ENABLE_PERF_LOG: process.env.ENABLE_PERF_LOG
  };
  process.env.HOTEL_COLLECTOR_ENV = 'dev';
  process.env.ENABLE_PERF_LOG = '1';
  delete require.cache[taskRunnerPath];
  delete require.cache[perfPath];
  delete require.cache[devPerfPath];

  const mockedPaths = [];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-apply-'));
  const outputPath = path.join(tempDir, 'reviewed-output.json');
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  fs.writeFileSync(
    outputPath,
    JSON.stringify({
      hotels: [{ id: '1', name: '已复核酒店' }],
      hotel: { name: '已复核酒店' }
    }),
    'utf8'
  );

  mockedPaths.push(
    installMock('../src/cli/reviewed-output', {
      applyReviewedOutput: (_outputPath, nextLatestRunPath, startedAt) => {
        fs.writeFileSync(
          nextLatestRunPath,
          JSON.stringify({
            success: true,
            startedAt,
            finishedAt: new Date().toISOString(),
            hotelName: '已复核酒店',
            eligibleCount: 1
          }),
          'utf8'
        );
      }
    })
  );

  try {
    const records = [];
    const perfLogger = {
      enabled: true,
      write(record) {
        records.push(record);
        return record;
      }
    };
    const { runHotelImportTask } = require('../src/task-runner');
    await runHotelImportTask(
      {
        'apply-output': outputPath,
        latestRun: latestRunPath
      },
      {
        workingDirectory: tempDir,
        perfLogger
      }
    );

    const scriptStart = records.find((record) => record.event === 'script_start');
    const taskTotal = records.find((record) => record.phase === 'task_total');
    assert.equal(scriptStart.task_kind, 'apply_output');
    assert.equal(taskTotal.task_kind, 'apply_output');
  } finally {
    if (previousEnv.HOTEL_COLLECTOR_ENV === undefined) {
      delete process.env.HOTEL_COLLECTOR_ENV;
    } else {
      process.env.HOTEL_COLLECTOR_ENV = previousEnv.HOTEL_COLLECTOR_ENV;
    }
    if (previousEnv.ENABLE_PERF_LOG === undefined) {
      delete process.env.ENABLE_PERF_LOG;
    } else {
      process.env.ENABLE_PERF_LOG = previousEnv.ENABLE_PERF_LOG;
    }
    clearModules([taskRunnerPath, perfPath, devPerfPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch perf logs uncollected hotel urls and reasons', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  const perfPath = require.resolve('../src/runtime/perf');
  const devPerfPath = require.resolve('../../devtools/perf-log');
  const previousEnv = {
    HOTEL_COLLECTOR_ENV: process.env.HOTEL_COLLECTOR_ENV,
    ENABLE_PERF_LOG: process.env.ENABLE_PERF_LOG
  };
  process.env.HOTEL_COLLECTOR_ENV = 'dev';
  process.env.ENABLE_PERF_LOG = '1';
  delete require.cache[taskRunnerPath];
  delete require.cache[perfPath];
  delete require.cache[devPerfPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-uncollected-'));
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=ok1',
      hotelId: 'ok1',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=miss1',
      hotelId: 'miss1',
      source: 'detail-input'
    }
  ];
  const { mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: (hotelInput, url) => {
      if (hotelInput.hotelId !== 'miss1') {
        return {
          hotel_name: '可写入酒店',
          address: '地址',
          ctrip_score: 4.8,
          geo: { location: '114.1,30.1' },
          room: { title: '大床房', standard_title: '大床房', price: 188, prices: [188] },
          room_candidates: [{ title: '大床房', standard_title: '大床房', price: 188 }],
          raw_room_candidates: [{ title: '大床房', price: 188, raw: true }],
          eligible_rooms: [{ title: '大床房', standard_title: '大床房', price: 188 }],
          room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
          page_snapshot: {
            source_url: url,
            room_candidates_count: 1,
            raw_room_candidates_count: 1,
            eligible_room_count: 1,
            room_price_visible: true,
            selected_room_source: 'api-json',
            capture_method: 'html_then_edge_cdp',
            wait_reason: 'auto_edge_supplement',
            edge_fallback_used: true,
            api_replay_used: false,
            sources: []
          },
          performance: { totalMs: 3, htmlMs: 1, edgeCaptureMs: 1, waitDataMs: 1 }
        };
      }

      return {
        hotel_name: '未写入酒店',
        address: '地址',
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: { title: '高级双床房', standard_title: '双床房', price: null, prices: [] },
        room_candidates: [{ title: '高级双床房', standard_title: '双床房', price: null }],
        raw_room_candidates: [{ title: '高级双床房', price: null, raw: true }],
        eligible_rooms: [],
        room_selection_diagnostics: { evaluations: [{ action: 'rejected' }], eligibleRooms: [] },
        warnings: ['Edge capture warning: Execution context was destroyed.'],
        page_snapshot: {
          source_url: url,
          room_candidates_count: 1,
          raw_room_candidates_count: 1,
          eligible_room_count: 0,
          room_price_visible: false,
          selected_room_source: 'desktop',
          capture_method: 'html_then_edge_cdp',
          wait_reason: 'auto_edge_supplement',
          edge_fallback_used: true,
          api_replay_used: true,
          tracked_url_count: 0,
          sources: [
            {
              source: 'desktop',
              room_candidates_count: 1,
              room_price_visible: false,
              error: ''
            },
            {
              source: 'edge-cdp',
              room_candidates_count: 0,
              room_price_visible: false,
              error: 'Execution context was destroyed.'
            },
            {
              source: 'direct-room-list-replay',
              room_candidates_count: 0,
              room_price_visible: false,
              error: 'HTTP 400'
            }
          ]
        },
        performance: { totalMs: 3, htmlMs: 1, edgeCaptureMs: 1, directReplayMs: 1, waitDataMs: 1 }
      };
    }
  });
  const records = [];

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: path.join(tempDir, 'latest-run.json'),
        reportLevel: 'off'
      },
      {
        workingDirectory: tempDir,
        perfLogger: {
          enabled: true,
          write(record) {
            records.push(record);
            return record;
          }
        }
      }
    );

    const uncollected = records.find((record) => record.event === 'uncollected_hotel');
    assert.ok(uncollected);
    assert.equal(uncollected.url, hotelInputs[1].url);
    assert.equal(uncollected.hotelId, 'miss1');
    assert.equal(uncollected.hotelName, '未写入酒店');
    assert.equal(uncollected.uncollected_reason, 'edge_capture_failed');
    assert.match(uncollected.uncollected_reason_detail, /Execution context was destroyed/);
    assert.equal(uncollected.eligible_count, 0);
    assert.equal(uncollected.selected_room_source, 'desktop');
    assert.equal(uncollected.room_price_visible, false);

    const summary = records.find((record) => record.event === 'batch_summary');
    assert.equal(summary.uncollected_count, 1);
    assert.equal(summary.uncollected_items[0].url, hotelInputs[1].url);
    assert.equal(summary.uncollected_items[0].uncollected_reason, 'edge_capture_failed');
  } finally {
    clearModules([taskRunnerPath, perfPath, devPerfPath, ...mockedPaths]);
    process.env.HOTEL_COLLECTOR_ENV = previousEnv.HOTEL_COLLECTOR_ENV;
    process.env.ENABLE_PERF_LOG = previousEnv.ENABLE_PERF_LOG;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('reportLevel off skips review/report output for single hotel', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-fast-single-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const { mockedPaths } = installFastModeTaskRunnerMocks(tempDir);

  try {
    const records = [];
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=fast1',
        latestRun: latestRunPath,
        'skip-report': true
      },
      {
        workingDirectory: tempDir,
        perfLogger: {
          enabled: true,
          write(record) {
            records.push(record);
            return record;
          }
        }
      }
    );

    assert.equal(result.success, true);
    assert.equal(result.hotelName, '极速酒店fast1');
    assert.equal(result.eligibleCount, 1);
    assert.equal(result.totalPrice, 188);
    assert.equal(result.outputPath || '', '');
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'reviewInput'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'reviewInputSummary'), false);
    assert.equal(result.pageSnapshot.room_candidates_count, 1);

    const outputDir = path.join(tempDir, 'output');
    const outputJsonFiles = fs.existsSync(outputDir)
      ? fs.readdirSync(outputDir).filter((entry) => entry.endsWith('.json'))
      : [];
    assert.deepEqual(outputJsonFiles, []);
    assert.equal(
      records.some((record) => ['build_report', 'write_report'].includes(record.phase)),
      false
    );

    const latestRun = JSON.parse(fs.readFileSync(latestRunPath, 'utf8'));
    assert.equal(latestRun.success, true);
    assert.equal(latestRun.hotelName, '极速酒店fast1');
    assert.equal(latestRun.eligibleCount, 1);
    assert.equal(latestRun.totalPrice, 188);
    assert.equal(latestRun.outputPath || '', '');
    assert.equal(latestRun.items, undefined);
    assert.equal(latestRun.eligibleHotels, undefined);
    assert.equal(latestRun.reviewInput, undefined);
    assert.equal(latestRun.performance, undefined);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('reportLevel off batch skips item reports and can still write app data', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-fast-batch-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs: [
      {
        url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=fast1',
        hotelId: 'fast1',
        source: 'detail-input'
      },
      {
        url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=fast2',
        hotelId: 'fast2',
        source: 'detail-input'
      }
    ]
  });

  try {
    const records = [];
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: [
          'https://hotels.ctrip.com/hotels/detail/?hotelId=fast1',
          'https://hotels.ctrip.com/hotels/detail/?hotelId=fast2'
        ],
        latestRun: latestRunPath,
        'report-level': 'off',
        'write-app-data': true,
        'unsafe-allow-unreviewed-write': true
      },
      {
        workingDirectory: tempDir,
        perfLogger: {
          enabled: true,
          write(record) {
            records.push(record);
            return record;
          }
        }
      }
    );

    assert.equal(calls.appendHotelsToStore, 1);
    assert.equal(calls.appendedHotels[0].length, 2);
    assert.equal(result.success, true);
    assert.equal(result.batchMode, true);
    assert.equal(result.eligibleCount, 2);
    assert.equal(result.outputPath || '', '');
    assert.equal(result.writeResult.operation, 'append');

    const outputDir = path.join(tempDir, 'output');
    const batchItemsDir = path.join(outputDir, 'batch-items');
    assert.equal(fs.existsSync(batchItemsDir), false);
    const outputJsonFiles = fs.existsSync(outputDir)
      ? fs.readdirSync(outputDir).filter((entry) => entry.endsWith('.json'))
      : [];
    assert.deepEqual(outputJsonFiles, []);
    assert.equal(
      records.some((record) => ['build_report', 'write_report'].includes(record.phase)),
      false
    );

    const latestRun = JSON.parse(fs.readFileSync(latestRunPath, 'utf8'));
    assert.equal(latestRun.success, true);
    assert.equal(latestRun.batchMode, true);
    assert.equal(latestRun.eligibleCount, 2);
    assert.equal(latestRun.outputPath || '', '');
    assert.equal(latestRun.items, undefined);
    assert.equal(latestRun.eligibleHotels, undefined);
    assert.equal(latestRun.performance, undefined);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch treats login-required priced candidates as uncollected and does not write them', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-login-required-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=normal',
      hotelId: 'normal',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=locked',
      hotelId: 'locked',
      source: 'detail-input'
    }
  ];
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: (hotelInput) => ({
      hotel_name: hotelInput.hotelId === 'locked' ? '登录锁定酒店' : '正常酒店',
      address: `地址${hotelInput.hotelId}`,
      ctrip_score: 4.8,
      geo: { location: '114.1,30.1' },
      room: {
        title: '大床房',
        price: hotelInput.hotelId === 'locked' ? 166 : 188,
        prices: [188],
        occupancy: 2
      },
      room_candidates: [{ title: '大床房', price: 188 }],
      raw_room_candidates: [{ title: '大床房', price: 188, raw: true }],
      eligible_rooms: [
        {
          title: '大床房',
          price: hotelInput.hotelId === 'locked' ? 166 : 188,
          occupancy: 2
        }
      ],
      room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
      page_snapshot: {
        source_url: hotelInput.url,
        saved_html_files: [],
        room_candidates_count: 1,
        room_price_visible: true,
        login_required: hotelInput.hotelId === 'locked',
        login_reason:
          hotelInput.hotelId === 'locked' ? '检测到携程页面显示“登录看低价/解锁优惠”。' : '',
        login_stage: hotelInput.hotelId === 'locked' ? 'edge_room_candidates' : '',
        capture_method: 'html_then_edge_cdp',
        wait_reason: hotelInput.hotelId === 'locked' ? 'missing_price' : '',
        sources: [
          {
            source: 'edge-cdp',
            room_candidates_count: 1,
            room_price_visible: true,
            login_required: hotelInput.hotelId === 'locked'
          }
        ]
      },
      performance: {
        totalMs: 3,
        htmlMs: 1,
        directReplayMs: 0,
        edgeCaptureMs: 0,
        waitDataMs: 1
      }
    })
  });

  try {
    const records = [];
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'report-level': 'off',
        'write-app-data': true,
        'unsafe-allow-unreviewed-write': true,
        'auto-edge': true
      },
      {
        workingDirectory: tempDir,
        perfLogger: {
          enabled: true,
          write(record) {
            records.push(record);
            return record;
          }
        }
      }
    );

    assert.equal(calls.scrape, 2);
    assert.equal(calls.appendHotelsToStore, 1);
    assert.equal(calls.appendedHotels[0].length, 1);
    assert.equal(calls.appendedHotels[0][0].name, '正常酒店');
    assert.equal(result.eligibleCount, 1);
    assert.equal(result.items.find((item) => item.hotelId === 'locked').eligibleCount, 0);
    assert.equal(result.items.find((item) => item.hotelId === 'locked').totalPrice, null);
    assert.equal(
      result.items.find((item) => item.hotelId === 'locked').pageSnapshot.login_required,
      true
    );

    const uncollected = records.find((record) => record.event === 'uncollected_hotel');
    assert.ok(uncollected);
    assert.equal(uncollected.hotelId, 'locked');
    assert.equal(uncollected.uncollected_reason, 'login_required');
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch never retries the current hotel after the first Ctrip 203', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-203-recover-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=blocked-once',
      hotelId: 'blocked-once',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=next-hotel',
      hotelId: 'next-hotel',
      source: 'detail-input'
    }
  ];
  let blockedAttempts = 0;
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: (hotelInput) => {
      const successfulRoom = {
        title: '大床房',
        price: hotelInput.hotelId === 'blocked-once' ? 388 : 288,
        prices: [hotelInput.hotelId === 'blocked-once' ? 388 : 288],
        occupancy: 2
      };
      if (hotelInput.hotelId === 'blocked-once') {
        blockedAttempts += 1;
        if (blockedAttempts === 1) {
          return {
            hotel_name: '冷却后恢复酒店',
            address: '恢复地址',
            ctrip_score: 4.8,
            geo: { location: '114.1,30.1' },
            room: null,
            room_candidates: [],
            raw_room_candidates: [],
            eligible_rooms: [],
            room_selection_diagnostics: { evaluations: [], eligibleRooms: [] },
            page_snapshot: {
              source_url: hotelInput.url,
              saved_html_files: [],
              room_candidates_count: 0,
              raw_room_candidates_count: 0,
              eligible_room_count: 0,
              room_price_visible: false,
              capture_method: 'edge_cdp_then_api_replay',
              wait_reason: 'retry_after_edge_failed',
              login_required: true,
              login_reason: '携程房价接口返回 203，当前浏览器会话无法查看房价。',
              login_stage: 'edge_account_risk_control_203',
              spider_error_codes: [203],
              sources: [
                {
                  source: 'direct-room-list-replay',
                  room_candidates_count: 0,
                  room_price_visible: false,
                  spider_error_codes: [203],
                  error: 'direct room-list replay blocked by anti-spider code(s): 203'
                }
              ]
            },
            performance: {
              totalMs: 3,
              htmlMs: 1,
              directReplayMs: 1,
              edgeCaptureMs: 2,
              waitDataMs: 1
            }
          };
        }
      }

      return {
        hotel_name: hotelInput.hotelId === 'blocked-once' ? '冷却后恢复酒店' : '后续酒店',
        address: '正常地址',
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: successfulRoom,
        room_candidates: [{ ...successfulRoom }],
        raw_room_candidates: [{ ...successfulRoom, raw: true }],
        eligible_rooms: [{ ...successfulRoom }],
        room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
        page_snapshot: {
          source_url: hotelInput.url,
          saved_html_files: [],
          room_candidates_count: 1,
          raw_room_candidates_count: 1,
          eligible_room_count: 1,
          room_price_visible: true,
          capture_method: 'html_then_edge_cdp',
          wait_reason: '',
          spider_error_codes: []
        },
        performance: {
          totalMs: 3,
          htmlMs: 1,
          directReplayMs: 0,
          edgeCaptureMs: 1,
          waitDataMs: 1
        }
      };
    }
  });

  try {
    const records = [];
    const events = [];
    const { runHotelImportTask } = require('../src/task-runner');
    const paused = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'report-level': 'off',
        'auto-edge': true,
        'risk-control-retry-delay-ms': 1
      },
      {
        workingDirectory: tempDir,
        onEvent(event) {
          events.push(event);
        },
        perfLogger: {
          enabled: true,
          write(record) {
            records.push(record);
            return record;
          }
        }
      }
    );
    assert.equal(paused.status, 'paused');
    assert.equal(paused.accessIssue.kind, 'risk_control');

    assert.deepEqual(
      calls.order.filter((item) => item.startsWith('scrape:')),
      ['scrape:blocked-once']
    );
    assert.equal(blockedAttempts, 1);
    assert.equal(
      events.some((event) => event.type === 'batch:risk-cooldown'),
      false
    );
    assert.equal(
      events.some((event) => event.type === 'batch:risk-retry'),
      false
    );
    assert.equal(
      records.some((record) => record.event === 'batch_risk_control_cooldown'),
      false
    );
    assert.ok(records.some((record) => record.event === 'batch_risk_control_abort'));
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch stops on 203 even when Edge already saw prices', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-203-no-eligible-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=edge-priced-no-match',
      hotelId: 'edge-priced-no-match',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=next-hotel',
      hotelId: 'next-hotel',
      source: 'detail-input'
    }
  ];
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: (hotelInput) => {
      if (hotelInput.hotelId === 'edge-priced-no-match') {
        return {
          hotel_name: '页面有价格但无匹配酒店',
          address: '规则不匹配地址',
          ctrip_score: 4.6,
          geo: { location: '114.1,30.1' },
          room: null,
          room_candidates: [{ title: '四人家庭房', price: null, occupancy: 4 }],
          raw_room_candidates: [{ title: '四人家庭房', price: null, occupancy: 4 }],
          eligible_rooms: [],
          room_selection_diagnostics: {
            evaluations: [{ action: 'rejected' }],
            eligibleRooms: []
          },
          page_snapshot: {
            source_url: hotelInput.url,
            saved_html_files: [],
            room_candidates_count: 1,
            raw_room_candidates_count: 1,
            eligible_room_count: 0,
            room_price_visible: false,
            capture_method: 'edge_cdp_then_api_replay',
            wait_reason: 'retry_after_edge_failed',
            edge_fallback_used: true,
            api_replay_used: true,
            login_required: false,
            login_reason: '',
            login_stage: '',
            spider_error_codes: [203],
            sources: [
              {
                source: 'direct-room-list-replay',
                room_candidates_count: 0,
                room_price_visible: false,
                spider_error_codes: [203],
                error: 'direct room-list replay blocked by anti-spider code(s): 203'
              },
              {
                source: 'edge-cdp',
                room_candidates_count: 4,
                room_price_visible: true,
                login_required: false,
                login_reason: '',
                login_stage: '',
                spider_error_codes: [],
                error:
                  'edge-cdp fallback captured network responses but did not find a matching priced room'
              }
            ]
          },
          performance: {
            totalMs: 3,
            htmlMs: 1,
            directReplayMs: 1,
            edgeCaptureMs: 2,
            waitDataMs: 1
          }
        };
      }

      return {
        hotel_name: '后续酒店',
        address: '正常地址',
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: { title: '大床房', price: 288, prices: [288], occupancy: 2 },
        room_candidates: [{ title: '大床房', price: 288 }],
        raw_room_candidates: [{ title: '大床房', price: 288, raw: true }],
        eligible_rooms: [{ title: '大床房', price: 288, occupancy: 2 }],
        room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
        page_snapshot: {
          source_url: hotelInput.url,
          saved_html_files: [],
          room_candidates_count: 1,
          raw_room_candidates_count: 1,
          eligible_room_count: 1,
          room_price_visible: true,
          capture_method: 'html_then_edge_cdp',
          wait_reason: '',
          spider_error_codes: []
        },
        performance: {
          totalMs: 3,
          htmlMs: 1,
          directReplayMs: 0,
          edgeCaptureMs: 1,
          waitDataMs: 1
        }
      };
    }
  });

  try {
    const records = [];
    const events = [];
    const { runHotelImportTask } = require('../src/task-runner');
    const paused = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'report-level': 'off',
        'auto-edge': true,
        'risk-control-retry-delay-ms': 1
      },
      {
        workingDirectory: tempDir,
        onEvent(event) {
          events.push(event);
        },
        perfLogger: {
          enabled: true,
          write(record) {
            records.push(record);
            return record;
          }
        }
      }
    );
    assert.equal(paused.status, 'paused');
    assert.equal(paused.accessIssue.kind, 'risk_control');

    assert.deepEqual(
      calls.order.filter((item) => item.startsWith('scrape:')),
      ['scrape:edge-priced-no-match']
    );
    assert.equal(calls.transit, 0);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch disables Ctrip 203 retries by default', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../src/batch-orchestrator.js'), 'utf8');

  assert.match(source, /const DEFAULT_RISK_CONTROL_RETRY_COUNT = 0;/);
});

test('batch aborts remaining hotels immediately when Ctrip 203 appears', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-203-abort-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=blocked',
      hotelId: 'blocked',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=should-not-run',
      hotelId: 'should-not-run',
      source: 'detail-input'
    }
  ];
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: (hotelInput) => {
      assert.equal(hotelInput.hotelId, 'blocked');
      return {
        hotel_name: '风控酒店',
        address: '风控地址',
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: null,
        room_candidates: [],
        raw_room_candidates: [],
        eligible_rooms: [],
        room_selection_diagnostics: { evaluations: [], eligibleRooms: [] },
        page_snapshot: {
          source_url: hotelInput.url,
          saved_html_files: [],
          room_candidates_count: 0,
          raw_room_candidates_count: 0,
          eligible_room_count: 0,
          room_price_visible: false,
          capture_method: 'edge_cdp_then_api_replay',
          wait_reason: 'retry_after_edge_failed',
          login_required: true,
          login_reason: '携程房价接口返回 203，当前浏览器会话无法查看房价。',
          login_stage: 'edge_account_risk_control_203',
          spider_error_codes: [203],
          sources: [
            {
              source: 'edge-cdp',
              room_candidates_count: 0,
              room_price_visible: false,
              login_required: true,
              login_reason: '携程房价接口返回 203，当前浏览器会话无法查看房价。',
              login_stage: 'edge_account_risk_control_203',
              spider_error_codes: [203]
            }
          ]
        },
        performance: {
          totalMs: 3,
          htmlMs: 1,
          directReplayMs: 0,
          edgeCaptureMs: 2,
          waitDataMs: 1
        }
      };
    }
  });

  try {
    const records = [];
    const events = [];
    const { runHotelImportTask } = require('../src/task-runner');
    const paused = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'report-level': 'off',
        'auto-edge': true,
        'risk-control-retry-delay-ms': 1
      },
      {
        workingDirectory: tempDir,
        onEvent(event) {
          events.push(event);
        },
        perfLogger: {
          enabled: true,
          write(record) {
            records.push(record);
            return record;
          }
        }
      }
    );
    assert.equal(paused.status, 'paused');
    assert.equal(paused.accessIssue.kind, 'risk_control');

    assert.equal(calls.scrape, 1);
    assert.deepEqual(
      calls.order.filter((item) => item.startsWith('scrape:')),
      ['scrape:blocked']
    );
    assert.equal(calls.transit, 0);
    assert.equal(
      events.some((event) => event.type === 'batch:risk-cooldown'),
      false
    );
    assert.equal(
      events.some((event) => event.type === 'batch:risk-retry'),
      false
    );
    assert.equal(
      records.some((record) => record.event === 'batch_risk_control_cooldown'),
      false
    );
    assert.ok(events.some((event) => event.type === 'batch:aborted'));
    assert.ok(records.some((record) => record.event === 'batch_risk_control_abort'));
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch skips transit for items that have no eligible rooms to write', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-skip-transit-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=with-room',
      hotelId: 'with-room',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=without-room',
      hotelId: 'without-room',
      source: 'detail-input'
    }
  ];
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: (hotelInput) => {
      const hasEligibleRoom = hotelInput.hotelId === 'with-room';
      const room = {
        title: hasEligibleRoom ? '大床房' : '特价房',
        price: hasEligibleRoom ? 188 : 322,
        prices: [hasEligibleRoom ? 188 : 322],
        occupancy: hasEligibleRoom ? 2 : 1
      };
      return {
        hotel_name: hasEligibleRoom ? '可写入酒店' : '无合格房型酒店',
        address: hasEligibleRoom ? '可写入地址' : '无合格地址',
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room,
        room_candidates: [{ title: room.title, price: room.price }],
        raw_room_candidates: [{ title: room.title, price: room.price, raw: true }],
        eligible_rooms: hasEligibleRoom ? [{ ...room }] : [],
        room_selection_diagnostics: {
          evaluations: [{ action: hasEligibleRoom ? 'selected' : 'rejected' }],
          eligibleRooms: []
        },
        page_snapshot: {
          source_url: hotelInput.url,
          saved_html_files: [],
          room_candidates_count: 1,
          raw_room_candidates_count: 1,
          eligible_room_count: hasEligibleRoom ? 1 : 0,
          room_price_visible: true,
          capture_method: 'html_only',
          wait_reason: hasEligibleRoom ? '' : 'missing_price'
        },
        performance: { totalMs: 3, htmlMs: 1, directReplayMs: 0, edgeCaptureMs: 0, waitDataMs: 1 }
      };
    }
  });

  try {
    const records = [];
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'auto-edge': true,
        'edge-user-data-dir': path.join(tempDir, 'edge-profile'),
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir,
        perfLogger: {
          enabled: true,
          write(record) {
            records.push(record);
            return record;
          }
        }
      }
    );

    assert.equal(calls.scrape, 2);
    assert.equal(calls.transit, 1);
    assert.equal(result.success, true);
    assert.equal(result.batchMode, true);
    assert.equal(result.eligibleCount, 1);
    assert.deepEqual(
      result.items.map((item) => item.eligibleCount),
      [1, 0]
    );

    const skippedTransit = records.find((record) => record.event === 'transit_skipped');
    assert.ok(skippedTransit);
    assert.equal(skippedTransit.reason, 'no_eligible_rooms');
    assert.equal(skippedTransit.url, hotelInputs[1].url);
    assert.equal(
      records.some((record) => record.event === 'batch_item_uncollected_retry'),
      false
    );

    const uncollected = records.find((record) => record.event === 'uncollected_hotel');
    assert.ok(uncollected);
    assert.equal(uncollected.url, hotelInputs[1].url);
    assert.equal(uncollected.uncollected_reason, 'no_eligible_rooms');
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('runHotelImportTask maps collection concurrency tiers to list API replay concurrency', async () => {
  const cases = [
    { batchConcurrency: 1, listApiReplayConcurrency: 2 },
    { batchConcurrency: 2, listApiReplayConcurrency: 2 },
    { batchConcurrency: 3, listApiReplayConcurrency: 2 }
  ];

  for (const item of cases) {
    const taskRunnerPath = require.resolve('../src/task-runner');
    delete require.cache[taskRunnerPath];

    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `hotel-task-runner-list-api-concurrency-${item.batchConcurrency}-`)
    );
    const latestRunPath = path.join(tempDir, 'latest-run.json');
    const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir);

    try {
      const { runHotelImportTask } = require('../src/task-runner');
      const events = [];
      const result = await runHotelImportTask(
        {
          url: 'https://hotels.ctrip.com/hotels/list?city=2',
          latestRun: latestRunPath,
          'batch-concurrency': item.batchConcurrency,
          'report-level': 'off'
        },
        {
          workingDirectory: tempDir,
          onEvent(event) {
            events.push(event);
          }
        }
      );

      assert.equal(result.success, true);
      assert.equal(
        calls.expandedOptions[0].maxListApiReplayConcurrency,
        item.listApiReplayConcurrency
      );
      const listStart = events.find((event) => event.type === 'list:start');
      assert.ok(listStart);
      assert.equal(listStart.details.maxListApiReplayConcurrency, item.listApiReplayConcurrency);
    } finally {
      clearModules([taskRunnerPath, ...mockedPaths]);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
});

test('runHotelImportTask warns and continues when list expansion stays below desired target', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-list-shortfall-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [1, 2, 3].map((index) => ({
    url: `https://hotels.ctrip.com/hotels/detail/?hotelId=short${index}`,
    hotelId: `short${index}`,
    source: 'list-prefilter'
  }));
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, { hotelInputs });
  const ctripListPath = installMock('../src/ctrip-list', {
    buildListResultsSummary: () => [],
    describeExpandedInput: () =>
      '模式=list，输入URL=1，展开酒店=3，列表页=1，前筛候选=3，前筛排除=0',
    expandCtripHotelInputs: async () => ({
      inputMode: 'list',
      requestedUrls: ['https://hotels.ctrip.com/hotels/list?city=477'],
      hotelInputs,
      listResults: [
        {
          selected: hotelInputs.map((item) => ({
            hotelId: item.hotelId,
            hotelName: item.hotelId,
            detailUrl: item.url
          })),
          rejected: [],
          totalCandidates: 3,
          errors: []
        }
      ],
      skippedUrls: [],
      performance: { totalMs: 10, listCollectMs: 10, lists: [] },
      summary: {
        inputMode: 'list',
        requestedUrlCount: 1,
        detailInputCount: 0,
        listInputCount: 1,
        expandedHotelCount: 3,
        listSelectedCount: 3,
        skippedUrlCount: 0,
        listCandidateCount: 3,
        listRejectedCount: 0,
        filters: { desiredHotelCount: 5, targetCount: 5 },
        performance: { totalMs: 10, listCollectMs: 10, lists: [] }
      }
    }),
    normalizeListFiltersFromArgs: () => ({ desiredHotelCount: 5, targetCount: 5 })
  });
  mockedPaths.push(ctripListPath);

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const events = [];
    const result = await runHotelImportTask(
      {
        url: 'https://hotels.ctrip.com/hotels/list?city=477',
        latestRun: latestRunPath,
        targetCount: 5,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir,
        onEvent(event) {
          events.push(event);
        }
      }
    );
    assert.equal(result.success, true);
    assert.equal(calls.scrape, 3);
    const warning = events.find((event) => event.type === 'list:warning');
    assert.ok(warning);
    assert.match(warning.message, /只展开 3\/5 家目标宾馆/);
    assert.equal(result.batchSummary.listTargetShortfall.expandedCount, 3);
    assert.equal(result.batchSummary.listTargetShortfall.desiredCount, 5);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('runHotelImportTask reports empty list prefilter as a completed empty result', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-list-empty-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, { hotelInputs: [] });
  const ctripListPath = installMock('../src/ctrip-list', {
    buildListResultsSummary: () => [],
    describeExpandedInput: () =>
      '模式=list，输入URL=1，展开酒店=0，列表页=1，前筛候选=0，前筛排除=0',
    expandCtripHotelInputs: async () => ({
      inputMode: 'list',
      requestedUrls: ['https://hotels.ctrip.com/hotels/list?city=477'],
      hotelInputs: [],
      listResults: [
        {
          selected: [],
          rejected: [],
          totalCandidates: 0,
          errors: []
        }
      ],
      skippedUrls: [],
      performance: { totalMs: 10, listCollectMs: 10, lists: [] },
      summary: {
        inputMode: 'list',
        requestedUrlCount: 1,
        detailInputCount: 0,
        listInputCount: 1,
        expandedHotelCount: 0,
        listSelectedCount: 0,
        skippedUrlCount: 0,
        listCandidateCount: 0,
        listRejectedCount: 0,
        filters: { priceMin: 0, priceMax: 400, desiredHotelCount: 20, targetCount: 20 },
        performance: { totalMs: 10, listCollectMs: 10, lists: [] }
      }
    }),
    normalizeListFiltersFromArgs: () => ({ priceMin: 0, priceMax: 400, desiredHotelCount: 20 })
  });
  mockedPaths.push(ctripListPath);

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const events = [];
    const result = await runHotelImportTask(
      {
        url: 'https://hotels.ctrip.com/hotels/list?city=477',
        latestRun: latestRunPath,
        targetCount: 20,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir,
        onEvent(event) {
          events.push(event);
        }
      }
    );

    assert.equal(result.success, true);
    assert.equal(result.emptyListResult, true);
    assert.equal(result.writeSkipped, true);
    assert.equal(result.hotelName, '未筛选到宾馆');
    assert.match(result.writeSkipReason, /未筛选到宾馆/);
    assert.equal(result.batchSummary.expandedHotelCount, 0);
    assert.equal(calls.scrape, 0);

    const emptyEvent = events.find((event) => event.type === 'list:empty');
    assert.ok(emptyEvent);
    assert.match(emptyEvent.message, /未筛选到宾馆/);

    const latestRun = JSON.parse(fs.readFileSync(latestRunPath, 'utf8'));
    assert.equal(latestRun.success, true);
    assert.equal(latestRun.emptyListResult, true);
    assert.match(latestRun.emptyReason, /未筛选到宾馆/);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('auto-edge 360 runtime uses separate browser profile before login checks and scraping', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-360-profile-'));
  const edgeProfileDir = path.join(tempDir, 'state', 'edge-profile');
  const browser360ProfileDir = path.join(tempDir, 'state', '360-profile');
  const observed = {
    reusableProfileDirs: [],
    launchProfileDirs: [],
    scrapeProfileDirs: []
  };
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    onScrapeOptions: (scrapeOptions) => {
      observed.scrapeProfileDirs.push(scrapeOptions.edgeSession.userDataDir);
    },
    autoEdgeMock: {
      resolveAutoEdgeRuntime: (edgeOptions = {}) => ({
        browserExecutable: 'E:/360se6/Application/360se.exe',
        browserName: '360 Browser',
        userDataDir: browser360ProfileDir,
        profileDirectory: edgeOptions.profileDirectory || 'Default',
        usingSeparate360Profile: true
      }),
      hasReusableEdgeProfile: (userDataDir) => {
        observed.reusableProfileDirs.push(userDataDir);
        return true;
      },
      launchAndWaitForEdge: async (edgeOptions = {}) => {
        observed.launchProfileDirs.push(edgeOptions.userDataDir);
        return {
          pid: 9360,
          port: Number(edgeOptions.port || 9222),
          browserExecutable: 'E:/360se6/Application/360se.exe',
          browserName: '360 Browser',
          userDataDir: edgeOptions.userDataDir,
          profileDirectory: edgeOptions.profileDirectory || 'Default'
        };
      }
    }
  });

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    await runHotelImportTask(
      {
        url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=360-profile',
        latestRun: path.join(tempDir, 'latest-run.json'),
        'auto-edge': true,
        'edge-user-data-dir': edgeProfileDir,
        'edge-profile-directory': 'Default',
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.deepEqual(observed.reusableProfileDirs, [browser360ProfileDir]);
    assert.deepEqual(observed.launchProfileDirs, [browser360ProfileDir]);
    assert.deepEqual(observed.scrapeProfileDirs, [browser360ProfileDir]);
    assert.ok(calls.order.includes('close-edge:9360'));
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('auto-edge single detail does not prepare unused batch browser profiles', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-no-unused-profiles-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const { mockedPaths } = installFastModeTaskRunnerMocks(tempDir);
  const preparedCalls = [];
  mockedPaths.push(
    installMock('../src/batch-edge-worker-pool', {
      cleanupBatchEdgeWorkerProfileClones: () => undefined,
      prepareBatchEdgeWorkerProfileClones: (params) => {
        preparedCalls.push(params);
        return ['unused-profile'];
      },
      createBatchEdgeWorkerPool: async () => {
        throw new Error('single detail should not create a batch Edge worker pool');
      }
    })
  );

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=910001',
        latestRun: latestRunPath,
        'auto-edge': true,
        'batch-concurrency': 3,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.equal(result.success, true);
    assert.equal(preparedCalls.length, 0);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('auto-edge shared-tab pool is capped to effective worker limit without profile copies', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-profile-cap-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [1, 2, 3, 4].map((index) => ({
    url: `https://hotels.ctrip.com/hotels/detail/?hotelId=${920000 + index}`,
    hotelId: `profile-cap-${index}`,
    source: 'detail-input'
  }));
  const { mockedPaths } = installFastModeTaskRunnerMocks(tempDir, { hotelInputs });
  const preparedCalls = [];
  const poolCalls = [];
  mockedPaths.push(
    installMock('../src/batch-edge-worker-pool', {
      cleanupBatchEdgeWorkerProfileClones: () => undefined,
      prepareBatchEdgeWorkerProfileClones: (params) => {
        preparedCalls.push(params);
        return ['profile-worker-2', 'profile-worker-3'];
      },
      createBatchEdgeWorkerPool: async ({
        effectiveTemplate,
        concurrency,
        existingWorker,
        preparedUserDataDirs
      }) => {
        poolCalls.push({ concurrency, existingWorker, preparedUserDataDirs });
        const workers = [];
        if (existingWorker && existingWorker.port) {
          workers.push({
            effectiveTemplate: {
              ...effectiveTemplate,
              edge_debugging_port: existingWorker.port,
              edge_user_data_dir: existingWorker.userDataDir,
              edge_profile_directory: existingWorker.profileDirectory
            }
          });
        }
        for (let index = workers.length; index < concurrency; index += 1) {
          workers.push({
            effectiveTemplate: {
              ...effectiveTemplate,
              edge_debugging_port: 9300 + index,
              edge_user_data_dir: preparedUserDataDirs[index - 1] || `profile-worker-${index + 1}`
            }
          });
        }
        return {
          workers,
          close: async () => undefined
        };
      }
    })
  );

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'auto-edge': true,
        'batch-concurrency': 4,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.equal(result.success, true);
    assert.equal(result.performance.concurrency, 4);
    assert.equal(result.performance.effectiveConcurrency, 3);
    assert.equal(preparedCalls.length, 0);
    assert.equal(poolCalls.length, 1);
    assert.equal(poolCalls[0].concurrency, 3);
    assert.deepEqual(poolCalls[0].preparedUserDataDirs, []);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('auto-edge shared tabs avoid locked profile copies and keep bounded parallelism', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-profile-locked-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [1, 2, 3].map((index) => ({
    url: `https://hotels.ctrip.com/hotels/detail/?hotelId=${930000 + index}`,
    hotelId: `profile-locked-${index}`,
    source: 'detail-input'
  }));
  const { mockedPaths } = installFastModeTaskRunnerMocks(tempDir, { hotelInputs });
  const preparedCalls = [];
  const poolCalls = [];
  const events = [];
  mockedPaths.push(
    installMock('../src/batch-edge-worker-pool', {
      cleanupBatchEdgeWorkerProfileClones: () => undefined,
      prepareBatchEdgeWorkerProfileClones: (params) => {
        preparedCalls.push(params);
        throw new Error('shared tab mode must not copy a locked profile');
      },
      createBatchEdgeWorkerPool: async ({ effectiveTemplate, concurrency, existingWorker }) => {
        poolCalls.push({ concurrency, existingWorker });
        return {
          workers: Array.from({ length: concurrency }, (_item, index) => ({
            effectiveTemplate: {
              ...effectiveTemplate,
              edge_debugging_port: existingWorker.port,
              edge_target_id: `locked-shared-target-${index + 1}`
            }
          })),
          close: async () => undefined
        };
      }
    })
  );

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'auto-edge': true,
        'batch-concurrency': 3,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir,
        onEvent: (event) => events.push(event)
      }
    );

    assert.equal(result.success, true);
    assert.equal(preparedCalls.length, 0);
    assert.equal(poolCalls.length, 1);
    assert.equal(poolCalls[0].concurrency, 3);
    assert.equal(result.performance.concurrency, 3);
    assert.equal(result.performance.effectiveConcurrency, 3);
    assert.equal(result.performance.parallelRequestedButDisabled, false);
    assert.equal(
      events.some((event) => event.type === 'edge:parallel-disabled'),
      false
    );
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('list input over max concurrency creates a capped shared-tab pool immediately', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-list-cap-three-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [1, 2, 3, 4, 5, 6].map((index) => ({
    url: `https://hotels.ctrip.com/hotels/detail/?hotelId=list-cap-${index}`,
    hotelId: `list-cap-${index}`,
    source: 'list-prefilter'
  }));
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, { hotelInputs });
  const preparedCalls = [];
  const poolCalls = [];
  mockedPaths.push(
    installMock('../src/batch-edge-worker-pool', {
      cleanupBatchEdgeWorkerProfileClones: () => undefined,
      prepareBatchEdgeWorkerProfileClones: (params) => {
        preparedCalls.push(params);
        return ['profile-worker-2', 'profile-worker-3'];
      },
      createBatchEdgeWorkerPool: async ({
        effectiveTemplate,
        concurrency,
        existingWorker,
        preparedUserDataDirs
      }) => {
        calls.order.push('create-pool');
        poolCalls.push({ concurrency, existingWorker, preparedUserDataDirs });
        return {
          workers: Array.from({ length: concurrency }, (_item, index) => ({
            effectiveTemplate: {
              ...effectiveTemplate,
              edge_debugging_port: 9400 + index,
              edge_user_data_dir: `capped-worker-${index + 1}`
            }
          })),
          close: async () => {
            calls.order.push('close-pool');
          }
        };
      }
    })
  );

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: 'https://hotels.ctrip.com/hotels/list?cityId=477&cityName=%E6%AD%A6%E6%B1%89',
        latestRun: latestRunPath,
        'auto-edge': true,
        'batch-concurrency': 6,
        desiredHotelCount: 6,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.equal(result.success, true);
    assert.equal(result.performance.concurrency, 6);
    assert.equal(result.performance.effectiveConcurrency, 3);
    assert.equal(preparedCalls.length, 0);
    assert.equal(poolCalls.length, 1);
    assert.equal(poolCalls[0].concurrency, 3);
    assert.notEqual(poolCalls[0].existingWorker, null);
    assert.deepEqual(poolCalls[0].preparedUserDataDirs, []);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('auto-edge login prep emits done only after Ctrip login is confirmed', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-login-unconfirmed-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const { mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    autoEdgeMock: {
      hasReusableEdgeProfile: () => false,
      runInteractiveEdgeLoginPrep: async () => ({
        success: true,
        loginConfirmed: false
      })
    }
  });

  try {
    const events = [];
    const { runHotelImportTask } = require('../src/task-runner');
    const paused = await runHotelImportTask(
      {
        url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=login-unconfirmed',
        latestRun: latestRunPath,
        'auto-edge': true,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir,
        onEvent: (event) => events.push(event)
      }
    );
    assert.equal(paused.status, 'paused');
    assert.equal(paused.accessIssue.kind, 'login_required');

    assert.ok(events.some((event) => event.type === 'edge:login-required'));
    assert.ok(events.some((event) => event.type === 'edge:login-unconfirmed'));
    assert.equal(
      events.some((event) => event.type === 'edge:login-done'),
      false
    );
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('auto-edge locked profile cookie check skips interactive login prompt', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-login-locked-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  let loginPrepCalls = 0;
  const { mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    autoEdgeMock: {
      inspectReusableEdgeProfile: () => ({
        reusable: false,
        hasBrowserProfile: true,
        hasCookieSignal: false,
        cookieReadBlocked: true,
        blockedPath: path.join(tempDir, 'edge-profile', 'Default', 'Network', 'Cookies'),
        blockedError: 'EBUSY: resource busy or locked'
      }),
      runInteractiveEdgeLoginPrep: async () => {
        loginPrepCalls += 1;
        throw new Error('locked profile should not open the interactive login window');
      }
    }
  });

  try {
    const events = [];
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=login-locked',
        latestRun: latestRunPath,
        'auto-edge': true,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir,
        onEvent: (event) => events.push(event)
      }
    );

    assert.equal(result.success, true);
    assert.equal(loginPrepCalls, 0);
    assert.equal(
      events.some((event) => event.type === 'edge:login-required'),
      false
    );
    assert.equal(
      events.some((event) => event.type === 'edge:login-unconfirmed'),
      false
    );
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch events include item index and total counts', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-batch-events-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=event1',
      hotelId: 'event1',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=event2',
      hotelId: 'event2',
      source: 'detail-input'
    }
  ];
  const { mockedPaths } = installFastModeTaskRunnerMocks(tempDir, { hotelInputs });

  try {
    const events = [];
    const { runHotelImportTask } = require('../src/task-runner');
    await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir,
        taskId: 'task',
        onEvent: (event) => events.push(event)
      }
    );

    const starts = events.filter((event) => event.type === 'batch:item-start');
    const dones = events.filter((event) => event.type === 'batch:item-done');
    const taskErrors = events.filter((event) => event.type === 'batch:item-error');
    const listStart = events.find((event) => event.type === 'list:start');
    const listDone = events.find((event) => event.type === 'list:done');
    assert.ok(listStart);
    assert.equal(listStart.message, '正在解析携程链接与列表页候选');
    assert.ok(listDone);
    assert.equal(listDone.message, '携程链接与列表页候选解析完成');
    assert.equal(listDone.details.expandedHotelCount, 2);
    assert.match(listDone.details.summary, /展开酒店=2/);
    assert.deepEqual(
      starts.map((event) => [event.details.index, event.details.total]),
      [
        [1, 2],
        [2, 2]
      ]
    );
    assert.deepEqual(
      dones.map((event) => [event.details.index, event.details.total]),
      [
        [1, 2],
        [2, 2]
      ]
    );
    assert.deepEqual(
      starts.map((event) => [
        event.details.taskId,
        event.details.hotelId,
        event.details.url,
        event.details.source
      ]),
      [
        ['task-1', 'event1', hotelInputs[0].url, 'detail-input'],
        ['task-2', 'event2', hotelInputs[1].url, 'detail-input']
      ]
    );
    assert.deepEqual(
      dones.map((event) => [
        event.details.taskId,
        event.details.hotelId,
        event.details.url,
        event.details.source
      ]),
      [
        ['task-1', 'event1', hotelInputs[0].url, 'detail-input'],
        ['task-2', 'event2', hotelInputs[1].url, 'detail-input']
      ]
    );
    assert.equal(taskErrors.length, 0);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch result items are sorted by input index', () => {
  const { buildBatchItems } = require('../src/batch-result-builder');

  const items = buildBatchItems(
    [
      { inputIndex: 3, success: true, hotelName: 'third' },
      { inputIndex: 1, success: true, hotelName: 'first' }
    ],
    [{ index: 2, url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=failed', error: 'boom' }]
  );

  assert.deepEqual(
    items.map((item) => item.index),
    [1, 2, 3]
  );
  assert.deepEqual(
    items.map((item) => item.success),
    [true, false, true]
  );
});

test('batch artifact writer derives ordered collections from itemResults', () => {
  const { prepareBatchCollections } = require('../src/batch-artifact-writer');

  const collections = prepareBatchCollections({
    reportDisabled: false,
    itemResults: [
      {
        index: 2,
        hotelInput: { hotelId: 'second' },
        childResult: { inputIndex: 2, success: true, eligibleHotels: [{ name: 'Hotel 2' }] },
        childPayload: { hotels: [{ name: 'Hotel 2' }] },
        savedHtmlFiles: ['second.html'],
        failedItem: null,
        durationMs: 7,
        performanceItem: { index: 2 },
        uncollectedItem: null
      },
      {
        index: 1,
        hotelInput: { hotelId: 'first' },
        childResult: null,
        childPayload: null,
        savedHtmlFiles: [],
        failedItem: { index: 1, url: 'https://example.test/1', error: 'boom' },
        durationMs: 0,
        performanceItem: null,
        uncollectedItem: null
      }
    ]
  });

  assert.deepEqual(
    collections.orderedItemResults.map((item) => item.index),
    [1, 2]
  );
  assert.deepEqual(collections.childResults, [
    { inputIndex: 2, success: true, eligibleHotels: [{ name: 'Hotel 2' }] }
  ]);
  assert.deepEqual(collections.resultPayloads, [{ hotels: [{ name: 'Hotel 2' }] }]);
  assert.deepEqual(collections.failedItems, [
    { index: 1, url: 'https://example.test/1', error: 'boom' }
  ]);
  assert.deepEqual(collections.allHotels, [{ name: 'Hotel 2' }]);
  assert.equal(collections.itemMs, 7);
});

test('batch artifact writer keeps full child result hotels when payload is compacted', () => {
  const { prepareBatchCollections } = require('../src/batch-artifact-writer');
  const fullHotels = Array.from({ length: 8 }, (_item, index) => ({
    name: `Hotel ${index + 1}`,
    room: `Room ${index + 1}`
  }));

  const collections = prepareBatchCollections({
    reportDisabled: false,
    itemResults: [
      {
        index: 1,
        hotelInput: { hotelId: 'full' },
        childResult: { inputIndex: 1, success: true, eligibleHotels: fullHotels },
        childPayload: { hotels: fullHotels.slice(0, 5) },
        savedHtmlFiles: [],
        failedItem: null,
        durationMs: 1,
        performanceItem: null,
        uncollectedItem: null
      }
    ]
  });

  assert.equal(collections.allHotels.length, 8);
  assert.deepEqual(collections.allHotels, fullHotels);
});

test('batch output payload keeps all writable hotels in normal report', () => {
  const { buildBatchOutputPayload } = require('../src/task-runner');
  const allHotels = Array.from({ length: 8 }, (_item, index) => ({ name: `Hotel ${index + 1}` }));

  const payload = buildBatchOutputPayload({
    args: {},
    template: { ctrip_url: 'https://hotels.ctrip.com/hotels/list?city=2' },
    matchedTemplate: null,
    effectiveTemplate: {},
    compareAppSettings: {},
    expandedInputs: {
      inputMode: 'list',
      requestedUrls: ['https://hotels.ctrip.com/hotels/list?city=2'],
      hotelInputs: [{ url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=1' }],
      skippedUrls: [],
      summary: {},
      listResults: []
    },
    resultPayloads: [],
    childResults: [],
    failedItems: [],
    allHotels,
    writeResult: null,
    performance: {},
    reportLevel: 'normal'
  });

  assert.equal(payload.hotels.length, 8);
});

test('batch report writer propagates report failures before latest-run is written', async () => {
  const {
    writeBatchLatestRunSummary,
    writeBatchReportArtifact
  } = require('../src/batch-artifact-writer');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-report-fail-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const phases = [];
  const batchPerf = {
    runPhase: async (phaseName, _meta, action) => {
      phases.push(phaseName);
      return action();
    },
    phase: (phaseName) => {
      phases.push(phaseName);
      return {
        end(status) {
          phases.push(`${phaseName}:${status}`);
        }
      };
    }
  };

  try {
    await assert.rejects(
      () =>
        writeBatchReportArtifact({
          batchPerf,
          outputPath: path.join(tempDir, 'report.json'),
          outputPayload: { success: true },
          performance: {},
          reportLevel: 'normal',
          allHotels: [],
          writeJsonFileImpl: async () => {
            throw new Error('report disk failure');
          }
        }),
      /report disk failure/
    );

    assert.equal(fs.existsSync(latestRunPath), false);
    assert.deepEqual(phases, ['write_report']);

    await writeBatchLatestRunSummary({
      batchPerf,
      latestRunPath,
      result: { success: true, eligibleCount: 0 },
      allHotels: []
    });
    assert.equal(fs.existsSync(latestRunPath), true);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch app writeback runs only after all serial detail items finish', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-write-order-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=order1',
      hotelId: 'order1',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=order2',
      hotelId: 'order2',
      source: 'detail-input'
    }
  ];
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, { hotelInputs });

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'report-level': 'off',
        'write-app-data': true,
        'unsafe-allow-unreviewed-write': true
      },
      {
        workingDirectory: tempDir
      }
    );

    const appendIndex = calls.order.indexOf('append');
    assert.notEqual(appendIndex, -1);
    assert.ok(appendIndex > calls.order.lastIndexOf('scrape:order2'));
    assert.equal(calls.appendHotelsToStore, 1);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch continues after one detail item fails', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-partial-fail-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=fail1',
      hotelId: 'fail1',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=ok2',
      hotelId: 'ok2',
      source: 'detail-input'
    }
  ];
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: (hotelInput) => {
      if (hotelInput.hotelId === 'fail1') {
        throw new Error('simulated scrape failure');
      }
      return {
        hotel_name: '继续成功酒店',
        address: '继续成功地址',
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: { title: '大床房', price: 188, prices: [188], occupancy: 2 },
        room_candidates: [{ title: '大床房', price: 188 }],
        raw_room_candidates: [{ title: '大床房', price: 188, raw: true }],
        eligible_rooms: [{ title: '大床房', price: 188, occupancy: 2 }],
        room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
        page_snapshot: {
          source_url: hotelInput.url,
          saved_html_files: [],
          room_candidates_count: 1,
          room_price_visible: true,
          capture_method: 'html_only',
          wait_reason: ''
        },
        performance: { totalMs: 3, htmlMs: 1, directReplayMs: 0, edgeCaptureMs: 0, waitDataMs: 1 }
      };
    }
  });

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.equal(calls.scrape, 2);
    assert.equal(result.success, true);
    assert.equal(result.batchMode, true);
    assert.equal(result.failedItems.length, 1);
    assert.equal(result.failedItems[0].index, 1);
    assert.equal(result.items.length, 2);
    assert.deepEqual(
      result.items.map((item) => [item.index, item.success]),
      [
        [1, false],
        [2, true]
      ]
    );
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch does not retry a soft Edge no-price signal', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-uncollected-retry-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=retry-ok',
      hotelId: 'retry-ok',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=retry-miss',
      hotelId: 'retry-miss',
      source: 'detail-input'
    }
  ];
  const attempts = new Map();
  const makeScrapeResult = (hotelInput, price) => ({
    hotel_name: `重试酒店${hotelInput.hotelId}`,
    address: `重试地址${hotelInput.hotelId}`,
    ctrip_score: 4.8,
    geo: { location: '114.1,30.1' },
    room: {
      title: '大床房',
      standard_title: '大床房',
      price,
      prices: price === null ? [] : [price],
      occupancy: 2
    },
    room_candidates: [{ title: '大床房', standard_title: '大床房', price }],
    raw_room_candidates: [{ title: '大床房', price, raw: true }],
    eligible_rooms:
      price === null ? [] : [{ title: '大床房', standard_title: '大床房', price, occupancy: 2 }],
    room_selection_diagnostics: {
      evaluations: [{ action: price === null ? 'rejected' : 'selected' }],
      eligibleRooms: []
    },
    page_snapshot: {
      source_url: hotelInput.url,
      room_candidates_count: 1,
      raw_room_candidates_count: 1,
      eligible_room_count: price === null ? 0 : 1,
      room_price_visible: price !== null,
      selected_room_source: price === null ? 'desktop' : 'edge-cdp',
      capture_method: price === null ? 'edge_cdp_then_api_replay' : 'html_then_edge_cdp',
      wait_reason: price === null ? 'retry_after_edge_failed' : 'missing_price',
      edge_fallback_used: true,
      api_replay_used: price === null,
      tracked_url_count: 1,
      sources: []
    },
    performance: {
      totalMs: 3,
      htmlMs: 1,
      edgeCaptureMs: 1,
      directReplayMs: price === null ? 1 : 0,
      waitDataMs: 1
    }
  });
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: (hotelInput) => {
      const nextAttempt = (attempts.get(hotelInput.hotelId) || 0) + 1;
      attempts.set(hotelInput.hotelId, nextAttempt);
      if (hotelInput.hotelId === 'retry-miss' && nextAttempt === 1) {
        return makeScrapeResult(hotelInput, null);
      }
      return makeScrapeResult(hotelInput, hotelInput.hotelId === 'retry-ok' ? 188 : 266);
    }
  });

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'auto-edge': true,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.equal(calls.scrape, 2);
    assert.equal(attempts.get('retry-miss'), 1);
    assert.equal(result.eligibleCount, 1);
    assert.deepEqual(
      result.items.map((item) => item.eligibleCount),
      [1, 0]
    );
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch rethrows cancellation from the last detail item instead of partial success', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-batch-cancel-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=cancel-ok1',
      hotelId: 'cancel-ok1',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=cancel-ok2',
      hotelId: 'cancel-ok2',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=cancel-last',
      hotelId: 'cancel-last',
      source: 'detail-input'
    }
  ];
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: (hotelInput) => {
      if (hotelInput.hotelId === 'cancel-last') {
        const error = new Error('任务已取消');
        error.name = 'AbortError';
        throw error;
      }
      return {
        hotel_name: `取消前成功酒店${hotelInput.hotelId}`,
        address: `取消前成功地址${hotelInput.hotelId}`,
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: { title: '大床房', price: 188, prices: [188], occupancy: 2 },
        room_candidates: [{ title: '大床房', price: 188 }],
        raw_room_candidates: [{ title: '大床房', price: 188, raw: true }],
        eligible_rooms: [{ title: '大床房', price: 188, occupancy: 2 }],
        room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
        page_snapshot: {
          source_url: hotelInput.url,
          saved_html_files: [],
          room_candidates_count: 1,
          room_price_visible: true,
          capture_method: 'html_only',
          wait_reason: ''
        },
        performance: { totalMs: 3, htmlMs: 1, directReplayMs: 0, edgeCaptureMs: 0, waitDataMs: 1 }
      };
    }
  });

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    await assert.rejects(
      () =>
        runHotelImportTask(
          {
            url: hotelInputs.map((item) => item.url),
            latestRun: latestRunPath,
            'report-level': 'off'
          },
          {
            workingDirectory: tempDir
          }
        ),
      /任务已取消/
    );

    assert.equal(calls.scrape, 3);
    assert.equal(fs.existsSync(latestRunPath), false);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('runHotelImportTask aborts before collection when signal is already cancelled', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const controller = new AbortController();
  controller.abort();

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    await assert.rejects(
      () =>
        runHotelImportTask(
          {
            url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=cancelled'
          },
          {
            signal: controller.signal
          }
        ),
      /任务已取消/
    );
  } finally {
    clearModules([taskRunnerPath]);
  }
});

test('batch concurrency greater than one runs with bounded parallel workers', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-concurrency-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=concurrency1',
      hotelId: 'concurrency1',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=concurrency2',
      hotelId: 'concurrency2',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=concurrency3',
      hotelId: 'concurrency3',
      source: 'detail-input'
    }
  ];
  let activeScrapes = 0;
  let maxActiveScrapes = 0;
  const { mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: async (hotelInput) => {
      activeScrapes += 1;
      maxActiveScrapes = Math.max(maxActiveScrapes, activeScrapes);
      await new Promise((resolve) =>
        setTimeout(resolve, hotelInput.hotelId === 'concurrency1' ? 30 : 5)
      );
      activeScrapes -= 1;
      return {
        hotel_name: `并发酒店${hotelInput.hotelId}`,
        address: `并发地址${hotelInput.hotelId}`,
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: { title: '大床房', price: 188, prices: [188], occupancy: 2 },
        room_candidates: [{ title: '大床房', price: 188 }],
        raw_room_candidates: [{ title: '大床房', price: 188, raw: true }],
        eligible_rooms: [{ title: '大床房', price: 188, occupancy: 2 }],
        room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
        page_snapshot: {
          source_url: hotelInput.url,
          saved_html_files: [],
          room_candidates_count: 1,
          room_price_visible: true,
          capture_method: 'html_only',
          wait_reason: ''
        },
        performance: { totalMs: 3, htmlMs: 1, directReplayMs: 0, edgeCaptureMs: 0, waitDataMs: 1 }
      };
    }
  });

  try {
    const records = [];
    const events = [];
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir,
        concurrency: 3,
        perfLogger: {
          enabled: true,
          write(record) {
            records.push(record);
            return record;
          }
        },
        onEvent(event) {
          events.push(event);
        }
      }
    );

    assert.equal(result.performance.concurrency, 3);
    assert.equal(result.performance.effectiveConcurrency, 3);
    assert.equal(result.performance.parallelRequestedButDisabled, false);
    assert.equal(maxActiveScrapes, 3);
    assert.deepEqual(
      result.items.map((item) => item.index),
      [1, 2, 3]
    );
    assert.equal(
      records.some((record) => record.event === 'parallel_requested_but_disabled'),
      false
    );
    const batchStartEvent = events.find((event) => event.type === 'batch:start');
    assert.ok(batchStartEvent);
    assert.equal(batchStartEvent.details.requestedConcurrency, 3);
    assert.equal(batchStartEvent.details.effectiveConcurrency, 3);
    assert.equal(batchStartEvent.details.parallelRequestedButDisabled, false);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch concurrency caps requested auto-edge workers at three', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'hotel-task-runner-concurrency-cap-three-')
  );
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [1, 2, 3, 4, 5, 6].map((index) => ({
    url: `https://hotels.ctrip.com/hotels/detail/?hotelId=concurrency-cap-${index}`,
    hotelId: `concurrency-cap-${index}`,
    source: 'detail-input'
  }));
  let activeScrapes = 0;
  let maxActiveScrapes = 0;
  const { mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: async (hotelInput) => {
      activeScrapes += 1;
      maxActiveScrapes = Math.max(maxActiveScrapes, activeScrapes);
      await new Promise((resolve) => setTimeout(resolve, 20));
      activeScrapes -= 1;
      return {
        hotel_name: `并发上限酒店${hotelInput.hotelId}`,
        address: `并发上限地址${hotelInput.hotelId}`,
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: { title: '大床房', price: 188, prices: [188], occupancy: 2 },
        room_candidates: [{ title: '大床房', price: 188 }],
        raw_room_candidates: [{ title: '大床房', price: 188, raw: true }],
        eligible_rooms: [{ title: '大床房', price: 188, occupancy: 2 }],
        room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
        page_snapshot: {
          source_url: hotelInput.url,
          saved_html_files: [],
          room_candidates_count: 1,
          room_price_visible: true,
          capture_method: 'html_only',
          wait_reason: ''
        },
        performance: { totalMs: 3, htmlMs: 1, directReplayMs: 0, edgeCaptureMs: 0, waitDataMs: 1 }
      };
    }
  });

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'report-level': 'off',
        'auto-edge': true,
        'batch-concurrency': 6
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.equal(result.performance.concurrency, 6);
    assert.equal(result.performance.effectiveConcurrency, 3);
    assert.equal(maxActiveScrapes, 3);
    assert.deepEqual(
      result.items.map((item) => item.index),
      [1, 2, 3, 4, 5, 6]
    );
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch concurrency caps shared Edge sessions at three', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'hotel-task-runner-shared-edge-cap-three-')
  );
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [1, 2, 3, 4, 5, 6].map((index) => ({
    url: `https://hotels.ctrip.com/hotels/detail/?hotelId=shared-edge-cap-${index}`,
    hotelId: `shared-edge-cap-${index}`,
    source: 'detail-input'
  }));
  let activeScrapes = 0;
  let maxActiveScrapes = 0;
  const { mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: async (hotelInput) => {
      activeScrapes += 1;
      maxActiveScrapes = Math.max(maxActiveScrapes, activeScrapes);
      await new Promise((resolve) => setTimeout(resolve, 20));
      activeScrapes -= 1;
      return {
        hotel_name: `共享会话上限酒店${hotelInput.hotelId}`,
        address: `共享会话上限地址${hotelInput.hotelId}`,
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: { title: '大床房', price: 188, prices: [188], occupancy: 2 },
        room_candidates: [{ title: '大床房', price: 188 }],
        raw_room_candidates: [{ title: '大床房', price: 188, raw: true }],
        eligible_rooms: [{ title: '大床房', price: 188, occupancy: 2 }],
        room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
        page_snapshot: {
          source_url: hotelInput.url,
          saved_html_files: [],
          room_candidates_count: 1,
          room_price_visible: true,
          capture_method: 'html_only',
          wait_reason: ''
        },
        performance: { totalMs: 3, htmlMs: 1, directReplayMs: 0, edgeCaptureMs: 0, waitDataMs: 1 }
      };
    }
  });

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'report-level': 'off',
        'batch-concurrency': 6
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.equal(result.performance.concurrency, 6);
    assert.equal(result.performance.effectiveConcurrency, 3);
    assert.equal(maxActiveScrapes, 3);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch pipeline caps Ctrip scrapes and AMap transit at three', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-pipeline-cap-three-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = Array.from({ length: 8 }, (_item, index) => ({
    url: `https://hotels.ctrip.com/hotels/detail/?hotelId=pipeline-${index + 1}`,
    hotelId: `pipeline-${index + 1}`,
    source: 'detail-input'
  }));
  let activeScrapes = 0;
  let maxActiveScrapes = 0;
  let activeTransits = 0;
  let maxActiveTransits = 0;
  const order = [];
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: async (hotelInput) => {
      activeScrapes += 1;
      maxActiveScrapes = Math.max(maxActiveScrapes, activeScrapes);
      order.push(`scrape-start:${hotelInput.hotelId}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push(`scrape-end:${hotelInput.hotelId}`);
      activeScrapes -= 1;
      return {
        hotel_name: `流水线酒店${hotelInput.hotelId}`,
        address: `流水线地址${hotelInput.hotelId}`,
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: { title: '大床房', price: 188, prices: [188], occupancy: 2 },
        room_candidates: [{ title: '大床房', price: 188 }],
        raw_room_candidates: [{ title: '大床房', price: 188, raw: true }],
        eligible_rooms: [{ title: '大床房', price: 188, occupancy: 2 }],
        room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
        page_snapshot: {
          source_url: hotelInput.url,
          saved_html_files: [],
          room_candidates_count: 1,
          room_price_visible: true,
          capture_method: 'html_only',
          wait_reason: ''
        },
        performance: { totalMs: 3, htmlMs: 1, directReplayMs: 0, edgeCaptureMs: 0, waitDataMs: 1 }
      };
    },
    getTransitInfo: async (address) => {
      activeTransits += 1;
      maxActiveTransits = Math.max(maxActiveTransits, activeTransits);
      order.push(`transit-start:${address}`);
      await new Promise((resolve) => setTimeout(resolve, 60));
      order.push(`transit-end:${address}`);
      activeTransits -= 1;
      return {
        route: { durationMinutes: 20 },
        nearestSubway: { name: '测试站', distanceKm: 0.6 }
      };
    }
  });

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'report-level': 'off',
        'batch-concurrency': 6
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.equal(result.performance.concurrency, 6);
    assert.equal(result.performance.effectiveConcurrency, 3);
    assert.equal(calls.scrape, 8);
    assert.equal(calls.transit, 8);
    assert.equal(maxActiveScrapes, 3);
    assert.equal(maxActiveTransits, 3);
    assert.deepEqual(
      result.items.map((item) => item.index),
      [1, 2, 3, 4, 5, 6, 7, 8]
    );
    const firstTransitStartIndex = order.findIndex((entry) => entry.startsWith('transit-start:'));
    const firstTransitEndIndex = order.findIndex((entry) => entry.startsWith('transit-end:'));
    const duringTransit = order.slice(firstTransitStartIndex + 1, firstTransitEndIndex);
    assert.ok(duringTransit.some((entry) => entry.startsWith('scrape-start:')));
    assert.ok(
      order.slice(0, firstTransitEndIndex).filter((entry) => entry.startsWith('scrape-start:'))
        .length <= 6
    );
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch-concurrency argument enables parallel collection while preserving result order', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-arg-concurrency-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=arg-concurrency1',
      hotelId: 'arg-concurrency1',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=arg-concurrency2',
      hotelId: 'arg-concurrency2',
      source: 'detail-input'
    }
  ];
  let activeScrapes = 0;
  let maxActiveScrapes = 0;
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    scrapeResultForHotelInput: async (hotelInput) => {
      activeScrapes += 1;
      maxActiveScrapes = Math.max(maxActiveScrapes, activeScrapes);
      await new Promise((resolve) =>
        setTimeout(resolve, hotelInput.hotelId === 'arg-concurrency1' ? 25 : 5)
      );
      activeScrapes -= 1;
      return {
        hotel_name: `参数并发酒店${hotelInput.hotelId}`,
        address: `参数并发地址${hotelInput.hotelId}`,
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: { title: '大床房', price: 188, prices: [188], occupancy: 2 },
        room_candidates: [{ title: '大床房', price: 188 }],
        raw_room_candidates: [{ title: '大床房', price: 188, raw: true }],
        eligible_rooms: [{ title: '大床房', price: 188, occupancy: 2 }],
        room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
        page_snapshot: {
          source_url: hotelInput.url,
          saved_html_files: [],
          room_candidates_count: 1,
          room_price_visible: true,
          capture_method: 'html_only',
          wait_reason: ''
        },
        performance: { totalMs: 3, htmlMs: 1, directReplayMs: 0, edgeCaptureMs: 0, waitDataMs: 1 }
      };
    }
  });

  try {
    const records = [];
    const events = [];
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'report-level': 'off',
        'batch-concurrency': 2
      },
      {
        workingDirectory: tempDir,
        perfLogger: {
          enabled: true,
          write(record) {
            records.push(record);
            return record;
          }
        },
        onEvent(event) {
          events.push(event);
        }
      }
    );

    assert.equal(calls.scrape, 2);
    assert.equal(result.performance.concurrency, 2);
    assert.equal(result.performance.effectiveConcurrency, 2);
    assert.equal(result.performance.parallelRequestedButDisabled, false);
    assert.equal(maxActiveScrapes, 2);
    assert.deepEqual(
      result.items.map((item) => item.index),
      [1, 2]
    );
    assert.equal(
      records.some((record) => record.event === 'parallel_requested_but_disabled'),
      false
    );
    const batchStartEvent = events.find((event) => event.type === 'batch:start');
    assert.ok(batchStartEvent);
    assert.equal(batchStartEvent.details.requestedConcurrency, 2);
    assert.equal(batchStartEvent.details.effectiveConcurrency, 2);
    assert.equal(batchStartEvent.details.parallelRequestedButDisabled, false);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch auto-edge lets detail items use default capture strategy unless explicitly set', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-parallel-edge-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=edge1',
      hotelId: 'edge1',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=edge2',
      hotelId: 'edge2',
      source: 'detail-input'
    }
  ];
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, { hotelInputs });

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'auto-edge': true,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.equal(result.success, true);
    assert.equal(result.batchMode, true);
    assert.equal(calls.scrape, 2);
    assert.equal(calls.scrapeOptions.length, 2);
    assert.deepEqual(
      calls.scrapeOptions.map((item) => item.captureStrategy),
      ['browser_first', 'browser_first']
    );
    assert.deepEqual(
      calls.scrapeOptions.map((item) => item.edgeParallelCancelPolicy),
      ['none', 'none']
    );
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch explicit captureStrategy is preserved when auto-edge is enabled', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-explicit-strategy-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=edge-explicit-1',
      hotelId: 'edge-explicit-1',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=edge-explicit-2',
      hotelId: 'edge-explicit-2',
      source: 'detail-input'
    }
  ];
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, { hotelInputs });

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'auto-edge': true,
        'capture-strategy': 'html_first',
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.equal(result.success, true);
    assert.equal(result.batchMode, true);
    assert.equal(calls.scrape, 2);
    assert.deepEqual(
      calls.scrapeOptions.map((item) => item.captureStrategy),
      ['html_first', 'html_first']
    );
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch auto-edge concurrency shares one debugging port across persistent worker targets', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-edge-concurrency-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const hotelInputs = [
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=edge-concurrent-1',
      hotelId: 'edge-concurrent-1',
      source: 'detail-input'
    },
    {
      url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=edge-concurrent-2',
      hotelId: 'edge-concurrent-2',
      source: 'detail-input'
    }
  ];
  let activeScrapes = 0;
  let maxActiveScrapes = 0;
  const observedPorts = [];
  const observedTargetIds = [];
  const { calls, mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    hotelInputs,
    onScrapeOptions: (scrapeOptions) => {
      observedPorts.push(scrapeOptions.edgeSession && scrapeOptions.edgeSession.debuggingPort);
      observedTargetIds.push(scrapeOptions.edgeSession && scrapeOptions.edgeSession.targetId);
    },
    scrapeResultForHotelInput: async (hotelInput) => {
      activeScrapes += 1;
      maxActiveScrapes = Math.max(maxActiveScrapes, activeScrapes);
      await new Promise((resolve) => setTimeout(resolve, 10));
      activeScrapes -= 1;
      return {
        hotel_name: `Edge 并发酒店${hotelInput.hotelId}`,
        address: `Edge 并发地址${hotelInput.hotelId}`,
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: { title: '大床房', price: 188, prices: [188], occupancy: 2 },
        room_candidates: [{ title: '大床房', price: 188 }],
        raw_room_candidates: [{ title: '大床房', price: 188, raw: true }],
        eligible_rooms: [{ title: '大床房', price: 188, occupancy: 2 }],
        room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
        page_snapshot: {
          source_url: hotelInput.url,
          saved_html_files: [],
          room_candidates_count: 1,
          room_price_visible: true,
          capture_method: 'html_only',
          wait_reason: ''
        },
        performance: { totalMs: 3, htmlMs: 1, directReplayMs: 0, edgeCaptureMs: 0, waitDataMs: 1 }
      };
    }
  });

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: hotelInputs.map((item) => item.url),
        latestRun: latestRunPath,
        'auto-edge': true,
        'edge-user-data-dir': path.join(tempDir, 'edge-profile'),
        'report-level': 'off',
        'batch-concurrency': 2
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.equal(result.success, true);
    assert.equal(result.performance.effectiveConcurrency, 2);
    assert.equal(maxActiveScrapes, 2);
    assert.equal(new Set(observedPorts).size, 1);
    assert.equal(new Set(observedTargetIds).size, 2);
    assert.ok(calls.order.some((item) => item.startsWith('close-edge:')));
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('task runner forwards scraper login prompt events to task console', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-login-event-'));
  const latestRunPath = path.join(tempDir, 'latest-run.json');
  const { mockedPaths } = installFastModeTaskRunnerMocks(tempDir, {
    onScrapeOptions: (scrapeOptions) => {
      assert.equal(typeof scrapeOptions.onEvent, 'function');
      scrapeOptions.onEvent('edge:login-required', '检测到携程登录提示', {
        reason: '页面出现携程登录弹窗。',
        stage: 'edge_page_ready'
      });
    }
  });

  try {
    const events = [];
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=login-event',
        latestRun: latestRunPath,
        'report-level': 'off'
      },
      {
        workingDirectory: tempDir,
        onEvent: (event) => events.push(event)
      }
    );

    assert.equal(result.success, true);
    assert.ok(
      events.some(
        (event) =>
          event.type === 'edge:login-required' &&
          event.message === '检测到携程登录提示' &&
          event.details &&
          event.details.stage === 'edge_page_ready'
      )
    );
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('runHotelImportTask reuses prepared context for batch detail items', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const calls = {
    loadStore: 0,
    scrape: 0,
    transit: 0
  };
  const mockedPaths = [];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-'));

  mockedPaths.push(
    installMock('../src/compare-app-bridge', {
      appendHotelsToStore: () => ({ operation: 'append', count: 1 }),
      findTemplateInStore: () => ({
        template_id: 'tpl-1',
        template_name: '实验',
        destination: '武汉站'
      }),
      getCompareAppStorePath: () => path.join(tempDir, 'hotel-data.json'),
      loadCompareAppStore: () => {
        calls.loadStore += 1;
        return {
          settings: {},
          templates: []
        };
      }
    })
  );
  mockedPaths.push(
    installMock('../src/ctrip-list', {
      buildListResultsSummary: () => [],
      describeExpandedInput: () => '模式=multi-detail，展开酒店=2',
      expandCtripHotelInputs: async () => ({
        inputMode: 'multi-detail',
        requestedUrls: [
          'https://hotels.ctrip.com/hotels/detail/?hotelId=9001',
          'https://hotels.ctrip.com/hotels/detail/?hotelId=9002'
        ],
        hotelInputs: [
          {
            url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=9001',
            hotelId: '9001',
            source: 'detail-input'
          },
          {
            url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=9002',
            hotelId: '9002',
            source: 'detail-input'
          }
        ],
        listResults: [],
        skippedUrls: [],
        performance: { totalMs: 2, listCollectMs: 0, lists: [] },
        summary: {
          inputMode: 'multi-detail',
          requestedUrlCount: 2,
          detailInputCount: 2,
          listInputCount: 0,
          expandedHotelCount: 2,
          filters: {},
          performance: { totalMs: 2, listCollectMs: 0, lists: [] }
        }
      }),
      normalizeListFiltersFromArgs: () => ({ desiredHotelCount: 2 })
    })
  );
  mockedPaths.push(
    installMock('../src/ctrip-scraper', {
      scrapeCtripHotel: async (url) => {
        calls.scrape += 1;
        const hotelId = url.includes('9002') ? '9002' : '9001';
        return {
          hotel_name: `测试酒店${hotelId}`,
          address: `测试地址${hotelId}`,
          ctrip_score: 4.8,
          geo: { location: `114.${hotelId.slice(-1)},30.${hotelId.slice(-1)}` },
          room: { title: '大床房', price: 188, prices: [188], occupancy: 2 },
          room_candidates: [{ title: '大床房', price: 188 }],
          raw_room_candidates: [{ title: '大床房', price: 188, raw: true }],
          eligible_rooms: [{ title: '大床房', price: 188, occupancy: 2 }],
          room_selection_diagnostics: { evaluations: [{ action: 'selected' }], eligibleRooms: [] },
          page_snapshot: {
            source_url: url,
            saved_html_files: [],
            room_candidates_count: 1,
            room_price_visible: true
          },
          performance: { totalMs: 3, htmlMs: 1, directReplayMs: 0, edgeCaptureMs: 0 }
        };
      }
    })
  );
  mockedPaths.push(
    installMock('../src/amap', {
      getTransitInfo: async () => {
        calls.transit += 1;
        return {
          route: { durationMinutes: 20 },
          nearestSubway: { name: '测试站', distanceKm: 0.6 }
        };
      }
    })
  );
  mockedPaths.push(
    installMock('../src/hotel-record', {
      buildHotelRecord: (template, scraped) => ({
        template_id: template.template_id,
        name: scraped.hotel_name,
        room_type: '大床房',
        total_price: 188,
        ctrip_score: scraped.ctrip_score,
        subway_distance: '0.6',
        transport_time: '20',
        bus_route: '测试路线'
      }),
      buildEligibleRoomRecords: (template, scraped) => [
        {
          template_id: template.template_id,
          name: scraped.hotel_name,
          room_type: '大床房',
          original_room_type: '大床房',
          daily_price: 188,
          total_price: 188,
          ctrip_score: scraped.ctrip_score,
          subway_distance: '0.6',
          transport_time: '20',
          bus_route: '测试路线'
        }
      ]
    })
  );
  mockedPaths.push(
    installMock('../src/template-loader', {
      applyMatchedTemplate: (template, matchedTemplate) => ({
        ...template,
        ...matchedTemplate,
        template_id: 'tpl-1',
        template_name: '实验',
        destination: '武汉站',
        check_in_date: '2026-06-01',
        check_out_date: '2026-06-02',
        room_count: 1
      }),
      loadTemplate: () => ({}),
      mergeTemplateWithArgs: (_templateFromFile, args) => ({
        template_id: args.templateId || 'tpl-1',
        template_name: args.templateName || '实验',
        ctrip_url: args.url,
        destination: '武汉站',
        check_in_date: '2026-06-01',
        check_out_date: '2026-06-02',
        room_count: 1
      }),
      validateTemplate: () => undefined
    })
  );

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: [
          'https://hotels.ctrip.com/hotels/detail/?hotelId=9001',
          'https://hotels.ctrip.com/hotels/detail/?hotelId=9002'
        ],
        latestRun: path.join(tempDir, 'latest-run.json')
      },
      {
        workingDirectory: tempDir
      }
    );

    assert.equal(calls.loadStore, 1);
    assert.deepEqual(result.failedItems, []);
    assert.equal(calls.scrape, 2);
    assert.equal(calls.transit, 2);
    assert.equal(result.batchMode, true);
    assert.equal(result.success, true);
    assert.equal(result.items.length, 2);
    assert.equal(result.eligibleCount, 2);
    assert.equal(result.batchStats.succeededCount, 2);
    assert.ok(result.batchStats.performance);
    assert.ok(Array.isArray(result.batchStats.performance.items));
    assert.equal(result.batchStats.performance.items.length, 2);
    assert.match(result.items[0].outputPath, /batch-items/);

    const outputPayload = JSON.parse(fs.readFileSync(result.outputPath, 'utf8'));
    assert.equal(outputPayload.batchMode, true);
    assert.equal(outputPayload.items.length, 2);
    assert.ok(outputPayload.batchStats.performance);
    assert.ok(outputPayload.scrape_debug.performance);
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('runHotelImportTask completes a single detail URL without batch writeResult scope leak', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  delete require.cache[taskRunnerPath];

  const events = [];
  const mockedPaths = [];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-single-'));

  mockedPaths.push(
    installMock('../src/compare-app-bridge', {
      appendHotelsToStore: () => ({ operation: 'append', count: 1 }),
      findTemplateInStore: () => ({
        template_id: 'tpl-1',
        template_name: '实验',
        destination: '武汉站'
      }),
      getCompareAppStorePath: () => path.join(tempDir, 'hotel-data.json'),
      loadCompareAppStore: () => ({
        settings: {},
        templates: []
      })
    })
  );
  mockedPaths.push(
    installMock('../src/ctrip-list', {
      buildListResultsSummary: () => [],
      describeExpandedInput: () => '模式=detail，展开酒店=1',
      expandCtripHotelInputs: async () => ({
        inputMode: 'detail',
        requestedUrls: ['https://hotels.ctrip.com/hotels/detail/?hotelId=997775'],
        hotelInputs: [
          {
            url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=997775',
            hotelId: '997775',
            source: 'detail-input'
          }
        ],
        listResults: [],
        skippedUrls: [],
        performance: { totalMs: 1, listCollectMs: 0, lists: [] },
        summary: {
          inputMode: 'detail',
          requestedUrlCount: 1,
          detailInputCount: 1,
          listInputCount: 0,
          expandedHotelCount: 1,
          filters: {},
          performance: { totalMs: 1, listCollectMs: 0, lists: [] }
        }
      }),
      normalizeListFiltersFromArgs: () => ({})
    })
  );
  mockedPaths.push(
    installMock('../src/ctrip-scraper', {
      scrapeCtripHotel: async (url) => ({
        hotel_name: '武汉测试酒店',
        address: '武汉测试地址',
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: { title: '大床房', price: 188, prices: [188], occupancy: 2 },
        room_candidates: [],
        raw_room_candidates: [],
        eligible_rooms: [],
        room_selection_diagnostics: { evaluations: [], eligibleRooms: [] },
        page_snapshot: {
          source_url: url,
          saved_html_files: [],
          room_candidates_count: 1,
          room_price_visible: true
        },
        performance: { totalMs: 3, htmlMs: 1, directReplayMs: 0, edgeCaptureMs: 0 }
      })
    })
  );
  mockedPaths.push(
    installMock('../src/amap', {
      getTransitInfo: async () => ({
        route: { durationMinutes: 20 },
        nearestSubway: { name: '测试站', distanceKm: 0.6 }
      })
    })
  );
  mockedPaths.push(
    installMock('../src/hotel-record', {
      buildHotelRecord: (template, scraped) => ({
        template_id: template.template_id,
        name: scraped.hotel_name,
        room_type: '大床房',
        total_price: 188,
        ctrip_score: scraped.ctrip_score,
        subway_distance: '0.6',
        transport_time: '20',
        bus_route: '测试路线'
      }),
      buildEligibleRoomRecords: (template, scraped) => [
        {
          template_id: template.template_id,
          name: scraped.hotel_name,
          room_type: '大床房',
          original_room_type: '大床房',
          daily_price: 188,
          total_price: 188,
          ctrip_score: scraped.ctrip_score,
          subway_distance: '0.6',
          transport_time: '20',
          bus_route: '测试路线'
        }
      ]
    })
  );
  mockedPaths.push(
    installMock('../src/template-loader', {
      applyMatchedTemplate: (template, matchedTemplate) => ({
        ...template,
        ...matchedTemplate,
        template_id: 'tpl-1',
        template_name: '实验',
        destination: '武汉站',
        check_in_date: '2026-06-01',
        check_out_date: '2026-06-02',
        room_count: 1
      }),
      loadTemplate: () => ({}),
      mergeTemplateWithArgs: (_templateFromFile, args) => ({
        template_id: args.templateId || 'tpl-1',
        template_name: args.templateName || '实验',
        ctrip_url: args.url,
        destination: '武汉站',
        check_in_date: '2026-06-01',
        check_out_date: '2026-06-02',
        room_count: 1
      }),
      validateTemplate: () => undefined
    })
  );

  try {
    const { runHotelImportTask } = require('../src/task-runner');
    const result = await runHotelImportTask(
      {
        url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=997775&checkIn=2026-06-01&checkOut=2026-06-02&adult=3',
        latestRun: path.join(tempDir, 'latest-run.json')
      },
      {
        workingDirectory: tempDir,
        onEvent: (event) => events.push(event)
      }
    );

    assert.equal(result.success, true);
    assert.notEqual(result.batchMode, true);
    assert.equal(result.hotelName, '武汉测试酒店');
    assert.equal(result.writeResult, null);
    assert.ok(
      events.some(
        (event) => event.type === 'task:done' && event.details && event.details.wrote === false
      )
    );
  } finally {
    clearModules([taskRunnerPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('write_report perf phase includes report_bytes and timing fields for single hotel', async () => {
  const taskRunnerPath = require.resolve('../src/task-runner');
  const perfPath = require.resolve('../src/runtime/perf');
  const devPerfPath = require.resolve('../../devtools/perf-log');
  const previousEnv = {
    HOTEL_COLLECTOR_ENV: process.env.HOTEL_COLLECTOR_ENV,
    ENABLE_PERF_LOG: process.env.ENABLE_PERF_LOG
  };
  process.env.HOTEL_COLLECTOR_ENV = 'dev';
  process.env.ENABLE_PERF_LOG = '1';
  delete require.cache[taskRunnerPath];
  delete require.cache[perfPath];
  delete require.cache[devPerfPath];

  const mockedPaths = [];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-task-runner-perf-'));

  mockedPaths.push(
    installMock('../src/compare-app-bridge', {
      appendHotelsToStore: () => ({ operation: 'append', count: 1 }),
      findTemplateInStore: () => ({
        template_id: 'tpl-1',
        template_name: '实验',
        destination: '武汉站'
      }),
      getCompareAppStorePath: () => path.join(tempDir, 'hotel-data.json'),
      loadCompareAppStore: () => ({
        settings: {},
        templates: []
      })
    })
  );
  mockedPaths.push(
    installMock('../src/ctrip-list', {
      buildListResultsSummary: () => [],
      describeExpandedInput: () => '模式=detail，展开酒店=1',
      expandCtripHotelInputs: async () => ({
        inputMode: 'detail',
        requestedUrls: ['https://hotels.ctrip.com/hotels/detail/?hotelId=1001'],
        hotelInputs: [
          {
            url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=1001',
            hotelId: '1001',
            source: 'detail-input'
          }
        ],
        listResults: [],
        skippedUrls: [],
        performance: { totalMs: 1, listCollectMs: 0, lists: [] },
        summary: {
          inputMode: 'detail',
          requestedUrlCount: 1,
          detailInputCount: 1,
          listInputCount: 0,
          expandedHotelCount: 1,
          filters: {},
          performance: { totalMs: 1, listCollectMs: 0, lists: [] }
        }
      }),
      normalizeListFiltersFromArgs: () => ({})
    })
  );
  mockedPaths.push(
    installMock('../src/ctrip-scraper', {
      scrapeCtripHotel: async () => ({
        hotel_name: '测试酒店',
        address: '测试地址',
        ctrip_score: 4.8,
        geo: { location: '114.1,30.1' },
        room: { title: '大床房', price: 188, prices: [188], occupancy: 2 },
        room_candidates: [],
        raw_room_candidates: [],
        eligible_rooms: [],
        room_selection_diagnostics: { evaluations: [], eligibleRooms: [] },
        page_snapshot: {
          source_url: 'https://example.com',
          saved_html_files: [],
          room_candidates_count: 1,
          room_price_visible: true
        },
        performance: { totalMs: 3, htmlMs: 1, directReplayMs: 0, edgeCaptureMs: 0 }
      })
    })
  );
  mockedPaths.push(
    installMock('../src/amap', {
      getTransitInfo: async () => ({
        route: { durationMinutes: 20 },
        nearestSubway: { name: '测试站', distanceKm: 0.6 }
      })
    })
  );
  mockedPaths.push(
    installMock('../src/hotel-record', {
      buildHotelRecord: (template, scraped) => ({
        template_id: template.template_id,
        name: scraped.hotel_name,
        room_type: '大床房',
        total_price: 188,
        ctrip_score: scraped.ctrip_score,
        subway_distance: '0.6',
        transport_time: '20',
        bus_route: '测试路线'
      }),
      buildEligibleRoomRecords: (template, scraped) => [
        {
          template_id: template.template_id,
          name: scraped.hotel_name,
          room_type: '大床房',
          original_room_type: '大床房',
          daily_price: 188,
          total_price: 188,
          ctrip_score: scraped.ctrip_score,
          subway_distance: '0.6',
          transport_time: '20',
          bus_route: '测试路线'
        }
      ]
    })
  );
  mockedPaths.push(
    installMock('../src/template-loader', {
      applyMatchedTemplate: (template, matchedTemplate) => ({
        ...template,
        ...matchedTemplate,
        template_id: 'tpl-1',
        template_name: '实验',
        destination: '武汉站',
        check_in_date: '2026-06-01',
        check_out_date: '2026-06-02',
        room_count: 1
      }),
      loadTemplate: () => ({}),
      mergeTemplateWithArgs: (_templateFromFile, args) => ({
        template_id: args.templateId || 'tpl-1',
        template_name: args.templateName || '实验',
        ctrip_url: args.url,
        destination: '武汉站',
        check_in_date: '2026-06-01',
        check_out_date: '2026-06-02',
        room_count: 1
      }),
      validateTemplate: () => undefined
    })
  );

  try {
    const records = [];
    const perfLogger = {
      enabled: true,
      write(record) {
        records.push(record);
        return record;
      }
    };
    const { runHotelImportTask } = require('../src/task-runner');
    await runHotelImportTask(
      {
        url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=1001&checkIn=2026-06-01&checkOut=2026-06-02',
        latestRun: path.join(tempDir, 'latest-run.json')
      },
      {
        workingDirectory: tempDir,
        perfLogger
      }
    );

    const writeReportRecords = records.filter(
      (record) => record.phase === 'write_report' && record.status === 'success'
    );
    assert.ok(writeReportRecords.length > 0, 'write_report phase should exist in perf records');

    const writeReport = writeReportRecords[0];
    assert.ok(
      typeof writeReport.report_bytes === 'number',
      'write_report should include report_bytes'
    );
    assert.ok(writeReport.report_bytes > 0, 'report_bytes should be greater than 0');
    assert.ok(
      typeof writeReport.report_stringify_ms === 'number',
      'write_report should include report_stringify_ms'
    );
    assert.ok(
      typeof writeReport.report_file_write_ms === 'number',
      'write_report should include report_file_write_ms'
    );
    assert.ok(
      typeof writeReport.report_total_write_ms === 'number',
      'write_report should include report_total_write_ms'
    );
    assert.equal(writeReport.reportLevel, 'normal');
  } finally {
    if (previousEnv.HOTEL_COLLECTOR_ENV === undefined) {
      delete process.env.HOTEL_COLLECTOR_ENV;
    } else {
      process.env.HOTEL_COLLECTOR_ENV = previousEnv.HOTEL_COLLECTOR_ENV;
    }
    if (previousEnv.ENABLE_PERF_LOG === undefined) {
      delete process.env.ENABLE_PERF_LOG;
    } else {
      process.env.ENABLE_PERF_LOG = previousEnv.ENABLE_PERF_LOG;
    }
    clearModules([taskRunnerPath, perfPath, devPerfPath, ...mockedPaths]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
