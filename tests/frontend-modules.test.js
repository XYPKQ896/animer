import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../src/server.js';
import * as danmakuModule from '../src/services/danmaku.js';
import { AUDIO_EQ_BANDS, AUDIO_PRESETS, AUDIO_PRESET_MAP } from '../public/js/player/audioEngine.js';
import {
  compileShieldRules,
  isSafeShieldRegex,
  processDanmakuList,
} from '../public/js/player/danmakuEngine.js';
import { SUPER_RES_MODES, SUPER_RES_MODE_MAP } from '../public/js/player/superResEngine.js';
import {
  buildEpisodeGroups,
  findEpisodeByJumpQuery,
  findGroupIndexForEpisode,
  renderEpisodeNavigatorHtml,
} from '../public/js/components/episodeNavigator.js';
import { computePopoverMaxHeight } from '../public/js/views/player/popoverManager.js';
import {
  SETTINGS_CATEGORIES,
  buildDanmakuSectionHtml,
  buildDataSectionHtml,
  buildExternalSectionHtml,
  buildMediaSectionHtml,
  buildPlaybackSectionHtml,
  buildSyncSecuritySectionHtml,
  buildUpdateSectionHtml,
  matchesSettingsQuery,
  normalizeSettingsSection,
} from '../public/js/views/settings/settingsSections.js';
import {
  buildPlayerShellHtml,
  createInitialConfigs,
  extractAliasesFromInfobox,
  getDanmakuSourceShortLabel,
  makeRouteKey,
} from '../public/js/views/player/playerTemplate.js';

