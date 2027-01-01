import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../src/server.js';

/**
 * Crawls all static ES module imports starting from entry JS URLs and verifies
 * every single JS/CSS asset referenced by index.html serves HTTP 200 with valid MIME.
 */
async function crawlFrontendAssets(origin, htmlText) {
  const cssLinks = [...htmlText.matchAll(/<link[^>]+rel=["']stylesheet["'][^>]+href=["']([^"']+)["']/gi)].map(
    (m) => m[1]
  );
  const moduleScripts = [...htmlText.matchAll(/<script[^>]+type=["']module["'][^>]+src=["']([^"']+)["']/gi)].map(
    (m) => m[1]
  );
  assert.ok(cssLinks.length >= 1, 'index.html should link at least one stylesheet');
  assert.ok(moduleScripts.length >= 1, 'index.html should load at least one ES module script');

  const visitedCss = new Set();
  const cssQueue = [...cssLinks];
  while (cssQueue.length > 0) {
    const rel = cssQueue.shift();
    const resolvedPath = new URL(rel, origin).pathname;
    if (visitedCss.has(resolvedPath)) continue;
    visitedCss.add(resolvedPath);

    const resp = await fetch(`${origin}${resolvedPath}`);
    assert.equal(resp.status, 200, `CSS asset must return 200: ${resolvedPath}`);
    assert.match(resp.headers.get('content-type') || '', /text\/css/i);
    const text = await resp.text();
    for (const m of text.matchAll(/@import\s+url\(['"]([^'"]+)['"]\);/g)) {
      const next = new URL(m[1], `${origin}${resolvedPath}`).pathname;
      if (!visitedCss.has(next)) cssQueue.push(next);
    }
  }

  const visitedJs = new Set();
  const jsQueue = [...moduleScripts];
  const importRe = /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+\.js)['"]/g;
  while (jsQueue.length > 0) {
    const rel = jsQueue.shift();
    const resolvedPath = new URL(rel, origin).pathname;
    if (visitedJs.has(resolvedPath)) continue;
    visitedJs.add(resolvedPath);

    const resp = await fetch(`${origin}${resolvedPath}`);
    assert.equal(resp.status, 200, `JS module must return 200: ${resolvedPath}`);
    assert.match(resp.headers.get('content-type') || '', /javascript/i);
    const text = await resp.text();
    assert.ok(text.length > 0, `JS module must not be empty: ${resolvedPath}`);
    for (const m of text.matchAll(importRe)) {
      const next = new URL(m[1], `${origin}${resolvedPath}`).pathname;
      if (!visitedJs.has(next)) jsQueue.push(next);
    }
  }

  return { cssCount: visitedCss.size, jsCount: visitedJs.size };
}

test('Full-stack E2E flow: SPA asset graph, Bangumi -> Source -> Protected HLS Proxy -> Danmaku -> Stats -> Cache Clear -> iCloud', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-e2e-test-'));
  const cloudDir = path.join(tmpRoot, 'cloud');
  const dataA = path.join(tmpRoot, 'dataA');
  const dataB = path.join(tmpRoot, 'dataB');
  fs.mkdirSync(cloudDir, { recursive: true });

  // Point Bangumi & Danmaku to an unreachable local port so offline demo fallbacks run deterministically & fast
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: dataA,
    userSourcesDir: path.join(dataA, 'sources'),
    icloudBackupDir: cloudDir,
    bangumiBaseUrl: 'http://127.0.0.1:1',
    dandanplayBaseUrl: 'http://127.0.0.1:1',
    bilibiliApiBase: 'http://127.0.0.1:1',
    animekoApiBases: ['http://127.0.0.1:1'],
  });
  const { origin } = await app.start();
  t.after(async () => {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 1. Load SPA shell & extract session token + hls vendor flag + verify complete ESM/CSS asset graph
  const indexResp = await fetch(`${origin}/`);
  assert.equal(indexResp.status, 200);
  const htmlText = await indexResp.text();
  const tokenMatch = /<meta name="animer-token" content="([a-f0-9]+)"\s*\/>/i.exec(htmlText);
  assert.ok(tokenMatch, 'SPA index.html must inject animer-token');
  const token = tokenMatch[1];
  assert.ok(/<meta name="animer-hls-vendor" content="[01]"\s*\/>/i.test(htmlText));

  const assets = await crawlFrontendAssets(origin, htmlText);
  assert.ok(assets.cssCount >= 11, `Expected >=11 CSS files (app.css + 10 modules), crawled ${assets.cssCount}`);
  assert.ok(assets.jsCount >= 20, `Expected >=20 frontend ESM modules, crawled ${assets.jsCount}`);

  const authHeaders = { 'Content-Type': 'application/json', 'X-Animer-Token': token };

  // 2. Calendar & Subject detail (offline fallback populates persistent subject_meta!)
  const cal = await (await fetch(`${origin}/api/bangumi/calendar`, { headers: { 'X-Animer-Token': token } })).json();
  assert.ok(Array.isArray(cal.days) && cal.days.length === 7);

  const detail = await (
    await fetch(`${origin}/api/bangumi/subject/400602`, { headers: { 'X-Animer-Token': token } })
  ).json();
  assert.equal(detail.id, '400602');
  assert.ok(detail.titleCn.includes('芙莉莲'));

  // 3. Add to favorites
  const favResp = await fetch(`${origin}/api/favorites`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      anime_id: '400602',
      title: detail.title,
      title_cn: detail.titleCn,
      cover: detail.cover,
      score: detail.score,
      total_eps: detail.totalEpisodes,
      status: 'watching',
    }),
  });
  assert.equal(favResp.status, 200);

  // 4. Smart-match sources -> get episodes -> resolve protected HLS stream -> fetch rewritten playlist + segment
  const match = await (
    await fetch(`${origin}/api/sources/smart-match`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ animeId: '400602', titleCn: detail.titleCn, title: detail.title }),
    })
  ).json();
  assert.equal(match.recommended.sourceId, 'animer-builtin-demo');

  const srcDetail = await (
    await fetch(
      `${origin}/api/sources/animer-builtin-demo/detail?id=${encodeURIComponent(match.recommended.candidateId)}`,
      { headers: { 'X-Animer-Token': token } }
    )
  ).json();
  const hlsRoute = srcDetail.routes.find((r) => r.name.includes('HLS'));
  assert.ok(hlsRoute && hlsRoute.episodes.length >= 1);

  const resolved = await (
    await fetch(`${origin}/api/sources/animer-builtin-demo/resolve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ episodeUrl: hlsRoute.episodes[0].url }),
    })
  ).json();
  assert.equal(resolved.type, 'hls');
  const masterM3u8 = await (await fetch(`${origin}${resolved.proxyPath}`)).text();
  assert.ok(masterM3u8.includes('#EXTM3U'));
  const mediaLine = masterM3u8.split(/\r?\n/).find((l) => l.includes('/api/proxy/stream/'));
  assert.ok(mediaLine, 'Master playlist should rewrite variant URL through local proxy');
  const mediaM3u8 = await (await fetch(`${origin}${mediaLine.trim()}`)).text();
  assert.ok(mediaM3u8.includes('#EXTINF'));
  const segLine = mediaM3u8.split(/\r?\n/).find((l) => l.includes('/api/proxy/stream/') && !l.startsWith('#'));
  assert.ok(segLine, 'Media playlist should rewrite segment URL through local proxy');
  const segResp = await fetch(`${origin}${segLine.trim()}`);
  assert.equal(segResp.status, 200);
  assert.ok((await segResp.arrayBuffer()).byteLength > 0);

  // 5. Danmaku match with demo fallback
  const dmk = await (
    await fetch(
      `${origin}/api/danmaku/match?animeId=400602&titleCn=${encodeURIComponent(detail.titleCn)}&episode=1&demo=1`,
      { headers: { 'X-Animer-Token': token } }
    )
  ).json();
  assert.ok(Array.isArray(dmk.comments) && dmk.comments.length > 0);

  // 6. Save watch progress heartbeats -> verify /api/stats -> clear API cache -> stats still retains tags/studios!
  for (const pos of [40, 100, 160]) {
    const pRes = await fetch(`${origin}/api/history/progress`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        anime_id: '400602',
        episode_number: 1,
        anime_title_cn: detail.titleCn,
        source_id: 'animer-builtin-demo',
        source_name: 'Animer 内置演示源',
        position_sec: pos,
        duration_sec: 1440,
      }),
    });
    assert.equal(pRes.status, 200);
  }

  const statsBefore = await (
    await fetch(`${origin}/api/stats?range=30d`, { headers: { 'X-Animer-Token': token } })
  ).json();
  assert.equal(statsBefore.summary.totalWatchedSec, 160);
  assert.ok(statsBefore.topTags.some((x) => x.tag === '奇幻'));
  assert.ok(statsBefore.topStudios.some((x) => x.studio === 'MADHOUSE'));

  await fetch(`${origin}/api/cache/clear`, { method: 'POST', headers: authHeaders, body: '{}' });
  const statsAfter = await (
    await fetch(`${origin}/api/stats?range=30d`, { headers: { 'X-Animer-Token': token } })
  ).json();
  assert.ok(statsAfter.topTags.some((x) => x.tag === '奇幻'), 'Persistent tags must survive cache clear');
  assert.ok(statsAfter.topStudios.some((x) => x.studio === 'MADHOUSE'), 'Persistent studios must survive cache clear');

  // 7. iCloud backup -> restore on second clean instance -> verify favorites, progress, subject_meta & diagnostics
  const backup = await (await fetch(`${origin}/api/icloud/backup`, { method: 'POST', headers: authHeaders })).json();
  assert.equal(backup.ok, true);

  const appB = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: dataB,
    userSourcesDir: path.join(dataB, 'sources'),
    icloudBackupDir: cloudDir,
  });
  const { origin: originB } = await appB.start();
  t.after(async () => appB.stop());

  const restoreB = await (
    await fetch(`${originB}/api/icloud/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Animer-Token': appB.apiToken },
      body: JSON.stringify({ mode: 'merge' }),
    })
  ).json();
  assert.equal(restoreB.ok, true);

  const statsB = await (
    await fetch(`${originB}/api/stats?range=30d`, { headers: { 'X-Animer-Token': appB.apiToken } })
  ).json();
  assert.equal(statsB.summary.totalWatchedSec, 160);
  assert.ok(statsB.topTags.some((x) => x.tag === '奇幻'));
  assert.ok(statsB.topStudios.some((x) => x.studio === 'MADHOUSE'));

  const diagB = await (
    await fetch(`${originB}/api/diagnostics`, { headers: { 'X-Animer-Token': appB.apiToken } })
  ).json();
  assert.ok(diagB.apiCache && typeof diagB.apiCache.totalRows === 'number');
});
