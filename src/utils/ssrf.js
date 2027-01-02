import dns from 'node:dns';
import net from 'node:net';
import { URL } from 'node:url';
import { fetchWithTimeout } from './http.js';

const DNS_CACHE_TTL_MS = 60 * 1000;
const DNS_CACHE_MAX = 500;
const dnsCache = new Map(); // host -> { addresses: string[], expiresAt: number }

/**
 * @param {number} statusCode
 * @param {string} message
 * @returns {import('../types/animer.d.ts').HttpError}
 */
function makeHttpError(statusCode, message) {
  /** @type {import('../types/animer.d.ts').HttpError} */
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function isPrivateIpv4(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = nums;

  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale / cloud)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function decodeIpv4MappedIpv6(ip) {
  const lower = ip.toLowerCase();
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower);
  if (dotted) return dotted[1];

  const hexPair = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexPair) {
    const hi = parseInt(hexPair[1], 16);
    const lo = parseInt(hexPair[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return null;
}

export function isPrivateIp(rawIp) {
  if (!rawIp) return true;
  let ip = String(rawIp).trim().replace(/^\[|\]$/g, '');
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);

  const kind = net.isIP(ip);
  if (kind === 4) {
    return isPrivateIpv4(ip);
  }
  if (kind === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1' || /^0{1,4}(:0{1,4}){6}:0{0,3}[01]$/.test(lower)) {
      return true;
    }
    const mappedV4 = decodeIpv4MappedIpv6(lower);
    if (mappedV4) {
      return isPrivateIpv4(mappedV4);
    }
    const firstGroup = lower.split(':')[0] || '';
    if (/^f[cd]/i.test(firstGroup)) return true; // fc00::/7 ULA private
    if (/^fe[89ab]/i.test(firstGroup)) return true; // fe80::/10 link-local
    if (/^ff/i.test(firstGroup)) return true; // ff00::/8 multicast
    return false;
  }
  return false;
}