function checkCssBracesBalanced(cssText) {
  const stripped = cssText
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
  let depth = 0;
  for (const ch of stripped) {
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

test('Frontend danmakuEngine: shield compilation, ReDoS guard & list processing', () => {
  // Valid regexes allowed
  assert.equal(isSafeShieldRegex('剧透|透剧'), true);
  assert.equal(isSafeShieldRegex('^233+$'), true);
  assert.equal(isSafeShieldRegex('广告|vx[:：]?\\s*\\w+'), true);

  // Catastrophic backtracking / overly long / backreference patterns rejected
  assert.equal(isSafeShieldRegex('(a+)+$'), false);
  assert.equal(isSafeShieldRegex('(\\w*)*!'), false);
  assert.equal(isSafeShieldRegex('([a-z]+){2,}'), false);
  assert.equal(isSafeShieldRegex('(foo)\\1+'), false);
  assert.equal(isSafeShieldRegex('a'.repeat(129)), false);

  const matchers = compileShieldRules([
    '剧透',
    '/^233+$/i',
    '/[invalid-regex/',
    '/(a+)+$/',
    `/${'x'.repeat(140)}/`,
  ]);
  assert.equal(matchers.length, 5);
  assert.equal(matchers[0]('前方高能剧透预警'), true);
  assert.equal(matchers[1]('233333'), true);
  assert.equal(matchers[1]('abc233'), false);
  // Invalid regex falls back to literal substring match
  assert.equal(matchers[2]('hello /[invalid-regex/ world'), true);

  // Adversarial input against rejected ReDoS rule must complete almost instantaneously
  const evilInput = `${'a'.repeat(32)}!`;
  const t0 = performance.now();
  assert.equal(matchers[3](evilInput), false);
  assert.equal(matchers[3]('literal /(a+)+$/ text'), true);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `Expected <50ms ReDoS fallback, got ${elapsedMs.toFixed(2)}ms`);

  const sampleComments = [
    { id: '1', time: 1.0, mode: 'scroll', color: '#ffffff', text: '前方高能', source: 'bilibili', originPlatform: 'bilibili' },
    { id: '2', time: 3.0, mode: 'scroll', color: '#ffffff', text: '前方高能！！！', source: 'bilibili', originPlatform: 'bilibili' },
    { id: '3', time: 5.0, mode: 'top', color: '#ff0000', text: '剧透警告', source: 'animeko', originPlatform: 'animeko' },
    { id: '4', time: 7.0, mode: 'scroll', color: '#ffffff', text: '巴哈弾幕', source: 'gamer', originPlatform: 'gamer' },
    { id: '5', time: 9.0, mode: 'bottom', color: '#00ff00', text: '23333', source: 'tencent', originPlatform: 'tencent' },
  ];

  const processed = processDanmakuList(sampleComments, {
    sourceGamer: false,
    shieldRules: ['剧透', '/^233+$/'],
    merge: true,
    mergeWindowSec: 15,
  });

  assert.equal(processed.rawCount, 5);
  assert.equal(processed.sourceHiddenCount, 1);
  assert.equal(processed.shieldedCount, 2);
  assert.equal(processed.mergedRemovedCount, 1);
  assert.equal(processed.comments.length, 1);
  assert.equal(processed.comments[0].text, '前方高能');
  assert.equal(processed.comments[0].count, 2);
});

test('Backend danmaku facade: preserves all 24 named exports and ReDoS-safe filterDanmakuComments', () => {
  const expectedExports = [
    'generateDandanSignature',
    'argbIntToHex',
    'detectOriginPlatform',
    'parseDandanComments',
    'parseBilibiliXml',
    'mergeDuplicateDanmaku',
    'filterDanmakuComments',
    'decodeBilibiliXmlBuffer',
    'MIXIN_KEY_ENC_TAB',
    'getBilibiliMixinKey',
    'signBilibiliWbiParams',
    'parseBilibiliProtobufSeg',
    'parseBahamutComments',
    'parseAnimekoComments',
    'parseTencentComments',
    'computeIqiyiEntityId',
    'signIqiyiParams',
    'computeIqiyiSegmentUrl',
    'decodeIqiyiSegmentBuffer',
    'parseIqiyiXml',
    'parseIqiyiProto',
    'toTraditionalAnimeText',
    'buildDemoDanmaku',
    'createDanmakuService',
  ];

  for (const key of expectedExports) {
    if (key === 'MIXIN_KEY_ENC_TAB') {
      assert.ok(Array.isArray(danmakuModule[key]), `${key} should be an array`);
    } else {
      assert.equal(typeof danmakuModule[key], 'function', `${key} should be exported as function`);
    }
  }

  const t0 = performance.now();
  const res = danmakuModule.filterDanmakuComments(
    [
      { text: `${'a'.repeat(32)}!`, source: 'bilibili', originPlatform: 'bilibili' },
      { text: '正常弹幕', source: 'bilibili', originPlatform: 'bilibili' },
    ],
    { shieldRules: ['/(a+)+$/'] }
  );
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `Backend ReDoS fallback took ${elapsedMs.toFixed(2)}ms`);
  assert.equal(res.comments.length, 2);
  assert.equal(res.shieldedCount, 0);
});

