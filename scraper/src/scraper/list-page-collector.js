const { DESKTOP_HEADERS, fetchHtml } = require('./html-parser');
const {
  filterListPageCandidates,
  normalizeListPageFilterOptions,
  parseListPageCandidatesFromHtml
} = require('./list-page-parser');
const { captureListHtmlPagesWithEdge } = require('./list-page-edge-capture');
const { fetchListApiPagesFromHtml } = require('./list-page-network-drain');
const { buildListPageUrls } = require('./list-page-url-builder');
const {
  appendPageCandidates,
  pickEdgeFallbackPageUrls,
  shouldAttemptEdgeListFallback
} = require('./list-page-prefilter-strategy');

function durationSince(startedAt) {
  return Math.max(0, Date.now() - startedAt);
}
async function collectListPageCandidates(listUrl, template = {}, rawFilters = {}, options = {}) {
  const totalStartedAt = Date.now();
  const filters = normalizeListPageFilterOptions(rawFilters);
  const pageUrls = buildListPageUrls(listUrl);
  const pages = [];
  const errors = [];
  const htmlPageResults = new Map();
  const htmlPageBodies = new Map();
  const htmlPageCookies = new Map();
  const fetchPageHtml = typeof options.fetchHtml === 'function' ? options.fetchHtml : fetchHtml;
  const fetchListApiPagesFromHtmlFn =
    typeof options.fetchListApiPagesFromHtml === 'function'
      ? options.fetchListApiPagesFromHtml
      : fetchListApiPagesFromHtml;
  const capturePagesWithEdgeImpl =
    typeof options.captureListHtmlPagesWithEdge === 'function'
      ? options.captureListHtmlPagesWithEdge
      : captureListHtmlPagesWithEdge;
  const capturePagesWithEdge = (urls, session, captureOptions) =>
    options.accessController
      ? options.accessController.run(
          (signal) => capturePagesWithEdgeImpl(urls, session, { ...captureOptions, signal }),
          { signal: options.signal }
        )
      : capturePagesWithEdgeImpl(urls, session, captureOptions);
  const performance = {
    htmlFetchMs: 0,
    staticApiReplayMs: 0,
    edgeFallbackMs: 0,
    totalMs: 0,
    htmlStoppedReason: '',
    htmlPages: [],
    staticApiPages: [],
    edgePages: []
  };
  let candidates = [];
  const knownDetailUrls = new Set(options.excludedDetailUrls);
  const readPageCandidates = (html, url) => {
    const pageCandidates = parseListPageCandidatesFromHtml(html, url, {
      template,
      filters,
      knownDetailUrls,
      sourceOrderOffset: candidates.length
    });
    for (const candidate of pageCandidates) knownDetailUrls.add(candidate.detailUrl);
    return pageCandidates;
  };
  const selectCandidates = () =>
    filterListPageCandidates(candidates, filters, options.excludedDetailUrls);
  let prefilter = selectCandidates();
  let previousSelectedCount = 0;
  let staleSelectedRounds = 0;
  for (const pageUrl of options.browserFirst ? [] : pageUrls) {
    const pageStartedAt = Date.now();
    try {
      const page = await fetchPageHtml(pageUrl, DESKTOP_HEADERS);
      htmlPageBodies.set(pageUrl, page.html || '');
      htmlPageCookies.set(pageUrl, page.cookieHeader || '');
      const pageCandidates = readPageCandidates(page.html, pageUrl);
      const pageRecord = {
        url: pageUrl,
        source: 'html',
        candidateCount: pageCandidates.length,
        durationMs: durationSince(pageStartedAt)
      };
      pages.push(pageRecord);
      htmlPageResults.set(pageUrl, pageRecord);
      performance.htmlPages.push(pageRecord);
      performance.htmlFetchMs += pageRecord.durationMs;
      appendPageCandidates(candidates, pageCandidates, candidates.length);
      prefilter = selectCandidates();
      if (prefilter.selected.length >= filters.desiredHotelCount) {
        break;
      }
      if (prefilter.selected.length === previousSelectedCount && prefilter.selected.length > 0) {
        staleSelectedRounds += 1;
      } else {
        staleSelectedRounds = 0;
      }
      previousSelectedCount = prefilter.selected.length;
      if (staleSelectedRounds >= 2 && shouldAttemptEdgeListFallback(options)) {
        performance.htmlStoppedReason = 'stalled_unique_candidates';
        break;
      }
    } catch (error) {
      const pageRecord = {
        url: pageUrl,
        source: 'html',
        candidateCount: 0,
        failed: true,
        durationMs: durationSince(pageStartedAt)
      };
      htmlPageResults.set(pageUrl, pageRecord);
      performance.htmlPages.push(pageRecord);
      performance.htmlFetchMs += pageRecord.durationMs;
      errors.push({
        url: pageUrl,
        source: 'html',
        error: error && error.message ? error.message : String(error)
      });
    }
  }

  if (
    prefilter.selected.length < filters.desiredHotelCount &&
    options.enableStaticListApiReplay === true
  ) {
    for (const pageUrl of options.browserFirst ? [] : pageUrls) {
      if (prefilter.selected.length >= filters.desiredHotelCount) {
        break;
      }
      const html = htmlPageBodies.get(pageUrl);
      if (!html) {
        continue;
      }
      const replayStartedAt = Date.now();
      const replaySnapshot = await fetchListApiPagesFromHtmlFn(html, pageUrl, {
        desiredHotelCount: filters.desiredHotelCount,
        maxListApiReplayPages: options.maxListApiReplayPages,
        maxListApiReplayConcurrency: options.maxListApiReplayConcurrency,
        headers: DESKTOP_HEADERS,
        cookieHeader: htmlPageCookies.get(pageUrl) || '',
        fetchImpl: options.fetchListApi || options.fetchImpl
      });
      const replayDurationMs = durationSince(replayStartedAt);
      performance.staticApiReplayMs += replayDurationMs;
      if (!replaySnapshot.html && !replaySnapshot.error) {
        continue;
      }
      const pageCandidates = replaySnapshot.html
        ? readPageCandidates(replaySnapshot.html, pageUrl)
        : [];
      const pageRecord = {
        url: pageUrl,
        source: 'html-list-api-replay',
        candidateCount: pageCandidates.length,
        durationMs: replayDurationMs,
        networkResponseCount: 0,
        listApiResponseCount: Number(replaySnapshot.count) || 0,
        listApiPageIndexes: Array.isArray(replaySnapshot.pageIndexes)
          ? replaySnapshot.pageIndexes
          : [],
        listApiError: replaySnapshot.error || ''
      };
      pages.push(pageRecord);
      performance.staticApiPages.push(pageRecord);
      appendPageCandidates(candidates, pageCandidates, candidates.length);
      prefilter = selectCandidates();
    }
  }

  let edgeCapture = null;
  if (
    prefilter.selected.length < filters.desiredHotelCount &&
    shouldAttemptEdgeListFallback(options)
  ) {
    const edgePageUrls = pickEdgeFallbackPageUrls(pageUrls, htmlPageResults, prefilter, {
      preferFirstPage: performance.htmlStoppedReason === 'stalled_unique_candidates'
    });
    const edgeStartedAt = Date.now();
    const applyEdgePage = (edgePage) => {
      const pageCandidates = readPageCandidates(edgePage.html, edgePage.url);
      const pageRecord = {
        url: edgePage.url,
        source: edgePage.source || 'edge-cdp',
        candidateCount: pageCandidates.length,
        durationMs: edgePage.durationMs,
        scrollRound: edgePage.scrollRound,
        scrollContainerCount: Number(edgePage.scrollContainerCount) || 0,
        scrollActions: Number(edgePage.scrollActions) || 0,
        documentHeightBefore: Number(edgePage.documentHeightBefore) || 0,
        documentHeightAfter: Number(edgePage.documentHeightAfter) || 0,
        candidateDomCount: Number(edgePage.candidateDomCount) || 0,
        bodyTextLength: Number(edgePage.bodyTextLength) || 0,
        bodyScrollTopBefore: Number(edgePage.bodyScrollTopBefore) || 0,
        bodyScrollTopAfter: Number(edgePage.bodyScrollTopAfter) || 0,
        documentScrollTopBefore: Number(edgePage.documentScrollTopBefore) || 0,
        documentScrollTopAfter: Number(edgePage.documentScrollTopAfter) || 0,
        networkResponseCount: Number(edgePage.networkResponseCount) || 0,
        listApiResponseCount: Number(edgePage.listApiResponseCount) || 0,
        listApiPageIndexes: Array.isArray(edgePage.listApiPageIndexes)
          ? edgePage.listApiPageIndexes
          : [],
        listApiError: edgePage.listApiError || '',
        fullHtmlIncluded: Boolean(edgePage.fullHtmlIncluded)
      };
      pages.push(pageRecord);
      performance.edgePages.push(pageRecord);
      appendPageCandidates(candidates, pageCandidates, candidates.length);
      prefilter = selectCandidates();
      return pageRecord;
    };
    edgeCapture =
      edgePageUrls.length > 0
        ? await capturePagesWithEdge(edgePageUrls, options.edgeSession || {}, {
            accessController: options.accessController,
            signal: options.signal,
            enableListApiReplay: options.enableListApiReplay === true,
            onPage: (edgePage) => {
              applyEdgePage(edgePage);
              return {
                continue: prefilter.selected.length < filters.desiredHotelCount,
                selectedCount: prefilter.selected.length,
                uniqueCandidateCount: prefilter.totalCandidates
              };
            },
            shouldStop: () => prefilter.selected.length >= filters.desiredHotelCount,
            desiredHotelCount: filters.desiredHotelCount,
            maxListApiReplayPages: options.maxListApiReplayPages,
            maxListApiReplayConcurrency: options.maxListApiReplayConcurrency
          })
        : {
            pages: [],
            error: ''
          };
    performance.edgeFallbackMs = durationSince(edgeStartedAt);
    if (edgeCapture.error) {
      errors.push({
        url: listUrl,
        source: 'edge-cdp',
        error: edgeCapture.error
      });
    }
    prefilter = selectCandidates();
  }

  candidates = candidates.sort((left, right) => left.sourceOrder - right.sourceOrder);
  performance.totalMs = durationSince(totalStartedAt);
  return {
    inputUrl: listUrl,
    pageUrls,
    pages,
    filters: prefilter.filters,
    candidates,
    totalCandidates: prefilter.totalCandidates,
    selected: prefilter.selected,
    rejected: prefilter.rejected,
    detailUrls: prefilter.detailUrls,
    errors,
    edgeFallbackUsed: Boolean(
      edgeCapture && ((edgeCapture.pages || []).length || edgeCapture.error)
    ),
    performance
  };
}

module.exports = {
  buildListPageUrls,
  captureListHtmlPagesWithEdge,
  collectListPageCandidates,
  shouldAttemptEdgeListFallback
};