export function isBlockedHostname(hostname) {
  const clean = String(hostname || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (!clean) return true;

  if (
    clean === 'localhost' ||
    clean.endsWith('.localhost') ||
    clean.endsWith('.local') ||
    clean.endsWith('.internal') ||
    clean === 'metadata' ||
    clean === 'instance-data' ||
    clean === 'metadata.google.internal'
  ) {
    return true;
  }

  if (net.isIP(clean)) {
    return isPrivateIp(clean);
  }
  return false;
}

function matchesAllowedPrefix(href, allowedLocalPrefixes = []) {
  if (!Array.isArray(allowedLocalPrefixes) || allowedLocalPrefixes.length === 0) return false;
  return allowedLocalPrefixes.some((prefix) => prefix && href.startsWith(prefix));
}

export function assertSafeUrlSync(urlStr, { allowPrivate = false, allowedLocalPrefixes = [] } = {}) {
  let parsed;
  try {
    parsed = new URL(String(urlStr || ''));
  } catch {
    throw makeHttpError(400, '无效的 URL 地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw makeHttpError(400, '仅支持 http:// 或 https:// 协议');
  }

  if (matchesAllowedPrefix(parsed.href, allowedLocalPrefixes)) {
    return parsed;
  }
  if (allowPrivate) {
    return parsed;
  }

  if (isBlockedHostname(parsed.hostname)) {
    throw makeHttpError(403, `安全策略拒绝访问本机或内网地址: ${parsed.hostname}`);
  }
  return parsed;
}

function getCachedAddresses(host) {
  const hit = dnsCache.get(host);
  if (!hit) return null;
  if (hit.expiresAt < Date.now()) {
    dnsCache.delete(host);
    return null;
  }
  return hit.addresses;
}

function setCachedAddresses(host, addresses) {
  if (dnsCache.size >= DNS_CACHE_MAX) {
    const oldest = dnsCache.keys().next().value;
    if (oldest) dnsCache.delete(oldest);
  }
  dnsCache.set(host, { addresses, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
}

export async function assertSafeUpstreamUrl(urlStr, options = {}) {
  const parsed = assertSafeUrlSync(urlStr, options);
  const { allowPrivate = false, allowedLocalPrefixes = [] } = options;

  if (allowPrivate || matchesAllowedPrefix(parsed.href, allowedLocalPrefixes)) {
    return parsed;
  }

  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (net.isIP(cleanHost)) {
    // Already verified public by assertSafeUrlSync
    return parsed;
  }

  let addresses = getCachedAddresses(cleanHost);
  if (!addresses) {
    try {
      const records = await dns.promises.lookup(cleanHost, { all: true });
      addresses = records.map((r) => r.address).filter(Boolean);
      if (addresses.length > 0) {
        setCachedAddresses(cleanHost, addresses);
      }
    } catch {
      // Let the downstream HTTP client report standard DNS resolution failures
      return parsed;
    }
  }

  for (const addr of addresses) {
    if (isPrivateIp(addr)) {
      throw makeHttpError(403, `安全策略拒绝解析到内网地址的域名: ${cleanHost} (${addr})`);
    }
  }
  return parsed;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Performs an HTTP(S) fetch with SSRF validation on the initial URL AND every redirect hop.
 * Prevents redirect-based SSRF (e.g. public URL -> 302 -> http://127.0.0.1 or cloud metadata).
 *
 * @param {string} url
 * @param {Record<string, any>} [options]
 * @param {number} [timeoutMs]
 * @param {{ allowPrivate?: boolean, allowedLocalPrefixes?: string[], maxRedirects?: number }} [ssrfOpts]
 */
export async function fetchSafeUpstream(url, options = {}, timeoutMs = 12000, ssrfOpts = {}) {
  const maxRedirects = Number.isInteger(ssrfOpts.maxRedirects) ? ssrfOpts.maxRedirects : 5;
  let currentUrl = String(url || '');
  /** @type {Record<string, any>} */
  let currentOpts = {
    ...options,
    headers: options?.headers ? { ...options.headers } : {},
  };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsedCurrent = await assertSafeUpstreamUrl(currentUrl, ssrfOpts);
    const resp = await fetchWithTimeout(
      parsedCurrent.toString(),
      { ...currentOpts, redirect: 'manual' },
      timeoutMs
    );

    if (!REDIRECT_STATUSES.has(resp.status)) {
      return resp;
    }

    const location = resp.headers.get('location');
    if (!location) {
      return resp;
    }

    if (hop >= maxRedirects) {
      throw makeHttpError(400, '上游重定向次数过多（超过安全限制）');
    }

    // Drain/cancel redirect body so socket is released cleanly
    try {
      await resp.body?.cancel?.();
    } catch {
      // ignore body cancel errors
    }

    let nextUrl;
    try {
      nextUrl = new URL(location, parsedCurrent.toString());
    } catch {
      throw makeHttpError(400, '上游返回了无效的重定向地址');
    }

    const nextHeaders = { ...(currentOpts.headers || {}) };
    if (nextUrl.origin !== parsedCurrent.origin) {
      for (const key of Object.keys(nextHeaders)) {
        const low = key.toLowerCase();
        if (low === 'authorization' || low === 'cookie') {
          delete nextHeaders[key];
        }
      }
    }

    let nextMethod = String(currentOpts.method || 'GET').toUpperCase();
    let nextBody = currentOpts.body;
    if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && nextMethod === 'POST')) {
      nextMethod = 'GET';
      nextBody = undefined;
      for (const key of Object.keys(nextHeaders)) {
        if (key.toLowerCase() === 'content-type' || key.toLowerCase() === 'content-length') {
          delete nextHeaders[key];
        }
      }
    }

    currentUrl = nextUrl.toString();
    currentOpts = {
      ...currentOpts,
      method: nextMethod,
      headers: nextHeaders,
      ...(nextBody !== undefined ? { body: nextBody } : {}),
    };
    if (nextBody === undefined) {
      delete currentOpts.body;
    }
  }

  throw makeHttpError(400, '上游重定向次数过多（超过安全限制）');
}
