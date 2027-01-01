import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../src/server.js';
import { bgmTypeToLocalStatus, localStatusToBgmType, mapBgmCollectionToLocalFavorite } from '../src/services/bangumiSync.js';
import { createExternalPlayerService } from '../src/services/externalPlayer.js';
import {
  assColorToHex,
  decodeSubtitleBuffer,
  getActiveSubtitleCues,
  parseAssSubtitles,
  parseSrtSubtitles,
  parseSubtitleText,
  parseTimestampToSec,
  parseVttSubtitles,
} from '../public/js/player/subtitleEngine.js';
import { attachTestAuth } from './_testAuth.js';

function startMockServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

test('External Subtitles Engine: encoding auto-detection, ASS/SRT/VTT parsing, XSS safety & offset sync', () => {
  // 1. UTF-8 BOM, UTF-16LE BOM, and GB18030 Chinese fansub decoding
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('葬送的芙莉莲', 'utf8')]);
  assert.equal(decodeSubtitleBuffer(utf8Bom), '葬送的芙莉莲');

  const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('第01话', 'utf16le')]);
  assert.equal(decodeSubtitleBuffer(utf16le), '第01话');

  // GBK/GB18030 bytes for "你好" = C4 E3 BA C3 (invalid UTF-8 -> auto-decoded via gb18030!)
  const gb18030Buf = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
  assert.equal(decodeSubtitleBuffer(gb18030Buf), '你好');

  // 2. Timestamp & ASS BGR color conversion
  assert.equal(parseTimestampToSec('00:01:23,456'), 83.456);
  assert.equal(parseTimestampToSec('01:02.500'), 62.5);
  assert.equal(parseTimestampToSec('0:00:12.34'), 12.34);
  assert.equal(assColorToHex('&H000000FF'), '#ff0000'); // BGR -> red
  assert.equal(assColorToHex('&H00FF00&'), '#00ff00'); // green
  assert.equal(assColorToHex('&H00FF8040'), '#4080ff');

  // 3. SRT parsing + XSS stripping
  const srt = `1
00:00:01,000 --> 00:00:04,500
<i>你好，芙莉莲！</i>
<script>alert(1)</script><b>安全文本</b>

2
00:00:06,000 --> 00:00:09,000
第二句对白`;
  const srtCues = parseSrtSubtitles(srt);
  assert.equal(srtCues.length, 2);
  assert.equal(srtCues[0].start, 1);
  assert.equal(srtCues[0].end, 4.5);
  assert.ok(srtCues[0].text.includes('你好，芙莉莲！'));
  assert.ok(srtCues[0].text.includes('安全文本'));
  assert.ok(!srtCues[0].html.includes('<script'));
  assert.ok(srtCues[0].html.includes('font-style:italic'));

  // 4. WebVTT parsing (skips NOTE block, supports line:10% top position)
  const vtt = `WEBVTT

NOTE This is a comment

00:02.000 --> 00:05.000 line:10%
顶部注释字幕

00:00:08.500 --> 00:00:11.000
标准底部对白`;
  const vttCues = parseVttSubtitles(vtt);
  assert.equal(vttCues.length, 2);
  assert.equal(vttCues[0].position, 'top');
  assert.equal(vttCues[0].start, 2);
  assert.equal(vttCues[1].position, 'bottom');

  // 5. ASS parsing: styles, commas inside text, \N line breaks, \an8 top, inline color, vector drawing stripped
  const ass = `[Script Info]
Title: Test Anime Sub
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,PingFang SC,48,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,20,1
Style: OP,PingFang SC,40,&H0000FFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2,0,8,10,10,20,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,勇者辛美尔，\\N{\\c&H00FF00&}你好吗？<img src=x onerror=alert(1)>
Dialogue: 0,0:00:01.50,0:00:04.00,OP,,0,0,0,,{\\fad(200,200)}片头歌词
Dialogue: 0,0:00:02.00,0:00:03.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100 0 100{\\p0}
`;
  const autoParsed = parseSubtitleText(ass, 'frieren.ass');
  assert.equal(autoParsed.format, 'ass');
  assert.equal(autoParsed.cues.length, 2, 'Vector drawing cue should be stripped cleanly');
  assert.equal(autoParsed.cues[0].position, 'bottom');
  assert.ok(autoParsed.cues[0].text.includes('勇者辛美尔，\n你好吗？'));
  assert.ok(autoParsed.cues[0].html.includes('color:#00ff00'));
  assert.ok(!autoParsed.cues[0].html.includes('<img'));
  assert.ok(autoParsed.cues[0].html.includes('&lt;img'));
  assert.equal(autoParsed.cues[1].position, 'top');
  assert.equal(autoParsed.cues[1].color, '#ffff00'); // BGR 00FFFF -> yellow #ffff00
  assert.equal(autoParsed.cues[1].bold, true);

  // 6. Active cues with positive/negative offsetSec
  const at2 = getActiveSubtitleCues(autoParsed.cues, 2.0, 0);
  assert.equal(at2.length, 2);
  const delayed = getActiveSubtitleCues(autoParsed.cues, 2.0, 1.5); // effective t = 0.5
  assert.equal(delayed.length, 0);
  const shifted = getActiveSubtitleCues(autoParsed.cues, 5.5, 1.0); // effective t = 4.5
  assert.equal(shifted.length, 1);
  assert.equal(shifted[0].id, autoParsed.cues[0].id);
});

