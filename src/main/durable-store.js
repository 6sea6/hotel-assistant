const Store = require('electron-store');
const { writeJsonAtomic } =
  require('./shared-compare-app').requireSharedCompareAppModule('atomic-json.js');

// Conf's setter invokes _write before notifying observers. Keep that ordering, but
// remove its non-atomic EXDEV fallback and preserve the previous valid JSON.
// @ts-expect-error Conf exposes this runtime hook but declares it private; integration tests guard it.
class DurableStore extends Store {
  _write(value) {
    writeJsonAtomic(this.path, value);
  }
}

module.exports = DurableStore;
