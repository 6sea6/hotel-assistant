const { normalizeText } = require('../../utils');
const { DETAIL_QUERY_FIELDS, extractStayDates } = require('../../ctrip-url');

function buildEdgeReuseSignature(url) {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol) || !/(^|\.)ctrip\.com$/i.test(parsed.hostname))
      return null;
    const pathId = parsed.pathname.match(/\/(?:hotels|hoteldetail)\/(\d+)\.html\/?$/i)?.[1];
    const queryIds = [
      ...parsed.searchParams.getAll('hotelId'),
      ...parsed.searchParams.getAll('hotelid')
    ];
    if (!pathId && !/\/(?:hotels?\/detail|hoteldetail)(?:\.aspx)?\/?$/i.test(parsed.pathname))
      return null;
    const hotelId = pathId || queryIds[0];
    if (!hotelId || !/^\d+$/.test(hotelId) || queryIds.some((id) => id !== hotelId)) return null;
    const stayDates = extractStayDates(parsed.href);
    return {
      hotelId,
      checkIn: normalizeText(stayDates.checkIn),
      checkOut: normalizeText(stayDates.checkOut),
      adult: normalizeText(stayDates.adult),
      children: normalizeText(stayDates.children),
      infants: normalizeText(stayDates.infants),
      ...Object.fromEntries(
        DETAIL_QUERY_FIELDS.map((key) => [
          key,
          parsed.searchParams.has(key) ? JSON.stringify(parsed.searchParams.getAll(key).sort()) : ''
        ])
      )
    };
  } catch (_error) {
    return null;
  }
}

function isReusableEdgeHotelTarget(targetUrl, requestedUrl) {
  const targetSignature = buildEdgeReuseSignature(targetUrl);
  const requestedSignature = buildEdgeReuseSignature(requestedUrl);
  if (!targetSignature || !requestedSignature) {
    return false;
  }

  return Object.keys(requestedSignature).every(
    (key) => targetSignature[key] === requestedSignature[key]
  );
}

function assertCapturedDetailUrl(actualUrl, requestedUrl) {
  const actual = buildEdgeReuseSignature(actualUrl);
  const expected = buildEdgeReuseSignature(requestedUrl);
  if (
    actual &&
    expected &&
    Object.entries(expected).every(([key, value]) => !value || actual[key] === value)
  )
    return;
  throw Object.assign(new Error('当前酒店页与任务的酒店或入住条件无法对应，已保留原有报价。'), {
    code: 'DETAIL_QUERY_MISMATCH'
  });
}

module.exports = {
  buildEdgeReuseSignature,
  assertCapturedDetailUrl,
  isReusableEdgeHotelTarget
};
