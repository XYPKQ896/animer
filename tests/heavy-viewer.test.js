import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJsonFallbackStore, createStore } from '../src/db/store.js';
import { createAppServer } from '../src/server.js';
import { isSupportedLocalVideoFile, parseAnimeFilename } from '../public/js/utils/localMediaParser.js';
import { evaluateSkipMarkers } from '../public/js/views/player/skipMarkersController.js';
import { attachTestAuth } from './_testAuth.js';

test('Heavy-viewer unit logic: evaluateSkipMarkers & localMediaParser', () => {
  // Custom OP pill & auto-skip
  const pillEval = evaluateSkipMarkers({
    currentTime: 18,
    duration: 1440,
    markers: { op_start: 15, op_end: 105, auto_skip_op: false, auto_skip_ed: false },
  });
  assert.equal(pillEval.showOpPill, true);
  assert.equal(pillEval.shouldAutoSkipOp, false);
  assert.equal(pillEval.opTargetSec, 105);

  const autoOpEval = evaluateSkipMarkers({
    currentTime: 16,
    duration: 1440,
    markers: { op_start: 15, op_end: 105, auto_skip_op: true, auto_skip_ed: false },
  });
  assert.equal(autoOpEval.shouldAutoSkipOp, true);
  assert.equal(autoOpEval.opTargetSec, 105);

  // Custom ED start auto-skip
  const autoEdEval = evaluateSkipMarkers({
    currentTime: 1325,
    duration: 1440,
    markers: { op_start: 0, op_end: 90, ed_start: 1320, auto_skip_ed: true },
  });
  assert.equal(autoEdEval.shouldAutoSkipEd, true);

  // Global fallback when no per-anime markers
  const fallbackEval = evaluateSkipMarkers({
    currentTime: 10,
    duration: 1440,
    markers: null,
    defaultSkipOpSeconds: 85,
    defaultAutoSkipEdSeconds: 90,
  });
  assert.equal(fallbackEval.showOpPill, true);
  assert.equal(fallbackEval.opTargetSec, 95);
  assert.equal(fallbackEval.shouldAutoSkipEd, false);

  // Local media filename parser
  assert.equal(isSupportedLocalVideoFile('movie.mp4'), true);
  assert.equal(isSupportedLocalVideoFile('ep01.MKV'), true);
  assert.equal(isSupportedLocalVideoFile('clip.webm'), true);
  assert.equal(isSupportedLocalVideoFile('sub.ass'), false);

  const p1 = parseAnimeFilename('[ANi] 葬送的芙莉莲 - 12 [1080P][Baha][WEB-DL].mp4');
  assert.equal(p1.title, '葬送的芙莉莲');
  assert.equal(p1.episodeNumber, 12);

  const p2 = parseAnimeFilename('【澄空学园】进击的巨人 S04E08 (HEVC 10bit).mkv');
  assert.equal(p2.title, '进击的巨人');
  assert.equal(p2.seasonNumber, 4);
  assert.equal(p2.episodeNumber, 8);

  const p3 = parseAnimeFilename('孤独摇滚 第05话 [1080p].mp4');
  assert.equal(p3.title, '孤独摇滚');
  assert.equal(p3.episodeNumber, 5);
});

