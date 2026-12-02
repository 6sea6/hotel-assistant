const test = require('node:test');
const assert = require('node:assert/strict');

const { collectRoomCandidatesFromPayload } = require('../src/scraper/structured-extractor');
const { mergeRoomCandidates, selectMatchingRooms } = require('../src/scraper/room-logic');
const { verifySalePlanRows } = require('../src/scraper/edge-capture-modules/edge-dom-extract');
const { buildEligibleRoomRecords } = require('../src/hotel-record');

test('a mixed-bed room cannot qualify from conflicting sale limits or a denied three-person label', () => {
  const { readRoomOccupancy } = require('../src/scraper/structured-extractor');
  const { threePersonPlanStatus } = require('../src/scraper/room-logic');
  for (const [sale, sub, expected] of [
    [{ guestCount: 3 }, { guestCount: 2 }, 'unresolved'],
    [{ tagInfoList: [{ tagTitle: '不支持3人入住' }] }, {}, 'excluded'],
    [{ tagInfoList: [{ tagTitle: '仅支持3人入住，不支持2人入住' }] }, {}, 'eligible']
  ]) {
    const room = {
      three_person_bedding: 'supported',
      ...readRoomOccupancy(sale, sub, { capacity: 3 }, '精品双床房', '')
    };
    assert.equal(threePersonPlanStatus(room), expected);
  }
});

test('visible occupancy and prices belong to the sale row and conflicting guest labels require review', () => {
  const { runInNewContext } = require('node:vm');
  const {
    buildSalePlanVerificationExpression
  } = require('../src/scraper/edge-capture-modules/dom-extract-browser-script');
  const element = { getBoundingClientRect: () => ({ width: 20, height: 20 }), closest: () => null };
  const row = (key, text, labels, ownLabel = '', adultIcons = 0) => ({
    ...element,
    innerText: text,
    getAttribute: (name) => (name === 'data-saleroom-key' ? key : ownLabel),
    querySelectorAll: (selector) =>
      selector === '[aria-label]'
        ? labels.map((label) => ({ ...element, getAttribute: () => label }))
        : selector === '[class~="ic-adult"]'
          ? Array(adultIcons).fill(element)
          : []
  });
  const rows = [
    row('1', '最多 3 位\n2份早餐', ['Current price ¥485']),
    row('2', '无早餐\n仅剩1间', ['Current price ¥358', '最多3位']),
    row('3', '最多3份早餐\n仅剩2间', ['Current price ¥251']),
    row('4', '3人入住', ['Current price ¥397'], '最多2位'),
    row('6', '仅支持2人入住，不支持3人入住', ['Current price ¥358']),
    row('7', '不支持3人入住', ['Current price ¥358']),
    row('8', '不支持3人入住', ['Current price ¥358'], '', 3),
    row('9', '不支持3人入住', ['Current price ¥358', '3人入住'])
  ];
  rows.unshift({
    ...row('5', '最多2位\n最多3位', ['Current price ¥358']),
    querySelector: () => rows[1]
  });
  const root = {
    ...element,
    querySelectorAll: (selector) => (selector === '[data-saleroom-key]' ? rows : [])
  };
  const payload = runInNewContext(buildSalePlanVerificationExpression(), {
    document: { querySelectorAll: () => [root] },
    window: { getComputedStyle: () => ({}) }
  });
  assert.deepEqual(
    Array.from(payload.saleRows, (r) => r.occupancy),
    [3, 3, null, null, 2, null, null, null]
  );
  assert.deepEqual(
    Array.from(payload.saleRows, (r) => r.current),
    [485, 358, 251, 397, 358, 358, 358, 358]
  );
  const room = { price: 397, occupancy: 3, sale_plan: { saleRoomId: '4' } };
  verifySalePlanRows([room], payload);
  assert.equal(room.dom_verification.status, 'conflict');
  assert.ok(room.dom_verification.conflicts.includes('occupancy_labels'));
  assert.deepEqual(Array.from(room.dom_verification.evidence.occupancyClaims).sort(), [2, 3]);
  for (const key of ['7', '8', '9']) {
    const denied = {
      price: 358,
      occupancy: 3,
      occupancy_source: 'sale',
      sale_plan: { saleRoomId: key }
    };
    verifySalePlanRows([denied], payload);
    assert.ok(denied.dom_verification.conflicts.includes('occupancy_denied'));
    if (key !== '7') assert.ok(denied.dom_verification.conflicts.includes('occupancy_labels'));
  }
});

