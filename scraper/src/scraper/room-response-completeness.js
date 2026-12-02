const { differenceInDays } = require('../utils');
const {
  doesRoomTypeStrictlyMatch,
  isAllowedOccupancy,
  normalizeRoomCandidate
} = require('./room-logic');
const {
  extractPriceEvidence,
  extractStructuredRecordOccupancy,
  isFoldedRoomRecord,
  isFullRoomSaleRecord,
  isMappedPriceLocked,
  roomMappingKey
} = require('./structured-extractor');

function hasCollectedRate(physical, sale, sub, nights) {
  if (isFoldedRoomRecord(sub) || sale.bookingStatusInfo?.isHidePrice === true) return false;
  const rate = extractPriceEvidence(sale);
  if (rate.current > 0) return true;
  const fallback = extractPriceEvidence(sub);
  if (fallback.current > 0) return true;
  return (
    nights > 0 &&
    (rate.explicit_total > 0 || fallback.explicit_total > 0) &&
    !isMappedPriceLocked(sale, JSON.stringify([physical, sale, sub]))
  );
}

function describeMissingRate(title, physical, sale, sub, template, matchingOptions) {
  const room = normalizeRoomCandidate({
    title,
    text: JSON.stringify({ physicalRoom: physical }),
    raw: physical.bedInfo?.title || '',
    occupancy:
      extractStructuredRecordOccupancy(sale) ??
      extractStructuredRecordOccupancy(sub) ??
      extractStructuredRecordOccupancy(physical)
  });
  const desiredOccupancy = Number(template.room_count || template.roomCount || template.occupancy);
  const target =
    (!room.standard_title || doesRoomTypeStrictlyMatch(room, template)) &&
    (!desiredOccupancy ||
      !room.occupancy ||
      isAllowedOccupancy(room, desiredOccupancy, matchingOptions));
  return { title, target };
}

// Keep reference keys local to the current document. Only card names leave this module.
function inspectRoomPayload(payload, template = {}, matchingOptions = {}) {
  const data = payload?.data;
  if (!data) return null;
  const blocked = Number(data.htlSpiderActionErrorCode) === 203 || data.isLogin === false;
  if (!Array.isArray(data.roomList))
    return blocked ? { inventoryComplete: false, plans: new Map() } : null;
  const saleMap = data.saleRoomMap || {};
  const physicalMap = data.physicRoomMap || {};
  const normalKeys = new Set();
  const allKeys = new Set();
  const plans = new Map();
  const nights = differenceInDays(template.check_in_date, template.check_out_date) || template.days;
  let mapped = Boolean(data.saleRoomMap && data.physicRoomMap);

  function inspectGroups(groups, partial) {
    for (const group of groups) {
      const physical = physicalMap[group?.key];
      if (!physical || !Array.isArray(group?.subRoomList) || !group.subRoomList.length) {
        mapped = false;
        continue;
      }
      for (const sub of group.subRoomList) {
        const ref = sub?.skey;
        const sale = saleMap[ref];
        if (!ref || !sale) {
          mapped = false;
          continue;
        }
        allKeys.add(String(ref));
        const key = roomMappingKey(group.key, ref);
        if (!partial) normalKeys.add(String(ref));
        // A compensated reference must not overwrite an unresolved normal offer.
        if (partial) {
          if (!plans.has(key)) plans.set(key, null);
          continue;
        }
        const title =
          physical.name ||
          physical.roomName ||
          sale.name ||
          sale.roomName ||
          sale.displayName ||
          sale.title ||
          '';
        const resolved =
          sale.is_notsatisfied === 'T' ||
          sale.is_notsatisfied === true ||
          isFullRoomSaleRecord(sale) ||
          (title && hasCollectedRate(physical, sale, sub, nights));
        plans.set(
          key,
          resolved
            ? null
            : describeMissingRate(title, physical, sale, sub, template, matchingOptions)
        );
      }
    }
  }
  inspectGroups(data.roomList, false);
  if (Array.isArray(data.compensatedRooms?.roomList))
    inspectGroups(data.compensatedRooms.roomList, true);
  const emptySoldOut =
    data.roomCount === 0 &&
    data.isRoomListSoldOut === true &&
    !data.roomList.length &&
    !allKeys.size;
  const counted =
    Number.isInteger(data.roomCount) &&
    data.roomCount > 0 &&
    (data.roomCount === normalKeys.size || data.roomCount === allKeys.size);
  const inventoryComplete =
    !blocked &&
    data.hasMore !== true &&
    data.hasNext !== true &&
    mapped &&
    allKeys.size === Object.keys(saleMap).length &&
    (emptySoldOut || counted);
  const normalRoomCount = inventoryComplete
    ? new Set(data.roomList.map((group) => String(group.key))).size
    : null;
  return { inventoryComplete, normalRoomCount, soldOut: inventoryComplete && emptySoldOut, plans };
}

function summarizeRoomCoverage(observations) {
  const missing = new Map();
  let inventoryComplete = false;
  let normalRoomCount = null;
  let soldOut = false;
  for (const observation of observations) {
    if (!observation) continue;
    // A later page or incomplete inventory supersedes an earlier completion claim.
    inventoryComplete = observation.inventoryComplete;
    normalRoomCount = observation.normalRoomCount ?? null;
    soldOut = observation.soldOut === true;
    if (soldOut) missing.clear();
    for (const [key, gap] of observation.plans) {
      if (gap) missing.set(key, gap);
      else missing.delete(key);
    }
  }
  const targetGaps = [...missing.values()].filter((gap) => gap.target);
  return {
    soldOut,
    normalRoomCount,
    captureComplete: inventoryComplete && !missing.size,
    targetComplete: inventoryComplete && !targetGaps.length,
    incompleteRoomNames: [...new Set(targetGaps.map((gap) => gap.title).filter(Boolean))]
  };
}

function isCompleteRoomPayload(payload) {
  return summarizeRoomCoverage([inspectRoomPayload(payload)]).captureComplete;
}

module.exports = { inspectRoomPayload, summarizeRoomCoverage, isCompleteRoomPayload };
