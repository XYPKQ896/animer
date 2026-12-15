import fs from 'node:fs';
import path from 'node:path';

export const DEMO_REFERER = 'https://protected-cdn.animer.local/watch';
export const DEMO_TOKEN = 'animer-referer-verified';

const POSTER_THEMES = {
  frieren: { c1: '#152538', c2: '#0f1824', accent: '#68b5ff', kanji: '葬送のフリーレン', cn: '葬送的芙莉莲', year: '2023', tag: '奇幻 · 冒险' },
  apothecary: { c1: '#2a1d1f', c2: '#161114', accent: '#f0a25a', kanji: '薬屋のひとりごと', cn: '药屋少女的呢喃', year: '2023', tag: '悬疑 · 宫廷' },
  dandadan: { c1: '#281a24', c2: '#141118', accent: '#ff6b6b', kanji: 'ダンダダン', cn: '胆大党', year: '2024', tag: '科幻 · 动作' },
  bocchi: { c1: '#2a2216', c2: '#151418', accent: '#f5b73b', kanji: 'ぼっち・ざ・ろっく！', cn: '孤独摇滚！', year: '2022', tag: '音乐 · 日常' },
  dungeon: { c1: '#192924', c2: '#101715', accent: '#45d48a', kanji: 'ダンジョン飯', cn: '迷宫饭', year: '2024', tag: '奇幻 · 美食' },
  girlsband: { c1: '#251a1d', c2: '#131217', accent: '#ff7a59', kanji: 'ガールズバンドクライ', cn: 'Girls Band Cry', year: '2024', tag: '音乐 · 乐队' },
  mushoku: { c1: '#1b2630', c2: '#11151b', accent: '#58b8e8', kanji: '無職転生', cn: '无职转生', year: '2024', tag: '异世界 · 奇幻' },
  spy: { c1: '#1d2927', c2: '#111618', accent: '#5bd4a5', kanji: 'SPY×FAMILY', cn: '间谍过家家', year: '2023', tag: '喜剧 · 动作' },
};

function escapeXml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderDemoPosterSvg(slug) {
  const theme = POSTER_THEMES[slug] || {
    c1: '#1a2230',
    c2: '#101318',
    accent: '#3b9eff',
    kanji: 'ANIMER DEMO',
    cn: slug || '示例番剧',
    year: '2026',
    tag: '动画',
  };

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="420" height="600" viewBox="0 0 420 600">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${theme.c1}" />
      <stop offset="100%" stop-color="${theme.c2}" />
    </linearGradient>
    <radialGradient id="glow" cx="72%" cy="28%" r="58%">
      <stop offset="0%" stop-color="${theme.accent}" stop-opacity="0.34" />
      <stop offset="100%" stop-color="${theme.accent}" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#0e0f12" stop-opacity="0" />
      <stop offset="68%" stop-color="#0e0f12" stop-opacity="0.35" />
      <stop offset="100%" stop-color="#0e0f12" stop-opacity="0.92" />
    </linearGradient>
  </defs>
  <rect width="420" height="600" fill="url(#bg)" />
  <rect width="420" height="600" fill="url(#glow)" />
  <circle cx="305" cy="175" r="118" fill="none" stroke="${theme.accent}" stroke-opacity="0.22" stroke-width="1.5" />
  <circle cx="305" cy="175" r="78" fill="none" stroke="${theme.accent}" stroke-opacity="0.35" stroke-width="1.2" />
  <circle cx="305" cy="175" r="36" fill="${theme.accent}" fill-opacity="0.16" />
  <path d="M 36 330 Q 190 250 384 315" fill="none" stroke="${theme.accent}" stroke-opacity="0.3" stroke-width="1.5" />
  <rect width="420" height="600" fill="url(#fade)" />
  <rect x="28" y="28" width="84" height="26" rx="13" fill="rgba(255,255,255,0.1)" />
  <text x="70" y="45" text-anchor="middle" fill="#e5e7eb" font-size="12" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-weight="600">${escapeXml(theme.year)} · TV</text>
  <text x="30" y="422" fill="${theme.accent}" font-size="13" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-weight="600" letter-spacing="0.5">${escapeXml(theme.tag)}</text>
  <text x="30" y="464" fill="#f5f6f8" font-size="30" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-weight="700">${escapeXml(theme.cn)}</text>
  <text x="30" y="494" fill="#9ca3af" font-size="15" font-family="-apple-system, BlinkMacSystemFont, sans-serif">${escapeXml(theme.kanji)}</text>
  <rect x="30" y="514" width="52" height="3" rx="1.5" fill="${theme.accent}" />
</svg>`;
}

function serveFileWithRange(req, res, filePath, contentType, includeCors = false) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Demo media file not found');
    return;
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=3600',
  };
  if (includeCors) {
    baseHeaders['Access-Control-Allow-Origin'] = '*';
  }

  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      res.end();
      return;
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;
    if (start > end || start >= fileSize) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      res.end();
      return;
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Content-Length': chunkSize,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': fileSize,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

/**
 * Handles built-in demo upstream endpoints:
 * - /demo-upstream/direct/ep01.mp4 | ep02.mp4 (direct MP4 with Range support)
 * - /demo-upstream/protected-hls/* (STRICT Referer & token check, NO CORS headers -> returns 403 unless routed through Animer's local streaming proxy!)
 * - /demo-upstream/posters/:slug.svg (crisp fallback anime posters)
 */
export function handleDemoUpstream(req, res, urlObj, config) {
  const pathname = urlObj.pathname;
  const demoDir = path.join(config.assetsDir, 'demo');

  if (pathname.startsWith('/demo-upstream/posters/')) {
    const slug = path.basename(pathname, '.svg').replace(/[^a-zA-Z0-9_-]/g, '');
    const svg = renderDemoPosterSvg(slug);
    res.writeHead(200, {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(svg);
    return true;
  }

  if (pathname.startsWith('/demo-upstream/direct/')) {
    const filename = path.basename(pathname);
    if (!['ep01.mp4', 'ep02.mp4'].includes(filename)) {
      res.writeHead(404);
      res.end('Not found');
      return true;
    }
    serveFileWithRange(req, res, path.join(demoDir, filename), 'video/mp4', false);
    return true;
  }

  if (pathname.startsWith('/demo-upstream/protected-hls/')) {
    // Deliberately enforce strict Referer + custom header & omit CORS to prove our local streaming proxy resolves 403 & CORS!
    const referer = req.headers.referer || '';
    const token = req.headers['x-demo-token'] || '';
    if (referer !== DEMO_REFERER || token !== DEMO_TOKEN) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden: Hotlink protection triggered (missing valid Referer or X-Demo-Token)');
      return true;
    }

    const relName = path.basename(pathname);
    const allowed = /^(master\.m3u8|720p\.m3u8|init\.mp4|seg_\d{3}\.m4s)$/;
    if (!allowed.test(relName)) {
      res.writeHead(404);
      res.end('Not found');
      return true;
    }

    const ext = path.extname(relName).toLowerCase();
    const mime =
      ext === '.m3u8'
        ? 'application/vnd.apple.mpegurl'
        : ext === '.mp4'
          ? 'video/mp4'
          : 'video/iso.segment';

    serveFileWithRange(req, res, path.join(demoDir, 'hls', relName), mime, false);
    return true;
  }

  return false;
}
