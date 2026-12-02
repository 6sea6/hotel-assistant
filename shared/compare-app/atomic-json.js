const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

function parseStore(text) {
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('数据文件必须包含 JSON 对象');
  }
  return value;
}

// Never fall back to truncating the destination, including on Windows rename failures.
function replaceFile(filePath, text, io = fs) {
  io.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  let descriptor;
  try {
    descriptor = io.openSync(temporaryPath, 'wx', 0o600);
    io.writeFileSync(descriptor, text, 'utf8');
    io.fsyncSync(descriptor);
    io.closeSync(descriptor);
    descriptor = undefined;
    io.renameSync(temporaryPath, filePath);
  } finally {
    if (descriptor !== undefined) io.closeSync(descriptor);
    if (io.existsSync(temporaryPath)) io.unlinkSync(temporaryPath);
  }
}

function writeJsonAtomic(filePath, value, options = {}) {
  const io = options.io || fs;
  const text = JSON.stringify(value, null, 2);
  parseStore(text);
  if (options.backup !== false && io.existsSync(filePath)) {
    const previous = io.readFileSync(filePath, 'utf8');
    parseStore(previous); // Do not replace a valid backup with a damaged primary file.
    replaceFile(`${filePath}.bak`, previous, io);
  }
  replaceFile(filePath, text, io);
}

function readStoreFile(filePath, fallback = {}) {
  try {
    return parseStore(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return structuredClone(fallback);
    throw new Error(`数据文件无法读取，未覆盖原文件：${filePath}。请从备份恢复。`, {
      cause: error
    });
  }
}

function recoverStoreFile(filePath) {
  if (!fs.existsSync(filePath) && !fs.existsSync(`${filePath}.bak`)) return null;
  try {
    parseStore(fs.readFileSync(filePath, 'utf8'));
    return null;
  } catch (error) {
    // Permission/device errors are not evidence of corrupt data.
    if (error.code && error.code !== 'ENOENT') throw error;
    const backup = fs.readFileSync(`${filePath}.bak`, 'utf8');
    parseStore(backup);
    const damagedPath = fs.existsSync(filePath) ? `${filePath}.${randomUUID()}.corrupt` : '';
    if (damagedPath) fs.copyFileSync(filePath, damagedPath, fs.constants.COPYFILE_EXCL);
    replaceFile(filePath, backup);
    return { filePath, backupPath: `${filePath}.bak`, damagedPath };
  }
}

module.exports = { writeJsonAtomic, readStoreFile, recoverStoreFile };
