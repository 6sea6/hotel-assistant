const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { reportDigest, sanitizeSensitiveData } = require('./utils');
const { normalizeDailyPriceLimit } = require('./result-price-filter');
const { extractCtripUrlsFromInput } = require('./ctrip-url');
const { pickCtripUrlFilterSettings } = require('./ctrip-url-filters');
const {
  afterStoreCommit,
  afterStoreTransaction,
  afterCheckpointCommit,
  readCheckpointReceipts,
  queueReceiptCleanup
} = require('./compare-app/shared-module').requireSharedCompareAppModule('store-transaction.js');

function fingerprint(value) {
  const normalize = (item) =>
    Array.isArray(item)
      ? item.map(normalize)
      : item && typeof item === 'object'
        ? Object.fromEntries(
            Object.keys(item)
              .sort()
              .map((key) => [key, normalize(item[key])])
          )
        : item;
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(normalize(value)))
    .digest('hex');
}

function canRestoreRoomResult(item) {
  return (
    item?.result?.success === true &&
    (item.result.writeCommitted ||
      Number(item.result.templateSnapshot?.effectiveTemplate?.room_count) !== 3 ||
      item.threePersonQuoteChecked === true)
  );
}

function atomicJson(filename, value) {
  fs.writeFileSync(filename + '.tmp', JSON.stringify(value), 'utf8');
  fs.renameSync(filename + '.tmp', filename);
}

function pruneArchivedReceipts(directory, storePath, receipts) {
  // A crash may have left receipts after the terminal manifest was saved. Only
  // retire those tasks; a missing or unreadable manifest can still be resumable.
  const archived = new Map();
  for (const token of Object.keys(receipts)) {
    const id = /^([a-zA-Z0-9_-]{1,160}):[a-f0-9]{64}$/.exec(token)?.[1];
    if (!id) continue;
    if (!archived.has(id)) {
      let sealed = false;
      try {
        const manifest = JSON.parse(
          fs.readFileSync(path.join(directory, id, 'manifest.json'), 'utf8')
        );
        sealed = manifest.finished === true && manifest.storeIdentity === storePath;
      } catch {
        // Keep the receipt until the manifest can be verified.
      }
      archived.set(id, sealed);
    }
    if (archived.get(id)) delete receipts[token];
  }
}

function checkpointSelection(args, template, address) {
  return {
    address,
    urls: extractCtripUrlsFromInput({
      ...args,
      url: args.url || args.ctrip_url || args['ctrip-url'] || template.ctrip_url
    }),
    listUrlFilters: pickCtripUrlFilterSettings(args),
    priceLimit: normalizeDailyPriceLimit(
      args.perPersonDailyPriceMax ?? args['per-person-daily-price-max']
    )
  };
}

function savedKeys(directory, manifest) {
  if (manifest.version === 2)
    return fs
      .readdirSync(directory)
      .filter((f) => /^[a-f0-9]{64}\.json$/.test(f))
      .map((f) => f.slice(0, -5));
  return manifest.completedKeys;
}

