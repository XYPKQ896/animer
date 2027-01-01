import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LATEST_FILENAME = 'animer-sync-latest.json';
const SNAPSHOTS_DIRNAME = 'snapshots';
const SNAPSHOT_NAME_RE = /^animer-backup-[0-9A-Za-z_-]+\.json$/;
const MAX_SNAPSHOTS = 10;
const MAX_CUSTOM_SOURCE_BYTES = 512 * 1024;
const MAX_CUSTOM_SOURCES = 50;
const AUTO_BACKUP_DEBOUNCE_MS = 5 * 60 * 1000;
const AUTO_BACKUP_MIN_INTERVAL_MS = 30 * 60 * 1000;
const FORBIDDEN_DIRS = new Set(['/', '/System', '/usr', '/bin', '/sbin', '/etc', '/private', '/var']);
const ALLOWED_CUSTOM_SOURCE_EXTS = ['.source.json', '.json', '.source.mjs', '.js'];

export function isSyncableCustomSourceFile(fileName) {
  const name = String(fileName || '').trim();
  if (!name || path.basename(name) !== name) return false;
  if (name.startsWith('.') || name.startsWith('_') || name.endsWith('.example')) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false;
  const lower = name.toLowerCase();
  return ALLOWED_CUSTOM_SOURCE_EXTS.some((ext) => lower.endsWith(ext));
}

export function isScriptSourceFile(fileName) {
  const lower = String(fileName || '').trim().toLowerCase();
  return lower.endsWith('.source.mjs') || lower.endsWith('.mjs') || lower.endsWith('.js');
}

function formatSnapshotTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(
    date.getMinutes()
  )}${pad(date.getSeconds())}`;
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function atomicWriteJson(filePath, dataObj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const content = JSON.stringify(dataObj, null, 2);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
  return Buffer.byteLength(content, 'utf8');
}

function isPathWritable(targetDir) {
  try {
    if (fs.existsSync(targetDir)) {
      const st = fs.statSync(targetDir);
      if (!st.isDirectory()) return false;
      fs.accessSync(targetDir, fs.constants.R_OK | fs.constants.W_OK);
      return true;
    }
    const parent = path.dirname(targetDir);
    if (!fs.existsSync(parent)) return false;
    const st = fs.statSync(parent);
    if (!st.isDirectory()) return false;
    fs.accessSync(parent, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function readBackupSummary(filePath, fileName) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const meta = parsed?.meta || {};
    const payload = parsed?.payload || parsed || {};
    return {
      fileName,
      filePath,
      sizeBytes: stat.size,
      exportedAt: meta.exportedAt || payload.exportedAt || stat.mtime.toISOString(),
      deviceName: meta.deviceName || '未知设备',
      appVersion: meta.appVersion || '',
      reason: meta.reason || 'manual',
      sha256: meta.sha256 || '',
      counts: meta.counts || {
        favorites: Array.isArray(payload.favorites) ? payload.favorites.length : 0,
        watchHistory: Array.isArray(payload.watch_history) ? payload.watch_history.length : 0,
        watchActivity: Array.isArray(payload.watch_activity) ? payload.watch_activity.length : 0,
        customSources: Array.isArray(payload.custom_sources) ? payload.custom_sources.length : 0,
      },
    };
  } catch {
    return null;
  }
}

function validateCustomSyncDir(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s.includes('\0')) {
    const err = new Error('同步目录路径包含非法字符');
    err.statusCode = 400;
    throw err;
  }
  const expanded = s.startsWith('~/') ? path.join(os.homedir(), s.slice(2)) : s;
  if (!path.isAbsolute(expanded)) {
    const err = new Error('自定义同步目录必须为绝对路径（如 /Users/... 或 ~/...）');
    err.statusCode = 400;
    throw err;
  }
  const resolved = path.resolve(expanded);
  if (FORBIDDEN_DIRS.has(resolved)) {
    const err = new Error('不能将系统核心目录设置为同步目录');
    err.statusCode = 400;
    throw err;
  }
  return resolved;
}

export function createICloudSyncService(config, store, sourceManager = null, logger = null) {
  let autoBackupTimer = null;
  let lastAutoBackupTs = 0;

  function getDefaultICloudRoot() {
    return path.join(os.homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
  }

  function resolveSyncTarget() {
    const settings = store.getSettings();
    const overrideDir = String(config?.icloudBackupDir || '').trim();
    if (overrideDir) {
      const syncDir = validateCustomSyncDir(overrideDir);
      return {
        syncDir,
        isCustomDir: true,
        available: isPathWritable(syncDir),
        reason: isPathWritable(syncDir) ? '' : '指定的同步目录不可读写，请检查路径与权限',
      };
    }

    const userCustomRaw = String(settings.icloudBackupDir || '').trim();
    if (userCustomRaw) {
      try {
        const syncDir = validateCustomSyncDir(userCustomRaw);
        const ok = isPathWritable(syncDir);
        return {
          syncDir,
          isCustomDir: true,
          available: ok,
          reason: ok ? '' : `自定义同步目录不可写：${syncDir}`,
        };
      } catch (err) {
        return {
          syncDir: userCustomRaw,
          isCustomDir: true,
          available: false,
          reason: err.message,
        };
      }
    }

    const icloudRoot = getDefaultICloudRoot();
    const syncDir = path.join(icloudRoot, 'Animer');
    if (process.platform !== 'darwin') {
      return {
        syncDir,
        isCustomDir: false,
        available: false,
        reason: '当前非 macOS 系统，可填写自定义云盘同步目录（如 Dropbox / OneDrive）',
      };
    }

    const rootReady = isPathWritable(icloudRoot);
    const dirReady = rootReady && (fs.existsSync(syncDir) ? isPathWritable(syncDir) : true);
    return {
      syncDir,
      isCustomDir: false,
      available: dirReady,
      reason: dirReady
        ? ''
        : '未检测到可写的 macOS iCloud Drive 目录（请在系统设置开启 iCloud 云盘，或在下方指定自定义同步目录）',
    };
  }

  function collectCustomSources() {
    const dir = config?.userSourcesDir;
    if (!dir || !fs.existsSync(dir)) return [];
    const out = [];
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (!ent.isFile() || !isSyncableCustomSourceFile(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      try {
        const st = fs.statSync(abs);
        if (st.size > MAX_CUSTOM_SOURCE_BYTES) continue;
        const content = fs.readFileSync(abs, 'utf8');
        out.push({ fileName: ent.name, content });
        if (out.length >= MAX_CUSTOM_SOURCES) break;
      } catch {
        // ignore unreadable plugin file
      }
    }
    return out;
  }

  function listSnapshots(syncDir) {
    const snapDir = path.join(syncDir, SNAPSHOTS_DIRNAME);
    if (!fs.existsSync(snapDir)) return [];
    const files = fs
      .readdirSync(snapDir)
      .filter((name) => SNAPSHOT_NAME_RE.test(name))
      .sort()
      .reverse();
    const out = [];
    for (const name of files.slice(0, MAX_SNAPSHOTS)) {
      const summary = readBackupSummary(path.join(snapDir, name), name);
      if (summary) out.push(summary);
    }
    return out;
  }

  function pruneOldSnapshots(syncDir) {
    const snapDir = path.join(syncDir, SNAPSHOTS_DIRNAME);
    if (!fs.existsSync(snapDir)) return;
    const files = fs
      .readdirSync(snapDir)
      .filter((name) => SNAPSHOT_NAME_RE.test(name))
      .sort()
      .reverse();
    for (const oldFile of files.slice(MAX_SNAPSHOTS)) {
      try {
        fs.unlinkSync(path.join(snapDir, oldFile));
      } catch {
        // ignore unlink errors
      }
    }
  }

  function getStatus() {
    const settings = store.getSettings();
    const target = resolveSyncTarget();
    let latestBackup = null;
    let snapshots = [];

    if (target.available && fs.existsSync(target.syncDir)) {
      const latestPath = path.join(target.syncDir, LATEST_FILENAME);
      if (fs.existsSync(latestPath)) {
        latestBackup = readBackupSummary(latestPath, LATEST_FILENAME);
      }
      snapshots = listSnapshots(target.syncDir);
    }

    return {
      available: target.available,
      syncDir: target.syncDir,
      isCustomDir: target.isCustomDir,
      reason: target.reason,
      autoBackup: Boolean(settings.icloudAutoBackup),
      includeCustomSources: settings.icloudSyncCustomSources !== false,
      lastBackupAt: Number(settings.icloudLastBackupAt || 0),
      lastRestoreAt: Number(settings.icloudLastRestoreAt || 0),
      latestBackup,
      snapshots,
    };
  }

  function backupNow({ reason = 'manual' } = {}) {
    const target = resolveSyncTarget();
    if (!target.available) {
      const err = new Error(target.reason || '同步目录不可用');
      err.statusCode = 400;
      throw err;
    }

    const settings = store.getSettings();
    const includeCustomSources = settings.icloudSyncCustomSources !== false;
    // Always strictly redact API secrets from cloud backups
    const payload = store.exportAll({ includeSecrets: false });
    if (includeCustomSources) {
      payload.custom_sources = collectCustomSources();
    } else {
      payload.custom_sources = [];
    }

    const payloadJson = JSON.stringify(payload);
    const sha256 = sha256Hex(payloadJson);
    const now = new Date();
    const exportedAt = now.toISOString();
    const counts = {
      favorites: Array.isArray(payload.favorites) ? payload.favorites.length : 0,
      watchHistory: Array.isArray(payload.watch_history) ? payload.watch_history.length : 0,
      watchActivity: Array.isArray(payload.watch_activity) ? payload.watch_activity.length : 0,
      customSources: Array.isArray(payload.custom_sources) ? payload.custom_sources.length : 0,
      danmakuBindings: Array.isArray(payload.danmaku_bindings) ? payload.danmaku_bindings.length : 0,
      sourceBindings: Array.isArray(payload.anime_source_bindings) ? payload.anime_source_bindings.length : 0,
    };

    const envelope = {
      schemaVersion: 1,
      meta: {
        app: 'Animer',
        appVersion: config?.version || '',
        deviceName: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        exportedAt,
        reason,
        sha256,
        counts,
      },
      payload,
    };

    fs.mkdirSync(path.join(target.syncDir, SNAPSHOTS_DIRNAME), { recursive: true });
    const latestPath = path.join(target.syncDir, LATEST_FILENAME);
    const snapshotName = `animer-backup-${formatSnapshotTimestamp(now)}-${crypto.randomBytes(2).toString('hex')}.json`;
    const snapshotPath = path.join(target.syncDir, SNAPSHOTS_DIRNAME, snapshotName);

    const sizeBytes = atomicWriteJson(latestPath, envelope);
    atomicWriteJson(snapshotPath, envelope);
    pruneOldSnapshots(target.syncDir);

    const nowMs = now.getTime();
    lastAutoBackupTs = nowMs;
    store.updateSettings({ icloudLastBackupAt: nowMs });
    logger?.info(
      'icloud',
      `Backup succeeded (${reason}) -> ${latestPath} (${counts.favorites} favs, ${counts.watchHistory} history, ${counts.customSources} sources)`
    );

    return {
      ok: true,
      filePath: latestPath,
      snapshotName,
      exportedAt,
      sizeBytes,
      sha256,
      counts,
      deviceName: envelope.meta.deviceName,
      status: getStatus(),
    };
  }

  async function restoreBackup({ snapshotName = '', mode = 'merge', allowScriptSources = null } = {}) {
    const target = resolveSyncTarget();
    if (!target.available) {
      const err = new Error(target.reason || '同步目录不可用');
      err.statusCode = 400;
      throw err;
    }

    const cleanSnap = String(snapshotName || '').trim();
    let targetFile = path.join(target.syncDir, LATEST_FILENAME);
    if (cleanSnap && cleanSnap !== LATEST_FILENAME) {
      if (!SNAPSHOT_NAME_RE.test(cleanSnap) || path.basename(cleanSnap) !== cleanSnap) {
        const err = new Error('无效的备份快照文件名');
        err.statusCode = 400;
        throw err;
      }
      targetFile = path.join(target.syncDir, SNAPSHOTS_DIRNAME, cleanSnap);
    }

    if (!fs.existsSync(targetFile)) {
      const err = new Error('未找到对应的 iCloud 备份文件');
      err.statusCode = 404;
      throw err;
    }

    let envelope;
    try {
      envelope = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
    } catch {
      const err = new Error('备份文件损坏或尚未从 iCloud 同步完成（JSON 解析失败）');
      err.statusCode = 400;
      throw err;
    }

    const payload = envelope?.payload && typeof envelope.payload === 'object' ? envelope.payload : envelope;
    const meta = envelope?.meta || {};
    if (!payload || typeof payload !== 'object' || (!Array.isArray(payload.favorites) && !Array.isArray(payload.watch_history))) {
      const err = new Error('备份文件格式无效');
      err.statusCode = 400;
      throw err;
    }

    if (meta.sha256) {
      const actualHash = sha256Hex(JSON.stringify(payload));
      if (actualHash !== meta.sha256) {
        const err = new Error('备份文件校验失败（SHA-256 不匹配），文件可能未完全同步或已被篡改');
        err.statusCode = 400;
        throw err;
      }
    }

    // Write local rollback safety snapshot before mutating database
    try {
      const safetyPath = path.join(config.dataDir, 'pre-restore-backup.json');
      atomicWriteJson(safetyPath, store.exportAll({ includeSecrets: false }));
    } catch (err) {
      logger?.warn('icloud', `Failed to write pre-restore safety backup: ${err.message}`);
    }

    const restoreMode = mode === 'overwrite' ? 'overwrite' : 'merge';
    let mergedCounts = null;
    if (restoreMode === 'overwrite') {
      store.importAll(payload);
      mergedCounts = {
        favorites: Array.isArray(payload.favorites) ? payload.favorites.length : 0,
        watchHistory: Array.isArray(payload.watch_history) ? payload.watch_history.length : 0,
        watchActivity: Array.isArray(payload.watch_activity) ? payload.watch_activity.length : 0,
      };
    } else {
      mergedCounts = store.mergeAll(payload);
    }

    let restoredSources = 0;
    const skippedScriptSources = [];
    const settings = store.getSettings();
    const allowScripts =
      allowScriptSources !== null ? Boolean(allowScriptSources) : Boolean(settings.allowScriptPlugins);

    if (
      settings.icloudSyncCustomSources !== false &&
      Array.isArray(payload.custom_sources) &&
      config?.userSourcesDir
    ) {
      fs.mkdirSync(config.userSourcesDir, { recursive: true });
      for (const src of payload.custom_sources.slice(0, MAX_CUSTOM_SOURCES)) {
        const name = String(src?.fileName || '').trim();
        const content = String(src?.content || '');
        if (!isSyncableCustomSourceFile(name)) continue;
        if (Buffer.byteLength(content, 'utf8') > MAX_CUSTOM_SOURCE_BYTES) continue;

        if (isScriptSourceFile(name)) {
          if (!allowScripts) {
            skippedScriptSources.push(name);
            continue;
          }
        } else {
          // Validate JSON rules before writing to disk
          try {
            const parsedRule = JSON.parse(content);
            if (!parsedRule || typeof parsedRule !== 'object') continue;
          } catch {
            continue;
          }
        }

        const dest = path.join(config.userSourcesDir, name);
        if (restoreMode === 'overwrite' || !fs.existsSync(dest)) {
          fs.writeFileSync(dest, content, 'utf8');
          restoredSources += 1;
        }
      }
      if (restoredSources > 0 && sourceManager && typeof sourceManager.reload === 'function') {
        await sourceManager.reload();
      }
    }

    const restoredAt = Date.now();
    store.updateSettings({ icloudLastRestoreAt: restoredAt });
    logger?.info(
      'icloud',
      `Restored backup (${restoreMode}) from ${path.basename(targetFile)}: +${mergedCounts.favorites} favs, +${mergedCounts.watchHistory} history, +${restoredSources} sources${skippedScriptSources.length ? `, skipped ${skippedScriptSources.length} script(s)` : ''}`
    );

    return {
      ok: true,
      mode: restoreMode,
      snapshotName: path.basename(targetFile),
      deviceName: meta.deviceName || '未知设备',
      exportedAt: meta.exportedAt || payload.exportedAt || '',
      restored: {
        ...mergedCounts,
        customSources: restoredSources,
        skippedScriptSources,
      },
      restoredAt,
      status: getStatus(),
    };
  }

  function scheduleAutoBackup(reason = 'auto') {
    const settings = store.getSettings();
    if (!settings.icloudAutoBackup) return false;
    const now = Date.now();
    const lastTs = Math.max(lastAutoBackupTs, Number(settings.icloudLastBackupAt || 0));
    if (now - lastTs < AUTO_BACKUP_MIN_INTERVAL_MS) return false;

    if (autoBackupTimer) clearTimeout(autoBackupTimer);
    autoBackupTimer = setTimeout(() => {
      autoBackupTimer = null;
      try {
        const curSettings = store.getSettings();
        if (!curSettings.icloudAutoBackup) return;
        backupNow({ reason });
      } catch (err) {
        logger?.warn('icloud', `Scheduled auto-backup skipped: ${err.message}`);
      }
    }, AUTO_BACKUP_DEBOUNCE_MS);
    if (typeof autoBackupTimer.unref === 'function') {
      autoBackupTimer.unref();
    }
    return true;
  }

  function close() {
    if (autoBackupTimer) {
      clearTimeout(autoBackupTimer);
      autoBackupTimer = null;
    }
  }

  return {
    resolveSyncTarget,
    getStatus,
    backupNow,
    restoreBackup,
    scheduleAutoBackup,
    close,
  };
}
