const { requireSharedCompareAppModule } = require('./shared-module');
const { BASE_COMPARE_APP_SETTINGS, DEPRECATED_COMPARE_APP_SETTING_KEYS } =
  requireSharedCompareAppModule('constants.js');
const { createDefaultStore } = require('../constants');
const { readCompareStore, saveCompareStore } =
  requireSharedCompareAppModule('store-transaction.js');
const { getCompareAppDataFolder, getCompareAppPaths } = require('./path-resolver');

function getCompareAppStorePath(options = {}) {
  return getCompareAppPaths(options).storePath;
}

function loadCompareAppStore(options = {}) {
  const filePath = getCompareAppStorePath(options);
  const store = readCompareStore(filePath, createDefaultStore());
  const normalizedSettings = {
    ...BASE_COMPARE_APP_SETTINGS,
    ...((store && store.settings) || {})
  };
  for (const key of DEPRECATED_COMPARE_APP_SETTING_KEYS) {
    delete normalizedSettings[key];
  }

  // Defaults are a read view. A collector must not migrate or replace user settings.
  store.settings = normalizedSettings;

  return store;
}

function saveCompareAppStore(store, options = {}) {
  saveCompareStore(getCompareAppStorePath(options), store, { fields: ['hotels'] });
}

module.exports = {
  getCompareAppDataFolder,
  getCompareAppStorePath,
  loadCompareAppStore,
  saveCompareAppStore
};
