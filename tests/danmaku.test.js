import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { createAppServer } from '../src/server.js';
import { attachTestAuth } from './_testAuth.js';
import {
  argbIntToHex,
  computeIqiyiEntityId,
  computeIqiyiSegmentUrl,
  decodeBilibiliXmlBuffer,
  decodeIqiyiSegmentBuffer,
  detectOriginPlatform,
  filterDanmakuComments,
  getBilibiliMixinKey,
  mergeDuplicateDanmaku,
  parseAnimekoComments,
  parseBahamutComments,
  parseBilibiliProtobufSeg,
  parseBilibiliXml,
  parseDandanComments,
  parseIqiyiProto,
  parseIqiyiXml,
  parseTencentComments,
  signBilibiliWbiParams,
  signIqiyiParams,
  toTraditionalAnimeText,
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
    bangumiBaseUrl: mockBili.origin,
    bilibiliApiBase: mockBili.origin,
    bilibiliCommentBase: mockBili.origin,
    bilibiliWebBase: mockBili.origin,
    animekoApiBases: [mockBili.origin],
    tencentSearchBase: `${mockBili.origin}/tencent/search`,
    tencentEpisodesBase: `${mockBili.origin}/tencent/episodes`,
    tencentDanmakuBase: `${mockBili.origin}/tencent/barrage`,
    iqiyiSearchBase: `${mockBili.origin}/iqiyi/search`,
    iqiyiEpisodesBase: `${mockBili.origin}/iqiyi/episodes`,
    iqiyiDecodeBase: `${mockBili.origin}/iqiyi/decode`,
    iqiyiVideoInfoBase: `${mockBili.origin}/iqiyi/info`,
    iqiyiDanmakuBase: `${mockBili.origin}/iqiyi/bullet`,
    bahamutApiBase: mockBili.origin,
    bahamutWebBase: mockBili.origin,
  });
  const { origin } = await app.start();
  attachTestAuth(t, app, origin);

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
    assert.equal(detectOriginPlatform('[Animeko]77'), 'animeko');
    assert.equal(detectOriginPlatform('[QQ]9988'), 'tencent');
    assert.equal(detectOriginPlatform('[iQIYI]123'), 'iqiyi');
    assert.equal(detectOriginPlatform('[Gamer]bahamut99'), 'gamer');
    assert.equal(detectOriginPlatform('123456'), 'dandan');
    assert.equal(detectOriginPlatform('[DanDanPlay]user'), 'dandan');
    assert.equal(detectOriginPlatform('[AcFun]5566'), 'other');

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

function encodeVarint(value) {
  let n = BigInt(value);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function encodePbVarintField(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function encodePbBytesField(fieldNum, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(b.length), b]);
}

function buildMockBiliProtobufSeg(elems = []) {
  const chunks = elems.map((e) => {
    const elemBuf = Buffer.concat([
      encodePbVarintField(1, e.id || 1001),
      encodePbVarintField(2, e.progressMs || 0),
      encodePbVarintField(3, e.mode || 1),
      encodePbVarintField(4, 25),
      encodePbVarintField(5, e.color ?? 16777215),
      encodePbBytesField(7, e.content || ''),
      ...(e.idStr ? [encodePbBytesField(12, e.idStr)] : []),
    ]);
    return encodePbBytesField(1, elemBuf);
  });
  return Buffer.concat(chunks);
}