test('logged-in offline sample retains four whole plans, price basis and query context', () => {
  const sample = require('../../docs/ctrip-logged-in-sample.json');
  const template = {
    room_count: sample.adults,
    check_in_date: sample.checkIn,
    check_out_date: sample.checkOut,
    ctrip_url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=134191988',
    sampled_at: sample.observedDate
  };
  const payload = {
    roomList: [],
    compensatedRooms: { roomList: [] },
    physicRoomMap: {
      10: { id: 10, name: '云居家庭房', bedInfo: { title: '1张1.5米双人床及1张1.2米单人床' } },
      20: { id: 20, name: '云舒大床房' }
    },
    saleRoomMap: {}
  };
  const visibleRows = sample.rows.map((row) => {
    const current = Number(
      row.conditions.find((text) => text.startsWith('Current')).match(/\d+/)[0]
    );
    const original = Number(
      row.conditions.find((text) => text.startsWith('Original')).match(/\d+/)[0]
    );
    const key = String(row.saleRoomId);
    const physicalId = row.adultIcons === 3 ? 10 : 20;
    payload.saleRoomMap[key] = {
      id: row.saleRoomId,
      physicalRoomId: physicalId,
      guestCountInfo: { guestCount: row.adultIcons },
      mealInfo: { title: row.conditions[0] },
      cancelInfo: { title: row.conditions[1] },
      payInfo: { title: '在线付' },
      averagePrice: current,
      displayPrice: current + 10,
      originalPrice: original,
      discountPrice: 1,
      minPrice: 1,
      payAmount: 1,
      comparingAmount: 1,
      is_notsatisfied: row.partialMatch,
      notsatisfied_type: row.partialReason,
      tagInfoList: [{ tagTitle: '黄金贵宾价' }, { tagTitle: '折扣券' }]
    };
    const partition =
      row.partialMatch === 'T' ? payload.compensatedRooms.roomList : payload.roomList;
    partition.push({ key: physicalId, subRoomList: [{ skey: key, sRoomId: row.saleRoomId }] });
    return {
      saleRoomKey: key,
      current,
      original,
      basis: 'nightly_average',
      occupancy: row.adultIcons,
      adultIcons: row.adultIcons,
      matchStatus: row.partialMatch === 'T' ? 'partial' : 'full',
      breakfast: row.conditions[0],
      payment: '在线付',
      cancellation: row.conditions[1],
      conditions: ['黄金贵宾价', '折扣券']
    };
  });
  // This is an adapter built from observed visible fields, not a captured API schema.
  const rooms = mergeRoomCandidates(collectRoomCandidatesFromPayload(payload, template));
  assert.equal(rooms.length, 4);
  assert.deepEqual(
    rooms.map((room) => room.price),
    [276, 319, 205, 226]
  );
  assert.equal(verifySalePlanRows(rooms, { saleRows: visibleRows }), 4);
  const selected = selectMatchingRooms(rooms, template);
  assert.deepEqual(
    selected.map((room) => room.price),
    [276, 319]
  );
  assert.deepEqual(
    selected.map((room) => room.sale_plan.breakfast),
    ['无早餐', '2份早餐']
  );
  const records = buildEligibleRoomRecords(
    template,
    { hotel_name: sample.hotelName, eligible_rooms: selected },
    {},
    template
  );
  assert.deepEqual(
    records.map((record) => record.total_price),
    [null, null]
  );
  assert.deepEqual(
    records.map((record) => record.price_details.estimated_total),
    [552, 638]
  );
  assert.equal(records[0].price_details.original, 369);
  assert.equal(records[0].price_details.settlement_verified, false);
  assert.equal(records[0].query_context.nights, 2);
  assert.deepEqual(records[0].price_details.conditions, ['黄金贵宾价', '折扣券']);
  // Lower observations choose the entire plan, even when another raw is longer.
  const lower = {
    ...selected[0],
    price: 270,
    total_price: 541,
    raw: 'lower whole observation',
    price_details: { ...selected[0].price_details, current: 270, explicit_total: 541 }
  };
  const merged = mergeRoomCandidates([selected[0], lower]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].price, 270);
  assert.equal(merged[0].raw, lower.raw);
  assert.equal(merged[0].total_price, 541);
  const conflicting = { ...visibleRows[0], current: 999 };
  verifySalePlanRows(selected, { saleRows: [conflicting, visibleRows[1]] });
  assert.equal(selected[0].dom_verification.status, 'conflict');
  assert.deepEqual(
    selectMatchingRooms(selected, template).map((room) => room.price),
    [319]
  );
  const ambiguous = collectRoomCandidatesFromPayload(
    {
      roomName: '家庭房',
      occupancy: 3,
      minPrice: 1,
      discountPrice: 93,
      payAmount: 205,
      comparingAmount: 369
    },
    template
  );
  assert.equal(ambiguous.length, 0);
  const explicit = collectRoomCandidatesFromPayload(
    {
      roomName: '家庭房',
      occupancy: 3,
      averagePrice: 276,
      totalPrice: 553,
      priceInfo: { totalPrice: 557 }
    },
    template
  )[0];
  assert.equal(explicit.price, 276);
  assert.equal(explicit.total_price, 557); // precedence, not the smaller number
  const { assertSafeWriteResult } = require('../../src/main/ai/scraper-task-input');
  const unknownMatchPayload = JSON.parse(JSON.stringify(payload));
  delete unknownMatchPayload.saleRoomMap[visibleRows[0].saleRoomKey].is_notsatisfied;
  const unknownMatch = collectRoomCandidatesFromPayload(unknownMatchPayload, template).find(
    (room) => room.sale_plan.saleRoomId === visibleRows[0].saleRoomKey
  );
  assert.equal(unknownMatch.match_details.status, 'unknown');
  verifySalePlanRows([unknownMatch], { saleRows: [{ ...visibleRows[0], matchStatus: 'partial' }] });
  assert.equal(unknownMatch.match_details.status, 'partial');
  assert.equal(unknownMatch.match_details.api_status, 'unknown');
  const partialSelected = selectMatchingRooms([unknownMatch], template);
  assert.equal(partialSelected.length, 0);
  const partialRecords = buildEligibleRoomRecords(
    template,
    { eligible_rooms: partialSelected },
    {},
    template
  );
  assert.equal(partialRecords.length, 0);
  assert.equal(
    assertSafeWriteResult({
      success: true,
      eligibleCount: partialRecords.length,
      displayPrice: 276,
      eligibleHotels: partialRecords
    }).ok,
    false
  );
  assert.equal(
    assertSafeWriteResult({
      success: true,
      eligibleCount: 1,
      eligibleHotels: [{ daily_price: 276, match_details: unknownMatch.match_details }]
    }).ok,
    false
  );
  // Compound keys are deliberately unsupported; even equality with a rateKey
  // is insufficient without evidence of its mapping. No token is retained.
  for (const saleRows of [
    [{ ...visibleRows[1], saleRoomKey: visibleRows[1].saleRoomKey + '_opaque-fixture' }],
    [visibleRows[1], visibleRows[1]]
  ]) {
    const room = {
      ...rooms[1],
      sale_plan: { ...rooms[1].sale_plan, rateKey: visibleRows[1].saleRoomKey + '_opaque-fixture' }
    };
    assert.equal(verifySalePlanRows([room], { saleRows }), 0);
    assert.equal(room.dom_verification.status, 'unverified');
    assert.equal(room.dom_verification.evidence, undefined);
    assert.doesNotMatch(JSON.stringify(room.dom_verification), /opaque-fixture/);
  }
  const unknownPricePayload = JSON.parse(JSON.stringify(payload));
  delete unknownPricePayload.saleRoomMap[visibleRows[0].saleRoomKey].averagePrice;
  const unknownPrice = collectRoomCandidatesFromPayload(unknownPricePayload, template).find(
    (room) => room.sale_plan.saleRoomId === visibleRows[0].saleRoomKey
  );
  const unknownRecord = buildEligibleRoomRecords(
    template,
    { eligible_rooms: [unknownPrice] },
    {},
    template
  )[0];
  assert.equal(unknownRecord.daily_price, null);
  assert.equal(unknownRecord.price_details.current, 286);
  assert.equal(unknownRecord.price_details.estimated_total, null);
  assert.equal(selectMatchingRooms([unknownPrice, rooms[1]], template)[0].price, 319);
  const opaquePayload = JSON.parse(JSON.stringify(payload));
  const originalId = visibleRows[0].saleRoomKey;
  opaquePayload.saleRoomMap[originalId + '_api-opaque-fixture'] =
    opaquePayload.saleRoomMap[originalId];
  delete opaquePayload.saleRoomMap[originalId];
  opaquePayload.roomList[0].subRoomList[0].skey = originalId + '_api-opaque-fixture';
  opaquePayload.roomList[0].subRoomList[0].roomToken = 'api-opaque-fixture';
  const opaqueRoom = collectRoomCandidatesFromPayload(opaquePayload, template).find(
    (room) => room.sale_plan.saleRoomId === originalId
  );
  assert.equal(opaqueRoom.sale_plan.rateKey, '');
  assert.doesNotMatch(JSON.stringify(opaqueRoom), /api-opaque-fixture/);
  const { normalizeHotelPayload } = require('../../src/main/domain/hotel-normalizer');
  const normalized = normalizeHotelPayload({ ...unknownRecord, daily_price: 286 });
  assert.equal(normalized.daily_price, null);
  const {
    getPerPersonDailyPrice,
    filterHotelsByPerPersonDailyPrice
  } = require('../src/result-price-filter');
  assert.equal(getPerPersonDailyPrice(normalized), null);
  assert.deepEqual(filterHotelsByPerPersonDailyPrice([normalized], 1).hotels, [normalized]);
  const quoted = {
    success: true,
    eligibleCount: 1,
    dailyPrice: null,
    totalPrice: null,
    displayPrice: normalized.price_details.current,
    eligibleHotels: [normalized]
  };
  assert.equal(assertSafeWriteResult(quoted).ok, true);
  const { getVisibleLoginRetryNeed } = require('../../src/main/ai/ctrip-login-retry');
  assert.equal(getVisibleLoginRetryNeed(quoted).needed, false);
  const { isSoftPriceFailureResult } = require('../src/adaptive-detail-scheduler');
  assert.equal(
    isSoftPriceFailureResult({ ...quoted, pageSnapshot: { edge_fallback_used: true } }),
    false
  );
  const { buildRunSummary } = require('../src/cli/run-summary');
  for (const reportLevel of ['normal', 'off']) {
    const summary = buildRunSummary({ ...quoted, reportLevel });
    assert.equal(summary.dailyPrice, null);
    assert.equal(summary.displayPrice, 286);
    assert.equal(assertSafeWriteResult(summary).ok, true);
  }
});