test('Store parity: skip markers & offline episodes across SQLite and JSON fallback + iCloud sync', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-store-heavy-'));
  try {
    for (const forceJsonFallback of [false, true]) {
      const subDir = path.join(tmpDir, forceJsonFallback ? 'json' : 'sqlite');
      fs.mkdirSync(subDir, { recursive: true });
      const makeStore = (dir) =>
        forceJsonFallback
          ? createJsonFallbackStore(path.join(dir, 'animer-fallback.json'))
          : createStore({ dbPath: path.join(dir, 'animer.db'), jsonFallbackPath: path.join(dir, 'fallback.json') });
      const store = makeStore(subDir);
      try {
        const saved = store.upsertAnimeSkipMarkers({
          anime_id: '400602',
          op_start: 12,
          op_end: 102,
          ed_start: 1320,
          auto_skip_op: true,
          auto_skip_ed: true,
        });
        assert.equal(saved.op_start, 12);
        assert.equal(saved.op_end, 102);
        assert.equal(saved.ed_start, 1320);
        assert.equal(saved.auto_skip_op, true);
        assert.equal(saved.auto_skip_ed, true);

        const bundle = store.exportAll();
        assert.equal(bundle.anime_skip_markers.length, 1);

        // Merge into fresh store preserves skip markers
        const mergedDir = path.join(subDir, 'merged');
        fs.mkdirSync(mergedDir, { recursive: true });
        const targetStore = makeStore(mergedDir);
        try {
          targetStore.mergeAll(bundle);
          const merged = targetStore.getAnimeSkipMarkers('400602');
          assert.equal(merged.op_end, 102);
          assert.equal(merged.auto_skip_op, true);
        } finally {
          targetStore.close();
        }

        // Offline episode CRUD
        const off = store.upsertOfflineEpisode({
          cache_id: 'ep_400602_1',
          anime_id: '400602',
          episode_number: 1,
          anime_title: '葬送的芙莉莲',
          status: 'ready',
          total_bytes: 12345,
          downloaded_bytes: 12345,
          entry_file: 'video.mp4',
        });
        assert.equal(off.status, 'ready');
        assert.equal(store.getOfflineEpisodeByAnimeEp('400602', 1)?.cache_id, 'ep_400602_1');
        assert.equal(store.deleteOfflineEpisode('ep_400602_1'), true);
        assert.equal(store.getOfflineEpisode('ep_400602_1'), null);
      } finally {
        store.close();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Heavy-viewer API: skip markers, offline MP4/HLS cache + Range 206 + traversal/SSRF guard, and source patrol 3-strike auto-disable', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-heavy-api-'));
  const userSourcesDir = path.join(tmpDir, 'user-sources');
  fs.mkdirSync(userSourcesDir, { recursive: true });

  // Mock flaky upstream server that always returns HTTP 500 for our bad test source
  const mockUpstream = http.createServer((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'simulated dead source' }));
  });
  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const mockPort = mockUpstream.address().port;

  // Create a custom failing MacCMS source rule
  fs.writeFileSync(
    path.join(userSourcesDir, 'bad-patrol-test.source.json'),
    JSON.stringify({
      id: 'bad-patrol-test',
      name: '模拟故障源',
      type: 'maccms',
      version: '1.0.0',
      enabled: true,
      priority: 99,
      apiUrl: `http://127.0.0.1:${mockPort}/api.php/provide/vod/`,
    }),
    'utf8'
  );

  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(tmpDir, 'data'),
    userSourcesDir,
    allowPrivateUpstream: false,
  });
  const { origin } = await app.start();
  attachTestAuth(t, app, origin);

  t.after(async () => {
    await app.stop();
    await new Promise((resolve) => mockUpstream.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. Per-anime skip markers REST API CRUD', async () => {
    const putResp = await fetch(`${origin}/api/anime/400602/skip-markers`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op_start: 10, op_end: 95, ed_start: 1300, auto_skip_op: true, auto_skip_ed: false }),
    });
    assert.equal(putResp.status, 200);
    const putData = await putResp.json();
    assert.equal(putData.markers.op_end, 95);
    assert.equal(putData.markers.auto_skip_op, true);

    const getData = await (await fetch(`${origin}/api/anime/400602/skip-markers`)).json();
    assert.equal(getData.markers.ed_start, 1300);

    const delData = await (await fetch(`${origin}/api/anime/400602/skip-markers`, { method: 'DELETE' })).json();
    assert.equal(delData.deleted, true);

    const afterDel = await (await fetch(`${origin}/api/anime/400602/skip-markers`)).json();
    assert.equal(afterDel.markers, null);
  });

  await t.test('2. Offline MP4 cache + danmaku + HTTP Range 206 + path traversal & SSRF protection', async () => {
    // SSRF guard rejects private IP outside /demo-upstream/ synchronously
    const ssrfResp = await fetch(`${origin}/api/offline/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        animeId: '400602',
        episodeNumber: 99,
        rawUrl: `http://127.0.0.1:${mockPort}/secret.mp4`,
      }),
    });
    assert.equal(ssrfResp.status, 403);

    // Download demo MP4 with custom danmaku comments
    const startResp = await fetch(`${origin}/api/offline/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        animeId: '400602',
        episodeNumber: 1,
        animeTitle: '葬送的芙莉莲',
        episodeTitle: '第 1 话',
        rawUrl: `${origin}/demo-upstream/direct/ep01.mp4`,
        streamType: 'mp4',
        danmakuComments: [
          { time: 1.5, mode: 'scroll', color: '#ffffff', text: '离线弹幕测试1' },
          { time: 4.0, mode: 'top', color: '#3b9eff', text: '离线弹幕测试2' },
        ],
      }),
    });
    assert.equal(startResp.status, 200);
    const startData = await startResp.json();
    const cacheId = startData.item.cache_id;

    const doneItem = await app.offlineCacheService.waitForDownload(cacheId);
    assert.equal(doneItem.status, 'ready');
    assert.ok(doneItem.downloaded_bytes > 100);
    assert.equal(doneItem.danmaku_count, 2);
    assert.ok(doneItem.playUrl.startsWith(`/api/offline/file/${cacheId}/`));

    // Verify list endpoint
    const listData = await (await fetch(`${origin}/api/offline?animeId=400602`)).json();
    assert.equal(listData.readyCount, 1);
    assert.ok(listData.totalBytes > 100);

    // Verify cached danmaku
    const dmkData = await (await fetch(`${origin}/api/offline/${cacheId}/danmaku`)).json();
    assert.equal(dmkData.count, 2);
    assert.equal(dmkData.comments[0].text, '离线弹幕测试1');

    // Verify HTTP Range 206 partial streaming
    const rangeResp = await fetch(`${origin}${doneItem.playUrl}`, {
      headers: { Range: 'bytes=0-15' },
    });
    assert.equal(rangeResp.status, 206);
    assert.match(rangeResp.headers.get('content-range') || '', /^bytes 0-15\//);
    const chunk = Buffer.from(await rangeResp.arrayBuffer());
    assert.equal(chunk.length, 16);

    // Verify path traversal is strictly rejected
    const travResp = await fetch(`${origin}/api/offline/file/${cacheId}/..%2Fsecret.txt`);
    assert.ok(travResp.status === 400 || travResp.status === 403);

    // Delete cache removes DB row and disk files
    const delResp = await fetch(`${origin}/api/offline/${cacheId}`, { method: 'DELETE' });
    assert.equal(delResp.status, 200);
    const afterResp = await fetch(`${origin}${doneItem.playUrl}`);
    assert.equal(afterResp.status, 404);
  });

  await t.test('3. Offline protected HLS (.m3u8) cache rewrites segments to local offline URLs via async I/O', async (st) => {
    const syncWriteSpy = st.mock.method(fs, 'writeFileSync');
    const asyncWriteSpy = st.mock.method(fs.promises, 'writeFile');

    const startResp = await fetch(`${origin}/api/offline/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        animeId: '400602',
        episodeNumber: 2,
        animeTitle: '葬送的芙莉莲',
        episodeTitle: '第 2 话 (HLS)',
        sourceId: 'animer-builtin-demo',
        episodeUrl: `${origin}/demo-upstream/protected-hls/master.m3u8`,
        fetchDanmaku: false,
      }),
    });
    assert.equal(startResp.status, 200);
    const { item } = await startResp.json();
    const done = await app.offlineCacheService.waitForDownload(item.cache_id);
    assert.equal(done.status, 'ready');
    assert.equal(done.stream_type, 'hls');
    assert.equal(done.entry_file, 'playlist.m3u8');
    assert.ok(done.total_segments >= 1);

    // Verify zero synchronous writes under offlineRoot; all segments + playlist.m3u8 written via fs.promises.writeFile
    const offlinePrefix = app.offlineCacheService.offlineRoot;
    const syncOfflineWrites = syncWriteSpy.mock.calls.filter((c) =>
      String(c.arguments[0] || '').startsWith(offlinePrefix)
    );
    const asyncOfflineWrites = asyncWriteSpy.mock.calls
      .map((c) => String(c.arguments[0] || ''))
      .filter((p) => p.startsWith(offlinePrefix));
    assert.equal(syncOfflineWrites.length, 0, 'HLS caching must not call fs.writeFileSync under offlineRoot');
    assert.ok(asyncOfflineWrites.some((p) => path.basename(p).startsWith('seg_0000')));
    assert.ok(asyncOfflineWrites.some((p) => path.basename(p) === 'playlist.m3u8'));

    const m3u8Text = await (await fetch(`${origin}${done.playUrl}`)).text();
    assert.ok(m3u8Text.includes('#EXTM3U'));
    assert.ok(m3u8Text.includes(`/api/offline/file/${item.cache_id}/seg_0000`));

    // Verify first local segment serves 200
    const segLine = m3u8Text.split('\n').find((l) => l.startsWith('/api/offline/file/'));
    assert.ok(segLine);
    const segResp = await fetch(`${origin}${segLine.trim()}`);
    assert.equal(segResp.status, 200);
    assert.ok((await segResp.arrayBuffer()).byteLength > 0);
  });

  await t.test('4. Source patrol 3-strike auto-disable, runtime failure reporting & one-click disable-failing', async () => {
    // Run patrol 3 times: strike 1 & 2 keep enabled, strike 3 auto-disables bad-patrol-test
    const r1 = await (await fetch(`${origin}/api/sources/patrol`, { method: 'POST', body: '{}' })).json();
    const s1 = r1.results.find((x) => x.sourceId === 'bad-patrol-test');
    assert.equal(s1.ok, false);
    assert.equal(s1.consecutiveFailures, 1);
    assert.equal(s1.disabledByPatrol, false);

    const r2 = await (await fetch(`${origin}/api/sources/patrol`, { method: 'POST', body: '{}' })).json();
    const s2 = r2.results.find((x) => x.sourceId === 'bad-patrol-test');
    assert.equal(s2.consecutiveFailures, 2);
    assert.equal(s2.disabledByPatrol, false);

    const r3 = await (await fetch(`${origin}/api/sources/patrol`, { method: 'POST', body: '{}' })).json();
    const s3 = r3.results.find((x) => x.sourceId === 'bad-patrol-test');
    assert.equal(s3.consecutiveFailures, 3);
    assert.equal(s3.disabledByPatrol, true);
    assert.equal(r3.autoDisabled.length, 1);
    assert.equal(r3.sources.find((s) => s.id === 'bad-patrol-test')?.enabled, false);

    // Re-enable, report a runtime playback failure, then verify one-click disable-failing
    await fetch(`${origin}/api/sources/bad-patrol-test`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    const rep = await (
      await fetch(`${origin}/api/sources/bad-patrol-test/report-failure`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: '视频流连接超时' }),
      })
    ).json();
    assert.equal(rep.ok, true);
    assert.equal(rep.data.consecutiveFailures, 4);

    const patrolStatus = await (await fetch(`${origin}/api/sources/patrol/status`)).json();
    assert.equal(patrolStatus.failingEnabledCount, 1);

    const dis = await (
      await fetch(`${origin}/api/sources/disable-failing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ minFailures: 1 }),
      })
    ).json();
    assert.equal(dis.disabledCount, 1);
    assert.deepEqual(dis.disabledIds, ['bad-patrol-test']);
  });
});
