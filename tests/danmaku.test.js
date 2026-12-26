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
  getBilibiliMixinKey,
  mergeDuplicateDanmaku,
  parseBahamutComments,
  parseBilibiliProtobufSeg,
  parseBilibiliXml,
  parseDandanComments,
  signBilibiliWbiParams,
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
    bilibiliApiBase: mockBili.origin,
    bilibiliCommentBase: mockBili.origin,
    bilibiliWebBase: mockBili.origin,
    bahamutApiBase: mockBili.origin,
    bahamutWebBase: mockBili.origin,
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
    bilibiliApiBase: mockBiliWbi.origin,
    bilibiliCommentBase: mockBiliWbi.origin,
    bilibiliWebBase: mockBiliWbi.origin,
    bahamutApiBase: mockBahamut.origin,
    bahamutWebBase: mockBahamut.origin,
  });
  const { origin } = await app.start();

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