test('collectRoomCandidatesFromPayload keeps priced saleRoomMap entries even when roomList omits them', () => {
  const payload = {
    roomList: [],
    compensatedRooms: {
      roomList: []
    },
    physicRoomMap: {
      47852757: {
        id: 47852757,
        name: '高级双床间',
        faciltityInfo: {
          list: [{ title: '网络与通讯' }]
        },
        bedInfo: {
          title: '1张双人床 及 1张单人床'
        },
        areaInfo: {
          title: '28-30平方米'
        },
        windowInfo: {
          title: '有窗'
        },
        houseTypeInfo: {
          bedCount: 2
        },
        physicalFacilityList: [{ title: 'Wi-Fi免费' }],
        wifiInfo: {
          title: 'Wi-Fi免费'
        }
      }
    },
    saleRoomMap: {
      '94519069_BJMU2O': {
        id: 94519069,
        physicalRoomId: 47852757,
        bookingStatusInfo: {
          isHidePrice: false
        },
        guestCountInfo: {
          guestCount: 3
        },
        cancelInfo: {
          title: '入住当天18:00前可免费取消'
        },
        priceInfo: {
          price: 585,
          displayPrice: '¥585'
        },
        totalPriceInfo: {
          total: {
            content: '¥2338.28'
          }
        },
        tagInfoList: [{ tagTitle: '1张双人床 及 1张单人床' }, { tagTitle: '3人入住' }]
      }
    }
  };

  const rooms = collectRoomCandidatesFromPayload(payload, { room_count: 3 });
  const advancedTwin = rooms.find((room) => room.title === '高级双床间');

  assert.ok(advancedTwin);
  assert.equal(advancedTwin.standard_title, '家庭房');
  assert.equal(advancedTwin.occupancy, 3);
  assert.equal(advancedTwin.price, 585);
  assert.equal(advancedTwin.total_price, 2338.28);
  assert.match(advancedTwin.raw, /bedInfo/);
  assert.doesNotMatch(advancedTwin.raw, /faciltityInfo|physicalFacilityList|wifiInfo/);
});

