import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJsonFallbackStore, toLocalDateKey } from '../src/db/store.js';
import { createAppServer } from '../src/server.js';
import {
  classifyViewerPersona,
  computeStreaks,
  extractStudiosFromInfobox,
  filterMeaningfulTags,
} from '../src/services/stats.js';

function createMockKeychainDeps() {
  const vault = new Map(); // `${service}::${account}` -> string
  const calls = [];

  const execFileSync = (bin, args, opts = {}) => {
    calls.push({ bin, args: [...args], input: opts.input || '' });
    assert.equal(bin, '/usr/bin/security');

    if (args[0] === '-i') {
      const line = String(opts.input || '').trim();
      const m = /^add-generic-password\s+-U\s+-s\s+(\S+)\s+-a\s+(\S+)\s+-l\s+"[^"]+"\s+-X\s+([0-9a-fA-F]+)$/.exec(line);
      assert.ok(m, `Unexpected security -i command: ${line}`);
      const [, svc, acc, hex] = m;
      vault.set(`${svc}::${acc}`, Buffer.from(hex, 'hex').toString('utf8'));
      return '';
    }

    if (args[0] === 'find-generic-password') {
      const svc = args[args.indexOf('-s') + 1];
      const acc = args[args.indexOf('-a') + 1];
      const key = `${svc}::${acc}`;
      if (!vault.has(key)) {
        const err = new Error('The specified item could not be found in the keychain.');
        err.status = 44;
        err.stderr = 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.';
        throw err;
      }
      return `${vault.get(key)}\n`;
    }

    if (args[0] === 'delete-generic-password') {
      const svc = args[args.indexOf('-s') + 1];
      const acc = args[args.indexOf('-a') + 1];
      const key = `${svc}::${acc}`;
      if (!vault.has(key)) {
        const err = new Error('not found');
        err.status = 44;
        err.stderr = 'The specified item could not be found in the keychain.';
        throw err;
      }
      vault.delete(key);
      return '';
    }

    throw new Error(`Unsupported mock security command: ${args.join(' ')}`);
  };

  return {
    vault,
    calls,
    deps: {
      execFileSync,
      platform: 'darwin',
      securityBinExists: true,
    },
  };
}

test('Stats pure helpers: streaks, tag filtering, studio extraction & persona', () => {
  assert.equal(toLocalDateKey(new Date(2026, 0, 5, 14, 30).getTime()), '2026-01-05');

  const streak = computeStreaks(
    ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-06', '2026-01-07'],
    '2026-01-08'
  );
  assert.equal(streak.longestStreak, 3);
  assert.equal(streak.currentStreak, 2); // yesterday 01-07 keeps streak alive
  assert.equal(streak.activeDays, 5);

  const tags = filterMeaningfulTags(['TV', '日本', '2024', '2024年10月', '奇幻', '冒险', '漫改', '治愈', '奇幻']);
  assert.deepEqual(tags, ['奇幻', '冒险', '治愈']);

  const studios = extractStudiosFromInfobox([
    { key: '导演', value: '斋藤圭一郎' },
    { key: '动画制作', value: 'WIT STUDIO × CloverWorks（合作）' },
  ]);
  assert.deepEqual(studios, ['WIT STUDIO', 'CloverWorks']);

  const nightHours = new Array(24).fill(0);
  nightHours[23] = 3600;
  nightHours[1] = 2400;
  const nightPersona = classifyViewerPersona({ hourSeconds: nightHours, totalHours: 1.7 });
  assert.equal(nightPersona.badge, 'NIGHT OWL');

  const emptyPersona = classifyViewerPersona({ hourSeconds: new Array(24).fill(0), totalHours: 0 });
  assert.equal(emptyPersona.badge, 'NEW JOURNEY');
});

