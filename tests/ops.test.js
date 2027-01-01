import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../src/server.js';
import { createLogger, redactSecrets } from '../src/utils/logger.js';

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

test('Stability & Ops: rotating persistent logger, bounded disk image cache LRU/TTL, and diagnostics API', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-ops-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  await t.test('1. Rotating file logger writes structured lines, redacts secrets, rotates cleanly, and reads tail', () => {
    const redacted = redactSecrets(
      'bangumiToken=secret123 Authorization: Bearer abcdef1234567890 /api/history/progress?token=deadbeef123456 {"dandanplayAppSecret":"topsecret"}'
    );
    assert.ok(!redacted.includes('secret123'));
    assert.ok(!redacted.includes('abcdef1234567890'));
    assert.ok(!redacted.includes('deadbeef123456'));
    assert.ok(!redacted.includes('topsecret'));

    const logDataDir = path.join(tmpDir, 'logger-unit');
    const logger = createLogger({ dataDir: logDataDir, maxBytes: 420, maxFiles: 2 });

    for (let i = 1; i <= 18; i++) {
      logger.info('unit', `Log event number ${i} with secret bangumiToken=mySecretVal${i}`);
    }

    assert.ok(fs.existsSync(logger.logPath), 'Active animer.log should exist');
    assert.ok(fs.existsSync(`${logger.logPath}.1`), 'Rotated animer.log.1 should exist');
    assert.ok(fs.existsSync(`${logger.logPath}.2`), 'Rotated animer.log.2 should exist');
    assert.ok(!fs.existsSync(`${logger.logPath}.3`), 'Archive count should never exceed maxFiles=2');

    const tail = logger.readTail(3);
    assert.ok(tail.lines.length >= 1 && tail.lines.length <= 3);
    assert.ok(tail.lines.at(-1).includes('Log event number 18'));
    assert.ok(tail.lines.every((l) => !l.includes('mySecretVal')));

    logger.clearLogs();
    assert.ok(!fs.existsSync(logger.logPath));
    assert.ok(!fs.existsSync(`${logger.logPath}.1`));
    assert.ok(!fs.existsSync(`${logger.logPath}.2`));
    assert.deepEqual(logger.readTail(10).lines, []);
  });

  await t.test('2. Disk image cache enforces max item & byte limits (LRU) and prunes TTL-expired files', async () => {
    const imgDataDir = path.join(tmpDir, 'cache-unit');
    const app = await createAppServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: imgDataDir,
      userSourcesDir: path.join(tmpDir, 'cache-sources'),
      allowPrivateUpstream: true,
      imageDiskMaxItems: 3,
      imageDiskMaxBytes: 1800,
      imageDiskTtlMs: 60 * 1000,
    });
    const { origin } = await app.start();

    const payload = Buffer.alloc(350, 0x42);
    const mockImg = await startMockServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': payload.length });
      res.end(payload);
    });

    t.after(async () => {
      await app.stop();
      await mockImg.close();
    });

    // Fetch 5 distinct images with slight mtime separation so LRU order is deterministic
    for (let i = 1; i <= 5; i++) {
      const r = await fetch(`${origin}/api/proxy/image?url=${encodeURIComponent(`${mockImg.origin}/cover-${i}.png`)}`);
      assert.equal(r.status, 200);
      await r.arrayBuffer();
      await new Promise((res) => setTimeout(res, 25));
    }

    // Give async disk writes a moment to flush, then prune
    await new Promise((res) => setTimeout(res, 80));
    const pruned = await app.proxyService.pruneDiskImageCache();
    assert.ok(pruned.diskItems <= 3, `Expected <= 3 disk items after LRU prune, got ${pruned.diskItems}`);
    assert.ok(pruned.diskBytes <= 1800, `Expected <= 1800 disk bytes after prune, got ${pruned.diskBytes}`);

    const statsAfterLru = await app.proxyService.getImageCacheStats();
    assert.equal(statsAfterLru.diskItems, pruned.diskItems);
    assert.equal(statsAfterLru.maxDiskItems, 3);

    // Backdate one remaining entry past TTL and verify prune deletes both .bin and .json
    const cacheDir = path.join(imgDataDir, 'image-cache');
    const bins = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.bin'));
    assert.ok(bins.length >= 1);
    const targetStem = bins[0].slice(0, -4);
    const oldTime = new Date(Date.now() - 120 * 1000);
    fs.utimesSync(path.join(cacheDir, `${targetStem}.bin`), oldTime, oldTime);
    fs.utimesSync(path.join(cacheDir, `${targetStem}.json`), oldTime, oldTime);

    const afterTtl = await app.proxyService.pruneDiskImageCache();
    assert.equal(afterTtl.diskItems, bins.length - 1);
    assert.ok(!fs.existsSync(path.join(cacheDir, `${targetStem}.bin`)));
    assert.ok(!fs.existsSync(path.join(cacheDir, `${targetStem}.json`)));
  });

  await t.test('3. Diagnostics API requires X-Animer-Token, returns logs + cache stats, and clears logs cleanly', async () => {
    const diagDir = path.join(tmpDir, 'diag-unit');
    const app = await createAppServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: diagDir,
      userSourcesDir: path.join(tmpDir, 'diag-sources'),
    });
    const { origin } = await app.start();
    t.after(async () => app.stop());

    // Unauthenticated call is blocked with 401
    const unauth = await fetch(`${origin}/api/diagnostics`);
    assert.equal(unauth.status, 401);

    // Authenticated call returns structured diagnostics + startup log line
    const diagResp = await fetch(`${origin}/api/diagnostics?lines=50`, {
      headers: { 'X-Animer-Token': app.apiToken },
    });
    assert.equal(diagResp.status, 200);
    const diag = await diagResp.json();
    assert.equal(typeof diag.uptimeSec, 'number');
    assert.ok(diag.memoryRssMb > 0);
    assert.ok(diag.logPath.endsWith(path.join('logs', 'animer.log')));
    assert.ok(Array.isArray(diag.recentLogs) && diag.recentLogs.length >= 1);
    assert.ok(diag.recentLogs.some((l) => l.includes('listening on')));
    assert.equal(diag.imageCache.maxDiskItems, 600);
    assert.equal(diag.imageCache.maxDiskBytes, 120 * 1024 * 1024);

    // Clear logs endpoint resets log file
    const clr = await fetch(`${origin}/api/diagnostics/clear-logs`, {
      method: 'POST',
      headers: { 'X-Animer-Token': app.apiToken },
    });
    assert.equal(clr.status, 200);
    const afterClr = await (
      await fetch(`${origin}/api/diagnostics?lines=50`, {
        headers: { 'X-Animer-Token': app.apiToken },
      })
    ).json();
    assert.equal(afterClr.recentLogs.length, 1);
    assert.ok(afterClr.recentLogs[0].includes('Log files cleared'));
    assert.ok(diag.apiCache && typeof diag.apiCache.totalRows === 'number');
  });

  await t.test('4. SQLite api_cache expired-row auto-pruning, maxRows cap, getCacheStats & PRAGMA optimize', async () => {
    const cacheDir = path.join(tmpDir, 'sqlite-cache-prune');
    const app = await createAppServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: cacheDir,
      userSourcesDir: path.join(tmpDir, 'sqlite-cache-sources'),
    });
    const { origin } = await app.start();
    t.after(async () => app.stop());

    // Seed 3 expired entries and 6 fresh entries
    for (let i = 1; i <= 3; i++) {
      app.store.setCache(`expired:key:${i}`, { i }, -10_000);
    }
    for (let i = 1; i <= 6; i++) {
      app.store.setCache(`fresh:key:${i}`, { i, pad: 'x'.repeat(64) }, 600_000);
    }

    const beforeStats = app.store.getCacheStats();
    assert.equal(beforeStats.totalRows, 9);
    assert.equal(beforeStats.expiredRows, 3);
    assert.ok(beforeStats.approxBytes > 0);

    // Prune expired (graceMs: 0) and enforce maxRows: 4
    const pruned = app.store.pruneExpiredCache({ graceMs: 0, maxRows: 4 });
    assert.equal(pruned.deletedExpired, 3);
    assert.equal(pruned.deletedOverflow, 2);
    assert.equal(pruned.remaining, 4);

    // PRAGMA optimize runs cleanly without throwing
    app.store.optimize();

    // Diagnostics API exposes live apiCache stats
    const diag = await (
      await fetch(`${origin}/api/diagnostics`, { headers: { 'X-Animer-Token': app.apiToken } })
    ).json();
    assert.equal(diag.apiCache.totalRows, 4);
    assert.equal(diag.apiCache.expiredRows, 0);
  });
});
