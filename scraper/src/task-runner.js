const { appVersion, createTaskMetrics } = require('./capture-observability');
const path = require('path');
const { POLICY_VERSION, getCtripAccessController } = require('./ctrip-access-controller');
const { TaskCheckpoint, checkpointSelection } = require('./task-checkpoint');
const { TaskCaptureCache } = require('./task-capture-cache');
const { requireSharedCompareAppModule } = require('./compare-app/shared-module');
const { BASE_COMPARE_APP_SETTINGS } = requireSharedCompareAppModule('constants.js');
const {
  findTemplateInStore,
  getCompareAppStorePath,
  loadCompareAppStore
} = require('./compare-app-bridge');
const {
  describeExpandedInput,
  expandCtripHotelInputs,
  normalizeListFiltersFromArgs
} = require('./ctrip-list');
const {
  closeAutoEdge,
  hasReusableEdgeProfile,
  inspectReusableEdgeProfile,
  launchAndWaitForEdge,
  resolveAutoEdgeRuntime,
  runInteractiveEdgeLoginPrep
} = require('./cli/auto-edge');
const { applyReviewedOutput } = require('./cli/reviewed-output');
const {
  DEFAULT_LATEST_RUN_PATH,
  buildRunSummary,
  writeLatestRunFile,
  writeLatestRunFileAsync
} = require('./cli/run-summary');
const { resolveCtripListUrlFromAddress } = require('./scraper/list-page-address-search');
const {
  applyMatchedTemplate,
  loadTemplate,
  mergeTemplateWithArgs,
  validateTemplate
} = require('./template-loader');
const {
  ensureDir,
  normalizePlaceName,
  normalizeReportLevel,
  normalizeText,
  readJsonFile
} = require('./utils');
const { setup_perf_logger, PerfTimer } = require('./runtime/perf');
const {
  assertNotCancelled,
  buildEdgeSessionOptions,
  buildTemplateSnapshot,
  normalizeBatchConcurrency,
  normalizeTaskArgs,
  resolveListApiReplayConcurrency,
  withWorkingDirectory
} = require('./task-context');
const { createScrapeEventForwarder, createTaskEmitter } = require('./task-events');
const { runPreparedSingleDetailImport } = require('./single-detail-runner');
const { runBatchHotelImportTask } = require('./batch-orchestrator');
const { buildBatchOutputPayload } = require('./batch-result-builder');

function getReusableEdgeProfileInspection(userDataDir, profileDirectory) {
  if (typeof inspectReusableEdgeProfile === 'function') {
    return inspectReusableEdgeProfile(userDataDir, profileDirectory);
  }
  return {
    reusable: hasReusableEdgeProfile(userDataDir, profileDirectory),
    hasBrowserProfile: false,
    hasCookieSignal: false,
    cookieReadBlocked: false,
    blockedPath: '',
    blockedError: ''
  };
}

function shouldSkipInteractiveLoginForLockedProfile(inspection) {
  return Boolean(
    inspection &&
    !inspection.reusable &&
    inspection.hasBrowserProfile &&
    inspection.cookieReadBlocked
  );
}

function buildFailureResult(error, latestRunPath, startedAt) {
  const failedAt = new Date().toISOString();
  return {
    success: false,
    status: error?.accessIssue ? 'paused' : error?.name === 'AbortError' ? 'cancelled' : 'failed',
    accessIssue: error?.accessIssue || null,
    startedAt,
    finishedAt: failedAt,
    latestRunPath,
    error: error && error.message ? error.message : String(error),
    stack: error && error.stack ? error.stack : ''
  };
}

function writeFailureSummary(error, latestRunPath, startedAt) {
  const result = buildFailureResult(error, latestRunPath, startedAt);
  writeLatestRunFile(latestRunPath, buildRunSummary(result));
  return result;
}

