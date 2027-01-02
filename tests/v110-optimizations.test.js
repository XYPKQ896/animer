import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStore } from '../src/db/store.js';
import { createAppServer } from '../src/server.js';
import { createExternalPlayerService, queryMpvIpcProperties } from '../src/services/externalPlayer.js';
import { createStatsService } from '../src/services/stats.js';

function makeShortSockPath(prefix = 'animer-t') {
  const baseDir = process.platform !== 'win32' && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  return path.join(baseDir, `${prefix}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.sock`);
}

async function waitUntil(predicate, timeoutMs = 4000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
}

test('v1.10.0 Swift offscreen media sniffer SSRF & side-effect hardening contract', () => {
  const swiftSrc = fs.readFileSync(path.resolve(process.cwd(), 'macos', 'AnimerApp.swift'), 'utf8');

  for (const token of [
    'enum SnifferUrlGuard',
    'isPrivateIpv4Octets',
    'isPrivateIpv6Bytes',
    'isBlockedHostname',
    'isSafeUrlSync',
    'resolvesToPrivateIp',
    'getaddrinfo',
    'inet_aton',
    'inet_pton',
    'class SnifferWebViewDelegate',
    'decidePolicyFor navigationAction',
    'decidePolicyFor navigationResponse',
    'shouldPerformDownload',
    'canShowMIMEType',
    'javaScriptCanOpenWindowsAutomatically = false',
    'runJavaScriptAlertPanelWithMessage',
    'runJavaScriptConfirmPanelWithMessage',
    'runJavaScriptTextInputPanelWithPrompt',
    'runOpenPanelWith',
    'requestMediaCapturePermissionFor',
    'pauseAllMediaPlayback',
    'closeAllMediaPresentations',
    'removeAllUserScripts',
    'removeScriptMessageHandler(forName: "animerSniffHit")',
    'loadHTMLString("", baseURL: nil)',
  ]) {
    assert.ok(swiftSrc.includes(token), `AnimerApp.swift missing sniffer hardening token: ${token}`);
  }
});

test('v1.10.0 queryMpvIpcProperties handles mpv JSON IPC, async events, and property unavailable', async (t) => {
  const sockPath = makeShortSockPath('animer-ipc-u');
  let mode = 'normal';

  const srv = net.createServer((conn) => {
    // Emit unsolicited async mpv event before answering requests
    conn.write(`${JSON.stringify({ event: 'playback-restart' })}\n`);
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line);
          const prop = msg.command?.[1];
          if (mode === 'unavailable') {
            conn.write(`${JSON.stringify({ error: 'property unavailable', request_id: msg.request_id })}\n`);
          } else if (prop === 'time-pos') {
            conn.write(`${JSON.stringify({ data: 245.5, error: 'success', request_id: msg.request_id })}\n`);
          } else if (prop === 'duration') {
            conn.write(`${JSON.stringify({ data: 1440.0, error: 'success', request_id: msg.request_id })}\n`);
          }
        }
        nl = buf.indexOf('\n');
      }
    });
  });

  await new Promise((resolve) => srv.listen(sockPath, resolve));
  t.after(async () => {
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(sockPath, { force: true });
  });

  const okRes = await queryMpvIpcProperties(sockPath, ['time-pos', 'duration'], 1500);
  assert.equal(okRes.connected, true);
  assert.equal(okRes.values['time-pos'], 245.5);
  assert.equal(okRes.values.duration, 1440.0);

  mode = 'unavailable';
  const unavailRes = await queryMpvIpcProperties(sockPath, ['time-pos', 'duration'], 1500);
  assert.equal(unavailRes.connected, true);
  assert.equal(unavailRes.values['time-pos'], undefined);
  assert.equal(unavailRes.errors['time-pos'], 'property unavailable');

  const missingRes = await queryMpvIpcProperties(`${sockPath}.missing`, ['time-pos'], 500);
  assert.equal(missingRes.connected, false);
});

