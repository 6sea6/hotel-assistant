function createSessionSettleBrowserHelpers(roomTarget = {}) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // Each CDP expression has a bounded action budget, below its evaluation timeout.
  const deadline = Date.now() + 4500;
  const assertBudget = () => {
    if (Date.now() >= deadline) throw new Error('Room settle timeout: action budget exceeded');
  };
  const getMainRoomRoot = () =>
    Array.from(
      document.querySelectorAll(
        '[data-test-id="mainRoomList"], [data-testid="mainRoomList"], [aria-label="hotelRoomList"]'
      )
    ).find(
      (element) =>
        isVisibleRect(element.getBoundingClientRect()) &&
        !element.closest?.('[role="dialog"], [aria-modal="true"]')
    ) || null;
  const textOf = (element) => (element.innerText || element.textContent || '').trim();
  const readRoomLayout = (root) => {
    const titleNodes = [];
    const partialMarkers = [];
    const knownNames = roomTarget.names || [];
    for (const node of root.querySelectorAll(
      'h2, h3, h4, [role="heading"], button, [role="button"], a, span, div, p'
    )) {
      if (
        !isVisibleRect(node.getBoundingClientRect()) ||
        node.closest?.('[role="dialog"], [aria-modal="true"]')
      )
        continue;
      const text = textOf(node);
      if (/^以下房间可满足您的部分要求[:：]?$/.test(text)) {
        partialMarkers.push(node);
      } else if (
        text &&
        text.length <= 70 &&
        !/\n|预订|展开|查看|展示|收起/.test(text) &&
        (knownNames.includes(text) ||
          /(?:床房|床间|家庭房|亲子房|三人房|三人间|套房|标准间|大床|双床)(?:[（(][^()（）]*[）)])?$/.test(
            text
          ))
      ) {
        titleNodes.push({ node, name: text });
      }
    }
    const isPartial = (node) =>
      partialMarkers.some((marker) => Boolean(marker.compareDocumentPosition?.(node) & 4));
    return { titles: titleNodes.filter(({ node }) => !isPartial(node)), isPartial };
  };
  const getRoomCard = (button, root, layout) => {
    let fallback = null;
    for (let node = button.parentElement; node && node !== root; node = node.parentElement) {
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
  const readExpansionItems = (pending, layout) => {
    if (pending.kind === 'rate_plans') {
      return new Set(
        Array.from(pending.scope.querySelectorAll('[data-saleroom-key]'))
          .filter((row) => isVisibleRect(row.getBoundingClientRect()))
          .map((row) => row.getAttribute('data-saleroom-key'))
          .filter(Boolean)
      );
    }
    return new Set(layout.titles.map((title) => title.name));
  };
  const verifyPendingExpansion = () => {
    const pending = window.__ctripPendingExpansion;
    if (!pending) return;
    const root = getMainRoomRoot();
    const connected =
      root && pending.scope && (pending.scope === root || root.contains(pending.scope));
    const newItems =
      connected &&
      [...readExpansionItems(pending, readRoomLayout(root))].some((id) => !pending.items.has(id));
    const expanded =
      root &&
      root.contains(pending.button) &&
      (pending.button.getAttribute('aria-expanded') === 'true' ||
        /^收起(?:全部|房型|价格)?$/.test(textOf(pending.button)));
    const changed = Boolean(newItems || expanded);
    window.__ctripExpansionObservations = window.__ctripExpansionObservations || [];
    window.__ctripExpansionObservations.push({ kind: pending.kind, changed });
    if (!changed) {
      window.__ctripUnconfirmedRoomScopes.add(pending.scope || pending.button);
      if (pending.cardKey) window.__ctripUnconfirmedRoomKeys.add(pending.cardKey);
    }
    window.__ctripPendingExpansion = null;
    window.__ctripSettleRoomSectionBounds = null;
  };
  const waitForDomIdle = async (idleMs = 220, timeoutMs = 1000) => {
    const started = Date.now();
    let stableSince = started;
    let previous = null;
    while (Date.now() < deadline) {
      assertBudget();
      const bounds = getRoomSectionBounds();
      const candidates = Array.from(
        document.querySelectorAll(
          '[class*="room"], [class*="Room"], [id*="room"], [id*="Room"], [aria-busy="true"], [role="progressbar"], [class*="loading"], [class*="Loading"]'
        )
      ).filter((element) => isElementInRoomSection(element, bounds));
      const loading = candidates.some((element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return (
          isVisibleRect(rect) &&
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          (element.getAttribute('aria-busy') === 'true' ||
            element.getAttribute('role') === 'progressbar' ||
            /loading/i.test(String(element.className || '')))
        );
      });
      const signature = candidates.length
        ? candidates
            .map(
              (element) =>
                (element.innerText || element.textContent || '') + ':' + element.scrollHeight
            )
            .join('|')
        : readBodyText();
      const now = Date.now();
      if (signature !== previous || loading) stableSince = now;
      previous = signature;
      if (!loading && now - stableSince >= idleMs) {
        verifyPendingExpansion();
        return;
      }
      if (now - started >= timeoutMs)
        throw new Error('Room settle timeout: content or loading state did not stabilize');
      await sleep(Math.min(50, idleMs));
    }
    throw new Error('Room settle timeout: action budget exceeded');
  };
  const moveScroll = (element, next) => {
    const viewport = element === window;
    const position = () => (viewport ? window.scrollY || 0 : element.scrollTop);
    const previous = position();
    if (previous === next) return;
    const movements =
      window.__ctripSettleScrollMovements || (window.__ctripSettleScrollMovements = new Map());
    const entry = movements.get(element);
    const origin = entry && previous === entry.last ? entry.origin : previous;
    if (viewport) window.scrollTo({ top: next, behavior: 'instant' });
    else element.scrollTop = next;
    movements.set(element, { origin, last: position() });
  };
  const matchesTargetName = (name) =>
    roomTarget.names?.includes(name) || (roomTarget.type && name.includes(roomTarget.type));
  const isControlInView = (element, root, reveal = false) => {
    // Consider clipping inside the room list as well as the page viewport.
    const center = () => {
      const rect = element.getBoundingClientRect();
      return rect.top + rect.height / 2;
    };
    const align = (parent, top, bottom) => {
      const y = center();
      if (y >= top && y < bottom) return true;
      if (!reveal || bottom <= top) return false;
      const current = parent === window ? window.scrollY || 0 : parent.scrollTop;
      moveScroll(parent, Math.max(0, current + Math.round(y - (top + bottom) / 2)));
      return center() >= top && center() < bottom;
    };
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (
        parent.scrollHeight > parent.clientHeight &&
        /^(auto|scroll)$/.test(window.getComputedStyle(parent).overflowY)
      ) {
        const rect = parent.getBoundingClientRect();
        const top = rect.top + (parent.clientTop || 0);
        if (!align(parent, top, top + parent.clientHeight)) return false;
      }
      if (parent === root) break;
    }
    return align(window, 0, window.innerHeight);
  };
  const restoreRoomView = () => {
    const movements = window.__ctripSettleScrollMovements;
    if (!movements) return;
    for (const [element, { origin, last }] of movements) {
      if (element === window) {
        if (window.scrollY === last && last !== origin)
          window.scrollTo({ top: origin, behavior: 'instant' });
      } else if (element.isConnected !== false && element.scrollTop === last && last !== origin) {
        element.scrollTop = origin;
      }
    }
    movements.clear();
  };
  const hasVisibleDialog = () =>
    Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).some(
      (dialog) =>
        isVisibleRect(dialog.getBoundingClientRect()) &&
        window.getComputedStyle(dialog).visibility !== 'hidden'
    );
  const scrollRoomViewport = (restart = false) => {
    assertBudget();
    // Refresh after lazy loading, even when the document height changed only slightly.
    window.__ctripSettleRoomSectionBounds = null;
    if (roomTarget.type && getMainRoomRoot()) return true;
    const bounds = getRoomSectionBounds();
    const viewport = window.innerHeight || 800;
    const end = Math.max(0, Math.min(getDocumentHeight() - viewport, bounds.endY - viewport));
    const current = window.scrollY || 0;
    const target =
      restart && bounds.detected ? bounds.startY : current + Math.round(viewport * 0.7);
    const y = Math.max(0, Math.min(end, target));
    moveScroll(window, y);
    return y >= end;
  };
  const getDocumentHeight = () =>
    Math.max(
      document.body ? document.body.scrollHeight : 0,
      document.documentElement ? document.documentElement.scrollHeight : 0,
      window.innerHeight || 0
    );
  const readBodyText = () =>
    document.body && document.body.innerText ? document.body.innerText : '';
  const ROOM_SECTION_START_RE = /房型|选择房间|可住人数|今日价格|免费取消|登录看低价|每晚|¥|预订/;
  const ROOM_SECTION_END_RE = new RegExp(
    [
      '住客点评',
      '用户点评',
      '点评',
      ['服务及', '设施'].join(''),
      ['酒店', '政策'].join(''),
      ['酒店', '简介'].join(''),
      ['订房', '必读'].join(''),
      '位置周边',
      '附近的酒店',
      '推荐酒店'
    ].join('|')
  );
  const ROOM_CARD_RE =
    /房型|房间|大床|双床|家庭房|亲子房|三人间|套房|免费取消|登录看低价|每晚|¥|预订/;
  const getAbsoluteRect = (element) => {
    const rect = element.getBoundingClientRect();
    return {
      top: rect.top + (window.scrollY || window.pageYOffset || 0),
      bottom: rect.bottom + (window.scrollY || window.pageYOffset || 0),
      width: rect.width,
      height: rect.height
    };
  };
  const isVisibleRect = (rect) => rect.width > 0 && rect.height > 0;
  const getPerformanceNow = () =>
    typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  const getSelectorScanState = () => {
    if (!window.__ctripSettleSelectorScanStats) {
      window.__ctripSettleSelectorScanStats = [];
    }
    return window.__ctripSettleSelectorScanStats;
  };
  const querySelectorAllWithStats = (selector, label) => {
    const startedAt = getPerformanceNow();
    const elements = Array.from(document.querySelectorAll(selector));
    const elapsedMs = Math.max(0, getPerformanceNow() - startedAt);
    getSelectorScanState().push({
      label,
      selector,
      elapsedMs,
      candidateCount: elements.length
    });
    return elements;
  };
  const drainSelectorScanStats = () => {
    const scans = getSelectorScanState();
    window.__ctripSettleSelectorScanStats = [];
    return scans;
  };
  const summarizeSelectorScanStats = (scans) => {
    let selectorScanElapsedMs = 0;
    let slowest = null;
    for (const scan of scans) {
      const elapsedMs = Number(scan.elapsedMs || 0);
      selectorScanElapsedMs += elapsedMs;
      if (!slowest || elapsedMs > Number(slowest.elapsedMs || 0)) {
        slowest = scan;
      }
    }
    return {
      selectorScanCount: scans.length,
      selectorScanElapsedMs: Math.round(selectorScanElapsedMs),
      slowestSelectorScanLabel: slowest ? String(slowest.label || '') : '',
      slowestSelectorScanElapsedMs: slowest ? Math.round(Number(slowest.elapsedMs || 0)) : 0,
      slowestSelectorScanCandidateCount: slowest ? Number(slowest.candidateCount || 0) : 0
    };
  };
  const getRoomSectionBounds = () => {
    const documentHeight = getDocumentHeight();
    const bodyTextLength = readBodyText().length;
    const mainRoot = getMainRoomRoot();
    if (mainRoot) {
      const rect = getAbsoluteRect(mainRoot);
      return {
        detected: true,
        startY: rect.top,
        endY: rect.bottom,
        documentHeight,
        bodyTextLength,
        roomSectionElementCount: 1,
        roomCardCount: mainRoot.querySelectorAll?.('[data-saleroom-key]').length || 0,
        roomExpandButtonCount: 0,
        nonRoomSectionReachedCount: 1
      };
    }
    const cache = window.__ctripSettleRoomSectionBounds;
    if (
      cache &&
      Math.abs((cache.documentHeight || 0) - documentHeight) <= 1200 &&
      Math.abs((cache.bodyTextLength || 0) - bodyTextLength) <= 5000
    ) {
      return cache;
    }

    const elements = querySelectorAllWithStats(
      [
        'section',
        'article',
        'div',
        'ul',
        'li',
        'table',
        'tbody',
        'tr',
        '[class*="room"]',
        '[class*="Room"]',
        '[id*="room"]',
        '[id*="Room"]',
        '[data-testid]'
      ].join(', '),
      'room_section_bounds'
    );
    const roomRects = [];
    const endTops = [];
    let roomSectionElementCount = 0;
    let roomExpandButtonCount = 0;
    for (const element of elements) {
      const rect = getAbsoluteRect(element);
      if (!isVisibleRect(rect)) continue;
      const text = (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length < 2) continue;
      if (ROOM_SECTION_END_RE.test(text) && !ROOM_SECTION_START_RE.test(text)) {
        endTops.push(rect.top);
      }
      if (!ROOM_CARD_RE.test(text)) continue;
      roomSectionElementCount += 1;
      if (/展示额外|更多房型价格|展开全部房型|查看全部房型|全部房型/.test(text)) {
        roomExpandButtonCount += 1;
      }
      const hasPriceOrAction = /免费取消|登录看低价|每晚|¥|预订|在线付|到店付/.test(text);
      const hasRoomName = /房型|房间|大床|双床|家庭房|亲子房|三人间|套房/.test(text);
      if (hasPriceOrAction && hasRoomName && rect.top > 80) {
        roomRects.push(rect);
      }
    }

    if (roomRects.length === 0) {
      const fallback = {
        detected: false,
        startY: 0,
        endY: documentHeight,
        documentHeight,
        bodyTextLength,
        roomSectionElementCount,
        roomCardCount: 0,
        roomExpandButtonCount,
        nonRoomSectionReachedCount: 0
      };
      window.__ctripSettleRoomSectionBounds = fallback;
      return fallback;
    }

    const startY = Math.max(0, Math.min(...roomRects.map((rect) => rect.top)) - 180);
    const maxRoomBottom = Math.max(...roomRects.map((rect) => rect.bottom));
    const nextEndY = Math.min(...endTops.filter((top) => top > startY + 260));
    const hasEndMarker = Number.isFinite(nextEndY);
    const endY = Math.min(
      documentHeight,
      hasEndMarker ? nextEndY + 80 : maxRoomBottom + Math.max(600, window.innerHeight || 800)
    );
    const bounds = {
      detected: endY > startY,
      startY,
      endY: endY > startY ? endY : documentHeight,
      documentHeight,
      bodyTextLength,
      roomSectionElementCount,
      roomCardCount: roomRects.length,
      roomExpandButtonCount,
      nonRoomSectionReachedCount: hasEndMarker ? 1 : 0
    };
    window.__ctripSettleRoomSectionBounds = bounds;
    return bounds;
  };
  const isElementInRoomSection = (element, bounds = getRoomSectionBounds()) => {
    if (element.closest?.('[role="dialog"], [aria-modal="true"]')) return false;
    const root = getMainRoomRoot();
    if (root) return root === element || root.contains(element);
    if (!bounds || !bounds.detected) return true;
    const rect = getAbsoluteRect(element);
    if (!isVisibleRect(rect)) return false;
    return rect.bottom >= bounds.startY - 120 && rect.top <= bounds.endY + 160;
  };
  const collectStats = () => {
    const bodyText = readBodyText();
    const roomKeywordMatches = bodyText.match(
      /房型|房间|大床房|双床房|家庭房|三人间|套房|登录看低价|每晚|¥/g
    );
    const roomSectionBounds = getRoomSectionBounds();
    return {
      documentHeight: getDocumentHeight(),
      bodyTextLength: bodyText.length,
      roomKeywordCount: roomKeywordMatches ? roomKeywordMatches.length : 0,
      roomSectionDetectedCount: roomSectionBounds.detected ? 1 : 0,
      roomSectionElementCount: roomSectionBounds.roomSectionElementCount || 0,
      roomCardCount: roomSectionBounds.roomCardCount || 0,
      roomExpandButtonCount: roomSectionBounds.roomExpandButtonCount || 0,
      nonRoomSectionReachedCount: roomSectionBounds.nonRoomSectionReachedCount || 0,
      roomSectionStartY: Math.round(roomSectionBounds.startY || 0),
      roomSectionEndY: Math.round(roomSectionBounds.endY || 0)
    };
  };
  const MAX_GENERIC_EXPAND_CLICKS = 6;
  const getSettleClickState = () => {
    if (!window.__ctripSettleClickedElements) {
      window.__ctripSettleClickedElements = new WeakSet();
    }
    if (!window.__ctripSettleClickedGenericKeys) {
      window.__ctripSettleClickedGenericKeys = new Set();
    }
    return {
      clickedElements: window.__ctripSettleClickedElements,
      clickedGenericKeys: window.__ctripSettleClickedGenericKeys
    };
  };
  const buildGenericClickKey = (element, text, rect) => {
    const className = typeof element.className === 'string' ? element.className : '';
    return [
      element.tagName || '',
      element.getAttribute('role') || '',
      text.slice(0, 80),
      Math.round(rect.width),
      Math.round(rect.height),
      className.slice(0, 40)
    ].join('|');
  };
  const EXPLICIT_EXPAND_SCAN_SELECTORS = [
    'button',
    'a',
    'li',
    'label',
    '[role="button"]',
    '[role="link"]',
    '[aria-expanded]',
    '[data-testid]',
    '[data-click]'
  ];
  const FALLBACK_EXPAND_SCAN_SELECTORS = [...EXPLICIT_EXPAND_SCAN_SELECTORS, 'div', 'span'];
  const getExpandScanElements = (_includeGenericText = true, options = {}) => {
    const root = getMainRoomRoot();
    if (!root) return [];
    const bounds = options.roomSectionBounds || getRoomSectionBounds();
    const elements = Array.from(root.querySelectorAll(FALLBACK_EXPAND_SCAN_SELECTORS.join(', ')));
    return bounds && bounds.detected
      ? elements.filter((element) => isElementInRoomSection(element, bounds))
      : elements;
  };
  const isActionableExplicitExpandElement = (element, text, rect) => {
    const tagName = element.tagName || '';
    const role = element.getAttribute('role') || '';
    const isActionableTag = ['BUTTON', 'A', 'LI'].includes(tagName);
    const isActionableRole = /button|link|tab/i.test(role);
    const hasClickHint = Boolean(
      element.onclick ||
      element.getAttribute('aria-expanded') ||
      element.getAttribute('data-testid') ||
      element.getAttribute('data-click')
    );
    const compactEnough =
      text.length <= 80 && rect.height <= 120 && rect.width <= window.innerWidth * 0.98;
    return isActionableTag || isActionableRole || hasClickHint || compactEnough;
  };
  const isActionableGenericRoomElement = (element, text, rect) => {
    const tagName = element.tagName || '';
    const role = element.getAttribute('role') || '';
    const isActionableTag = ['BUTTON', 'A', 'LI'].includes(tagName);
    const isActionableRole = /button|link|tab/i.test(role);
    const hasClickHint = Boolean(
      element.onclick ||
      element.getAttribute('aria-expanded') ||
      element.getAttribute('data-testid') ||
      element.getAttribute('data-click')
    );
    const compactEnough =
      text.length <= 40 && rect.height <= 90 && rect.width <= window.innerWidth * 0.95;
    return (
      (isActionableTag || isActionableRole || hasClickHint) &&
      compactEnough &&
      rect.top > window.innerHeight * 0.25
    );
  };
  const finishStats = (before, extra = {}) => {
    const after = collectStats();
    const selectorScanStats = summarizeSelectorScanStats(drainSelectorScanStats());
    const expansionObservations = (window.__ctripExpansionObservations || []).splice(0);
    return {
      expansionObservations,
      viewMoved: Boolean(window.__ctripSettleScrollMovements?.size),
      clickedCount: extra.clickedCount || 0,
      earlyStopCount: extra.earlyStopCount || 0,
      emptyCloseFastPathCount: extra.emptyCloseFastPathCount || 0,
      initialExpandFastPathCount: extra.initialExpandFastPathCount || 0,
      scanCandidateCount: extra.scanCandidateCount || 0,
      explicitCandidateCount: extra.explicitCandidateCount || 0,
      genericCandidateCount: extra.genericCandidateCount || 0,
      clickScanElapsedMs: Math.round(extra.clickScanElapsedMs || 0),
      explicitScanCandidateCount: extra.explicitScanCandidateCount || 0,
      fallbackScanCandidateCount: extra.fallbackScanCandidateCount || 0,
      genericFallbackScanCount: extra.genericFallbackScanCount || 0,
      genericFallbackSuppressedCount: extra.genericFallbackSuppressedCount || 0,
      roomSectionDetectedCount:
        extra.roomSectionDetectedCount || after.roomSectionDetectedCount || 0,
      roomSectionScanOnlyCount: extra.roomSectionScanOnlyCount || 0,
      nonRoomSectionReachedCount:
        extra.nonRoomSectionReachedCount || after.nonRoomSectionReachedCount || 0,
      roomSectionElementCount: extra.roomSectionElementCount || after.roomSectionElementCount || 0,
      roomCardCount: extra.roomCardCount || after.roomCardCount || 0,
      roomExpandButtonCount: extra.roomExpandButtonCount || after.roomExpandButtonCount || 0,
      roomSectionStartY: extra.roomSectionStartY || after.roomSectionStartY || 0,
      roomSectionEndY: extra.roomSectionEndY || after.roomSectionEndY || 0,
      selectorScanCount: extra.selectorScanCount || selectorScanStats.selectorScanCount || 0,
      selectorScanElapsedMs:
        extra.selectorScanElapsedMs || selectorScanStats.selectorScanElapsedMs || 0,
      slowestSelectorScanLabel:
        extra.slowestSelectorScanLabel || selectorScanStats.slowestSelectorScanLabel || '',
      slowestSelectorScanElapsedMs:
        extra.slowestSelectorScanElapsedMs || selectorScanStats.slowestSelectorScanElapsedMs || 0,
      slowestSelectorScanCandidateCount:
        extra.slowestSelectorScanCandidateCount ||
        selectorScanStats.slowestSelectorScanCandidateCount ||
        0,
      skippedDuplicateClickCount: extra.skippedDuplicateClickCount || 0,
      genericClickCount: extra.genericClickCount || 0,
      scrollCount: extra.scrollCount || 0,
      containerCount: extra.containerCount || 0,
      likelyContainerCount: extra.likelyContainerCount || 0,
      fallbackContainerCount: extra.fallbackContainerCount || 0,
      skippedBottomExpandCount: extra.skippedBottomExpandCount || 0,
      documentHeightBefore: before.documentHeight,
      documentHeightAfter: after.documentHeight,
      bodyTextLength: after.bodyTextLength,
      roomKeywordCount: after.roomKeywordCount
    };
  };
  const dispatchClick = (element, rect) => {
    assertBudget();
    if (
      element.isConnected === false ||
      element.disabled ||
      element.getAttribute('aria-disabled') === 'true'
    )
      return false;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const style = window.getComputedStyle(element);
    if (
      !isVisibleRect(rect) ||
      x < 0 ||
      y < 0 ||
      x >= window.innerWidth ||
      y >= window.innerHeight ||
      style.visibility === 'hidden' ||
      style.display === 'none' ||
      style.pointerEvents === 'none'
    )
      return false;
    if (typeof document.elementFromPoint === 'function') {
      const target = document.elementFromPoint(x, y);
      if (!target || (target !== element && !element.contains(target))) return false;
    }
    // click() already dispatches click. Sending another MouseEvent toggles controls twice.
    element.click();
    return true;
  };
  const scanExpandElements = (elements, options = {}) => {
    const allowGeneric = options.allowGeneric !== false;
    const root = getMainRoomRoot();
    if (!window.__ctripUnconfirmedRoomScopes) window.__ctripUnconfirmedRoomScopes = new WeakSet();
    if (!window.__ctripUnconfirmedRoomKeys) window.__ctripUnconfirmedRoomKeys = new Set();
    const processedElements = options.processedElements || new Set();
    const classifyExpansion = (text) =>
      /^展示额外\s*\d+个房型价格$|^更多房型价格$/.test(text)
        ? 'rate_plans'
        : /^展示其余\s*\d+个房型$|^(?:展开全部房型|查看全部房型|全部房型)$/.test(text)
          ? 'remaining_rooms'
          : /^查看其他房型$/.test(text)
            ? 'partial_rooms'
            : '';
    const genericTexts = ['房型'];
    let clicked = 0;
    let skippedDuplicateClickCount = 0;
    let genericClickCount = 0;
    let explicitCandidateCount = 0;
    let genericCandidateCount = 0;
    let scanCandidateCount = 0;
    const { clickedElements, clickedGenericKeys } = getSettleClickState();
    if (
      window.__ctripPendingExpansion ||
      !root ||
      Number(window.__ctripExpansionActionCount || 0) >= 24
    )
      return {
        clickedCount: 0,
        skippedDuplicateClickCount: 0,
        genericClickCount: 0,
        scanCandidateCount: 0,
        explicitCandidateCount: 0,
        genericCandidateCount: 0
      };
    const layout = readRoomLayout(root);
    const targetPresent =
      roomTarget.type && layout.titles.some(({ name }) => matchesTargetName(name));
    const hasParsedTarget = Boolean(roomTarget.pricedNames?.length);
    const candidates = [];
    for (const element of elements) {
      if (processedElements.has(element)) continue;
      processedElements.add(element);
      scanCandidateCount += 1;
      const text = (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || element.getAttribute('aria-expanded') === 'true') continue;
      if (isCollapseOnlyRoomToggle(text)) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const kind = classifyExpansion(text);
      if (
        (kind === 'partial_rooms' || layout.isPartial(element)) &&
        options.includePartialMatches !== true
      )
        continue;
      const isExpand = Boolean(kind) && isActionableExplicitExpandElement(element, text, rect);
      const isGeneric =
        allowGeneric &&
        !isExpand &&
        genericTexts.some((item) => text.includes(item)) &&
        isActionableGenericRoomElement(element, text, rect);
      if (!isExpand && !isGeneric) continue;
      if (isExpand) explicitCandidateCount += 1;
      if (isGeneric) genericCandidateCount += 1;
      if (clickedElements.has(element)) {
        skippedDuplicateClickCount += 1;
        continue;
      }
      let genericKey = null;
      if (isGeneric) {
        if (genericClickCount >= MAX_GENERIC_EXPAND_CLICKS) {
          continue;
        }
        genericKey = buildGenericClickKey(element, text, rect);
        if (clickedGenericKeys.has(genericKey)) {
          skippedDuplicateClickCount += 1;
          continue;
        }
      }
      const card = kind === 'rate_plans' ? getRoomCard(element, root, layout) : null;
      if (kind === 'rate_plans' && roomTarget.type && !(card && matchesTargetName(card.name)))
        continue;
      if (kind === 'remaining_rooms' && (targetPresent || hasParsedTarget)) continue;
      const scope = kind === 'rate_plans' ? card?.node : root;
      if (window.__ctripUnconfirmedRoomScopes.has(scope || element)) continue;
      const inView = !roomTarget.type || isControlInView(element, root);
      if (!inView && roomTarget.pricedNames?.includes(card?.name)) continue;
      candidates.push({ element, kind, scope, name: card?.name, genericKey, inView });
    }
    if (roomTarget.type) candidates.sort((a, b) => Number(b.inView) - Number(a.inView));
    for (const { element, kind, scope, name, genericKey, inView } of candidates) {
      const pending = { kind, button: element, scope };
      pending.items = scope ? readExpansionItems(pending, layout) : new Set();
      if (name && pending.items.size) {
        pending.cardKey = JSON.stringify([name, [...pending.items].sort()]);
        if (window.__ctripUnconfirmedRoomKeys.has(pending.cardKey)) continue;
      }
      if (!inView && !isControlInView(element, root, true)) continue;
      if (!dispatchClick(element, element.getBoundingClientRect())) continue;
      if (genericKey) {
        clickedGenericKeys.add(genericKey);
        genericClickCount += 1;
      }
      clickedElements.add(element);
      clicked += 1;
      window.__ctripExpansionActionCount = Number(window.__ctripExpansionActionCount || 0) + 1;
      window.__ctripPendingExpansion = pending;
      // One action, then the caller waits for DOM idle and verifies visible change.
      break;
    }
    return {
      clickedCount: clicked,
      skippedDuplicateClickCount,
      genericClickCount,
      scanCandidateCount,
      explicitCandidateCount,
      genericCandidateCount
    };
  };
  const mergeClickStats = (target, next) => {
    target.clickedCount += next.clickedCount || 0;
    target.skippedDuplicateClickCount += next.skippedDuplicateClickCount || 0;
    target.genericClickCount += next.genericClickCount || 0;
    target.scanCandidateCount += next.scanCandidateCount || 0;
    target.explicitCandidateCount += next.explicitCandidateCount || 0;
    target.genericCandidateCount += next.genericCandidateCount || 0;
  };
  const clickExpandButtons = (options = {}) => {
    const allowGenericFallback = false;
    const roomSectionBounds = options.roomSectionBounds || getRoomSectionBounds();
    const scanStartedAt = getPerformanceNow();
    const processedElements = new Set();
    const result = {
      clickedCount: 0,
      skippedDuplicateClickCount: 0,
      genericClickCount: 0,
      scanCandidateCount: 0,
      explicitCandidateCount: 0,
      genericCandidateCount: 0,
      clickScanElapsedMs: 0,
      explicitScanCandidateCount: 0,
      fallbackScanCandidateCount: 0,
      genericFallbackScanCount: 0,
      genericFallbackSuppressedCount: 0,
      roomSectionDetectedCount: roomSectionBounds.detected ? 1 : 0,
      roomSectionScanOnlyCount: roomSectionBounds.detected ? 1 : 0,
      nonRoomSectionReachedCount: roomSectionBounds.nonRoomSectionReachedCount || 0,
      roomSectionElementCount: roomSectionBounds.roomSectionElementCount || 0,
      roomCardCount: roomSectionBounds.roomCardCount || 0,
      roomExpandButtonCount: roomSectionBounds.roomExpandButtonCount || 0,
      roomSectionStartY: Math.round(roomSectionBounds.startY || 0),
      roomSectionEndY: Math.round(roomSectionBounds.endY || 0)
    };
    const explicitStats = scanExpandElements(getExpandScanElements(false), {
      allowGeneric: false,
      includePartialMatches: options.includePartialMatches === true,
      processedElements
    });
    mergeClickStats(result, explicitStats);
    result.explicitScanCandidateCount = explicitStats.scanCandidateCount;

    if (explicitStats.clickedCount === 0 && allowGenericFallback) {
      result.genericFallbackScanCount = 1;
      const fallbackStats = scanExpandElements(getExpandScanElements(true), {
        allowGeneric: false,
        includePartialMatches: options.includePartialMatches === true,
        processedElements
      });
      mergeClickStats(result, fallbackStats);
      result.fallbackScanCandidateCount = fallbackStats.scanCandidateCount;
    } else if (explicitStats.clickedCount === 0 && !allowGenericFallback) {
      result.genericFallbackSuppressedCount = 1;
    }

    result.clickScanElapsedMs = getPerformanceNow() - scanStartedAt;
    return result;
  };
  const isCollapseOnlyRoomToggle = (text) =>
    /隐藏房型|收起房型|收起全部|折叠房型/.test(text) &&
    !/展示额外|更多房型价格|展开全部房型|查看全部房型|全部房型/.test(text);
  const getScrollableContainers = () => {
    const roomSectionBounds = getRoomSectionBounds();
    return querySelectorAllWithStats('*', 'scroll_container_scan')
      .filter((el) => {
        if (roomSectionBounds.detected && !isElementInRoomSection(el, roomSectionBounds)) {
          return false;
        }
        const style = window.getComputedStyle(el);
        return (
          (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
          el.scrollHeight > el.clientHeight + 50
        );
      })
      .sort((left, right) => right.scrollHeight - left.scrollHeight);
  };
  const isLikelyRoomScrollContainer = (element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return false;
    }
    const text = (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length < 20) {
      return false;
    }
    const keywordMatches = text.match(
      /房型|房间|大床|双床|家庭房|亲子房|三人间|套房|每晚|¥|登录看低价|解锁优惠|免费取消/g
    );
    return Boolean(keywordMatches && keywordMatches.length >= 2);
  };
  const selectLikelyRoomScrollContainers = () => {
    const scrollableContainers = getScrollableContainers();
    const likelyContainers = scrollableContainers.filter(isLikelyRoomScrollContainer).slice(0, 3);
    if (likelyContainers.length > 0) {
      return {
        containers: likelyContainers,
        likelyContainerCount: likelyContainers.length,
        fallbackContainerCount: 0
      };
    }
    const fallbackContainers = [];
    return {
      containers: fallbackContainers,
      likelyContainerCount: 0,
      fallbackContainerCount: fallbackContainers.length
    };
  };
  const scrollAllContainers = async () => {
    if (roomTarget.type && getMainRoomRoot()) return {};
    const containerSelection = selectLikelyRoomScrollContainers();
    const scrollableContainers = containerSelection.containers;
    let clickedCount = 0;
    let skippedDuplicateClickCount = 0;
    let genericClickCount = 0;
    let scanCandidateCount = 0;
    let explicitCandidateCount = 0;
    let genericCandidateCount = 0;
    let clickScanElapsedMs = 0;
    let explicitScanCandidateCount = 0;
    let fallbackScanCandidateCount = 0;
    let genericFallbackScanCount = 0;
    let genericFallbackSuppressedCount = 0;
    let roomSectionDetectedCount = 0;
    let roomSectionScanOnlyCount = 0;
    let nonRoomSectionReachedCount = 0;
    let roomSectionElementCount = 0;
    let roomCardCount = 0;
    let roomExpandButtonCount = 0;
    let roomSectionStartY = 0;
    let roomSectionEndY = 0;
    let scrollCount = 0;
    for (const container of scrollableContainers) {
      for (let step = 0; step < 3; step += 1) {
        assertBudget();
        const maxScrollTop = Math.max(container.scrollHeight - container.clientHeight, 0);
        const previousTop = container.scrollTop;
        moveScroll(
          container,
          Math.min(maxScrollTop, previousTop + Math.round(container.clientHeight * 0.7))
        );
        scrollCount += 1;
        await waitForDomIdle(180, 700);
        const clicked = clickExpandButtons();
        clickedCount += clicked.clickedCount;
        skippedDuplicateClickCount += clicked.skippedDuplicateClickCount;
        genericClickCount += clicked.genericClickCount;
        scanCandidateCount += clicked.scanCandidateCount;
        explicitCandidateCount += clicked.explicitCandidateCount;
        genericCandidateCount += clicked.genericCandidateCount;
        clickScanElapsedMs += clicked.clickScanElapsedMs;
        explicitScanCandidateCount += clicked.explicitScanCandidateCount;
        fallbackScanCandidateCount += clicked.fallbackScanCandidateCount;
        genericFallbackScanCount += clicked.genericFallbackScanCount;
        genericFallbackSuppressedCount += clicked.genericFallbackSuppressedCount;
        roomSectionDetectedCount += clicked.roomSectionDetectedCount;
        roomSectionScanOnlyCount += clicked.roomSectionScanOnlyCount;
        nonRoomSectionReachedCount += clicked.nonRoomSectionReachedCount;
        roomSectionElementCount = Math.max(
          roomSectionElementCount,
          clicked.roomSectionElementCount
        );
        roomCardCount = Math.max(roomCardCount, clicked.roomCardCount);
        roomExpandButtonCount = Math.max(roomExpandButtonCount, clicked.roomExpandButtonCount);
        roomSectionStartY = clicked.roomSectionStartY || roomSectionStartY;
        roomSectionEndY = clicked.roomSectionEndY || roomSectionEndY;
        if (clicked.clickedCount > 0) {
          await waitForDomIdle(180, 700);
        }
        if (container.scrollTop >= container.scrollHeight - container.clientHeight) break;
      }
    }
    return {
      clickedCount,
      skippedDuplicateClickCount,
      genericClickCount,
      scanCandidateCount,
      explicitCandidateCount,
      genericCandidateCount,
      clickScanElapsedMs,
      explicitScanCandidateCount,
      fallbackScanCandidateCount,
      genericFallbackScanCount,
      genericFallbackSuppressedCount,
      roomSectionDetectedCount,
      roomSectionScanOnlyCount,
      nonRoomSectionReachedCount,
      roomSectionElementCount,
      roomCardCount,
      roomExpandButtonCount,
      roomSectionStartY,
      roomSectionEndY,
      scrollCount,
      containerCount: scrollableContainers.length,
      likelyContainerCount: containerSelection.likelyContainerCount,
      fallbackContainerCount: containerSelection.fallbackContainerCount
    };
  };

  return {
    sleep,
    waitForDomIdle,
    scrollRoomViewport,
    restoreRoomView,
    hasVisibleDialog,
    getDocumentHeight,
    readBodyText,
    getRoomSectionBounds,
    isElementInRoomSection,
    querySelectorAllWithStats,
    drainSelectorScanStats,
    summarizeSelectorScanStats,
    collectStats,
    getExpandScanElements,
    scanExpandElements,
    clickExpandButtons,
    scrollAllContainers,
    selectLikelyRoomScrollContainers,
    finishStats,
    isCollapseOnlyRoomToggle
  };
}

