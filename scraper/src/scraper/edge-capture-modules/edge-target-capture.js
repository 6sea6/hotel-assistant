const {
  deriveStandardRoomType,
  doesRoomTypeStrictlyMatch,
  selectMatchingRooms
} = require('../room-logic');
const { evaluateInSession, waitForStableCount } = require('../cdp-utils');
const { buildRoomPlanCoverageExpression } = require('./room-card-layout');
const { observeRoomCards, compareVisiblePlans } = require('./visible-plan-coverage');
const { assertCapturedDetailUrl } = require('./target-reuse');
const { logEdgeDebug = () => {} } = require('./debug');
const {
  getEdgeNetworkWaitCount,
  getEdgeNetworkWaitOptions
} = require('./network-response-classifier');
const {
  EDGE_CDP_COMMAND_TIMEOUT_MS,
  EDGE_CDP_SHORT_TIMEOUT_MS,
  buildCdpSendOptions,
  isAbortLikeError,
  isTimeoutLikeError
} = require('./edge-retry-policy');
const { parseEdgeNetworkResponses } = require('./response-parser');
const {
  buildSettlePhaseFields,
  settleRoomListWithEdgeRetry,
  waitForEdgeNavigateSignal,
  waitForEdgePageReadyAfterNavigate
} = require('./navigation-settle');

async function waitForEdgeNetworkStability({
  perf,
  url,
  captureMethod,
  targetMode,
  trackedUrls,
  requestMeta,
  roomRequestMeta,
  signal = null,
  getReadableRoomResponseCount = null
}) {
  const readableRoomResponseCount =
    typeof getReadableRoomResponseCount === 'function'
      ? Number(getReadableRoomResponseCount() || 0)
      : 0;
  const phase = perf.phase('edge_network_wait', {
    url,
    captureMethod,
    targetMode,
    trackedUrlCount: trackedUrls.size,
    roomTrackedUrlCount: roomRequestMeta.size,
    readableRoomResponseCount
  });
  try {
    const waitOptions = getEdgeNetworkWaitOptions(roomRequestMeta, requestMeta, {
      readableRoomResponseCount
    });
    await waitForStableCount(() => getEdgeNetworkWaitCount(roomRequestMeta, requestMeta), {
      stableMs: waitOptions.stableMs,
      maxWaitMs: waitOptions.maxWaitMs,
      intervalMs: waitOptions.intervalMs,
      signal
    });
    phase.end('success', {
      tracked_url_count_after: trackedUrls.size,
      room_tracked_url_count_after: roomRequestMeta.size,
      network_wait_count: getEdgeNetworkWaitCount(roomRequestMeta, requestMeta),
      network_wait_stable_ms: waitOptions.stableMs,
      network_wait_max_ms: waitOptions.maxWaitMs,
      network_wait_interval_ms: waitOptions.intervalMs,
      room_response_seen: waitOptions.roomResponseSeen,
      room_response_count: waitOptions.roomResponseCount,
      readable_room_response_count: waitOptions.readableRoomResponseCount,
      network_wait_mode: waitOptions.waitMode
    });
  } catch (error) {
    const waitOptions = getEdgeNetworkWaitOptions(roomRequestMeta, requestMeta, {
      readableRoomResponseCount
    });
    phase.error(error, {
      tracked_url_count_after: trackedUrls.size,
      room_tracked_url_count_after: roomRequestMeta.size,
      network_wait_count: getEdgeNetworkWaitCount(roomRequestMeta, requestMeta),
      network_wait_stable_ms: waitOptions.stableMs,
      network_wait_max_ms: waitOptions.maxWaitMs,
      network_wait_interval_ms: waitOptions.intervalMs,
      room_response_seen: waitOptions.roomResponseSeen,
      room_response_count: waitOptions.roomResponseCount,
      readable_room_response_count: waitOptions.readableRoomResponseCount,
      network_wait_mode: waitOptions.waitMode
    });
    throw error;
  }
}