test('v1.10.0 External player (mpv & iina-cli) bidirectional IPC progress sync, Bangumi push, stats, and socket cleanup', async (t) => {
  if (process.platform === 'win32') return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-ext-ipc-'));
  const sockDir = fs.mkdtempSync(path.join(fs.existsSync('/tmp') ? '/tmp' : os.tmpdir(), 'an-sock-'));
  const store = createStore({
    dbPath: path.join(tmpDir, 'animer.db'),
    jsonFallbackPath: path.join(tmpDir, 'animer.json'),
  });
  const statsService = createStatsService({ dataDir: tmpDir }, store);

  const pushedEpisodes = [];
  const pushedFavorites = [];
  const backupReasons = [];
  const fakeBangumiSync = {
    maybeAutoPushEpisode(animeId, epNum) {
      pushedEpisodes.push({ animeId, epNum });
    },
    maybeAutoPushFavorite(animeId, status) {
      pushedFavorites.push({ animeId, status });
    },
  };
  const fakeICloudSync = {
    scheduleAutoBackup(reason) {
      backupReasons.push(reason);
    },
  };

  // Mock mpv executable: binds --input-ipc-server=<sock>, serves advancing time-pos (120 -> 180 -> 1260 / 1440), then exits
  const fakeMpvBin = path.join(tmpDir, 'fake-mpv.mjs');
  fs.writeFileSync(
    fakeMpvBin,
    `#!${process.execPath}
import fs from 'node:fs';
import net from 'node:net';

const ipcArg = process.argv.find((a) => a.startsWith('--input-ipc-server='));
if (!ipcArg) process.exit(2);
const sockPath = ipcArg.slice('--input-ipc-server='.length);
try { fs.rmSync(sockPath, { force: true }); } catch {}

const positions = [120, 180, 1260];
let pollCount = 0;

const srv = net.createServer((conn) => {
  const pos = positions[Math.min(pollCount, positions.length - 1)];
  pollCount++;
  let buf = '';
  conn.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line);
        const prop = msg.command?.[1];
        const data = prop === 'time-pos' ? pos : 1440;
        conn.write(JSON.stringify({ data, error: 'success', request_id: msg.request_id }) + '\\n');
      }
      nl = buf.indexOf('\\n');
    }
  });
  if (pollCount >= positions.length) {
    setTimeout(() => {
      srv.close(() => process.exit(0));
    }, 120);
  }
});

srv.listen(sockPath);
setTimeout(() => process.exit(0), 6000);
`,
    { mode: 0o755 }
  );

  // Mock iina-cli executable: spawns detached socket server and exits immediately (simulating handoff to IINA.app)
  const iinaHelperScript = path.join(tmpDir, 'fake-iina-daemon.mjs');
  fs.writeFileSync(
    iinaHelperScript,
    `import fs from 'node:fs';
import net from 'node:net';
const sockPath = process.argv[2];
try { fs.rmSync(sockPath, { force: true }); } catch {}
let hits = 0;
const srv = net.createServer((conn) => {
  hits++;
  let buf = '';
  conn.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line);
        const prop = msg.command?.[1];
        const data = prop === 'time-pos' ? 320.5 : 1420;
        conn.write(JSON.stringify({ data, error: 'success', request_id: msg.request_id }) + '\\n');
      }
      nl = buf.indexOf('\\n');
    }
  });
  if (hits >= 2) {
    setTimeout(() => srv.close(() => process.exit(0)), 80);
  }
});
srv.listen(sockPath);
setTimeout(() => process.exit(0), 6000);
`,
    'utf8'
  );

  const fakeIinaBin = path.join(tmpDir, 'fake-iina-cli.mjs');
  fs.writeFileSync(
    fakeIinaBin,
    `#!${process.execPath}
import { spawn } from 'node:child_process';
const ipcArg = process.argv.find((a) => a.startsWith('--mpv-input-ipc-server='));
if (!ipcArg) process.exit(2);
const sockPath = ipcArg.slice('--mpv-input-ipc-server='.length);
const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(iinaHelperScript)}, sockPath], {
  detached: true,
  stdio: 'ignore',
});
child.unref();
process.exit(0);
`,
    { mode: 0o755 }
  );

  store.updateSettings({
    mpvPath: fakeMpvBin,
    iinaPath: fakeIinaBin,
    autoTrackFavorites: true,
  });

  // Seed a 'plan' favorite to verify auto-promotion to 'watching'
  store.upsertFavorite({
    anime_id: '400602',
    title: 'Sousou no Frieren',
    title_cn: '葬送的芙莉莲',
    total_eps: 28,
    status: 'plan',
  });

  const extSvc = createExternalPlayerService(
    store,
    {
      dataDir: tmpDir,
      ipcSocketDir: sockDir,
      externalPlayerPollIntervalMs: 90,
      externalPlayerStartupTimeoutMs: 2500,
    },
    {
      bangumiSyncService: fakeBangumiSync,
      icloudSyncService: fakeICloudSync,
    }
  );

  t.after(() => {
    extSvc.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(sockDir, { recursive: true, force: true });
  });

  // 1. Verify buildLaunchSpec attaches IPC args cleanly while keeping playUrl last
  const specMpv = extSvc.buildLaunchSpec({
    player: 'mpv',
    proxyUrl: 'http://127.0.0.1:4820/api/proxy/stream/tok/playlist.m3u8',
    ipcSocketPath: '/tmp/test-mpv.sock',
  });
  assert.equal(specMpv.ok, true);
  assert.ok(specMpv.args.includes('--input-ipc-server=/tmp/test-mpv.sock'));
  assert.equal(specMpv.args.at(-1), 'http://127.0.0.1:4820/api/proxy/stream/tok/playlist.m3u8');

  const specIina = extSvc.buildLaunchSpec({
    player: 'iina',
    proxyUrl: 'http://127.0.0.1:4820/api/proxy/stream/tok/playlist.m3u8',
    ipcSocketPath: '/tmp/test-iina.sock',
  });
  assert.equal(specIina.ok, true);
  assert.ok(specIina.args.includes('--mpv-input-ipc-server=/tmp/test-iina.sock'));
  assert.equal(specIina.args.at(-1), 'http://127.0.0.1:4820/api/proxy/stream/tok/playlist.m3u8');

  // 2. End-to-end mpv launch -> polls 120 -> 180 -> 1260/1440 (87.5%), updates watch_history + stats + Bangumi + cleans socket
  const launchRes = extSvc.launch({
    player: 'mpv',
    proxyUrl: 'http://127.0.0.1:4820/api/proxy/stream/tok/playlist.m3u8',
    title: '葬送的芙莉莲 EP01',
    startSec: 100,
    tracking: {
      animeId: '400602',
      episodeNumber: 1,
      episodeTitle: '第 1 话',
      animeTitle: 'Sousou no Frieren',
      animeTitleCn: '葬送的芙莉莲',
      sourceId: 'animer-builtin-demo',
      sourceName: '演示源',
      totalEpisodes: 28,
    },
  });
  assert.equal(launchRes.ok, true);
  assert.equal(launchRes.ipcSync, true);
  assert.ok(launchRes.ipcSocketPath);

  const mpvFinished = await waitUntil(() => extSvc.getActiveSessions().length === 0, 5000);
  assert.equal(mpvFinished, true, 'mpv IPC session should clean up automatically after player exits');
  assert.equal(fs.existsSync(launchRes.ipcSocketPath), false, 'temporary mpv IPC socket file must be removed');

  const ep1 = store.getEpisodeProgress('400602', 1);
  assert.ok(ep1, 'watch_history must record mpv progress');
  assert.equal(ep1.position_sec, 1260);
  assert.equal(ep1.duration_sec, 1440);

  // Completion (>=85%) triggers Bangumi auto-push exactly once
  assert.equal(pushedEpisodes.length, 1);
  assert.deepEqual(pushedEpisodes[0], { animeId: '400602', epNum: 1 });
  assert.ok(backupReasons.includes('external-progress-updated'));

  // Favorite auto-promoted from 'plan' -> 'watching'
  assert.equal(store.getFavorite('400602')?.status, 'watching');
  assert.ok(pushedFavorites.some((x) => x.animeId === '400602' && x.status === 'watching'));

  // Watch Stats reflects watch_activity accumulated from external player polls
  const stats = await statsService.getWatchStats({ range: 'all', enrichMeta: false });
  assert.ok(stats.summary.totalWatchedSec >= 60, `Expected watch stats >=60s, got ${stats.summary.totalWatchedSec}`);

  // 3. End-to-end iina-cli handoff: CLI exits immediately while IINA.app socket stays alive, syncs progress, then cleans up
  const iinaRes = extSvc.launch({
    player: 'iina',
    proxyUrl: 'http://127.0.0.1:4820/api/proxy/stream/tok/playlist.m3u8',
    title: '葬送的芙莉莲 EP02',
    startSec: 10,
    tracking: {
      animeId: '400602',
      episodeNumber: 2,
      episodeTitle: '第 2 话',
      animeTitle: 'Sousou no Frieren',
      animeTitleCn: '葬送的芙莉莲',
    },
  });
  assert.equal(iinaRes.ok, true);
  assert.equal(iinaRes.ipcSync, true);

  const iinaSynced = await waitUntil(() => (store.getEpisodeProgress('400602', 2)?.position_sec || 0) >= 320, 4000);
  assert.equal(iinaSynced, true, 'iina-cli handoff must keep polling IPC socket after CLI wrapper exits');

  const iinaCleaned = await waitUntil(() => extSvc.getActiveSessions().length === 0, 4000);
  assert.equal(iinaCleaned, true, 'IINA IPC session should stop and clean up after socket closes');
  assert.equal(fs.existsSync(iinaRes.ipcSocketPath), false, 'temporary IINA IPC socket file must be removed');
});

