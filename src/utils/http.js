import crypto from 'node:crypto';
import { URL } from 'node:url';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

export function isAllowedLocalOrigin(originHeader, boundPort) {
  if (!originHeader || typeof originHeader !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return false;
  const effectivePort = parsed.port ? Number(parsed.port) : 80;
  return Number(effectivePort) === Number(boundPort);
}

export function isAllowedLocalHost(hostHeader, boundHost = '127.0.0.1') {
  if (!hostHeader || typeof hostHeader !== 'string') return true;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return false;
  let hostname = '';
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0) return false;
    hostname = trimmed.slice(1, end);
  } else {
    hostname = trimmed.split(':')[0];
  }
  const normalizedBound = String(boundHost || '127.0.0.1').replace(/^\[|\]$/g, '').toLowerCase();
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === normalizedBound;
}

export function timingSafeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * @param {import('../types/animer.d.ts').AnimerResponse} res
 * @param {{ origin?: string, allowAny?: boolean }} [opts]
 */
export function setCorsHeaders(res, { origin = '', allowAny = false } = {}) {
  if (allowAny) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Range, X-Requested-With, X-Animer-Token, X-Filename');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type');
}

/**
 * @param {import('../types/animer.d.ts').AnimerResponse} res
 * @param {number} statusCode
 * @param {any} payload
 * @param {{ corsOrigin?: string }} [opts]
 */
export function sendJson(res, statusCode, payload, { corsOrigin = '' } = {}) {
  const effectiveOrigin = corsOrigin || res._animerCorsOrigin || '';
  setCorsHeaders(res, { origin: effectiveOrigin, allowAny: false });
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

/**
 * @param {import('../types/animer.d.ts').AnimerResponse} res
 * @param {number} statusCode
 * @param {string} message
 * @param {any} [details]
 * @param {{ corsOrigin?: string }} [opts]
 */
export function sendError(res, statusCode, message, details = null, opts = {}) {
  sendJson(
    res,
    statusCode,
    {
      error: message,
      ...(details ? { details } : {}),
    },
    opts
  );
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<Record<string, any>>}
 */
export async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

export async function readTextBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function readBinaryBody(req, maxBytes = 150 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Update package exceeds 150MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function parseRequestUrl(req) {
  const host = req.headers.host || '127.0.0.1';
  return new URL(req.url || '/', `http://${host}`);
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  try {
    const headers = {
      'User-Agent': DEFAULT_USER_AGENT,
      ...(options.headers || {}),
    };
    const response = await fetch(url, {
      ...options,
      headers,
      signal: controller.signal,
    });
    return response;
  } finally {
    clearTimeout(timer);
  }
}

export function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * @param {Record<string, any>} [headers]
 * @returns {Record<string, string>}
 */
export function sanitizeHeaderMap(headers = {}) {
  /** @type {Record<string, string>} */
  const clean = {};
  if (!headers || typeof headers !== 'object') return clean;
  for (const [k, v] of Object.entries(headers)) {
    if (typeof k !== 'string' || v === undefined || v === null) continue;
    const key = k.trim();
    const val = String(v).replace(/[\r\n]+/g, ' ').trim();
    if (key && val) {
      clean[key] = val;
    }
  }
  return clean;
}
