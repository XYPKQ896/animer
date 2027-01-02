import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJsonFallbackStore, createStore } from '../src/db/store.js';
import { createAppServer } from '../src/server.js';
import {
  evaluateWatchCheckResult,
  extractLatestEpisodeFromRoutes,
} from '../src/services/episodeWatcher.js';
import { computeDanmakuHeatmap } from '../public/js/player/danmakuHeatmap.js';
import {
  buildScreenshotFilename,
  computeScreenshotGeometry,
} from '../public/js/player/screenshotEngine.js';
import { attachTestAuth } from './_testAuth.js';

// Minimal valid 1x1 transparent PNG
const VALID_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

test('v1.9.0 Episode Watcher pure logic: route extraction, baseline & strict deduplication', () => {
  const routes = [
    {
      name: '线路A',
      episodes: [
        { number: 1, title: '第 1 话' },
        { number: 12, title: '第 12 话' },
      ],
    },
    {
      name: '线路B',
      episodes: [
        { number: 1, title: '第 1 话' },
        { number: 13, title: '第 13 话 新上架' },
      ],
    },
  ];

  // Prefers bound route when specified
  const pref = extractLatestEpisodeFromRoutes(routes, '线路A');
  assert.equal(pref.latestEpisode, 12);
  assert.equal(pref.routeName, '线路A');

  // Picks max across all routes otherwise
  const any = extractLatestEpisodeFromRoutes(routes, '');
  assert.equal(any.latestEpisode, 13);
  assert.equal(any.routeName, '线路B');

  // First-ever scan with no watch progress records silent baseline (no spam!)
  const silentBase = evaluateWatchCheckResult({
    prevState: null,
    maxWatchedEpisode: 0,
    detectedEpisode: 12,
    detectedTitle: '第 12 话',
  });
  assert.equal(silentBase.shouldNotify, false);
  assert.equal(silentBase.latestEpisode, 12);
  assert.equal(silentBase.lastNotifiedEpisode, 12);
  assert.equal(silentBase.unseenCount, 0);

  // First-ever scan when user already watched EP 10 and EP 12 is available notifies!
  const behindBase = evaluateWatchCheckResult({
    prevState: null,
    maxWatchedEpisode: 10,
    detectedEpisode: 12,
    detectedTitle: '第 12 话',
  });
  assert.equal(behindBase.shouldNotify, true);
  assert.equal(behindBase.unseenCount, 2);
  assert.equal(behindBase.lastNotifiedEpisode, 12);

  // Subsequent scan with same episode 12 is strictly deduplicated
  const dup = evaluateWatchCheckResult({
    prevState: {
      latest_episode: 12,
      last_notified_episode: 12,
      unseen_count: 1,
      last_notified_at: 1000,
    },
    maxWatchedEpisode: 10,
    detectedEpisode: 12,
  });
  assert.equal(dup.shouldNotify, false);
  assert.equal(dup.unseenCount, 1);

  // New episode 13 triggers fresh notification and increments unseen_count
  const fresh = evaluateWatchCheckResult({
    prevState: {
      latest_episode: 12,
      last_notified_episode: 12,
      unseen_count: 0,
      last_notified_at: 1000,
    },
    maxWatchedEpisode: 12,
    detectedEpisode: 13,
    detectedTitle: '第 13 话',
  });
  assert.equal(fresh.shouldNotify, true);
  assert.equal(fresh.latestEpisode, 13);
  assert.equal(fresh.lastNotifiedEpisode, 13);
  assert.equal(fresh.unseenCount, 1);
});