function buildEdgeResponseParseFields(parseStats) {
  return {
    response_parse_entry_count: parseStats.responseParseEntryCount,
    room_response_entry_count: parseStats.roomResponseEntryCount,
    non_room_response_entry_count: parseStats.nonRoomResponseEntryCount,
    unique_response_url_count: parseStats.uniqueResponseUrlCount,
    duplicate_response_url_count: parseStats.duplicateResponseUrlCount,
    parsed_response_count: parseStats.parsedResponseCount,
    room_response_count: parseStats.roomResponseCount,
    skipped_response_count: parseStats.skippedResponseCount,
    skipped_ancillary_response_count: parseStats.skippedAncillaryResponseCount,
    duplicate_room_response_skipped_count: parseStats.duplicateRoomResponseSkippedCount,
    room_response_url_fallback_count: parseStats.roomResponseUrlFallbackCount,
    fallback_full_parse_used: parseStats.fallbackFullParseUsed,
    response_fast_path_complete: parseStats.fastPathComplete,
    response_parse_candidate_count: parseStats.responseParseCandidateCount,
    structured_candidate_count: parseStats.structuredCandidateCount,
    raw_fallback_used_count: parseStats.rawFallbackUsedCount,
    raw_fallback_skipped_count: parseStats.rawFallbackSkippedCount,
    raw_fallback_candidate_count: parseStats.rawFallbackCandidateCount,
    response_body_retry_count: parseStats.responseBodyRetryCount,
    response_body_timeout_count: parseStats.responseBodyTimeoutCount,
    response_body_read_count: parseStats.responseBodyReadCount,
    response_body_read_elapsed_ms: parseStats.responseBodyReadElapsedMs,
    response_body_read_max_ms: parseStats.responseBodyReadMaxMs,
    response_body_total_bytes: parseStats.responseBodyTotalBytes,
    response_body_max_bytes: parseStats.responseBodyMaxBytes,
    response_body_parse_elapsed_ms: parseStats.responseBodyParseElapsedMs,
    response_body_parse_max_ms: parseStats.responseBodyParseMaxMs,
    slowest_response_body_ms: parseStats.slowestResponseBodyMs,
    slowest_response_body_kind: parseStats.slowestResponseBodyKind,
    slowest_response_body_bytes: parseStats.slowestResponseBodyBytes,
    room_response_body_read_count: parseStats.roomResponseBodyReadCount,
    non_room_response_body_read_count: parseStats.nonRoomResponseBodyReadCount,
    room_response_body_error_count: parseStats.roomResponseBodyErrorCount,
    room_response_body_timeout_count: parseStats.roomResponseBodyTimeoutCount,
    room_response_body_empty_count: parseStats.roomResponseBodyEmptyCount,
    room_response_body_parse_error_count: parseStats.roomResponseBodyParseErrorCount,
    non_room_response_body_timeout_count: parseStats.nonRoomResponseBodyTimeoutCount,
    cached_response_body_hit_count: parseStats.cachedResponseBodyHitCount,
    cached_room_response_body_hit_count: parseStats.cachedRoomResponseBodyHitCount,
    response_parse_elapsed_ms: parseStats.responseParseElapsedMs,
    response_parse_stopped_reason: parseStats.responseParseStoppedReason
  };
}