test('v1.10.0 Zero-build static typecheck (jsconfig + JSDoc + CI) & REST session endpoint contract', async (t) => {
  const rootDir = process.cwd();
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined, 'package.json must keep zero runtime dependencies');
  assert.equal(pkg.scripts?.typecheck, 'node scripts/typecheck.mjs');

  const jsconfig = JSON.parse(fs.readFileSync(path.join(rootDir, 'jsconfig.json'), 'utf8'));
  assert.equal(jsconfig.compilerOptions?.allowJs, true);
  assert.equal(jsconfig.compilerOptions?.checkJs, true);
  assert.equal(jsconfig.compilerOptions?.noEmit, true);
  for (const target of [
    'src/types/**/*.d.ts',
    'src/db/store.js',
    'src/services/proxy.js',
    'src/services/externalPlayer.js',
    'src/services/updater.js',
    'src/routes/mediaRoutes.js',
    'src/routes/sourceRoutes.js',
    'src/routes/userDataRoutes.js',
  ]) {
    assert.ok(jsconfig.include.includes(target), `jsconfig.json must include ${target}`);
  }

  assert.ok(fs.existsSync(path.join(rootDir, 'scripts', 'typecheck.mjs')));
  const dts = fs.readFileSync(path.join(rootDir, 'src', 'types', 'animer.d.ts'), 'utf8');
  for (const iface of [
    'interface AnimerConfig',
    'interface AnimerStore',
    'interface ProxyService',
    'interface ExternalPlayerService',
    'interface UpdaterService',
    'interface AppCodeSignInfo',
  ]) {
    assert.ok(dts.includes(iface), `src/types/animer.d.ts missing ${iface}`);
  }

  const workflow = fs.readFileSync(path.join(rootDir, '.github', 'workflows', 'release-macos.yml'), 'utf8');
  assert.ok(workflow.includes('npm run typecheck'), 'CI workflow must run npm run typecheck');

  // Verify GET /api/external-players/sessions endpoint works with token auth
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-v110-api-'));
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(tmpDir, 'data'),
    userSourcesDir: path.join(tmpDir, 'sources'),
  });
  const { origin } = await app.start();
  t.after(async () => {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const resp = await fetch(`${origin}/api/external-players/sessions`, {
    headers: { 'X-Animer-Token': app.apiToken },
  });
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.ok(Array.isArray(body.sessions));
  assert.equal(body.sessions.length, 0);
});
