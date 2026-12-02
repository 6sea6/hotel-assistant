const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  writeJsonAtomic,
  readStoreFile,
  recoverStoreFile
} = require('../shared/compare-app/atomic-json');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-hotel-json-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'hotel-data.json');
}

test('atomic replacement preserves previous valid data as backup', (t) => {
  const file = fixture(t);
  writeJsonAtomic(file, { hotels: [1] });
  writeJsonAtomic(file, { hotels: [2] });
  assert.deepEqual(readStoreFile(file), { hotels: [2] });
  assert.deepEqual(readStoreFile(`${file}.bak`), { hotels: [1] });
});

for (const operation of ['writeFileSync', 'fsyncSync', 'renameSync']) {
  test(`atomic ${operation} failure preserves primary and cleans temporary files`, (t) => {
    const file = fixture(t);
    writeJsonAtomic(file, { hotels: [1] });
    const io = Object.create(fs);
    io[operation] = () => {
      throw Object.assign(new Error('disk fault'), { code: 'ENOSPC' });
    };
    assert.throws(
      () => writeJsonAtomic(file, { hotels: [2] }, { io, backup: false }),
      /disk fault/
    );
    assert.deepEqual(readStoreFile(file), { hotels: [1] });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['hotel-data.json']);
  });
}

test('corrupt primary recovers valid backup and preserves damaged bytes', (t) => {
  const file = fixture(t);
  writeJsonAtomic(file, { hotels: [1] });
  writeJsonAtomic(file, { hotels: [2] });
  fs.writeFileSync(file, '{broken');
  const result = recoverStoreFile(file);
  assert.deepEqual(readStoreFile(file), { hotels: [1] });
  assert.equal(fs.readFileSync(result.damagedPath, 'utf8'), '{broken');
  assert.equal(recoverStoreFile(file), null);
});

test('missing primary recovers backup rather than opening an empty store', (t) => {
  const file = fixture(t);
  writeJsonAtomic(`${file}.bak`, { hotels: [1] });
  assert.ok(recoverStoreFile(file));
  assert.deepEqual(readStoreFile(file), { hotels: [1] });
});

test('invalid primary and backup are preserved and recovery fails closed', (t) => {
  const file = fixture(t);
  fs.writeFileSync(file, '{primary');
  fs.writeFileSync(`${file}.bak`, '{backup');
  assert.throws(() => recoverStoreFile(file));
  assert.throws(() => writeJsonAtomic(file, {}));
  assert.equal(fs.readFileSync(file, 'utf8'), '{primary');
  assert.equal(fs.readFileSync(`${file}.bak`, 'utf8'), '{backup');
});

test('process exit before rename leaves original data readable on restart', (t) => {
  const file = fixture(t);
  writeJsonAtomic(file, { hotels: [1] });
  const child = spawnSync(process.execPath, [
    '-e',
    `
    const fs = require('fs');
    const { writeJsonAtomic } = require(process.argv[1]);
    const io = Object.create(fs);
    io.renameSync = () => process.exit(17);
    writeJsonAtomic(process.argv[2], { hotels: [2] }, { io, backup: false });
  `,
    require.resolve('../shared/compare-app/atomic-json'),
    file
  ]);
  assert.equal(child.status, 17);
  assert.equal(recoverStoreFile(file), null);
  assert.deepEqual(readStoreFile(file), { hotels: [1] });
});