test('v1.9.0 Danmaku Heatmap: adaptive bucketing, pakku count weighting, smoothing & extreme-peak resilience', () => {
  // Empty or too-short video returns empty heatmap
  assert.equal(computeDanmakuHeatmap([], 1440).buckets.length, 0);
  assert.equal(computeDanmakuHeatmap([{ time: 1, text: 'hi' }], 3).buckets.length, 0);

  // Build 24-minute episode (1440s) with normal chatter + one extreme 400-comment opening burst + a mid-episode climax
  const comments = [];
  for (let t = 20; t < 1400; t += 15) {
    comments.push({ time: t, text: '日常弹幕', count: 2 });
  }
  // Extreme spike at 90s (400 comments!)
  for (let i = 0; i < 400; i++) {
    comments.push({ time: 90 + (i % 4) * 0.5, text: 'OP高能', count: 1 });
  }
  // Secondary climax at 800s (40 comments with pakku count=3)
  for (let i = 0; i < 40; i++) {
    comments.push({ time: 800 + (i % 6), text: '名场面', count: 3 });
  }

  const hm = computeDanmakuHeatmap(comments, 1440);
  assert.ok(hm.bucketCount >= 36 && hm.bucketCount <= 180);
  assert.equal(hm.buckets.length, hm.bucketCount);
  assert.ok(hm.totalComments > 500);
  // All buckets strictly normalized in [0, 1]
  for (const v of hm.buckets) {
    assert.ok(v >= 0 && v <= 1, `Bucket out of bounds: ${v}`);
  }
  // Anti-flattening check: secondary climax around 800s must still remain clearly visible (> 0.25) despite 400-comment spike!
  const midIdx = Math.floor((800 / 1440) * hm.bucketCount);
  assert.ok(
    hm.buckets[midIdx] >= 0.25,
    `Secondary climax should not be flattened by extreme spike (got ${hm.buckets[midIdx]})`
  );
  // Peak around 90s should be near 1.0
  const peakIdx = Math.floor((90 / 1440) * hm.bucketCount);
  assert.ok(hm.buckets[peakIdx] >= 0.9, `Expected high peak near 90s, got ${hm.buckets[peakIdx]}`);
});

test('v1.9.0 Screenshot Geometry, Filename & Swift Native Bridge verification', () => {
  // Standard 1080p clean video in letterboxed 1200x500 stage
  const g1 = computeScreenshotGeometry({
    videoWidth: 1920,
    videoHeight: 1080,
    stageWidth: 1200,
    stageHeight: 500,
  });
  assert.equal(g1.outWidth, 1920);
  assert.equal(g1.outHeight, 1080);
  assert.ok(Math.abs(g1.stageFit.height - 500) < 0.1);
  assert.ok(Math.abs(g1.stageFit.width - (500 * 16) / 9) < 0.5);
  assert.ok(g1.stageFit.left > 150);

  // Active Super-Res upscaling preserves upscaled resolution capped at 4K
  const g2 = computeScreenshotGeometry({
    videoWidth: 1280,
    videoHeight: 720,
    stageWidth: 1440,
    stageHeight: 810,
    superResOutputWidth: 2560,
    superResOutputHeight: 1440,
  });
  assert.equal(g2.outWidth, 2560);
  assert.equal(g2.outHeight, 1440);

  // Filename sanitizer strips forbidden chars and formats timestamp
  const fn = buildScreenshotFilename('葬送的芙莉莲: 第1季/测试?', 12, 754, 'clean');
  assert.equal(fn, '葬送的芙莉莲_ 第1季_测试__EP12_12m34s_clean.png');

  // Verify Swift bridge contract in macos/AnimerApp.swift & build script
  const swiftSrc = fs.readFileSync(path.resolve(process.cwd(), 'macos', 'AnimerApp.swift'), 'utf8');
  for (const token of [
    'import UserNotifications',
    'UNUserNotificationCenterDelegate',
    'Bundle.main.bundleURL.pathExtension == "app"',
    'animerNotify',
    'animerClipboard',
    'NSPasteboard.general',
    '__ANIMER_NOTIFY__',
    '__ANIMER_COPY_PNG_BASE64__',
    '__ANIMER_ON_NOTIFICATION_CLICK__',
  ]) {
    assert.ok(swiftSrc.includes(token), `AnimerApp.swift missing expected native bridge token: ${token}`);
  }
  const buildSh = fs.readFileSync(path.resolve(process.cwd(), 'scripts', 'build-macos-app.sh'), 'utf8');
  assert.ok(buildSh.includes('-framework UserNotifications'), 'build-macos-app.sh must link UserNotifications');
});

