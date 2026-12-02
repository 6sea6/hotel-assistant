const path = require('path');
const {
  TRAILING_URL_PUNCTUATION,
  INLINE_URL_TEXT_SEPARATOR
} = require('../../shared/url-constants');
const {
  normalizeCollectBatchConcurrency: normalizeBatchConcurrency,
  normalizeCollectBrowser
} = require('../../shared/settings-normalizers');

function isCtripHotelUrl(url) {
  try {
    let cleaned = String(url || '')
      .replace(/&amp;/g, '&')
      .trim();
    const inlineTextIndex = cleaned.search(INLINE_URL_TEXT_SEPARATOR);
    if (inlineTextIndex > 0) {
      cleaned = cleaned.slice(0, inlineTextIndex);
    }
    while (TRAILING_URL_PUNCTUATION.test(cleaned)) {
      cleaned = cleaned.replace(TRAILING_URL_PUNCTUATION, '');
    }
    const parsed = new URL(cleaned);
    const host = parsed.hostname.toLowerCase();
    const href = parsed.href.toLowerCase();
    return /(^|\.)ctrip\.com$/.test(host) && /hotel|hotels/.test(href);
  } catch (error) {
    return false;
  }
}

function extractUrlsFromText(value) {
  const values = Array.isArray(value) ? value : [value];
  const urls = [];
  const seen = new Set();

  for (const item of values) {
    const text = String(item || '');
    const matches = text.match(/https?:\/\/[^\s"'<>]+/gi) || [];
    for (const match of matches) {
      let cleaned = match.replace(/&amp;/g, '&').trim();
      const inlineTextIndex = cleaned.search(INLINE_URL_TEXT_SEPARATOR);
      if (inlineTextIndex > 0) {
        cleaned = cleaned.slice(0, inlineTextIndex);
      }
      while (TRAILING_URL_PUNCTUATION.test(cleaned)) {
        cleaned = cleaned.replace(TRAILING_URL_PUNCTUATION, '');
      }
      if (!cleaned || seen.has(cleaned)) {
        continue;
      }
      seen.add(cleaned);
      urls.push(cleaned);
    }
  }

  return urls;
}

function getCtripHotelInputUrls(input = {}) {
  const rawValues = [input.url, input.urls, input.text, input.inputText];
  return extractUrlsFromText(rawValues).filter(isCtripHotelUrl);
}

function isAddressSearchInput(input = {}) {
  return (
    String(input.inputMode || '').trim() === 'address' ||
    String(input.addressQuery || '').trim() !== ''
  );
}

function buildScraperArgs(input, workDir) {
  const args = {
    inputMode: input.inputMode,
    addressQuery: input.addressQuery,
    url: input.url,
    urls: Array.isArray(input.urls) ? input.urls.join('\n') : input.urls,
    text: input.text || input.inputText || '',
    listFilters:
      input.listFilters && typeof input.listFilters === 'object' ? input.listFilters : undefined,
    listUrlFilters:
      input.listUrlFilters && typeof input.listUrlFilters === 'object'
        ? input.listUrlFilters
        : undefined,
    'auto-edge': true,
    'capture-strategy': 'browser_first',
    'resume-task-id': input.resumeTaskId || '',
    'edge-user-data-dir': path.join(workDir, 'state', 'edge-profile'),
    'edge-profile-directory': 'Default',
    'edge-debugging-port': 9222,
    browser: normalizeCollectBrowser(input.collectBrowser),
    latestRun: path.join(workDir, 'output', 'latest-run.json'),
    'detail-start-interval-ms': input.detailStartIntervalMs ?? 2000,
    'warmup-hotel-count': input.warmupHotelCount ?? 3,
    'max-list-api-replay-concurrency': input.maxListApiReplayConcurrency ?? 2,
    'list-candidate-cache-ttl-ms': input.listCandidateCacheTtlMs ?? 15 * 60 * 1000,
    'direct-room-replay': input.directRoomReplay ?? false,
    'include-mobile-html': input.includeMobileHtml ?? false,
    'risk-control-retries': input.riskControlRetries ?? 0
  };

  if (input.templateId !== null && input.templateId !== undefined && input.templateId !== '') {
    args.templateId = input.templateId;
  }
  if (input.templateName) {
    args.templateName = input.templateName;
  }

  if (input.targetCount !== null && input.targetCount !== undefined && input.targetCount !== '') {
    args.targetCount = input.targetCount;
  }
  if (
    input.maxCandidatesPerPage !== null &&
    input.maxCandidatesPerPage !== undefined &&
    input.maxCandidatesPerPage !== ''
  ) {
    args.maxCandidatesPerPage = input.maxCandidatesPerPage;
  }
  if (
    input.desiredHotelCount !== null &&
    input.desiredHotelCount !== undefined &&
    input.desiredHotelCount !== ''
  ) {
    args.desiredHotelCount = input.desiredHotelCount;
  }
  if (
    input.amapKey !== null &&
    input.amapKey !== undefined &&
    String(input.amapKey).trim() !== ''
  ) {
    args.amapKey = String(input.amapKey).trim();
  }
  if (
    Number.isFinite(Number(input.perPersonDailyPriceMax)) &&
    Number(input.perPersonDailyPriceMax) > 0
  ) {
    args['per-person-daily-price-max'] = Number(input.perPersonDailyPriceMax);
  }
  const batchConcurrency = normalizeBatchConcurrency(input.batchConcurrency);
  if (batchConcurrency > 1) {
    args['batch-concurrency'] = batchConcurrency;
  }
  [
    'priceMin',
    'priceMax',
    'starLevels',
    'sortMode',
    'freeCancel',
    'reviewCountMin',
    'ctripScoreMin',
    'accommodationTypeMode',
    'accommodationTypes',
    'roomTypes',
    'roomFeatures',
    'featureThemes'
  ].forEach((key) => {
    if (input[key] !== undefined) {
      args[key] = input[key];
    }
  });

  return args;
}

function assertSafeWriteResult(result) {
  const pageSnapshot = result ? result.pageSnapshot || result.page_snapshot || {} : {};
  if (
    (result?.eligibleHotels || []).some(
      (hotel) =>
        hotel.match_details?.status === 'partial' ||
        hotel.dom_verification?.evidence?.matchStatus === 'partial' ||
        hotel.dom_verification?.requires_occupancy_review ||
        hotel.dom_verification?.status === 'conflict'
    )
  ) {
    return { ok: false, reason: '售卖方案部分匹配、证据冲突或人数待核对，保留已有数据。' };
  }
  if (
    result?.accessIssue ||
    pageSnapshot.capture_complete === false ||
    pageSnapshot.spider_error_codes?.includes(203) ||
    pageSnapshot.sources?.some((source) => source.spider_error_codes?.includes(203))
  )
    return { ok: false, reason: '采集结果不完整或访问受限，保留已有价格，避免误删旧数据。' };
  if (pageSnapshot && pageSnapshot.login_required) {
    return {
      ok: false,
      reason:
        pageSnapshot.login_reason ||
        '检测到携程页面显示“登录看低价/解锁优惠”，请重新登录携程后再采集，未写入。'
    };
  }

  if (!result || result.success !== true) {
    return {
      ok: false,
      reason: result && result.error ? result.error : '采集失败，未写入。'
    };
  }

  if (!Number.isFinite(Number(result.eligibleCount)) || Number(result.eligibleCount) <= 0) {
    const priceFilter = result.postFilter || result.post_filter || {};
    if (Number(priceFilter.removedCount || 0) > 0) {
      const hasRiskSignal =
        (Array.isArray(pageSnapshot.spider_error_codes) &&
          pageSnapshot.spider_error_codes.length > 0) ||
        (Array.isArray(pageSnapshot.sources) &&
          pageSnapshot.sources.some(
            (source) =>
              source &&
              Array.isArray(source.spider_error_codes) &&
              source.spider_error_codes.length > 0
          ));
      if (hasRiskSignal || Number(priceFilter.keptCount || 0) > 0) {
        return {
          ok: false,
          reason: '价格结果同时存在风控或不完整信号，为避免误删旧数据，本次已跳过回写。'
        };
      }
      return {
        ok: true,
        reason: '',
        deleteFilteredGroup: true
      };
    }
    return {
      ok: false,
      reason: '没有符合模板人数、价格和房型规则的候选房型，未写入。'
    };
  }

  const hasPrice = [
    result.totalPrice,
    result.dailyPrice,
    result.displayPrice,
    ...(result.eligibleHotels || []).flatMap((hotel) => [
      hotel.daily_price,
      hotel.total_price,
      hotel.price_details?.current
    ])
  ].some((value) => Number(value) > 0);
  if (!hasPrice) {
    return {
      ok: false,
      reason: '未采集到有效价格，未写入。'
    };
  }

  return {
    ok: true,
    reason: ''
  };
}

function emitScraperEvent(context = {}, type, message, details = {}) {
  if (typeof context.onEvent !== 'function') {
    return;
  }

  context.onEvent({
    type,
    message,
    details,
    at: new Date().toISOString()
  });
}

function assertNotCancelled(signal) {
  if (signal && signal.aborted) {
    throw new Error('任务已取消');
  }
}

function isTaskCancelled(error, signal) {
  if (signal && signal.aborted) {
    return true;
  }

  const message = error && error.message ? error.message : String(error || '');
  return /任务已取消/.test(message) || (error && error.name === 'AbortError');
}

module.exports = {
  assertNotCancelled,
  assertSafeWriteResult,
  buildScraperArgs,
  emitScraperEvent,
  getCtripHotelInputUrls,
  isCtripHotelUrl,
  isAddressSearchInput,
  isTaskCancelled,
  normalizeCollectBrowser,
  normalizeBatchConcurrency
};