test('Watch activity delta clamping, retroactive history merge, /api/stats & JsonFallback parity', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-stats-test-'));
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpDir,
    userSourcesDir: path.join(tmpDir, 'sources'),
  });
  const { origin } = await app.start();
  t.after(async () => {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const headers = { 'Content-Type': 'application/json', 'X-Animer-Token': app.apiToken };

  // Seed favorites + cached Bangumi subject metadata
  await fetch(`${origin}/api/favorites`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      anime_id: '400602',
      title: '葬送のフリーレン',
      title_cn: '葬送的芙莉莲',
      score: 8.9,
      total_eps: 28,
      status: 'completed',
    }),
  });
  await fetch(`${origin}/api/favorites`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      anime_id: '328609',
      title: 'ぼっち・ざ・ろっく！',
      title_cn: '孤独摇滚！',
      score: 8.6,
      total_eps: 12,
      status: 'watching',
    }),
  });

  app.store.setCache(
    'bgm:subject:v2:400602',
    {
      id: '400602',
      titleCn: '葬送的芙莉莲',
      tags: ['TV', '日本', '奇幻', '冒险', '治愈'],
      infobox: [{ key: '动画制作', value: 'MADHOUSE' }],
    },
    60_000
  );
  app.store.setCache(
    'bgm:subject:v2:328609',
    {
      id: '328609',
      titleCn: '孤独摇滚！',
      tags: ['TV', '音乐', '喜剧', '日常'],
      infobox: [{ key: '动画制作', value: 'CloverWorks' }],
    },
    60_000
  );

  // Normal forward heartbeats increment watch_activity; huge seek (>120s) & backward seek do NOT inflate
  app.store.upsertProgress({
    anime_id: '400602',
    episode_number: 1,
    anime_title_cn: '葬送的芙莉莲',
    source_name: '测试源A',
    position_sec: 30,
    duration_sec: 1440,
  });
  app.store.upsertProgress({
    anime_id: '400602',
    episode_number: 1,
    position_sec: 90, // +60s normal playback
    duration_sec: 1440,
  });
  app.store.upsertProgress({
    anime_id: '400602',
    episode_number: 1,
    position_sec: 1300, // +1210s big seek -> ignored for delta (0s), marks completed (>=85%)
    duration_sec: 1440,
  });
  app.store.upsertProgress({
    anime_id: '400602',
    episode_number: 1,
    position_sec: 1200, // backward seek -> ignored
    duration_sec: 1440,
  });

  const activityRows = app.store.listWatchActivity();
  assert.equal(activityRows.length, 1);
  assert.equal(activityRows[0].watched_sec, 90); // 30 + 60 = 90s (NOT 1300s!)

  // Legacy watch_history row without watch_activity row -> retroactively included without double counting ep 1
  const twoDaysAgo = Date.now() - 2 * 86400 * 1000;
  app.store.upsertProgress({
    anime_id: '328609',
    episode_number: 2,
    anime_title_cn: '孤独摇滚！',
    source_name: '测试源B',
    position_sec: 600,
    duration_sec: 1440,
    updated_at: twoDaysAgo,
    _skipActivity: true,
    _preserveUpdatedAt: true,
  });

  const res30d = await fetch(`${origin}/api/stats?range=30d`, { headers: { 'X-Animer-Token': app.apiToken } });
  assert.equal(res30d.status, 200);
  const stats = await res30d.json();

  assert.equal(stats.summary.totalWatchedSec, 690); // 90s from activity + 600s retroactive
  assert.equal(stats.summary.totalEpisodesTouched, 2);
  assert.equal(stats.summary.uniqueAnimeWatched, 2);
  assert.equal(stats.summary.totalFavorites, 2);
  assert.equal(stats.summary.statusCounts.completed, 1);
  assert.equal(stats.summary.statusCounts.watching, 1);
  assert.equal(stats.summary.completionRate, 50);
  assert.equal(stats.summary.avgScore, 8.75);
  assert.equal(stats.summary.highestRatedAnime.animeId, '400602');
  assert.ok(stats.heatmap.length >= 364);
  assert.equal(stats.monthlyTrend.length, 12);
  assert.equal(stats.timeOfDay.slots.length, 6);
  assert.ok(stats.topTags.some((x) => x.tag === '奇幻'));
  assert.ok(!stats.topTags.some((x) => x.tag === 'TV'));
  assert.ok(stats.topStudios.some((x) => x.studio === 'MADHOUSE'));
  assert.ok(stats.sourceBreakdown.some((x) => x.sourceName === '测试源A'));
  assert.equal(stats.topAnime.length, 2);

  // Also verify range=all and range=year both return HTTP 200 cleanly (even on Jan 1 boundary!)
  const resAll = await fetch(`${origin}/api/stats?range=all`, { headers: { 'X-Animer-Token': app.apiToken } });
  assert.equal(resAll.status, 200);
  const statsAll = await resAll.json();
  assert.equal(statsAll.summary.totalWatchedSec, 690);

  const resYear = await fetch(`${origin}/api/stats?range=year`, { headers: { 'X-Animer-Token': app.apiToken } });
  assert.equal(resYear.status, 200);
  const statsYear = await resYear.json();
  const sameYear = new Date(twoDaysAgo).getFullYear() === new Date().getFullYear();
  assert.equal(statsYear.summary.totalWatchedSec, sameYear ? 690 : 90);

  // Verify JsonFallbackBackend parity for new store helpers
  const jsonStore = createJsonFallbackStore(path.join(tmpDir, 'fallback.json'));
  jsonStore.upsertProgress({ anime_id: '10', episode_number: 1, position_sec: 45, duration_sec: 1400 });
  jsonStore.upsertProgress({ anime_id: '10', episode_number: 1, position_sec: 105, duration_sec: 1400 });
  assert.equal(jsonStore.listAllHistory().length, 1);
  assert.equal(jsonStore.listWatchActivity().length, 1);
  assert.equal(jsonStore.listWatchActivity()[0].watched_sec, 105);
  jsonStore.setCache('bgm:subject:v2:10', { tags: ['科幻'] }, 1000);
  assert.equal(jsonStore.listCacheEntriesByPrefix('bgm:subject:v2:').length, 1);
  const mergeRes = jsonStore.mergeAll({
    favorites: [{ anime_id: '99', title: 'Test', status: 'watching', updated_at: Date.now() }],
    watch_activity: [{ date_key: '2026-01-01', anime_id: '10', episode_number: 1, watched_sec: 300, hour_bucket: 20, updated_at: Date.now() }],
  });
  assert.equal(mergeRes.favorites, 1);
  assert.equal(mergeRes.watchActivity, 1);
});

