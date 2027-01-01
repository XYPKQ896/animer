import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../src/server.js';
import { assertSafeUrlSync, fetchSafeUpstream, isBlockedHostname, isPrivateIp } from '../src/utils/ssrf.js';

function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function createFakeZip(zipPath, version = '9.9.9') {
  const py = `
import json, sys, zipfile
zip_path, ver = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("animer/package.json", json.dumps({"name": "animer", "version": ver}))
    zf.writestr("animer/src/server.js", "// v" + ver)
    zf.writestr("animer/public/index.html", "<!doctype html><title>Animer</title>")
`;
  execFileSync('python3', ['-c', py, zipPath, version]);
  return fs.readFileSync(zipPath);
}

test('Security hardening: API token, same-origin CORS, Host guard, SSRF, secret redaction & updater SHA-256', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-sec-test-'));
  // 100% default-hardened server (allowPrivateUpstream is FALSE by default!)
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(tmpDir, 'data'),
    userSourcesDir: path.join(tmpDir, 'user-sources'),
  });
  const { origin, port } = await app.start();

  t.after(async () => {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. Protected API endpoints require X-Animer-Token, while /api/health & index.html token injection work securely', async () => {
    // Public health check works without token
    const health = await fetch(`${origin}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('access-control-allow-origin'), null);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');

    // index.html injects per-session meta token and security headers (CSP with worker-src blob:)
    const htmlResp = await fetch(`${origin}/`);
    assert.equal(htmlResp.status, 200);
    assert.equal(htmlResp.headers.get('cache-control'), 'no-store');
    assert.equal(htmlResp.headers.get('x-frame-options'), 'DENY');
    assert.equal(htmlResp.headers.get('x-content-type-options'), 'nosniff');
    const csp = htmlResp.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("worker-src 'self' blob:"), 'CSP should allow hls.js blob Web Workers');
    assert.ok(csp.includes("frame-ancestors 'none'"));
    const htmlText = await htmlResp.text();
    const metaMatch = /<meta name="animer-token" content="([a-f0-9]+)"\s*\/>/i.exec(htmlText);
    assert.ok(metaMatch, 'index.html should contain animer-token meta tag');
    assert.equal(metaMatch[1], app.apiToken);

    // Every sensitive / mutating endpoint rejects missing or wrong token with 401
    const protectedCalls = [
      ['/api/settings', { method: 'GET' }],
      ['/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
      ['/api/sources/custom', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
      ['/api/external-players/launch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
      ['/api/update/upload', { method: 'POST', body: 'abc' }],
      ['/api/update/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
      ['/api/data/export', { method: 'GET' }],
      ['/api/favorites', { method: 'GET' }],
    ];
    for (const [ep, opts] of protectedCalls) {
      const noTok = await fetch(`${origin}${ep}`, opts);
      assert.equal(noTok.status, 401, `Missing token on ${opts.method} ${ep} must return 401`);
      const badTok = await fetch(`${origin}${ep}`, {
        ...opts,
        headers: { ...(opts.headers || {}), 'X-Animer-Token': 'wrong-token-value' },
      });
      assert.equal(badTok.status, 401, `Wrong token on ${opts.method} ${ep} must return 401`);
    }

    // Valid token succeeds
    const authed = await fetch(`${origin}/api/settings`, {
      headers: { 'X-Animer-Token': app.apiToken },
    });
    assert.equal(authed.status, 200);
  });

  await t.test('2. Cross-origin requests & Sec-Fetch-Site: cross-site are rejected with 403 and zero CORS wildcard', async () => {
    for (const method of ['GET', 'POST', 'OPTIONS']) {
      const res = await fetch(`${origin}/api/settings`, {
        method,
        headers: {
          Origin: 'https://evil.example',
          'X-Animer-Token': app.apiToken,
        },
      });
      assert.equal(res.status, 403, `Cross-origin ${method} must be blocked with 403`);
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    }

    const crossSite = await fetch(`${origin}/api/settings`, {
      headers: {
        'Sec-Fetch-Site': 'cross-site',
        'X-Animer-Token': app.apiToken,
      },
    });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.headers.get('access-control-allow-origin'), null);

    // Same-origin local request echoes exact local Origin + Vary: Origin
    const sameOrigin = await fetch(`${origin}/api/settings`, {
      headers: {
        Origin: origin,
        'X-Animer-Token': app.apiToken,
      },
    });
    assert.equal(sameOrigin.status, 200);
    assert.equal(sameOrigin.headers.get('access-control-allow-origin'), origin);
    assert.equal(sameOrigin.headers.get('vary'), 'Origin');
  });

  await t.test('3. DNS rebinding non-local Host header is rejected with 403', async () => {
    const res = await rawHttpRequest({
      port,
      method: 'GET',
      reqPath: '/api/health',
      headers: { Host: `evil.rebind.example:${port}` },
    });
    assert.equal(res.status, 403);
    assert.match(res.text, /invalid Host header/i);
  });

  await t.test('4. SSRF guard blocks loopback, private LAN, cloud metadata, IPv6-mapped & non-HTTP while keeping built-in demo working', async () => {
    // Unit checks on IP & hostname classifier
    for (const ip of [
      '127.0.0.1',
      '127.0.1.5',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      'fc00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
    ]) {
      assert.equal(isPrivateIp(ip), true, `Expected ${ip} to be classified as private/reserved`);
    }
    assert.equal(isPrivateIp('8.8.8.8'), false);
    assert.equal(isPrivateIp('1.1.1.1'), false);
    assert.equal(isBlockedHostname('localhost'), true);
    assert.equal(isBlockedHostname('metadata.google.internal'), true);
    assert.equal(isBlockedHostname('foo.local'), true);
    assert.equal(isBlockedHostname('api.bgm.tv'), false);

    // Non-HTTP rejected with 400; encoded/literal private rejected with 403
    assert.throws(() => assertSafeUrlSync('file:///etc/passwd'), (e) => e.statusCode === 400);
    for (const badUrl of [
      'http://127.0.0.1:4820/api/health',
      'http://0x7f000001/secret',
      'http://localhost:8080/',
      'http://[::1]:8080/',
      'http://169.254.169.254/latest/meta-data/',
      'http://192.168.1.1/admin',
      'http://10.0.0.1/internal',
      'http://172.16.0.5/internal',
      'http://100.64.0.1/internal',
    ]) {
      assert.throws(() => assertSafeUrlSync(badUrl), (e) => e.statusCode === 403, `Should block ${badUrl}`);
    }

    // End-to-end HTTP SSRF checks on /api/proxy/register, /api/proxy/image, /api/sources/import/preview
    const regBad = await fetch(`${origin}/api/proxy/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Animer-Token': app.apiToken },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }),
    });
    assert.equal(regBad.status, 403);

    const imgBad = await fetch(`${origin}/api/proxy/image?url=${encodeURIComponent('http://127.0.0.1:1/secret.png')}`);
    assert.equal(imgBad.status, 403);

    const subBad = await fetch(`${origin}/api/sources/import/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Animer-Token': app.apiToken },
      body: JSON.stringify({ subscriptionUrl: 'http://192.168.1.1/rules.json' }),
    });
    assert.equal(subBad.status, 403);

    // Built-in demo upstream on Animer's OWN origin (/demo-upstream/) still resolves & streams cleanly!
    const demoResolve = await fetch(`${origin}/api/sources/animer-builtin-demo/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Animer-Token': app.apiToken },
      body: JSON.stringify({ episodeUrl: `${origin}/demo-upstream/protected-hls/master.m3u8?ep=1` }),
    });
    assert.equal(demoResolve.status, 200);
    const demoData = await demoResolve.json();
    const demoPlaylist = await fetch(`${origin}${demoData.proxyPath}`);
    assert.equal(demoPlaylist.status, 200);
    assert.equal(demoPlaylist.headers.get('access-control-allow-origin'), '*');
    assert.ok((await demoPlaylist.text()).includes('#EXTM3U'));
  });

  await t.test('5. Backup export redacts sensitive tokens and re-importing preserves existing local secrets', async () => {
    await fetch(`${origin}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Animer-Token': app.apiToken },
      body: JSON.stringify({
        bangumiToken: 'super-secret-bgm-token',
        dandanplayAppSecret: 'super-secret-dandan-key',
        skipOpSeconds: 92,
      }),
    });

    const exported = await (
      await fetch(`${origin}/api/data/export`, { headers: { 'X-Animer-Token': app.apiToken } })
    ).json();
    assert.equal(exported.secretsRedacted, true);
    assert.equal(exported.settings.bangumiToken, '');
    assert.equal(exported.settings.dandanplayAppSecret, '');
    assert.equal(exported.settings.skipOpSeconds, 92);

    // Importing redacted backup must NOT erase existing local secrets
    const imp = await fetch(`${origin}/api/data/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Animer-Token': app.apiToken },
      body: JSON.stringify(exported),
    });
    assert.equal(imp.status, 200);

    const after = await (
      await fetch(`${origin}/api/settings`, { headers: { 'X-Animer-Token': app.apiToken } })
    ).json();
    assert.equal(after.settings.bangumiToken, 'super-secret-bgm-token');
    assert.equal(after.settings.dandanplayAppSecret, 'super-secret-dandan-key');
  });

  await t.test('6. External player rejects non-HTTP playUrl and non-executable custom binary paths', () => {
    const nonExecFile = path.join(tmpDir, 'not-executable.txt');
    fs.writeFileSync(nonExecFile, 'hello', { mode: 0o644 });
    app.store.updateSettings({ mpvPath: nonExecFile });

    // Non-executable custom path is ignored cleanly
    const detected = app.externalPlayerService.detectPlayers(true);
    assert.notEqual(detected.players.mpv.cliPath, nonExecFile);

    // Valid executable but invalid / argument-injection URL must be rejected
    const fakeBin = path.join(tmpDir, 'fake-mpv-sec');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    app.store.updateSettings({ mpvPath: fakeBin });

    assert.throws(
      () =>
        app.externalPlayerService.buildLaunchSpec({
          player: 'mpv',
          proxyUrl: 'file:///etc/passwd',
          title: 'Bad URL',
        }),
      /http\/https/i
    );
    assert.throws(
      () =>
        app.externalPlayerService.buildLaunchSpec({
          player: 'mpv',
          proxyUrl: '--script=/tmp/evil.lua',
          title: 'Flag Injection',
        }),
      /http\/https/i
    );
  });

  await t.test('7. Updater auto-extracts SHA-256 from GitHub Releases latest.json / digest and writes safe elevated-swap.sh', async () => {
    const zipPath = path.join(tmpDir, 'Animer-9.9.9-arm64.app.zip');
    const zipBytes = createFakeZip(zipPath, '9.9.9');
    const goodSha = crypto.createHash('sha256').update(zipBytes).digest('hex');

    const fakeBundle = path.join(tmpDir, 'Animer.app');
    fs.mkdirSync(path.join(fakeBundle, 'Contents', 'MacOS'), { recursive: true });
    fs.mkdirSync(path.join(fakeBundle, 'Contents', 'Resources', 'app'), { recursive: true });
    fs.writeFileSync(path.join(fakeBundle, 'Contents', 'MacOS', 'Animer'), '#!/bin/sh\n', { mode: 0o755 });

    const mockGh = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/repos/XYPKQ896/animer/releases/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v9.9.9',
            name: 'v9.9.9',
            body: 'Security release',
            published_at: '2026-12-31T00:00:00Z',
            html_url: 'https://github.com/XYPKQ896/animer/releases/tag/v9.9.9',
            assets: [
              {
                name: 'Animer-9.9.9-arm64.app.zip',
                size: zipBytes.length,
                browser_download_url: `http://127.0.0.1:${mockGh.address().port}/dl/Animer-9.9.9-arm64.app.zip`,
              },
              {
                name: 'latest.json',
                size: 200,
                browser_download_url: `http://127.0.0.1:${mockGh.address().port}/dl/latest.json`,
              },
            ],
          })
        );
        return;
      }
      if (u.pathname === '/dl/latest.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '9.9.9',
            assetName: 'Animer-9.9.9-arm64.app.zip',
            sha256: goodSha,
          })
        );
        return;
      }
      if (u.pathname === '/dl/Animer-9.9.9-arm64.app.zip') {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zipBytes.length });
        res.end(zipBytes);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) => mockGh.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => mockGh.close(resolve)));

    const subTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-sec-upd-'));
    const updApp = await createAppServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(subTmp, 'data'),
      userSourcesDir: path.join(subTmp, 'sources'),
      appBundlePath: fakeBundle,
      githubApiBase: `http://127.0.0.1:${mockGh.address().port}`,
      allowPrivateUpstream: true,
    });
    const { origin: updOrigin } = await updApp.start();
    t.after(async () => {
      await updApp.stop();
      fs.rmSync(subTmp, { recursive: true, force: true });
    });

    // Check against mocked GitHub Releases -> automatically resolves sha256 from sibling latest.json asset!
    const chk = await (
      await fetch(`${updOrigin}/api/update/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Animer-Token': updApp.apiToken },
        body: JSON.stringify({ repo: 'XYPKQ896/animer' }),
      })
    ).json();
    assert.equal(chk.status, 'available');
    assert.equal(chk.latest.source, 'github-releases');
    assert.equal(chk.latest.sha256, goodSha);

    // Download & stage -> verifies sha256 cleanly and marks stagedSha256Verified = true
    const dl = await (
      await fetch(`${updOrigin}/api/update/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Animer-Token': updApp.apiToken },
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(dl.status, 'ready');
    assert.equal(dl.stagedSha256Verified, true);

    // Dry-run apply -> uses separate elevated-swap.sh + safe osascript argv (no inline path interpolation)
    const dry = await (
      await fetch(`${updOrigin}/api/update/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Animer-Token': updApp.apiToken },
        body: JSON.stringify({ dryRun: true }),
      })
    ).json();
    assert.equal(dry.ok, true);
    assert.ok(dry.elevatedHelperPath && fs.existsSync(dry.elevatedHelperPath));
    const scriptText = fs.readFileSync(dry.helperPath, 'utf8');
    assert.ok(scriptText.includes('on run argv'), 'osascript should pass script path via argv');
    assert.ok(!scriptText.includes('do shell script \\"rm -rf'), 'osascript must not interpolate shell paths');
  });

  await t.test('8. Source manager SSRF guard (including redirect-to-private block) & .source.mjs safe mode', async () => {
    const authHeaders = { 'Content-Type': 'application/json', 'X-Animer-Token': app.apiToken };

    // A. Malicious MacCMS rule targeting local loopback API is blocked by SSRF guard
    const saveEvilMac = await fetch(`${origin}/api/sources/custom`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        fileName: 'evil-loopback.source.json',
        content: JSON.stringify({
          id: 'evil-loopback',
          name: 'Evil Loopback Probe',
          type: 'maccms',
          apiUrl: `${origin}/api/health`,
        }),
      }),
    });
    assert.equal(saveEvilMac.status, 200);
    const evilSearch = await fetch(`${origin}/api/sources/evil-loopback/search?q=test`, {
      headers: { 'X-Animer-Token': app.apiToken },
    });
    assert.equal(evilSearch.status, 403);

    // B. Malicious Kazumi rule targeting cloud metadata IP is blocked by SSRF guard
    const saveEvilKz = await fetch(`${origin}/api/sources/custom`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        fileName: 'evil-meta.source.json',
        content: JSON.stringify({
          id: 'evil-meta',
          name: 'Evil Metadata Probe',
          type: 'kazumi',
          kazumi: {
            name: 'Evil Metadata Probe',
            baseURL: 'http://169.254.169.254/',
            searchURL: 'http://169.254.169.254/latest/meta-data/?q=@keyword',
            searchList: '//div',
            searchName: '//a/text()',
            searchResult: '//a',
            chapterRoads: '//ul',
            chapterResult: '//a',
          },
        }),
      }),
    });
    assert.equal(saveEvilKz.status, 200);
    const evilKzSearch = await fetch(`${origin}/api/sources/evil-meta/search?q=test`, {
      headers: { 'X-Animer-Token': app.apiToken },
    });
    assert.equal(evilKzSearch.status, 403);

    // C. Built-in demo healthCheck (hitting allowed /demo-upstream/) still succeeds under hardened SSRF!
    const demoHealth = await (
      await fetch(`${origin}/api/sources/animer-builtin-demo/health`, {
        method: 'POST',
        headers: { 'X-Animer-Token': app.apiToken },
      })
    ).json();
    assert.equal(demoHealth.ok, true);

    // D. fetchSafeUpstream blocks 302 redirect from an allowed prefix to a blocked loopback API endpoint!
    const redirectSrv = http.createServer((req, res) => {
      if (req.url === '/allowed-entry') {
        res.writeHead(302, { Location: `${origin}/api/health` });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise((resolve) => redirectSrv.listen(0, '127.0.0.1', resolve));
    const redOrigin = `http://127.0.0.1:${redirectSrv.address().port}`;
    try {
      await assert.rejects(
        () =>
          fetchSafeUpstream(`${redOrigin}/allowed-entry`, {}, 4000, {
            allowPrivate: false,
            allowedLocalPrefixes: [`${redOrigin}/allowed-entry`],
          }),
        (err) => err && err.statusCode === 403
      );
    } finally {
      await new Promise((resolve) => redirectSrv.close(resolve));
    }

    // E. .source.mjs safe mode: blocked by default (403 on save; skipped & reported on reload)
    const sampleScript = `
      export const manifest = { id: 'sec-test-script', name: '安全测试脚本源' };
      export async function search() { return []; }
    `;
    const blockedSave = await fetch(`${origin}/api/sources/custom`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ fileName: 'sec-test.source.mjs', content: sampleScript, confirmScriptRisk: true }),
    });
    assert.equal(blockedSave.status, 403);

    // Dropping a .source.mjs directly on disk does NOT execute it while allowScriptPlugins=false
    const droppedPath = path.join(tmpDir, 'user-sources', 'dropped-script.source.mjs');
    fs.writeFileSync(
      droppedPath,
      'export const manifest = { id: "dropped-script", name: "Dropped" };\nexport async function search() { return []; }\n',
      'utf8'
    );
    const reloadBlocked = await (
      await fetch(`${origin}/api/sources/reload`, { method: 'POST', headers: { 'X-Animer-Token': app.apiToken } })
    ).json();
    assert.equal(reloadBlocked.allowScriptPlugins, false);
    assert.ok(reloadBlocked.blockedScripts.some((b) => b.fileName === 'dropped-script.source.mjs'));
    assert.ok(!reloadBlocked.sources.some((s) => s.id === 'dropped-script'));

    // Enabling allowScriptPlugins via PATCH /api/settings immediately reloads and activates dropped-script
    const enableScripts = await fetch(`${origin}/api/settings`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ allowScriptPlugins: true }),
    });
    assert.equal(enableScripts.status, 200);
    const listAfterEnable = await (
      await fetch(`${origin}/api/sources`, { headers: { 'X-Animer-Token': app.apiToken } })
    ).json();
    assert.equal(listAfterEnable.allowScriptPlugins, true);
    assert.equal(listAfterEnable.blockedScripts.length, 0);
    assert.ok(listAfterEnable.sources.some((s) => s.id === 'dropped-script'));

    // Even when enabled, saving .source.mjs without confirmScriptRisk: true returns 400
    const noConfirm = await fetch(`${origin}/api/sources/custom`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ fileName: 'sec-test.source.mjs', content: sampleScript }),
    });
    assert.equal(noConfirm.status, 400);

    // With explicit confirmScriptRisk: true, saving succeeds
    const withConfirm = await fetch(`${origin}/api/sources/custom`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ fileName: 'sec-test.source.mjs', content: sampleScript, confirmScriptRisk: true }),
    });
    assert.equal(withConfirm.status, 200);
    const withConfirmJson = await withConfirm.json();
    assert.ok(withConfirmJson.sources.some((s) => s.id === 'sec-test-script'));
  });
});