test('Frontend playerTemplate: helpers, config clamping & landmark shell markup', () => {
  const aliases = extractAliasesFromInfobox([
    { key: '中文名', value: '葬送的芙莉莲 / 葬送的芙莉蓮' },
    { key: '别名', value: 'Frieren、芙莉莲|a|葬送的芙莉莲|Sousou no Frieren|别名5|别名6|别名7' },
    { key: '导演', value: '斋藤圭一郎' },
  ]);
  assert.equal(aliases.length, 6);
  assert.ok(aliases.includes('葬送的芙莉莲'));
  assert.ok(aliases.includes('Frieren'));
  assert.ok(!aliases.includes('斋藤圭一郎'));
  assert.ok(!aliases.includes('a'));

  assert.equal(makeRouteKey('src1', 'cand2', '线路A'), 'src1::cand2::线路A');
  assert.equal(getDanmakuSourceShortLabel('bilibili'), 'B站');
  assert.equal(getDanmakuSourceShortLabel('animeko'), 'Animeko 公益库');
  assert.equal(getDanmakuSourceShortLabel('iqiyi'), '爱奇艺');
  assert.equal(getDanmakuSourceShortLabel('unknown'), '');

  const { dmkConfig, srConfig, audioConfig, playbackPrefs } = createInitialConfigs({
    superResMode: 'invalid-mode',
    audioMode: 'nonexistent',
    audioBoost: 9.9,
    audioClarity: -2,
    audioSpatial: 5,
    audioEqGains: [-12, 0, 2.25, 10, 'bad'],
    playerPlaybackRate: 8,
    playerVolume: -1,
    autoSkipEdSeconds: 999,
  });

  assert.equal(srConfig.mode, 'off');
  assert.equal(audioConfig.mode, 'anime');
  assert.equal(audioConfig.boost, 2.0);
  assert.equal(audioConfig.clarity, 0);
  assert.equal(audioConfig.spatial, 1);
  assert.deepEqual(audioConfig.eqGains, [-6, 0, 2.3, 6, 0]);
  assert.equal(playbackPrefs.currentPlaybackRate, 2.0);
  assert.equal(playbackPrefs.initialVolume, 0);
  assert.equal(playbackPrefs.autoSkipEdSeconds, 240);
  assert.equal(dmkConfig.enabled, true);

  const html = buildPlayerShellHtml({
    animeTitle: '葬送的芙莉莲 <S1>',
    dmkConfig,
    srConfig,
    audioConfig,
    currentPlaybackRate: 1.25,
    initialVolume: 0.85,
    initialMuted: false,
    skipOpSeconds: 85,
    extPlayersInfo: { players: { iina: { installed: true }, mpv: { installed: false } } },
    playerFavRecord: { status: 'watching' },
  });

  const requiredIds = [
    'video-stage',
    'animer-video',
    'superres-canvas',
    'danmaku-canvas',
    'danmaku-heatmap-canvas',
    'dmk-heatmap-enabled',
    'audio-popover',
    'superres-popover',
    'danmaku-popover',
    'speed-popover',
    'ctrl-skip-config',
    'skip-markers-popover',
    'ctrl-screenshot-btn',
    'screenshot-popover',
    'player-offline-cache-btn',
    'player-side-tabs',
    'side-panel-body',
  ];
  for (const id of requiredIds) {
    assert.ok(html.includes(`id="${id}"`), `Shell HTML must include id="${id}"`);
  }
  assert.ok(html.includes('葬送的芙莉莲 &lt;S1&gt;'), 'Title should be HTML-escaped');
  assert.ok(html.includes('step="0.1"'), 'EQ sliders must keep 0.1 dB precision');
});

test('Frontend audioEngine & superResEngine: preset and mode registry invariants', () => {
  assert.equal(AUDIO_EQ_BANDS.length, 5);
  assert.ok(AUDIO_PRESETS.length >= 5);
  for (const preset of AUDIO_PRESETS) {
    assert.equal(AUDIO_PRESET_MAP[preset.id], preset);
    assert.equal(preset.eq.length, 5, `Preset ${preset.id} must define 5 EQ bands`);
  }
  assert.ok(AUDIO_PRESET_MAP.anime);
  assert.ok(AUDIO_PRESET_MAP.off);

  assert.ok(SUPER_RES_MODES.length >= 4);
  for (const mode of SUPER_RES_MODES) {
    assert.equal(SUPER_RES_MODE_MAP[mode.id], mode);
  }
  assert.ok(SUPER_RES_MODE_MAP.off);
});

