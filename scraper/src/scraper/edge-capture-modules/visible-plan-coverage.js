const { doesRoomTypeStrictlyMatch, normalizeRoomCandidate } = require('../room-logic');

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

function compareVisiblePlans(observed, snapshot, rooms, template, incompleteNames = []) {
  const coveredNames = [];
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
      coveredNames
    };
  }
  const byName = new Map();
  const targetNames = new Set();
  for (const room of rooms) {
    const name = room.original_title || room.title;
    if (doesRoomTypeStrictlyMatch(room, template)) targetNames.add(name);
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
  for (const [name, card] of observed) {
    const plans = byName.get(name);
    const physical = plans?.size === 1 ? plans.values().next().value : null;
    const target =
      targetNames.has(name) ||
      doesRoomTypeStrictlyMatch(normalizeRoomCandidate({ title: name }), template);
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
  return { allCovered, targetCovered, sawTarget, coveredNames };
}

module.exports = { observeRoomCards, compareVisiblePlans };
