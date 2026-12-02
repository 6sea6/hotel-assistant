const {
  doesRoomTypeStrictlyMatch,
  normalizeRoomCandidate,
  reconcileCardBedding
} = require('../room-logic');

// Keep the page's advertised minimum even if expanding replaces the button before
// the new rows arrive. The map belongs to one navigation.
function observeRoomCards(observed, snapshot) {
  if (snapshot?.scope !== 'main_room_list') return;
  for (const card of snapshot.cards || []) {
    const previous = observed.get(card.name);
    const visible = card.visiblePlanCount;
    const minimum = visible + (card.extraPlanCount ?? 1);
    observed.set(card.name, {
      minimum: Math.max(previous?.minimum || 0, minimum),
      openEnded: card.extraPlanCount === null,
      ids: new Set([...(previous?.ids || []), ...card.visibleSaleRoomIds])
    });
  }
}

function compareVisiblePlans(
  observed,
  snapshot,
  rooms,
  template,
  incompleteNames = [],
  matchingOptions = {}
) {
  const coveredNames = [];
  const skippedNames = [];
  const possibleNames = [];
  if (snapshot?.scope !== 'main_room_list' || snapshot.ambiguous || !observed.size) {
    const partialOnly = snapshot?.partialOnly === true && !snapshot.ambiguous && !observed.size;
    const onlyPartialRates = rooms.every(
      (room) =>
        room.match_details?.status === 'partial' ||
        room.match_details?.partition === 'compensatedRooms.roomList'
    );
    return {
      allCovered: partialOnly && onlyPartialRates,
      targetCovered: partialOnly,
      sawTarget: false,
      coveredNames,
      skippedNames,
      possibleNames
    };
  }
  const byName = new Map();
  const targetNames = new Set();
  const normalRooms = new Map();
  for (const room of rooms) {
    const name = room.original_title || room.title;
    if (doesRoomTypeStrictlyMatch(room, template)) targetNames.add(name);
    if (
      room.match_details?.partition !== 'compensatedRooms.roomList' &&
      room.match_details?.status !== 'partial'
    ) {
      if (!normalRooms.has(name)) normalRooms.set(name, []);
      normalRooms.get(name).push(room);
    }
    const plan = room.sale_plan;
    if (
      !plan?.physicalRoomId ||
      !plan.saleRoomId ||
      !(room.price > 0) ||
      room.price_locked ||
      room.match_details?.partition === 'compensatedRooms.roomList' ||
      room.match_details?.status === 'partial' ||
      room.dom_verification?.status === 'conflict'
    )
      continue;
    if (!byName.has(name)) byName.set(name, new Map());
    const physicalRooms = byName.get(name);
    if (!physicalRooms.has(plan.physicalRoomId))
      physicalRooms.set(plan.physicalRoomId, { ids: new Set(), rates: new Set() });
    const physical = physicalRooms.get(plan.physicalRoomId);
    physical.ids.add(String(plan.saleRoomId));
    physical.rates.add(JSON.stringify([plan.saleRoomId, plan.rateKey || '']));
  }

  let allCovered = true;
  let targetCovered = true;
  let sawTarget = false;
  const currentCards = new Map((snapshot.cards || []).map((card) => [card.name, card]));
  for (const [name, card] of observed) {
    const plans = byName.get(name);
    const physical = plans?.size === 1 ? plans.values().next().value : null;
    let target =
      targetNames.has(name) ||
      doesRoomTypeStrictlyMatch(normalizeRoomCandidate({ title: name }), template);
    if (Number(template?.room_count || template?.roomCount || template?.occupancy) === 3) {
      const rates = normalRooms.get(name) || [];
      const physicalIds = new Set(rates.map((room) => room.sale_plan?.physicalRoomId));
      const layouts = rates.filter(
        (room) => room.three_person_bedding && room.three_person_bedding !== 'unknown'
      );
      const visibleCard = currentCards.get(name);
      if (visibleCard?.bedSummary) {
        const visibleRoom = normalizeRoomCandidate({
          title: name,
          bed_summary: visibleCard.bedSummary
        });
        if (visibleRoom.three_person_bedding !== 'unknown') layouts.push(visibleRoom);
        // Bind a header to a unique physical room on this snapshot only. It can
        // supply beds for sibling rates, never a guest count or a price.
        if (
          physicalIds.size === 1 &&
          rates[0].sale_plan?.physicalRoomId &&
          (!visibleCard.visibleSaleRoomIds.length ||
            rates.some((room) =>
              visibleCard.visibleSaleRoomIds.includes(String(room.sale_plan?.saleRoomId))
            ))
        ) {
          for (const room of rates) {
            const { conflict, candidate } = reconcileCardBedding(room, visibleCard.bedSummary);
            if (conflict) {
              room.bed_conflict = true;
              const previous = room.dom_verification;
              room.dom_verification = {
                ...previous,
                status: 'conflict',
                conflicts: [...new Set([...(previous?.conflicts || []), 'physical_beds'])]
              };
            } else if (candidate && !room.bed_conflict) {
              Object.assign(room, candidate);
            }
          }
        }
      }
      // The same physical bed layout applies to all prices on this card. An
      // individual rate's occupancy cannot rule out an unopened sibling rate.
      const excluded =
        physicalIds.size <= 1 &&
        layouts.length > 0 &&
        layouts.every(
          (room) =>
            (!matchingOptions.includeFourPersonRoomsForThreePersonTemplate &&
              room.three_person_bedding === 'unsupported') ||
            (room.standard_title && !doesRoomTypeStrictlyMatch(room, template))
        );
      target = !excluded;
      if (excluded) skippedNames.push(name);
      else possibleNames.push(name);
    }
    if (target) sawTarget = true;
    if (
      physical &&
      !card.openEnded &&
      !incompleteNames.includes(name) &&
      physical.rates.size >= card.minimum &&
      [...card.ids].every((id) => physical.ids.has(id))
    ) {
      coveredNames.push(name);
    } else {
      allCovered = false;
      if (target) targetCovered = false;
    }
  }
  return { allCovered, targetCovered, sawTarget, coveredNames, skippedNames, possibleNames };
}

module.exports = { observeRoomCards, compareVisiblePlans };