test('Frontend settingsSections: category registry, query filter & landmark control markup', () => {
  assert.equal(SETTINGS_CATEGORIES.length, 7);
  const ids = SETTINGS_CATEGORIES.map((c) => c.id);
  assert.deepEqual(ids, ['playback', 'media', 'danmaku', 'external', 'sync', 'data', 'update']);

  assert.equal(normalizeSettingsSection('sync'), 'sync');
  assert.equal(normalizeSettingsSection('UPDATE'), 'update');
  assert.equal(normalizeSettingsSection('unknown-section'), 'playback');
  assert.equal(normalizeSettingsSection(''), 'playback');

  assert.equal(matchesSettingsQuery('iCloud Drive 跨设备备份与同步', 'icloud 备份'), true);
  assert.equal(matchesSettingsQuery('默认超分辨率模式 Anime4K', 'anime4k'), true);
  assert.equal(matchesSettingsQuery('外置播放器 IINA mpv', 'keychain'), false);

  const settings = {
    autoSourceFailover: true,
    superResMode: 'anime4k-fast',
    audioMode: 'anime',
    danmakuProvider: 'auto',
    bangumiToken: '',
    icloudSyncCustomSources: true,
  };
  const allHtml = [
    buildPlaybackSectionHtml({ settings }),
    buildMediaSectionHtml({ settings }),
    buildDanmakuSectionHtml({ settings }),
    buildExternalSectionHtml({ settings, extInfo: { players: {} } }),
    buildSyncSecuritySectionHtml({
      settings,
      bgmMeState: { configured: false, connected: false },
      keychainState: { supported: true, enabled: false, storedKeys: [] },
      icloudState: { available: false, snapshots: [] },
    }),
    buildDataSectionHtml({ storageEngine: 'sqlite', dbPath: '/tmp/animer.db', diagState: null }),
    buildUpdateSectionHtml({ settings, updateState: { currentVersion: '1.8.14' }, fallbackVersion: '1.8.14' }),
  ].join('\n');

  for (const id of [
    'set-auto-failover',
    'set-show-skip-op-pill',
    'set-ep-watch-enabled',
    'set-ep-watch-interval',
    'btn-ep-watch-test',
    'set-screenshot-mode',
    'set-screenshot-save-disk',
    'set-sr-mode',
    'set-audio-mode',
    'set-danmaku-provider',
    'set-dmk-heatmap',
    'set-iina-path',
    'set-bgm-token',
    'set-use-keychain',
    'set-allow-script-plugins',
    'btn-icloud-backup',
    'view-logs-btn',
    'btn-check-update',
  ]) {
    assert.ok(allHtml.includes(`id="${id}"`), `Settings HTML must include id="${id}"`);
  }
  assert.ok(
    /id="set-use-keychain"[^>]*data-no-autosave="1"/.test(allHtml),
    '#set-use-keychain must carry data-no-autosave="1"'
  );
});

