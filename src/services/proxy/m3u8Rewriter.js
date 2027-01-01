import { URL } from 'node:url';

/**
 * Rewrites every URI inside an HLS (.m3u8) playlist so all sub-playlists,
 * encryption keys, fMP4 init maps, and segments flow through our local proxy.
 */
export function rewriteM3u8(content, baseUpstreamUrl, proxyBasePath) {
  const resolveAndWrap = (rawUri) => {
    const trimmed = rawUri.trim();
    if (!trimmed) return rawUri;
    let absUrl;
    try {
      absUrl = new URL(trimmed, baseUpstreamUrl).toString();
    } catch {
      return rawUri;
    }
    return `${proxyBasePath}?u=${encodeURIComponent(absUrl)}`;
  };

  const lines = content.split(/\r?\n/);
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;

    // Tags containing URI="..." (EXT-X-KEY, EXT-X-MAP, EXT-X-MEDIA, EXT-X-I-FRAME-STREAM-INF, etc.)
    if (trimmed.startsWith('#')) {
      if (/URI="[^"]+"/i.test(trimmed)) {
        return trimmed.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${resolveAndWrap(uri)}"`);
      }
      return line;
    }

    // Non-comment line is a segment or variant playlist URI
    return resolveAndWrap(trimmed);
  });

  return out.join('\n');
}

export function inspectMediaPlaylist(rawText, baseUpstreamUrl) {
  const resolveAbs = (rawUri) => {
    const trimmed = String(rawUri || '').trim();
    if (!trimmed) return '';
    try {
      return new URL(trimmed, baseUpstreamUrl).toString();
    } catch {
      return '';
    }
  };

  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const isMaster = /#EXT-X-(?:I-FRAME-)?STREAM-INF:/i.test(rawText);

  if (isMaster) {
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const bwMatch = /BANDWIDTH=(\d+)/i.exec(line);
        const next = lines[i + 1];
        if (next && !next.startsWith('#')) {
          const abs = resolveAbs(next);
          if (abs) {
            variants.push({ url: abs, bandwidth: bwMatch ? Number(bwMatch[1]) : 0 });
          }
          i++;
        }
      }
    }
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    return {
      isMaster: true,
      isVod: false,
      bestVariantUrl: variants[0]?.url || '',
      auxUrls: [],
      segments: [],
    };
  }

  const isVod =
    /#EXT-X-ENDLIST/i.test(rawText) || /#EXT-X-PLAYLIST-TYPE\s*:\s*VOD/i.test(rawText);
  const auxUrls = [];
  const auxSeen = new Set();
  const segments = [];

  for (const line of lines) {
    if (line.startsWith('#')) {
      if (/^#EXT-X-(?:MAP|KEY):/i.test(line)) {
        const m = /URI="([^"]+)"/i.exec(line);
        if (m && m[1]) {
          const abs = resolveAbs(m[1]);
          if (abs && !auxSeen.has(abs)) {
            auxSeen.add(abs);
            auxUrls.push(abs);
          }
        }
      }
      continue;
    }
    const abs = resolveAbs(line);
    if (abs) segments.push(abs);
  }

  return {
    isMaster: false,
    isVod,
    bestVariantUrl: '',
    auxUrls,
    segments,
  };
}

export function guessMediaMime(urlStr) {
  const lower = String(urlStr || '').toLowerCase();
  if (lower.includes('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (lower.includes('.mp4')) return 'video/mp4';
  if (lower.includes('.m4s')) return 'video/iso.segment';
  if (lower.includes('.ts')) return 'video/mp2t';
  if (lower.includes('.webm')) return 'video/webm';
  if (lower.includes('.mkv')) return 'video/x-matroska';
  return 'application/octet-stream';
}
