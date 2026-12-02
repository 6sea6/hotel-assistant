const path = require('path');
const fs = require('fs');
const { AsyncLocalStorage } = require('async_hooks');
const { isDeepStrictEqual } = require('util');
const { readStoreFile, writeJsonAtomic } = require('./atomic-json');
const { expandStoredHotels, compactHotels } = require('./hotel-groups');

const transactions = new AsyncLocalStorage();
const baselines = new WeakMap();
const clone = (value) => structuredClone(value);

function conflict() {
  const error = new Error('采集期间相关记录已被修改，本次采集未写入。已保留您的修改，请重新采集。');
  error.code = 'STORE_WRITE_CONFLICT';
  return error;
}

function mergeRecords(base, next, current) {
  if (isDeepStrictEqual(base, current)) return clone(next);
  const index = (items) => {
    const result = new Map();
    for (const item of items) {
      if (item.id === undefined || item.id === null || result.has(String(item.id)))
        throw conflict();
      result.set(String(item.id), item);
    }
    return result;
  };
  const before = index(base);
  const after = index(next);
  const latest = index(current);
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    if (isDeepStrictEqual(before.get(id), after.get(id))) continue;
    if (
      !isDeepStrictEqual(latest.get(id), before.get(id)) &&
      !isDeepStrictEqual(latest.get(id), after.get(id))
    )
      throw conflict();
    if (after.has(id)) latest.set(id, after.get(id));
    else latest.delete(id);
  }
  return [...latest.values()];
}

function mergeStoreChanges(base, next, current) {
  const merged = clone(current);
  for (const key of new Set([...Object.keys(base), ...Object.keys(next)])) {
    if (isDeepStrictEqual(base[key], next[key])) continue;
    if (key === 'hotels') {
      merged.hotels = compactHotels(
        mergeRecords(
          expandStoredHotels(base.hotels || []),
          expandStoredHotels(next.hotels || []),
          expandStoredHotels(current.hotels || [])
        )
      );
    } else if (key === 'templates') {
      merged.templates = mergeRecords(
        base.templates || [],
        next.templates || [],
        current.templates || []
      );
    } else {
      if (
        !isDeepStrictEqual(current[key], base[key]) &&
        !isDeepStrictEqual(current[key], next[key])
      )
        throw conflict();
      if (Object.hasOwn(next, key)) merged[key] = clone(next[key]);
      else delete merged[key];
    }
  }
  return merged;
}

function readCompareStore(filePath, fallback = {}) {
  const key = path.resolve(filePath);
  const transaction = transactions.getStore();
  let value;
  if (transaction) {
    if (transaction.closed) throw new Error('采集写入事务已结束');
    if (!transaction.files.has(key)) {
      const base = readStoreFile(key, fallback);
      transaction.files.set(key, {
        base,
        next: clone(base),
        dirty: false,
        existed: fs.existsSync(key)
      });
    }
    value = clone(transaction.files.get(key).next);
  } else value = readStoreFile(key, fallback);
  baselines.set(value, { key, base: clone(value), existed: fs.existsSync(key) });
  return value;
}

function saveCompareStore(filePath, value, options = {}) {
  const key = path.resolve(filePath);
  const transaction = transactions.getStore();
  const baseline = baselines.get(value);
  if (!baseline || baseline.key !== key) throw new Error('缺少写入基线，请重新读取数据');
  const next = options.fields
    ? {
        ...clone(baseline.base),
        ...Object.fromEntries(options.fields.map((name) => [name, clone(value[name])]))
      }
    : value;
  if (transaction) {
    if (transaction.closed) throw new Error('采集写入事务已结束');
    if (!transaction.files.has(key)) throw new Error('写入前必须读取数据');
    const entry = transaction.files.get(key);
    entry.next = clone(next);
    entry.dirty = true;
    return;
  }
  if (baseline.existed && !fs.existsSync(key)) throw conflict();
  const merged = mergeStoreChanges(baseline.base, next, readStoreFile(key, baseline.base));
  writeJsonAtomic(key, merged);
  for (const name of Object.keys(value)) delete value[name];
  Object.assign(value, clone(merged));
  baselines.set(value, { key, base: clone(merged), existed: true });
}

function afterStoreCommit(callback) {
  const transaction = transactions.getStore();
  if (!transaction) return callback();
  if (transaction.closed) throw new Error('采集写入事务已结束');
  transaction.afterCommit.push(callback);
}

// Keep the acknowledgement beside the price change until the external checkpoint is durable.
// This protects user edits and deletions made between a commit and a process restart.
function afterCheckpointCommit(filePath, token, digest, markProgress, pruneArchived) {
  const transaction = transactions.getStore();
  const key = filePath && path.resolve(filePath);
  const entry = key && transaction?.files.get(key);
  if (key && transaction?.files.size && !entry) throw conflict();
  if (!entry) return afterStoreCommit(markProgress);
  if (transaction.closed) throw new Error('采集写入事务已结束');
  entry.receipts ||= new Map();
  entry.pruneArchived ||= pruneArchived;
  entry.receipts.set(token, digest);
  entry.dirty = true;
  afterStoreCommit(() => {
    if (markProgress() !== false) queueReceiptCleanup(key, [[token, digest]]);
  });
}

