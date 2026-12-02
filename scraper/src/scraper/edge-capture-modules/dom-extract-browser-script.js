const {
  PARTIAL_ROOM_HEADING,
  buildRoomCardLayoutSource,
  createRoomCardLayout
} = require('./room-card-layout');
const { readOccupancyClaims } = require('../occupancy-claims');

function createEdgeDomExtractBrowserHelpers() {
  const roomPattern =
    /(家庭房|家庭间|双床房|双床间|大床房|大床间|三人间|三人房|三床房|套房|单人间|标准间|高级房|高级间|豪华房|豪华间|商务房|商务间|景观房|景观间|亲子房|亲子间|影音房|影音间|电竞房|电竞间|榻榻米房|榻榻米间|棋牌房|棋牌间)/;
  const pricePattern = /(¥|登录看低价|解锁优惠|券后|每晚|起)/;
  const titlePattern =
    /[\u4e00-\u9fa5A-Za-z0-9（）()·\-]{2,40}(?:大床房|大床间|双床房|双床间|家庭房|家庭间|三床房|三人房|三人间|景观房|景观间|商务房|商务间|豪华房|豪华间|特惠房|特惠间|标准房|标准间|高级房|高级间|精品房|精品间|影音房|影音间|电竞房|电竞间|榻榻米房|榻榻米间|棋牌房|棋牌间|亲子房|亲子间|套房)/g;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const isVisible = (element) => {
    if (!element || !(element instanceof Element)) return false;
    const style = window.getComputedStyle(element);
    if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const readBodyText = () =>
    document.body && document.body.innerText ? document.body.innerText : '';
  const toNormalizedText = (text) =>
    String(text || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  const extractRoomSection = (text, options = {}) => {
    const normalized = toNormalizedText(text);
    if (!normalized) {
      return '';
    }
    const maxLength = Number(options.maxLength || 18000);
    const startMarkers = ['选择房间', '房型摘要', '可住人数 今日价格', '立即确认', '登录看低价'];
    const endMarkers = [
      '地点',
      '服务及设施',
      '酒店政策',
      '酒店简介',
      '订房必读',
      '附近的酒店',
      '住客点评',
      '位置周边'
    ];
    let startIndex = -1;
    for (const marker of startMarkers) {
      const markerIndex = normalized.indexOf(marker);
      if (markerIndex !== -1 && (startIndex === -1 || markerIndex < startIndex)) {
        startIndex = markerIndex;
      }
    }
    if (startIndex === -1) {
      return normalized.slice(0, maxLength);
    }
    let endIndex = normalized.length;
    for (const marker of endMarkers) {
      const markerIndex = normalized.indexOf(marker, startIndex + 1);
      if (markerIndex !== -1 && markerIndex < endIndex) {
        endIndex = markerIndex;
      }
    }
    return normalized.slice(startIndex, Math.min(endIndex, startIndex + maxLength));
  };
  const extractTitleWindows = (text, options = {}) => {
    const normalized = toNormalizedText(text);
    const limit = Number(options.limit || 40);
    const windows = [];
    const seenWindows = new Set();
    const matches = [...normalized.matchAll(titlePattern)];
    for (let index = 0; index < matches.length; index += 1) {
      const current = matches[index];
      const next = matches[index + 1];
      const start = Math.max(0, (current.index || 0) - 80);
      const end = next
        ? Math.min(normalized.length, (next.index || 0) + 120)
        : Math.min(normalized.length, start + 900);
      const snippet = normalized.slice(start, end).trim();
      if (!snippet || seenWindows.has(snippet)) {
        continue;
      }
      seenWindows.add(snippet);
      windows.push(snippet);
      if (windows.length >= limit) {
        break;
      }
    }
    return windows;
  };
  const addUniqueSnapshot = (snapshots, text) => {
    const normalized = extractRoomSection(text);
    if (!normalized || snapshots.includes(normalized)) return;
    snapshots.push(normalized);
  };
  const collectRoomNodeSnippets = (options = {}) => {
    const limit = Number(options.limit || 80);
    const texts = [];
    const seen = new Set();
    const nodes = document.querySelectorAll('div, li, section, article');
    for (const node of nodes) {
      if (!isVisible(node)) continue;
      const text = toNormalizedText(node.innerText || '');
      if (!text || text.length < 4) continue;
      if (!roomPattern.test(text) || !pricePattern.test(text)) continue;
      const normalized = text.length > 1800 ? extractRoomSection(text) : text;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      texts.push(normalized);
      if (texts.length >= limit) break;
    }
    return { texts, seen };
  };
  const collectFullDomExtractPayload = async () => {
    const snapshots = [];
    addUniqueSnapshot(snapshots, readBodyText());
    const { texts, seen } = collectRoomNodeSnippets({ limit: 80 });
    const bodyText = readBodyText();
    for (const snippet of extractTitleWindows(bodyText, { limit: 40 })) {
      if (seen.has(snippet)) continue;
      seen.add(snippet);
      texts.push(snippet);
      if (texts.length >= 120) break;
    }

    return {
      bodyText: extractRoomSection(bodyText),
      bodyHtml: '',
      snippets: texts,
      snapshots
    };
  };
  const collectLightweightDomExtractPayload = () => {
    const bodyText = readBodyText();
    const relevantBodyText = extractRoomSection(bodyText, { maxLength: 12000 });
    const snippets = [];
    const seen = new Set();
    const matches = [...relevantBodyText.matchAll(titlePattern)];
    for (let index = 0; index < matches.length && snippets.length < 40; index += 1) {
      const match = matches[index];
      const start = Math.max(0, match.index || 0);
      const end = Math.min(relevantBodyText.length, (match.index || 0) + 260);
      const snippet = relevantBodyText.slice(start, end).trim();
      if (!snippet || seen.has(snippet)) continue;
      seen.add(snippet);
      snippets.push(snippet);
    }
    return {
      bodyText: relevantBodyText,
      bodyHtml: '',
      snippets,
      snapshots: []
    };
  };

  return {
    sleep,
    isVisible,
    readBodyText,
    toNormalizedText,
    extractRoomSection,
    extractTitleWindows,
    collectRoomNodeSnippets,
    collectFullDomExtractPayload,
    collectLightweightDomExtractPayload
  };
}

function createEdgeDomExtractLightweightBrowserHelpers() {
  const titlePattern =
    /[\u4e00-\u9fa5A-Za-z0-9（）()·\-]{2,40}(?:大床房|大床间|双床房|双床间|家庭房|家庭间|三床房|三人房|三人间|景观房|景观间|商务房|商务间|豪华房|豪华间|特惠房|特惠间|标准房|标准间|高级房|高级间|精品房|精品间|影音房|影音间|电竞房|电竞间|榻榻米房|榻榻米间|棋牌房|棋牌间|亲子房|亲子间|套房)/g;
  const readBodyText = () =>
    document.body && document.body.innerText ? document.body.innerText : '';
  const toNormalizedText = (text) =>
    String(text || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  const extractRoomSection = (text) => {
    const normalized = toNormalizedText(text);
    if (!normalized) return '';
    const startMarkers = ['选择房间', '房型摘要', '可住人数 今日价格', '立即确认', '登录看低价'];
    const endMarkers = [
      '地点',
      '服务及设施',
      '酒店政策',
      '酒店简介',
      '订房必读',
      '附近的酒店',
      '住客点评',
      '位置周边'
    ];
    let startIndex = -1;
    for (const marker of startMarkers) {
      const markerIndex = normalized.indexOf(marker);
      if (markerIndex !== -1 && (startIndex === -1 || markerIndex < startIndex)) {
        startIndex = markerIndex;
      }
    }
    if (startIndex === -1) return normalized.slice(0, 12000);
    let endIndex = normalized.length;
    for (const marker of endMarkers) {
      const markerIndex = normalized.indexOf(marker, startIndex + 1);
      if (markerIndex !== -1 && markerIndex < endIndex) {
        endIndex = markerIndex;
      }
    }
    return normalized.slice(startIndex, Math.min(endIndex, startIndex + 12000));
  };
  const collectLightweightDomExtractPayload = () => {
    const bodyText = readBodyText();
    const relevantBodyText = extractRoomSection(bodyText);
    const snippets = [];
    const seen = new Set();
    const matches = [...relevantBodyText.matchAll(titlePattern)];
    for (let index = 0; index < matches.length && snippets.length < 40; index += 1) {
      const match = matches[index];
      const start = Math.max(0, match.index || 0);
      const end = Math.min(relevantBodyText.length, (match.index || 0) + 260);
      const snippet = relevantBodyText.slice(start, end).trim();
      if (!snippet || seen.has(snippet)) continue;
      seen.add(snippet);
      snippets.push(snippet);
    }
    return {
      bodyText: relevantBodyText,
      bodyHtml: '',
      snippets,
      snapshots: []
    };
  };

  return {
    readBodyText,
    toNormalizedText,
    extractRoomSection,
    collectLightweightDomExtractPayload
  };
}

const EDGE_DOM_EXTRACT_HELPER_NAMES = [
  'sleep',
  'isVisible',
  'readBodyText',
  'toNormalizedText',
  'extractRoomSection',
  'extractTitleWindows',
  'collectRoomNodeSnippets',
  'collectFullDomExtractPayload',
  'collectLightweightDomExtractPayload'
];

const EDGE_DOM_EXTRACT_LIGHTWEIGHT_HELPER_NAMES = [
  'readBodyText',
  'toNormalizedText',
  'extractRoomSection',
  'collectLightweightDomExtractPayload'
];

function buildEdgeDomExtractHelpersSource() {
  const helperBindings = EDGE_DOM_EXTRACT_HELPER_NAMES.join(',\n  ');
  return `
const {
  ${helperBindings}
} = (${createEdgeDomExtractBrowserHelpers.toString()})();
`;
}

function buildLightweightEdgeDomExtractHelpersSource() {
  const helperBindings = EDGE_DOM_EXTRACT_LIGHTWEIGHT_HELPER_NAMES.join(',\n  ');
  return `
const {
  ${helperBindings}
} = (${createEdgeDomExtractLightweightBrowserHelpers.toString()})();
`;
}

function buildEdgeDomExtractExpression(options = {}) {
  return `(async () => {
  ${buildEdgeDomExtractHelpersSource()}
  return JSON.stringify(await collectFullDomExtractPayload(${JSON.stringify(options)}));
})()`;
}

function buildLightweightEdgeDomExtractExpression() {
  return `(async () => {
  ${buildLightweightEdgeDomExtractHelpersSource()}
  return JSON.stringify(collectLightweightDomExtractPayload());
})()`;
}

module.exports = {
  EDGE_DOM_EXTRACT_HELPER_NAMES,
  EDGE_DOM_EXTRACT_LIGHTWEIGHT_HELPER_NAMES,
  buildEdgeDomExtractExpression,
  buildEdgeDomExtractHelpersSource,
  buildLightweightEdgeDomExtractHelpersSource,
  buildLightweightEdgeDomExtractExpression,
  createEdgeDomExtractBrowserHelpers,
  createEdgeDomExtractLightweightBrowserHelpers
};

function collectVisibleSalePlanRows(
  targetKeys = [],
  partialHeading = PARTIAL_ROOM_HEADING,
  cardTools = createRoomCardLayout({}, partialHeading),
  readClaims = readOccupancyClaims
) {
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return (
      rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
    );
  };
  const root = cardTools.getMainRoomRoot();
  if (!root) return { saleRows: [], scope: 'main_room_list_missing' };
  const saleRows = [];
  let unsupportedKeyCount = 0;
  let unassignedOpaqueRow = false;
  const opaqueCardNames = new Set();
  const rows = root.querySelectorAll('[data-saleroom-key]');
  const wanted = new Set(targetKeys);
  const layout = cardTools.readRoomLayout(root);
  const bedSummaries = new Map();
  const readPrice = (labelledElements, label) => {
    const values = labelledElements
      .filter((element) => element.getAttribute('aria-label').startsWith(label))
      .map((element) => {
        const text = element.getAttribute('aria-label') + ' ' + (element.innerText || '');
        const match = text.match(/(?:¥|￥)\s*([\d,]+(?:\.\d+)?)/) || text.match(/(\d+(?:\.\d+)?)/);
        return match ? Number(match[1].replace(/,/g, '')) : null;
      })
      .filter((value) => value > 0);
    const unique = [...new Set(values)];
    return unique.length === 1 ? unique[0] : null;
  };
  for (const row of rows) {
    if (!cardTools.visibleSaleRow(row)) continue;
    // A wrapper containing other sale rows cannot attest one plan's price or capacity.
    if (row.querySelector?.('[data-saleroom-key]')) continue;
    const saleRoomKey = row.getAttribute('data-saleroom-key');
    const numericKey = /^\d+$/.test(String(saleRoomKey));
    if (!numericKey) unsupportedKeyCount += 1;
    if (!numericKey && !cardTools.hasTargetNames) continue;
    const afterPartialMarker = layout.isPartial(row);
    const card =
      cardTools.hasTargetNames && !afterPartialMarker
        ? cardTools.getRoomCard(row, root, layout)
        : null;
    const targetCard = card && cardTools.matchesTargetName(card.name);
    if (!numericKey && !targetCard) {
      if (!afterPartialMarker && !card) unassignedOpaqueRow = true;
      continue;
    }
    if (numericKey && !targetCard && wanted.size && !wanted.has(saleRoomKey)) continue;
    if (!numericKey) opaqueCardNames.add(card.name);
    const text = (row.innerText || '').slice(0, 1800);
    const icons = Array.from(row.querySelectorAll('[class~="ic-adult"]')).filter(visible).length;
    const labelledElements = Array.from(row.querySelectorAll('[aria-label]')).filter(visible);
    const { allowed, denied } = readClaims([
      text,
      row.getAttribute('aria-label'),
      ...labelledElements.map((el) => el.getAttribute('aria-label'))
    ]);
    const deniedConflict =
      allowed.some((value) => denied.includes(value)) || denied.includes(icons);
    if (card && !bedSummaries.has(card.node)) {
      bedSummaries.set(card.node, cardTools.readCardBedSummary(card, layout));
    }
    saleRows.push({
      ...(numericKey ? { saleRoomKey } : { keyKind: 'opaque' }),
      ...(card ? { cardName: card.name, bedSummary: bedSummaries.get(card.node) } : {}),
      displayText: text,
      current:
        !numericKey &&
        labelledElements.filter((el) => el.getAttribute('aria-label').startsWith('Current price'))
          .length !== 1
          ? null
          : readPrice(labelledElements, 'Current price'),
      original: readPrice(labelledElements, 'Original price'),
      basis: /(?:^|\s)均(?:\s|$)|每晚均价/.test(text) ? 'nightly_average' : 'display_unknown',
      adultIcons: icons || null,
      occupancy: allowed.length > 1 || deniedConflict ? null : allowed[0] || icons || null,
      ...(allowed.length > 1 ? { occupancyClaims: allowed } : {}),
      ...(denied.length ? { deniedOccupancies: denied } : {}),
      ...(deniedConflict ? { occupancyConflict: true } : {}),
      matchStatus: afterPartialMarker ? 'partial' : layout.hasPartialBoundary ? 'full' : 'unknown',
      breakfast: (text.match(/无早餐|\d+份早餐|含早餐/) || [])[0] || '',
      payment: (text.match(/在线付|到店付(?:需担保)?/) || [])[0] || '',
      cancellation: (text.match(/[^\n]{0,50}(?:免费取消|不可取消)/) || [])[0] || '',
      conditions: [
        ...new Set(text.split(/\s+/).filter((part) => /会员|贵宾价|专享|折扣券|钻石价/.test(part)))
      ]
    });
  }
  // Reuse the page's own coverage rules. Hidden prices, duplicate cards and
  // unassigned controls prevent a visible quote from identifying an API rate.
  const coverage = opaqueCardNames.size
    ? cardTools.readRoomPlanCoverage({ root, layout, readBeds: false })
    : null;
  const completeOpaqueCards =
    coverage && !coverage.ambiguous && !coverage.hasRemainingRooms
      ? coverage.cards
          .filter(
            (card) =>
              opaqueCardNames.has(card.name) &&
              card.extraPlanCount === 0 &&
              card.visiblePlanCount === saleRows.filter((row) => row.cardName === card.name).length
          )
          .map((card) => card.name)
      : [];
  return {
    saleRows,
    unsupportedKeyCount,
    unassignedOpaqueRow,
    completeOpaqueCards,
    scope: 'main_room_list'
  };
}

function buildSalePlanVerificationExpression(targetKeys = [], roomNames = []) {
  return (
    '(' +
    collectVisibleSalePlanRows.toString() +
    ')(' +
    JSON.stringify(targetKeys.map(String).filter((key) => /^\d+$/.test(key))) +
    ', ' +
    PARTIAL_ROOM_HEADING +
    ', ' +
    buildRoomCardLayoutSource(JSON.stringify({ names: roomNames })) +
    ', ' +
    readOccupancyClaims.toString() +
    ')'
  );
}

module.exports.collectVisibleSalePlanRows = collectVisibleSalePlanRows;
module.exports.buildSalePlanVerificationExpression = buildSalePlanVerificationExpression;
