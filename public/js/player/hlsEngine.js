/**
 * 3-Tier HLS & Direct Stream Playback Engine for Animer:
 *
 * Tier 1: Native HLS (macOS Safari & WKWebView hardware-accelerated VideoToolbox playback)
 * Tier 2: hls.js (local /vendor/hls.min.js or optional CDN for Chrome/Firefox MPEG-TS .m3u8)
 * Tier 3: Built-in Zero-Dependency MSE fMP4 HLS loader (plays fMP4 .m3u8 streams offline in Chromium/Firefox)
 */

let hlsScriptPromise = null;

async function tryLoadHlsJs(allowCdn = true) {
  if (window.Hls && window.Hls.isSupported()) return window.Hls;
  if (hlsScriptPromise) return hlsScriptPromise;

  const loadScript = (src, timeoutMs = 4500) =>
    new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        s.remove();
        finish(false);
      }, timeoutMs);
      s.onload = () => finish(Boolean(window.Hls));
      s.onerror = () => {
        s.remove();
        finish(false);
      };
      document.head.appendChild(s);
    });

  hlsScriptPromise = (async () => {
    // 1. Prefer locally vendored hls.min.js (zero external requests)
    if (await loadScript('/vendor/hls.min.js', 2000)) {
      return window.Hls?.isSupported?.() ? window.Hls : null;
    }
    // 2. Optional CDN fallback for non-Safari browsers when online
    if (allowCdn) {
      if (await loadScript('https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js', 3500)) {
        return window.Hls?.isSupported?.() ? window.Hls : null;
      }
    }
    return null;
  })();

  return hlsScriptPromise;
}

/**
 * Parses an M3U8 playlist text into master variants or media segments + init map.
 */
function parseM3u8(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const resolveUri = (uri) => new URL(uri, baseUrl).toString();

  const variants = [];
  const segments = [];
  let initMapUrl = null;
  let codecs = 'avc1.4d401f, mp4a.40.2';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const codecMatch = /CODECS="([^"]+)"/i.exec(line);
      const bwMatch = /BANDWIDTH=(\d+)/i.exec(line);
      const next = lines[i + 1];
      if (next && !next.startsWith('#')) {
        variants.push({
          url: resolveUri(next),
          bandwidth: bwMatch ? Number(bwMatch[1]) : 0,
          codecs: codecMatch ? codecMatch[1] : codecs,
        });
        i++;
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const uriMatch = /URI="([^"]+)"/i.exec(line);
      if (uriMatch) initMapUrl = resolveUri(uriMatch[1]);
    } else if (!line.startsWith('#')) {
      segments.push(resolveUri(line));
    }
  }

  return { isMaster: variants.length > 0, variants, initMapUrl, segments, codecs };
}

/**
 * Built-in zero-dependency MSE player for fMP4 HLS (.m3u8 with EXT-X-MAP init.mp4 + .m4s segments).
 */
