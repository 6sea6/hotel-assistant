const Store = require('./durable-store');
const path = require('path');
const { recoverStoreFile } =
  require('./shared-compare-app').requireSharedCompareAppModule('atomic-json.js');
const { APP_CONFIG, getPaths } = require('./config');
const { DataFolderManager } = require('./utils');

class StoreManager {
  constructor() {
    this.store = null;
    this.initialized = false;
    this.dataFolderManager = new DataFolderManager();
  }

  recoverDataFile(cwd, name) {
    const recovery = recoverStoreFile(path.join(cwd, `${name}.json`));
    if (recovery) {
      const { dialog } = require('electron');
      dialog.showMessageBoxSync({
        type: 'warning',
        title: '数据已从备份恢复',
        message: '原数据文件损坏或缺失，已恢复最近一次有效备份。请检查最近的修改。',
        detail: recovery.damagedPath
          ? `损坏文件已保留：${recovery.damagedPath}`
          : `备份文件：${recovery.backupPath}`
      });
    }
  }

  // 懒加载初始化 store
  initialize() {
    if (!this.initialized) {
      const paths = getPaths();
      const dataFolder = this.dataFolderManager.getDataFolderPath();
      this.dataFolderManager.ensureDataFolder(dataFolder);

      this.recoverDataFile(dataFolder, paths.STORE_NAME);

      this.store = new Store({
        name: paths.STORE_NAME,
        cwd: dataFolder,
        defaults: APP_CONFIG.STORE_DEFAULTS
      });

      this.initialized = true;
    }
    return this.store;
  }

  // 获取 store 实例
  getStore() {
    return this.initialize();
  }

  // 重新初始化（用于数据路径变更）
  reinitialize(cwd) {
    const paths = getPaths();
    this.recoverDataFile(cwd, paths.STORE_NAME);
    this.store = new Store({
      name: paths.STORE_NAME,
      cwd: cwd,
      defaults: APP_CONFIG.STORE_DEFAULTS
    });
    this.initialized = true;
    return this.store;
  }

  // 获取数据文件夹管理器
  getDataFolderManager() {
    return this.dataFolderManager;
  }
}

module.exports = new StoreManager();