function loadEntry(
  directory,
  key,
  { materializeLegacy = false, requireReport = false, committedDigest } = {}
) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('任务进度文件损坏');
  try {
    const value = JSON.parse(fs.readFileSync(path.join(directory, key + '.json'), 'utf8'));
    if (committedDigest && value?.result) {
      const legacyDigest =
        !value.result.outputDigest &&
        value.outputPayload &&
        reportDigest(JSON.stringify(value.outputPayload));
      if (
        committedDigest !== key &&
        committedDigest !== (value.result.outputDigest || legacyDigest)
      ) {
        throw new Error('断点报价与酒店库的提交回执不一致，请作为新任务执行。');
      }
      value.result.writeCommitted = true;
    }
    if (!canRestoreRoomResult(value)) return null;
    const result = value.result;
    if (result.writeCommitted) return value;
    if (!result.outputPath) {
      const needsWrite = result.eligibleCount > 0 || result.postFilter?.removedCount > 0;
      return requireReport && (result.reportLevel === 'off' || needsWrite) ? null : value;
    }
    if (typeof result.outputPath !== 'string') return null;
    if (result.outputDigest) {
      const bytes = fs.readFileSync(result.outputPath);
      if (reportDigest(bytes) !== result.outputDigest) return null;
      value.outputPayload = JSON.parse(bytes.toString('utf8'));
    } else {
      // Older checkpoints saved the reviewed document inside the entry. Their
      // public report filename was shared across runs and is never trusted.
      if (!Array.isArray(value.outputPayload?.hotels)) return null;
      if (materializeLegacy) {
        result.outputPath = path.join(directory, 'recovered-' + key + '.json');
        const bytes = JSON.stringify(value.outputPayload);
        fs.writeFileSync(result.outputPath + '.tmp', bytes, 'utf8');
        fs.renameSync(result.outputPath + '.tmp', result.outputPath);
        result.outputDigest = reportDigest(bytes);
      }
    }
    return value;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

class TaskCheckpoint {
  constructor(directory, id, query, resume = false, options = {}) {
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) throw new Error('无效的恢复任务编号');
    this.id = id;
    this.directory = path.join(directory, id);
    this.queryHash = fingerprint(query);
    this.refreshQueries = query?.kind === 'refresh' ? query.queries : null;
    this.completed = new Map();
    this.invalidatedKeys = new Set();
    this.startedAt = Date.now();
    this.pausedDurationMs = 0;
    this.unmeasuredDurationMs = 0;
    this.expandedInputs = null;
    this.enabled = resume;
    this.storeIdentity = options.storeIdentity;
    this.selectionHash = options.selection && fingerprint(options.selection);
    if (resume) {
      if (options.exclusiveResume) this.acquireClaim();
      try {
        const saved = JSON.parse(
          fs.readFileSync(path.join(this.directory, 'manifest.json'), 'utf8')
        );
        if (saved.finished) {
          options.onFinished?.(this.id);
          throw new Error('该批量任务已经结束，请作为新任务执行。');
        }
        if (saved.storeIdentity && saved.storeIdentity !== this.storeIdentity)
          throw new Error('恢复任务的数据目录已变化，请作为新任务执行。');
        if (this.refreshQueries && Array.isArray(saved.refreshQueries)) {
          this.refreshQueries = saved.refreshQueries;
          this.queryHash = fingerprint({ ...query, queries: this.refreshQueries });
        }
        if (saved.queryHash !== this.queryHash)
          throw new Error('查询条件已变化，请作为新任务执行。');
        const legacySelection = options.selection && !saved.selectionHash;
        if (saved.selectionHash && saved.selectionHash !== this.selectionHash)
          throw new Error('批量采集的输入或筛选条件已变化，请作为新任务执行。');
        if (legacySelection) {
          const frozen = saved.expandedInputs;
          const recordedFilters = frozen?.summary?.ctripUrlFilterSettings ?? null;
          const changedInput =
            !options.selection.address &&
            frozen?.requestedUrls?.length &&
            fingerprint(frozen.requestedUrls) !== fingerprint(options.selection.urls);
          if (
            changedInput ||
            fingerprint(recordedFilters) !== fingerprint(options.selection.listUrlFilters)
          )
            throw new Error('旧任务的列表输入或筛选条件无法核对，请作为新任务执行。');
        }
        this.resumedAt = Date.now();
        this.previousPausedAt = saved.pausedAt;
        this.expandedInputs = saved.expandedInputs;
        this.startedAt = saved.startedAt || this.startedAt;
        this.pausedDurationMs =
          (saved.pausedDurationMs || 0) + Math.max(0, Date.now() - (saved.pausedAt || Date.now()));
        this.unmeasuredDurationMs = saved.unmeasuredDurationMs || 0;
        if (!Number.isFinite(saved.pausedAt)) {
          // Prior work cannot be distinguished from downtime after an abrupt exit.
          const attemptStart = Number.isFinite(options.attemptStartedAtMs)
            ? Math.min(options.attemptStartedAtMs, this.resumedAt)
            : this.resumedAt;
          this.unmeasuredDurationMs = Math.max(
            0,
            attemptStart - this.startedAt - this.pausedDurationMs
          );
        }
        const receipts = readCheckpointReceipts(this.storeIdentity);
        const acknowledged = [];
        const keys = new Set(savedKeys(this.directory, saved));
        if (saved.version !== 2) {
          // Old manifests owned only the explicitly indexed files. Do not adopt
          // orphaned entries when switching to the directory-based index.
          for (const name of fs.readdirSync(this.directory)) {
            if (/^[a-f0-9]{64}\.json$/.test(name) && !keys.has(name.slice(0, -5)))
              this.invalidatedKeys.add(name.slice(0, -5));
          }
        }
        for (const key of keys) {
          const token = id + ':' + key;
          const item = loadEntry(this.directory, key, {
            materializeLegacy: true,
            requireReport: options.requireReport,
            committedDigest: receipts[token]
          });
          if (item && receipts[token]) {
            try {
              if (writeCheckpointMarker(directory, id, key))
                acknowledged.push([token, receipts[token]]);
            } catch (error) {
              console.warn('已从酒店库确认该项提交，暂未更新断点标记：', error.message);
            }
          }
          if (!item) {
            this.invalidatedKeys.add(key);
            continue;
          }
          if (legacySelection) {
            const filter = item.result.postFilter || item.outputPayload?.post_filter;
            const oldLimit = normalizeDailyPriceLimit(filter?.perPersonDailyPriceMax);
            if (
              oldLimit !== options.selection.priceLimit ||
              (filter?.active && oldLimit === null) ||
              (!filter && !item.result.writeCommitted)
            ) {
              if (item.result.writeCommitted)
                throw new Error('已写入酒店的原价格筛选条件与当前条件不符，请作为新任务执行。');
              this.invalidatedKeys.add(key);
              continue;
            }
          }
          this.completed.set(key, item);
        }
        if (
          Object.keys(receipts).some(
            (token) => token.startsWith(id + ':') && !this.completed.has(token.slice(id.length + 1))
          )
        ) {
          throw new Error('酒店库已有提交回执，但对应任务进度缺失，请作为新任务执行。');
        }
        queueReceiptCleanup(this.storeIdentity, acknowledged);
      } catch (error) {
        this.releaseClaim();
        throw error;
      }
    }
  }
  acquireClaim() {
    if (this.claimPath) return;
    if (!this.enabled) {
      fs.mkdirSync(path.dirname(this.directory), { recursive: true });
      // Refuse to adopt files from a different run which reused an explicit ID.
      fs.mkdirSync(this.directory);
    }
    // Publish our own unique claim before scanning. Two simultaneous contenders
    // can both back off, but cannot both pass the scan. A killed process cannot
    // hold the task indefinitely, and a contender never removes another live claim.
    const mine = 'active-' + process.pid + '-' + crypto.randomUUID();
    this.claimPath = path.join(this.directory, mine);
    fs.writeFileSync(this.claimPath, '', { flag: 'wx' });
    try {
      for (const name of fs.readdirSync(this.directory)) {
        const match = /^active-(\d+)-[a-f0-9-]{36}$/.exec(name);
        if (!match || name === mine) continue;
        try {
          process.kill(Number(match[1]), 0);
        } catch (error) {
          if (error.code === 'ESRCH') {
            fs.rmSync(path.join(this.directory, name), { force: true });
            continue;
          }
          if (error.code !== 'EPERM') throw error;
        }
        throw new Error('该批量任务正在执行，暂不能重复恢复。');
      }
    } catch (error) {
      this.releaseClaim();
      throw error;
    }
  }
  releaseClaim() {
    if (!this.claimPath) return;
    try {
      fs.rmSync(this.claimPath, { force: true });
    } catch (error) {
      console.warn('释放批量任务占用标记失败：', error.message);
    }
    this.claimPath = null;
  }
  endRun() {
    if (this.claimPath) afterStoreTransaction(() => this.releaseClaim());
  }
  beginBatch(expandedInputs) {
    this.acquireClaim();
    this.expandedInputs = expandedInputs;
    this.pausedAt = null;
    this.enabled = true;
    this.writeManifest();
  }
  finishBatch() {
    afterStoreCommit(() => {
      atomicJson(path.join(this.directory, 'manifest.json'), {
        version: 2,
        finished: true,
        storeIdentity: this.storeIdentity
      });
      for (const key of this.completed.keys())
        fs.rmSync(path.join(this.directory, key + '.json'), { force: true });
    });
  }
  getRefreshWork(currentQueries) {
    const current = new Map(currentQueries.map((query) => [query.url, query]));
    const committed = new Map();
    for (const { result } of this.completed.values()) {
      if (result.writeCommitted) committed.set(result.requestedUrl || result.resolvedUrl, result);
    }
    const pendingUrls = [];
    const committedResults = [];
    for (const query of this.refreshQueries) {
      if (committed.has(query.url)) {
        committedResults.push(committed.get(query.url));
      } else {
        const existing = current.get(query.url);
        if (!existing || fingerprint(existing) !== fingerprint(query))
          throw new Error('待更新宾馆的查询条件已变化，请作为新任务执行。');
        pendingUrls.push(query.url);
      }
    }
    return { pendingUrls, committedResults };
  }
  get(key) {
    const item = this.completed.get(key);
    if (!item) return null;
    const value = structuredClone(item);
    value.result.restoredFromCheckpoint = true;
    value.result.resumedFromCheckpoint = value.result.writeCommitted === true;
    return value;
  }
  record(key, preparedResult) {
    const result = preparedResult.result;
    if (
      result?.success !== true ||
      result.accessIssue ||
      result.pageSnapshot?.spider_error_codes?.includes(203) ||
      result.pageSnapshot?.sources?.some((source) => source.spider_error_codes?.includes(203)) ||
      result.pageSnapshot?.login_required ||
      !result.pageSnapshot?.capture_complete
    )
      return;
    if (Number(result.templateSnapshot?.effectiveTemplate?.room_count) === 3)
      preparedResult.threePersonQuoteChecked = true;
    if (this.enabled) this.writeEntry(key, preparedResult);
    this.completed.set(key, preparedResult);
  }
  markWritten(key) {
    const value = this.completed.get(key);
    if (!value) return;
    afterCheckpointCommit(
      this.storeIdentity,
      this.id + ':' + key,
      value.result.outputDigest || key,
      () => {
        value.result.writeCommitted = true;
        if (this.enabled) this.writeEntry(key, value);
        return true;
      },
      (receipts) =>
        pruneArchivedReceipts(path.dirname(this.directory), this.storeIdentity, receipts)
    );
  }
  writeEntry(key, value) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('任务进度文件损坏');
    const filename = path.join(this.directory, `${key}.json`);
    const entry = value.result.outputDigest ? { ...value, outputPayload: undefined } : value;
    atomicJson(filename, sanitizeSensitiveData(entry));
  }
  writeManifest() {
    const filename = path.join(this.directory, 'manifest.json');
    // A migrated manifest must not make an obsolete legacy quote eligible if
    // this process exits before the replacement quote is collected.
    for (const key of this.invalidatedKeys)
      if (!this.completed.has(key))
        fs.rmSync(path.join(this.directory, key + '.json'), { force: true });
    this.invalidatedKeys.clear();
    atomicJson(filename, {
      version: 2,
      storeIdentity: this.storeIdentity,
      startedAt: this.startedAt,
      pausedAt: this.pausedAt || null,
      pausedDurationMs: this.pausedDurationMs,
      unmeasuredDurationMs: this.unmeasuredDurationMs,
      queryHash: this.queryHash,
      selectionHash: this.selectionHash,
      ...(this.refreshQueries && { refreshQueries: this.refreshQueries }),
      expandedInputs: sanitizeSensitiveData(this.expandedInputs)
    });
  }
  pause(expandedInputs) {
    this.pausedAt = Date.now();
    const needsInitialEntries = !this.enabled;
    this.acquireClaim();
    this.enabled = true;
    this.expandedInputs = expandedInputs || this.expandedInputs;
    if (needsInitialEntries) for (const [key, value] of this.completed) this.writeEntry(key, value);
    this.writeManifest();
    this.endRun();
  }
}

