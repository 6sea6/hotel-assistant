const PARTIAL_ROOM_HEADING = /^以下房间(?:可|仅可?)满足您的部分要求[:：]?$/;

function createRoomCardLayout(roomTarget = {}, partialHeading = PARTIAL_ROOM_HEADING) {
  const visible = (node) => {
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(node);
    return style.display !== 'none' && style.visibility !== 'hidden';
  };
  const extraPlanLabel =
    /^展示额外\s*([1-9]\d*)\s*个房型价格(?:\s*[（(]\s*[¥￥]\s*[\d,]+(?:\.\d+)?\s*起\s*[）)])?$/;
  const isPlanExpansion = (text) => text === '更多房型价格' || extraPlanLabel.test(text);
  const remainingRoomsLabel = /^展示其余\s*([1-9]\d*)\s*个房型$/;
  const isRemainingRooms = (text) =>
    remainingRoomsLabel.test(text) || /^(?:展开全部房型|查看全部房型|全部房型)$/.test(text);
  const getMainRoomRoot = () =>
    Array.from(
      document.querySelectorAll(
        '[data-test-id="mainRoomList"], [data-testid="mainRoomList"], [aria-label="hotelRoomList"]'
      )
    ).find(
      (element) => visible(element) && !element.closest?.('[role="dialog"], [aria-modal="true"]')
    ) || null;
  const textOf = (element) => (element.innerText || element.textContent || '').trim();
  const readRoomLayout = (root) => {
    const titleNodes = [];
    const partialMarkers = [];
    const knownNames = roomTarget.names || [];
    const planToggles = [];
    const remainingToggles = [];
    for (const node of root.querySelectorAll(
      'h2, h3, h4, [role="heading"], button, [role="button"], a, span, div, p'
    )) {
      const text = textOf(node);
      if (
        !text ||
        text.length > 80 ||
        !visible(node) ||
        node.closest?.('[role="dialog"], [aria-modal="true"]')
      )
        continue;
      if (partialHeading.test(text)) {
        partialMarkers.push(node);
      } else if (isPlanExpansion(text)) {
        planToggles.push(node);
      } else if (isRemainingRooms(text) && node.getAttribute('aria-expanded') !== 'true') {
        remainingToggles.push(node);
      } else if (
        text.length <= 70 &&
        !/\n|预订|展开|查看|展示|收起/.test(text) &&
        (knownNames.includes(text) ||
          /(?:床房|床间|家庭房|亲子房|[单双三]人[房间]|套房|标准间|大床|双床)(?:[（(][^()（）]*[）)])?$/.test(
            text
          ))
      ) {
        titleNodes.push({ node, name: text });
      }
    }
    const isPartial = (node) =>
      partialMarkers.some((marker) => Boolean(marker.compareDocumentPosition?.(node) & 4));
    const remainingCounts = new Set(
      remainingToggles
        .filter((node) => !isPartial(node))
        .map((node) => {
          const match = remainingRoomsLabel.exec(textOf(node));
          return match ? Number(match[1]) : null;
        })
    );
    return {
      titles: titleNodes.filter(({ node }) => !isPartial(node)),
      planToggles,
      isPartial,
      hasRemainingRooms: remainingCounts.size > 0,
      remainingRoomCount: remainingCounts.size === 1 ? [...remainingCounts][0] : null
    };
  };
  const getRoomCard = (element, root, layout) => {
    let fallback = null;
    for (let node = element.parentElement; node && node !== root; node = node.parentElement) {
      const names = new Set(
        layout.titles.filter((title) => node.contains(title.node)).map((title) => title.name)
      );
      if (names.size > 1) break;
      if (names.size === 1) {
        const card = { node, name: [...names][0] };
        fallback ||= card;
        if (node.querySelectorAll('[data-saleroom-key]').length) return card;
      }
    }
    return fallback;
  };
  const matchesTargetName = (name) =>
    roomTarget.names?.includes(name) || (roomTarget.type && name.includes(roomTarget.type));

  const readRoomPlanCoverage = () => {
    const root = getMainRoomRoot();
    if (!root) return { scope: 'main_room_list_missing', cards: [], ambiguous: true };
    const layout = readRoomLayout(root);
    const cards = new Map();
    let ambiguous = false;
    let hasUnassignedNormalOffers = false;
    const hasVisibleOffer = (node) => {
      if (!node.getAttribute('data-saleroom-key')) return false;
      const text = textOf(node);
      if (/已售[罄完]|不可预[订定]|满房|已下架/.test(text)) return false;
      if (/[¥￥]\s*[1-9]\d*/.test(text)) return true;
      return Array.from(node.querySelectorAll('[aria-label]')).some(
        (label) => /^Current price.*[1-9]/i.test(label.getAttribute('aria-label')) && visible(label)
      );
    };
    const getCard = (node, isPlanToggle = false) => {
      if (layout.isPartial(node) || node.closest?.('[role="dialog"], [aria-modal="true"]'))
        return null;
      const card = getRoomCard(node, root, layout);
      if (!card) {
        ambiguous = true;
        if (isPlanToggle || hasVisibleOffer(node)) hasUnassignedNormalOffers = true;
        return null;
      }
      if (roomTarget.type && !matchesTargetName(card.name)) return null;
      if (!cards.has(card.node)) {
        cards.set(card.node, { name: card.name, keys: new Set(), extraPlanCount: 0 });
      }
      return cards.get(card.node);
    };
    let sawPartialRow = false;
    for (const row of root.querySelectorAll('[data-saleroom-key]')) {
      if (!visible(row)) continue;
      if (layout.isPartial(row) && !row.closest?.('[role="dialog"], [aria-modal="true"]'))
        sawPartialRow = true;
      const card = getCard(row);
      if (!card) continue;
      const key = row.getAttribute('data-saleroom-key');
      if (key) card.keys.add(key);
      else ambiguous = true;
    }
    for (const toggle of layout.planToggles) {
      if (toggle.getAttribute('aria-expanded') === 'true') continue;
      const card = getCard(toggle, true);
      if (!card) continue;
      const match = extraPlanLabel.exec(textOf(toggle));
      const extra = match ? Number(match[1]) : null;
      if (card.extraPlanCount !== 0 && card.extraPlanCount !== extra) ambiguous = true;
      card.extraPlanCount = extra;
    }
    const names = new Set();
    for (const card of cards.values()) {
      if (names.has(card.name)) ambiguous = true;
      names.add(card.name);
    }
    return {
      scope: 'main_room_list',
      ambiguous,
      ...(hasUnassignedNormalOffers ? { hasUnassignedNormalOffers: true } : {}),
      ...(layout.hasRemainingRooms
        ? { hasRemainingRooms: true, remainingRoomCount: layout.remainingRoomCount }
        : {}),
      ...(sawPartialRow && !cards.size && !layout.titles.length ? { partialOnly: true } : {}),
      cards: [...cards.values()].map(({ name, keys, extraPlanCount }) => ({
        name,
        visiblePlanCount: keys.size,
        visibleSaleRoomIds: [...keys].filter((key) => /^\d+$/.test(key)),
        extraPlanCount
      }))
    };
  };
  return {
    getMainRoomRoot,
    textOf,
    readRoomLayout,
    getRoomCard,
    matchesTargetName,
    isPlanExpansion,
    isRemainingRooms,
    readRoomPlanCoverage
  };
}

function buildRoomCardLayoutSource(targetExpression) {
  return `(${createRoomCardLayout.toString()})(${targetExpression}, ${PARTIAL_ROOM_HEADING})`;
}

function buildRoomPlanCoverageExpression(roomTarget = {}) {
  return `${buildRoomCardLayoutSource(JSON.stringify(roomTarget))}.readRoomPlanCoverage()`;
}

module.exports = {
  PARTIAL_ROOM_HEADING,
  createRoomCardLayout,
  buildRoomCardLayoutSource,
  buildRoomPlanCoverageExpression
};
