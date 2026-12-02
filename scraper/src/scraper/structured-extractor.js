const {
  normalizeText,
  pickFirst,
  toNumber,
  extractFirstMatch,
  differenceInDays
} = require('../utils');
const {
  buildMobileUrl,
  parseHotelIdFromUrl,
  buildUrlOverridesFromTemplate
} = require('../ctrip-url');
const { normalizeRoomCandidate, mergeRoomCandidates } = require('./room-logic');
const { readOccupancyClaims } = require('./occupancy-claims');
const {
  inferOccupancy,
  extractRelevantPricesFromSnippet,
  extractExcludedPricesFromSnippet,
  extractEmbeddedObject
} = require('./html-parser');

function deepClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

const ROOM_DEBUG_OMIT_KEYS = new Set([
  // Mapping keys and tokens are not needed in persisted raw plan evidence.
  'roomToken',
  'skey',
  'faciltityInfo',
  'facilityInfo',
  'physicalFacilityList',
  'wifiInfo'
]);

// Correlate successive observations within one navigation without serializing
// the site's mapping key in a room or rate plan.
const mappedReferences = new WeakMap();
function roomMappingKey(physicalKey, saleKey) {
  return JSON.stringify([String(physicalKey), String(saleKey)]);
}
function getMappedReference(room) {
  return mappedReferences.get(room.sale_plan);
}

function stripRoomDebugPayload(value) {
  if (Array.isArray(value)) {
    return value.map((item) => stripRoomDebugPayload(item));
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  const sanitized = {};
  for (const [key, childValue] of Object.entries(value)) {
    if (ROOM_DEBUG_OMIT_KEYS.has(key)) {
      continue;
    }
    sanitized[key] = stripRoomDebugPayload(childValue);
  }
  return sanitized;
}

function formatCompactDate(value) {
  return normalizeText(value).replace(/-/g, '');
}

function unwrapPriceValue(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    return toNumber(value);
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['content', 'amount', 'value', 'price', 'number', 'display', 'total']) {
      const nested = value[key];
      if (nested !== null && nested !== undefined) {
        const result = unwrapPriceValue(nested);
        if (result !== null) return result;
      }
    }
  }
  return null;
}

function readRecordClaims(record) {
  const tags = [record?.tagInfoList, record?.tags].filter(Array.isArray).flat();
  return readOccupancyClaims(
    tags.flatMap((tag) => [tag?.tagTitle, tag?.title, tag?.name, tag?.text, tag?.content])
  );
}

function extractStructuredRecordOccupancy(record, claims = readRecordClaims(record)) {
  if (!record || typeof record !== 'object') {
    return null;
  }

  return pickFirst(
    record.guestCountInfo && toNumber(record.guestCountInfo.guestCount),
    toNumber(record.guestCount),
    toNumber(record.guestNum),
    toNumber(record.occupancy),
    claims.allowed.length === 1 ? claims.allowed[0] : null,
    toNumber(record.person),
    toNumber(record.adultCount),
    toNumber(record.capacity),
    toNumber(record.maxPerson)
  );
}

// A physical-room capacity or a title estimate is not a promise for this rate.
function readRoomOccupancy(sale, sub, physical, title, snippet) {
  const saleClaims = readRecordClaims(sale);
  const subClaims = readRecordClaims(sub);
  const saleCount = extractStructuredRecordOccupancy(sale, saleClaims);
  const subCount = extractStructuredRecordOccupancy(sub, subClaims);
  const allowed = new Set(
    [saleCount, subCount, ...saleClaims.allowed, ...subClaims.allowed].filter((n) => n > 0)
  );
  const denied = [...new Set([...saleClaims.denied, ...subClaims.denied])];
  if (allowed.size > 1 || denied.some((n) => allowed.has(n))) {
    return { occupancy: null, occupancy_source: 'conflict' };
  }
  const physicalCount = extractStructuredRecordOccupancy(physical);
  return {
    occupancy: saleCount || subCount || physicalCount || inferOccupancy(title, snippet),
    occupancy_source: saleCount
      ? 'sale'
      : subCount
        ? 'sub'
        : physicalCount
          ? 'physical'
          : 'inferred',
    ...(denied.length ? { occupancy_exclusions: denied } : {})
  };
}

