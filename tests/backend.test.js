import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../src/server.js';
import { buildDiscoverRequest, computeCurrentAnimeSeason, upgradeBangumiCoverUrl } from '../src/services/bangumi.js';
import { generateDandanSignature, parseBilibiliXml } from '../src/services/danmaku.js';
import { buildSearchKeywords, extractAliasesFromInfobox, extractSeasonNumber, scoreCandidateMatch } from '../src/utils/text.js';
import { attachTestAuth } from './_testAuth.js';

async function startMockServer(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => srv.close(resolve)),
  };
}

test('Animer end-to-end backend verification', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-test-'));
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(tmpDir, 'data'),
    userSourcesDir: path.join(tmpDir, 'user-sources'),
    allowPrivateUpstream: true,
  });
  const { origin } = await app.start();
  attachTestAuth(t, app, origin);

  t.after(async () => {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. Health endpoint & SQLite WAL store ready', async () => {
    const resp = await fetch(`${origin}/api/health`);
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.ok, true);
    assert.equal(body.storageEngine, 'sqlite');
    assert.ok(body.sourcesCount >= 1);
  });

  await t.test('2. Built-in demo source search, detail, and health check persisted', async () => {
    const searchResp = await fetch(`${origin}/api/sources/search?q=${encodeURIComponent('葬送的芙莉莲')}`);
    assert.equal(searchResp.status, 200);
    const searchData = await searchResp.json();
    const demo = searchData.results.find((r) => r.sourceId === 'animer-builtin-demo');
    assert.ok(demo && demo.ok && demo.items.length === 1);
    assert.equal(demo.items[0].routes.length, 2);

    const hcResp = await fetch(`${origin}/api/sources/animer-builtin-demo/health`, { method: 'POST' });
    const hc = await hcResp.json();
    assert.equal(hc.ok, true);
    assert.equal(hc.healthStatus, 'ok');

    const listResp = await fetch(`${origin}/api/sources`);
    const listData = await listResp.json();
    const persisted = listData.sources.find((s) => s.id === 'animer-builtin-demo');
    assert.equal(persisted.healthStatus, 'ok');
    assert.equal(typeof persisted.latencyMs, 'number');
  });

  await t.test('3. Local streaming proxy bypasses Referer 403, adds CORS, rewrites .m3u8, and supports Range', async () => {
    // Direct upstream access WITHOUT Referer/Token MUST fail with 403 and no CORS
    const directBlocked = await fetch(`${origin}/demo-upstream/protected-hls/master.m3u8`);
    assert.equal(directBlocked.status, 403);
    assert.equal(directBlocked.headers.get('access-control-allow-origin'), null);

    // Resolve via built-in demo source (Route 2: protected HLS)
    const resolveHlsResp = await fetch(`${origin}/api/sources/animer-builtin-demo/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        episodeUrl: `${origin}/demo-upstream/protected-hls/master.m3u8?ep=1`,
      }),
    });
    assert.equal(resolveHlsResp.status, 200);
    const resolvedHls = await resolveHlsResp.json();
    assert.equal(resolvedHls.type, 'hls');
    assert.ok(resolvedHls.proxyPath.includes('/api/proxy/stream/'));

    // Fetch master playlist via proxy -> HTTP 200 + CORS + rewritten variant URI
    const masterResp = await fetch(`${origin}${resolvedHls.proxyPath}`);
    assert.equal(masterResp.status, 200);
    assert.equal(masterResp.headers.get('access-control-allow-origin'), '*');
    const masterText = await masterResp.text();
    assert.ok(masterText.includes('#EXTM3U'));
    const variantLine = masterText.split('\n').find((l) => l.startsWith('/api/proxy/stream/'));
    assert.ok(variantLine, 'Master playlist variant URI should be rewritten to proxy path');

    // Fetch child 720p media playlist via proxy -> init.mp4 & seg_000.m4s rewritten
    const mediaResp = await fetch(`${origin}${variantLine}`);
    assert.equal(mediaResp.status, 200);
    const mediaText = await mediaResp.text();
    const initMatch = /#EXT-X-MAP:URI="([^"]+)"/.exec(mediaText);
    assert.ok(initMatch && initMatch[1].startsWith('/api/proxy/stream/'), 'EXT-X-MAP URI should be rewritten');
    const segLine = mediaText.split('\n').find((l) => l.startsWith('/api/proxy/stream/'));
    assert.ok(segLine, 'Segment URI should be rewritten');

    // Fetch init.mp4 and first .m4s segment through proxy -> 200 + binary payload
    const initResp = await fetch(`${origin}${initMatch[1]}`);
    assert.equal(initResp.status, 200);
    assert.equal(initResp.headers.get('access-control-allow-origin'), '*');
    const initBuf = await initResp.arrayBuffer();
    assert.ok(initBuf.byteLength > 200);

    const segResp = await fetch(`${origin}${segLine}`);
    assert.equal(segResp.status, 200);
    const segBuf = await segResp.arrayBuffer();
    assert.ok(segBuf.byteLength > 10000);

    // Verify Direct MP4 proxy supports byte-range seeking (206 Partial Content)
    const resolveMp4Resp = await fetch(`${origin}/api/sources/animer-builtin-demo/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episodeUrl: `${origin}/demo-upstream/direct/ep01.mp4` }),
    });
    const resolvedMp4 = await resolveMp4Resp.json();
    const rangeResp = await fetch(`${origin}${resolvedMp4.proxyPath}`, {
      headers: { Range: 'bytes=0-1023' },
    });
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers.get('access-control-allow-origin'), '*');
    assert.match(rangeResp.headers.get('content-range') || '', /^bytes 0-1023\/\d+$/);
    const chunk = await rangeResp.arrayBuffer();
    assert.equal(chunk.byteLength, 1024);
  });

  await t.test('4. Declarative MacCMS & HTML-Rule custom plugins hot-load, search, parse routes, and delete cleanly', async () => {
    const mockUpstream = await startMockServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/api.php/provide/vod/') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 1,
            list: [
              {
                vod_id: 777,
                vod_name: '葬送的芙莉莲',
                vod_remarks: '全28集',
                vod_play_from: '普通线路$$$高速M3U8',
                vod_play_url: '第01集$https://cdn.example/1.mp4$$$第01集$https://cdn.example/1.m3u8#第02集$https://cdn.example/2.m3u8',
              },
            ],
          })
        );
        return;
      }
      if (u.pathname === '/html/search') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<div class="list"><a href="/html/anime/99" title="孤独摇滚！">孤独摇滚！</a></div>');
        return;
      }
      if (u.pathname === '/html/anime/99') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<div class="eps"><a href="/html/play/99-1">第01话</a><a href="/html/play/99-2">第02话</a></div>');
        return;
      }
      if (u.pathname === '/html/play/99-1') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<script>var player_aaaa={"url":"https://stream.example/bocchi-01.m3u8"};</script>');
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });

    t.after(() => mockUpstream.close());

    // Save MacCMS rule via API
    const saveMac = await fetch(`${origin}/api/sources/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'mock-mac.source.json',
        content: JSON.stringify({
          id: 'mock-maccms',
          name: 'Mock MacCMS',
          type: 'maccms',
          apiUrl: `${mockUpstream.origin}/api.php/provide/vod/`,
          preferM3u8: true,
        }),
      }),
    });
    assert.equal(saveMac.status, 200);

    const macSearch = await (await fetch(`${origin}/api/sources/mock-maccms/search?q=芙莉莲`)).json();
    assert.equal(macSearch.items.length, 1);
    assert.equal(macSearch.items[0].routes[0].name, '高速M3U8');
    assert.equal(macSearch.items[0].routes[0].episodes.length, 2);

    // Save HTML scraping rule via API
    const saveHtml = await fetch(`${origin}/api/sources/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'mock-html.source.json',
        content: JSON.stringify({
          id: 'mock-html',
          name: 'Mock HTML Rule',
          type: 'html-rule',
          baseUrl: mockUpstream.origin,
          search: {
            url: `${mockUpstream.origin}/html/search?wd={{keyword}}`,
            itemRegex: '<a[^>]+href="([^"]+)"[^>]*title="([^"]+)"',
            idGroup: 1,
            titleGroup: 2,
          },
          detail: {
            url: '{{baseUrl}}{{id}}',
            episodeRegex: '<a[^>]+href="(/html/play/[^"]+)"[^>]*>([^<]+)</a>',
            episodeUrlGroup: 1,
            episodeTitleGroup: 2,
          },
          stream: { mode: 'm3u8-sniff' },
        }),
      }),
    });
    assert.equal(saveHtml.status, 200);

    const htmlSearch = await (await fetch(`${origin}/api/sources/mock-html/search?q=孤独摇滚`)).json();
    assert.equal(htmlSearch.items[0].title, '孤独摇滚！');
    const htmlDet = await (await fetch(`${origin}/api/sources/mock-html/detail?id=${encodeURIComponent(htmlSearch.items[0].id)}`)).json();
    assert.equal(htmlDet.routes[0].episodes.length, 2);
    const htmlStream = await (
      await fetch(`${origin}/api/sources/mock-html/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeUrl: htmlDet.routes[0].episodes[0].url }),
      })
    ).json();
    assert.equal(htmlStream.rawUrl, 'https://stream.example/bocchi-01.m3u8');
    assert.equal(htmlStream.type, 'hls');

    // Delete custom sources cleanly
    await fetch(`${origin}/api/sources/mock-maccms`, { method: 'DELETE' });
    await fetch(`${origin}/api/sources/mock-html`, { method: 'DELETE' });
  });

  await t.test('5. Dandanplay SHA-256 signature, auto-match against mock API, and XML parser', async () => {
    const expected = crypto
      .createHash('sha256')
      .update('testApp1735660800/api/v2/comment/123450001testSecret')
      .digest('base64');
    assert.equal(generateDandanSignature('testApp', 1735660800, '/api/v2/comment/123450001', 'testSecret'), expected);

    const seenHeaders = [];
    const mockDandan = await startMockServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      seenHeaders.push({
        path: u.pathname,
        appId: req.headers['x-appid'],
        ts: req.headers['x-timestamp'],
        sig: req.headers['x-signature'],
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (u.pathname === '/api/v2/search/episodes') {
        res.end(
          JSON.stringify({
            success: true,
            animes: [
              {
                animeId: 18001,
                animeTitle: '葬送的芙莉莲',
                episodes: [{ episodeId: 180010001, episodeTitle: '第1话 冒险的终点' }],
              },
            ],
          })
        );
        return;
      }
      if (u.pathname === '/api/v2/comment/180010001') {
        res.end(
          JSON.stringify({
            count: 2,
            comments: [
              { cid: 1, p: '1.25,1,16777215,u1', m: '神回预定' },
              { cid: 2, p: '5.5,5,16711680,u2', m: '顶部红字测试' },
            ],
          })
        );
        return;
      }
      res.end('{}');
    });
    t.after(() => mockDandan.close());

    await fetch(`${origin}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dandanplayBaseUrl: mockDandan.origin,
        dandanplayAppId: 'myApp',
        dandanplayAppSecret: 'mySecret',
      }),
    });

    const matchResp = await fetch(
      `${origin}/api/danmaku/match?animeId=400602&titleCn=${encodeURIComponent('葬送的芙莉莲')}&episode=1`
    );
    const matchData = await matchResp.json();
    assert.equal(matchData.matched, true);
    assert.equal(matchData.count, 2);
    assert.equal(matchData.comments[0].text, '神回预定');
    assert.equal(matchData.comments[1].mode, 'top');
    assert.equal(matchData.comments[1].color, '#ff0000');
    const searchReq = seenHeaders.find((h) => h.path === '/api/v2/search/episodes');
    assert.ok(searchReq, 'Should call /api/v2/search/episodes when bgmtv returns empty');
    assert.equal(searchReq.appId, 'myApp');
    assert.equal(
      searchReq.sig,
      generateDandanSignature('myApp', searchReq.ts, '/api/v2/search/episodes', 'mySecret')
    );

    // Local Bilibili XML danmaku parsing
    const xmlComments = parseBilibiliXml(
      '<i><d p="12.3,1,25,16777215,0,0,0,0">第一条XML弹幕</d><d p="20.0,4,25,65280,0,0,0,0">底部绿字</d></i>'
    );
    assert.equal(xmlComments.length, 2);
    assert.equal(xmlComments[0].time, 12.3);
    assert.equal(xmlComments[1].mode, 'bottom');
    assert.equal(xmlComments[1].color, '#00ff00');
  });

  await t.test('6. External player launch spec (IINA & mpv) with resume timestamp & headers', async () => {
    const fakeBin = path.join(tmpDir, 'fake-mpv');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    app.store.updateSettings({ mpvPath: fakeBin, iinaPath: fakeBin });

    const mpvProxySpec = app.externalPlayerService.buildLaunchSpec({
      player: 'mpv',
      proxyUrl: `${origin}/api/proxy/stream/tok/playlist.m3u8`,
      rawUrl: 'https://cdn.example/video.m3u8',
      headers: { Referer: 'https://ref.example/' },
      title: '芙莉莲 EP01',
      startSec: 142,
      mode: 'proxy',
    });
    assert.equal(mpvProxySpec.ok, true);
    assert.ok(mpvProxySpec.args.includes('--start=142'));
    assert.ok(mpvProxySpec.args.includes('--force-media-title=芙莉莲 EP01'));
    assert.equal(mpvProxySpec.args.at(-1), `${origin}/api/proxy/stream/tok/playlist.m3u8`);

    const iinaDirectSpec = app.externalPlayerService.buildLaunchSpec({
      player: 'iina',
      proxyUrl: `${origin}/api/proxy/stream/tok/playlist.m3u8`,
      rawUrl: 'https://cdn.example/video.m3u8',
      headers: { Referer: 'https://ref.example/' },
      title: '芙莉莲 EP01',
      startSec: 88,
      mode: 'direct',
    });
    assert.equal(iinaDirectSpec.ok, true);
    assert.ok(iinaDirectSpec.args.includes('--mpv-start=88'));
    assert.ok(iinaDirectSpec.args.some((a) => a.includes('Referer: https://ref.example/')));
  });

  await t.test('7. Favorites, exact-second watch history, and JSON export/import persistence', async () => {
    await fetch(`${origin}/api/favorites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anime_id: '400602',
        title: '葬送のフリーレン',
        title_cn: '葬送的芙莉莲',
        score: 8.9,
        total_eps: 28,
        status: 'watching',
      }),
    });

    const favs = await (await fetch(`${origin}/api/favorites?status=watching`)).json();
    assert.equal(favs.items.length, 1);
    assert.equal(favs.items[0].title_cn, '葬送的芙莉莲');

    await fetch(`${origin}/api/history/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anime_id: '400602',
        episode_number: 1,
        episode_title: '第 01 话',
        anime_title_cn: '葬送的芙莉莲',
        source_id: 'animer-builtin-demo',
        route_name: '线路二 · HLS 防盗链 (.m3u8)',
        position_sec: 7.4,
        duration_sec: 12.0,
      }),
    });

    const hist = await (await fetch(`${origin}/api/history/400602`)).json();
    assert.equal(hist.items.length, 1);
    assert.equal(hist.items[0].position_sec, 7.4);

    const exported = await (await fetch(`${origin}/api/data/export`)).json();
    assert.equal(exported.favorites.length, 1);
    assert.equal(exported.watch_history.length, 1);
  });

  await t.test('8. Image proxy caches in memory & disk, deduplicates concurrent fetches, and returns 304 on ETag', async () => {
    let upstreamHits = 0;
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );
    const mockImgServer = await startMockServer((req, res) => {
      upstreamHits += 1;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': pngBytes.length });
        res.end(pngBytes);
      }, 35);
    });
    t.after(() => mockImgServer.close());

    const proxyUrl = `${origin}/api/proxy/image?url=${encodeURIComponent(`${mockImgServer.origin}/poster.png`)}`;

    // 3 concurrent requests must collapse into 1 upstream fetch
    const [r1, r2, r3] = await Promise.all([fetch(proxyUrl), fetch(proxyUrl), fetch(proxyUrl)]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    assert.equal(upstreamHits, 1, 'Concurrent image requests should be deduplicated');

    const etag = r1.headers.get('etag');
    assert.ok(etag, 'Image proxy should emit ETag');
    assert.match(r1.headers.get('cache-control') || '', /max-age=604800/);

    const buf1 = Buffer.from(await r1.arrayBuffer());
    assert.deepEqual(buf1, pngBytes);
    await r2.arrayBuffer();
    await r3.arrayBuffer();

    // Conditional request with matching ETag returns 304 without hitting upstream
    const r304 = await fetch(proxyUrl, { headers: { 'If-None-Match': etag } });
    assert.equal(r304.status, 304);
    assert.equal(upstreamHits, 1);

    // Clearing cache drops cached image so next request hits upstream again
    await fetch(`${origin}/api/cache/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const rAfterClear = await fetch(proxyUrl);
    assert.equal(rAfterClear.status, 200);
    await rAfterClear.arrayBuffer();
    assert.equal(upstreamHits, 2);
  });

  await t.test('9. Store getCacheEntry supports stale-while-revalidate reads and ETag 304 on static assets', async () => {
    app.store.setCache('swr:test', { hello: 'world' }, -1000);
    assert.equal(app.store.getCache('swr:test'), null);

    app.store.setCache('swr:test2', { hello: 'stale-ok' }, -1000);
    const staleEntry = app.store.getCacheEntry('swr:test2', { allowExpired: true });
    assert.ok(staleEntry);
    assert.equal(staleEntry.expired, true);
    assert.deepEqual(staleEntry.payload, { hello: 'stale-ok' });

    const cssResp1 = await fetch(`${origin}/css/app.css`);
    assert.equal(cssResp1.status, 200);
    const cssEtag = cssResp1.headers.get('etag');
    assert.ok(cssEtag);
    await cssResp1.text();

    const cssResp2 = await fetch(`${origin}/css/app.css`, { headers: { 'If-None-Match': cssEtag } });
    assert.equal(cssResp2.status, 304);
  });

  await t.test('10. HLS proxy prefetches segments into RAM cache, serves 206 Range from cache, retries 503, and supports prewarm', async () => {
    const hits = new Map();
    let seg2FlakyAttempts = 0;
    const segPayloads = {
      '/hls/init.mp4': Buffer.alloc(512, 0x11),
      '/hls/seg_0.m4s': Buffer.alloc(4096, 0x22),
      '/hls/seg_1.m4s': Buffer.alloc(4096, 0x33),
      '/hls/seg_2.m4s': Buffer.alloc(4096, 0x44),
      '/hls/seg_3.m4s': Buffer.alloc(4096, 0x55),
    };

    const mockHlsServer = await startMockServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      hits.set(u.pathname, (hits.get(u.pathname) || 0) + 1);

      if (u.pathname === '/hls/master.m3u8') {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1200000\n720p.m3u8\n');
        return;
      }
      if (u.pathname === '/hls/720p.m3u8') {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        res.end(
          [
            '#EXTM3U',
            '#EXT-X-VERSION:7',
            '#EXT-X-TARGETDURATION:3',
            '#EXT-X-PLAYLIST-TYPE:VOD',
            '#EXT-X-MAP:URI="init.mp4"',
            '#EXTINF:3.0,',
            'seg_0.m4s',
            '#EXTINF:3.0,',
            'seg_1.m4s',
            '#EXTINF:3.0,',
            'seg_2.m4s',
            '#EXTINF:3.0,',
            'seg_3.m4s',
            '#EXT-X-ENDLIST',
          ].join('\n')
        );
        return;
      }
      if (u.pathname === '/hls/seg_2.m4s' && seg2FlakyAttempts === 0) {
        seg2FlakyAttempts += 1;
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Temporary upstream 503');
        return;
      }
      const payload = segPayloads[u.pathname];
      if (payload) {
        res.writeHead(200, {
          'Content-Type': u.pathname.endsWith('.mp4') ? 'video/mp4' : 'video/iso.segment',
          'Content-Length': payload.length,
        });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    t.after(() => mockHlsServer.close());

    // Register & prewarm session via /api/proxy/register + /api/proxy/prewarm
    const regResp = await fetch(`${origin}/api/proxy/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${mockHlsServer.origin}/hls/master.m3u8`, type: 'hls' }),
    });
    const reg = await regResp.json();
    assert.equal(reg.isHls, true);

    const warmResp = await fetch(`${origin}/api/proxy/prewarm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: reg.token }),
    });
    const warm = await warmResp.json();
    assert.equal(warm.ok, true);
    assert.equal(warm.warming, true);

    // Give prewarm background fetch a brief moment to populate VOD playlist + initial segments
    await new Promise((r) => setTimeout(r, 120));

    const masterResp = await fetch(`${origin}${reg.proxyPath}`);
    const masterText = await masterResp.text();
    const variantPath = masterText.split('\n').find((l) => l.startsWith('/api/proxy/stream/'));
    assert.ok(variantPath);

    // Media playlist should already be cached from prewarm
    const mediaResp = await fetch(`${origin}${variantPath}`);
    assert.equal(mediaResp.status, 200);
    assert.equal(mediaResp.headers.get('x-animer-proxy-cache'), 'HIT');
    const mediaText = await mediaResp.text();
    const segPaths = mediaText.split('\n').filter((l) => l.startsWith('/api/proxy/stream/'));
    assert.equal(segPaths.length, 4);

    // First segment should serve from RAM cache (HIT or COALESCE)
    const seg0Resp = await fetch(`${origin}${segPaths[0]}`);
    assert.equal(seg0Resp.status, 200);
    assert.ok(['HIT', 'COALESCE'].includes(seg0Resp.headers.get('x-animer-proxy-cache')));
    const seg0Buf = Buffer.from(await seg0Resp.arrayBuffer());
    assert.deepEqual(seg0Buf, segPayloads['/hls/seg_0.m4s']);

    // Wait briefly for lookahead prefetch of seg_2 (which hits transient 503 once and auto-retries!)
    const seg2Resp = await fetch(`${origin}${segPaths[2]}`);
    assert.equal(seg2Resp.status, 200);
    const seg2Buf = Buffer.from(await seg2Resp.arrayBuffer());
    assert.deepEqual(seg2Buf, segPayloads['/hls/seg_2.m4s']);
    assert.equal(seg2FlakyAttempts, 1, 'Transient 503 should have been encountered and transparently retried');

    // Byte-range request on cached seg_0 must return 206 Partial Content without hitting upstream again
    const seg0HitsBefore = hits.get('/hls/seg_0.m4s') || 0;
    const rangeResp = await fetch(`${origin}${segPaths[0]}`, { headers: { Range: 'bytes=0-15' } });
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers.get('x-animer-proxy-cache'), 'HIT');
    assert.equal(rangeResp.headers.get('content-range'), 'bytes 0-15/4096');
    const rangeBuf = Buffer.from(await rangeResp.arrayBuffer());
    assert.equal(rangeBuf.length, 16);
    assert.equal(hits.get('/hls/seg_0.m4s'), seg0HitsBefore, 'Range request on cached segment must not hit upstream');
  });

  await t.test('11. Stream resolution caches/deduplicates calls and external players include smooth buffer flags', async () => {
    const epUrl = `${origin}/demo-upstream/protected-hls/master.m3u8?ep=cache-test`;
    const [r1, r2] = await Promise.all([
      fetch(`${origin}/api/sources/animer-builtin-demo/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeUrl: epUrl }),
      }).then((r) => r.json()),
      fetch(`${origin}/api/sources/animer-builtin-demo/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeUrl: epUrl }),
      }).then((r) => r.json()),
    ]);
    assert.ok(r1.token && r1.token === r2.token);
    assert.equal(r1.proxyPath, r2.proxyPath);

    const fakeBin = path.join(tmpDir, 'fake-mpv-2');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    app.store.updateSettings({ mpvPath: fakeBin, iinaPath: fakeBin });

    const mpvSpec = app.externalPlayerService.buildLaunchSpec({
      player: 'mpv',
      proxyUrl: r1.proxyUrl,
      rawUrl: r1.rawUrl,
      title: 'Cache Test',
      mode: 'proxy',
    });
    assert.ok(mpvSpec.args.includes('--cache=yes'));
    assert.ok(mpvSpec.args.includes('--demuxer-readahead-secs=30'));

    const iinaSpec = app.externalPlayerService.buildLaunchSpec({
      player: 'iina',
      proxyUrl: r1.proxyUrl,
      rawUrl: r1.rawUrl,
      title: 'Cache Test',
      mode: 'proxy',
    });
    assert.ok(iinaSpec.args.includes('--mpv-cache=yes'));
    assert.ok(iinaSpec.args.includes('--mpv-demuxer-readahead-secs=30'));
  });

  await t.test('12. Super-Resolution settings persistence & mpv/IINA GLSL shader injection', async () => {
    // Verify default Super-Res settings
    const initRes = await (await fetch(`${origin}/api/settings`)).json();
    assert.equal(initRes.settings.superResMode, 'off');
    assert.equal(initRes.settings.superResExternalSync, true);

    // Update Super-Res settings and confirm persistence
    const patchRes = await (
      await fetch(`${origin}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          superResMode: 'anime4k-fast',
          superResStrength: 0.75,
          superResDenoise: 0.4,
          superResVivid: true,
        }),
      })
    ).json();
    assert.equal(patchRes.settings.superResMode, 'anime4k-fast');
    assert.equal(patchRes.settings.superResStrength, 0.75);
    assert.equal(patchRes.settings.superResDenoise, 0.4);
    assert.equal(patchRes.settings.superResVivid, true);

    const fakeBin = path.join(tmpDir, 'fake-mpv-sr');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    app.store.updateSettings({ mpvPath: fakeBin, iinaPath: fakeBin });

    // Anime4K mode attaches animer-anime4k.glsl + ewa_lanczossharp
    const mpvA4k = app.externalPlayerService.buildLaunchSpec({
      player: 'mpv',
      proxyUrl: `${origin}/api/proxy/stream/tok/playlist.m3u8`,
      title: 'SR Test',
    });
    assert.ok(mpvA4k.superResShader && mpvA4k.superResShader.endsWith('animer-anime4k.glsl'));
    assert.ok(fs.existsSync(mpvA4k.superResShader));
    assert.ok(mpvA4k.args.some((a) => a.startsWith('--glsl-shaders=') && a.endsWith('animer-anime4k.glsl')));
    assert.ok(mpvA4k.args.includes('--scale=ewa_lanczossharp'));

    // CAS mode attaches animer-cas.glsl on IINA without forcing ewa_lanczossharp
    const iinaCas = app.externalPlayerService.buildLaunchSpec({
      player: 'iina',
      proxyUrl: `${origin}/api/proxy/stream/tok/playlist.m3u8`,
      title: 'SR Test',
      superResMode: 'cas',
    });
    assert.ok(iinaCas.superResShader && iinaCas.superResShader.endsWith('animer-cas.glsl'));
    assert.ok(fs.existsSync(iinaCas.superResShader));
    assert.ok(iinaCas.args.some((a) => a.startsWith('--mpv-glsl-shaders=') && a.endsWith('animer-cas.glsl')));
    assert.ok(!iinaCas.args.includes('--mpv-scale=ewa_lanczossharp'));

    // Explicit off omits shader args
    const mpvOff = app.externalPlayerService.buildLaunchSpec({
      player: 'mpv',
      proxyUrl: `${origin}/api/proxy/stream/tok/playlist.m3u8`,
      title: 'SR Off',
      superResMode: 'off',
    });
    assert.equal(mpvOff.superResShader, null);
    assert.ok(!mpvOff.args.some((a) => a.includes('--glsl-shaders')));
  });

  await t.test('13. Bangumi cover URL normalizer upgrades blurry 150px legacy thumbnails to 800px Retina HD', () => {
    assert.equal(
      upgradeBangumiCoverUrl('http://lain.bgm.tv/pic/cover/c/fc/d2/449346_0ql6W.jpg'),
      'https://lain.bgm.tv/r/800/pic/cover/l/fc/d2/449346_0ql6W.jpg'
    );
    assert.equal(
      upgradeBangumiCoverUrl('http://lain.bgm.tv/pic/cover/l/fc/d2/449346_0ql6W.jpg'),
      'https://lain.bgm.tv/r/800/pic/cover/l/fc/d2/449346_0ql6W.jpg'
    );
    assert.equal(
      upgradeBangumiCoverUrl('https://lain.bgm.tv/r/400/pic/cover/l/13/c5/400602_ZI8Y9.jpg'),
      'https://lain.bgm.tv/r/800/pic/cover/l/13/c5/400602_ZI8Y9.jpg'
    );
    assert.equal(upgradeBangumiCoverUrl('/demo-upstream/posters/frieren.svg'), '/demo-upstream/posters/frieren.svg');
  });

  await t.test('14. Smart title matching extracts seasons, builds fallback keywords, and scores season/format alignment', () => {
    assert.equal(extractSeasonNumber('冰之城墙 第二季'), 2);
    assert.equal(extractSeasonNumber('冰之城墙 2'), 2);
    assert.equal(extractSeasonNumber('冰之城墙S2'), 2);
    assert.equal(extractSeasonNumber('大理寺日志 第三季'), 3);
    assert.equal(extractSeasonNumber('无职转生 II ～异世界～'), 2);
    assert.equal(extractSeasonNumber('葬送的芙莉莲'), null);

    const kw1 = buildSearchKeywords({ titleCn: '铁旅！meet with 铁道少女', title: 'てつりょー！' });
    assert.ok(kw1.includes('铁旅！meet with 铁道少女'));
    assert.ok(kw1.includes('铁旅'), 'Should generate subtitle-stripped fallback keyword');

    const kw2 = buildSearchKeywords({ titleCn: '冰之城墙 第二季', title: '氷の城壁 第2期' });
    assert.equal(kw2[0], '冰之城墙 第二季');
    assert.ok(kw2.includes('冰之城墙'), 'Should generate season-stripped fallback keyword');

    const aliases = extractAliasesFromInfobox([{ key: '别名', value: '芙莉莲 / Frieren' }]);
    assert.deepEqual(aliases, ['芙莉莲', 'Frieren']);

    // Season 2 target matches "冰之城墙 2" and "冰之城墙S2" strongly, beating Season 1 and junk
    const s2Exact = scoreCandidateMatch('冰之城墙 2', {
      targetTitles: ['冰之城墙 第二季'],
      targetSeason: 2,
    });
    const s2Code = scoreCandidateMatch('冰之城墙S2', {
      targetTitles: ['冰之城墙 第二季'],
      targetSeason: 2,
    });
    const s1Only = scoreCandidateMatch('冰之城墙', {
      targetTitles: ['冰之城墙 第二季'],
      targetSeason: 2,
    });
    const s3Wrong = scoreCandidateMatch('冰之城墙 第三季', {
      targetTitles: ['冰之城墙 第二季'],
      targetSeason: 2,
    });
    const junk = scoreCandidateMatch('完全无关的少儿动画', {
      targetTitles: ['冰之城墙 第二季'],
      targetSeason: 2,
    });
    assert.ok(s2Exact >= 0.9, `Expected >= 0.9, got ${s2Exact}`);
    assert.ok(s2Code >= 0.9, `Expected >= 0.9, got ${s2Code}`);
    assert.ok(s2Exact > s1Only, 'Matching season should beat season-less candidate');
    assert.ok(s1Only > s3Wrong, 'Wrong season should be penalized');
    assert.ok(junk < 0.3, `Unrelated candidate should score < 0.3, got ${junk}`);

    // Season 1 TV target penalizes Season 2 and unrelated Movie
    const tvS1 = scoreCandidateMatch('葬送的芙莉莲', { targetTitles: ['葬送的芙莉莲'], targetSeason: null });
    const tvS2 = scoreCandidateMatch('葬送的芙莉莲 第二季', { targetTitles: ['葬送的芙莉莲'], targetSeason: null });
    const movie = scoreCandidateMatch('葬送的芙莉莲 剧场版', { targetTitles: ['葬送的芙莉莲'], targetSeason: null });
    assert.ok(tvS1 > tvS2, 'Season 1 target should beat Season 2 candidate');
    assert.ok(tvS1 > movie, 'TV target should beat Movie candidate');
  });

  await t.test('15. POST /api/sources/smart-match uses Stage-2 fallback keywords and rejects low-confidence noise', async () => {
    const mockSmart = await startMockServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const wd = u.searchParams.get('wd') || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (u.pathname === '/src-a/vod/') {
        // Source A only matches when stripped keyword "冰之城墙" is queried!
        if (wd === '冰之城墙') {
          res.end(
            JSON.stringify({
              code: 1,
              list: [
                {
                  vod_id: 'a-101',
                  vod_name: '冰之城墙',
                  vod_play_from: '路线1',
                  vod_play_url: '第01集$https://cdn.example/s1-1.m3u8',
                },
                {
                  vod_id: 'a-202',
                  vod_name: '冰之城墙 第2季',
                  vod_play_from: '极速M3U8',
                  vod_play_url: '第01集$https://cdn.example/s2-1.m3u8',
                },
              ],
            })
          );
          return;
        }
        res.end(JSON.stringify({ code: 1, list: [] }));
        return;
      }
      if (u.pathname === '/src-b/vod/') {
        // Source B returns irrelevant noise even on primary keyword
        res.end(
          JSON.stringify({
            code: 1,
            list: [
              {
                vod_id: 'b-999',
                vod_name: '完全无关的热门综艺',
                vod_play_from: '默认',
                vod_play_url: '第01集$https://cdn.example/junk.m3u8',
              },
            ],
          })
        );
        return;
      }
      res.end(JSON.stringify({ code: 1, list: [] }));
    });
    t.after(() => mockSmart.close());

    // Register Source B (higher priority=10) and Source A (priority=20)
    await fetch(`${origin}/api/sources/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'smart-src-b.source.json',
        content: JSON.stringify({
          id: 'smart-src-b',
          name: '噪声源 B',
          type: 'maccms',
          priority: 10,
          apiUrl: `${mockSmart.origin}/src-b/vod/`,
        }),
      }),
    });
    await fetch(`${origin}/api/sources/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'smart-src-a.source.json',
        content: JSON.stringify({
          id: 'smart-src-a',
          name: '精准源 A',
          type: 'maccms',
          priority: 20,
          apiUrl: `${mockSmart.origin}/src-a/vod/`,
        }),
      }),
    });

    const matchRes = await (
      await fetch(`${origin}/api/sources/smart-match`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          animeId: '900001',
          titleCn: '冰之城墙 第二季',
          title: '氷の城壁 第2期',
          sourceIds: ['smart-src-b', 'smart-src-a'],
        }),
      })
    ).json();

    assert.ok(matchRes.recommended, 'Should recommend a source');
    assert.equal(matchRes.recommended.sourceId, 'smart-src-a', 'High-similarity fallback match should beat higher-priority noise');
    assert.equal(matchRes.recommended.candidateId, 'a-202', 'Should pick Season 2 candidate over Season 1');
    assert.equal(matchRes.recommended.lowConfidence, false);
    const srcARes = matchRes.results.find((r) => r.sourceId === 'smart-src-a');
    assert.equal(srcARes.matchedKeyword, '冰之城墙', 'Should record the fallback keyword that hit');

    // Low-confidence check when querying only noise source B
    const noiseOnly = await (
      await fetch(`${origin}/api/sources/smart-match`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          animeId: '900002',
          titleCn: '冰之城墙 第二季',
          sourceIds: ['smart-src-b'],
        }),
      })
    ).json();
    assert.equal(noiseOnly.recommended.sourceId, 'smart-src-b');
    assert.equal(noiseOnly.recommended.lowConfidence, true);

    await fetch(`${origin}/api/sources/smart-src-a`, { method: 'DELETE' });
    await fetch(`${origin}/api/sources/smart-src-b`, { method: 'DELETE' });
  });

  await t.test('16. Source priority reordering and per-anime sticky bindings persist & control smart-match', async () => {
    const mockTie = await startMockServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 1,
          list: [
            {
              vod_id: 'cand-1',
              vod_name: '葬送的芙莉莲',
              vod_play_from: '路线A$$$路线B',
              vod_play_url: '第01集$https://cdn.example/a1.m3u8$$$第01集$https://cdn.example/b1.m3u8',
            },
            {
              vod_id: 'cand-2',
              vod_name: '葬送的芙莉莲 粤语版',
              vod_play_from: '路线C',
              vod_play_url: '第01集$https://cdn.example/c1.m3u8',
            },
          ],
        })
      );
    });
    t.after(() => mockTie.close());

    await fetch(`${origin}/api/sources/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'tie-1.source.json',
        content: JSON.stringify({ id: 'tie-1', name: '源一', type: 'maccms', priority: 10, apiUrl: `${mockTie.origin}/1/` }),
      }),
    });
    await fetch(`${origin}/api/sources/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'tie-2.source.json',
        content: JSON.stringify({ id: 'tie-2', name: '源二', type: 'maccms', priority: 20, apiUrl: `${mockTie.origin}/2/` }),
      }),
    });

    // Reorder tie-2 above tie-1
    const reorderRes = await (
      await fetch(`${origin}/api/sources/reorder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderedIds: ['tie-2', 'tie-1'] }),
      })
    ).json();
    assert.equal(reorderRes.ok, true);
    const idx2 = reorderRes.sources.findIndex((s) => s.id === 'tie-2');
    const idx1 = reorderRes.sources.findIndex((s) => s.id === 'tie-1');
    assert.ok(idx2 >= 0 && idx1 >= 0 && idx2 < idx1, 'tie-2 should now precede tie-1');

    // Smart-match tie should now pick tie-2 first
    const smartTie = await (
      await fetch(`${origin}/api/sources/smart-match`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ animeId: '400602', titleCn: '葬送的芙莉莲', sourceIds: ['tie-1', 'tie-2'] }),
      })
    ).json();
    assert.equal(smartTie.recommended.sourceId, 'tie-2');
    assert.equal(smartTie.recommended.isBound, false);

    // Save sticky binding for anime 400602 -> tie-1, cand-2, route "路线C"
    const bindSave = await (
      await fetch(`${origin}/api/sources/binding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          animeId: '400602',
          sourceId: 'tie-1',
          sourceName: '源一',
          candidateId: 'cand-2',
          candidateTitle: '葬送的芙莉莲 粤语版',
          routeName: '路线C',
        }),
      })
    ).json();
    assert.equal(bindSave.ok, true);
    assert.equal(bindSave.binding.route_name, '路线C');

    // Smart-match now honors sticky binding
    const smartBound = await (
      await fetch(`${origin}/api/sources/smart-match`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ animeId: '400602', titleCn: '葬送的芙莉莲', sourceIds: ['tie-1', 'tie-2'] }),
      })
    ).json();
    assert.equal(smartBound.recommended.isBound, true);
    assert.equal(smartBound.recommended.sourceId, 'tie-1');
    assert.equal(smartBound.recommended.candidateId, 'cand-2');
    assert.equal(smartBound.recommended.routeName, '路线C');

    // Export includes anime_source_bindings, delete clears it, import restores it
    const exported = await (await fetch(`${origin}/api/data/export`)).json();
    assert.ok(Array.isArray(exported.anime_source_bindings));
    assert.equal(exported.anime_source_bindings.length, 1);

    await fetch(`${origin}/api/sources/binding/400602`, { method: 'DELETE' });
    const afterDel = await (await fetch(`${origin}/api/sources/binding/400602`)).json();
    assert.equal(afterDel.binding, null);

    await fetch(`${origin}/api/data/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(exported),
    });
    const afterImport = await (await fetch(`${origin}/api/sources/binding/400602`)).json();
    assert.equal(afterImport.binding?.source_id, 'tie-1');
    assert.equal(afterImport.binding?.route_name, '路线C');

    await fetch(`${origin}/api/sources/binding/400602`, { method: 'DELETE' });
    await fetch(`${origin}/api/sources/tie-1`, { method: 'DELETE' });
    await fetch(`${origin}/api/sources/tie-2`, { method: 'DELETE' });
  });

  await t.test('17. Bangumi season calculator and discover request builder generate valid v0 filter payloads', () => {
    const winter = computeCurrentAnimeSeason(new Date('2026-02-15T00:00:00Z'));
    assert.equal(winter.season, 'winter');
    assert.equal(winter.label, '2026 年 1 月冬番');
    assert.deepEqual(winter.airDate, ['>=2025-12-20', '<2026-04-01']);

    const fall = computeCurrentAnimeSeason(new Date('2026-11-10T00:00:00Z'));
    assert.equal(fall.season, 'fall');
    assert.equal(fall.label, '2026 年 10 月秋番');
    assert.deepEqual(fall.airDate, ['>=2026-09-20', '<2027-01-01']);

    const topReq = buildDiscoverRequest({ preset: 'top' });
    assert.equal(topReq.sort, 'rank');
    assert.deepEqual(topReq.body, {
      keyword: '',
      sort: 'rank',
      filter: { type: [2], rank: ['>=1'] },
    });

    const seasonTagReq = buildDiscoverRequest({
      preset: 'season',
      tag: '奇幻',
      now: new Date('2026-10-15T00:00:00Z'),
    });
    assert.equal(seasonTagReq.sort, 'heat');
    assert.deepEqual(seasonTagReq.body, {
      keyword: '',
      sort: 'heat',
      filter: {
        type: [2],
        air_date: ['>=2026-09-20', '<2027-01-01'],
        tag: ['奇幻'],
      },
    });

    const movieYearReq = buildDiscoverRequest({ preset: 'movie', year: '2024', season: 'spring', tag: '科幻' });
    assert.equal(movieYearReq.sort, 'rank');
    assert.deepEqual(movieYearReq.body.filter.air_date, ['>=2024-04-01', '<2024-07-01']);
    assert.deepEqual(movieYearReq.body.filter.tag, ['剧场版', '科幻']);
    assert.deepEqual(movieYearReq.body.filter.rank, ['>=1']);

    const classicReq = buildDiscoverRequest({ preset: 'custom', year: 'classic', sort: 'score' });
    assert.deepEqual(classicReq.body.filter.air_date, ['<2010-01-01']);
  });

  await t.test('18. GET /api/bangumi/discover, calendar doingCount normalization, and autoTrackFavorites setting', async () => {
    const seenDiscoverBodies = [];
    const mockBgm = await startMockServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/calendar') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              weekday: { id: 4, en: 'Thu', cn: '星期四', ja: '木曜日' },
              items: [
                {
                  id: 555001,
                  name: 'テストアニメ',
                  name_cn: '测试人气新番',
                  images: { common: 'http://lain.bgm.tv/pic/cover/c/aa/bb/555001.jpg' },
                  rating: { score: 8.1, total: 1200 },
                  collection: { doing: 4850 },
                },
              ],
            },
          ])
        );
        return;
      }
      if (u.pathname === '/v0/search/subjects' && req.method === 'POST') {
        let raw = '';
        for await (const chunk of req) raw += chunk.toString('utf8');
        const body = JSON.parse(raw || '{}');
        seenDiscoverBodies.push({ query: u.search, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            total: 250,
            data: [
              {
                id: 400602,
                name: '葬送のフリーレン',
                name_cn: '葬送的芙莉莲',
                date: '2023-09-29',
                eps: 28,
                images: { large: 'https://lain.bgm.tv/r/400/pic/cover/l/13/c5/400602.jpg' },
                rating: { score: 8.9, rank: 12, total: 26400 },
                collection: { doing: 18500, collect: 42000 },
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
    t.after(() => mockBgm.close());

    const subTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-bgm-discover-'));
    const subApp = await createAppServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(subTmp, 'data'),
      userSourcesDir: path.join(subTmp, 'sources'),
      bangumiBaseUrl: mockBgm.origin,
    });
    const { origin: subOrigin } = await subApp.start();
    attachTestAuth(t, subApp, subOrigin);
    t.after(async () => {
      await subApp.stop();
      fs.rmSync(subTmp, { recursive: true, force: true });
    });

    // 1. Calendar exposes doingCount and upgraded 800px cover
    const cal = await (await fetch(`${subOrigin}/api/bangumi/calendar`)).json();
    assert.equal(cal.offline, false);
    const thuItem = cal.days[0].items[0];
    assert.equal(thuItem.doingCount, 4850);
    assert.equal(thuItem.ratingTotal, 1200);
    assert.ok(thuItem.cover.includes(encodeURIComponent('https://lain.bgm.tv/r/800/pic/cover/l/aa/bb/555001.jpg')));

    // 2. Discover Top rankings sends exact Bangumi v0 filter + caches subsequent call
    const top1 = await (await fetch(`${subOrigin}/api/bangumi/discover?preset=top&limit=10&offset=0`)).json();
    assert.equal(top1.offline, false);
    assert.equal(top1.total, 250);
    assert.equal(top1.items.length, 1);
    assert.equal(top1.items[0].doingCount, 18500);
    assert.equal(seenDiscoverBodies.length, 1);
    assert.deepEqual(seenDiscoverBodies[0].body, {
      keyword: '',
      sort: 'rank',
      filter: { type: [2], rank: ['>=1'] },
    });

    const top2 = await (await fetch(`${subOrigin}/api/bangumi/discover?preset=top&limit=10&offset=0`)).json();
    assert.equal(top2.total, 250);
    assert.equal(seenDiscoverBodies.length, 1, 'Second identical discover request should hit SQLite cache');

    // 3. Discover season + tag sends air_date + tag + heat sort
    const seas = await (await fetch(`${subOrigin}/api/bangumi/discover?preset=season&tag=${encodeURIComponent('奇幻')}`)).json();
    assert.equal(seas.sort, 'heat');
    assert.equal(seenDiscoverBodies.length, 2);
    assert.deepEqual(seenDiscoverBodies[1].body.filter.tag, ['奇幻']);
    assert.ok(Array.isArray(seenDiscoverBodies[1].body.filter.air_date));

    // 4. autoTrackFavorites setting defaults true and persists toggle
    const initSet = await (await fetch(`${subOrigin}/api/settings`)).json();
    assert.equal(initSet.settings.autoTrackFavorites, true);
    const patchedSet = await (
      await fetch(`${subOrigin}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoTrackFavorites: false }),
      })
    ).json();
    assert.equal(patchedSet.settings.autoTrackFavorites, false);
  });

  await t.test('19. Player volume, mute, playback rate, skip-OP pill, and auto-skip-ED settings persist cleanly', async () => {
    const init = await (await fetch(`${origin}/api/settings`)).json();
    assert.equal(init.settings.playerVolume, 0.9);
    assert.equal(init.settings.playerMuted, false);
    assert.equal(init.settings.playerPlaybackRate, 1.0);
    assert.equal(init.settings.showSkipOpPill, true);
    assert.equal(init.settings.autoSkipEdSeconds, 0);

    const updated = await (
      await fetch(`${origin}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          playerVolume: 0.55,
          playerMuted: true,
          playerPlaybackRate: 1.25,
          showSkipOpPill: false,
          autoSkipEdSeconds: 85,
        }),
      })
    ).json();
    assert.equal(updated.settings.playerVolume, 0.55);
    assert.equal(updated.settings.playerMuted, true);
    assert.equal(updated.settings.playerPlaybackRate, 1.25);
    assert.equal(updated.settings.showSkipOpPill, false);
    assert.equal(updated.settings.autoSkipEdSeconds, 85);

    const reloaded = await (await fetch(`${origin}/api/settings`)).json();
    assert.equal(reloaded.settings.playerVolume, 0.55);
    assert.equal(reloaded.settings.playerPlaybackRate, 1.25);
    assert.equal(reloaded.settings.autoSkipEdSeconds, 85);
  });

  await t.test('20. Audio DSP settings persist cleanly and sync FFmpeg/mpv audio filters to IINA & mpv', async () => {
    const init = await (await fetch(`${origin}/api/settings`)).json();
    assert.equal(init.settings.audioMode, 'anime');
    assert.equal(init.settings.audioBoost, 1.0);
    assert.equal(init.settings.audioLoudnessNorm, false);
    assert.equal(init.settings.audioClarity, 0.3);
    assert.equal(init.settings.audioSpatial, 0.25);
    assert.deepEqual(init.settings.audioEqGains, [1.5, -1.5, 0.5, 2.2, 2.0]);
    assert.equal(init.settings.audioExternalSync, true);

    const patched = await (
      await fetch(`${origin}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioMode: 'cinema',
          audioBoost: 1.35,
          audioLoudnessNorm: true,
          audioClarity: 0.45,
          audioSpatial: 0.65,
          audioEqGains: [3.2, -1.0, 0.2, 1.6, 2.4],
          audioEqCustomized: true,
        }),
      })
    ).json();
    assert.equal(patched.settings.audioMode, 'cinema');
    assert.equal(patched.settings.audioBoost, 1.35);
    assert.equal(patched.settings.audioLoudnessNorm, true);
    assert.deepEqual(patched.settings.audioEqGains, [3.2, -1.0, 0.2, 1.6, 2.4]);

    const fakeBin = path.join(tmpDir, 'fake-audio-player');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    app.store.updateSettings({ mpvPath: fakeBin, iinaPath: fakeBin });

    // 1. Active anime + boost 1.35 + loudnessNorm for mpv & IINA
    const activeCfg = {
      mode: 'anime',
      boost: 1.35,
      loudnessNorm: true,
      spatial: 0.25,
      eqGains: [1.5, -1.5, 0.5, 2.2, 2.0],
    };
    const mpvSpec = app.externalPlayerService.buildLaunchSpec({
      player: 'mpv',
      proxyUrl: `${origin}/api/proxy/stream/tok/playlist.m3u8`,
      title: '芙莉莲 Audio Test',
      audioConfig: activeCfg,
    });
    assert.equal(mpvSpec.ok, true);
    const mpvAfArg = mpvSpec.args.find((a) => a.startsWith('--af=lavfi=['));
    assert.ok(mpvAfArg, 'mpv should receive --af=lavfi=[...]');
    assert.ok(mpvAfArg.includes('highpass=f=28'));
    assert.ok(mpvAfArg.includes('bass=g=1.5:f=60:w=0.7'));
    assert.ok(mpvAfArg.includes('equalizer=f=250:t=q:w=1.1:g=-1.5'));
    assert.ok(mpvAfArg.includes('equalizer=f=3200:t=q:w=1.2:g=2.2'));
    assert.ok(mpvAfArg.includes('treble=g=2.0:f=10000:w=0.7'));
    assert.ok(mpvAfArg.includes('extrastereo=m=1.11'));
    assert.ok(mpvAfArg.includes('dynaudnorm=f=150:g=15:p=0.92:m=4'));
    assert.ok(mpvAfArg.includes('alimiter=limit=0.95:attack=2:release=50'));
    assert.ok(mpvSpec.args.includes('--volume-max=200'));
    assert.ok(mpvSpec.args.includes('--volume=135'));

    const iinaSpec = app.externalPlayerService.buildLaunchSpec({
      player: 'iina',
      proxyUrl: `${origin}/api/proxy/stream/tok/playlist.m3u8`,
      title: '芙莉莲 Audio Test',
      audioConfig: activeCfg,
    });
    assert.equal(iinaSpec.ok, true);
    const iinaAfArg = iinaSpec.args.find((a) => a.startsWith('--mpv-af=lavfi=['));
    assert.ok(iinaAfArg, 'IINA should receive --mpv-af=lavfi=[...]');
    assert.ok(iinaSpec.args.includes('--mpv-volume-max=200'));
    assert.ok(iinaSpec.args.includes('--mpv-volume=135'));

    // 2. Night mode emits aggressive night dynaudnorm
    const nightSpec = app.externalPlayerService.buildLaunchSpec({
      player: 'mpv',
      proxyUrl: `${origin}/api/proxy/stream/tok/playlist.m3u8`,
      title: 'Night Mode Test',
      audioConfig: { mode: 'night', boost: 1.0, loudnessNorm: true, spatial: 0.1, eqGains: [-2.5, -1.0, 0.8, 2.6, 0.8] },
    });
    assert.ok(nightSpec.audioFilter.includes('dynaudnorm=f=100:g=11:p=0.90:m=8'));
    assert.ok(!nightSpec.args.includes('--volume-max=200'));

    // 3. Neutral 'off' mode omits --af cleanly
    const offSpec = app.externalPlayerService.buildLaunchSpec({
      player: 'mpv',
      proxyUrl: `${origin}/api/proxy/stream/tok/playlist.m3u8`,
      title: 'Bypass Test',
      audioConfig: { mode: 'off', boost: 1.0, loudnessNorm: false, spatial: 0, eqGains: [0, 0, 0, 0, 0] },
    });
    assert.equal(offSpec.audioFilter, null);
    assert.ok(!offSpec.args.some((a) => a.startsWith('--af=')));

    // 4. audioExternalSync = false omits --mpv-af even when settings have active preset
    app.store.updateSettings({ audioExternalSync: false });
    const noSyncSpec = app.externalPlayerService.buildLaunchSpec({
      player: 'iina',
      proxyUrl: `${origin}/api/proxy/stream/tok/playlist.m3u8`,
      title: 'No Sync Test',
    });
    assert.equal(noSyncSpec.audioFilter, null);
    assert.ok(!noSyncSpec.args.some((a) => a.startsWith('--mpv-af=')));
  });
});
