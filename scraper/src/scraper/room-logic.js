const {
  isRestrictedPostConfirmationFreeCancellation,
  normalizeText,
  pickFirst,
  toNumber,
  extractFirstMatch
} = require('../utils');
const {
  deriveRoomTypeFromFallbackSignals,
  deriveRoomTypeFromStructuredBed,
  getThreePersonBedding,
  hasConflictingBedWidths
} = require('./room-type-rules');

function buildRoomDedupeKey(room) {
  const plan = room.sale_plan || {};
  const match = room.match_details || {};
  const explicitIdentity = plan.saleRoomId && plan.physicalRoomId;
  // A physical room or cancellation category alone is never a rate-plan identity.
  return JSON.stringify([
    explicitIdentity
      ? [plan.physicalRoomId, plan.saleRoomId, plan.rateKey || '']
      : [room.source || '', room.original_title || room.title, room.raw || room.text || ''],
    Number(room.occupancy) || 0,
    room.cancelPolicy || '',
    room.windowStatus || '',
    plan.breakfast || '',
    plan.payment || '',
    plan.cancellation || null,
    match.status || 'unknown',
    match.partition || '',
    room.price_details?.basis || 'legacy_display',
    room.price_details?.currency || '',
    room.price_details?.conditions || [],
    room.query_context
      ? [
          room.query_context.check_in,
          room.query_context.check_out,
          room.query_context.adults,
          room.query_context.rooms,
          room.query_context.children,
          room.query_context.url
        ]
      : null
  ]);
}

function classifyCancelPolicy(cancelPolicy) {
  const text = normalizeText(String(cancelPolicy || ''));
  if (
    /不可取消|不可(随时)?取消|不支持取消|确认(后)?不(可|能)取消|一经确认.*不可(改|退)|预订(后)?不(可|能)(改|退)/.test(
      text
    )
  )
    return 'non_cancellable';
  if (isRestrictedPostConfirmationFreeCancellation(text)) return 'partial_cancellable';
  if (/可免费取消|可(随时)?取消|免费取消|允许取消/.test(text)) return 'free_cancellable';
  if (/部分取消|有条件取消|限时取消|变更/.test(text)) return 'partial_cancellable';
  return 'unknown';
}

function shouldCollectRoomByCancelPolicy(cancelPolicy) {
  const cancelType = classifyCancelPolicy(cancelPolicy);
  return cancelType !== 'non_cancellable' && cancelType !== 'partial_cancellable';
}

function reviewPriority(room) {
  if (room?.bed_conflict || room?.dom_verification?.status === 'conflict') return 2;
  return room?.dom_verification?.requires_occupancy_review ? 1 : 0;
}

function mergeRoomCandidates(roomBlocks) {
  const grouped = new Map();
  for (const room of roomBlocks) {
    const key = buildRoomDedupeKey(room);
    const existing = grouped.get(key);
    const incomingPrice = toNumber(room.price);
    const existingPrice = toNumber(existing && existing.price);
    const sameQuote = existing && incomingPrice === existingPrice;
    const existingReview = reviewPriority(existing);
    const resolvesSameQuote =
      sameQuote &&
      !existingReview &&
      Number(room.occupancy) === 3 &&
      threePersonPlanStatus(existing) === 'unresolved' &&
      threePersonPlanStatus(room) !== 'unresolved';
    if (
      !existing ||
      (sameQuote && reviewPriority(room) > existingReview) ||
      resolvesSameQuote ||
      (incomingPrice > 0 &&
        (existingPrice === null || existingPrice <= 0 || incomingPrice < existingPrice))
    ) {
      // Choose one complete observation. Never attach a higher-price plan's raw,
      // breakfast, total or cancellation deadline to a lower-price observation.
      grouped.set(key, {
        ...room,
        prices: incomingPrice > 0 ? [incomingPrice] : [],
        cancelPolicyType: classifyCancelPolicy(room.cancelPolicy)
      });
    }
  }

  return [...grouped.values()];
}