test('macOS Keychain service: stdin hex write (no argv leak), SQLite scrub, transparent reads & clean rollback', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-kc-test-'));
  const mockKc = createMockKeychainDeps();
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpDir,
    userSourcesDir: path.join(tmpDir, 'sources'),
    keychainService: 'com.xypkq.animer.test',
    keychainDeps: mockKc.deps,
  });
  const { origin } = await app.start();
  t.after(async () => {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const headers = { 'Content-Type': 'application/json', 'X-Animer-Token': app.apiToken };

  // 1. Store plaintext secrets in SQLite first (default useKeychain = false)
  await fetch(`${origin}/api/settings`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      bangumiToken: 'bgm-secret-xyz-123',
      dandanplayAppSecret: 'dandan-secret-abc-999',
    }),
  });
  assert.equal(app.store.getRawSettings().bangumiToken, 'bgm-secret-xyz-123');
  assert.equal(mockKc.vault.size, 0);

  // 2. Enable Keychain via REST API -> migrates secrets to Keychain & scrubs SQLite plaintext
  const enableRes = await (
    await fetch(`${origin}/api/security/keychain`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: true }),
    })
  ).json();
  assert.equal(enableRes.ok, true);
  assert.equal(enableRes.enabled, true);
  assert.deepEqual(enableRes.sqlitePlaintextKeys, []);
  assert.equal(enableRes.storedKeys.length, 2);

  // Raw SQLite must have ZERO plaintext secrets
  assert.equal(app.store.getRawSettings().bangumiToken, '');
  assert.equal(app.store.getRawSettings().dandanplayAppSecret, '');

  // Verify no argv ever contained plaintext secret
  for (const call of mockKc.calls) {
    assert.ok(!call.args.join(' ').includes('bgm-secret-xyz-123'), 'Secret must never appear in argv');
    assert.ok(!call.args.join(' ').includes('dandan-secret-abc-999'), 'Secret must never appear in argv');
  }

  // Transparent GET /api/settings still serves both secrets, while GET /api/data/export redacts them
  const settingsAfter = await (await fetch(`${origin}/api/settings`, { headers: { 'X-Animer-Token': app.apiToken } })).json();
  assert.equal(settingsAfter.settings.bangumiToken, 'bgm-secret-xyz-123');
  assert.equal(settingsAfter.settings.dandanplayAppSecret, 'dandan-secret-abc-999');

  const exported = await (await fetch(`${origin}/api/data/export`, { headers: { 'X-Animer-Token': app.apiToken } })).json();
  assert.equal(exported.secretsRedacted, true);
  assert.equal(exported.settings.bangumiToken, '');
  assert.equal(exported.settings.dandanplayAppSecret, '');

  // 3. Updating a secret while Keychain is active updates Keychain and leaves SQLite empty
  await fetch(`${origin}/api/settings`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ bangumiToken: 'bgm-rotated-token-456' }),
  });
  assert.equal(app.store.getRawSettings().bangumiToken, '');
  assert.equal(app.store.getSettings().bangumiToken, 'bgm-rotated-token-456');

  // 4. Disabling Keychain restores secrets back into SQLite and removes Keychain entries
  const disableRes = await (
    await fetch(`${origin}/api/security/keychain`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: false }),
    })
  ).json();
  assert.equal(disableRes.enabled, false);
  assert.equal(app.store.getRawSettings().bangumiToken, 'bgm-rotated-token-456');
  assert.equal(app.store.getRawSettings().dandanplayAppSecret, 'dandan-secret-abc-999');
  assert.equal(mockKc.vault.size, 0);
});