test('collectRoomCandidatesFromPayload still scans saleRoomMap when roomList field is missing entirely', () => {
  const payload = {
    physicRoomMap: {
      47852757: {
        id: 47852757,
        name: '高级双床间',
        bedInfo: {
          title: '1张双人床 及 1张单人床'
        },
        houseTypeInfo: {
          bedCount: 2
        }
      }
    },
    saleRoomMap: {
      '94519069_BJMU2O': {
        id: 94519069,
        physicalRoomId: 47852757,
        bookingStatusInfo: {
          isHidePrice: false
        },
        guestCountInfo: {
          guestCount: 3
        },
        priceInfo: {
          price: 585
        }
      }
    }
  };

  const rooms = collectRoomCandidatesFromPayload(payload, { room_count: 3 });
  const advancedTwin = rooms.find((room) => room.title === '高级双床间');

  assert.ok(advancedTwin);
  assert.equal(advancedTwin.occupancy, 3);
  assert.equal(advancedTwin.price, 585);
});

test('collectRoomCandidatesFromPayload skips unreferenced saleRoomMap entries that are explicitly hidden', () => {
  const payload = {
    physicRoomMap: {
      47852757: {
        id: 47852757,
        name: '隐藏房型'
      }
    },
    saleRoomMap: {
      hiddenRoom: {
        physicalRoomId: 47852757,
        isVisible: false,
        priceInfo: {
          price: 499
        }
      }
    }
  };

  const rooms = collectRoomCandidatesFromPayload(payload, { room_count: 3 });
  assert.equal(rooms.length, 0);
});