async function runEdgeTargetCapture({
  perf,
  connection,
  sessionId,
  url,
  captureMethod,
  targetMode,
  networkTracker,
  requestMeta,
  roomRequestMeta,
  trackedUrls,
  template,
  roomBlocks,
  spiderErrorCodes,
  debugHotelId,
  roomApiDebugIndex = 0,
  matchingOptions = {},
  centralizedRetry = false,
  signal = null,
  notifyLoginPromptIfDetected = async () => {},
  onSettleStats = null,
  cacheDisabled,
  navigateSignalTimeoutMs,
  trackedLogLabel,
  preNavigateLogMessage = ''
}) {
  if (preNavigateLogMessage) {
    logEdgeDebug(preNavigateLogMessage);
  }

  const removeListener = networkTracker.attach();
  let listenerAttached = true;
  const detachListener = () => {
    if (!listenerAttached) return;
    listenerAttached = false;
    removeListener();
  };

  try {
    await connection.send(
      'Network.setCacheDisabled',
      { cacheDisabled },
      sessionId,
      buildCdpSendOptions(signal, EDGE_CDP_SHORT_TIMEOUT_MS)
    );

    const navigatePhase = perf.phase('edge_navigate', { url, captureMethod, targetMode });
    let navigateSignal = null;
    try {
      const navigation = await connection.send(
        'Page.navigate',
        { url },
        sessionId,
        buildCdpSendOptions(signal, EDGE_CDP_COMMAND_TIMEOUT_MS)
      );
      networkTracker.bindNavigation(navigation);
      navigateSignal = await waitForEdgeNavigateSignal({
        connection,
        sessionId,
        roomRequestMeta,
        trackedUrls,
        timeoutMs: navigateSignalTimeoutMs,
        signal
      });
      navigatePhase.end('success', {
        navigate_wait_reason: navigateSignal.reason,
        navigate_wait_elapsed_ms: navigateSignal.elapsedMs,
        room_response_seen: navigateSignal.roomResponseSeen,
        room_tracked_url_count_after: navigateSignal.roomTrackedUrlCount,
        tracked_url_count_after: navigateSignal.trackedUrlCount
      });
    } catch (error) {
      navigatePhase.error(error, {
        room_tracked_url_count_after: roomRequestMeta.size,
        tracked_url_count_after: trackedUrls.size
      });
      throw error;
    }

    await waitForEdgePageReadyAfterNavigate({
      perf,
      connection,
      sessionId,
      url,
      captureMethod,
      targetMode,
      navigateSignal,
      signal
    });
    await notifyLoginPromptIfDetected('edge_page_ready');
    assertCapturedDetailUrl(
      await evaluateInSession(connection, sessionId, 'location.href', { signal }),
      url
    );

    const getReadableRoomResponseCount = () =>
      [...roomRequestMeta.values()].filter((meta) =>
        Boolean(meta && ((meta.cachedBodyResult && meta.cachedBodyResult.body) || meta.cachedBody))
      ).length;
    const processedRequestIds = new Set();
    let earlyParseStats = null;
    const observedCards = new Map();
    let pageCoverage = null;
    let readCards = true;
    let coveredNames = [];
    let possibleNames = [];
    let observedNormalOffers = false;
    let minimumRoomCount = 0;
    let needsRemainingRooms = false;
    async function checkPageCoverage(stats) {
      if (readCards) {
        const names = [
          ...new Set(roomBlocks.map((room) => room.original_title || room.title).filter(Boolean))
        ];
        try {
          pageCoverage = await evaluateInSession(
            connection,
            sessionId,
            buildRoomPlanCoverageExpression({
              names,
              readBeds:
                Number(template?.room_count || template?.roomCount || template?.occupancy) === 3
            }),
            { signal, timeoutMs: 1800 }
          );
        } catch (error) {
          if (!isTimeoutLikeError(error)) throw error;
          pageCoverage = null;
        }
        observeRoomCards(observedCards, pageCoverage);
        observedNormalOffers ||=
          observedCards.size > 0 || Boolean(pageCoverage?.hasUnassignedNormalOffers);
        if (pageCoverage?.hasRemainingRooms) {
          minimumRoomCount = Math.max(
            minimumRoomCount,
            observedCards.size + (pageCoverage.remainingRoomCount ?? 1)
          );
        }
        readCards = false;
      }
      const coverage = compareVisiblePlans(
        observedCards,
        pageCoverage,
        roomBlocks,
        template,
        stats.incompleteRoomNames,
        matchingOptions
      );
      coveredNames = [...coverage.coveredNames, ...coverage.skippedNames];
      possibleNames = coverage.possibleNames;
      if (
        stats.inventoryComplete &&
        stats.incompleteRoomNames?.length &&
        stats.incompleteRoomNames.every((name) => coverage.skippedNames.includes(name))
      ) {
        stats.targetComplete = true;
      }
      stats.observedNormalOffers = observedNormalOffers || minimumRoomCount > 0;
      if (stats.soldOut) {
        if (stats.observedNormalOffers) {
          stats.soldOut = false;
          stats.targetComplete = false;
          stats.captureComplete = false;
        }
        return;
      }
      const inventoryCoversRoomCount =
        !minimumRoomCount || stats.normalRoomCount >= minimumRoomCount;
      needsRemainingRooms = Boolean(
        pageCoverage?.hasRemainingRooms &&
        (!inventoryCoversRoomCount || pageCoverage.remainingRoomCount == null)
      );
      const targetCovered =
        coverage.targetCovered &&
        (coverage.sawTarget || !stats.fastPathComplete) &&
        inventoryCoversRoomCount &&
        !needsRemainingRooms;
      stats.fastPathComplete &&= targetCovered;
      stats.targetComplete &&= targetCovered;
      stats.captureComplete &&= coverage.allCovered && stats.targetComplete;
      const index = stats.indexedNormalRooms;
      if (
        index &&
        coverage.allCovered &&
        coverage.sawTarget &&
        pageCoverage?.scope === 'main_room_list' &&
        !pageCoverage.ambiguous &&
        !pageCoverage.hasRemainingRooms &&
        !pageCoverage.hasUnassignedNormalOffers &&
        index.size >= minimumRoomCount &&
        index.size === observedCards.size &&
        index.size === pageCoverage.cards.length &&
        pageCoverage.cards.every(
          (card) =>
            card.extraPlanCount === 0 &&
            card.visiblePlanCount === index.get(card.name) &&
            // For multiple offers on one card, coverage needs every literal sale ID.
            (card.visiblePlanCount === 1 ||
              card.visibleSaleRoomIds.length === card.visiblePlanCount)
        )
      ) {
        stats.targetOnlyCoverage = true;
        stats.targetComplete = true;
      }
    }
    const parseReadableResponses = async () => {
      if (
        !readCards &&
        earlyParseStats?.targetComplete &&
        [...roomRequestMeta.keys()].every((id) => processedRequestIds.has(id))
      )
        return;
      earlyParseStats = await parseEdgeNetworkResponses({
        connection,
        sessionId,
        requestMeta,
        template,
        roomBlocks,
        spiderErrorCodes,
        debugHotelId,
        matchingOptions,
        signal,
        processedRequestIds,
        incremental: true
      });
      await checkPageCoverage(earlyParseStats);
      return earlyParseStats;
    };
    const settlePhase = perf.phase('edge_settle_room_list', { url, captureMethod, targetMode });
    let settleStats = null;
    try {
      const settleResult = await settleRoomListWithEdgeRetry({
        centralizedRetry,
        perf,
        connection,
        sessionId,
        url,
        captureMethod,
        targetMode,
        navigateSignal,
        trackedUrls,
        getTrackedUrlCount: () => trackedUrls.size,
        getRoomTrackedUrlCount: () => roomRequestMeta.size,
        getReadableRoomResponseCount,
        getRoomTarget: () => {
          const title = template?.room_type || template?.roomType || '';
          if (!title) return { coveredNames, needsRemainingRooms };
          const names = roomBlocks
            .filter((room) => doesRoomTypeStrictlyMatch(room, template))
            .flatMap((room) => [room.original_title, room.title])
            .filter(Boolean);
          return {
            coveredNames,
            needsRemainingRooms,
            type: deriveStandardRoomType({ title }) || title,
            names: [...new Set([title, ...names, ...possibleNames])],
            pricedNames: [
              ...new Set(
                selectMatchingRooms(roomBlocks, template, matchingOptions)
                  .map((room) => room.original_title || room.title)
                  .filter(Boolean)
              )
            ]
          };
        },
        beforeSettleStep: parseReadableResponses,
        onSettleStepComplete: () => {
          readCards = true;
        },
        isCaptureComplete: () => Boolean(earlyParseStats?.targetComplete),
        signal
      });
      settleStats = settleResult.stats;
      if (typeof onSettleStats === 'function') {
        onSettleStats(settleStats);
      }
      settlePhase.end('success', buildSettlePhaseFields(settleStats, settleResult));
      await notifyLoginPromptIfDetected('edge_settle_room_list');
    } catch (error) {
      settlePhase.error(error);
      if (
        !signal?.aborted &&
        !error.accessIssue &&
        !isAbortLikeError(error) &&
        (isTimeoutLikeError(error) || /\bRoom settle timeout:/.test(error.message))
      ) {
        await notifyLoginPromptIfDetected('edge_settle_timeout');
      }
      throw error;
    }

    const trackedBeforeExpand = trackedUrls.size;
    await waitForEdgeNetworkStability({
      perf,
      url,
      captureMethod,
      targetMode,
      trackedUrls,
      requestMeta,
      roomRequestMeta,
      getReadableRoomResponseCount,
      signal
    });

    logEdgeDebug(
      `[edge-cdp] ${trackedLogLabel} before expand: ${trackedBeforeExpand}, after: ${trackedUrls.size}`
    );

    detachListener();

    const responseParsePhase = perf.phase('edge_response_parse', {
      url,
      captureMethod,
      targetMode,
      trackedUrlCount: trackedUrls.size
    });
    try {
      const parseStats = await parseEdgeNetworkResponses({
        connection,
        sessionId,
        requestMeta,
        template,
        roomBlocks,
        spiderErrorCodes,
        debugHotelId,
        roomApiDebugIndex,
        processedRequestIds,
        previousPageCoverage: earlyParseStats,
        matchingOptions,
        signal
      });
      // Room rows can finish rendering while waiting for the last response.
      readCards = true;
      await checkPageCoverage(parseStats);
      responseParsePhase.end('success', buildEdgeResponseParseFields(parseStats));
      return {
        settleStats,
        edgeParseStats: parseStats,
        roomApiDebugIndex: parseStats.roomApiDebugIndex
      };
    } catch (error) {
      responseParsePhase.error(error);
      throw error;
    }
  } finally {
    detachListener();
  }
}

module.exports = {
  buildEdgeResponseParseFields,
  runEdgeTargetCapture,
  waitForEdgeNetworkStability
};
