import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { createAppServer } from '../src/server.js';
import {
  decodeBilibiliXmlBuffer,
  detectOriginPlatform,
  filterDanmakuComments,
  mergeDuplicateDanmaku,
  parseBilibiliXml,
  parseDandanComments,
} from '../src/services/danmaku.js';

async function startMockServer(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => srv.close(resolve)),
  };
}

function buildXmlPayload(entries = []) {
  const rows = entries
    .map(([time, mode, color, text]) => `<d p="${time},${mode},25,${color},1735660800,0,abcd1234,999">${text}</d>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><i><chatserver>chat.bilibili.com</chatserver>${rows}</i>`;
}

test('Danmaku engine: zero-config Bilibili raw-deflate XML, direct links, Bangumi ID exact match & fallback', async (t) => {
  const seenBiliCookies = [];
  const biliXmlRawDeflate = zlib.deflateRawSync(
    Buffer.from(
      buildXmlPayload([
        [3.2, 1, 16777215, '名场面来啦 &lt;芙莉莲&gt; &amp; 辛美尔'],
        [15.8, 5, 16766720, '前方高能预警'],
        [42.0, 4, 65280, '神作完结撒花'],
      ]),
      'utf8'
    )
  );
  const biliXmlBvGzip = zlib.gzipSync(
    Buffer.from(
      buildXmlPayload([
        [1.5, 1, 16777215, '来自 BV 号直载的真实弹幕'],
        [8.0, 1, 16777215, '2333333'],
      ]),
      'utf8'
    )
  );
  const biliXmlEpPlain = Buffer.from(
    buildXmlPayload([[22.5, 1, 16711680, 'ep 链接直载弹幕']]),
    'utf8'
  );

  const mockBili = await startMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');

    if (u.pathname === '/x/frontend/finger/spi') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: { b_3: 'MOCK-BUVID3-TOKEN', b_4: 'MOCK-BUVID4-TOKEN' } }));
      return;
    }

    if (u.pathname === '/x/web-interface/search/type') {
      seenBiliCookies.push(req.headers.cookie || '');
      const kw = u.searchParams.get('keyword') || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (kw.includes('芙莉莲')) {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              result: [
                {
                  season_id: 45921,
                  title: '葬送的<em class="keyword">芙莉莲</em>（僅限港澳台地區）',
                },
              ],
            },
          })
        );
        return;
      }
      if (kw.includes('完全不相关测试')) {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              result: [{ season_id: 99999, title: '海绵宝宝大电影' }],
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({ code: 0, data: { result: [] } }));
      return;
    }

    if (u.pathname === '/pgc/view/web/season') {
      const ssId = u.searchParams.get('season_id');
      const epId = u.searchParams.get('ep_id');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (ssId === '45921' || epId === '778802') {
        res.end(
          JSON.stringify({
            code: 0,
            result: {
              title: '葬送的芙莉莲',
              episodes: [
                { id: 778800, cid: 111000, title: 'PV1', badge: '预告', long_title: '正式预告' },
                { id: 778801, cid: 111001, title: '1', long_title: '冒险的终点' },
                { id: 778802, cid: 111002, title: '2', long_title: '没必要是魔法' },
              ],
            },
          })
        );
        return;
      }
      if (ssId === '99999') {
        res.end(
          JSON.stringify({
            code: 0,
            result: {
              title: '海绵宝宝大电影',
              episodes: [{ id: 999001, cid: 999001, title: '1', long_title: '正片' }],
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({ code: -404, message: 'not found' }));
      return;
    }

    if (u.pathname === '/x/web-interface/view') {
      const bvid = u.searchParams.get('bvid');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (bvid === 'BV1Ab411c7Xy') {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              title: '某科学超电磁炮 精选',
              cid: 222001,
              pages: [
                { cid: 222001, part: 'P1 电磁炮名场面' },
                { cid: 222002, part: 'P2 第二集' },
              ],
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({ code: -404, message: 'bv not found' }));
      return;
    }

    if (u.pathname === '/111001.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(biliXmlRawDeflate);
      return;
    }
    if (u.pathname === '/111002.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(biliXmlEpPlain);
      return;
    }
    if (u.pathname === '/222001.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(biliXmlBvGzip);
      return;
    }
    if (u.pathname === '/999001.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(biliXmlEpPlain);
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  let dandanForce429 = false;
  const seenChConvert = [];
  const mockDandan = await startMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (dandanForce429) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, errorMessage: 'Too Many Requests' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (u.pathname === '/api/v2/bangumi/bgmtv/400602') {
      res.end(
        JSON.stringify({
          success: true,
          bangumi: {
            animeId: 18001,
            animeTitle: '葬送的芙莉莲',
            episodes: [
              { episodeId: 180010001, episodeNumber: '1', episodeTitle: '第1话 冒险的终点' },
              { episodeId: 180010002, episodeNumber: '2', episodeTitle: '第2话 没必要是魔法' },
            ],
          },
        })
      );
      return;
    }
    if (u.pathname === '/api/v2/bangumi/19002') {
      res.end(
        JSON.stringify({
          success: true,
          bangumi: {
            animeId: 19002,
            animeTitle: '葬送的芙莉莲 第二季',
            episodes: [
              { episodeId: 190020001, episodeNumber: '1', episodeTitle: '第1话 新旅程' },
              { episodeId: 190020002, episodeNumber: '2', episodeTitle: '第2话 北方高原' },
            ],
          },
        })
      );
      return;
    }
    if (u.pathname === '/api/v2/comment/180010002') {
      seenChConvert.push(u.searchParams.get('chConvert'));
      res.end(
        JSON.stringify({
          count: 1,
          comments: [{ cid: 501, p: '10.5,1,16777215,[Gamer]u9', m: '弹弹play BangumiID 精确命中第2话' }],
        })
      );
      return;
    }
    if (u.pathname === '/api/v2/comment/190020002') {
      seenChConvert.push(u.searchParams.get('chConvert'));
      res.end(
        JSON.stringify({
          count: 3,
          comments: [
            { cid: 601, p: '4.0,1,16777215,[BiliBili]1001', m: '第二季跨集固定成功！' },
            { cid: 602, p: '6.0,1,16777215,[Gamer]2002', m: '巴哈姆特弹幕' },
            { cid: 603, p: '8.0,1,16777215,3003', m: '弹弹原生弹幕' },
          ],
        })
      );
      return;
    }
    res.end(JSON.stringify({ success: true, animes: [] }));
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-dmk-test-'));
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(tmpDir, 'data'),
    userSourcesDir: path.join(tmpDir, 'user-sources'),
    bilibiliApiBase: mockBili.origin,
    bilibiliCommentBase: mockBili.origin,
    bilibiliWebBase: mockBili.origin,
  });
  const { origin } = await app.start();

  t.after(async () => {
    await app.stop();
    await mockBili.close();
    await mockDandan.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. decodeBilibiliXmlBuffer handles plain XML, gzip, zlib inflate, and raw deflate', () => {
    const rawXml = buildXmlPayload([[1.0, 1, 16777215, 'A &amp; &lt;B&gt;']]);
    assert.equal(parseBilibiliXml(decodeBilibiliXmlBuffer(Buffer.from(rawXml, 'utf8')))[0].text, 'A & <B>');
    assert.equal(parseBilibiliXml(decodeBilibiliXmlBuffer(zlib.gzipSync(rawXml)))[0].text, 'A & <B>');
    assert.equal(parseBilibiliXml(decodeBilibiliXmlBuffer(zlib.deflateSync(rawXml)))[0].text, 'A & <B>');
    assert.equal(parseBilibiliXml(decodeBilibiliXmlBuffer(zlib.deflateRawSync(rawXml)))[0].text, 'A & <B>');
  });

  await t.test('2. Zero-config auto-match loads real Bilibili raw-deflate XML & skips PV trailer', async () => {
    // Default settings have NO Dandanplay AppId/AppSecret -> auto mode immediately uses Bilibili!
    const resp = await fetch(
      `${origin}/api/danmaku/match?animeId=400602&titleCn=${encodeURIComponent('葬送的芙莉莲')}&episode=1`
    );
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.matched, true);
    assert.equal(data.source, 'bilibili');
    assert.equal(data.mode, 'auto-bilibili');
    assert.equal(data.cid, 111001); // Skipped PV1 (cid 111000)
    assert.equal(data.count, 3);
    assert.equal(data.comments[0].text, '名场面来啦 <芙莉莲> & 辛美尔');
    assert.equal(data.comments[1].mode, 'top');
    assert.equal(data.comments[2].mode, 'bottom');
    assert.ok(seenBiliCookies.some((c) => c.includes('buvid3=MOCK-BUVID3-TOKEN')));
  });

  await t.test('3. Unrelated Bilibili results are rejected by similarity guard; demo fallback only when demo=1', async () => {
    const missResp = await fetch(
      `${origin}/api/danmaku/match?animeId=888888&titleCn=${encodeURIComponent('完全不相关测试')}&episode=1`
    );
    const miss = await missResp.json();
    assert.equal(miss.matched, false);
    assert.equal(miss.source, 'none');
    assert.equal(miss.count, 0);

    const demoResp = await fetch(
      `${origin}/api/danmaku/match?animeId=888888&titleCn=${encodeURIComponent('完全不相关测试')}&episode=1&demo=1`
    );
    const demo = await demoResp.json();
    assert.equal(demo.matched, false);
    assert.equal(demo.source, 'demo');
    assert.ok(demo.count >= 10);
  });

  await t.test('4. Direct Bilibili links (ep, ss, BV) + persistent negative-ID binding reload', async () => {
    // ep link
    const epResp = await fetch(`${origin}/api/danmaku/from-bilibili`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'https://www.bilibili.com/bangumi/play/ep778802', episodeNumber: 2 }),
    });
    const epData = await epResp.json();
    assert.equal(epData.matched, true);
    assert.equal(epData.cid, 111002);
    assert.equal(epData.comments[0].text, 'ep 链接直载弹幕');

    // BV link (gzip compressed XML)
    const bvResp = await fetch(`${origin}/api/danmaku/from-bilibili`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'https://www.bilibili.com/video/BV1Ab411c7Xy/', episodeNumber: 1 }),
    });
    const bvData = await bvResp.json();
    assert.equal(bvData.matched, true);
    assert.equal(bvData.cid, 222001);
    assert.equal(bvData.count, 2);
    assert.equal(bvData.comments[0].text, '来自 BV 号直载的真实弹幕');

    // Bind Bilibili cid to animeId=555001 ep=1 and confirm matchAndLoad recalls it from SQLite
    const bindResp = await fetch(`${origin}/api/danmaku/bind`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        animeId: '555001',
        episodeNumber: 1,
        dandanEpisodeId: 222001,
        provider: 'bilibili',
        animeTitle: bvData.animeTitle,
        episodeTitle: bvData.episodeTitle,
        offsetSec: 1.5,
      }),
    });
    const bindData = await bindResp.json();
    assert.equal(bindData.ok, true);
    assert.equal(bindData.binding.dandan_episode_id, -222001);

    const recalled = await (
      await fetch(`${origin}/api/danmaku/match?animeId=555001&titleCn=任意标题&episode=1`)
    ).json();
    assert.equal(recalled.matched, true);
    assert.equal(recalled.mode, 'bound');
    assert.equal(recalled.source, 'bilibili');
    assert.equal(recalled.offsetSec, 1.5);
    assert.equal(recalled.comments[0].text, '来自 BV 号直载的真实弹幕');

    // Provider-aware comments endpoint
    const directCid = await (await fetch(`${origin}/api/danmaku/comments/111002?provider=bilibili`)).json();
    assert.equal(directCid.source, 'bilibili');
    assert.equal(directCid.comments[0].text, 'ep 链接直载弹幕');
  });

  await t.test('5. Dandanplay exact Bangumi ID match & automatic fallback to Bilibili on HTTP 429', async () => {
    await fetch(`${origin}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        danmakuProvider: 'auto',
        dandanplayBaseUrl: mockDandan.origin,
        dandanplayAppId: 'app1',
        dandanplayAppSecret: 'sec1',
      }),
    });

    // Exact Bangumi ID match hits /api/v2/bangumi/bgmtv/400602 -> ep 2
    const exactResp = await fetch(
      `${origin}/api/danmaku/match?animeId=400602&titleCn=${encodeURIComponent('葬送的芙莉莲')}&episode=2`
    );
    const exact = await exactResp.json();
    assert.equal(exact.matched, true);
    assert.equal(exact.source, 'dandanplay');
    assert.equal(exact.mode, 'auto-bgmid');
    assert.equal(exact.comments[0].text, '弹弹play BangumiID 精确命中第2话');

    // Clear cache & force Dandanplay 429 -> auto mode seamlessly falls back to Bilibili!
    await fetch(`${origin}/api/cache/clear`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    dandanForce429 = true;
    const fallbackResp = await fetch(
      `${origin}/api/danmaku/match?animeId=400602&titleCn=${encodeURIComponent('葬送的芙莉莲')}&episode=1`
    );
    const fb = await fallbackResp.json();
    assert.equal(fb.matched, true);
    assert.equal(fb.source, 'bilibili');
    assert.equal(fb.count, 3);
    dandanForce429 = false;
  });

  await t.test('6. Kazumi originPlatform tags, pakku ×N duplicate merging, and keyword/regex shield filtering', () => {
    assert.equal(detectOriginPlatform('[BiliBili]88412'), 'bilibili');
    assert.equal(detectOriginPlatform('[Gamer]bahamut99'), 'gamer');
    assert.equal(detectOriginPlatform('123456'), 'dandan');
    assert.equal(detectOriginPlatform('[DanDanPlay]user'), 'dandan');
    assert.equal(detectOriginPlatform('[QQ]9988'), 'other');

    const parsed = parseDandanComments([
      { cid: 1, p: '1.0,1,16777215,[BiliBili]1', m: '草！！！' },
      { cid: 2, p: '4.5,1,16777215,[Gamer]2', m: '草!' },
      { cid: 3, p: '25.0,1,16777215,[BiliBili]3', m: '草' }, // outside 15s window
      { cid: 4, p: '7.0,1,16777215,9001', m: '剧透预警：主角赢了' },
      { cid: 5, p: '9.0,1,16777215,[Gamer]5', m: '第一' },
    ]);
    assert.equal(parsed[0].originPlatform, 'bilibili');
    assert.equal(parsed[1].originPlatform, 'gamer');
    assert.equal(parsed[2].originPlatform, 'dandan');

    // Filter out Bilibili & shield keyword + /regex/
    const filtered = filterDanmakuComments(parsed, {
      sourceBilibili: false,
      sourceGamer: true,
      sourceDandan: true,
      shieldRules: ['剧透', '/^第一$/'],
    });
    assert.equal(filtered.sourceHiddenCount, 2);
    assert.equal(filtered.shieldedCount, 2);
    assert.equal(filtered.comments.length, 1);
    assert.equal(filtered.comments[0].text, '草!');

    // Merge duplicates within 15s window -> first two "草" merge to count=2, third at 25s stays separate
    const merged = mergeDuplicateDanmaku(parsed.slice(0, 3), 15);
    assert.equal(merged.length, 2);
    assert.equal(merged[0].count, 2);
    assert.equal(merged[1].count, 1);
  });

  await t.test('7. Kazumi 2-step anime episodes, chConvert=2, and cross-episode sticky series binding', async () => {
    await fetch(`${origin}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ danmakuChConvert: 2 }),
    });

    // 2-step episode catalog lookup (/api/danmaku/anime/:id -> /api/v2/bangumi/19002)
    const epsResp = await fetch(`${origin}/api/danmaku/anime/19002?provider=dandanplay`);
    assert.equal(epsResp.status, 200);
    const epsData = await epsResp.json();
    assert.equal(epsData.animeTitle, '葬送的芙莉莲 第二季');
    assert.equal(epsData.episodes.length, 2);

    // User manually binds Episode 1 to Season 2 (remoteAnimeId=19002) -> creates sticky series binding
    const bindRes = await (
      await fetch(`${origin}/api/danmaku/bind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          animeId: '700999',
          episodeNumber: 1,
          dandanEpisodeId: 190020001,
          provider: 'dandanplay',
          remoteAnimeId: 19002,
          animeTitle: '葬送的芙莉莲 第二季',
          episodeTitle: '第1话 新旅程',
        }),
      })
    ).json();
    assert.equal(bindRes.ok, true);
    assert.equal(bindRes.seriesBinding.remote_anime_id, '19002');

    // Now switch to Episode 2 -> automatically resolves Season 2 EP2 via sticky series binding + chConvert=2!
    const ep2Match = await (
      await fetch(`${origin}/api/danmaku/match?animeId=700999&titleCn=任意标题&episode=2`)
    ).json();
    assert.equal(ep2Match.matched, true);
    assert.equal(ep2Match.mode, 'series-bound');
    assert.equal(ep2Match.animeTitle, '葬送的芙莉莲 第二季');
    assert.equal(ep2Match.episodeId, 190020002);
    assert.equal(ep2Match.comments[0].originPlatform, 'bilibili');
    assert.equal(ep2Match.comments[1].originPlatform, 'gamer');
    assert.equal(ep2Match.comments[2].originPlatform, 'dandan');
    assert.equal(seenChConvert.at(-1), '2');

    // Unpin sticky binding cleanly
    const delRes = await (await fetch(`${origin}/api/danmaku/bind-series/700999`, { method: 'DELETE' })).json();
    assert.equal(delRes.ok, true);
    assert.equal(app.store.getDanmakuSeriesBinding('700999'), null);
  });
});