function extractPriceEvidence(record = {}) {
  const positive = (value) => {
    const n = unwrapPriceValue(value);
    return n > 0 ? n : null;
  };
  const choose = (fields) => {
    for (const [source, value] of fields) {
      const amount = positive(value);
      if (amount !== null) return { amount, source };
    }
    return { amount: null, source: '' };
  };
  // Field precedence expresses meaning, not numerical order. Totals and discounts
  // cannot participate in a minimum over displayed nightly prices.
  const current = choose([
    ['averagePrice', record.averagePrice],
    ['priceInfo.averagePrice', record.priceInfo?.averagePrice],
    ['displayPrice', record.displayPrice],
    ['priceInfo.displayPrice', record.priceInfo?.displayPrice],
    ['priceInfo.price', record.priceInfo?.price],
    ['price', record.price],
    ['subRoomInfo.displayPrice', record.subRoomInfo?.displayPrice]
  ]);
  const total = choose([
    ['totalPriceInfo.total', record.totalPriceInfo?.total],
    ['priceInfo.totalPrice', record.priceInfo?.totalPrice],
    ['priceDetail.totalPrice', record.priceDetail?.totalPrice],
    ['subRoomInfo.totalPrice', record.subRoomInfo?.totalPrice],
    ['totalPrice', record.totalPrice]
  ]);
  const original = choose([
    ['originalPrice', record.originalPrice],
    ['priceInfo.originalPrice', record.priceInfo?.originalPrice]
  ]);
  const conditions = (Array.isArray(record.tagInfoList) ? record.tagInfoList : [])
    .map((tag) => normalizeText(pickFirst(tag.tagTitle, tag.title, tag.text, tag.content)))
    .filter((text) => /会员|贵宾|专享|优惠|折扣|券|钻石价/.test(text));
  return {
    current: current.amount,
    current_source: current.source,
    basis: /averagePrice/.test(current.source) ? 'nightly_average' : 'display_unknown',
    original: original.amount,
    original_source: original.source,
    explicit_total: total.amount,
    total_source: total.source,
    settlement_verified: false,
    currency: normalizeText(record.currency || record.priceInfo?.currency),
    qualification_context: 'current_session_unverified',
    conditions
  };
}

function extractPlanEvidence(physicalRoom = {}, saleRoom = {}, subRoom = {}) {
  return {
    physicalRoomId: String(
      pickFirst(physicalRoom.id, physicalRoom.physicalRoomId, saleRoom.physicalRoomId) ?? ''
    ),
    saleRoomId: String(pickFirst(saleRoom.saleRoomId, saleRoom.id, subRoom.sRoomId) ?? ''),
    rateKey: /^\d+$/.test(String(subRoom.skey || '')) ? String(subRoom.skey) : '',
    breakfast: normalizeText(saleRoom.mealInfo?.title || saleRoom.breakfast),
    payment: normalizeText(
      saleRoom.payInfo?.title || saleRoom.paymentInfo?.title || saleRoom.payment
    ),
    cancellation: saleRoom.cancelInfo || null
  };
}

function extractMatchEvidence(record, partition = '') {
  const flag = record?.is_notsatisfied;
  const status =
    flag === true || flag === 'T' ? 'partial' : flag === false || flag === 'F' ? 'full' : 'unknown';
  return {
    status,
    partition,
    source:
      flag === undefined
        ? partition
          ? 'api_partition_unverified'
          : 'unknown'
        : 'api_is_notsatisfied_unverified',
    reason_code: record?.notsatisfied_type ?? null,
    reason: normalizeText(record?.notsatisfiedReason || record?.notSatisfiedReason),
    // Preserve the observed code without inventing its meaning.
    mapping_verified: false
  };
}

