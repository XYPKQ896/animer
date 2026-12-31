import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../src/server.js';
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

test('Community rule engines & batch importer verification', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-community-test-'));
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

  // Mock community anime sites (Kazumi XPath HTML, Kazumi API Level 9 JSON, Kazumi index.json repo, MacCMS XML)
  const mockSite = await startMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');

    // 1. Kazumi XPath HTML site
    if (u.pathname === '/kz-xpath/search') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <html><body>
          <div class="wrapper">
            <div class="search-list">
              <div class="card">
                <a href="/kz-xpath/anime/101"><img data-original="/cover/101.jpg" /></a>
                <div class="meta"><span>葬送的芙莉莲</span></div>
              </div>
              <div class="card">
                <a href="/kz-xpath/anime/102"><img src="/cover/102.jpg" /></a>
                <div class="meta"><span>迷宫饭</span></div>
              </div>
            </div>
          </div>
        </body></html>
      `);
      return;
    }

    if (u.pathname === '/kz-xpath/anime/101') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <html><body>
          <div class="roads">
            <ul class="road-list">
              <li><a href="/kz-xpath/play/101-1-1">第01话</a></li>
              <li><a href="/kz-xpath/play/101-1-2">第02话</a></li>
            </ul>
            <ul class="road-list">
              <li><a href="/kz-xpath/play/101-2-1">BD第01话</a></li>
            </ul>
          </div>
        </body></html>
      `);
      return;
    }

    if (u.pathname === '/kz-xpath/play/101-1-1') {
      // Simulate MacCMS player_aaaa with encrypt=2 (base64 + encodeURIComponent)
      const encoded = Buffer.from(encodeURIComponent('https://cdn.kazumi.test/frieren/ep01.m3u8')).toString('base64');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<script>var player_aaaa={"encrypt":2,"url":"${encoded}"};</script>`);
      return;
    }

    // 2. Kazumi API Level 9 JSON site + iframe hop play page
    if (u.pathname === '/kz-api/videos/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            videos: [{ id: 'vid_999', name: '孤独摇滚！', slug: 'bocchi-slug' }],
          },
        })
      );
      return;
    }

    if (u.pathname === '/kz-api/videos/vid_999') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            id: 'vid_999',
            slug: 'bocchi-slug',
            playSources: [
              {
                name: '线路A',
                episodes: [
                  { name: '第1集', url: 'protected' },
                  { name: '第2集', url: 'protected' },
                ],
              },
            ],
          },
        })
      );
      return;
    }

    if (u.pathname === '/kz-api/video/bocchi-slug/play') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<iframe src="/kz-api/embed-player?s=${u.searchParams.get('source')}&e=${u.searchParams.get('episode')}"></iframe>`);
      return;
    }

    if (u.pathname === '/kz-api/embed-player') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<script>const cfg = { videoUrl: "https://cdn.kazumi.test/bocchi/ep02.m3u8?token=ok" };</script>`);
      return;
    }

    // 3. Kazumi Rules Repo index.json + sibling JSON files
    if (u.pathname === '/repo/index.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          { name: 'RepoAnimeA', version: '1.2', useNativePlayer: true },
        ])
      );
      return;
    }

    if (u.pathname === '/repo/RepoAnimeA.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          api: '5',
          type: 'anime',
          name: 'RepoAnimeA',
          version: '1.2',
          baseURL: `${mockSite.origin}/`,
          searchURL: `${mockSite.origin}/kz-xpath/search?wd=@keyword`,
          searchList: "//div[@class='card']",
          searchName: '//div/span/text()',
          searchResult: '//a',
          chapterRoads: "//ul[@class='road-list']",
          chapterResult: '//li/a',
        })
      );
      return;
    }

    // 4. MacCMS XML VOD API (TVBox type 0)
    if (u.pathname === '/xml-vod/at/xml/') {
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(`<?xml version="1.0" encoding="utf-8"?>
        <rss version="5.1"><list>
          <video>
            <id>505</id>
            <name><![CDATA[药屋少女的呢喃]]></name>
            <pic>https://img.test/505.jpg</pic>
            <note>全24话</note>
            <year>2023</year>
            <dl>
              <dd flag="普通线路"><![CDATA[第01集$https://cdn.xml.test/1.mp4]]></dd>
              <dd flag="极速M3U8"><![CDATA[第01集$https://cdn.xml.test/1.m3u8#第02集$https://cdn.xml.test/2.m3u8]]></dd>
            </dl>
          </video>
        </list></rss>
      `);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });

  t.after(() => mockSite.close());

  await t.test('1. Kazumi Base64 share string import, XPath search/detail, encrypt=2 sniff & disable demo', async () => {
    const kazumiXpathRule = {
      api: '5',
      type: 'anime',
      name: '测试KazumiXPath',
      version: '1.4',
      muliSources: true,
      useWebview: true,
      useNativePlayer: true,
      baseURL: `${mockSite.origin}/`,
      searchURL: `${mockSite.origin}/kz-xpath/search?wd=@keyword`,
      searchList: "//div[@class='search-list']/div[@class='card']",
      searchName: '//div/span/text()',
      searchResult: '//a',
      chapterRoads: "//div[@class='roads']/ul",
      chapterResult: '//li/a',
      referer: `${mockSite.origin}/`,
    };
    const b64Share = Buffer.from(JSON.stringify(kazumiXpathRule), 'utf8').toString('base64');

    const prevRes = await (
      await fetch(`${origin}/api/sources/import/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rawText: b64Share }),
      })
    ).json();

    assert.equal(prevRes.detectedFormat, 'Kazumi 单条规则');
    assert.equal(prevRes.items.length, 1);
    assert.equal(prevRes.items[0].formatBadge, 'Kazumi XPath');

    const commitRes = await (
      await fetch(`${origin}/api/sources/import/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: prevRes.items, disableBuiltinDemo: true }),
      })
    ).json();

    assert.equal(commitRes.importedCount, 1);
    assert.equal(commitRes.disabledBuiltinDemo, true);
    const demoSrc = commitRes.sources.find((s) => s.id === 'animer-builtin-demo');
    assert.equal(demoSrc.enabled, false);

    const srcId = commitRes.imported[0].id;
    const searchRes = await (await fetch(`${origin}/api/sources/${srcId}/search?q=芙莉莲`)).json();
    assert.equal(searchRes.items.length, 2);
    assert.equal(searchRes.items[0].title, '葬送的芙莉莲');

    const detRes = await (
      await fetch(`${origin}/api/sources/${srcId}/detail?id=${encodeURIComponent(searchRes.items[0].id)}`)
    ).json();
    assert.equal(detRes.routes.length, 2);
    assert.equal(detRes.routes[0].episodes.length, 2);

    const streamRes = await (
      await fetch(`${origin}/api/sources/${srcId}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeUrl: detRes.routes[0].episodes[0].url }),
      })
    ).json();
    assert.equal(streamRes.rawUrl, 'https://cdn.kazumi.test/frieren/ep01.m3u8');
    assert.equal(streamRes.type, 'hls');
    assert.ok(streamRes.proxyPath.includes('/api/proxy/stream/'));
  });

  await t.test('2. Kazumi API Level 9 rule (JSONPath + variables + episodePage + iframe hop sniff)', async () => {
    const kazumiApiRule = {
      api: '9',
      type: 'anime',
      name: '测试KazumiAPI',
      version: '1.0',
      baseURL: `${mockSite.origin}/`,
      searchMode: 'api',
      chapterMode: 'api',
      searchApiConfig: {
        request: { method: 'GET', url: `${mockSite.origin}/kz-api/videos/search`, query: { q: '@keyword' } },
        listPath: '$.data.videos[*]',
        namePath: '$.name',
        sourcePath: '$.id',
      },
      chapterApiConfig: {
        request: { method: 'GET', url: `${mockSite.origin}/kz-api/videos/@source` },
        format: 'nested',
        roadsPath: '$.data.playSources[*]',
        roadNamePath: '$.name',
        episodesPath: '$.episodes[*]',
        episodeNamePath: '$.name',
        episodeUrlPath: '',
        variables: { slug: '$.data.slug' },
        episodePage: {
          url: `${mockSite.origin}/kz-api/video/@slug/play`,
          query: { source: '@roadIndex', episode: '@episodeIndex' },
        },
      },
    };

    const prevRes = await (
      await fetch(`${origin}/api/sources/import/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rawText: JSON.stringify(kazumiApiRule) }),
      })
    ).json();
    assert.equal(prevRes.items[0].formatBadge, 'Kazumi API');

    const commitRes = await (
      await fetch(`${origin}/api/sources/import/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: prevRes.items, disableBuiltinDemo: false }),
      })
    ).json();

    const srcId = commitRes.imported[0].id;
    const searchRes = await (await fetch(`${origin}/api/sources/${srcId}/search?q=孤独摇滚`)).json();
    assert.equal(searchRes.items[0].id, 'vid_999');

    const detRes = await (await fetch(`${origin}/api/sources/${srcId}/detail?id=vid_999`)).json();
    assert.equal(detRes.routes[0].name, '线路A');
    assert.equal(detRes.routes[0].episodes[1].url, `${mockSite.origin}/kz-api/video/bocchi-slug/play?source=0&episode=1`);

    const streamRes = await (
      await fetch(`${origin}/api/sources/${srcId}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeUrl: detRes.routes[0].episodes[1].url }),
      })
    ).json();
    assert.equal(streamRes.rawUrl, 'https://cdn.kazumi.test/bocchi/ep02.m3u8?token=ok');
    assert.equal(streamRes.type, 'hls');
  });

  await t.test('3. Kazumi rules repository index.json subscription URL auto-fetches sibling rules', async () => {
    const prevRes = await (
      await fetch(`${origin}/api/sources/import/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscriptionUrl: `${mockSite.origin}/repo/index.json` }),
      })
    ).json();

    assert.equal(prevRes.detectedFormat, 'Kazumi 规则仓库索引 (index.json)');
    assert.equal(prevRes.items.length, 1);
    assert.equal(prevRes.items[0].name, 'RepoAnimeA');
  });

  await t.test('4. TVBox / ZyPlayer JSON with comments + MacCMS XML (type 0) parsing & JAR skipping', async () => {
    const tvboxWithComments = `
    {
      // TVBox community subscription with mixed site types
      "sites": [
        { "key": "jar_spider", "name": "JAR爬虫", "type": 3, "api": "csp_Bili" },
        { "key": "xml_anime", "name": "XML动漫源", "type": 0, "api": "${mockSite.origin}/xml-vod/at/xml/" },
      ]
    }`;

    const prevRes = await (
      await fetch(`${origin}/api/sources/import/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rawText: tvboxWithComments }),
      })
    ).json();

    assert.equal(prevRes.detectedFormat, 'TVBox / MacCMS 订阅');
    assert.equal(prevRes.items.length, 1);
    assert.equal(prevRes.items[0].formatBadge, 'MacCMS XML');
    assert.equal(prevRes.skipped.length, 1);

    const commitRes = await (
      await fetch(`${origin}/api/sources/import/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: prevRes.items, disableBuiltinDemo: false }),
      })
    ).json();

    const srcId = commitRes.imported[0].id;
    const searchRes = await (await fetch(`${origin}/api/sources/${srcId}/search?q=药屋`)).json();
    assert.equal(searchRes.items.length, 1);
    assert.equal(searchRes.items[0].title, '药屋少女的呢喃');
    // Prefer M3U8 route sorted first!
    assert.equal(searchRes.items[0].routes[0].name, '极速M3U8');
    assert.equal(searchRes.items[0].routes[0].episodes.length, 2);
  });
});