function extractBedSummary(room) {
  const raw = normalizeText(room && room.raw);
  return pickFirst(
    extractFirstMatch(raw, /"bedInfo"\s*:\s*\{[^{}]{0,200}?"title"\s*:\s*"([^"]{2,40})"/),
    extractFirstMatch(raw, /"cpxBedInfo"\s*:\s*\{[^{}]{0,200}?"title"\s*:\s*"([^"]{2,40})"/),
    extractFirstMatch(raw, /床型[^\u4e00-\u9fa5A-Za-z0-9（）()]*([^"',}{]{4,80})/),
    extractFirstMatch(
      raw,
      /(\d张(?:\d+(?:\.\d+)?米)?(?:上下铺|双人床|大床|特大床|单人床|小床|沙发床)(?:\d+(?:\.\d+)?米)?[^"',}{]{0,40})/
    ),
    extractFirstMatch(
      raw,
      /((?:上下铺|双人床|大床|特大床|单人床|小床|沙发床)(?:\d+(?:\.\d+)?米)?[^"',}{]{0,40})/
    )
  );
}

function getRoomBedTraits(room) {
  const title = normalizeText(room?.title);
  const text = normalizeText(room?.text || room?.raw);
  let physical;
  if (text.startsWith('{')) {
    try {
      const data = JSON.parse(text);
      physical = data.physicalRoom || data;
    } catch {
      // A truncated JSON snippet is only a fallback for the display classification.
    }
  }
  const bedTitles = [physical?.bedInfo?.title, physical?.cpxBedInfo?.title, room?.bed_summary]
    .map(normalizeText)
    .filter(Boolean);
  // Generic API labels such as "双床" may be refined by a layout on the same card.
  const bedTitle =
    bedTitles.find(
      (value) => /上下铺|高低床|双层床/.test(value) || getThreePersonBedding(value) !== 'unknown'
    ) || bedTitles[0];
  const bedCount = toNumber(physical?.houseTypeInfo?.bedCount);
  const structuredType = bedTitle && deriveRoomTypeFromStructuredBed({ title, bedTitle, bedCount });
  const fallback = structuredType ? '' : normalizeText(extractBedSummary(room));
  const evidence = bedTitle || (!text.startsWith('{') && fallback);
  return {
    standard_title:
      structuredType ||
      deriveRoomTypeFromFallbackSignals({ title, bedText: `${title} ${fallback}` }),
    three_person_bedding: bedTitles.some(hasConflictingBedWidths)
      ? 'unknown'
      : evidence
        ? getThreePersonBedding(evidence)
        : room?.three_person_bedding || 'unknown'
  };
}

function deriveStandardRoomType(room) {
  return getRoomBedTraits(room).standard_title;
}

function normalizeRoomCandidate(candidate) {
  if (!candidate) {
    return candidate;
  }

  return {
    ...candidate,
    ...getRoomBedTraits(candidate),
    original_title: candidate.original_title || candidate.title
  };
}

function reconcileCardBedding(room, bedSummary) {
  if (room.bed_conflict) return { conflict: true, candidate: null };
  if (hasConflictingBedWidths(bedSummary)) {
    return {
      conflict: false,
      candidate: normalizeRoomCandidate({ ...room, bed_summary: bedSummary })
    };
  }
  if (hasConflictingBedWidths(room.bed_summary)) return { conflict: false, candidate: null };
  const observed = getThreePersonBedding(bedSummary);
  if (observed === 'unknown') return { conflict: false, candidate: null };
  const current = room.three_person_bedding ?? getRoomBedTraits(room).three_person_bedding;
  if (current !== 'unknown') {
    const observedType = deriveRoomTypeFromStructuredBed({
      title: room.title,
      bedTitle: bedSummary,
      bedCount: null
    });
    const conflict =
      observed !== current ||
      Boolean(observedType && room.standard_title && observedType !== room.standard_title);
    return { conflict, candidate: null };
  }
  return {
    conflict: false,
    candidate: normalizeRoomCandidate({ ...room, bed_summary: bedSummary })
  };
}

function isPersistableRoomCandidate(room) {
  return Boolean(normalizeText(room && room.standard_title));
}

function isThreePersonEquivalentRoom(room) {
  const title = normalizeText((room && room.standard_title) || (room && room.title));
  const raw = normalizeText(room && room.raw);
  return (
    /三人房|三床房|家庭房|套房/.test(title) ||
    (/家庭房/.test(title) && /特大床|大床/.test(raw) && /单人床|小床|沙发床/.test(raw)) ||
    (/特大床|大床/.test(raw) && /单人床|小床|沙发床/.test(raw))
  );
}

function normalizeTemplateRoomType(template = {}) {
  const rawRoomType = normalizeText(template.room_type || template.roomType);
  if (!rawRoomType) {
    return '';
  }

  return deriveStandardRoomType({ title: rawRoomType }) || rawRoomType;
}

function doesRoomTypeStrictlyMatch(room, template = {}) {
  const desiredRoomType = normalizeTemplateRoomType(template);
  if (!desiredRoomType) {
    return true;
  }

  const roomTitle = normalizeText(room.standard_title || room.title);
  if (roomTitle === desiredRoomType || roomTitle.includes(desiredRoomType)) {
    return true;
  }

  return /三人房/.test(desiredRoomType) && isThreePersonEquivalentRoom(room);
}

function rankRoomTypeMatch(room, template) {
  const roomType = normalizeTemplateRoomType(template);
  if (!roomType) {
    return 0;
  }

  const roomTitle = normalizeText(room.standard_title || room.title);
  if (roomTitle.includes(roomType)) {
    return 8;
  }

  if (/三人房/.test(roomType) && isThreePersonEquivalentRoom(room)) {
    return 8;
  }

  return 0;
}

function getTemplateRoomCount(template, fallback = null) {
  const value = pickFirst(
    toNumber(template && template.room_count),
    toNumber(template && template.roomCount),
    toNumber(template && template.occupancy),
    fallback
  );

  return Number(value) > 0 ? Number(value) : fallback;
}

function rankRoomMatch(room, template) {
  let score = 0;
  const desiredOccupancy = getTemplateRoomCount(template, null);
  score += rankRoomTypeMatch(room, template);
  if (desiredOccupancy && room.occupancy && Number(room.occupancy) === desiredOccupancy) {
    score += 12;
  }
  if (desiredOccupancy && room.occupancy && Number(room.occupancy) < desiredOccupancy) {
    score -= 8;
  }
  if (room.price !== null) {
    score += 4;
  }
  if (room.price_locked) {
    score += 1;
  }
  if (room.price !== null && !room.price_locked) {
    score += 6;
  }
  if (
    !normalizeText(template.room_type) &&
    room.occupancy &&
    Number(room.occupancy) === desiredOccupancy
  ) {
    score += 3;
  }
  if (
    desiredOccupancy >= 3 &&
    /三人房|家庭房|套房/.test(normalizeText(room.standard_title || room.title))
  ) {
    score += 4;
  }
  if (
    desiredOccupancy >= 3 &&
    /家庭房/.test(normalizeText(room.standard_title || room.title)) &&
    /特大床|大床/.test(normalizeText(room.raw)) &&
    /单人床|小床|沙发床/.test(normalizeText(room.raw))
  ) {
    score += 2;
  }
  if (/双床|大床|家庭|三床/.test(normalizeText(room.standard_title || room.title))) {
    score += 1;
  }
  return score;
}

function selectBestRoom(roomBlocks, template, options = {}) {
  const rooms = (Array.isArray(roomBlocks) ? roomBlocks : []).filter(isEligibleMatchEvidence);
  if (rooms.length === 0) {
    return null;
  }
  const desiredOccupancy = getTemplateRoomCount(template, null);
  const candidateRooms = desiredOccupancy
    ? rooms.filter(
        (room) =>
          isEffectivelyWindowed(room.windowStatus) &&
          isAllowedOccupancy(room, desiredOccupancy, options)
      )
    : rooms.filter((room) => isEffectivelyWindowed(room.windowStatus));
  const roomTypeMatchedCandidates = candidateRooms.filter((room) =>
    doesRoomTypeStrictlyMatch(room, template)
  );

  if (roomTypeMatchedCandidates.length === 0) {
    return null;
  }

  return roomTypeMatchedCandidates
    .map((room) => ({ room, score: rankRoomMatch(room, template) }))
    .sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }
      const leftPrice = getComparableRoomPrice(left.room);
      const rightPrice = getComparableRoomPrice(right.room);
      return leftPrice - rightPrice;
    })[0].room;
}

function isEffectivelyWindowed(windowStatus) {
  if (!windowStatus) return true;
  const s = normalizeText(windowStatus);
  if (/无窗|部分有窗|封闭窗|走廊|过道|内窗|天窗朝内|窗外.*(?:墙体|遮挡)/.test(s)) {
    return false;
  }
  return true;
}

function isThreePersonBeddingEligible(room) {
  return (
    (room?.three_person_bedding ?? getRoomBedTraits(room).three_person_bedding) === 'supported'
  );
}

function threePersonPlanStatus(room, options = {}) {
  if (room?.occupancy_source === 'conflict') return 'unresolved';
  if (room?.bed_conflict) return 'unresolved';
  const occupancy = Number(room?.occupancy);
  const bedding = room?.three_person_bedding ?? getRoomBedTraits(room).three_person_bedding;
  const allowFour = Boolean(options.includeFourPersonRoomsForThreePersonTemplate);
  const eligibleStatus = room?.dom_verification?.requires_occupancy_review
    ? 'unresolved'
    : 'eligible';
  const declared = ['sale', 'sub', 'dom'].includes(room?.occupancy_source);
  if (declared && occupancy > 0) {
    if (occupancy === 4) return allowFour ? eligibleStatus : 'excluded';
    if (occupancy !== 3 || room.occupancy_exclusions?.includes(3)) return 'excluded';
    if (bedding === 'supported') return eligibleStatus;
    if (bedding === 'unsupported') return 'excluded';
    return 'unresolved';
  }
  return !allowFour && (bedding === 'unsupported' || room?.occupancy_exclusions?.includes(3))
    ? 'excluded'
    : 'unresolved';
}

function isAllowedOccupancy(room, desiredOccupancy, options = {}) {
  const occupancy = Number(room && room.occupancy) || 0;
  if (desiredOccupancy === 3) return threePersonPlanStatus(room, options) === 'eligible';
  if (occupancy < desiredOccupancy) {
    return false;
  }
  if (desiredOccupancy > 0 && occupancy === desiredOccupancy) {
    return true;
  }
  if (
    desiredOccupancy === 1 &&
    occupancy === 2 &&
    normalizeText(room && room.standard_title) === '大床房'
  ) {
    return true;
  }
  return false;
}

const REJECT_REASON_TEXT = {
  bed_conflict: '房卡与接口的床位证据冲突。',
  three_person_bedding: '床位组合不符合三人要求。',
  three_person_bedding_unknown: '缺少可核实的三人床位组合。',
  partial_match: '页面或接口标记为部分匹配，不能作为完全符合查询的方案。',
  dom_conflict: '方案的接口与可见页面证据冲突，待人工复核。',
  ambiguous_occupancy: '无法唯一对应房卡报价与售卖方案，三人资格待核对。',
  missing_standard_room_type: '房型名称无法标准化，无法匹配模板房型规则。',
  price_missing_or_locked: '价格缺失或需要登录/解锁后才显示价格。',
  no_effective_window: '房型窗户信息不符合当前筛选规则。',
  occupancy_mismatch: '入住人数不匹配。',
  room_type_mismatch: '标准房型与模板指定房型不一致。',
  cancel_policy_excluded: '取消规则不符合写入规则。',
  duplicate_room: '与已保留候选房型重复。',
  score_below_threshold: '房型匹配分数低于当前规则。'
};

function isEligibleMatchEvidence(room) {
  return (
    !room.bed_conflict &&
    room.match_details?.status !== 'partial' &&
    room.dom_verification?.evidence?.matchStatus !== 'partial' &&
    room.match_details?.partition !== 'compensatedRooms.roomList' &&
    room.dom_verification?.status !== 'conflict'
  );
}

function getComparableRoomPrice(room) {
  return room.price_details?.basis === 'display_unknown'
    ? Number.MAX_SAFE_INTEGER
    : (room.price ?? Number.MAX_SAFE_INTEGER);
}

function createRoomEvaluation(room, template, options, seen) {
  const desiredOccupancy = getTemplateRoomCount(template, 1);
  const score = rankRoomMatch(room, template);
  const base = {
    room,
    score,
    action: 'selected',
    reason: '符合模板人数、价格、取消规则和房型筛选规则。',
    reasonCode: 'selected',
    evidenceFields: ['standard_title', 'price', 'occupancy', 'cancelPolicy', 'windowStatus']
  };

  const reject = (reasonCode, action = 'rejected', evidenceFields = base.evidenceFields) => ({
    ...base,
    action,
    reason: REJECT_REASON_TEXT[reasonCode] || reasonCode,
    reasonCode,
    evidenceFields
  });

  if (room.bed_conflict) return reject('bed_conflict', 'rejected', ['bed_summary', 'bed_conflict']);
  if (room.dom_verification?.status === 'conflict') {
    return reject('dom_conflict', 'rejected', ['dom_verification']);
  }
  if (!isEligibleMatchEvidence(room)) {
    return reject('partial_match', 'rejected', ['match_details']);
  }

  if (!normalizeText(room.standard_title)) {
    return reject('missing_standard_room_type', 'rejected', ['title', 'standard_title']);
  }
  if (room.price === null || room.price_locked) {
    return reject('price_missing_or_locked', 'rejected', ['price', 'price_locked']);
  }
  if (!isEffectivelyWindowed(room.windowStatus)) {
    return reject('no_effective_window', 'rejected', ['windowStatus']);
  }
  if (!isAllowedOccupancy(room, desiredOccupancy, options)) {
    if (
      desiredOccupancy === 3 &&
      room.dom_verification?.requires_occupancy_review &&
      threePersonPlanStatus(room, options) === 'unresolved'
    ) {
      return reject('ambiguous_occupancy', 'rejected', ['dom_verification', 'occupancy']);
    }
    if (
      desiredOccupancy === 3 &&
      Number(room.occupancy) === 3 &&
      !isThreePersonBeddingEligible(room)
    ) {
      const code =
        room.three_person_bedding === 'unsupported'
          ? 'three_person_bedding'
          : 'three_person_bedding_unknown';
      return reject(code, 'rejected', ['three_person_bedding', 'occupancy']);
    }
    return reject('occupancy_mismatch', 'rejected', ['occupancy', 'room_count']);
  }
  if (!doesRoomTypeStrictlyMatch(room, template)) {
    return reject('room_type_mismatch', 'rejected', ['standard_title', 'room_type']);
  }
  if (!shouldCollectRoomByCancelPolicy(room.cancelPolicy)) {
    return reject('cancel_policy_excluded', 'rejected', ['cancelPolicy']);
  }

  const dedupeKey = buildRoomDedupeKey(room);
  if (seen.has(dedupeKey)) {
    return reject('duplicate_room', 'deduped');
  }
  seen.add(dedupeKey);

  if (score < 0) {
    return reject('score_below_threshold', 'rejected', ['standard_title', 'occupancy', 'price']);
  }

  return base;
}

function buildRoomSelectionDiagnostics(roomBlocks, template, options = {}) {
  const seen = new Set();
  const evaluations = (Array.isArray(roomBlocks) ? roomBlocks : []).map((room) =>
    createRoomEvaluation(room, template, options, seen)
  );
  const selectedEvaluations = evaluations
    .filter((item) => item.action === 'selected')
    .filter((item) => item.score >= 0)
    .sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }
      const leftPrice = getComparableRoomPrice(left.room);
      const rightPrice = getComparableRoomPrice(right.room);
      return leftPrice - rightPrice;
    });

  return {
    eligibleRooms: selectedEvaluations.map((item) => item.room),
    evaluations,
    selectionLogs: evaluations.map((item) => ({
      action: item.action,
      score: item.score,
      reason: item.reason,
      reasonCode: item.reasonCode,
      evidenceFields: item.evidenceFields
    }))
  };
}

function selectMatchingRooms(roomBlocks, template, options = {}) {
  return buildRoomSelectionDiagnostics(roomBlocks, template, options).eligibleRooms;
}

module.exports = {
  buildRoomDedupeKey,
  buildRoomSelectionDiagnostics,
  classifyCancelPolicy,
  deriveStandardRoomType,
  doesRoomTypeStrictlyMatch,
  isAllowedOccupancy,
  isThreePersonBeddingEligible,
  threePersonPlanStatus,
  mergeRoomCandidates,
  normalizeRoomCandidate,
  reconcileCardBedding,
  isPersistableRoomCandidate,
  rankRoomMatch,
  selectBestRoom,
  selectMatchingRooms
};