function collectVisiblePhysicalRoomIds(record) {
  const ids = new Set();
  const groups = [];

  if (Array.isArray(record && record.roomList)) {
    groups.push(...record.roomList);
  }
  if (record && record.compensatedRooms && Array.isArray(record.compensatedRooms.roomList)) {
    groups.push(...record.compensatedRooms.roomList);
  }

  for (const group of groups) {
    const physicalRoomId = normalizeText(
      String(pickFirst(group && group.key, group && group.physicalRoomId, group && group.id, ''))
    );
    if (physicalRoomId) {
      ids.add(physicalRoomId);
    }
  }

  return ids;
}

function hasVisibleTagSignals(tags) {
  return (
    Array.isArray(tags) &&
    tags.some((tag) =>
      Boolean(
        normalizeText(
          pickFirst(
            tag && tag.tagTitle,
            tag && tag.title,
            tag && tag.name,
            tag && tag.text,
            tag && tag.content
          )
        )
      )
    )
  );
}

function isExplicitlyHiddenSaleRoom(saleRoom) {
  if (!saleRoom || typeof saleRoom !== 'object') {
    return true;
  }

  if (
    saleRoom.visible === false ||
    saleRoom.isVisible === false ||
    saleRoom.isShow === false ||
    saleRoom.showSaleRoom === false ||
    saleRoom.display === false ||
    saleRoom.hidden === true
  ) {
    return true;
  }

  const snippet = normalizeText(JSON.stringify(saleRoom));
  return /已售完|满房|不可订|暂不可预订|已下架|不可售/.test(snippet);
}

function isFoldedRoomRecord(record) {
  if (!record || typeof record !== 'object') {
    return false;
  }

  return (
    record.isFoldStatus === true ||
    record.isFold === true ||
    record.isFold === 1 ||
    record.foldStatus === true ||
    record.foldStatus === 1
  );
}

function isFullRoomSaleRecord(record) {
  if (!record || typeof record !== 'object') {
    return false;
  }

  const bookingStatusInfo = record.bookingStatusInfo || {};
  const reserveInfo = record.reserveInfo || {};
  const remainRoomQuantity = toNumber(bookingStatusInfo.remainRoomQuantity);

  return (
    bookingStatusInfo.isFullRoom === true ||
    reserveInfo.isFullRoom === true ||
    remainRoomQuantity === 0
  );
}

function isMappedPriceLocked(saleRoom, snippet) {
  return Boolean(saleRoom?.bookingStatusInfo?.isHidePrice || /登录看低价|解锁优惠/.test(snippet));
}

function hasFallbackVisibilityEvidence(physicalRoom, saleRoom, visiblePhysicalRoomIds) {
  const physicalRoomId = normalizeText(
    String(
      pickFirst(
        physicalRoom && (physicalRoom.id || physicalRoom.physicalRoomId || physicalRoom.roomId),
        saleRoom && (saleRoom.physicalRoomId || saleRoom.physicRoomId || saleRoom.roomId),
        ''
      )
    )
  );

  if (physicalRoomId && visiblePhysicalRoomIds.has(physicalRoomId)) {
    return true;
  }

  if (saleRoom && saleRoom.bookingStatusInfo) {
    const remainRoomQuantity = toNumber(saleRoom.bookingStatusInfo.remainRoomQuantity);
    if (
      saleRoom.bookingStatusInfo.isBooking === true ||
      saleRoom.bookingStatusInfo.isHidePrice === true ||
      (remainRoomQuantity !== null && remainRoomQuantity > 0)
    ) {
      return true;
    }
  }

  return (
    extractStructuredRecordOccupancy(saleRoom) !== null ||
    hasVisibleTagSignals(saleRoom && saleRoom.tagInfoList) ||
    hasVisibleTagSignals(saleRoom && saleRoom.saleRoomCategoryList) ||
    hasVisibleTagSignals(physicalRoom && physicalRoom.physicalFacilityList)
  );
}

