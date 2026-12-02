const { mergeRoomCandidates, selectMatchingRooms } = require('../room-logic');
const {
  findRoomBlocksFromStructuredText,
  findRoomBlocksFromHtml,
  safeJsonParse
} = require('../html-parser');
const { evaluateInSession } = require('../cdp-utils');
const {
  buildEdgeDomExtractExpression,
  buildSalePlanVerificationExpression,
  buildLightweightEdgeDomExtractExpression
} = require('./dom-extract-browser-script');
const { detectBookingUnavailableFromTexts } = require('../availability-detection');
const { writeEdgeDebugArtifact } = require('./debug');
const { isAbortLikeError } = require('./edge-retry-policy');

const EDGE_DOM_EXTRACT_TIMEOUT_MS = 6000;
const EDGE_DOM_EXTRACT_FAST_TIMEOUT_MS = 1800;
const EDGE_DOM_EXTRACT_API_COMPLETE_TIMEOUT_MS = 900;

function verifySalePlanRows(candidates, payload) {
  const rows = Array.isArray(payload?.saleRows) ? payload.saleRows : [];
  let checked = 0;
  for (const room of candidates) {
    const plan = room.sale_plan || {};
    // No offline evidence establishes a compound-key/token-to-id mapping.
    // Numeric literal keys alone can be compared; never split or persist tokens.
    const matches = rows.filter(
      (row) =>
        /^\d+$/.test(String(row.saleRoomKey)) && String(plan.saleRoomId) === String(row.saleRoomKey)
    );
    if (matches.length !== 1) {
      room.dom_verification = {
        status: 'unverified',
        reason: matches.length
          ? 'ambiguous_plan_key'
          : payload?.unsupportedKeyCount ||
              rows.some((row) => !/^\d+$/.test(String(row.saleRoomKey)))
            ? 'unsupported_key_mapping'
            : 'visible_plan_not_found'
      };
      continue;
    }
    const row = matches[0];
    const conflicts = [];
    if (row.occupancyClaims?.length > 1) conflicts.push('occupancy_labels');
    if (row.current != null && Number(room.price) !== Number(row.current))
      conflicts.push('current_price');
    if (
      row.original != null &&
      room.price_details?.original != null &&
      Number(row.original) !== Number(room.price_details.original)
    )
      conflicts.push('original_price');
    if (
      row.occupancy != null &&
      room.occupancy != null &&
      Number(row.occupancy) !== Number(room.occupancy)
    )
      conflicts.push('occupancy');
    if (row.adultIcons && row.occupancy && row.adultIcons !== row.occupancy)
      conflicts.push('occupancy_icon_text');
    for (const key of ['breakfast', 'payment']) {
      if (plan[key] && row[key] && plan[key] !== row[key]) conflicts.push(key);
    }
    if (
      room.match_details?.status !== 'unknown' &&
      row.matchStatus !== 'unknown' &&
      room.match_details?.status &&
      room.match_details.status !== row.matchStatus
    )
      conflicts.push('match_partition');
    if (room.cancelPolicy && row.cancellation && room.cancelPolicy !== row.cancellation)
      conflicts.push('cancellation');
    if (row.matchStatus === 'partial' || row.matchStatus === 'full') {
      room.match_details = {
        ...(room.match_details || {}),
        api_status: room.match_details?.api_status || room.match_details?.status || 'unknown',
        status: row.matchStatus,
        source: 'dom_visible_partition',
        visible_status: row.matchStatus,
        reason:
          row.matchStatus === 'partial'
            ? '可见主房型列表标记为部分匹配。'
            : room.match_details?.reason || ''
      };
    }
    room.dom_verification = {
      status: conflicts.length ? 'conflict' : row.current != null ? 'corroborated' : 'unverified',
      conflicts,
      source: 'visible_main_room_sale_row',
      evidence: row
    };
    checked += 1;
    if (!conflicts.length && row.current != null && room.price_details) {
      room.price_details = {
        ...room.price_details,
        basis: row.basis === 'nightly_average' ? row.basis : room.price_details.basis,
        original: row.original ?? room.price_details.original,
        original_source:
          row.original != null ? 'dom_original_price' : room.price_details.original_source,
        conditions: [
          ...new Set([...(room.price_details.conditions || []), ...(row.conditions || [])])
        ],
        current_dom_source: 'dom_current_price'
      };
    }
    // Local corroboration never changes API inventory completeness.
  }
  return checked;
}

function collectRoomCandidatesFromDomPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return [];
  }

  const candidates = [];
  const snippets = Array.isArray(payload.snippets) ? payload.snippets : [];
  for (const snippet of snippets) {
    if (!snippet || typeof snippet !== 'string') {
      continue;
    }
    candidates.push(...findRoomBlocksFromStructuredText(snippet));
  }

  const snapshots = Array.isArray(payload.snapshots) ? payload.snapshots : [];
  for (const snapshot of snapshots) {
    if (!snapshot || typeof snapshot !== 'string') {
      continue;
    }
    candidates.push(...findRoomBlocksFromStructuredText(snapshot));
  }

  if (payload.bodyText && typeof payload.bodyText === 'string') {
    candidates.push(...findRoomBlocksFromStructuredText(payload.bodyText));
  }

  if (payload.bodyHtml && typeof payload.bodyHtml === 'string') {
    candidates.push(...findRoomBlocksFromHtml(payload.bodyHtml));
  }

  return mergeRoomCandidates(
    candidates.map((candidate) => ({
      ...candidate,
      source: candidate.source || 'edge-dom'
    }))
  );
}

function detectBookingUnavailableFromDomPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return {
      detected: false,
      reason: ''
    };
  }

  return detectBookingUnavailableFromTexts([
    payload.bodyText,
    payload.bodyHtml,
    ...(Array.isArray(payload.snippets) ? payload.snippets : []),
    ...(Array.isArray(payload.snapshots) ? payload.snapshots : [])
  ]);
}

function createNoopPerf() {
  const noopPhase = {
    end() {},
    error() {},
    async run(callback) {
      return callback();
    }
  };
  return {
    phase() {
      return { ...noopPhase };
    },
    async runPhase(_phase, fields, callback) {
      if (typeof fields === 'function') {
        return fields();
      }
      return callback();
    },
    event() {}
  };
}

function getEdgeDomExtractTimeoutMs(roomBlocks, options = {}) {
  if (options && options.apiCaptureComplete) {
    return EDGE_DOM_EXTRACT_API_COMPLETE_TIMEOUT_MS;
  }
  const hasPricedRoom =
    Array.isArray(roomBlocks) &&
    roomBlocks.some(
      (room) => room && room.price !== null && room.price !== undefined && !room.price_locked
    );
  return hasPricedRoom ? EDGE_DOM_EXTRACT_FAST_TIMEOUT_MS : EDGE_DOM_EXTRACT_TIMEOUT_MS;
}

function isEdgeDomExtractTimeoutError(error) {
  const message = error && error.message ? String(error.message) : String(error || '');
  return /Runtime\.evaluate timed out|timed out after \d+ms/i.test(message);
}

