const { emitScraperEvent } = require('./scraper-task-input');
const { isStoreTransactionActive } =
  require('../shared-compare-app').requireSharedCompareAppModule('store-transaction.js');

// Retain the exported names for callers; rollback now discards a staged transaction.
async function createWriteRollbackSnapshot(_scraperPath, rollbackState = {}) {
  if (rollbackState.created) {
    return rollbackState;
  }

  if (!isStoreTransactionActive()) throw new Error('采集写入必须在事务中执行');
  rollbackState.created = true;
  rollbackState.restored = false;

  return rollbackState;
}

function restoreWriteRollbackSnapshot(rollbackState = {}, context = {}) {
  if (!rollbackState.created || rollbackState.restored) {
    return null;
  }

  // Throwing out of withStoreTransaction discards staged changes. Never restore a whole file.
  emitScraperEvent(context, 'write:rollback-start', '任务已取消，正在丢弃本次暂存结果');

  rollbackState.restored = true;
  const result = {
    restored: true,
    staged: true
  };
  emitScraperEvent(context, 'write:rollback-done', '已丢弃本次暂存结果，保留手动修改', result);

  return result;
}

module.exports = {
  createWriteRollbackSnapshot,
  restoreWriteRollbackSnapshot
};