test('Danmaku v1.6: Bilibili WBI signing, cookie jar, -352 retry, Protobuf seg.so, and Bahamut Animation Crazy', async (t) => {
  await t.test('8. Official Bilibili WBI mixin key & MD5 signature test vector', () => {
    const imgKey = '7cd084941338484aae1ad9425b84077c';
    const subKey = '4932caff0ff746eab6f01bf08b70ac45';
    assert.equal(getBilibiliMixinKey(imgKey, subKey), 'ea1db124af3c7062474693fa704f4ff8');

    const signed = signBilibiliWbiParams({ foo: '114', bar: '514', zab: 1919810 }, imgKey, subKey, 1702204169);
    assert.equal(signed, 'bar=514&foo=114&wts=1702204169&zab=1919810&w_rid=8f6f2b5b3d485fe1886cec6a0be8c5d4');
  });

  await t.test('9. Bilibili Protobuf seg.so wire decoder & Bahamut parser/S2T helpers', () => {
    const segBuf = buildMockBiliProtobufSeg([
      { id: 1, idStr: 'pb-1', progressMs: 4250, mode: 1, color: 0x0a84ff, content: 'Protobuf 滚动弹幕' },
      { id: 2, idStr: 'pb-2', progressMs: 12000, mode: 5, color: 0xffcc00, content: 'Protobuf 顶部弹幕' },
      { id: 3, idStr: 'pb-3', progressMs: 25000, mode: 4, color: 0x00ff00, content: 'Protobuf 底部弹幕' },
    ]);
    const decoded = parseBilibiliProtobufSeg(segBuf);
    assert.equal(decoded.length, 3);
    assert.equal(decoded[0].id, 'pb-1');
    assert.equal(decoded[0].time, 4.25);
    assert.equal(decoded[0].mode, 'scroll');
    assert.equal(decoded[0].color, '#0a84ff');
    assert.equal(decoded[0].text, 'Protobuf 滚动弹幕');
    assert.equal(decoded[1].mode, 'top');
    assert.equal(decoded[2].mode, 'bottom');

    assert.equal(toTraditionalAnimeText('葬送的芙莉莲'), '葬送的芙莉蓮');
    assert.equal(toTraditionalAnimeText('胆大党'), '膽大黨');

    const gamerParsed = parseBahamutComments([
      { time: 125, position: 0, color: '#FF00AA', text: '巴哈滾動彈幕', sn: 101 },
      { time: 300, position: 1, color: '#FFFFFF', text: '巴哈頂部', sn: 102 },
      { time: 450, position: 2, color: '00FF00', text: '巴哈底部', sn: 103 },
    ]);
    assert.equal(gamerParsed.length, 3);
    assert.equal(gamerParsed[0].time, 12.5);
    assert.equal(gamerParsed[0].mode, 'scroll');
    assert.equal(gamerParsed[0].originPlatform, 'gamer');
    assert.equal(gamerParsed[1].mode, 'top');
    assert.equal(gamerParsed[2].mode, 'bottom');
    assert.equal(gamerParsed[2].color, '#00ff00');
  });

  // Mock v1.6 Bilibili server (WBI /nav + homepage cookies + -352 retry + Protobuf seg.so fallback)
  let navHits = 0;
  let wbiSearchHits = 0;
  let forceFirstWbi352 = true;
  let failTransientOnce = false;
  const seenWbiCookies = [];
  const seenWbiRids = [];

  const mockPbPayload = buildMockBiliProtobufSeg([
    { id: 901, idStr: 'seg-901', progressMs: 3500, mode: 1, color: 0xffffff, content: 'Protobuf 兜底弹幕成功！' },
    { id: 902, idStr: 'seg-902', progressMs: 11200, mode: 5, color: 0xffcc00, content: 'seg.so 第二条弹幕' },
  ]);

  const mockBiliWbi = await startMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');

    if (u.pathname === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie': [
          'buvid3=HOME-BUVID3-TOKEN; Path=/',
          'b_nut=1735000000; Path=/',
          '_uuid=MOCK-UUID-1234; Path=/',
        ],
      });
      res.end('<html><body>bilibili home</body></html>');
      return;
    }

    if (u.pathname === '/x/frontend/finger/spi') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: { b_3: 'SPI-BUVID3-TOKEN', b_4: 'SPI-BUVID4-TOKEN' } }));
      return;
    }

    if (u.pathname === '/x/web-interface/nav') {
      navHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: -101,
          message: '账号未登录',
          data: {
            isLogin: false,
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        })
      );
      return;
    }

    if (u.pathname === '/x/web-interface/wbi/search/type') {
      wbiSearchHits += 1;
      seenWbiCookies.push(req.headers.cookie || '');
      const wRid = u.searchParams.get('w_rid') || '';
      const wts = u.searchParams.get('wts') || '';
      seenWbiRids.push({ wRid, wts });

      if (!wRid || !wts) {
        res.writeHead(412, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: -412, message: 'missing wbi signature' }));
        return;
      }

      const kw = u.searchParams.get('keyword') || '';
      if (kw.includes('测试重试') && failTransientOnce) {
        failTransientOnce = false;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: -412, message: '临时风控拦截' }));
        return;
      }

      if (kw.includes('芙莉莲') && forceFirstWbi352) {
        forceFirstWbi352 = false;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: -352, message: '风控校验失败' }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (kw.includes('芙莉莲') || kw.includes('测试重试') || kw.includes('毒化缓存')) {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              result: [{ season_id: 50001, title: '葬送的<em class="keyword">芙莉莲</em>' }],
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({ code: 0, data: { result: [] } }));
      return;
    }

    if (u.pathname === '/x/web-interface/wbi/search/all/v2') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: { result: [] } }));
      return;
    }

    if (u.pathname === '/pgc/view/web/season') {
      const ssId = u.searchParams.get('season_id');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (ssId === '50001') {
        res.end(
          JSON.stringify({
            code: 0,
            result: {
              title: '葬送的芙莉莲',
              episodes: [{ id: 88001, cid: 333001, title: '1', long_title: '冒险的终点' }],
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({ code: -404, message: 'not found' }));
      return;
    }

    // Force XML endpoints for cid=333001 to 404 so Protobuf seg.so fallback is exercised!
    if (u.pathname === '/333001.xml' || u.pathname === '/x/v1/dm/list.so') {
      res.writeHead(404);
      res.end('xml unavailable');
      return;
    }

    if (u.pathname === '/x/v2/dm/wbi/web/seg.so' || u.pathname === '/x/v2/dm/web/seg.so') {
      const oid = u.searchParams.get('oid');
      const segIdx = Number(u.searchParams.get('segment_index') || 1);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      if (oid === '333001' && segIdx === 1) {
        res.end(mockPbPayload);
        return;
      }
      res.end(Buffer.alloc(0));
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  // Mock Bahamut Animation Crazy (ani.gamer.com.tw + api.gamer.com.tw)
  const seenGamerSearches = [];
  const mockBahamut = await startMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');

    if (u.pathname === '/search.php') {
      const kw = u.searchParams.get('keyword') || '';
      seenGamerSearches.push(kw);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (kw.includes('膽大黨') || kw.includes('胆大党')) {
        res.end(`
          <html><body>
            <a class="theme-list-main" href="animeRef.php?sn=55001">
              <p class="theme-name">膽大黨</p>
            </a>
          </body></html>
        `);
        return;
      }
      if (kw.includes('芙莉蓮') || kw.includes('芙莉莲')) {
        res.end(`
          <html><body>
            <a class="theme-list-main" href="animeRef.php?sn=55002">
              <p class="theme-name">葬送的芙莉蓮</p>
            </a>
          </body></html>
        `);
        return;
      }
      res.end('<html><body>no results</body></html>');
      return;
    }

    if (u.pathname === '/animeRef.php') {
      const sn = u.searchParams.get('sn');
      const target = sn === '55001' ? 66001 : sn === '55002' ? 66011 : 0;
      if (target) {
        res.writeHead(302, { Location: `/animeVideo.php?sn=${target}` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('ref not found');
      return;
    }

    if (u.pathname === '/animeVideo.php') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><head><title>膽大黨 [1] - 巴哈姆特動畫瘋</title></head><body></body></html>');
      return;
    }

    if (u.pathname === '/mobile_app/anime/v3/video.php') {
      const sn = Number(u.searchParams.get('sn') || 0);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (sn === 66001 || sn === 66002) {
        res.end(
          JSON.stringify({
            data: {
              anime: {
                anime_sn: 55001,
                title: '膽大黨 [1]',
                volumes: {
                  '0': [
                    { volume: '1', video_sn: 66001 },
                    { volume: '2', video_sn: 66002 },
                  ],
                },
              },
            },
          })
        );
        return;
      }
      if (sn === 66011) {
        res.end(
          JSON.stringify({
            data: {
              anime: {
                anime_sn: 55002,
                title: '葬送的芙莉蓮 [1]',
                volumes: { '0': [{ volume: '1', video_sn: 66011 }] },
              },
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({ error: { code: 404, message: 'not found' } }));
      return;
    }

    if (u.pathname === '/ajax/danmuGet.php' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString();
      });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const sn = Number(params.get('sn') || 0);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (sn === 66001) {
          res.end(
            JSON.stringify([
              { time: 55, position: 0, color: '#FFFFFF', text: '巴哈膽大黨第1話彈幕！', sn: 1 },
              { time: 180, position: 1, color: '#FFCC00', text: 'OP神曲', sn: 2 },
            ])
          );
          return;
        }
        if (sn === 66002) {
          res.end(
            JSON.stringify([
              { time: 90, position: 0, color: '#00E5FF', text: '巴哈膽大黨第2話彈幕！', sn: 3 },
            ])
          );
          return;
        }
        res.end('[]');
      });
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-dmk-v16-'));
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(tmpDir, 'data'),
    userSourcesDir: path.join(tmpDir, 'user-sources'),
    bangumiBaseUrl: mockBiliWbi.origin,
    bilibiliApiBase: mockBiliWbi.origin,
    bilibiliCommentBase: mockBiliWbi.origin,
    bilibiliWebBase: mockBiliWbi.origin,
    animekoApiBases: [mockBiliWbi.origin],
    tencentSearchBase: `${mockBiliWbi.origin}/tencent/search`,
    tencentEpisodesBase: `${mockBiliWbi.origin}/tencent/episodes`,
    tencentDanmakuBase: `${mockBiliWbi.origin}/tencent/barrage`,
    iqiyiSearchBase: `${mockBiliWbi.origin}/iqiyi/search`,
    iqiyiEpisodesBase: `${mockBiliWbi.origin}/iqiyi/episodes`,
    iqiyiDecodeBase: `${mockBiliWbi.origin}/iqiyi/decode`,
    iqiyiVideoInfoBase: `${mockBiliWbi.origin}/iqiyi/info`,
    iqiyiDanmakuBase: `${mockBiliWbi.origin}/iqiyi/bullet`,
    bahamutApiBase: mockBahamut.origin,
    bahamutWebBase: mockBahamut.origin,
  });
  const { origin } = await app.start();
  attachTestAuth(t, app, origin);

  t.after(async () => {
    await app.stop();
    await mockBiliWbi.close();
    await mockBahamut.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('10. Bilibili WBI search retries once on -352, sends homepage cookies, and falls back from 404 XML to Protobuf seg.so', async () => {
    const resp = await fetch(
      `${origin}/api/danmaku/match?animeId=400602&titleCn=${encodeURIComponent('葬送的芙莉莲')}&episode=1`
    );
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.matched, true);
    assert.equal(data.source, 'bilibili');
    assert.equal(data.count, 2);
    assert.equal(data.comments[0].text, 'Protobuf 兜底弹幕成功！');
    assert.equal(data.comments[1].mode, 'top');
    assert.ok(navHits >= 2, 'Expected WBI keys to be fetched and refreshed on -352 retry');
    assert.ok(wbiSearchHits >= 2, 'Expected WBI search to retry once after -352');
    assert.ok(seenWbiRids.every((r) => r.wRid.length === 32 && /^\d+$/.test(r.wts)));
    assert.ok(seenWbiCookies.some((c) => c.includes('buvid3=') && c.includes('b_nut=1735000000')));
    assert.ok(Array.isArray(data.diagnostics) && data.diagnostics.some((d) => d.provider === 'bilibili' && d.ok));
  });

  await t.test('11. Empty/poisoned search cache entries are ignored and transient errors are not cached', async () => {
    // Seed a poisoned empty cache entry like v1.4/v1.5 would have saved
    app.store.setCache('bili:search:毒化缓存', { animes: [] }, 60 * 60 * 1000);
    const poisonRes = await (await fetch(`${origin}/api/danmaku/search?keyword=${encodeURIComponent('毒化缓存')}`)).json();
    assert.ok((poisonRes.animes || []).length >= 1, 'Poisoned empty cache must be bypassed');

    // Transient failure must not poison cache for subsequent calls
    failTransientOnce = true;
    const secondRes = await (await fetch(`${origin}/api/danmaku/search?keyword=${encodeURIComponent('测试重试')}`)).json();
    // Because fetchBilibiliWbiJson retries once on -412, it actually recovers immediately!
    assert.ok((secondRes.animes || []).length >= 1);
  });

  await t.test('12. Zero-config auto mode seamlessly falls back from Bilibili to Bahamut (Traditional Chinese search + JSON episodes + danmuGet)', async () => {
    // Bilibili mock has NO results for '胆大党', so auto mode falls back to Bahamut using S->T conversion ('膽大黨')!
    const resp = await fetch(
      `${origin}/api/danmaku/match?animeId=467461&titleCn=${encodeURIComponent('胆大党')}&episode=1`
    );
    const data = await resp.json();
    assert.equal(data.matched, true);
    assert.equal(data.source, 'gamer');
    assert.equal(data.mode, 'auto-gamer');
    assert.equal(data.sn, 66001);
    assert.equal(data.count, 2);
    assert.equal(data.comments[0].text, '巴哈膽大黨第1話彈幕！');
    assert.equal(data.comments[0].time, 5.5);
    assert.equal(data.comments[1].mode, 'top');
    assert.ok(seenGamerSearches.includes('膽大黨'), 'Expected S->T query to Bahamut search');
    assert.ok(data.diagnostics.some((d) => d.provider === 'bilibili' && !d.ok));
    assert.ok(data.diagnostics.some((d) => d.provider === 'gamer' && d.ok));
  });

  await t.test('13. Direct Bahamut link, provider-aware comments endpoint, and cross-episode sticky Bahamut binding', async () => {
    // Direct Bahamut video link
    const directRes = await (
      await fetch(`${origin}/api/danmaku/from-bilibili`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'https://ani.gamer.com.tw/animeVideo.php?sn=66002', episodeNumber: 2 }),
      })
    ).json();
    assert.equal(directRes.matched, true);
    assert.equal(directRes.source, 'gamer');
    assert.equal(directRes.sn, 66002);
    assert.equal(directRes.comments[0].text, '巴哈膽大黨第2話彈幕！');

    // Comments endpoint with provider=gamer
    const cmts = await (await fetch(`${origin}/api/danmaku/comments/66001?provider=gamer`)).json();
    assert.equal(cmts.source, 'gamer');
    assert.equal(cmts.count, 2);

    // Bind ep=1 to Bahamut with remoteAnimeId=66001 -> switch to ep=2 resolves 66002 via sticky binding!
    const bindRes = await (
      await fetch(`${origin}/api/danmaku/bind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          animeId: '910001',
          episodeNumber: 1,
          dandanEpisodeId: 66001,
          provider: 'gamer',
          remoteAnimeId: directRes.remoteAnimeId,
          animeTitle: '膽大黨',
          episodeTitle: '第 1 话',
        }),
      })
    ).json();
    assert.equal(bindRes.ok, true);
    assert.equal(bindRes.binding.provider, 'gamer');

    // Episode 1 hits persisted per-episode gamer binding
    const ep1 = await (await fetch(`${origin}/api/danmaku/match?animeId=910001&titleCn=任意&episode=1`)).json();
    assert.equal(ep1.matched, true);
    assert.equal(ep1.mode, 'bound');
    assert.equal(ep1.source, 'gamer');
    assert.equal(ep1.comments[0].text, '巴哈膽大黨第1話彈幕！');

    // Episode 2 automatically follows sticky Bahamut series binding -> video_sn 66002
    const ep2 = await (await fetch(`${origin}/api/danmaku/match?animeId=910001&titleCn=任意&episode=2`)).json();
    assert.equal(ep2.matched, true);
    assert.equal(ep2.mode, 'series-bound');
    assert.equal(ep2.source, 'gamer');
    assert.equal(ep2.sn, 66002);
    assert.equal(ep2.comments[0].text, '巴哈膽大黨第2話彈幕！');

    // Multi-provider connection test reports both Bilibili(WBI) and Bahamut ok
    const conn = await (await fetch(`${origin}/api/danmaku/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    assert.equal(conn.ok, true);
    assert.ok(conn.checks.some((c) => c.provider === 'bilibili' && c.ok));
    assert.ok(conn.checks.some((c) => c.provider === 'gamer' && c.ok));
  });
});

function buildMockIqiyiProtobufSeg(blocks = []) {
  const chunks = blocks.map((blk) => {
    const parts = [encodePbVarintField(1, blk.blockTime || 0)];
    for (const item of blk.items || []) {
      const itemParts = [encodePbBytesField(2, item.content || '')];
      if (item.showTime !== undefined) {
        itemParts.push(encodePbVarintField(6, item.showTime));
      }
      parts.push(encodePbBytesField(2, Buffer.concat(itemParts)));
    }
    return encodePbBytesField(6, Buffer.concat(parts));
  });
  return Buffer.concat(chunks);
}

test('Danmaku v1.7: Mainland-first zero-config engines (Animeko, Tencent, iQIYI) & mainland-only mode', async (t) => {
  await t.test('14. Unit parsers: Animeko signed ARGB32, Tencent barrage, iQIYI entityId/sign/Brotli XML & Protobuf', () => {
    // Signed ARGB32 color conversion
    assert.equal(argbIntToHex(-1), '#ffffff');
    assert.equal(argbIntToHex(-65536), '#ff0000');
    assert.equal(argbIntToHex(255), '#0000ff');
    assert.equal(argbIntToHex(-16711936), '#00ff00');

    // Animeko parser
    const animeko = parseAnimekoComments({
      danmakuList: [
        { id: 'a1', senderId: 'u1', danmakuInfo: { playTime: 2500, color: -1, text: '大陆简体弹幕！', location: 'NORMAL' } },
        { id: 'a2', senderId: 'u2', danmakuInfo: { playTime: 10000, color: -65536, text: '红色顶部预警', location: 'TOP' } },
        { id: 'a3', senderId: 'u3', danmakuInfo: { playTime: 18500, color: 65280, text: '底部字幕补充', location: 'BOTTOM' } },
      ],
    });
    assert.equal(animeko.length, 3);
    assert.equal(animeko[0].time, 2.5);
    assert.equal(animeko[0].color, '#ffffff');
    assert.equal(animeko[0].originPlatform, 'animeko');
    assert.equal(animeko[1].mode, 'top');
    assert.equal(animeko[1].color, '#ff0000');
    assert.equal(animeko[2].mode, 'bottom');
    assert.equal(animeko[2].color, '#00ff00');

    // Tencent parser
    const tencent = parseTencentComments([
      { id: 'q1', time_offset: 3200, content: '腾讯国漫弹幕', content_style: JSON.stringify({ position: 0, color: 'ff9900' }) },
      { id: 'q2', time_offset: 8000, content: '渐变顶部', content_style: { position: 2, gradient_colors: ['#00ccff', '#ffffff'] } },
      { id: 'q3', time_offset: 12000, content: '底部弹幕', content_style: '{"position":3}' },
    ]);
    assert.equal(tencent.length, 3);
    assert.equal(tencent[0].time, 3.2);
    assert.equal(tencent[0].color, '#ff9900');
    assert.equal(tencent[0].originPlatform, 'tencent');
    assert.equal(tencent[1].mode, 'top');
    assert.equal(tencent[1].color, '#00ccff');
    assert.equal(tencent[2].mode, 'bottom');

    // iQIYI entityId + MD5 sign + segment URL
    assert.equal(computeIqiyiEntityId('movie_123456'), '123456');
    const entity = computeIqiyiEntityId('lmzehv13aw');
    assert.ok(/^\d+$/.test(entity) && BigInt(entity) > 0n);
    const sig = signIqiyiParams({ b: '2', a: '1' });
    assert.equal(sig.length, 32);
    assert.equal(sig, sig.toUpperCase());
    const segUrl = computeIqiyiSegmentUrl('http://127.0.0.1/bullet', '800001234', 1, 60);
    assert.match(segUrl, /^http:\/\/127\.0\.0\.1\/bullet\/12\/34\/800001234_60_1_[0-9a-f]{8}\.br$/);

    // iQIYI Brotli-compressed XML
    const xmlStr = `<?xml version="1.0" encoding="UTF-8"?><danmu><data><entry><list>
      <bulletInfo><content>爱奇艺 &amp; XML 弹幕</content><showTime>14.5</showTime><color>ffcc00</color><position>100</position></bulletInfo>
      <bulletInfo><content>底部爱奇艺</content><showTime>28</showTime><position>200</position></bulletInfo>
    </list></entry></data></danmu>`;
    const brXml = zlib.brotliCompressSync(Buffer.from(xmlStr, 'utf8'));
    const decXml = decodeIqiyiSegmentBuffer(brXml).toString('utf8');
    const parsedXml = parseIqiyiXml(decXml);
    assert.equal(parsedXml.length, 2);
    assert.equal(parsedXml[0].text, '爱奇艺 & XML 弹幕');
    assert.equal(parsedXml[0].time, 14.5);
    assert.equal(parsedXml[0].mode, 'top');
    assert.equal(parsedXml[0].color, '#ffcc00');
    assert.equal(parsedXml[0].originPlatform, 'iqiyi');
    assert.equal(parsedXml[1].mode, 'bottom');

    // iQIYI Brotli-compressed Protobuf
    const pbBuf = buildMockIqiyiProtobufSeg([
      {
        blockTime: 65,
        items: [
          { content: 'Protobuf 爱奇艺 &lt;高能&gt;', showTime: 67 },
          { content: '继承 blockTime', showTime: undefined },
        ],
      },
    ]);
    const brPb = zlib.brotliCompressSync(pbBuf);
    const decPb = decodeIqiyiSegmentBuffer(brPb);
    const parsedPb = parseIqiyiProto(decPb);
    assert.equal(parsedPb.length, 2);
    assert.equal(parsedPb[0].text, '继承 blockTime');
    assert.equal(parsedPb[0].time, 65);
    assert.equal(parsedPb[1].text, 'Protobuf 爱奇艺 <高能>');
    assert.equal(parsedPb[1].time, 67);
    assert.equal(parsedPb[1].originPlatform, 'iqiyi');
  });

  let animekoMirror1Hits = 0;
  let animekoMirror2Hits = 0;
  let bahamutHits = 0;
  let iqiyiSignValid = false;

  // Mock Animeko Mirror 1 (fails with HTTP 502 to test mirror failover!)
  const mockAnimekoBad = await startMockServer((req, res) => {
    animekoMirror1Hits++;
    res.writeHead(502);
    res.end('bad gateway');
  });

  // Mock Unified Mainland & Fallback Upstreams (Bangumi + Animeko Mirror 2 + Tencent + iQIYI + Bilibili + Bahamut)
  const mockMainland = await startMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');

    // --- Bangumi v0 (for Animeko subject/episodes lookup) ---
    if (u.pathname === '/v0/episodes') {
      const subId = u.searchParams.get('subject_id');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (subId === '467461') {
        res.end(
          JSON.stringify({
            total: 2,
            data: [
              { id: 1410001, sort: 1, name: 'Ep1', name_cn: '那就是恋爱的开始吧' },
              { id: 1410002, sort: 2, name: 'Ep2', name_cn: '那是外星人吧' },
            ],
          })
        );
        return;
      }
      if (subId === '400602') {
        res.end(
          JSON.stringify({
            total: 1,
            data: [{ id: 1271369, sort: 1, name: 'Ep1', name_cn: '冒险的终点' }],
          })
        );
        return;
      }
      res.end(JSON.stringify({ total: 0, data: [] }));
      return;
    }

    if (u.pathname === '/v0/subjects/467461') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 467461, name: 'ダンダダン', name_cn: '胆大党' }));
      return;
    }

    if (u.pathname === '/v0/search/subjects' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c.toString()));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const kw = parsed.keyword || '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (kw.includes('芙莉莲')) {
          res.end(JSON.stringify({ data: [{ id: 400602, name: '葬送のフリーレン', name_cn: '葬送的芙莉莲' }] }));
          return;
        }
        res.end(JSON.stringify({ data: [] }));
      });
      return;
    }

    // --- Animeko Mirror 2 (healthy!) ---
    if (u.pathname === '/v1/danmaku/1410001') {
      animekoMirror2Hits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          danmakuList: [
            { id: 'ak1', senderId: 'u1', danmakuInfo: { playTime: 1800, color: -1, text: 'Animeko 大陆简体弹幕：胆大党开播啦！', location: 'NORMAL' } },
            { id: 'ak2', senderId: 'u2', danmakuInfo: { playTime: 5500, color: -256, text: 'OP 真的上头', location: 'TOP' } },
          ],
        })
      );
      return;
    }
    if (u.pathname === '/v1/danmaku/1410002') {
      animekoMirror2Hits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          danmakuList: [
            { id: 'ak3', senderId: 'u3', danmakuInfo: { playTime: 3000, color: -1, text: 'Animeko 胆大党第2话大陆弹幕', location: 'NORMAL' } },
          ],
        })
      );
      return;
    }
    if (u.pathname === '/v1/danmaku/1271369') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          danmakuList: [{ id: 'ak-f', senderId: 'u1', danmakuInfo: { playTime: 1000, color: -1, text: '芙莉莲公益弹幕', location: 'NORMAL' } }],
        })
      );
      return;
    }

    // --- Tencent Video ---
    if (u.pathname === '/tencent/search' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c.toString()));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const kw = parsed.query || '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (kw.includes('斗罗大陆') || kw.includes('斩神')) {
          res.end(
            JSON.stringify({
              ret: 0,
              data: {
                areaBoxList: [
                  {
                    boxId: 'MainNeed',
                    itemList: [
                      {
                        doc: { id: 'mzc00200xyz' },
                        videoInfo: {
                          title: kw.includes('斗罗大陆') ? '斗罗大陆' : '斩神之凡尘神域',
                          typeName: '动漫',
                          year: 2024,
                          playFlag: 1,
                          playSites: [{ enName: 'qq' }],
                        },
                      },
                    ],
                  },
                ],
              },
            })
          );
          return;
        }
        res.end(JSON.stringify({ ret: 0, data: { areaBoxList: [] } }));
      });
      return;
    }

    if (u.pathname === '/tencent/episodes' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c.toString()));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ret: 0,
            data: {
              module_list_datas: [
                {
                  module_datas: [
                    {
                      module_params: { has_next: false, tabs: '' },
                      item_data_lists: {
                        item_datas: [
                          { item_params: { vid: 'e0047jq251d', union_title: '第01集 启程', episode_on_chapter: '1', is_trailer: '0' } },
                          { item_params: { vid: 'e0047jq252e', union_title: '第02集 觉醒', episode_on_chapter: '2', is_trailer: '0' } },
                          { item_params: { vid: 'pv999999999', union_title: '预告PV', episode_on_chapter: '3', is_trailer: '1' } },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          })
        );
      });
      return;
    }

    if (u.pathname === '/tencent/barrage/base/e0047jq251d') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ segment_index: { '0': { segment_name: 't/v1/0/30000', segment_start: 0 } } }));
      return;
    }
    if (u.pathname === '/tencent/barrage/segment/e0047jq251d/t/v1/0/30000') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          barrage_list: [
            { id: 'tb1', time_offset: 4500, content: '腾讯视频大陆弹幕：斩神第1集太燃了！', content_style: '{"color":"00ffaa","position":0}' },
          ],
        })
      );
      return;
    }
    if (u.pathname === '/tencent/barrage/base/e0047jq252e') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ segment_index: { '0': { segment_name: 't/v1/0/30000', segment_start: 0 } } }));
      return;
    }
    if (u.pathname === '/tencent/barrage/segment/e0047jq252e/t/v1/0/30000') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          barrage_list: [
            { id: 'tb2', time_offset: 6000, content: '腾讯视频第2集跨集固定弹幕！', content_style: '{"position":2}' },
          ],
        })
      );
      return;
    }

    // --- iQIYI ---
    if (u.pathname === '/iqiyi/search') {
      const kw = u.searchParams.get('key') || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (kw.includes('大主宰') || kw.includes('名侦探柯南')) {
        res.end(
          JSON.stringify({
            code: '0',
            data: {
              templates: [
                {
                  template: 101,
                  albumInfo: {
                    title: kw.includes('名侦探柯南') ? '名侦探柯南' : '大主宰年番',
                    channel: '动漫',
                    btnText: '立即观看',
                    pageUrl: 'https://www.iqiyi.com/v_lmzehv13aw.html',
                  },
                },
              ],
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({ code: '0', data: { templates: [] } }));
      return;
    }

    if (u.pathname === '/iqiyi/episodes') {
      const receivedSign = u.searchParams.get('sign') || '';
      const paramsObj = {};
      for (const [k, v] of u.searchParams.entries()) {
        if (k !== 'sign') paramsObj[k] = v;
      }
      if (receivedSign && receivedSign === signIqiyiParams(paramsObj)) {
        iqiyiSignValid = true;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status_code: 0,
          data: {
            base_data: { title: '大主宰年番' },
            template: {
              tabs: [
                {
                  blocks: [
                    {
                      bk_type: 'album_episodes',
                      data: {
                        data: [
                          {
                            videos: [
                              { content_type: '1', play_url: 'iqiyi://play?tvid=800001234', short_display_name: '第1集', album_order: '1' },
                              { content_type: '1', play_url: 'iqiyi://play?tvid=800001235', short_display_name: '第2集', album_order: '2' },
                            ],
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          },
        })
      );
      return;
    }

    if (u.pathname === '/iqiyi/decode/lmzehv13aw') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: '0', data: 800001234 }));
      return;
    }

    if (u.pathname === '/iqiyi/info/800001234' || u.pathname === '/iqiyi/info/800001235') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'A00000', data: { durationSec: 110, displayBarrage: true } }));
      return;
    }

    // Segment 1 of 800001234 -> Brotli XML
    if (u.pathname.startsWith('/iqiyi/bullet/12/34/800001234_60_1_')) {
      const xml = '<danmu><data><entry><list><bulletInfo><content>爱奇艺第1集大陆XML弹幕！</content><showTime>9</showTime></bulletInfo></list></entry></data></danmu>';
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(zlib.brotliCompressSync(Buffer.from(xml, 'utf8')));
      return;
    }
    // Segment 1 of 800001235 -> Brotli Protobuf
    if (u.pathname.startsWith('/iqiyi/bullet/12/35/800001235_60_1_')) {
      const pb = buildMockIqiyiProtobufSeg([{ blockTime: 12, items: [{ content: '爱奇艺第2集Protobuf大陆弹幕！', showTime: 15 }] }]);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(zlib.brotliCompressSync(pb));
      return;
    }

    // --- Bilibili (to test mainland tie-breaker over 港澳台) ---
    if (u.pathname === '/x/frontend/finger/spi') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: { b_3: 'B3', b_4: 'B4' } }));
      return;
    }
    if (u.pathname === '/x/web-interface/search/type') {
      const kw = u.searchParams.get('keyword') || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (kw.includes('电锯人')) {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              result: [
                { season_id: 7001, title: '电锯人（僅限港澳台地區）' },
                { season_id: 7002, title: '电锯人' },
              ],
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({ code: 0, data: { result: [] } }));
      return;
    }
    if (u.pathname === '/pgc/view/web/season') {
      const ss = u.searchParams.get('season_id');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (ss === '7001') {
        res.end(JSON.stringify({ code: 0, result: { title: '电锯人（僅限港澳台地區）', episodes: [{ id: 1, cid: 700101, title: '1' }] } }));
        return;
      }
      if (ss === '7002') {
        res.end(JSON.stringify({ code: 0, result: { title: '电锯人', episodes: [{ id: 2, cid: 700201, title: '1' }] } }));
        return;
      }
      res.end(JSON.stringify({ code: -404 }));
      return;
    }
    if (u.pathname === '/700101.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(buildXmlPayload([[3, 1, 16777215, '港澳台版弹幕']]));
      return;
    }
    if (u.pathname === '/700201.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(buildXmlPayload([[3, 1, 16777215, 'B站大陆正版弹幕']]));
      return;
    }

    // --- Bahamut (tracks hits to prove mainland sources run BEFORE it and mainland mode NEVER hits it) ---
    if (u.pathname === '/search.php') {
      bahamutHits++;
      const kw = u.searchParams.get('keyword') || '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (kw.includes('僅巴哈獨占番') || kw.includes('仅巴哈独占番') || kw.includes('膽大黨')) {
        res.end(`<a href="animeVideo.php?sn=99001"><p class="theme-name">${kw}</p></a>`);
        return;
      }
      res.end('<html></html>');
      return;
    }
    if (u.pathname === '/mobile_app/anime/v3/video.php') {
      bahamutHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { anime: { anime_sn: 99001, title: '仅巴哈独占番', volumes: { '0': [{ volume: '1', video_sn: 99001 }] } } } }));
      return;
    }
    if (u.pathname === '/ajax/danmuGet.php') {
      bahamutHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ time: 20, position: 0, color: '#FFFFFF', text: '台灣巴哈彈幕', sn: 1 }]));
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-dmk-v17-'));
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(tmpDir, 'data'),
    userSourcesDir: path.join(tmpDir, 'user-sources'),
    bangumiBaseUrl: mockMainland.origin,
    bilibiliApiBase: mockMainland.origin,
    bilibiliCommentBase: mockMainland.origin,
    bilibiliWebBase: mockMainland.origin,
    animekoApiBases: [mockAnimekoBad.origin, mockMainland.origin],
    tencentSearchBase: `${mockMainland.origin}/tencent/search`,
    tencentEpisodesBase: `${mockMainland.origin}/tencent/episodes`,
    tencentDanmakuBase: `${mockMainland.origin}/tencent/barrage`,
    iqiyiSearchBase: `${mockMainland.origin}/iqiyi/search`,
    iqiyiEpisodesBase: `${mockMainland.origin}/iqiyi/episodes`,
    iqiyiDecodeBase: `${mockMainland.origin}/iqiyi/decode`,
    iqiyiVideoInfoBase: `${mockMainland.origin}/iqiyi/info`,
    iqiyiDanmakuBase: `${mockMainland.origin}/iqiyi/bullet`,
    bahamutApiBase: mockMainland.origin,
    bahamutWebBase: mockMainland.origin,
  });
  const { origin } = await app.start();
  attachTestAuth(t, app, origin);

  t.after(async () => {
    await app.stop();
    await mockAnimekoBad.close();
    await mockMainland.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('15. Animeko mirror failover + exact Bangumi Subject ID priority BEFORE Bahamut + bgm.tv direct links', async () => {
    bahamutHits = 0;
    const data = await (
      await fetch(`${origin}/api/danmaku/match?animeId=467461&titleCn=${encodeURIComponent('胆大党')}&episode=1`)
    ).json();
    assert.equal(data.matched, true);
    assert.equal(data.source, 'animeko');
    assert.equal(data.mode, 'auto-animeko-bgmid');
    assert.equal(data.episodeId, 1410001);
    assert.equal(data.count, 2);
    assert.equal(data.comments[0].text, 'Animeko 大陆简体弹幕：胆大党开播啦！');
    assert.equal(data.comments[1].mode, 'top');
    assert.ok(animekoMirror1Hits >= 1, 'Expected first mirror to be tried');
    assert.ok(animekoMirror2Hits >= 1, 'Expected failover to second Animeko mirror');
    assert.equal(bahamutHits, 0, 'Bahamut must NOT be queried when mainland Animeko hits first!');

    // Direct bgm.tv/ep/... and bgm.tv/subject/... links
    const epDirect = await (
      await fetch(`${origin}/api/danmaku/from-bilibili`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'https://bgm.tv/ep/1410002', episodeNumber: 2 }),
      })
    ).json();
    assert.equal(epDirect.matched, true);
    assert.equal(epDirect.source, 'animeko');
    assert.equal(epDirect.comments[0].text, 'Animeko 胆大党第2话大陆弹幕');

    const subDirect = await (
      await fetch(`${origin}/api/danmaku/from-bilibili`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'https://bangumi.tv/subject/467461', episodeNumber: 2 }),
      })
    ).json();
    assert.equal(subDirect.matched, true);
    assert.equal(subDirect.source, 'animeko');
    assert.equal(subDirect.remoteAnimeId, 467461);
    assert.equal(subDirect.comments[0].text, 'Animeko 胆大党第2话大陆弹幕');
  });

  await t.test('16. Tencent Video auto-match + alphanumeric vid binding & sticky binding + v.qq.com direct link', async () => {
    bahamutHits = 0;
    const data = await (
      await fetch(`${origin}/api/danmaku/match?animeId=999111&titleCn=${encodeURIComponent('斩神之凡尘神域')}&episode=1`)
    ).json();
    assert.equal(data.matched, true);
    assert.equal(data.source, 'tencent');
    assert.equal(data.mode, 'auto-tencent');
    assert.equal(data.vid, 'e0047jq251d');
    assert.equal(data.comments[0].text, '腾讯视频大陆弹幕：斩神第1集太燃了！');
    assert.equal(data.comments[0].color, '#00ffaa');
    assert.equal(bahamutHits, 0, 'Bahamut must NOT be queried when Tencent hits first!');

    // Alphanumeric routes (/api/danmaku/anime/:cid and /api/danmaku/comments/:vid)
    const epList = await (await fetch(`${origin}/api/danmaku/anime/mzc00200xyz?provider=tencent`)).json();
    assert.equal(epList.episodes.length, 2); // trailer filtered out!
    const directCmts = await (await fetch(`${origin}/api/danmaku/comments/e0047jq251d?provider=tencent`)).json();
    assert.equal(directCmts.source, 'tencent');
    assert.equal(directCmts.count, 1);

    // Direct v.qq.com link
    const qqDirect = await (
      await fetch(`${origin}/api/danmaku/from-bilibili`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'https://v.qq.com/x/cover/mzc00200xyz/e0047jq252e.html', episodeNumber: 2 }),
      })
    ).json();
    assert.equal(qqDirect.matched, true);
    assert.equal(qqDirect.source, 'tencent');
    assert.equal(qqDirect.comments[0].text, '腾讯视频第2集跨集固定弹幕！');

    // Bind alphanumeric Tencent vid + sticky series binding
    const bindRes = await (
      await fetch(`${origin}/api/danmaku/bind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          animeId: '920001',
          episodeNumber: 1,
          dandanEpisodeId: 'e0047jq251d',
          episodeKey: 'e0047jq251d',
          provider: 'tencent',
          remoteAnimeId: 'mzc00200xyz',
          animeTitle: '斩神之凡尘神域',
          episodeTitle: '第01集 启程',
        }),
      })
    ).json();
    assert.equal(bindRes.ok, true);
    assert.equal(bindRes.binding.episode_key, 'e0047jq251d');

    const boundEp1 = await (await fetch(`${origin}/api/danmaku/match?animeId=920001&titleCn=任意&episode=1`)).json();
    assert.equal(boundEp1.mode, 'bound');
    assert.equal(boundEp1.source, 'tencent');
    assert.equal(boundEp1.episodeId, 'e0047jq251d');

    const stickyEp2 = await (await fetch(`${origin}/api/danmaku/match?animeId=920001&titleCn=任意&episode=2`)).json();
    assert.equal(stickyEp2.mode, 'series-bound');
    assert.equal(stickyEp2.source, 'tencent');
    assert.equal(stickyEp2.vid, 'e0047jq252e');
    assert.equal(stickyEp2.comments[0].text, '腾讯视频第2集跨集固定弹幕！');
  });

  await t.test('17. iQIYI auto-match (signed base_info + Brotli XML & Protobuf segments) + iqiyi.com direct link', async () => {
    bahamutHits = 0;
    const ep1 = await (
      await fetch(`${origin}/api/danmaku/match?animeId=999222&titleCn=${encodeURIComponent('大主宰年番')}&episode=1`)
    ).json();
    assert.equal(ep1.matched, true);
    assert.equal(ep1.source, 'iqiyi');
    assert.equal(ep1.mode, 'auto-iqiyi');
    assert.equal(iqiyiSignValid, true, 'Expected valid MD5 sign on iQIYI base_info request');
    assert.equal(ep1.comments[0].text, '爱奇艺第1集大陆XML弹幕！');
    assert.equal(bahamutHits, 0, 'Bahamut must NOT be queried when iQIYI hits first!');

    const ep2 = await (
      await fetch(`${origin}/api/danmaku/match?animeId=999222&titleCn=${encodeURIComponent('大主宰年番')}&episode=2`)
    ).json();
    assert.equal(ep2.matched, true);
    assert.equal(ep2.source, 'iqiyi');
    assert.equal(ep2.comments[0].text, '爱奇艺第2集Protobuf大陆弹幕！');

    // Direct iqiyi.com/v_lmzehv13aw.html link (triggers decode -> baseinfo -> Brotli segment)
    const directIqiyi = await (
      await fetch(`${origin}/api/danmaku/from-bilibili`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'https://www.iqiyi.com/v_lmzehv13aw.html', episodeNumber: 1 }),
      })
    ).json();
    assert.equal(directIqiyi.matched, true);
    assert.equal(directIqiyi.source, 'iqiyi');
    assert.equal(directIqiyi.comments[0].text, '爱奇艺第1集大陆XML弹幕！');
  });

  await t.test('18. Mainland-only mode strictly excludes Taiwan Bahamut + Bilibili prefers mainland over 港澳台', async () => {
    // Switch to 'mainland' mode
    await fetch(`${origin}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ danmakuProvider: 'mainland' }),
    });

    bahamutHits = 0;
    const onlyGamerMiss = await (
      await fetch(`${origin}/api/danmaku/match?animeId=999333&titleCn=${encodeURIComponent('仅巴哈独占番')}&episode=1`)
    ).json();
    assert.equal(onlyGamerMiss.matched, false);
    assert.equal(onlyGamerMiss.source, 'none');
    assert.equal(bahamutHits, 0, 'Mainland-only mode must NEVER query Taiwan Bahamut!');
    assert.ok(!onlyGamerMiss.diagnostics.some((d) => d.provider === 'gamer'));

    // Manual search in mainland mode must also skip Bahamut
    await fetch(`${origin}/api/danmaku/search?q=${encodeURIComponent('仅巴哈独占番')}`);
    assert.equal(bahamutHits, 0, 'Manual search in mainland-only mode must not query Bahamut');

    // Bilibili mainland tie-breaker prefers '电锯人' over '电锯人（僅限港澳台地區）'
    const biliMainland = await (
      await fetch(`${origin}/api/danmaku/match?animeId=999444&titleCn=${encodeURIComponent('电锯人')}&episode=1`)
    ).json();
    assert.equal(biliMainland.matched, true);
    assert.equal(biliMainland.source, 'bilibili');
    assert.equal(biliMainland.animeTitle, '电锯人');
    assert.equal(biliMainland.comments[0].text, 'B站大陆正版弹幕');

    // Connection test in mainland mode tests Animeko/Tencent/iQIYI without Bahamut
    const conn = await (
      await fetch(`${origin}/api/danmaku/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    ).json();
    assert.equal(conn.ok, true);
    assert.ok(conn.checks.some((c) => c.provider === 'animeko' && c.ok));
    assert.ok(conn.checks.some((c) => c.provider === 'tencent' && c.ok));
    assert.ok(conn.checks.some((c) => c.provider === 'iqiyi' && c.ok));
    assert.ok(!conn.checks.some((c) => c.provider === 'gamer'));
  });
});