test('collectRoomCandidatesFromPayload skips folded subRoom entries even when roomList references them', () => {
  const payload = {
    roomList: [
      {
        key: '47852757',
        subRoomList: [
          {
            skey: 'visible_room',
            key: '47852757',
            roomToken: 'VISIBLE'
          }
        ]
      },
      {
        key: '47852758',
        subRoomList: [
          {
            skey: 'folded_room',
            key: '47852758',
            roomToken: 'FOLDED',
            isFold: 1
          }
        ]
      }
    ],
    physicRoomMap: {
      47852757: {
        id: 47852757,
        name: '可见套房',
        bedInfo: {
          title: '1张1.8米大床'
        },
        houseTypeInfo: {
          bedCount: 1
        }
      },
      47852758: {
        id: 47852758,
        name: '折叠家庭房',
        bedInfo: {
          title: '1张大床 及 1张单人床'
        },
        houseTypeInfo: {
          bedCount: 2
        }
      }
    },
    saleRoomMap: {
      visible_room: {
        id: 94519069,
        physicalRoomId: 47852757,
        bookingStatusInfo: {
          isHidePrice: false
        },
        guestCountInfo: {
          guestCount: 3
        },
        cancelInfo: {
          title: '入住当天18:00前可免费取消'
        },
        priceInfo: {
          price: 888
        }
      },
      folded_room: {
        id: 94519070,
        physicalRoomId: 47852758,
        bookingStatusInfo: {
          isHidePrice: false
        },
        guestCountInfo: {
          guestCount: 3
        },
        cancelInfo: {
          title: '入住当天18:00前可免费取消'
        },
        priceInfo: {
          price: 666
        }
      }
    }
  };

  const rooms = collectRoomCandidatesFromPayload(payload, { room_count: 3 });
  const titles = rooms.map((room) => room.title);

  assert.deepEqual([...new Set(titles)], ['可见套房']);
  assert.ok(rooms.every((room) => room.title === '可见套房'));
  assert.ok(rooms.every((room) => room.price === 888));
});