function logListCandidateFilterDiagnostics(perf, expandedInputs = {}) {
  if (!perf || typeof perf.event !== 'function' || !Array.isArray(expandedInputs.listResults)) {
    return;
  }

  perf.event('list_filter_summary', {
    phase: 'list_filter',
    input_mode: expandedInputs.inputMode || '',
    list_count: expandedInputs.listResults.length,
    ctrip_url_filter_settings:
      expandedInputs.summary && expandedInputs.summary.ctripUrlFilterSettings
        ? expandedInputs.summary.ctripUrlFilterSettings
        : null,
    list_performance:
      expandedInputs.summary &&
      expandedInputs.summary.performance &&
      Array.isArray(expandedInputs.summary.performance.lists)
        ? expandedInputs.summary.performance.lists.map((item) => ({
            selectedCount: item.selectedCount,
            totalCandidates: item.totalCandidates,
            edgeFallbackUsed: item.edgeFallbackUsed,
            effectiveListFilters: item.effectiveListFilters || '',
            htmlPages:
              item.collector && Array.isArray(item.collector.htmlPages)
                ? item.collector.htmlPages.map((page) => page.candidateCount)
                : [],
            staticApiPages:
              item.collector && Array.isArray(item.collector.staticApiPages)
                ? item.collector.staticApiPages.map((page) => ({
                    candidateCount: page.candidateCount,
                    listApiResponseCount: page.listApiResponseCount,
                    listApiPageIndexes: page.listApiPageIndexes,
                    listApiError: page.listApiError || ''
                  }))
                : [],
            edgePages:
              item.collector && Array.isArray(item.collector.edgePages)
                ? item.collector.edgePages.map((page) => ({
                    candidateCount: page.candidateCount,
                    candidateDomCount: page.candidateDomCount,
                    networkResponseCount: page.networkResponseCount,
                    listApiResponseCount: page.listApiResponseCount,
                    listApiError: page.listApiError || ''
                  }))
                : []
          }))
        : []
  });

  let emitted = 0;
  const maxEvents = 300;
  expandedInputs.listResults.forEach((listResult, listIndex) => {
    const candidates = [
      ...(Array.isArray(listResult.selected)
        ? listResult.selected.map((candidate) => ({ candidate, selected: true }))
        : []),
      ...(Array.isArray(listResult.rejected)
        ? listResult.rejected.map((candidate) => ({ candidate, selected: false }))
        : [])
    ];
    candidates.forEach(({ candidate, selected }, candidateIndex) => {
      if (emitted >= maxEvents) {
        return;
      }
      emitted += 1;
      const rejectReason = candidate.rejectReason || '';
      perf.event('list_candidate_filter', {
        phase: 'list_filter',
        list_index: listIndex + 1,
        candidate_index: candidateIndex + 1,
        selected,
        reject_reason: rejectReason,
        hotel_id: candidate.hotelId || '',
        hotel_name: candidate.hotelName || candidate.name || '',
        hotel_type: candidate.hotelType || '',
        hotel_tags: [
          ...(Array.isArray(candidate.badges) ? candidate.badges : []),
          ...(Array.isArray(candidate.visibleTags) ? candidate.visibleTags : [])
        ].join('|'),
        source: candidate.source || ''
      });
    });
  });
}

function normalizePositiveInteger(value, fallback = null) {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || numberValue <= 0) {
    return fallback;
  }

  return Math.max(1, Math.trunc(numberValue));
}

function getAddressQueryFromArgs(args = {}) {
  return normalizeText(args.addressQuery || args['address-query']);
}