async function attachBuiltinFmp4Hls(video, playlistUrl, signal) {
  if (!window.MediaSource) {
    throw new Error('当前浏览器不支持 MediaSource API，建议使用 macOS Safari / Animer 原生客户端或 IINA 播放。');
  }

  const masterResp = await fetch(playlistUrl, { signal });
  if (!masterResp.ok) throw new Error(`播放列表加载失败 (HTTP ${masterResp.status})`);
  const masterText = await masterResp.text();
  let parsed = parseM3u8(masterText, new URL(playlistUrl, window.location.href).toString());

  let mediaUrl = playlistUrl;
  let codecs = parsed.codecs;

  if (parsed.isMaster) {
    parsed.variants.sort((a, b) => b.bandwidth - a.bandwidth);
    const chosen = parsed.variants[0];
    mediaUrl = chosen.url;
    codecs = chosen.codecs || codecs;
    const mediaResp = await fetch(mediaUrl, { signal });
    if (!mediaResp.ok) throw new Error(`子播放列表加载失败 (HTTP ${mediaResp.status})`);
    const mediaText = await mediaResp.text();
    parsed = parseM3u8(mediaText, mediaUrl);
  }

  if (!parsed.initMapUrl || parsed.segments.length === 0) {
    throw new Error('该 .m3u8 为 MPEG-TS 分片流，请运行 scripts/fetch-hls-vendor.sh 安装本地 hls.js 或使用 Safari / IINA 播放。');
  }

  const mimeCandidates = [
    `video/mp4; codecs="${codecs}"`,
    'video/mp4; codecs="avc1.4d401f, mp4a.40.2"',
    'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
  ];
  const supportedMime = mimeCandidates.find((m) => MediaSource.isTypeSupported(m));
  if (!supportedMime) {
    throw new Error(`浏览器不支持该 HLS 编解码器 (${codecs})`);
  }

  const mediaSource = new MediaSource();
  const objectUrl = URL.createObjectURL(mediaSource);
  video.src = objectUrl;

  const appendBufferSafe = (sb, buf) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const onEnd = () => {
        sb.removeEventListener('updateend', onEnd);
        sb.removeEventListener('error', onErr);
        resolve();
      };
      const onErr = () => {
        sb.removeEventListener('updateend', onEnd);
        sb.removeEventListener('error', onErr);
        reject(new Error('SourceBuffer append failed'));
      };
      sb.addEventListener('updateend', onEnd);
      sb.addEventListener('error', onErr);
      sb.appendBuffer(buf);
    });

  mediaSource.addEventListener(
    'sourceopen',
    async () => {
      try {
        const sb = mediaSource.addSourceBuffer(supportedMime);
        sb.mode = 'segments';
        const allUrls = [parsed.initMapUrl, ...parsed.segments];
        for (const segUrl of allUrls) {
          if (signal.aborted) return;
          const resp = await fetch(segUrl, { signal });
          if (!resp.ok) throw new Error(`分片加载失败 (HTTP ${resp.status})`);
          const data = await resp.arrayBuffer();
          if (signal.aborted) return;
          await appendBufferSafe(sb, data);
        }
        if (!signal.aborted && mediaSource.readyState === 'open') {
          mediaSource.endOfStream();
        }
      } catch (err) {
        if (err.name !== 'AbortError') {
          video.dispatchEvent(new CustomEvent('animer-hls-error', { detail: err.message }));
        }
      }
    },
    { once: true }
  );

  return () => {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // ignore
    }
  };
}

/**
 * Attaches either a direct MP4/WebM stream or an HLS (.m3u8) stream to the <video> element.
 * Returns a clean teardown controller `{ engine, destroy() }`.
 */
export async function attachMediaStream(video, { url, type = 'auto', useCdnHlsFallback = true }) {
  const isHls = type === 'hls' || /\.m3u8(?:$|\?)/i.test(url);
  const abortController = new AbortController();
  let extraCleanup = null;
  let hlsInstance = null;
  let engine = 'native-mp4';

  const cleanup = () => {
    abortController.abort();
    if (hlsInstance) {
      try {
        hlsInstance.destroy();
      } catch {
        // ignore
      }
      hlsInstance = null;
    }
    if (extraCleanup) {
      extraCleanup();
      extraCleanup = null;
    }
    video.pause();
    video.removeAttribute('src');
    video.load();
  };

  if (!isHls) {
    video.src = url;
    video.load();
    return { engine: 'direct', destroy: cleanup };
  }

  // Tier 1: Native Apple HLS (macOS Safari / Animer WKWebView)
  if (video.canPlayType('application/vnd.apple.mpegurl')) {
    engine = 'native-hls';
    video.src = url;
    video.load();
    return { engine, destroy: cleanup };
  }

  // Tier 2: Try built-in fMP4 MSE first if fMP4, or hls.js for universal MPEG-TS + fMP4
  const HlsCtor = await tryLoadHlsJs(useCdnHlsFallback);
  if (HlsCtor && !abortController.signal.aborted) {
    engine = 'hls.js';
    hlsInstance = new HlsCtor({
      enableWorker: true,
      lowLatencyMode: false,
      backBufferLength: 60,
    });
    hlsInstance.loadSource(url);
    hlsInstance.attachMedia(video);
    hlsInstance.on(HlsCtor.Events.ERROR, (_, data) => {
      if (data.fatal) {
        if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR) {
          hlsInstance.startLoad();
        } else if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR) {
          hlsInstance.recoverMediaError();
        } else {
          video.dispatchEvent(new CustomEvent('animer-hls-error', { detail: data.details || 'HLS 致命错误' }));
        }
      }
    });
    return { engine, destroy: cleanup };
  }

  // Tier 3: Zero-dependency built-in fMP4 HLS MSE engine
  engine = 'builtin-mse-hls';
  extraCleanup = await attachBuiltinFmp4Hls(video, url, abortController.signal);
  return { engine, destroy: cleanup };
}