function buildCandidateFromRoomMapping(physicalRoom, saleRoom, subRoom, source, partition = '') {
  if (isFoldedRoomRecord(subRoom)) {
    return null;
  }
  if (isFullRoomSaleRecord(saleRoom)) {
    return null;
  }

  const title = normalizeText(
    pickFirst(
      physicalRoom && physicalRoom.name,
      physicalRoom && physicalRoom.roomName,
      saleRoom && saleRoom.name,
      saleRoom && saleRoom.roomName,
      saleRoom && saleRoom.displayName,
      saleRoom && saleRoom.title
    )
  );
  const rawRecord = {
    physicalRoom,
    saleRoom,
    subRoom
  };
  const snippet = normalizeText(JSON.stringify(stripRoomDebugPayload(rawRecord)));
  const salePrice = extractPriceEvidence(saleRoom || {});
  const subPrice = extractPriceEvidence(subRoom || {});
  const priceEvidence = salePrice.current !== null ? salePrice : subPrice;
  const totalEvidence = salePrice.explicit_total !== null ? salePrice : subPrice;
  const effectivePrices = priceEvidence.current !== null ? [priceEvidence.current] : [];
  const isPriceLocked = isMappedPriceLocked(saleRoom, snippet);
  const hasRoomIdentity =
    Boolean(title) &&
    Boolean(
      (physicalRoom && (physicalRoom.id || physicalRoom.physicalRoomId || physicalRoom.roomId)) ||
      (saleRoom &&
        (saleRoom.id || saleRoom.roomId || saleRoom.physicalRoomId || saleRoom.roomCode)) ||
      (subRoom && (subRoom.key || subRoom.sRoomId || subRoom.skey || subRoom.roomToken))
    );

  if (
    !hasRoomIdentity ||
    (!isPriceLocked && effectivePrices.length === 0 && totalEvidence.explicit_total === null)
  ) {
    return null;
  }

  const cancelInfo = saleRoom && saleRoom.cancelInfo ? saleRoom.cancelInfo : null;
  const cancelPolicy = cancelInfo && cancelInfo.title ? normalizeText(cancelInfo.title) : '';
  const windowInfo = physicalRoom && physicalRoom.windowInfo ? physicalRoom.windowInfo : null;
  const windowStatus = windowInfo && windowInfo.title ? normalizeText(windowInfo.title) : '';
  const totalPrice = totalEvidence.explicit_total;

  return normalizeRoomCandidate({
    title,
    text: snippet,
    ...readRoomOccupancy(saleRoom, subRoom, physicalRoom, title, snippet),
    prices: effectivePrices,
    price: effectivePrices.length > 0 ? effectivePrices[0] : null,
    total_price: totalPrice,
    price_details: {
      ...priceEvidence,
      explicit_total: totalPrice,
      total_source: totalEvidence.total_source
    },
    sale_plan: extractPlanEvidence(physicalRoom || {}, saleRoom || {}, subRoom || {}),
    match_details: extractMatchEvidence(saleRoom, partition),
    area: pickFirst(
      physicalRoom && physicalRoom.area,
      physicalRoom && physicalRoom.roomArea,
      saleRoom && saleRoom.area,
      saleRoom && saleRoom.roomArea,
      extractFirstMatch(snippet, /(\d+(?:\.\d+)?)\s*(?:平米|㎡)/)
    ),
    price_locked: effectivePrices.length === 0 && isPriceLocked,
    cancelPolicy,
    windowStatus,
    raw: snippet,
    source
  });
}

