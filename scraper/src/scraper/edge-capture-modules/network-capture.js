const { attachCtripCdpGuard } = require('../ctrip-cdp-guard');
const { assertCapturedDetailUrl } = require('./target-reuse');
const { evaluateInSession } = require('../cdp-utils');
const { parseHotelIdFromUrl } = require('../../ctrip-url');
const { mergeRoomCandidates, selectBestRoom, selectMatchingRooms } = require('../room-logic');
const {
  buildEdgeResponseReadPlan,
  getEdgeNetworkWaitCount,
  getEdgeNetworkWaitOptions,
  getPrioritizedEdgeResponseEntries,
  isRoomListNetworkResponse,
  shouldSkipEdgeResponseAfterRoomSuccess
} = require('./network-response-classifier');
const {
  assertEdgeNotAborted,
  buildCdpSendOptions,
  isAbortLikeError
} = require('./edge-retry-policy');
const {
  detectCtripLoginPromptFromText,
  detectCtripLoginPromptInSession
} = require('./login-detection');
const { isEdgeRoomFastPathComplete, parseEdgeNetworkResponses } = require('./response-parser');
const { createEdgeNetworkResponseTracker } = require('./network-response-tracker');
const {
  configureEdgeStaticResourceBlocking,
  getEdgeBlockedResourcePatterns
} = require('./static-resource-blocker');
const {
  isTransientEdgeExecutionContextError,
  settleRoomListWithEdgeRetry,
  waitForEdgeExecutionContextStable,
  waitForEdgeNavigateSignal,
  waitForEdgePageReadyAfterNavigate
} = require('./navigation-settle');
const {
  createNoopPerf,
  extractEdgeDomRoomCandidates,
  hasVerifiedTargetQuotes,
  getEdgeDomExtractTimeoutMs
} = require('./edge-dom-extract');
const { runEdgeTargetCapture } = require('./edge-target-capture');
const {
  acquireEdgeTarget,
  cleanupEdgeTargetSession,
  connectEdgeDebugger,
  findEdgeExecutable,
  getEdgeWebSocket,
  normalizeEdgeSessionOptions
} = require('./edge-target-session');

function shouldAttemptSupplementalCapture(roomBlocks, selectedRoom, template, options = {}) {
  if (options.htmlPath) {
    return false;
  }

  const eligibleRooms = selectMatchingRooms(roomBlocks, template);
  if (!selectedRoom || selectedRoom.price === null) {
    return true;
  }

  if (eligibleRooms.length === 0) {
    return true;
  }

  const hiddenOrLockedCount = roomBlocks.filter(
    (room) => room.price === null || room.price_locked
  ).length;
  return Boolean(options.autoEdge) && hiddenOrLockedCount > 0 && eligibleRooms.length < 3;
}

function shouldPreferEdgeCapture(options = {}) {
  if (process.platform !== 'win32' || options.htmlPath) {
    return false;
  }

  const edgeSession =
    options.edgeSession && typeof options.edgeSession === 'object' ? options.edgeSession : {};

  return Boolean(
    options.autoEdge ||
    edgeSession.debuggerUrl ||
    edgeSession.debuggingPort ||
    edgeSession.userDataDir
  );
}

function emitEdgeEvent(options = {}, type, message, details = {}) {
  if (typeof options.onEvent !== 'function') {
    return;
  }

  options.onEvent(type, message, details);
}

function buildLoginPromptResultFields(loginPromptDetection = {}, roomBlocks = []) {
  const hasLockedPriceRoom = Array.isArray(roomBlocks)
    ? roomBlocks.some((room) => room && room.price_locked)
    : false;
  const loginRequired = Boolean(loginPromptDetection.detected || hasLockedPriceRoom);
  return {
    loginRequired,
    loginReason: loginRequired
      ? loginPromptDetection.reason ||
        '检测到携程页面显示“登录看低价/解锁优惠”，当前登录态可能已失效。'
      : '',
    loginStage: loginRequired ? loginPromptDetection.stage || 'edge_room_candidates' : ''
  };
}