function readCheckpointReceipts(filePath) {
  return filePath ? readStoreFile(filePath).pendingCheckpointReceipts || {} : {};
}

function removeAcknowledgedReceipts(filePath, entries) {
  const current = readStoreFile(filePath);
  const receipts = current.pendingCheckpointReceipts;
  if (!receipts) return;
  let changed = false;
  for (const [token, digest] of entries) {
    if (receipts[token] !== digest) continue;
    delete receipts[token];
    changed = true;
  }
  if (!changed) return;
  if (!Object.keys(receipts).length) delete current.pendingCheckpointReceipts;
  // Receipt cleanup changes no user data and must preserve the pre-commit backup.
  writeJsonAtomic(filePath, current, { backup: false });
}

function cleanupCheckpointReceipts(filePath, entries) {
  try {
    removeAcknowledgedReceipts(filePath, entries);
  } catch (error) {
    console.warn('任务进度已保存，提交回执将在下次恢复时清理：', error.message);
  }
}

function queueReceiptCleanup(filePath, entries) {
  if (!entries.length) return;
  const transaction = transactions.getStore();
  if (!transaction) return cleanupCheckpointReceipts(filePath, entries);
  const key = path.resolve(filePath);
  if (!transaction.receiptCleanup.has(key)) transaction.receiptCleanup.set(key, new Map());
  const pending = transaction.receiptCleanup.get(key);
  for (const [token, digest] of entries) pending.set(token, digest);
}

function isStoreTransactionActive() {
  return Boolean(transactions.getStore() && !transactions.getStore().closed);
}

function afterStoreTransaction(callback) {
  const transaction = transactions.getStore();
  if (!transaction || transaction.closed) return callback();
  transaction.onEnd.push(callback);
}

async function withStoreTransaction(operation, options = {}) {
  if (isStoreTransactionActive()) return operation();
  const transaction = {
    files: new Map(),
    receiptCleanup: new Map(),
    afterCommit: [],
    onEnd: [],
    closed: false
  };
  return transactions.run(transaction, async () => {
    try {
      const result = await operation();
      if (options.signal?.aborted) {
        const error = new Error('任务已取消，暂存结果未写入');
        error.name = 'AbortError';
        throw error;
      }
      if (
        result?.status === 'cancelled' ||
        result?.status === 'failed' ||
        (result?.success === false && !['paused', 'partial'].includes(result.status))
      ) {
        // Preserve structured diagnostics (for example a login retry with writeSkipped),
        // but discard every staged write and progress callback on an unsuccessful run.
        return result;
      }
      const writes = [...transaction.files].filter(([, entry]) => entry.dirty);
      if (writes.length > 1) throw new Error('一次采集只能提交一个数据文件');
      // No await between reading current state, conflict detection and atomic commit.
      for (const [filePath, entry] of writes) {
        options.beforeCommit?.(filePath);
        if (entry.existed && !fs.existsSync(filePath)) throw conflict();
        const merged = mergeStoreChanges(
          entry.base,
          entry.next,
          readStoreFile(filePath, entry.base)
        );
        if (entry.receipts?.size) {
          if (merged.pendingCheckpointReceipts)
            entry.pruneArchived?.(merged.pendingCheckpointReceipts);
          merged.pendingCheckpointReceipts = {
            ...merged.pendingCheckpointReceipts,
            ...Object.fromEntries(entry.receipts)
          };
        }
        writeJsonAtomic(filePath, merged);
        options.onCommitted?.(filePath);
      }
      transaction.closed = true;
      for (const callback of transaction.afterCommit) {
        try {
          callback();
        } catch (error) {
          // Data is durable. A failed progress marker must never undo it or report a failed save.
          console.warn('数据已保存，但任务进度标记更新失败；恢复时将重新核验：', error.message);
        }
      }
      for (const [filePath, entries] of transaction.receiptCleanup)
        cleanupCheckpointReceipts(filePath, entries);
      return result;
    } finally {
      transaction.closed = true;
      transaction.files.clear();
      transaction.afterCommit.length = 0;
      for (const callback of transaction.onEnd) callback();
    }
  });
}

module.exports = {
  readCompareStore,
  saveCompareStore,
  mergeStoreChanges,
  withStoreTransaction,
  isStoreTransactionActive,
  afterStoreCommit,
  afterCheckpointCommit,
  readCheckpointReceipts,
  queueReceiptCleanup,
  afterStoreTransaction
};