function collectCandidatesFromRoomMapping(record, source = 'api-json') {
  if (!record || !record.saleRoomMap || !record.physicRoomMap) {
    return [];
  }

  const candidates = [];
  const groups = [];
  const referencedSaleRoomKeys = new Set();
  const visiblePhysicalRoomIds = collectVisiblePhysicalRoomIds(record);
  if (Array.isArray(record.roomList)) {
    groups.push(...record.roomList.map((group) => ({ group, partition: 'roomList' })));
  }
  if (record.compensatedRooms && Array.isArray(record.compensatedRooms.roomList)) {
    groups.push(
      ...record.compensatedRooms.roomList.map((group) => ({
        group,
        partition: 'compensatedRooms.roomList'
      }))
    );
  }

  for (const { group, partition } of groups) {
    const physicalRoomId = String(
      group && pickFirst(group.key, group.physicalRoomId, group.id, '')
    );
    const physicalRoom =
      record.physicRoomMap[physicalRoomId] ||
      record.physicRoomMap[toNumber(physicalRoomId)] ||
      null;
    const subRoomList = Array.isArray(group && group.subRoomList) ? group.subRoomList : [];

    for (const subRoom of subRoomList) {
      const saleRoomKey = pickFirst(
        subRoom && subRoom.skey,
        subRoom && subRoom.key,
        subRoom && subRoom.roomToken
      );
      if (saleRoomKey) {
        referencedSaleRoomKeys.add(String(saleRoomKey));
      }
      const saleRoom = record.saleRoomMap[saleRoomKey] || null;
      const candidate = buildCandidateFromRoomMapping(
        physicalRoom,
        saleRoom,
        subRoom,
        source,
        partition
      );
      if (candidate) {
        mappedReferences.set(candidate.sale_plan, roomMappingKey(physicalRoomId, saleRoomKey));
        candidates.push(candidate);
      }
    }
  }

  for (const [saleRoomKey, saleRoom] of Object.entries(record.saleRoomMap || {})) {
    if (!saleRoom || referencedSaleRoomKeys.has(saleRoomKey)) {
      continue;
    }

    const physicalRoomId = String(
      pickFirst(saleRoom.physicalRoomId, saleRoom.physicRoomId, saleRoom.roomId, '')
    );
    if (!physicalRoomId) {
      continue;
    }

    const physicalRoom =
      record.physicRoomMap[physicalRoomId] ||
      record.physicRoomMap[toNumber(physicalRoomId)] ||
      null;
    if (!physicalRoom) {
      continue;
    }
    if (
      isExplicitlyHiddenSaleRoom(saleRoom) ||
      !hasFallbackVisibilityEvidence(physicalRoom, saleRoom, visiblePhysicalRoomIds)
    ) {
      continue;
    }

    const syntheticSubRoom = {
      key: physicalRoomId,
      skey: saleRoomKey,
      sRoomId: pickFirst(saleRoom.id, saleRoom.saleRoomId, saleRoom.sRoomId),
      roomToken: pickFirst(saleRoom.roomToken, saleRoom.roomCode, saleRoomKey),
      displayPrice: pickFirst(
        saleRoom.displayPrice,
        saleRoom.priceInfo && saleRoom.priceInfo.displayPrice,
        saleRoom.priceInfo && saleRoom.priceInfo.price
      )
    };
    const candidate = buildCandidateFromRoomMapping(
      physicalRoom,
      saleRoom,
      syntheticSubRoom,
      source
    );
    if (candidate) {
      mappedReferences.set(candidate.sale_plan, roomMappingKey(physicalRoomId, saleRoomKey));
      candidates.push(candidate);
    }
  }

  return candidates;
}

