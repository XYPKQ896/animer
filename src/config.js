import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '..');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
export const ASSETS_DIR = path.join(ROOT_DIR, 'assets');
export const BUILTIN_SOURCES_DIR = path.join(ROOT_DIR, 'sources');

function resolveDefaultDataDir() {
  if (process.env.ANIMER_DATA_DIR) {
    return path.resolve(process.env.ANIMER_DATA_DIR);
  }
  if (process.env.ANIMER_APP_MODE === '1' && process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Animer');
  }
  return path.join(ROOT_DIR, 'data');
}

/**
 * Builds the normalized runtime configuration object.
 *
 * @param {Record<string, any>} [overrides]
 * @returns {import('./types/animer.d.ts').AnimerConfig}
 */
export function createConfig(overrides = {}) {
  const dataDir = overrides.dataDir ? path.resolve(overrides.dataDir) : resolveDefaultDataDir();
  const userSourcesDir = overrides.userSourcesDir
    ? path.resolve(overrides.userSourcesDir)
    : process.env.ANIMER_SOURCES_DIR
      ? path.resolve(process.env.ANIMER_SOURCES_DIR)
      : path.join(dataDir, 'sources');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(userSourcesDir, { recursive: true });

  const host = overrides.host || process.env.ANIMER_HOST || '127.0.0.1';
  const port = overrides.port !== undefined
    ? Number(overrides.port)
    : Number(process.env.ANIMER_PORT || 4820);

  return {
    appName: 'Animer',
    version: '1.10.0',
    host,
    port,
    apiToken: overrides.apiToken || process.env.ANIMER_API_TOKEN || crypto.randomBytes(24).toString('hex'),
    allowPrivateUpstream: Boolean(overrides.allowPrivateUpstream),
    imageDiskMaxBytes: Number(overrides.imageDiskMaxBytes || 120 * 1024 * 1024),
    imageDiskMaxItems: Number(overrides.imageDiskMaxItems || 600),
    imageDiskTtlMs: Number(overrides.imageDiskTtlMs || 7 * 24 * 60 * 60 * 1000),
    rootDir: ROOT_DIR,
    publicDir: PUBLIC_DIR,
    assetsDir: ASSETS_DIR,
    builtinSourcesDir: overrides.builtinSourcesDir || BUILTIN_SOURCES_DIR,
    userSourcesDir,
    dataDir,
    dbPath: path.join(dataDir, 'animer.db'),
    jsonFallbackPath: path.join(dataDir, 'animer-store.json'),
    keychainService: overrides.keychainService || process.env.ANIMER_KEYCHAIN_SERVICE || 'com.xypkq.animer',
    icloudBackupDir: overrides.icloudBackupDir || process.env.ANIMER_ICLOUD_DIR || '',
    appBundlePath: overrides.appBundlePath || process.env.ANIMER_APP_BUNDLE || '',
    detectAppSignature: typeof overrides.detectAppSignature === 'function' ? overrides.detectAppSignature : null,
    ipcSocketDir: overrides.ipcSocketDir || '',
    externalPlayerPollIntervalMs: Number(overrides.externalPlayerPollIntervalMs || 0),
    externalPlayerStartupTimeoutMs: Number(overrides.externalPlayerStartupTimeoutMs || 0),
    parentPid: Number(overrides.parentPid || process.env.ANIMER_PARENT_PID || 0),
    bangumiBaseUrl: overrides.bangumiBaseUrl || process.env.BANGUMI_API_BASE || 'https://api.bgm.tv',
    githubApiBase: overrides.githubApiBase || 'https://api.github.com',
    bangumiUserAgent: 'XYPKQ896/animer/1.10.0 (https://github.com/XYPKQ896/animer)',
    dandanplayBaseUrl: overrides.dandanplayBaseUrl || process.env.DANDANPLAY_API_BASE || 'https://api.dandanplay.net',
    bilibiliApiBase: overrides.bilibiliApiBase || process.env.BILIBILI_API_BASE || 'https://api.bilibili.com',
    bilibiliCommentBase: overrides.bilibiliCommentBase || process.env.BILIBILI_COMMENT_BASE || 'https://comment.bilibili.com',
    bilibiliWebBase: overrides.bilibiliWebBase || 'https://www.bilibili.com',
    animekoApiBases:
      overrides.animekoApiBases ||
      (process.env.ANIMEKO_API_BASE
        ? process.env.ANIMEKO_API_BASE.split(',').map((s) => s.trim()).filter(Boolean)
        : [
            'https://danmaku-cn.myani.org',
            'https://api.animeko.org',
            'https://danmaku-global.myani.org',
            'https://s1.animeko.openani.org',
          ]),
    tencentSearchBase:
      overrides.tencentSearchBase ||
      process.env.TENCENT_SEARCH_API_BASE ||
      'https://pbaccess.video.qq.com/trpc.videosearch.mobile_search.MultiTerminalSearch/MbSearch',
    tencentEpisodesBase:
      overrides.tencentEpisodesBase ||
      process.env.TENCENT_EPISODES_API_BASE ||
      'https://pbaccess.video.qq.com/trpc.universal_backend_service.page_server_rpc.PageServer/GetPageData',
    tencentDanmakuBase:
      overrides.tencentDanmakuBase ||
      process.env.TENCENT_DANMAKU_API_BASE ||
      'https://dm.video.qq.com/barrage',
    iqiyiSearchBase:
      overrides.iqiyiSearchBase ||
      process.env.IQIYI_SEARCH_API_BASE ||
      'https://mesh.if.iqiyi.com/portal/lw/search/homePageV3',
    iqiyiEpisodesBase:
      overrides.iqiyiEpisodesBase ||
      process.env.IQIYI_EPISODES_API_BASE ||
      'https://www.iqiyi.com/prelw/tvg/v2/lw/base_info',
    iqiyiDecodeBase:
      overrides.iqiyiDecodeBase ||
      process.env.IQIYI_DECODE_API_BASE ||
      'https://pcw-api.iq.com/api/decode',
    iqiyiVideoInfoBase:
      overrides.iqiyiVideoInfoBase ||
      process.env.IQIYI_VIDEO_INFO_API_BASE ||
      'https://pcw-api.iqiyi.com/video/video/baseinfo',
    iqiyiDanmakuBase:
      overrides.iqiyiDanmakuBase ||
      process.env.IQIYI_DANMAKU_API_BASE ||
      'https://cmts.iqiyi.com/bullet',
    bahamutApiBase: overrides.bahamutApiBase || process.env.BAHAMUT_API_BASE || 'https://api.gamer.com.tw',
    bahamutWebBase: overrides.bahamutWebBase || process.env.BAHAMUT_WEB_BASE || 'https://ani.gamer.com.tw',
    envDandanplayAppId: process.env.DANDANPLAY_APP_ID || '',
    envDandanplayAppSecret: process.env.DANDANPLAY_APP_SECRET || '',
    envBangumiToken: process.env.BANGUMI_ACCESS_TOKEN || '',
  };
}
