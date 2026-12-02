const crypto = require('crypto');

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])])
  );
}

function captureKey(url, template, epoch = 0, matchingOptions = {}) {
  const query = new URL(url);
  query.hash = '';
  query.searchParams.sort();
  const semanticTemplate = Object.fromEntries(
    Object.entries(template).filter(
      ([key]) =>
        !/^(edge_|browser_|created_at|updated_at|template_name|template_id|id$|name$)/.test(key)
    )
  );
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify(
        canonical({
          url: query.toString(),
          template: semanticTemplate,
          epoch,
          matchingOptions
        })
      )
    )
    .digest('hex');
}

function rawCaptureKey(url, template, epoch = 0) {
  const queryTemplate = { ...template };
  // These rules are applied to the complete captured room set locally.
  for (const key of ['room_type', 'room_types', 'roomTypes', 'destination'])
    delete queryTemplate[key];
  return captureKey(url, queryTemplate, epoch);
}

function detailCheckpointKey(url, template, matchingOptions) {
  return captureKey(url, { ...template, ctrip_url: url }, 0, matchingOptions);
}

function isRawCaptureComplete(value) {
  const snapshot = value?.page_snapshot;
  return Boolean(
    !value?.accessIssue &&
    !snapshot?.login_required &&
    (snapshot?.raw_capture_complete ?? snapshot?.capture_complete)
  );
}

class TaskCaptureCache {
  constructor() {
    this.entries = new Map();
    this.scopedResults = new Map();
    this.hits = 0;
  }
  async getOrCollect(key, collect, scope = key) {
    const existing = this.entries.get(key);
    if (existing) {
      const shared = await existing.promise;
      if (
        existing.scope === scope ||
        isRawCaptureComplete(shared) ||
        shared.accessIssue ||
        shared.page_snapshot?.login_required
      ) {
        this.hits += 1;
        return structuredClone(shared);
      }
      // A different room rule must collect its own missing plans. Wait for the
      // first result before starting another capture in case it covers both.
      return this.getOrCollect(key, collect, scope);
    }
    const scoped = this.scopedResults.get(key)?.get(scope);
    if (scoped) {
      this.hits += 1;
      return structuredClone(scoped);
    }
    const promise = Promise.resolve().then(collect);
    const entry = { scope, promise };
    this.entries.set(key, entry);
    try {
      const value = await promise;
      if (this.entries.get(key) === entry && !isRawCaptureComplete(value)) {
        this.entries.delete(key);
        if (
          value.page_snapshot?.capture_complete &&
          !value.page_snapshot.login_required &&
          !value.accessIssue
        ) {
          if (!this.scopedResults.has(key)) this.scopedResults.set(key, new Map());
          this.scopedResults.get(key).set(scope, value);
        }
      }
      return structuredClone(value);
    } catch (error) {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw error;
    }
  }
  clear() {
    this.entries.clear();
    this.scopedResults.clear();
  }
}

module.exports = {
  TaskCaptureCache,
  captureKey,
  detailCheckpointKey,
  rawCaptureKey,
  isRawCaptureComplete
};