function buildRoomCandidateFromRecord(record, source = '') {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return null;
  }
  if (isFoldedRoomRecord(record)) {
    return null;
  }

  const title = normalizeText(
    pickFirst(
      record.roomName,
      record.physicalRoomName,
      record.physicRoomName,
      record.name,
      record.title,
      record.roomTypeName,
      record.saleRoomName,
      record.displayName
    )
  );
  const snippet = normalizeText(JSON.stringify(stripRoomDebugPayload(record)));
  const invalidTitleMarkers = [
    '政策',
    '费用',
    '收费',
    '加床',
    '早餐',
    '确认',
    '取消',
    '餐食',
    '付款',
    '发票',
    '儿童',
    '入住人数'
  ];
  const canonicalRoomTitle =
    /大床房|双床房|家庭房|三人房|三床房|套房|标准房|高级房|豪华房|商务房|景观房|特惠房|精品房|影音房|棋牌/i.test(
      title
    );
  const priceEvidence = extractPriceEvidence(record);
  const structuredPriceCandidates = priceEvidence.current !== null ? [priceEvidence.current] : [];
  const isPriceLocked = Boolean(
    (record.bookingStatusInfo && record.bookingStatusInfo.isHidePrice) ||
    /登录看低价|解锁优惠/.test(snippet)
  );
  const allowSnippetPriceFallback = !/^(?:api-json|edge-cdp)$/.test(source);
  const prices = [
    ...new Set(
      structuredPriceCandidates.length > 0
        ? structuredPriceCandidates
        : allowSnippetPriceFallback
          ? extractRelevantPricesFromSnippet(snippet)
          : []
    )
  ].sort((left, right) => left - right);
  const excludedPrices = extractExcludedPricesFromSnippet(snippet);
  const filteredPrices = prices.filter((value) => !excludedPrices.has(value));
  const hasRoomIdentity =
    Boolean(title) &&
    !invalidTitleMarkers.some((marker) => title.includes(marker)) &&
    (canonicalRoomTitle ||
      record.roomId ||
      record.physicRoomId ||
      record.physicalRoomId ||
      record.saleRoomId ||
      record.roomTypeId ||
      record.roomToken ||
      record.roomNo);

  if (
    !hasRoomIdentity ||
    (!isPriceLocked &&
      filteredPrices.length === 0 &&
      prices.length === 0 &&
      priceEvidence.explicit_total === null)
  ) {
    return null;
  }

  const effectivePrices = filteredPrices.length > 0 ? filteredPrices : prices;

  const cancelInfo = record && record.cancelInfo ? record.cancelInfo : null;
  const cancelPolicy = cancelInfo && cancelInfo.title ? normalizeText(cancelInfo.title) : '';
  const windowInfo = record && record.windowInfo ? record.windowInfo : null;
  const windowStatus = windowInfo && windowInfo.title ? normalizeText(windowInfo.title) : '';
  const totalPrice = priceEvidence.explicit_total;
  const isSaleRecord = Boolean(
    record.saleRoomId ||
    (record.id && record.physicalRoomId && String(record.id) !== String(record.physicalRoomId))
  );

  return normalizeRoomCandidate({
    title,
    text: snippet,
    ...readRoomOccupancy(isSaleRecord ? record : null, null, record, title, snippet),
    prices: effectivePrices,
    price: effectivePrices[0] ?? null,
    total_price: totalPrice,
    price_details: { ...priceEvidence, current: effectivePrices[0] ?? null },
    sale_plan: extractPlanEvidence(record, record),
    match_details: extractMatchEvidence(record),
    area: pickFirst(
      record.area,
      record.roomArea,
      extractFirstMatch(snippet, /(\d+(?:\.\d+)?)\s*(?:平米|㎡)/)
    ),
    price_locked: effectivePrices.length === 0 && isPriceLocked,
    cancelPolicy,
    windowStatus,
    raw: snippet,
    source
  });
}

