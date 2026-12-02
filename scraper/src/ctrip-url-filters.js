const { requireSharedCompareAppModule } = require('./compare-app/shared-module');

const filters = requireSharedCompareAppModule('ctrip-url-filters.js');
const { hasCtripUrlFilterSettings, normalizeCtripUrlFilterSettings } = filters;

function pickCtripUrlFilterSettings(rawInput = {}) {
  const nested =
    rawInput.listUrlFilters ||
    rawInput.ctripUrlFilters ||
    rawInput.ctripListFilters ||
    rawInput.urlFilters ||
    null;
  if (nested && typeof nested === 'object' && hasCtripUrlFilterSettings(nested)) {
    return normalizeCtripUrlFilterSettings(nested);
  }

  const topLevel = {};
  [
    'priceMin',
    'priceMax',
    'starLevels',
    'sortMode',
    'freeCancel',
    'reviewCountMin',
    'ctripScoreMin',
    'accommodationTypeMode',
    'accommodationTypes',
    'roomTypes',
    'roomFeatures',
    'featureThemes'
  ].forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(rawInput, key)) {
      topLevel[key] = rawInput[key];
    }
  });

  return hasCtripUrlFilterSettings(topLevel) ? normalizeCtripUrlFilterSettings(topLevel) : null;
}

module.exports = { ...filters, pickCtripUrlFilterSettings };
