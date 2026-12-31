import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../src/server.js';
import { compareSemver } from '../src/services/updater.js';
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

function createFakeUpdateZip(zipPath, newVersion = '1.4.0') {
  const py = `
import json, sys, zipfile
zip_path, ver = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("animer/package.json", json.dumps({"name": "animer", "version": ver}))
    zf.writestr("animer/src/server.js", "// updated server v" + ver + "\\n")
    zf.writestr("animer/public/index.html", "<!doctype html><title>Animer " + ver + "</title>")
    zf.writestr("animer/sources/builtin-demo.source.mjs", "export const manifest = { id: 'demo', name: 'Demo' };")
    zf.writestr("animer/assets/demo/marker.txt", "ok")
`;
  execFileSync('python3', ['-c', py, zipPath, newVersion]);
  return fs.readFileSync(zipPath);
}

test('In-app self-updater verification', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-updater-test-'));

  // Create a realistic fake installed macOS Animer.app bundle with bundled bin/node & AppIcon.icns
  const fakeBundle = path.join(tmpDir, 'Animer.app');
  fs.mkdirSync(path.join(fakeBundle, 'Contents', 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(fakeBundle, 'Contents', 'Resources', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(fakeBundle, 'Contents', 'Resources', 'app', 'src'), { recursive: true });
  fs.writeFileSync(path.join(fakeBundle, 'Contents', 'MacOS', 'Animer'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(fakeBundle, 'Contents', 'Resources', 'bin', 'node'), 'fake-node-bin');
  fs.writeFileSync(path.join(fakeBundle, 'Contents', 'Resources', 'AppIcon.icns'), 'fake-icns');
  fs.writeFileSync(
    path.join(fakeBundle, 'Contents', 'Info.plist'),
    `<plist><dict><key>CFBundleShortVersionString</key><string>1.3.0</string><key>CFBundleVersion</key><string>1.3.0</string></dict></plist>`
  );

  const zipFile = path.join(tmpDir, 'animer-9.9.0.zip');
  const zipBytes = createFakeUpdateZip(zipFile, '9.9.0');
  const zipSha = crypto.createHash('sha256').update(zipBytes).digest('hex');

  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(tmpDir, 'data'),
    userSourcesDir: path.join(tmpDir, 'user-sources'),
    appBundlePath: fakeBundle,
    parentPid: 999999,
    allowPrivateUpstream: true,
  });
  const { origin } = await app.start();
  attachTestAuth(t, app, origin);

  const mockReleaseServer = await startMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/latest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '9.9.0',
          notes: '新增更流畅的自动更新体验',
          publishedAt: '2026-12-26T00:00:00Z',
          assetName: 'Animer-9.9.0-arm64.zip',
          size: zipBytes.length,
          sha256: zipSha,
          appZipUrl: `${mockReleaseServer.origin}/releases/Animer-9.9.0-arm64.zip`,
        })
      );
      return;
    }
    if (u.pathname === '/releases/Animer-9.9.0-arm64.zip') {
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': zipBytes.length,
      });
      res.end(zipBytes);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  t.after(async () => {
    await app.stop();
    await mockReleaseServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. Semver comparison handles major/minor/patch/prerelease accurately', () => {
    assert.equal(compareSemver('1.4.0', '1.3.0'), 1);
    assert.equal(compareSemver('v1.3.10', '1.3.2'), 1);
    assert.equal(compareSemver('1.3.0', 'v1.3.0'), 0);
    assert.equal(compareSemver('1.4.0-beta.1', '1.4.0'), -1);
    assert.equal(compareSemver('1.2.9', '1.3.0'), -1);
  });

  await t.test('2. Check custom latest.json manifest, download, verify SHA-256, stage Animer.app, and generate atomic swap script', async () => {
    const checkResp = await fetch(`${origin}/api/update/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifestUrl: `${mockReleaseServer.origin}/latest.json` }),
    });
    assert.equal(checkResp.status, 200);
    const checkData = await checkResp.json();
    assert.equal(checkData.status, 'available');
    assert.equal(checkData.installMode, 'macos-app');
    assert.equal(checkData.latest.version, '9.9.0');
    assert.equal(checkData.latest.hasUpdate, true);

    // Reject tampered SHA-256 checksum
    const badDl = await fetch(`${origin}/api/update/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        downloadUrl: `${mockReleaseServer.origin}/releases/Animer-9.9.0-arm64.zip`,
        expectedSha256: '0000000000000000000000000000000000000000000000000000000000000000',
      }),
    });
    assert.equal(badDl.status, 500);

    // Valid download + staging into full Animer.app preserving bundled bin/node & AppIcon.icns
    const okDl = await fetch(`${origin}/api/update/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(okDl.status, 200);
    const dlData = await okDl.json();
    assert.equal(dlData.status, 'ready');
    assert.equal(dlData.stagedReady, true);
    assert.equal(dlData.stagedVersion, '9.9.0');

    // Dry-run apply verifies atomic rollback-safe swap script and staged bundle integrity
    const applyRes = await (
      await fetch(`${origin}/api/update/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      })
    ).json();

    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.mode, 'macos-app');
    assert.equal(applyRes.target, fakeBundle);
    const scriptText = fs.readFileSync(applyRes.helperPath, 'utf8');
    const elevatedText = fs.readFileSync(applyRes.elevatedHelperPath, 'utf8');
    assert.ok(elevatedText.includes('mv "$TARGET" "$BACKUP"'));
    assert.ok(elevatedText.includes('mv "$STAGED" "$TARGET"'));
    assert.ok(scriptText.includes('open -n "$TARGET"'));

    // Verify staged Animer.app updated version & preserved bundled Node + Icon
    const stagedMatch = /STAGED='([^']+)'/.exec(elevatedText);
    assert.ok(stagedMatch);
    const stagedAppDir = stagedMatch[1];
    assert.equal(fs.readFileSync(path.join(stagedAppDir, 'Contents', 'Resources', 'bin', 'node'), 'utf8'), 'fake-node-bin');
    assert.equal(fs.readFileSync(path.join(stagedAppDir, 'Contents', 'Resources', 'AppIcon.icns'), 'utf8'), 'fake-icns');
    assert.ok(fs.readFileSync(path.join(stagedAppDir, 'Contents', 'Info.plist'), 'utf8').includes('<string>9.9.0</string>'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(stagedAppDir, 'Contents', 'Resources', 'app', 'package.json'), 'utf8')).version, '9.9.0');
  });

  await t.test('3. Direct local .zip upload stages cleanly via POST /api/update/upload', async () => {
    const upZipPath = path.join(tmpDir, 'animer-macos-v9.9.1.zip');
    const upBytes = createFakeUpdateZip(upZipPath, '9.9.1');

    const resp = await fetch(`${origin}/api/update/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent('animer-macos-v9.9.1.zip'),
      },
      body: upBytes,
    });
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.status, 'ready');
    assert.equal(data.stagedReady, true);
    assert.equal(data.stagedVersion, '9.9.1');
  });
});
