import { execFileSync as defaultExecFileSync } from 'node:child_process';
import fs from 'node:fs';
import { SENSITIVE_SETTING_KEYS } from '../db/store.js';

const SECURITY_BIN = '/usr/bin/security';
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;

function assertValidService(service) {
  const s = String(service || '').trim();
  if (!SAFE_ID_RE.test(s) || s.length > 96) {
    throw new Error('无效的钥匙串服务标识');
  }
  return s;
}

function assertValidAccount(account) {
  const a = String(account || '').trim();
  if (!SENSITIVE_SETTING_KEYS.has(a) || !SAFE_ID_RE.test(a)) {
    throw new Error(`不允许通过钥匙串访问非敏感字段：${a}`);
  }
  return a;
}

function isNotFoundError(err) {
  if (!err) return false;
  if (Number(err.status) === 44) return true;
  const stderr = String(err.stderr || err.message || '');
  return /could not be found|SecKeychainSearchCopyNext|item could not be found/i.test(stderr);
}

/**
 * macOS Login Keychain service backed by Apple-signed /usr/bin/security.
 * Uses `security -i` stdin with `-X <hex>` so secrets never appear in process argv (`ps`)
 * and remain readable across ad-hoc signed Animer.app updates without repeated ACL prompts.
 */
export function createKeychainService(config, logger = null, deps = {}) {
  const execFileSync = deps.execFileSync || defaultExecFileSync;
  const platform = deps.platform !== undefined ? deps.platform : process.platform;
  const securityBinExists =
    deps.securityBinExists !== undefined
      ? Boolean(deps.securityBinExists)
      : platform === 'darwin' && fs.existsSync(SECURITY_BIN);
  const service = assertValidService(config?.keychainService || 'com.xypkq.animer');

  // In-memory cache prevents spawning /usr/bin/security on every HTTP request
  const cache = new Map();

  function isSupported() {
    return platform === 'darwin' && securityBinExists;
  }

  function clearCache() {
    cache.clear();
  }

  function get(account) {
    const key = assertValidAccount(account);
    if (!isSupported()) return null;
    if (cache.has(key)) return cache.get(key);

    try {
      const stdout = execFileSync(
        SECURITY_BIN,
        ['find-generic-password', '-s', service, '-a', key, '-w'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 5000,
        }
      );
      const val = String(stdout ?? '').replace(/\r?\n$/, '');
      cache.set(key, val || null);
      return val || null;
    } catch (err) {
      if (isNotFoundError(err)) {
        cache.set(key, null);
        return null;
      }
      logger?.warn('keychain', `读取钥匙串条目 ${key} 失败：${err.message || err}`);
      return null;
    }
  }

  function set(account, value) {
    const key = assertValidAccount(account);
    if (!isSupported()) {
      /** @type {import('../types/animer.d.ts').HttpError} */
      const err = new Error('当前系统环境不支持 macOS 钥匙串');
      err.statusCode = 400;
      throw err;
    }
    const clean = String(value ?? '');
    if (!clean) {
      return remove(key);
    }

    const hex = Buffer.from(clean, 'utf8').toString('hex');
    const cmdLine = `add-generic-password -U -s ${service} -a ${key} -l "Animer ${key}" -X ${hex}\n`;

    let stderr = '';
    try {
      const result = execFileSync(SECURITY_BIN, ['-i'], {
        input: cmdLine,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 5000,
      });
      if (typeof result === 'object' && result && result.stderr) {
        stderr = String(result.stderr);
      }
    } catch (err) {
      const msg = String(err.stderr || err.message || '写入钥匙串失败').trim();
      logger?.error('keychain', `写入钥匙串条目 ${key} 失败`, { message: msg });
      /** @type {import('../types/animer.d.ts').HttpError} */
      const wrapped = new Error(`写入 macOS 钥匙串失败：${msg}`);
      wrapped.statusCode = 500;
      throw wrapped;
    }

    if (/SecKeychain|error:|not allowed|denied|failed|invalid/i.test(stderr)) {
      logger?.error('keychain', `写入钥匙串条目 ${key} 返回错误`, { message: stderr.trim() });
      /** @type {import('../types/animer.d.ts').HttpError} */
      const wrapped = new Error(`写入 macOS 钥匙串失败：${stderr.trim()}`);
      wrapped.statusCode = 500;
      throw wrapped;
    }

    cache.set(key, clean);
    return true;
  }

  function remove(account) {
    const key = assertValidAccount(account);
    cache.set(key, null);
    if (!isSupported()) return false;

    try {
      execFileSync(SECURITY_BIN, ['delete-generic-password', '-s', service, '-a', key], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
      });
      return true;
    } catch (err) {
      if (isNotFoundError(err)) return false;
      logger?.warn('keychain', `删除钥匙串条目 ${key} 失败：${err.message || err}`);
      return false;
    }
  }

  function getStatus(store) {
    const raw = typeof store?.getRawSettings === 'function' ? store.getRawSettings() : store?.getSettings?.() || {};
    const enabled = Boolean(raw.useKeychain) && isSupported();
    const storedKeys = [];
    const sqlitePlaintextKeys = [];

    for (const key of SENSITIVE_SETTING_KEYS) {
      if (String(raw[key] || '').trim()) {
        sqlitePlaintextKeys.push(key);
      }
      if (enabled) {
        const val = get(key);
        if (val) storedKeys.push(key);
      }
    }

    return {
      supported: isSupported(),
      enabled,
      service,
      platform,
      storedKeys,
      sqlitePlaintextKeys,
      managedKeyLabels: {
        bangumiToken: 'Bangumi Access Token',
        dandanplayAppSecret: '弹弹play AppSecret',
      },
    };
  }

  function setEnabled(store, enabled) {
    const wantEnable = Boolean(enabled);
    if (wantEnable && !isSupported()) {
      /** @type {import('../types/animer.d.ts').HttpError} */
      const err = new Error('仅 macOS 环境支持系统钥匙串（/usr/bin/security）托管');
      err.statusCode = 400;
      throw err;
    }
    store.updateSettings({ useKeychain: wantEnable });
    logger?.info(
      'keychain',
      wantEnable
        ? `已启用 macOS 钥匙串托管敏感凭据（service=${service}）`
        : '已关闭 macOS 钥匙串托管，凭据已回迁至本地数据库'
    );
    return getStatus(store);
  }

  return {
    service,
    isSupported,
    clearCache,
    get,
    set,
    remove,
    getStatus,
    setEnabled,
  };
}
