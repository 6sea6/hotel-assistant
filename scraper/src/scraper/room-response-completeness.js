const { differenceInDays } = require('../utils');
const {
  doesRoomTypeStrictlyMatch,
  isAllowedOccupancy,
  normalizeRoomCandidate,
  threePersonPlanStatus
} = require('./room-logic');
const {
  extractPriceEvidence,
  readRoomOccupancy,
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
    ...readRoomOccupancy(sale, sub, physical, title, '')
  });
  const desiredOccupancy = Number(template.room_count || template.roomCount || template.occupancy);
  if (desiredOccupancy === 3) {
    const possibleType =
      room.three_person_bedding === 'unknown' || doesRoomTypeStrictlyMatch(room, template);
    return {
      title,
      target: possibleType && threePersonPlanStatus(room, matchingOptions) !== 'excluded'
    };
  }
  const target =
    (!room.standard_title || doesRoomTypeStrictlyMatch(room, template)) &&
    (!desiredOccupancy ||
      !room.occupancy ||
      room.occupancy_source === 'inferred' ||
      isAllowedOccupancy(room, desiredOccupancy, matchingOptions));
  return { title, target };
}

// A sale dictionary can also contain entries for physical rooms outside both lists.
// Keep the indexed scope separate from inventory completeness. The browser still
// has to account for every ordinary room and offer on the current page.
function normalIndexForExtraRooms(data, allKeys, normalKeys, plans) {
  if (!normalKeys.size || data.roomCount !== normalKeys.size) return null;
  const normalRooms = new Map();
  const indexedPhysical = new Set();
  const groups = [...data.roomList, ...(data.compensatedRooms?.roomList || [])];
  const indexedRateCount = groups.reduce((total, group) => total + group.subRoomList.length, 0);
  if (indexedRateCount !== allKeys.size) return null;
  for (const group of groups) {
    const physical = data.physicRoomMap[group.key];
    indexedPhysical.add(String(group.key));
    indexedPhysical.add(String(physical.id ?? physical.physicalRoomId ?? group.key));
  }
  for (const group of data.roomList) {
    const physical = data.physicRoomMap[group.key];
    const name = physical.name || physical.roomName;
    if (!name || normalRooms.has(name)) return null;
    if (group.subRoomList.some((sub) => plans.get(roomMappingKey(group.key, sub.skey))))
      return null;
    normalRooms.set(name, group.subRoomList.length);
  }
  for (const [key, sale] of Object.entries(data.saleRoomMap)) {
    if (allKeys.has(key)) continue;
    const id = sale?.physicalRoomId ?? sale?.physicRoomId ?? sale?.roomId;
    const physical = data.physicRoomMap[id];
    if (
      id == null ||
      !physical ||
      indexedPhysical.has(String(id)) ||
      indexedPhysical.has(String(physical.id ?? physical.physicalRoomId ?? id))
    )
      return null;
  }
  return normalRooms;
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
  const indexedNormalRooms =
    Number(template.room_count || template.roomCount || template.occupancy) === 3 &&
    !blocked &&
    mapped &&
    [data.hasMore, data.hasNext].every((flag) => flag == null || flag === false) &&
    (data.compensatedRooms?.roomList == null || Array.isArray(data.compensatedRooms.roomList)) &&
    allKeys.size < Object.keys(saleMap).length
      ? normalIndexForExtraRooms(data, allKeys, normalKeys, plans)
      : null;
  const normalRoomCount = inventoryComplete
    ? new Set(data.roomList.map((group) => String(group.key))).size
    : null;
  return {
    inventoryComplete,
    normalRoomCount,
    indexedNormalRooms,
    soldOut: inventoryComplete && emptySoldOut,
    plans
  };
}

function summarizeRoomCoverage(observations) {
  const missing = new Map();
  let inventoryComplete = false;
  let normalRoomCount = null;
  let indexedNormalRooms = null;
  let soldOut = false;
  for (const observation of observations) {
    indexedNormalRooms = observation?.indexedNormalRooms ?? null;
    // A later page or incomplete inventory supersedes an earlier completion claim.
    inventoryComplete = observation?.inventoryComplete === true;
    normalRoomCount = observation?.normalRoomCount ?? null;
    soldOut = observation?.soldOut === true;
    if (!observation) continue;
    if (soldOut) missing.clear();
    for (const [key, gap] of observation.plans) {
      if (gap) missing.set(key, gap);
      else missing.delete(key);
    }
  }
  const targetGaps = [...missing.values()].filter((gap) => gap.target);
  return {
    soldOut,
    inventoryComplete,
    normalRoomCount,
    indexedNormalRooms: !missing.size ? indexedNormalRooms : null,
    captureComplete: inventoryComplete && !missing.size,
    targetComplete: inventoryComplete && !targetGaps.length,
    incompleteRoomNames: [...new Set(targetGaps.map((gap) => gap.title))]
  };
}

function isCompleteRoomPayload(payload) {
  return summarizeRoomCoverage([inspectRoomPayload(payload)]).captureComplete;
}

module.exports = { inspectRoomPayload, summarizeRoomCoverage, isCompleteRoomPayload };