test('collectRoomCandidatesFromPayload keeps folded cancellable rate plans when roomList references them', () => {
  const payload = {
    roomList: [
      {
        key: '332453605',
        subRoomList: [
          {
            key: '332453605',
            skey: 'base_non_cancel',
            roomToken: 'BASE',
            sRoomId: 1
          },
          {
            key: '332453605',
            skey: 'folded_free_cancel',
            roomToken: 'FREE',
            sRoomId: 2
          }
        ]
      }
    ],
    physicRoomMap: {
      332453605: {
        id: 332453605,
        name: '舒适大床房',
        bedInfo: {
          title: '1张1.8米大床'
        },
        houseTypeInfo: {
          bedCount: 1
        },
        windowInfo: {
          title: '有窗'
        }
      }
    },
    saleRoomMap: {
      base_non_cancel: {
        id: 1,
        physicalRoomId: 332453605,
        isFoldStatus: false,
        bookingStatusInfo: {
          isBooking: true,
          isHidePrice: false
        },
        guestCountInfo: {
          guestCount: 2
        },
        cancelInfo: {
          title: '不可取消'
        },
        priceInfo: {
          price: 352
        }
      },
      folded_free_cancel: {
        id: 2,
        physicalRoomId: 332453605,
        isFoldStatus: true,
        bookingStatusInfo: {
          isBooking: true,
          isHidePrice: false
        },
        guestCountInfo: {
          guestCount: 2
        },
        cancelInfo: {
          title: '入住当天18:00前可免费取消'
        },
        priceInfo: {
          price: 369
        }
      }
    }
  };

  const rooms = collectRoomCandidatesFromPayload(payload, { room_count: 2 });

  assert.ok(
    rooms.some(
      (room) =>
        room.title === '舒适大床房' &&
        room.price === 369 &&
        room.cancelPolicy === '入住当天18:00前可免费取消'
    )
  );
});

test('collectRoomCandidatesFromPayload skips folded full-room rate plans', () => {
  const payload = {
    roomList: [
      {
        key: '544047306',
        subRoomList: [
          {
            key: '544047306',
            skey: 'folded_full_room',
            roomToken: 'FULL',
            sRoomId: 3
          }
        ]
      }
    ],
    physicRoomMap: {
      544047306: {
        id: 544047306,
        name: '纯净双床房',
        bedInfo: {
          title: '2张1.35米双人床'
        },
        houseTypeInfo: {
          bedCount: 2
        }
      }
    },
    saleRoomMap: {
      folded_full_room: {
        id: 3,
        physicalRoomId: 544047306,
        isFoldStatus: true,
        bookingStatusInfo: {
          isBooking: false,
          isFullRoom: true,
          isHidePrice: false
        },
        reserveInfo: {
          isFullRoom: true
        },
        guestCountInfo: {
          guestCount: 2
        },
        cancelInfo: {
          title: '入住当天18:00前可免费取消'
        },
        priceInfo: {
          price: 699
        }
      }
    }
  };

  const rooms = collectRoomCandidatesFromPayload(payload, { room_count: 2 });

  assert.equal(rooms.length, 0);
});
