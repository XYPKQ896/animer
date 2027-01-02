import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../src/server.js';
import { compareSemver, selectBestUpdatePackage } from '../src/services/updater.js';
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

  await t.test('4. selectBestUpdatePackage picks delta on matching Swift SHA, full on Swift change, and x64 on Intel', () => {
    const swiftSha = 'a'.repeat(64);
    const otherSwiftSha = 'b'.repeat(64);
    const manifest = {
      version: '9.9.5',
      swiftSha256: swiftSha,
      assetName: 'Animer-9.9.5-arm64.app.zip',
      appZipUrl: 'https://github.com/XYPKQ896/animer/releases/download/v9.9.5/Animer-9.9.5-arm64.app.zip',
      size: 42_000_000,
      sha256: '1'.repeat(64),
      x64AssetName: 'Animer-9.9.5-x64.app.zip',
      x64AppZipUrl: 'https://github.com/XYPKQ896/animer/releases/download/v9.9.5/Animer-9.9.5-x64.app.zip',
      x64Size: 44_000_000,
      x64Sha256: '2'.repeat(64),
      deltaAssetName: 'Animer-9.9.5-delta.zip',
      deltaUrl: 'https://github.com/XYPKQ896/animer/releases/download/v9.9.5/Animer-9.9.5-delta.zip',
      deltaSize: 650_000,
      deltaSha256: '3'.repeat(64),
    };

    // Matching Swift shell hash -> selects ~650 KB delta package
    const deltaPick = selectBestUpdatePackage({
      manifest,
      localSwiftSha: swiftSha,
      arch: 'arm64',
      installMode: 'macos-app',
    });
    assert.equal(deltaPick.updateKind, 'delta');
    assert.equal(deltaPick.assetName, 'Animer-9.9.5-delta.zip');
    assert.equal(deltaPick.fullAssetName, 'Animer-9.9.5-arm64.app.zip');

    // Changed Swift shell hash -> falls back to full architecture-matched package
    const swiftChangedPick = selectBestUpdatePackage({
      manifest,
      localSwiftSha: otherSwiftSha,
      arch: 'arm64',
      installMode: 'macos-app',
    });
    assert.equal(swiftChangedPick.updateKind, 'full');
    assert.equal(swiftChangedPick.assetName, 'Animer-9.9.5-arm64.app.zip');

    // Intel x64 with changed Swift hash -> picks x64 full package
    const x64Pick = selectBestUpdatePackage({
      manifest,
      localSwiftSha: otherSwiftSha,
      arch: 'x64',
      installMode: 'macos-app',
    });
    assert.equal(x64Pick.updateKind, 'full');
    assert.equal(x64Pick.assetName, 'Animer-9.9.5-x64.app.zip');
    assert.equal(x64Pick.sha256, '2'.repeat(64));

    // Portable mode always eligible for delta
    const portablePick = selectBestUpdatePackage({
      manifest,
      localSwiftSha: '',
      arch: 'x64',
      installMode: 'portable-dir',
    });
    assert.equal(portablePick.updateKind, 'delta');
    assert.equal(portablePick.assetName, 'Animer-9.9.5-delta.zip');
  });

  await t.test('5. End-to-end delta hot-update staging preserves .swift-sha256 and supports preferFull override', async () => {
    const swiftSha = 'c'.repeat(64);
    fs.writeFileSync(path.join(fakeBundle, 'Contents', 'Resources', 'app', '.swift-sha256'), `${swiftSha}\n`, 'utf8');

    const deltaZipPath = path.join(tmpDir, 'Animer-9.9.8-delta.zip');
    const deltaBytes = createFakeUpdateZip(deltaZipPath, '9.9.8');
    const deltaSha = crypto.createHash('sha256').update(deltaBytes).digest('hex');

    const fullZipPath = path.join(tmpDir, 'Animer-9.9.8-full.zip');
    const fullBytes = createFakeUpdateZip(fullZipPath, '9.9.8');
    const fullSha = crypto.createHash('sha256').update(fullBytes).digest('hex');

    let requestedPaths = [];
    const deltaServer = await startMockServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      requestedPaths.push(u.pathname);
      if (u.pathname === '/latest.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '9.9.8',
            swiftSha256: swiftSha,
            assetName: 'Animer-9.9.8-arm64.app.zip',
            appZipUrl: `${deltaServer.origin}/full.zip`,
            size: fullBytes.length,
            sha256: fullSha,
            deltaAssetName: 'Animer-9.9.8-delta.zip',
            deltaUrl: `${deltaServer.origin}/delta.zip`,
            deltaSize: deltaBytes.length,
            deltaSha256: deltaSha,
          })
        );
        return;
      }
      if (u.pathname === '/delta.zip') {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': deltaBytes.length });
        res.end(deltaBytes);
        return;
      }
      if (u.pathname === '/full.zip') {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': fullBytes.length });
        res.end(fullBytes);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    t.after(async () => {
      await deltaServer.close();
    });

    const checkRes = await (
      await fetch(`${origin}/api/update/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manifestUrl: `${deltaServer.origin}/latest.json` }),
      })
    ).json();
    assert.equal(checkRes.latest.updateKind, 'delta');
    assert.equal(checkRes.latest.assetName, 'Animer-9.9.8-delta.zip');

    // Default download uses delta.zip
    const dlDelta = await (
      await fetch(`${origin}/api/update/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(dlDelta.status, 'ready');
    assert.ok(requestedPaths.includes('/delta.zip'));

    // Dry-run apply verifies .swift-sha256 was copied into staged Animer.app
    const applyRes = await (
      await fetch(`${origin}/api/update/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      })
    ).json();
    const elevatedText = fs.readFileSync(applyRes.elevatedHelperPath, 'utf8');
    const stagedMatch = /STAGED='([^']+)'/.exec(elevatedText);
    assert.ok(stagedMatch);
    assert.equal(
      fs.readFileSync(path.join(stagedMatch[1], 'Contents', 'Resources', 'app', '.swift-sha256'), 'utf8').trim(),
      swiftSha
    );

    // preferFull: true downloads full.zip instead of delta.zip
    requestedPaths = [];
    const dlFull = await (
      await fetch(`${origin}/api/update/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferFull: true }),
      })
    ).json();
    assert.equal(dlFull.status, 'ready');
    assert.ok(requestedPaths.includes('/full.zip'));
    assert.ok(!requestedPaths.includes('/delta.zip'));
  });
});