async function captureRoomCandidatesWithEdge(url, template, edgeSessionOptions = {}, options = {}) {
  const perf = options.perf || createNoopPerf();
  const captureMethod = options.captureMethod || 'html_then_edge_cdp';
  if (process.platform !== 'win32' || typeof fetch !== 'function') {
    return {
      roomBlocks: [],
      selectedRoom: null,
      trackedUrls: [],
      error: 'edge-cdp fallback unavailable: requires Windows and global fetch'
    };
  }

  const EdgeWebSocket = getEdgeWebSocket();
  if (!EdgeWebSocket) {
    return {
      roomBlocks: [],
      selectedRoom: null,
      trackedUrls: [],
      error:
        'edge-cdp fallback unavailable: global WebSocket is not present and ws package not installed'
    };
  }

  const sessionOptions = normalizeEdgeSessionOptions(edgeSessionOptions);
  const edgeExecutable = findEdgeExecutable({
    browserPreference: sessionOptions.browserPreference
  });
  if (!sessionOptions.debuggerUrl && !edgeExecutable) {
    return {
      roomBlocks: [],
      selectedRoom: null,
      trackedUrls: [],
      error: 'edge-cdp fallback unavailable: Edge or 360 browser not found'
    };
  }

  let detachAccessGuard = () => {};
  let browser = null;
  let browserExecutable = '';
  let browserPort = 0;
  let connection = null;
  let userDataDir = '';
  let shouldCleanupUserDataDir = false;
  let targetId = '';
  let sessionId = '';
  let targetMode = 'create';
  let targetInitialUrl = '';
  let shouldCloseTarget = false;
  let settleStats = null;
  let edgeParseStats = null;
  let domExtractResult = null;
  let loginPromptNotified = false;
  const loginPromptDetection = {
    detected: false,
    reason: '',
    stage: ''
  };
  const signal = options.signal || null;
  const markLoginPromptDetected = ({ stage = '', reason = '', challenge = false } = {}) => {
    if (loginPromptNotified) {
      return false;
    }
    options.accessController?.report({
      login: !challenge,
      challenge,
      source: stage || 'login_prompt'
    });
    options.accessController?.assertAllowed();
    loginPromptDetection.detected = true;
    loginPromptDetection.reason = reason || '检测到携程页面显示“登录看低价/解锁优惠”。';
    loginPromptDetection.stage = stage || '';
    loginPromptNotified = true;
    emitEdgeEvent(
      options,
      'edge:login-required',
      '检测到携程价格访问受限，需要可见浏览器确认后继续采集',
      {
        reason: loginPromptDetection.reason,
        stage,
        url,
        actionRequired: true,
        instruction:
          '当前采集浏览器可能未登录或遇到携程验证；请在可见浏览器中确认已登录且酒店页能看到价格后继续。'
      }
    );
    perf.event('edge_login_prompt_detected', {
      phase: stage,
      status: 'warning',
      url,
      captureMethod,
      targetMode,
      waitReason: 'login_prompt_detected'
    });
    return true;
  };
  const notifyLoginPromptIfDetected = async (stage, detectionOptions = {}) => {
    if (loginPromptNotified || !connection || !sessionId) {
      return false;
    }
    try {
      const detection = await detectCtripLoginPromptInSession(connection, sessionId, {
        signal,
        ...detectionOptions
      });
      if (!detection.detected) {
        return false;
      }
      return markLoginPromptDetected({
        stage,
        challenge: Boolean(detection.challenge),
        reason: detection.reason || '检测到携程页面显示“登录看低价/解锁优惠”。'
      });
    } catch (_error) {
      if (_error.accessIssue) throw _error;
      // Login prompt detection is best-effort and must not affect collection.
      return false;
    }
  };
  try {
    assertEdgeNotAborted(signal, 'edge_connect');
    const connectedSession = await connectEdgeDebugger({
      edgeSessionOptions,
      edgeExecutable,
      EdgeWebSocket,
      perf,
      url,
      captureMethod,
      signal
    });
    browser = connectedSession.browser;
    browserExecutable = connectedSession.browserExecutable || edgeExecutable;
    browserPort = connectedSession.browserPort || sessionOptions.debuggingPort || 0;
    connection = connectedSession.connection;
    userDataDir = connectedSession.userDataDir;
    shouldCleanupUserDataDir = connectedSession.shouldCleanupUserDataDir;
    const targetSession = await acquireEdgeTarget({
      connection,
      url,
      captureMethod,
      preferredTargetId: sessionOptions.targetId,
      perf,
      signal
    });
    targetId = targetSession.targetId;
    sessionId = targetSession.sessionId;
    targetMode = targetSession.targetMode;
    targetInitialUrl = targetSession.targetInitialUrl;
    shouldCloseTarget = targetSession.shouldCloseTarget;
    if (targetSession.errorResult) {
      return targetSession.errorResult;
    }
    detachAccessGuard = attachCtripCdpGuard(
      connection,
      sessionId,
      options.accessController,
      options.signal
    );
    const networkTracker = createEdgeNetworkResponseTracker({ connection, sessionId, signal });
    const { requestMeta, roomRequestMeta, trackedUrls } = networkTracker;
    const roomBlocks = [];
    const spiderErrorCodes = new Set();
    const debugHotelId = parseHotelIdFromUrl(url) || 'hotel';
    let roomApiDebugIndex = 0;
    await connection.send('Page.enable', {}, sessionId, buildCdpSendOptions(signal));
    await connection.send('Network.enable', {}, sessionId, buildCdpSendOptions(signal));
    await connection.send('Runtime.enable', {}, sessionId, buildCdpSendOptions(signal));
    const staticResourceBlockPhase = perf.phase('edge_static_resource_block', {
      url,
      captureMethod,
      targetMode
    });
    const staticResourceBlockResult = await configureEdgeStaticResourceBlocking(
      connection,
      sessionId,
      {
        ...edgeSessionOptions,
        ...options,
        signal
      }
    );
    staticResourceBlockPhase.end(staticResourceBlockResult.enabled ? 'success' : 'skipped', {
      static_resource_block_enabled: staticResourceBlockResult.enabled,
      blocked_resource_pattern_count: staticResourceBlockResult.blockedPatternCount,
      skip_reason: staticResourceBlockResult.reason || '',
      error_message: staticResourceBlockResult.errorMessage || ''
    });

    const reusedTarget = targetMode === 'reused-match' || targetMode === 'reused-worker';
    const targetCaptureResult = await runEdgeTargetCapture({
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
      roomApiDebugIndex,
      matchingOptions: options.matchingOptions || {},
      signal,
      notifyLoginPromptIfDetected,
      onSettleStats: (nextSettleStats) => {
        settleStats = nextSettleStats;
      },
      centralizedRetry: Boolean(options.accessController),
      cacheDisabled: false,
      navigateSignalTimeoutMs: reusedTarget ? 15000 : 12000,
      trackedLogLabel: reusedTarget ? 'tracked URLs' : 'new-tab tracked URLs',
      preNavigateLogMessage: reusedTarget
        ? `[edge-cdp] reusing matched tab and navigating: ${targetInitialUrl || 'about:blank'} -> ${url}`
        : ''
    });
    settleStats = targetCaptureResult.settleStats;
    edgeParseStats = targetCaptureResult.edgeParseStats;
    roomApiDebugIndex = targetCaptureResult.roomApiDebugIndex;

    options.accessController?.assertAllowed();
    if (spiderErrorCodes.has(203)) {
      const detectedLogin = await notifyLoginPromptIfDetected('edge_antispider_203');
      if (!detectedLogin) {
        markLoginPromptDetected({
          stage: 'edge_account_risk_control_203',
          reason:
            '携程房价接口返回 203。若可见浏览器已确认登录但房型仍没有价格，说明当前账号或访问环境被携程风控；将继续使用稳定浏览器资料，请暂停采集并人工确认账号恢复后再试。'
        });
      }
    }
    // Always run DOM extraction (works for both reused and new tabs), but keep it best-effort
    // once room API data has already produced candidates.
    const apiCaptureComplete = Boolean(edgeParseStats?.fastPathComplete);
    domExtractResult = await extractEdgeDomRoomCandidates({
      connection,
      sessionId,
      url,
      captureMethod,
      targetMode,
      trackedUrls,
      debugHotelId,
      roomBlocks,
      template,
      matchingOptions: options.matchingOptions || {},
      perf,
      signal,
      apiCaptureComplete,
      enableAvailabilityScan: true
    });

    const { mergedBlocks, selectedRoom } = await perf.runPhase(
      'edge_merge_select',
      {
        url,
        captureMethod,
        targetMode,
        roomCandidatesCount: roomBlocks.length,
        trackedUrlCount: trackedUrls.size,
        spiderErrorCodes: [...spiderErrorCodes]
      },
      async () => {
        const nextMergedBlocks = mergeRoomCandidates(roomBlocks);
        return {
          mergedBlocks: nextMergedBlocks,
          selectedRoom: selectBestRoom(nextMergedBlocks, template, options.matchingOptions || {})
        };
      }
    );
    const snapshot = await evaluateInSession(
      connection,
      sessionId,
      '({ url: location.href, html: document.documentElement.outerHTML })',
      { signal }
    );
    assertCapturedDetailUrl(snapshot?.url, url);
    const { frameTree } = await connection.send(
      'Page.getFrameTree',
      {},
      sessionId,
      buildCdpSendOptions(signal)
    );
    networkTracker.assertCurrentFrame(frameTree?.frame);
    const html = snapshot.html;
    const captureComplete =
      Boolean(edgeParseStats?.targetComplete) &&
      (!edgeParseStats.targetOnlyCoverage ||
        hasVerifiedTargetQuotes(mergedBlocks, template, options.matchingOptions));
    const bookingUnavailable =
      !selectedRoom &&
      !edgeParseStats?.observedNormalOffers &&
      Boolean(edgeParseStats?.soldOut || domExtractResult?.bookingUnavailable);
    const bookingUnavailableReason = bookingUnavailable
      ? domExtractResult?.bookingUnavailableReason || '当前日期无可订房型'
      : '';
    if (!selectedRoom) {
      return {
        html,
        captureComplete,
        rawCaptureComplete: Boolean(edgeParseStats?.captureComplete),
        observedNormalOffers: Boolean(edgeParseStats?.observedNormalOffers),
        roomBlocks: mergedBlocks,
        selectedRoom: null,
        trackedUrls: [...trackedUrls],
        spiderErrorCodes: [...spiderErrorCodes],
        edgeWaitedForSettle: Boolean(settleStats),
        settleStats,
        bookingUnavailable,
        bookingUnavailableReason,
        ...buildLoginPromptResultFields(loginPromptDetection, mergedBlocks),
        error:
          spiderErrorCodes.size > 0
            ? `edge-cdp fallback blocked by anti-spider code(s): ${[...spiderErrorCodes].join(', ')}`
            : 'edge-cdp fallback captured network responses but did not find a matching priced room'
      };
    }

    return {
      html,
      captureComplete,
      rawCaptureComplete: Boolean(edgeParseStats?.captureComplete),
      observedNormalOffers: Boolean(edgeParseStats?.observedNormalOffers),
      roomBlocks: mergedBlocks,
      selectedRoom,
      trackedUrls: [...trackedUrls],
      spiderErrorCodes: [...spiderErrorCodes],
      edgeWaitedForSettle: Boolean(settleStats),
      settleStats,
      bookingUnavailable,
      bookingUnavailableReason,
      ...buildLoginPromptResultFields(loginPromptDetection, mergedBlocks),
      error: ''
    };
  } catch (error) {
    if (error.accessIssue || options.accessController?.issue) {
      options.accessController?.assertAllowed();
      throw error;
    }
    if (
      options.accessController &&
      ([502, 503, 504].includes(Number(error.status)) ||
        /ETIMEDOUT|ECONNRESET|CDP_TIMEOUT/.test(String(error.code || '')))
    )
      throw error;
    if (isAbortLikeError(error)) {
      throw error;
    }
    return {
      roomBlocks: [],
      selectedRoom: null,
      trackedUrls: [],
      spiderErrorCodes: [],
      edgeWaitedForSettle: Boolean(settleStats),
      settleStats,
      bookingUnavailable: false,
      bookingUnavailableReason: '',
      ...buildLoginPromptResultFields(loginPromptDetection),
      error: error && error.message ? error.message : 'edge-cdp fallback failed with unknown error'
    };
  } finally {
    detachAccessGuard();
    await cleanupEdgeTargetSession({
      perf,
      url,
      captureMethod,
      targetMode,
      targetCreated: shouldCloseTarget,
      temporaryProfile: shouldCleanupUserDataDir,
      connection,
      sessionId,
      targetId,
      browser,
      browserExecutable,
      browserPort,
      userDataDir
    });
  }
}

