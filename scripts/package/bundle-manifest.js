const path = require('path');
const { DEFAULT_COMPARE_APP_FILES } = require('../../shared/compare-app/constants');
const {
  BUNDLE_RESOURCE_MAP,
  PROMPT_CONTRACT
} = require('../../shared/compare-app/prompt-contract');

function normalizeAmapKeyMode(mode) {
  const normalized = String(mode || '')
    .trim()
    .toLowerCase();
  if (['embedded', 'with-key', 'with-amap-key'].includes(normalized)) {
    return 'embedded';
  }
  return 'none';
}

function getSetupArtifactName(version, options = {}) {
  const amapKeyMode = normalizeAmapKeyMode(options.amapKeyMode);
  const suffix = amapKeyMode === 'none' ? '不含高德Key' : '含高德Key';
  return `宾馆比较助手-${suffix}-${version}.exe`;
}

function getBundleManifest(bundleRoot) {
  const scraperRoot = path.join(bundleRoot, BUNDLE_RESOURCE_MAP.scraperDirName);

  return {
    directories: {
      bundleRoot,
      scraperRoot
    },
    extraResources: [
      {
        from: scraperRoot,
        to: BUNDLE_RESOURCE_MAP.scraperDirName,
        filter: [
          '**/*',
          '!examples/**',
          '!tests/**',
          '!devtools/**',
          '!logs/**',
          '!README.md',
          '!src/**/*.md',
          '!scripts/analyze_perf.py',
          '!src/devtools/**',
          '!state/**',
          '!output/**',
          '!scraper-data/**',
          '!**/*.jsonl',
          '!**/collect_perf.jsonl',
          '!**/perf_log.py',
          '!**/edge-profile/**',
          '!**/raw-pages/**',
          '!**/hotel-data.json',
          '!**/*api*key*'
        ]
      }
    ],
    expectations: {
      sharedResources: [
        path.join('shared', 'compare-app', 'atomic-json.js'),
        path.join('shared', 'compare-app', 'store-transaction.js'),
        path.join('shared', 'compare-app', 'constants.js'),
        path.join('shared', 'compare-app', 'ctrip-url-filters.js'),
        path.join('shared', 'compare-app', 'data-folder.js'),
        path.join('shared', 'compare-app', 'hotel-groups.js'),
        path.join('shared', 'compare-app', 'prompt-contract.js'),
        path.join('shared', 'compare-app', 'runtime-paths.js')
      ],
      fullOnlyResources: [
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'package.json'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'src', 'cli.js'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'src', 'result-price-filter.js'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'src', 'task-runner.js'),
        ...[
          'ctrip-access-controller.js',
          'task-capture-cache.js',
          'task-checkpoint.js',
          'capture-observability.js',
          'scraper/ctrip-cdp-guard.js',
          'scraper/room-response-completeness.js',
          'cli/login-confirmation.js'
        ].map((name) => path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'src', name)),
        path.join(
          BUNDLE_RESOURCE_MAP.scraperDirName,
          'src',
          'scraper',
          'list-page-address-search.js'
        ),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'src', 'scraper', 'list-page-collector.js'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'src', 'runtime', 'perf.js'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'src', 'runtime', 'file-perf.js'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'src', 'runtime', 'noop-perf.js'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'vendor', 'axios', 'package.json'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'vendor', 'cheerio', 'package.json'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'vendor', 'ws', 'package.json'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'vendor', 'parse5', 'package.json'),
        path.join(
          BUNDLE_RESOURCE_MAP.scraperDirName,
          'vendor',
          'parse5',
          'dist',
          'cjs',
          'tokenizer',
          'index.js'
        ),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, PROMPT_CONTRACT.unifiedPromptFileName)
      ],
      neverResources: [
        path.join(DEFAULT_COMPARE_APP_FILES.appFolderName, DEFAULT_COMPARE_APP_FILES.storeFileName),
        path.join(BUNDLE_RESOURCE_MAP.runtimeWorkDirName, 'state', 'edge-profile'),
        path.join('devtools'),
        path.join('logs'),
        path.join('scripts', 'analyze_perf.py'),
        path.join('state', 'edge-profile'),
        path.join('output', 'latest-run.json'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'devtools'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'logs'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'README.md'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'examples'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'tests'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'scripts', 'analyze_perf.py'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'src', 'devtools'),
        path.join(
          BUNDLE_RESOURCE_MAP.scraperDirName,
          'src',
          'scraper',
          'ROOM-TYPE-ARCHITECTURE.md'
        ),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'src', 'runtime', 'perf_log.py'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'state'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'output'),
        path.join(BUNDLE_RESOURCE_MAP.scraperDirName, 'scraper-data')
      ],
      appAsarResources: [
        path.join('src', 'main', 'main.js'),
        path.join('src', 'main', 'preload.js'),
        path.join('src', 'main', 'ai', 'ctrip-login-retry.js'),
        path.join('src', 'main', 'ai', 'refresh-item-context.js'),
        path.join('src', 'renderer', 'index.html'),
        path.join('src', 'renderer', 'manual.html'),
        path.join('src', 'renderer', 'modules', 'data-transfer-ui.js'),
        path.join('src', 'shared', 'app-info.generated.js'),
        path.join('node_modules', '@tanstack', 'virtual-core', 'dist', 'esm', 'index.js'),
        path.join('node_modules', '@tanstack', 'virtual-core', 'LICENSE'),
        path.join('node_modules', 'electron-store', 'license'),
        'package.json'
      ],
      neverAppAsarResources: [
        'README.md',
        'README_DEV.md',
        'scripts',
        'tests',
        'scraper',
        'shared',
        path.join('src', 'shared', 'contracts.js'),
        'output',
        'state',
        DEFAULT_COMPARE_APP_FILES.appFolderName,
        'hotel-data.json'
      ]
    }
  };
}

module.exports = {
  getBundleManifest,
  getSetupArtifactName,
  normalizeAmapKeyMode
};