function collectRoomCandidatesFromPayload(payload, template, seen = new Set()) {
  if (!payload || typeof payload !== 'object') {
    return [];
  }

  if (seen.has(payload)) {
    return [];
  }
  seen.add(payload);

  const candidates = [];
  const record = payload;
  const mappedCandidates = collectCandidatesFromRoomMapping(record, 'api-json');
  if (mappedCandidates.length > 0) {
    candidates.push(...mergeRoomCandidates(mappedCandidates));
  }
  const directCandidate =
    record.saleRoomMap && record.physicRoomMap
      ? null
      : buildRoomCandidateFromRecord(record, 'api-json');
  if (directCandidate) {
    candidates.push(directCandidate);
  }

  for (const [key, value] of Object.entries(record)) {
    // Mapping children are already extracted as whole plans. Recursing into them
    // would lose both their partition and plan boundary.
    if (
      record.saleRoomMap &&
      record.physicRoomMap &&
      ['roomList', 'compensatedRooms', 'saleRoomMap', 'physicRoomMap'].includes(key)
    )
      continue;
    if (value && typeof value === 'object') {
      candidates.push(...collectRoomCandidatesFromPayload(value, template, seen));
    }
  }
  const queryContext = {
    check_in: template?.check_in_date || null,
    check_out: template?.check_out_date || null,
    adults: template?.room_count ?? null,
    rooms: template?.rooms ?? null,
    children: template?.children ?? null,
    nights:
      differenceInDays(template?.check_in_date, template?.check_out_date) || template?.days || null,
    url: template?.ctrip_url || '',
    sampled_at: template?.sampled_at || new Date().toISOString()
  };
  for (const candidate of candidates) {
    candidate.query_context = queryContext;
    if (
      candidate.price === null &&
      candidate.total_price > 0 &&
      queryContext.nights > 0 &&
      !candidate.price_locked
    ) {
      candidate.price = Number((candidate.total_price / queryContext.nights).toFixed(2));
      candidate.prices = [candidate.price];
      candidate.price_details = {
        ...candidate.price_details,
        current: candidate.price,
        basis: 'derived_nightly_average',
        current_source: 'explicit_total_divided_by_nights'
      };
    }
  }

  return candidates;
}

function extractRoomReplayContext(parsedSources, url, template) {
  const desktopSource =
    parsedSources.find((item) => item.source === 'desktop') || parsedSources[0] || null;
  const mobileSource = parsedSources.find((item) => item.source === 'mobile') || null;
  const desktopHtml = desktopSource ? desktopSource.html : '';
  const mobileHtml = mobileSource ? mobileSource.html : '';
  const cookieHeader = [
    ...new Set(
      parsedSources
        .flatMap((item) => String(item.cookieHeader || '').split(';'))
        .map((item) => item.trim())
        .filter(Boolean)
    )
  ].join('; ');
  const hotelId = toNumber(parseHotelIdFromUrl(url));
  const roomListSeed = extractEmbeddedObject(desktopHtml, '"ssrHotelRoomListRequest":');
  const detailRequestParam = extractEmbeddedObject(mobileHtml, '"detailRequestParam":');
  const detailResponse = extractEmbeddedObject(mobileHtml, '"detailResponse":');
  const urlQuery = extractEmbeddedObject(mobileHtml, '"urlQuery":');
  const isOversea = Boolean(
    detailResponse &&
    detailResponse.data &&
    detailResponse.data.hotelBaseInfo &&
    detailResponse.data.hotelBaseInfo.isOversea
  );
  const searchSeed = deepClone(
    roomListSeed && roomListSeed.search ? roomListSeed.search : roomListSeed
  );
  const compactCheckIn = formatCompactDate(
    template.check_in_date || (urlQuery && urlQuery.checkIn) || ''
  );
  const compactCheckOut = formatCompactDate(
    template.check_out_date || (urlQuery && urlQuery.checkOut) || ''
  );
  const adult =
    Number(template.room_count) ||
    toNumber(searchSeed && searchSeed.adult) ||
    toNumber(detailRequestParam && detailRequestParam.adult) ||
    1;

  return {
    hotelId,
    isOversea,
    mobileUrl: mobileSource
      ? mobileSource.url
      : buildMobileUrl(url, buildUrlOverridesFromTemplate(template)),
    searchSeed,
    detailRequestParam,
    detailResponse,
    compactCheckIn,
    compactCheckOut,
    adult,
    cookieHeader
  };
}

module.exports = {
  roomMappingKey,
  getMappedReference,
  deepClone,
  formatCompactDate,
  extractPriceEvidence,
  extractStructuredRecordOccupancy,
  readRoomOccupancy,
  isFoldedRoomRecord,
  isFullRoomSaleRecord,
  isMappedPriceLocked,
  collectRoomCandidatesFromPayload,
  extractRoomReplayContext
};
