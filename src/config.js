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
    version: '1.3.0',
    host,
    port,
    rootDir: ROOT_DIR,
    publicDir: PUBLIC_DIR,
    assetsDir: ASSETS_DIR,
    builtinSourcesDir: overrides.builtinSourcesDir || BUILTIN_SOURCES_DIR,
    userSourcesDir,
    dataDir,
    dbPath: path.join(dataDir, 'animer.db'),
    jsonFallbackPath: path.join(dataDir, 'animer-store.json'),
    appBundlePath: overrides.appBundlePath || process.env.ANIMER_APP_BUNDLE || '',
    parentPid: Number(overrides.parentPid || process.env.ANIMER_PARENT_PID || 0),
    bangumiBaseUrl: process.env.BANGUMI_API_BASE || 'https://api.bgm.tv',
    bangumiUserAgent: 'Ray1917/animer/1.3.0 (https://github.com/Ray1917/animer)',
    dandanplayBaseUrl: process.env.DANDANPLAY_API_BASE || 'https://api.dandanplay.net',
    envDandanplayAppId: process.env.DANDANPLAY_APP_ID || '',
    envDandanplayAppSecret: process.env.DANDANPLAY_APP_SECRET || '',
    envBangumiToken: process.env.BANGUMI_ACCESS_TOKEN || '',
  };
}