function markCheckpointWritten(directory, id, key, storePath, outputDigest) {
  return afterCheckpointCommit(
    storePath,
    id + ':' + key,
    outputDigest || key,
    () => writeCheckpointMarker(directory, id, key),
    (receipts) => pruneArchivedReceipts(directory, storePath, receipts)
  );
}

function readPendingDetailUrl(directory, id) {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id || '')) return '';
  const folder = path.join(directory, id);
  const manifest = path.join(folder, 'manifest.json');
  if (!fs.existsSync(manifest)) return '';
  const saved = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const inputs = saved.expandedInputs?.hotelInputs;
  if (!Array.isArray(inputs) || !inputs.length) return '';
  const collected = new Set();
  for (const key of savedKeys(folder, saved)) {
    const item = loadEntry(folder, key);
    if (item) collected.add(item.result.resolvedUrl);
  }
  return inputs.find((item) => item.url && !collected.has(item.url))?.url || '';
}

function writeCheckpointMarker(directory, id, key) {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id || '') || !/^[a-f0-9]{64}$/.test(key || '')) return;
  const filename = path.join(directory, id, `${key}.json`);
  if (!fs.existsSync(filename)) {
    const manifest = path.join(directory, id, 'manifest.json');
    return (
      fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, 'utf8')).finished === true
    );
  }
  const value = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (value.result.writeCommitted) return true;
  value.result.writeCommitted = true;
  fs.writeFileSync(`${filename}.tmp`, JSON.stringify(value), 'utf8');
  fs.renameSync(`${filename}.tmp`, filename);
  return true;
}

module.exports = {
  TaskCheckpoint,
  checkpointSelection,
  fingerprint,
  markCheckpointWritten,
  readPendingDetailUrl
};