test('iCloud Drive sync: atomic backup, secret redaction, snapshot pruning, tamper/traversal guards & cross-device merge', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-icloud-test-'));
  const cloudDir = path.join(tmpRoot, 'iCloudAnimer');
  const macAData = path.join(tmpRoot, 'macA');
  const macBData = path.join(tmpRoot, 'macB');
  fs.mkdirSync(cloudDir, { recursive: true });

  const appA = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: macAData,
    userSourcesDir: path.join(macAData, 'sources'),
    icloudBackupDir: cloudDir,
  });
  const { origin: originA } = await appA.start();
  t.after(async () => {
    await appA.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const headersA = { 'Content-Type': 'application/json', 'X-Animer-Token': appA.apiToken };

  // Seed Mac A with favorites, progress, activity, secret token, and a custom plugin .js
  await fetch(`${originA}/api/settings`, {
    method: 'PATCH',
    headers: headersA,
    body: JSON.stringify({ bangumiToken: 'mac-a-private-token', skipOpSeconds: 95 }),
  });
  await fetch(`${originA}/api/favorites`, {
    method: 'POST',
    headers: headersA,
    body: JSON.stringify({ anime_id: '400602', title: 'Frieren', title_cn: '葬送的芙莉莲', score: 8.9, status: 'watching' }),
  });
  appA.store.upsertProgress({
    anime_id: '400602',
    episode_number: 3,
    anime_title_cn: '葬送的芙莉莲',
    position_sec: 110,
    duration_sec: 1440,
  });
  fs.writeFileSync(
    path.join(macAData, 'sources', 'my-custom-source.js'),
    'export default { id: "my-custom-source", name: "自定义测试源", async search() { return []; }, async getDetail() { return { routes: [] }; }, async resolveStream() { return { url: "" }; } };\n',
    'utf8'
  );

  // Check initial status
  const st0 = await (await fetch(`${originA}/api/icloud/status`, { headers: { 'X-Animer-Token': appA.apiToken } })).json();
  assert.equal(st0.available, true);
  assert.equal(st0.latestBackup, null);

  // Backup 12 times to verify snapshot pruning caps at 10
  let lastBackupRes = null;
  for (let i = 0; i < 12; i++) {
    lastBackupRes = await (
      await fetch(`${originA}/api/icloud/backup`, { method: 'POST', headers: headersA })
    ).json();
    assert.equal(lastBackupRes.ok, true);
  }
  const snaps = fs.readdirSync(path.join(cloudDir, 'snapshots')).filter((f) => f.endsWith('.json'));
  assert.equal(snaps.length, 10, 'Snapshots must be pruned to at most 10');

  // Verify cloud JSON strictly redacts secrets and embeds SHA-256
  const latestRaw = fs.readFileSync(path.join(cloudDir, 'animer-sync-latest.json'), 'utf8');
  assert.ok(!latestRaw.includes('mac-a-private-token'), 'iCloud backup must NEVER contain plaintext secrets');
  const latestJson = JSON.parse(latestRaw);
  assert.ok(latestJson.meta.sha256 && latestJson.meta.sha256.length === 64);
  assert.equal(latestJson.payload.custom_sources.length, 1);
  assert.equal(latestJson.payload.watch_activity.length, 1);

  // Boot Mac B (clean instance with its OWN local secret & local favorite)
  const appB = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: macBData,
    userSourcesDir: path.join(macBData, 'sources'),
    icloudBackupDir: cloudDir,
  });
  const { origin: originB } = await appB.start();
  t.after(async () => {
    await appB.stop();
  });
  const headersB = { 'Content-Type': 'application/json', 'X-Animer-Token': appB.apiToken };

  await fetch(`${originB}/api/settings`, {
    method: 'PATCH',
    headers: headersB,
    body: JSON.stringify({ bangumiToken: 'mac-b-local-secret' }),
  });
  await fetch(`${originB}/api/favorites`, {
    method: 'POST',
    headers: headersB,
    body: JSON.stringify({ anime_id: '328609', title: 'Bocchi', title_cn: '孤独摇滚！', status: 'plan' }),
  });

  // Path traversal snapshotName rejected with 400
  const badTrav = await fetch(`${originB}/api/icloud/restore`, {
    method: 'POST',
    headers: headersB,
    body: JSON.stringify({ snapshotName: '../evil.json', mode: 'merge' }),
  });
  assert.equal(badTrav.status, 400);

  // Smart merge restore on Mac B
  const restoreRes = await (
    await fetch(`${originB}/api/icloud/restore`, {
      method: 'POST',
      headers: headersB,
      body: JSON.stringify({ mode: 'merge' }),
    })
  ).json();
  assert.equal(restoreRes.ok, true);
  assert.equal(restoreRes.restored.favorites, 1);
  assert.equal(restoreRes.restored.watchHistory, 1);
  assert.equal(restoreRes.restored.customSources, 1);

  // Verify Mac B kept its own favorite + secret, gained Mac A's favorite/activity/settings/custom plugin, and saved rollback file
  assert.equal(appB.store.listFavorites('all').length, 2);
  assert.equal(appB.store.getSettings().bangumiToken, 'mac-b-local-secret');
  assert.equal(appB.store.getSettings().skipOpSeconds, 95);
  assert.equal(appB.store.listWatchActivity().length, 1);
  assert.ok(fs.existsSync(path.join(macBData, 'sources', 'my-custom-source.js')));
  assert.ok(fs.existsSync(path.join(macBData, 'pre-restore-backup.json')));

  // Tampering with latest backup fails SHA-256 verification cleanly with 400
  const tampered = JSON.parse(fs.readFileSync(path.join(cloudDir, 'animer-sync-latest.json'), 'utf8'));
  tampered.payload.favorites.push({ anime_id: '666', title: 'Tampered', status: 'watching' });
  fs.writeFileSync(path.join(cloudDir, 'animer-sync-latest.json'), JSON.stringify(tampered), 'utf8');
  const badHash = await fetch(`${originB}/api/icloud/restore`, {
    method: 'POST',
    headers: headersB,
    body: JSON.stringify({ mode: 'merge' }),
  });
  assert.equal(badHash.status, 400);
  const badHashJson = await badHash.json();
  assert.match(badHashJson.error, /SHA-256/i);
});
