const {
  mergeHotelListCandidates,
  parseHotelListCandidatesFromHtml
} = require('./hotel-list-parser');
const { normalizeText, toNumber } = require('../utils');
const {
  buildDesktopUrl,
  DETAIL_ROOM_COUNT_FIELDS,
  DETAIL_CURRENCY_FIELDS,
  extractStayDates,
  parseHotelIdFromUrl
} = require('../ctrip-url');

const DEFAULT_DESIRED_HOTEL_COUNT = 10;
const DEFAULT_MAX_CANDIDATES_PER_PAGE = 80;

function normalizePositiveInteger(value, fallback) {
  const numberValue = toNumber(value);
  if (!numberValue || numberValue <= 0) {
    return fallback;
  }

  return Math.max(1, Math.trunc(numberValue));
}

function normalizeScore(value) {
  const score = toNumber(value);
  if (score === null) {
    return null;
  }
  if (score > 0 && score <= 5) {
    return Number(score.toFixed(1));
  }
  if (score > 5 && score <= 10) {
    return Number((score / 2).toFixed(1));
  }
  return null;
}

function normalizeListPageFilterOptions(options = {}) {
  const desiredHotelCount = normalizePositiveInteger(
    options.desiredHotelCount ??
      options.targetCount ??
      options.limit ??
      options.maxHotels ??
      options['desired-hotel-count'] ??
      options['target-count'] ??
      options['max-hotels'],
    DEFAULT_DESIRED_HOTEL_COUNT
  );
  const defaultMaxCandidatesPerPage = Math.max(DEFAULT_MAX_CANDIDATES_PER_PAGE, desiredHotelCount);
  const maxCandidatesPerPage = normalizePositiveInteger(
    options.maxCandidatesPerPage ?? options['max-candidates-per-page'],
    defaultMaxCandidatesPerPage
  );

  return {
    desiredHotelCount,
    targetCount: desiredHotelCount,
    maxCandidatesPerPage
  };
}

function normalizeTagArray(value) {
  if (Array.isArray(value)) {
    return value
      .flatMap((item) => normalizeTagArray(item))
      .map((item) => normalizeText(item))
      .filter(Boolean);
  }

  if (value && typeof value === 'object') {
    return Object.values(value).flatMap((item) => normalizeTagArray(item));
  }

  const text = normalizeText(value);
  return text ? [text] : [];
}

function normalizeListPageCandidate(candidate = {}, index = 0, options = {}) {
  const detailUrl = normalizeText(candidate.detailUrl || candidate.url || candidate.href);
  const hotelId = normalizeText(candidate.hotelId || parseHotelIdFromUrl(detailUrl));
  const hotelName = normalizeText(candidate.hotelName || candidate.name || candidate.title);
  const hotelType = normalizeText(
    candidate.hotelType || candidate.accommodationType || candidate.type || candidate.typeName
  );
  const badges = normalizeTagArray(
    candidate.badges || candidate.tags || candidate.tagNames || candidate.accommodationTags
  );
  const visibleTags = normalizeTagArray(
    candidate.visibleTags || candidate.displayTags || candidate.highlightTags
  );
  const ctripScore = normalizeScore(candidate.ctripScore ?? candidate.score ?? candidate.rating);
  const sourceOrder = Number.isFinite(Number(candidate.sourceOrder))
    ? Number(candidate.sourceOrder)
    : (Number(options.sourceOrderOffset) || 0) + index + 1;

  return {
    hotelId,
    hotelName,
    ctripScore,
    detailUrl,
    detailUrlFromId: candidate.detailUrlFromId === true,
    badges,
    hotelType,
    visibleTags,
    sourceOrder,
    source: candidate.source || '',
    address: normalizeText(candidate.address),
    url: detailUrl,
    name: hotelName,
    score: ctripScore,
    accommodationType: hotelType
  };
}

function parseListPageCandidatesFromHtml(html, baseUrl, options = {}) {
  const filters = normalizeListPageFilterOptions(options.filters || options);
  const rawCandidates = parseHotelListCandidatesFromHtml(html, baseUrl, {
    template: options.template || {}
  });
  const listStay = extractStayDates(baseUrl);
  let listParams;
  try {
    listParams = new URL(baseUrl).searchParams;
  } catch {
    listParams = new URLSearchParams();
  }
  const pageCandidates = [];
  const newDetailUrls = new Set();
  for (const candidate of rawCandidates) {
    // The list can carry the stay even when its hotel cards contain bare links.
    const detail = new URL(candidate.url);
    for (const fields of [DETAIL_ROOM_COUNT_FIELDS, DETAIL_CURRENCY_FIELDS]) {
      if (fields.some((field) => detail.searchParams.has(field))) continue;
      for (const field of fields) {
        for (const value of listParams.getAll(field)) detail.searchParams.append(field, value);
      }
    }
    const detailStay = extractStayDates(candidate.url);
    const inherited = Object.fromEntries(
      Object.entries(listStay).filter(([key, value]) => value && !detailStay[key])
    );
    candidate.url = buildDesktopUrl(detail.toString(), inherited);
    const normalized = normalizeListPageCandidate(candidate, pageCandidates.length, {
      sourceOrderOffset: options.sourceOrderOffset || 0
    });
    pageCandidates.push(normalized);
    // Keep repeated cards for metadata merging and rejection diagnostics. Only a
    // new stay consumes a place in this snapshot's candidate budget.
    if (!options.knownDetailUrls?.has(normalized.detailUrl))
      newDetailUrls.add(normalized.detailUrl);
    if (newDetailUrls.size >= filters.maxCandidatesPerPage) break;
  }
  return pageCandidates;
}

function mergeListPageCandidates(candidates = []) {
  const normalized = candidates.map((candidate, index) =>
    normalizeListPageCandidate(candidate, index)
  );
  return mergeHotelListCandidates(normalized)
    .map((candidate, index) => normalizeListPageCandidate(candidate, index))
    .sort((left, right) => left.sourceOrder - right.sourceOrder);
}

function filterListPageCandidates(candidates = [], rawFilters = {}, excludedDetailUrls) {
  const filters = normalizeListPageFilterOptions(rawFilters);
  const mergedCandidates = mergeListPageCandidates(candidates);
  const selected = [];
  const rejected = [];

  for (const candidate of mergedCandidates) {
    if (excludedDetailUrls?.has(candidate.detailUrl)) {
      rejected.push({ ...candidate, rejectReason: 'detail_already_requested' });
    } else if (selected.length < filters.desiredHotelCount) {
      selected.push(candidate);
    } else {
      rejected.push({
        ...candidate,
        rejectReason: 'desired_hotel_count_reached'
      });
    }
  }

  return {
    filters,
    totalCandidates: mergedCandidates.length,
    selected,
    rejected,
    detailUrls: selected.map((candidate) => candidate.detailUrl).filter(Boolean)
  };
}

module.exports = {
  filterListPageCandidates,
  normalizeListPageCandidate,
  normalizeListPageFilterOptions,
  parseListPageCandidatesFromHtml
};