function buildListTargetShortfallWarning(expandedInputs = {}) {
  const summary = expandedInputs.summary || {};
  const filters = summary.filters || {};
  const listInputCount = normalizePositiveInteger(summary.listInputCount, 0);
  const desiredCount = normalizePositiveInteger(
    filters.desiredHotelCount || filters.targetCount,
    0
  );
  if (!listInputCount || !desiredCount) {
    return null;
  }

  const expandedCount = normalizePositiveInteger(
    summary.expandedHotelCount ??
      (Array.isArray(expandedInputs.hotelInputs) ? expandedInputs.hotelInputs.length : 0),
    0
  );
  if (expandedCount >= desiredCount) {
    return null;
  }

  const listErrors = Array.isArray(expandedInputs.listResults)
    ? expandedInputs.listResults
        .flatMap((item) => (Array.isArray(item.errors) ? item.errors : []))
        .map((item) => item.error)
        .filter(Boolean)
    : [];
  const errorSuffix = listErrors.length ? `；列表采集错误：${listErrors.join('; ')}` : '';
  const message = `携程列表页只展开 ${expandedCount}/${desiredCount} 家目标宾馆，未达到目标数量；本次将继续采集已确认候选，请稍后可重试或放宽列表页前筛条件${errorSuffix}`;
  return {
    type: 'list_target_shortfall',
    message,
    expandedCount,
    desiredCount,
    listErrors
  };
}

function buildEmptyListResult({
  args = {},
  startedAt,
  latestRunPath,
  template = {},
  matchedTemplate = null,
  effectiveTemplate = {},
  expandedInputs = {},
  reportLevel = 'normal'
}) {
  const finishedAt = new Date().toISOString();
  const summary = expandedInputs.summary || {};
  const warnings = Array.isArray(summary.warnings) ? summary.warnings : [];
  const emptyReason = '未筛选到宾馆，请放宽列表页前筛条件后重试。';
  const requestedUrls = Array.isArray(expandedInputs.requestedUrls)
    ? expandedInputs.requestedUrls
    : [];
  const batchSummary = {
    ...summary,
    inputMode: summary.inputMode || expandedInputs.inputMode || 'list',
    requestedUrlCount: summary.requestedUrlCount ?? requestedUrls.length,
    expandedHotelCount: 0,
    succeededCount: 0,
    failedCount: 0,
    eligibleHotelRecordCount: 0,
    emptyReason,
    warnings: warnings.includes(emptyReason) ? warnings : [...warnings, emptyReason]
  };

  return {
    success: true,
    startedAt,
    finishedAt,
    latestRunPath,
    outputPath: '',
    compareAppStorePath: '',
    templateName:
      effectiveTemplate.template_name ||
      effectiveTemplate.name ||
      template.template_name ||
      args.templateName ||
      '',
    templateId:
      effectiveTemplate.template_id ||
      effectiveTemplate.id ||
      template.template_id ||
      args.templateId ||
      null,
    templateSnapshot: buildTemplateSnapshot(
      effectiveTemplate && Object.keys(effectiveTemplate).length ? effectiveTemplate : template,
      matchedTemplate ? 'matched' : 'effective'
    ),
    requestedUrl: args.url || args.ctrip_url || args['ctrip-url'] || '',
    requestedUrls,
    resolvedUrl: '',
    resolvedUrls: [],
    inputMode: expandedInputs.inputMode || 'list',
    batchMode: true,
    items: [],
    batchStats: batchSummary,
    batchSummary,
    hotelName: '未筛选到宾馆',
    eligibleCount: 0,
    eligibleRoomTypes: [],
    eligibleHotels: [],
    totalPrice: null,
    writeSkipped: true,
    writeSkipReason: emptyReason,
    writeResult: null,
    error: null,
    emptyListResult: true,
    emptyReason,
    reportLevel
  };
}