async function extractEdgeDomRoomCandidates({
  connection,
  sessionId,
  url,
  captureMethod,
  targetMode,
  trackedUrls,
  debugHotelId,
  roomBlocks,
  perf,
  signal,
  template = null,
  matchingOptions = {},
  apiCaptureComplete = false,
  enableDomSupplement = false,
  enableAvailabilityScan = false
}) {
  const safePerf = perf || createNoopPerf();
  const candidateList = Array.isArray(roomBlocks) ? roomBlocks : [];
  const timeoutMs = getEdgeDomExtractTimeoutMs(candidateList, { apiCaptureComplete });
  const beforeDomCount = candidateList.length;
  const trackedUrlCount = trackedUrls && trackedUrls.size ? trackedUrls.size : 0;
  const domExtractMode = apiCaptureComplete
    ? 'api_complete_lightweight'
    : beforeDomCount > 0
      ? 'api_partial_full'
      : 'dom_full';
  const domPhase = safePerf.phase('edge_dom_extract', {
    url,
    captureMethod,
    targetMode,
    trackedUrlCount,
    dom_extract_mode: domExtractMode,
    dom_extract_api_complete: Boolean(apiCaptureComplete),
    dom_extract_timeout_ms: timeoutMs,
    room_candidates_before: beforeDomCount
  });

  const upcomingRooms = template
    ? selectMatchingRooms(candidateList, template, matchingOptions)
    : candidateList;
  const verificationCandidates = upcomingRooms.filter(
    (room) =>
      room.sale_plan?.saleRoomId &&
      room.price != null &&
      !room.price_locked &&
      (room.price_details?.basis === 'display_unknown' ||
        room.match_details?.status === 'unknown' ||
        !room.price_details?.conditions?.length)
  );
  if (verificationCandidates.length) {
    const keys = [
      ...new Set(
        verificationCandidates
          .slice(0, 6)
          .map((room) => String(room.sale_plan.saleRoomId))
          .filter((key) => /^\d+$/.test(key))
      )
    ];
    try {
      const raw = await evaluateInSession(
        connection,
        sessionId,
        buildSalePlanVerificationExpression(keys),
        { timeoutMs: 900, signal }
      );
      const payload = typeof raw === 'string' ? safeJsonParse(raw) : raw;
      const checked = verifySalePlanRows(verificationCandidates, payload);
      domPhase.end('success', {
        dom_verified_plan_count: checked,
        dom_extract_api_complete: Boolean(apiCaptureComplete),
        room_candidates_before: beforeDomCount,
        room_candidates_after: beforeDomCount
      });
      return {
        roomCandidatesCount: 0,
        roomCandidatesBefore: beforeDomCount,
        roomCandidatesAfter: beforeDomCount,
        verifiedPlanCount: checked,
        timeoutMs: 900,
        timedOut: false
      };
    } catch (error) {
      if (isAbortLikeError(error)) throw error;
      for (const room of verificationCandidates)
        room.dom_verification = {
          status: 'unverified',
          reason: 'dom_read_failed'
        };
      domPhase.error(error, { dom_extract_mode: 'sale_plan_read_only' });
      return {
        roomCandidatesCount: 0,
        roomCandidatesBefore: beforeDomCount,
        roomCandidatesAfter: beforeDomCount,
        timeoutMs: 900,
        timedOut: isEdgeDomExtractTimeoutError(error),
        error: String(error.message || error)
      };
    }
  }

  if (!apiCaptureComplete && !enableAvailabilityScan) {
    domPhase.end('skipped', {
      roomCandidatesCount: 0,
      dom_extract_mode: domExtractMode,
      dom_extract_api_complete: false,
      dom_extract_skipped: true,
      dom_extract_skip_reason: 'api_capture_incomplete',
      dom_extract_timeout_ms: timeoutMs,
      room_candidates_before: beforeDomCount,
      room_candidates_after: beforeDomCount,
      dom_extract_timed_out: false
    });
    return {
      roomCandidatesCount: 0,
      roomCandidatesBefore: beforeDomCount,
      roomCandidatesAfter: beforeDomCount,
      timeoutMs,
      timedOut: false,
      skipped: true,
      skipReason: 'api_capture_incomplete'
    };
  }

  if (!apiCaptureComplete && enableAvailabilityScan) {
    try {
      const domPayloadResult = await evaluateInSession(
        connection,
        sessionId,
        buildLightweightEdgeDomExtractExpression(),
        {
          timeoutMs: EDGE_DOM_EXTRACT_FAST_TIMEOUT_MS,
          signal
        }
      );
      const domPayload =
        typeof domPayloadResult === 'string' ? safeJsonParse(domPayloadResult) : domPayloadResult;
      writeEdgeDebugArtifact(`${debugHotelId}-dom-availability-payload.json`, domPayload);
      const unavailable = detectBookingUnavailableFromDomPayload(domPayload);
      domPhase.end(unavailable.detected ? 'success' : 'skipped', {
        roomCandidatesCount: 0,
        dom_extract_mode: domExtractMode,
        dom_extract_api_complete: false,
        dom_extract_availability_scan: true,
        dom_extract_candidates_suppressed: true,
        dom_extract_skip_reason: unavailable.detected ? '' : 'api_capture_incomplete',
        dom_extract_timeout_ms: EDGE_DOM_EXTRACT_FAST_TIMEOUT_MS,
        room_candidates_before: beforeDomCount,
        room_candidates_after: beforeDomCount,
        dom_extract_timed_out: false,
        booking_unavailable_detected: Boolean(unavailable.detected),
        booking_unavailable_reason: unavailable.reason || ''
      });
      return {
        roomCandidatesCount: 0,
        roomCandidatesBefore: beforeDomCount,
        roomCandidatesAfter: beforeDomCount,
        timeoutMs: EDGE_DOM_EXTRACT_FAST_TIMEOUT_MS,
        timedOut: false,
        skipped: true,
        skipReason: unavailable.detected
          ? 'booking_unavailable_detected'
          : 'api_capture_incomplete',
        bookingUnavailable: Boolean(unavailable.detected),
        bookingUnavailableReason: unavailable.reason || ''
      };
    } catch (error) {
      const timedOut = isEdgeDomExtractTimeoutError(error);
      domPhase.error(error, {
        dom_extract_mode: domExtractMode,
        dom_extract_api_complete: false,
        dom_extract_availability_scan: true,
        dom_extract_timeout_ms: EDGE_DOM_EXTRACT_FAST_TIMEOUT_MS,
        room_candidates_before: beforeDomCount,
        room_candidates_after: beforeDomCount,
        dom_extract_timed_out: timedOut
      });
      if (isAbortLikeError(error)) {
        throw error;
      }
      return {
        roomCandidatesCount: 0,
        roomCandidatesBefore: beforeDomCount,
        roomCandidatesAfter: beforeDomCount,
        timeoutMs: EDGE_DOM_EXTRACT_FAST_TIMEOUT_MS,
        timedOut,
        skipped: true,
        skipReason: 'api_capture_incomplete',
        bookingUnavailable: false,
        bookingUnavailableReason: '',
        error: error && error.message ? error.message : String(error || '')
      };
    }
  }

  if (!enableDomSupplement) {
    domPhase.end('skipped', {
      roomCandidatesCount: 0,
      dom_extract_mode: domExtractMode,
      dom_extract_api_complete: true,
      dom_extract_skipped: true,
      dom_extract_skip_reason: 'dom_supplement_disabled',
      dom_extract_timeout_ms: timeoutMs,
      room_candidates_before: beforeDomCount,
      room_candidates_after: beforeDomCount,
      dom_extract_timed_out: false
    });
    return {
      roomCandidatesCount: 0,
      roomCandidatesBefore: beforeDomCount,
      roomCandidatesAfter: beforeDomCount,
      timeoutMs,
      timedOut: false,
      skipped: true,
      skipReason: 'dom_supplement_disabled'
    };
  }

  try {
    const domPayloadResult = await evaluateInSession(
      connection,
      sessionId,
      apiCaptureComplete
        ? buildLightweightEdgeDomExtractExpression()
        : buildEdgeDomExtractExpression(),
      {
        timeoutMs,
        signal
      }
    );
    const domPayload =
      typeof domPayloadResult === 'string' ? safeJsonParse(domPayloadResult) : domPayloadResult;
    writeEdgeDebugArtifact(`${debugHotelId}-dom-payload.json`, domPayload);
    const unavailable = detectBookingUnavailableFromDomPayload(domPayload);
    const candidates = apiCaptureComplete ? collectRoomCandidatesFromDomPayload(domPayload) : [];
    candidateList.push(...candidates);
    domPhase.end('success', {
      roomCandidatesCount: candidateList.length - beforeDomCount,
      dom_extract_mode: domExtractMode,
      dom_extract_api_complete: Boolean(apiCaptureComplete),
      dom_extract_candidates_suppressed: !apiCaptureComplete,
      dom_extract_timeout_ms: timeoutMs,
      room_candidates_before: beforeDomCount,
      room_candidates_after: candidateList.length,
      dom_extract_timed_out: false,
      booking_unavailable_detected: Boolean(unavailable.detected),
      booking_unavailable_reason: unavailable.reason || ''
    });
    return {
      roomCandidatesCount: candidateList.length - beforeDomCount,
      roomCandidatesBefore: beforeDomCount,
      roomCandidatesAfter: candidateList.length,
      timeoutMs,
      timedOut: false,
      bookingUnavailable: Boolean(unavailable.detected),
      bookingUnavailableReason: unavailable.reason || ''
    };
  } catch (error) {
    const timedOut = isEdgeDomExtractTimeoutError(error);
    domPhase.error(error, {
      dom_extract_mode: domExtractMode,
      dom_extract_api_complete: Boolean(apiCaptureComplete),
      dom_extract_timeout_ms: timeoutMs,
      room_candidates_before: beforeDomCount,
      room_candidates_after: candidateList.length,
      dom_extract_timed_out: timedOut
    });
    if (isAbortLikeError(error)) {
      throw error;
    }
    writeEdgeDebugArtifact(`${debugHotelId}-dom-error.json`, {
      message: error && error.message ? error.message : String(error || ''),
      stack: error && error.stack ? error.stack : '',
      timeoutMs,
      timedOut
    });
    return {
      roomCandidatesCount: 0,
      roomCandidatesBefore: beforeDomCount,
      roomCandidatesAfter: candidateList.length,
      timeoutMs,
      timedOut,
      error: error && error.message ? error.message : String(error || '')
    };
  }
}

module.exports = {
  verifySalePlanRows,
  collectRoomCandidatesFromDomPayload,
  createNoopPerf,
  detectBookingUnavailableFromDomPayload,
  extractEdgeDomRoomCandidates,
  getEdgeDomExtractTimeoutMs
};