test('Frontend popoverManager & episodeNavigator: small-stage clamping and long-series chunking/jump', () => {
  // Small 1200x860 viewport stage (#video-stage height=340, top=74, anchorBottom=404)
  const dmkMaxH = computePopoverMaxHeight({
    stageTop: 74,
    stageHeight: 340,
    anchorBottom: 404,
    cap: 440,
  });
  assert.equal(dmkMaxH, 278); // 404 - 44 - 74 - 8 = 278 <= 340 - 44 - 16 = 280 -> never clips stage top!

  const tallStageH = computePopoverMaxHeight({
    stageTop: 74,
    stageHeight: 720,
    anchorBottom: 780,
    cap: 440,
  });
  assert.equal(tallStageH, 440);

  const tinyStageH = computePopoverMaxHeight({
    stageTop: 74,
    stageHeight: 120,
    anchorBottom: 180,
    cap: 360,
    minHeight: 140,
  });
  assert.equal(tinyStageH, 140);

  // Short 12-ep anime stays uncluttered (no toolbar/chunk tabs)
  const shortEps = Array.from({ length: 12 }, (_, i) => ({ number: i + 1, title: `第 ${i + 1} 话` }));
  const shortGroups = buildEpisodeGroups(shortEps, { pageSize: 50, order: 'asc' });
  assert.equal(shortGroups.length, 1);
  assert.equal(
    renderEpisodeNavigatorHtml({ totalCount: 12, groups: shortGroups, activeGroupIdx: 0, order: 'asc' }),
    ''
  );

  // Long 180-ep anime splits cleanly into 4 groups (1-50, 51-100, 101-150, 151-180)
  const longEps = Array.from({ length: 180 }, (_, i) => ({
    number: i + 1,
    title: i === 124 ? '第125话 决战之夜' : `第 ${i + 1} 话`,
  }));
  const ascGroups = buildEpisodeGroups(longEps, { pageSize: 50, order: 'asc' });
  assert.equal(ascGroups.length, 4);
  assert.deepEqual(
    ascGroups.map((g) => g.label),
    ['1–50', '51–100', '101–150', '151–180']
  );
  assert.equal(findGroupIndexForEpisode(ascGroups, 125), 2);
  assert.equal(ascGroups[2].items[24].origIndex, 124);

  // Descending order preserves original indices accurately!
  const descGroups = buildEpisodeGroups(longEps, { pageSize: 50, order: 'desc' });
  assert.deepEqual(
    descGroups.map((g) => g.label),
    ['180–131', '130–81', '80–31', '30–1']
  );
  assert.equal(findGroupIndexForEpisode(descGroups, 125), 1);
  const foundInDesc = descGroups[1].items.find((x) => x.ep.number === 125);
  assert.equal(foundInDesc.origIndex, 124);

  // Jump query parsing: pure number, "第125话", and title substring
  assert.equal(findEpisodeByJumpQuery(longEps, '125')?.origIndex, 124);
  assert.equal(findEpisodeByJumpQuery(longEps, '第 125 话')?.origIndex, 124);
  assert.equal(findEpisodeByJumpQuery(longEps, '决战之夜')?.origIndex, 124);
  assert.equal(findEpisodeByJumpQuery(longEps, '不存在的集数'), null);

  const navHtml = renderEpisodeNavigatorHtml({
    totalCount: 180,
    groups: ascGroups,
    activeGroupIdx: 2,
    order: 'asc',
    hasTarget: true,
    idPrefix: 'detail-ep',
  });
  assert.ok(navHtml.includes('id="detail-ep-order-btn"'));
  assert.ok(navHtml.includes('id="detail-ep-locate-btn"'));
  assert.ok(navHtml.includes('id="detail-ep-jump-input"'));
  assert.ok(navHtml.includes('101–150'));
});

test('Modular CSS integrity: all @import modules exist, balance braces, and serve HTTP 200 text/css', async (t) => {
  const cssDir = path.resolve(process.cwd(), 'public', 'css');
  const entryPath = path.join(cssDir, 'app.css');
  const entryContent = fs.readFileSync(entryPath, 'utf8');

  const imports = [...entryContent.matchAll(/@import\s+url\(['"]\.\/([^'"]+\.css)['"]\);/g)].map((m) => m[1]);
  assert.equal(imports.length, 10, `Expected 10 modular CSS imports, got ${imports.length}`);

  for (const file of imports) {
    const abs = path.join(cssDir, file);
    assert.ok(fs.existsSync(abs), `Imported CSS file missing: ${file}`);
    const content = fs.readFileSync(abs, 'utf8');
    assert.ok(content.trim().length > 100, `Imported CSS file appears empty: ${file}`);
    assert.equal(checkCssBracesBalanced(content), true, `Unbalanced CSS braces in ${file}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-css-test-'));
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpDir,
    userSourcesDir: path.join(tmpDir, 'sources'),
  });
  const { origin } = await app.start();
  t.after(async () => {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const file of ['app.css', ...imports]) {
    const resp = await fetch(`${origin}/css/${file}`);
    assert.equal(resp.status, 200, `Expected HTTP 200 for /css/${file}`);
    assert.match(resp.headers.get('content-type') || '', /text\/css/i);
    const body = await resp.text();
    assert.ok(body.length > 0, `Empty HTTP body for /css/${file}`);
  }

  // Verify index.html injects animer-hls-vendor meta tag matching disk presence
  const hasVendor = fs.existsSync(path.resolve(process.cwd(), 'public', 'vendor', 'hls.min.js'));
  const htmlText = await (await fetch(`${origin}/`)).text();
  assert.ok(
    htmlText.includes(`<meta name="animer-hls-vendor" content="${hasVendor ? '1' : '0'}" />`),
    'index.html must inject accurate animer-hls-vendor meta flag'
  );
});