test('v1.9.0 Store parity: anime_episode_watch CRUD across SQLite and JSON fallback', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-epwatch-store-'));
  try {
    for (const useJson of [false, true]) {
      const subDir = path.join(tmpDir, useJson ? 'json' : 'sqlite');
      fs.mkdirSync(subDir, { recursive: true });
      const store = useJson
        ? createJsonFallbackStore(path.join(subDir, 'fallback.json'))
        : createStore({ dbPath: path.join(subDir, 'animer.db'), jsonFallbackPath: path.join(subDir, 'fb.json') });
      try {
        const saved = store.upsertEpisodeWatchState({
          anime_id: '400602',
          anime_title: '葬送的芙莉莲',
          source_id: 'mock-src',
          latest_episode: 13,
          last_notified_episode: 13,
          unseen_count: 1,
          last_checked_at: Date.now(),
        });
        assert.equal(saved.latest_episode, 13);
        assert.equal(saved.unseen_count, 1);
        assert.equal(store.listEpisodeWatchStates().length, 1);

        const seen = store.markEpisodeWatchSeen('400602', 13);
        assert.equal(seen.unseen_count, 0);
        assert.equal(seen.last_notified_episode, 13);

        assert.equal(store.deleteEpisodeWatchState('400602'), true);
        assert.equal(store.getEpisodeWatchState('400602'), null);
      } finally {
        store.close();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.9.0 End-to-end API: episode watcher deduplication/throttle & screenshot PNG disk save', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-v19-api-'));
  const userSourcesDir = path.join(tmpDir, 'user-sources');
  const shotsDir = path.join(tmpDir, 'shots');
  fs.mkdirSync(userSourcesDir, { recursive: true });

  // Dynamic mock MacCMS server whose episode count can be bumped mid-test (12 -> 13)
  let currentMaxEp = 12;
  const mockCms = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const eps = Array.from({ length: currentMaxEp }, (_, i) => `第${i + 1}集$https://cdn.example.com/ep${i + 1}.m3u8`).join('#');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    if (u.searchParams.get('ac') === 'detail') {
      res.end(
        JSON.stringify({
          code: 1,
          list: [
            {
              vod_id: 9001,
              vod_name: '葬送的芙莉莲',
              vod_play_from: '主线',
              vod_play_url: eps,
            },
          ],
        })
      );
      return;
    }
    res.end(
      JSON.stringify({
        code: 1,
        list: [{ vod_id: 9001, vod_name: '葬送的芙莉莲', vod_year: '2023' }],
      })
    );
  });
  await new Promise((resolve) => mockCms.listen(0, '127.0.0.1', resolve));
  const cmsPort = mockCms.address().port;

  fs.writeFileSync(
    path.join(userSourcesDir, 'mock-watch-cms.source.json'),
    JSON.stringify({
      id: 'mock-watch-cms',
      name: '模拟追番源',
      type: 'maccms',
      version: '1.0.0',
      enabled: true,
      priority: 1,
      apiUrl: `http://127.0.0.1:${cmsPort}/api.php/provide/vod/`,
    }),
    'utf8'
  );

  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(tmpDir, 'data'),
    userSourcesDir,
    allowPrivateUpstream: true,
  });
  const { origin } = await app.start();
  attachTestAuth(t, app, origin);

  t.after(async () => {
    await app.stop();
    await new Promise((resolve) => mockCms.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. Episode watcher detects new episode 12->13, deduplicates repeat checks, throttles & marks seen', async () => {
    // Add watching favorite & bind to mock source & record progress at EP 12
    await fetch(`${origin}/api/favorites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anime_id: '400602',
        title: 'Sousou no Frieren',
        title_cn: '葬送的芙莉莲',
        status: 'watching',
      }),
    });
    await fetch(`${origin}/api/sources/binding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        animeId: '400602',
        sourceId: 'mock-watch-cms',
        sourceName: '模拟追番源',
        candidateId: '9001',
        candidateTitle: '葬送的芙莉莲',
        routeName: '主线',
      }),
    });
    await fetch(`${origin}/api/history/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anime_id: '400602',
        episode_number: 12,
        position_sec: 1200,
        duration_sec: 1440,
      }),
    });

    // Scan 1 (baseline at EP 12, user watched EP 12 -> 0 new updates)
    const s1 = await (
      await fetch(`${origin}/api/updates/episodes/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      })
    ).json();
    assert.equal(s1.checkedCount, 1);
    assert.equal(s1.newUpdates.length, 0);
    assert.equal(s1.unseenTotal, 0);

    // Non-forced scan immediately after is throttled (skippedCount === 1)
    const throttled = await (
      await fetch(`${origin}/api/updates/episodes/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      })
    ).json();
    assert.equal(throttled.checkedCount, 0);
    assert.equal(throttled.skippedCount, 1);

    // Upstream releases EP 13 -> clear source detail cache & force check!
    app.sourceManager.clearRuntimeCache();
    currentMaxEp = 13;
    const s2 = await (
      await fetch(`${origin}/api/updates/episodes/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      })
    ).json();
    assert.equal(s2.newUpdates.length, 1);
    assert.equal(s2.newUpdates[0].episode, 13);
    assert.equal(s2.unseenTotal, 1);

    // GET /api/updates/episodes?consume=1 pops pending notification once
    const polled1 = await (await fetch(`${origin}/api/updates/episodes?consume=1`)).json();
    assert.equal(polled1.pendingNotifications.length, 1);
    assert.equal(polled1.unseenTotal, 1);
    const polled2 = await (await fetch(`${origin}/api/updates/episodes?consume=1`)).json();
    assert.equal(polled2.pendingNotifications.length, 0);

    // Repeated forced check at EP 13 must NOT re-notify (strict dedup!)
    app.sourceManager.clearRuntimeCache();
    const s3 = await (
      await fetch(`${origin}/api/updates/episodes/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      })
    ).json();
    assert.equal(s3.newUpdates.length, 0);

    // Mark seen clears unseenTotal
    const seenRes = await (
      await fetch(`${origin}/api/updates/episodes/400602/seen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episode: 13 }),
      })
    ).json();
    assert.equal(seenRes.unseenTotal, 0);

    // Test notification endpoint returns structured payload
    const testRes = await (await fetch(`${origin}/api/updates/episodes/test`, { method: 'POST' })).json();
    assert.equal(testRes.ok, true);
    assert.equal(testRes.notification.animeId, '400602');
  });

  await t.test('2. Screenshot local PNG save validates PNG signature, sanitizes filename & writes safely', async () => {
    await fetch(`${origin}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ screenshotDir: shotsDir }),
    });

    // Reject non-PNG garbage with HTTP 400
    const badResp = await fetch(`${origin}/api/screenshots/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'X-Filename': 'fake.png' },
      body: Buffer.from('not a png file'),
    });
    assert.equal(badResp.status, 400);

    // Save valid PNG with traversal characters in filename -> sanitized inside shotsDir
    const okResp = await fetch(`${origin}/api/screenshots/save`, {
      method: 'POST',
      headers: {
        'Content-Type': 'image/png',
        'X-Filename': encodeURIComponent('../../evil/芙莉莲_EP13.png'),
      },
      body: VALID_PNG_BYTES,
    });
    assert.equal(okResp.status, 200);
    const saved = await okResp.json();
    assert.equal(saved.ok, true);
    assert.equal(saved.fileName, '芙莉莲_EP13.png');
    assert.ok(saved.filePath.startsWith(shotsDir));
    assert.equal(fs.existsSync(saved.filePath), true);
    assert.deepEqual(fs.readFileSync(saved.filePath), VALID_PNG_BYTES);
  });
});