async function runHotelImportTask(rawArgs = {}, options = {}) {
  const args = normalizeTaskArgs(rawArgs);
  const startedAt = options.startedAt || new Date().toISOString();
  const taskId = options.taskId || args.taskId || `task-${Date.now()}`;
  const emit = createTaskEmitter(options.onEvent);
  const scrapeEventForwarder = createScrapeEventForwarder(emit);
  const signal = options.signal || null;
  const latestRunPathInput = args.latestRun || DEFAULT_LATEST_RUN_PATH;
  const perfLogger =
    options.perfLogger ||
    setup_perf_logger({
      enabled: Boolean(options.perfLogEnabled),
      logDir: options.perfLogDir
    });
  const taskKind = args['apply-output'] ? 'apply_output' : 'collect';
  const requestedReportLevel =
    args['skip-report'] || args['no-output-report']
      ? 'off'
      : args.reportLevel || args['report-level'] || options.reportLevel || 'normal';
  const reportLevel = normalizeReportLevel(
    args['apply-output'] && requestedReportLevel === 'off' ? 'normal' : requestedReportLevel
  );
  const perf =
    options.perf ||
    new PerfTimer(perfLogger, {
      runId: options.runId || args.runId || taskId,
      taskId,
      taskKind,
      mode: taskKind,
      city: args.city || args.destination || args.templateName || '',
      url: args.url || args.ctrip_url || args['ctrip-url'] || ''
    });

  if (!options.scriptStartLogged) {
    perf.event('script_start', {
      phase: 'script_start',
      status: 'success',
      elapsed_ms: 0,
      taskId,
      taskKind
    });
  }

  return perf.runPhase('task_total', { taskId, taskKind }, async () =>
    withWorkingDirectory(options.workingDirectory, async () => {
      const latestRunPath = path.resolve(latestRunPathInput);
      assertNotCancelled(signal);

      if (args['apply-output']) {
        emit('apply:start', '正在回写已复核的采集结果');
        applyReviewedOutput(args['apply-output'], latestRunPath, startedAt, {
          expectedDigest: args['expected-output-digest'],
          overwriteExistingGroup: Boolean(args['overwrite-existing-group']),
          deleteFilteredGroup: Boolean(args['delete-filtered-group'])
        });
        emit('apply:done', '已完成回写');
        return buildRunSummary(
          readJsonFile(latestRunPath, {
            success: true,
            startedAt,
            finishedAt: new Date().toISOString()
          })
        );
      }

      if (args['write-app-data'] && !args['unsafe-allow-unreviewed-write']) {
        throw new Error(
          '`--write-app-data` 已默认禁用。它会跳过最终房型复核并直接写入比较助手。只有在明确接受风险时，才同时传入 `--unsafe-allow-unreviewed-write`。'
        );
      }

      emit('template:start', '正在读取模板与比较助手设置');
      const {
        store,
        compareAppSettings,
        template,
        matchedTemplate,
        effectiveTemplate,
        effectiveDestination
      } = await perf.runPhase('load_config', { taskId }, async () => {
        const loadedStore = loadCompareAppStore();
        const loadedCompareAppSettings = {
          ...BASE_COMPARE_APP_SETTINGS,
          ...((loadedStore && loadedStore.settings) || {})
        };
        const templateFromFile = args.template ? loadTemplate(args.template) : {};
        const loadedTemplate = mergeTemplateWithArgs(templateFromFile, args);
        const loadedMatchedTemplate = findTemplateInStore(
          loadedStore,
          loadedTemplate.template_id,
          loadedTemplate.template_name || args.templateName
        );
        const loadedEffectiveTemplate = applyMatchedTemplate(loadedTemplate, loadedMatchedTemplate);
        validateTemplate(loadedEffectiveTemplate, {
          requireCtripUrl: !getAddressQueryFromArgs(args)
        });
        const loadedEffectiveDestination = normalizePlaceName(
          (loadedMatchedTemplate && loadedMatchedTemplate.destination) ||
            loadedEffectiveTemplate.destination
        );
        return {
          store: loadedStore,
          compareAppSettings: loadedCompareAppSettings,
          template: loadedTemplate,
          matchedTemplate: loadedMatchedTemplate,
          effectiveTemplate: loadedEffectiveTemplate,
          effectiveDestination: loadedEffectiveDestination
        };
      });
      void store;

      const autoEdge = Boolean(args['auto-edge']);
      const autoEdgeRuntime = autoEdge
        ? resolveAutoEdgeRuntime({
            userDataDir: effectiveTemplate.edge_user_data_dir,
            profileDirectory: effectiveTemplate.edge_profile_directory,
            browserPreference: effectiveTemplate.browser_preference
          })
        : null;
      if (autoEdgeRuntime?.userDataDir) {
        effectiveTemplate.edge_user_data_dir = autoEdgeRuntime.userDataDir;
        effectiveTemplate.edge_profile_directory = autoEdgeRuntime.profileDirectory;
      }
      const captureCache = new TaskCaptureCache();
      const accessController =
        args['auto-edge'] && !args.html
          ? getCtripAccessController(effectiveTemplate.edge_user_data_dir)
          : null;
      const metrics = createTaskMetrics(accessController, captureCache, startedAt);
      emit('capture:policy', '采集模块已加载', {
        policyVersion: POLICY_VERSION,
        modulePath: __filename,
        appVersion: appVersion(),
        captureStrategy: args['capture-strategy'] || 'browser_first'
      });
      perf.event('capture_policy', {
        policy_version: POLICY_VERSION,
        scraper_module: __filename,
        app_version: appVersion(),
        capture_strategy: args['capture-strategy'] || 'browser_first',
        max_concurrency: normalizeBatchConcurrency(args, options),
        detail_start_interval_ms: args['detail-start-interval-ms'] ?? 2000
      });
      const outputDir = path.resolve('output');
      ensureDir(outputDir);
      const resumeId = args['resume-task-id'] || args.resumeTaskId || '';
      const addressQuery = getAddressQueryFromArgs(args);
      const checkpoint = new TaskCheckpoint(
        path.join(outputDir, 'task-progress'),
        resumeId || taskId,
        {
          template: Object.fromEntries(
            Object.entries(effectiveTemplate).filter(([key]) => !/^(edge_|browser_)/.test(key))
          ),
          url: args.url || '',
          urls: args.urls || '',
          text: args.text || '',
          address: addressQuery,
          filters: normalizeListFiltersFromArgs(args),
          settings: compareAppSettings,
          roomRules: effectiveTemplate.room_types || effectiveTemplate.roomTypes || []
        },
        Boolean(resumeId),
        {
          requireReport: reportLevel !== 'off',
          attemptStartedAtMs:
            options.attemptStartedAtMs ??
            (typeof startedAt === 'number' ? startedAt : Date.parse(startedAt)),
          selection: checkpointSelection(args, effectiveTemplate, addressQuery),
          onFinished: (resumeTaskId) =>
            emit('task:checkpoint-finished', '批量任务已结束', { resumeTaskId }),
          storeIdentity: getCompareAppStorePath(),
          exclusiveResume: true
        }
      );

      metrics.restoreCheckpoint(checkpoint);
      const listFilters = normalizeListFiltersFromArgs(args);
      let autoEdgeProcess = null;
      let autoEdgePid = null;
      let edgeParallelDisabledReason = '';

      try {
        assertNotCancelled(signal);
        if (accessController?.issue?.requiresUserAction) accessController.assertAllowed();
        if (autoEdge) {
          if (autoEdgeRuntime && autoEdgeRuntime.userDataDir) {
            effectiveTemplate.edge_user_data_dir = autoEdgeRuntime.userDataDir;
            effectiveTemplate.edge_profile_directory = autoEdgeRuntime.profileDirectory;
          }
          emit('edge:start', '正在准备浏览器登录态');
          await perf.runPhase('browser_context', { taskId, taskKind: 'login_prep' }, async () => {
            const profileInspection = getReusableEdgeProfileInspection(
              effectiveTemplate.edge_user_data_dir,
              effectiveTemplate.edge_profile_directory
            );
            if (!profileInspection.reusable) {
              if (shouldSkipInteractiveLoginForLockedProfile(profileInspection)) {
                perf.event('edge_login_check_skipped', {
                  phase: 'browser_context',
                  status: 'profile_cookie_locked',
                  blocked_path: profileInspection.blockedPath || '',
                  error_message: profileInspection.blockedError || ''
                });
                return;
              }
              emit('edge:login-required', '首次采集需要登录携程后继续', {
                reason: '未检测到可复用的携程登录资料。',
                instruction:
                  '请在打开的浏览器中登录携程，进入目标酒店页，看到具体房价后点击页面右下角的恢复采集按钮。直接关闭窗口会保持暂停。'
              });
              const manualStarted = Date.now();
              const loginPrepResult = await runInteractiveEdgeLoginPrep({
                signal,
                userDataDir: effectiveTemplate.edge_user_data_dir,
                profileDirectory: effectiveTemplate.edge_profile_directory,
                browserPreference: effectiveTemplate.browser_preference,
                port: effectiveTemplate.edge_debugging_port || 9222,
                url: effectiveTemplate.ctrip_url || 'https://hotels.ctrip.com/'
              });
              metrics.recordManualWait(Date.now() - manualStarted);
              if (
                loginPrepResult &&
                loginPrepResult.loginConfirmed &&
                loginPrepResult.userConfirmed &&
                loginPrepResult.pageVerified
              ) {
                emit('edge:login-done', '房价可见且已确认，继续后台采集');
              } else {
                emit('edge:login-unconfirmed', '携程登录窗口已关闭，但尚未确认登录态', {
                  instruction: '请重试并在目标酒店页确认具体房价，再点击页面右下角的恢复采集按钮。'
                });
                accessController?.report({ login: true, source: 'login_prep_unconfirmed' });
                accessController?.assertAllowed();
                throw new Error('登录尚未确认，已停止采集。');
              }
            }
          });

          const edgeResult = await perf.runPhase('browser_launch', { taskId }, async () => {
            return launchAndWaitForEdge({
              userDataDir: effectiveTemplate.edge_user_data_dir,
              profileDirectory: effectiveTemplate.edge_profile_directory,
              browserPreference: effectiveTemplate.browser_preference,
              port: effectiveTemplate.edge_debugging_port || 9222,
              url: 'about:blank',
              headless: effectiveTemplate.edge_headless
            });
          });
          autoEdgeProcess = edgeResult;
          autoEdgePid = edgeResult.pid;
          if (!effectiveTemplate.edge_debugging_port) {
            effectiveTemplate.edge_debugging_port = edgeResult.port;
          }
        }

        assertNotCancelled(signal);
        if (args.inputMode === 'address' && !addressQuery) {
          throw new Error('请输入地址或目的地。');
        }
        if (addressQuery && !checkpoint.expandedInputs) {
          emit('address-search:start', `正在用地址搜索携程列表页：${addressQuery}`);
          const resolvedAddressUrl = await perf.runPhase('address_search', { taskId }, async () =>
            accessController
              ? accessController.run(
                  (attemptSignal) =>
                    resolveCtripListUrlFromAddress(addressQuery, effectiveTemplate, {
                      accessController,
                      edgeSession: buildEdgeSessionOptions(effectiveTemplate),
                      signal: attemptSignal,
                      retryCount: 0
                    }),
                  { signal }
                )
              : resolveCtripListUrlFromAddress(addressQuery, effectiveTemplate, {
                  edgeSession: buildEdgeSessionOptions(effectiveTemplate),
                  signal
                })
          );
          args.url = resolvedAddressUrl;
          args.urls = '';
          args.text = '';
          args.inputText = '';
          effectiveTemplate.ctrip_url = resolvedAddressUrl;
          emit('address-search:done', '地址已解析为携程列表页，继续执行前筛与采集', {
            addressQuery,
            resolvedUrl: resolvedAddressUrl
          });
        } else if (addressQuery && checkpoint.expandedInputs?.requestedUrls?.length) {
          args.url = checkpoint.expandedInputs.requestedUrls[0];
          effectiveTemplate.ctrip_url = args.url;
        }

        emit('list:start', '正在解析携程链接与列表页候选', {
          desiredHotelCount: listFilters.desiredHotelCount,
          targetCount: listFilters.targetCount,
          maxCandidatesPerPage: listFilters.maxCandidatesPerPage,
          maxListApiReplayConcurrency: resolveListApiReplayConcurrency(args, options)
        });
        const expandedInputs = await perf.runPhase('build_url', { taskId }, async () => {
          if (checkpoint.expandedInputs) return checkpoint.expandedInputs;
          return expandCtripHotelInputs(args, effectiveTemplate, listFilters, {
            autoEdge,
            browserFirst: autoEdge,
            accessController,
            signal,
            enableStaticListApiReplay: false,
            enableListApiReplay: false,
            edgeSession: buildEdgeSessionOptions(effectiveTemplate),
            maxListApiReplayConcurrency: resolveListApiReplayConcurrency(args, options),
            listCandidateCacheTtlMs:
              args.listCandidateCacheTtlMs ?? args['list-candidate-cache-ttl-ms'] ?? 15 * 60 * 1000
          });
        });
        checkpoint.expandedInputs = expandedInputs;
        logListCandidateFilterDiagnostics(perf, expandedInputs);
        emit('list:done', '携程链接与列表页候选解析完成', {
          summary: describeExpandedInput(expandedInputs),
          inputMode: expandedInputs.inputMode,
          expandedHotelCount:
            expandedInputs.summary && expandedInputs.summary.expandedHotelCount !== undefined
              ? expandedInputs.summary.expandedHotelCount
              : expandedInputs.hotelInputs.length,
          listCandidateCount:
            expandedInputs.summary && expandedInputs.summary.listCandidateCount !== undefined
              ? expandedInputs.summary.listCandidateCount
              : 0,
          listRejectedCount:
            expandedInputs.summary && expandedInputs.summary.listRejectedCount !== undefined
              ? expandedInputs.summary.listRejectedCount
              : 0
        });

        if (!expandedInputs.hotelInputs.length) {
          const skippedReason = expandedInputs.skippedUrls
            .map((item) => `${item.url}: ${item.reason}`)
            .join('; ');
          const listSummary = expandedInputs.summary || {};
          const listErrors = expandedInputs.listResults
            .flatMap((item) => (Array.isArray(item.errors) ? item.errors : []))
            .map((item) => item.error)
            .filter(Boolean)
            .join('; ');
          if (Number(listSummary.listInputCount || 0) > 0) {
            if (listErrors) {
              throw new Error(listErrors);
            }
            const result = buildEmptyListResult({
              args,
              startedAt,
              latestRunPath,
              template,
              matchedTemplate,
              effectiveTemplate,
              expandedInputs,
              reportLevel
            });
            emit('list:empty', result.emptyReason, {
              inputMode: expandedInputs.inputMode,
              expandedHotelCount: 0,
              listCandidateCount:
                listSummary.listCandidateCount !== undefined ? listSummary.listCandidateCount : 0,
              listRejectedCount:
                listSummary.listRejectedCount !== undefined ? listSummary.listRejectedCount : 0,
              emptyListResult: true
            });
            await perf.runPhase('write_latest_run', { taskId, hotelCount: 0 }, async () => {
              await writeLatestRunFileAsync(latestRunPath, buildRunSummary(result));
            });
            emit('task:done', result.emptyReason, {
              inputMode: result.inputMode,
              hotelCount: 0,
              eligibleCount: 0,
              failedCount: 0,
              wrote: false,
              emptyListResult: true
            });
            return result;
          }
          throw new Error(skippedReason || '未从输入中解析到可采集的携程酒店详情页或列表页 URL。');
        }
        const listShortfallWarning = buildListTargetShortfallWarning(expandedInputs);
        if (listShortfallWarning) {
          const previousSummary = expandedInputs.summary || {};
          const previousWarnings = Array.isArray(previousSummary.warnings)
            ? previousSummary.warnings
            : [];
          expandedInputs.summary = {
            ...previousSummary,
            listTargetShortfall: listShortfallWarning,
            warnings: [...previousWarnings, listShortfallWarning.message]
          };
          emit('list:warning', listShortfallWarning.message, {
            expandedHotelCount: listShortfallWarning.expandedCount,
            desiredHotelCount: listShortfallWarning.desiredCount,
            listErrors: listShortfallWarning.listErrors
          });
        }

        if (expandedInputs.inputMode !== 'detail' || expandedInputs.hotelInputs.length !== 1) {
          checkpoint.beginBatch(expandedInputs);
          emit('task:checkpoint-ready', '批量采集进度已保存', { resumeTaskId: checkpoint.id });
          const batchResult = await runBatchHotelImportTask({
            metrics,
            args,
            accessController,
            captureCache,
            checkpoint,
            startedAt,
            taskId,
            emit,
            signal,
            latestRunPath,
            outputDir,
            template,
            matchedTemplate,
            effectiveTemplate,
            compareAppSettings,
            effectiveDestination,
            expandedInputs,
            options,
            perf,
            reportLevel,
            scrapeEventForwarder,
            preparedEdgeWorkerProfileDirs: [],
            edgeParallelDisabledReason,
            existingEdgeWorker:
              autoEdge && autoEdgePid && normalizeBatchConcurrency(args, options) > 1
                ? {
                    pid: autoEdgePid,
                    port: effectiveTemplate.edge_debugging_port,
                    userDataDir: effectiveTemplate.edge_user_data_dir,
                    profileDirectory: effectiveTemplate.edge_profile_directory,
                    browserExecutable: autoEdgeProcess && autoEdgeProcess.browserExecutable,
                    browserName: autoEdgeProcess && autoEdgeProcess.browserName
                  }
                : null
          });
          const measuredResult = metrics.finish(batchResult);
          await writeLatestRunFileAsync(latestRunPath, buildRunSummary(measuredResult));
          if (batchResult.status !== 'paused') checkpoint.finishBatch();
          return measuredResult;
        }

        const preparedResult = await runPreparedSingleDetailImport({
          metrics,
          args,
          accessController,
          captureCache,
          checkpoint,
          startedAt,
          taskId,
          emit,
          signal,
          outputDir,
          template,
          matchedTemplate,
          effectiveTemplate,
          compareAppSettings,
          effectiveDestination,
          hotelInput: expandedInputs.hotelInputs[0],
          outputPath: args.out,
          autoEdge,
          transitCache: null,
          writeAppData: Boolean(args['write-app-data']),
          perf,
          pageIndex: 1,
          reportLevel,
          captureStrategy: options.captureStrategy,
          edgeParallelCancelPolicy: options.edgeParallelCancelPolicy,
          scrapeEventForwarder
        });
        const result = metrics.finish(preparedResult.result);

        await perf.runPhase(
          'write_latest_run',
          { taskId, hotelCount: result.eligibleCount },
          async () => {
            await writeLatestRunFileAsync(
              latestRunPath,
              buildRunSummary({
                ...result,
                eligibleHotels: result.eligibleHotels
              })
            );
          }
        );
        emit('task:done', '采集任务完成', {
          hotelName: result.hotelName,
          eligibleCount: result.eligibleCount,
          wrote: Boolean(result.writeResult)
        });
        return result;
      } catch (error) {
        if (!error.accessIssue) {
          // No reviewed batch can be applied from this failed attempt. A retry
          // within the same desktop operation may immediately reopen the journal.
          checkpoint.releaseClaim();
          throw error;
        }
        checkpoint.pause();
        metrics.recordFailure(error.accessIssue.kind);
        const paused = metrics.finish({
          success: false,
          status: 'paused',
          accessIssue: error.accessIssue,
          resumeTaskId: checkpoint.id,
          error: error.message
        });
        await writeLatestRunFileAsync(latestRunPath, buildRunSummary(paused));
        emit('task:paused', error.message, {
          accessIssue: error.accessIssue,
          resumeTaskId: checkpoint.id
        });
        return paused;
      } finally {
        checkpoint.endRun();
        captureCache.clear();
        if (autoEdge && autoEdgePid) {
          await perf.runPhase('close_resource', { taskId }, async () => {
            closeAutoEdge(autoEdgePid, autoEdgeProcess);
          });
        }
      }
    })
  );
}

module.exports = {
  buildBatchOutputPayload,
  buildFailureResult,
  buildTemplateSnapshot,
  runHotelImportTask,
  writeFailureSummary
};