const SESSION_SETTLE_HELPER_NAMES = [
  'sleep',
  'waitForDomIdle',
  'scrollRoomViewport',
  'restoreRoomView',
  'hasVisibleDialog',
  'getDocumentHeight',
  'readBodyText',
  'getRoomSectionBounds',
  'isElementInRoomSection',
  'querySelectorAllWithStats',
  'drainSelectorScanStats',
  'summarizeSelectorScanStats',
  'collectStats',
  'getExpandScanElements',
  'scanExpandElements',
  'clickExpandButtons',
  'scrollAllContainers',
  'selectLikelyRoomScrollContainers',
  'finishStats',
  'isCollapseOnlyRoomToggle'
];

function buildSessionSettleHelpersSource(roomTarget = {}) {
  const helperBindings = SESSION_SETTLE_HELPER_NAMES.join(',\n  ');
  return `
const {
  ${helperBindings}
} = (${createSessionSettleBrowserHelpers.toString()})(${JSON.stringify(roomTarget)});
`;
}

function buildSessionSettleStepExpression(body, roomTarget) {
  return `(async () => {
  ${buildSessionSettleHelpersSource(roomTarget)}
  drainSelectorScanStats();
  if (hasVisibleDialog()) return JSON.stringify(finishStats(collectStats()));
  ${body}
})()`;
}

module.exports = {
  SESSION_SETTLE_HELPER_NAMES,
  buildSessionSettleHelpersSource,
  buildSessionSettleStepExpression,
  createSessionSettleBrowserHelpers
};