test('External Player subtitle sync: writes sanitized temp file and passes --sub-file & --sub-delay', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-sub-ext-'));
  const fakeMpv = path.join(tmpDir, 'mpv');
  const fakeIina = path.join(tmpDir, 'iina-cli');
  fs.writeFileSync(fakeMpv, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(fakeIina, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockStore = {
    getSettings: () => ({
      mpvPath: fakeMpv,
      iinaPath: fakeIina,
      externalPlayerMode: 'proxy',
      subtitleExternalSync: true,
      superResMode: 'off',
      audioMode: 'off',
    }),
  };

  const extSvc = createExternalPlayerService(mockStore, { dataDir: tmpDir });
  const subPayload = {
    name: 'ep01.ass',
    format: 'ass',
    content: '[Script Info]\n[Events]\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,测试字幕',
    offsetSec: -0.5,
  };

  const mpvSpec = extSvc.buildLaunchSpec({
    player: 'mpv',
    proxyUrl: 'http://127.0.0.1:4820/api/proxy/stream/tok/stream.m3u8',
    title: 'Test',
    subtitle: subPayload,
  });
  assert.equal(mpvSpec.ok, true);
  assert.ok(mpvSpec.subtitleFile && fs.existsSync(mpvSpec.subtitleFile));
  assert.ok(mpvSpec.subtitleFile.endsWith('.ass'));
  assert.ok(mpvSpec.args.some((a) => a === `--sub-file=${mpvSpec.subtitleFile}`));
  assert.ok(mpvSpec.args.some((a) => a === '--sub-delay=-0.5'));

  const iinaSpec = extSvc.buildLaunchSpec({
    player: 'iina',
    proxyUrl: 'http://127.0.0.1:4820/api/proxy/stream/tok/stream.m3u8',
    title: 'Test',
    subtitle: subPayload,
  });
  assert.equal(iinaSpec.ok, true);
  assert.ok(iinaSpec.args.some((a) => a === `--mpv-sub-file=${iinaSpec.subtitleFile}`));
  assert.ok(iinaSpec.args.some((a) => a === '--mpv-sub-delay=-0.5'));
});

test('Bangumi Two-Way Sync: mappers, /api/bangumi/me, bidirectional sync, auto-push & 401 guard', async (t) => {
  // Pure mapping checks
  assert.equal(bgmTypeToLocalStatus(1), 'plan');
  assert.equal(bgmTypeToLocalStatus(2), 'completed');
  assert.equal(bgmTypeToLocalStatus(3), 'watching');
  assert.equal(bgmTypeToLocalStatus(4), 'dropped');
  assert.equal(bgmTypeToLocalStatus(5), 'dropped');
  assert.equal(localStatusToBgmType('plan'), 1);
  assert.equal(localStatusToBgmType('completed'), 2);
  assert.equal(localStatusToBgmType('watching'), 3);
  assert.equal(localStatusToBgmType('dropped'), 4);

  const mappedFav = mapBgmCollectionToLocalFavorite({
    subject_id: 400602,
    type: 3,
    subject: {
      name: '葬送のフリーレン',
      name_cn: '葬送的芙莉莲',
      eps: 28,
      score: 8.9,
      date: '2023-09-29',
      images: { large: 'https://lain.bgm.tv/r/400/pic/cover/l/aa/bb.jpg' },
    },
  });
  assert.equal(mappedFav.anime_id, '400602');
  assert.equal(mappedFav.status, 'watching');
  assert.ok(mappedFav.cover.includes('/api/proxy/image?url='));

  const pushedCollections = [];
  const pushedEpisodes = [];

  const mockBgm = await startMockServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer valid-bgm-token-xyz') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ title: 'Unauthorized' }));
      return;
    }

    if (u.pathname === '/v0/me' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 9988,
          username: 'animefan',
          nickname: '追番达人',
          avatar: { medium: 'https://lain.bgm.tv/pic/user/m/9988.jpg' },
          url: 'https://bgm.tv/user/animefan',
        })
      );
      return;
    }

    if (u.pathname === '/v0/users/animefan/collections' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          total: 2,
          limit: 50,
          offset: 0,
          data: [
            {
              subject_id: 400602,
              type: 3, // do -> watching
              ep_status: 5,
              updated_at: '2026-12-30T10:00:00Z',
              subject: {
                id: 400602,
                name: '葬送のフリーレン',
                name_cn: '葬送的芙莉莲',
                eps: 28,
                score: 8.9,
                date: '2023-09-29',
                images: { large: 'https://lain.bgm.tv/pic/cover/l/frieren.jpg' },
              },
            },
            {
              subject_id: 328609,
              type: 2, // collect -> completed
              ep_status: 12,
              updated_at: '2026-12-28T08:00:00Z',
              subject: {
                id: 328609,
                name: 'ぼっち・ざ・ろっく！',
                name_cn: '孤独摇滚！',
                eps: 12,
                score: 8.6,
                date: '2022-10-08',
                images: { large: 'https://lain.bgm.tv/pic/cover/l/bocchi.jpg' },
              },
            },
          ],
        })
      );
      return;
    }

    const colPost = /^\/v0\/users\/-\/collections\/(\d+)$/.exec(u.pathname);
    if (colPost && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      pushedCollections.push({ subjectId: Number(colPost[1]), type: body.type });
      res.writeHead(204);
      res.end();
      return;
    }

    if (u.pathname === '/v0/episodes' && req.method === 'GET') {
      const sid = u.searchParams.get('subject_id');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          total: 2,
          data: [
            { id: Number(sid) * 10 + 1, sort: 1, ep: 1 },
            { id: Number(sid) * 10 + 6, sort: 6, ep: 6 },
          ],
        })
      );
      return;
    }

    const epPut = /^\/v0\/users\/-\/collections\/-\/episodes\/(\d+)$/.exec(u.pathname);
    if (epPut && req.method === 'PUT') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      pushedEpisodes.push({ bgmEpisodeId: Number(epPut[1]), type: body.type });
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-bgm-sync-'));
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpDir,
    userSourcesDir: path.join(tmpDir, 'sources'),
    bangumiBaseUrl: mockBgm.origin,
    allowPrivateUpstream: true,
  });
  const { origin } = await app.start();
  t.after(async () => {
    await app.stop();
    await mockBgm.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Security: unauthenticated requests rejected with 401
  const unauthMe = await fetch(`${origin}/api/bangumi/me`);
  assert.equal(unauthMe.status, 401);
  const unauthSync = await fetch(`${origin}/api/bangumi/sync`, { method: 'POST', body: '{}' });
  assert.equal(unauthSync.status, 401);

  attachTestAuth(t, app, origin);

  // 2. Unconfigured state
  const meEmpty = await (await fetch(`${origin}/api/bangumi/me`)).json();
  assert.equal(meEmpty.configured, false);
  assert.equal(meEmpty.connected, false);

  // 3. Configure valid token & verify /api/bangumi/me
  await fetch(`${origin}/api/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bangumiToken: 'valid-bgm-token-xyz', bangumiAutoSync: false, bangumiSyncEpisodes: true }),
  });
  const meOk = await (await fetch(`${origin}/api/bangumi/me?refresh=1`)).json();
  assert.equal(meOk.connected, true);
  assert.equal(meOk.user.username, 'animefan');
  assert.equal(meOk.user.nickname, '追番达人');

  // 4. Seed one local-only favorite (420628) + one watched episode (#6 of 400602 at 92% >= 85%)
  await fetch(`${origin}/api/favorites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      anime_id: '420628',
      title: '薬屋のひとりごと',
      title_cn: '药屋少女的呢喃',
      status: 'plan',
    }),
  });
  await fetch(`${origin}/api/history/progress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      anime_id: '400602',
      episode_number: 6,
      position_sec: 1320,
      duration_sec: 1440,
    }),
  });

  // 5. Bidirectional sync
  const syncRes = await (
    await fetch(`${origin}/api/bangumi/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ direction: 'both' }),
    })
  ).json();

  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.pulled, 2, 'Should pull 400602 & 328609 from Bangumi');
  assert.equal(syncRes.pushed, 1, 'Should push local-only 420628 to Bangumi');
  assert.equal(syncRes.pushedEpisodes, 1, 'Should push ep 6 of 400602 (> remote ep_status 5)');
  assert.ok(pushedCollections.some((c) => c.subjectId === 420628 && c.type === 1));
  assert.ok(pushedEpisodes.some((e) => e.bgmEpisodeId === 4006026 && e.type === 2));

  // Verify pulled favorites + ep_status history marker exist locally
  const favsAfter = await (await fetch(`${origin}/api/favorites`)).json();
  const favIds = favsAfter.items.map((f) => String(f.anime_id));
  assert.ok(favIds.includes('400602'));
  assert.ok(favIds.includes('328609'));
  assert.ok(favIds.includes('420628'));
  const bocchiHist = await (await fetch(`${origin}/api/history/328609`)).json();
  assert.ok(bocchiHist.items.some((h) => Number(h.episode_number) === 12));

  // 6. Enable bangumiAutoSync and confirm real-time auto-push on favorite + progress >= 85% (with dedupe)
  pushedCollections.length = 0;
  pushedEpisodes.length = 0;
  await fetch(`${origin}/api/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bangumiAutoSync: true, bangumiSyncEpisodes: true }),
  });

  await fetch(`${origin}/api/favorites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      anime_id: '420628',
      title: '薬屋のひとりごと',
      title_cn: '药屋少女的呢喃',
      status: 'watching',
    }),
  });
  // Save progress at 90% twice -> should push ep 1 ONCE due to dedupe
  for (let i = 0; i < 2; i++) {
    await fetch(`${origin}/api/history/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anime_id: '420628',
        episode_number: 1,
        position_sec: 1300 + i * 10,
        duration_sec: 1440,
      }),
    });
  }

  // Wait briefly for fire-and-forget async auto-sync hooks to hit local mock
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(pushedCollections.some((c) => c.subjectId === 420628 && c.type === 3));
  assert.equal(
    pushedEpisodes.filter((e) => e.bgmEpisodeId === 4206281 && e.type === 2).length,
    1,
    'Auto-pushed episode should be deduplicated per session'
  );
});