const exported = {
  shouldAttemptSupplementalCapture,
  shouldPreferEdgeCapture,
  captureRoomCandidatesWithEdge
};

Object.defineProperties(exported, {
  isRoomListNetworkResponse: {
    value: isRoomListNetworkResponse,
    enumerable: false
  },
  getEdgeNetworkWaitCount: {
    value: getEdgeNetworkWaitCount,
    enumerable: false
  },
  getEdgeNetworkWaitOptions: {
    value: getEdgeNetworkWaitOptions,
    enumerable: false
  },
  getPrioritizedEdgeResponseEntries: {
    value: getPrioritizedEdgeResponseEntries,
    enumerable: false
  },
  buildEdgeResponseReadPlan: {
    value: buildEdgeResponseReadPlan,
    enumerable: false
  },
  getEdgeBlockedResourcePatterns: {
    value: getEdgeBlockedResourcePatterns,
    enumerable: false
  },
  configureEdgeStaticResourceBlocking: {
    value: configureEdgeStaticResourceBlocking,
    enumerable: false
  },
  waitForEdgeNavigateSignal: {
    value: waitForEdgeNavigateSignal,
    enumerable: false
  },
  waitForEdgePageReadyAfterNavigate: {
    value: waitForEdgePageReadyAfterNavigate,
    enumerable: false
  },
  isTransientEdgeExecutionContextError: {
    value: isTransientEdgeExecutionContextError,
    enumerable: false
  },
  waitForEdgeExecutionContextStable: {
    value: waitForEdgeExecutionContextStable,
    enumerable: false
  },
  settleRoomListWithEdgeRetry: {
    value: settleRoomListWithEdgeRetry,
    enumerable: false
  },
  parseEdgeNetworkResponses: {
    value: parseEdgeNetworkResponses,
    enumerable: false
  },
  extractEdgeDomRoomCandidates: {
    value: extractEdgeDomRoomCandidates,
    enumerable: false
  },
  runEdgeTargetCapture: {
    value: runEdgeTargetCapture,
    enumerable: false
  },
  getEdgeDomExtractTimeoutMs: {
    value: getEdgeDomExtractTimeoutMs,
    enumerable: false
  },
  shouldSkipEdgeResponseAfterRoomSuccess: {
    value: shouldSkipEdgeResponseAfterRoomSuccess,
    enumerable: false
  },
  isEdgeRoomFastPathComplete: {
    value: isEdgeRoomFastPathComplete,
    enumerable: false
  },
  detectCtripLoginPromptFromText: {
    value: detectCtripLoginPromptFromText,
    enumerable: false
  }
});

module.exports = exported;
