const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const projectRoot = path.resolve(__dirname, '..');

function readProjectFile(relativePath) {
  return fs.readFileSync(path.join(projectRoot, relativePath), 'utf-8');
}

test('virtual hotel adapter relies on native scrollbars instead of custom wheel handling', () => {
  const adapter = readProjectFile('src/renderer/modules/hotel-list-virtual-adapter.js');

  assert.match(adapter, /addEventListener\('scroll'/);
  assert.doesNotMatch(adapter, /addEventListener\('wheel'/);
  assert.doesNotMatch(adapter, /virtual-scroll-native-hidden/);
  assert.doesNotMatch(adapter, /virtual-scrollbar/);
  assert.doesNotMatch(adapter, /is-dragging-virtual-scrollbar/);
});

test('hotel list patch falls back when rendered DOM is incomplete', () => {
  const patchModule = readProjectFile('src/renderer/modules/hotel-list-patch.js');
  const lengthCheckIndex = patchModule.indexOf('renderedNodes.length !== sortedHotels.length');

  assert.ok(lengthCheckIndex > 0, 'patchHotelCards should check rendered node completeness');
  assert.doesNotMatch(patchModule, /renderedNodes\.length !== sortedHotels\.length &&/);
  assert.doesNotMatch(patchModule, /existingNode\.remove\(\)/);
});

test('renderer entry lazy-loads heavy infrequent modules', () => {
  const appModule = readProjectFile('src/renderer/app.module.js');

  ['./modules/ai-assistant.js', './modules/ranking-image.js'].forEach((modulePath) => {
    const escaped = modulePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(appModule, new RegExp(`import\\(['"]${escaped}['"]\\)`));
    assert.doesNotMatch(appModule, new RegExp(`from ['"]${escaped}['"]`));
  });
});

test('ranking image export uses an on-demand count chooser', () => {
  const indexHtml = readProjectFile('src/renderer/index.html');
  const appModule = readProjectFile('src/renderer/app.module.js');
  const rankingImage = readProjectFile('src/renderer/modules/ranking-image.js');

  assert.match(indexHtml, /data-modal-template="rankingExportModal"/);
  [5, 10, 20, 50].forEach((count) => {
    assert.match(indexHtml, new RegExp(`value="${count}"`));
  });
  assert.match(indexHtml, /id="rankingExportCustomCount"/);

  assert.match(appModule, /openRankingImageExportModal/);
  assert.match(appModule, /confirmRankingImageExport/);
  assert.match(rankingImage, /function normalizeRankingExportLimit/);
  assert.match(rankingImage, /sortedHotels\.slice\(0,\s*exportLimit\)/);
});
