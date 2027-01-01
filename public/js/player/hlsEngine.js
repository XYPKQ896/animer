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
    // 1. Prefer locally vendored hls.min.js (skip noisy 404 probe when backend signals vendor file is absent)
    const vendorMeta =
      typeof document !== 'undefined'
        ? document.querySelector('meta[name="animer-hls-vendor"]')?.getAttribute('content')
        : null;
    if (vendorMeta !== '0') {
      if (await loadScript('/vendor/hls.min.js', 2000)) {
        return window.Hls?.isSupported?.() ? window.Hls : null;
      }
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

  const fetchSegmentWithRetry = async (segUrl) => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const resp = await fetch(segUrl, { signal });
        if (!resp.ok) throw new Error(`分片加载失败 (HTTP ${resp.status})`);
        return await resp.arrayBuffer();
      } catch (err) {
        if (err.name === 'AbortError' || attempt === 2) throw err;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    throw new Error('分片加载失败');
  };

  const getBufferedAhead = () => {
    try {
      const cur = Number(video.currentTime || 0);
      for (let i = 0; i < video.buffered.length; i++) {
        const start = video.buffered.start(i);
        const end = video.buffered.end(i);
        if (cur >= start - 0.5 && cur <= end + 0.5) {
          return Math.max(0, end - cur);
        }
      }
    } catch {
      // ignore
    }
    return 0;
  };

  const waitForBufferDrain = () =>
    new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener('timeupdate', check);
        video.removeEventListener('seeking', done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const check = () => {
        if (getBufferedAhead() < 35) done();
      };
      const timer = setTimeout(done, 1200);
      video.addEventListener('timeupdate', check);
      video.addEventListener('seeking', done, { once: true });
      signal.addEventListener('abort', done, { once: true });
    });

  const appendWithEviction = async (sb, buf) => {
    try {
      await appendBufferSafe(sb, buf);
    } catch (err) {
      if (err?.name !== 'QuotaExceededError' || signal.aborted) throw err;
      const evictEnd = Math.max(0, (video.currentTime || 0) - 20);
      if (evictEnd > 1 && sb.buffered.length > 0 && sb.buffered.start(0) < evictEnd) {
        await new Promise((resolve) => {
          const onEnd = () => {
            sb.removeEventListener('updateend', onEnd);
            resolve();
          };
          sb.addEventListener('updateend', onEnd, { once: true });
          try {
            sb.remove(0, evictEnd);
          } catch {
            sb.removeEventListener('updateend', onEnd);
            resolve();
          }
        });
        await appendBufferSafe(sb, buf);
      } else {
        throw err;
      }
    }
  };

  mediaSource.addEventListener(
    'sourceopen',
    async () => {
      try {
        const sb = mediaSource.addSourceBuffer(supportedMime);
        sb.mode = 'segments';
        const allUrls = [parsed.initMapUrl, ...parsed.segments];
        let nextPromise = allUrls.length > 0 ? fetchSegmentWithRetry(allUrls[0]) : null;

        for (let i = 0; i < allUrls.length; i++) {
          if (signal.aborted) return;
          // Pace buffer downloads when >45s is already buffered ahead (skip pacing for init & first 4 segs)
          while (i > 4 && !signal.aborted && getBufferedAhead() > 45) {
            await waitForBufferDrain();
          }
          if (signal.aborted) return;

          const currentPromise = nextPromise || fetchSegmentWithRetry(allUrls[i]);
          // Pipeline download of segment i+1 while segment i finishes/appends
          nextPromise = i + 1 < allUrls.length ? fetchSegmentWithRetry(allUrls[i + 1]) : null;
          if (nextPromise) nextPromise.catch(() => {});

          const data = await currentPromise;
          if (signal.aborted) return;
          await appendWithEviction(sb, data);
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
 * Watchdog for native <video> streams (macOS WKWebView/Safari HLS and direct MP4):
 * gently nudges past small PTS timestamp holes and auto-recovers on transient network/decode stalls.
 */
function createNativeWatchdog(video, { url, onStatusChange = null }) {
  let stallStartedAt = 0;
  let lastObservedTime = -1;
  let nudgeCount = 0;
  let reloadCount = 0;
  let reloading = false;
  let pendingMetaHandler = null;
  let reloadErrorTimer = null;
  let destroyed = false;

  const clearPendingReloadListeners = () => {
    if (pendingMetaHandler) {
      video.removeEventListener('loadedmetadata', pendingMetaHandler);
      pendingMetaHandler = null;
    }
    if (reloadErrorTimer) {
      clearTimeout(reloadErrorTimer);
      reloadErrorTimer = null;
    }
  };

  const resetStall = () => {
    stallStartedAt = 0;
    lastObservedTime = Number(video.currentTime || 0);
  };

  const triggerReloadRecovery = (reason) => {
    if (destroyed || reloading) return;
    if (reloadCount >= 2) {
      video.dispatchEvent(new CustomEvent('animer-hls-error', { detail: reason || '视频流缓冲异常，请尝试重试或切换线路' }));
      return;
    }
    clearPendingReloadListeners();
    reloading = true;
    reloadCount += 1;
    const savedTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const wasPlaying = !video.paused && !video.ended;
    onStatusChange?.('recovering', { attempt: reloadCount, max: 2, reason });

    const onRecoveredMeta = () => {
      pendingMetaHandler = null;
      reloading = false;
      stallStartedAt = 0;
      if (destroyed) return;
      if (savedTime > 0.5 && (!video.duration || savedTime < video.duration - 1)) {
        try {
          video.currentTime = savedTime;
        } catch {
          // ignore
        }
      }
      if (wasPlaying) {
        video.play().catch(() => {});
      }
    };

    pendingMetaHandler = onRecoveredMeta;
    video.addEventListener('loadedmetadata', onRecoveredMeta, { once: true });
    video.src = url;
    video.load();
  };

  const onWaitingOrStalled = () => {
    if (destroyed || video.paused || video.ended || reloading) return;
    if (!stallStartedAt) {
      stallStartedAt = Date.now();
      lastObservedTime = Number(video.currentTime || 0);
    }
  };

  const onPlaying = () => {
    reloading = false;
    resetStall();
    nudgeCount = 0;
  };

  const onTimeUpdate = () => {
    const cur = Number(video.currentTime || 0);
    if (Math.abs(cur - lastObservedTime) > 0.05) {
      lastObservedTime = cur;
      stallStartedAt = 0;
    }
  };

  const onError = () => {
    if (destroyed) return;
    const code = video.error?.code;
    // MEDIA_ERR_ABORTED (1) is user/teardown abort — ignore
    if (code === 1) return;
    if (reloading) {
      clearPendingReloadListeners();
      reloading = false;
    }
    // MEDIA_ERR_NETWORK (2) or MEDIA_ERR_DECODE (3)
    if (code === 2 || code === 3) {
      const reason = code === 2 ? '网络波动中断' : '视频解码异常';
      if (reloadCount >= 2) {
        video.dispatchEvent(new CustomEvent('animer-hls-error', { detail: reason }));
      } else {
        clearTimeout(reloadErrorTimer);
        reloadErrorTimer = setTimeout(() => {
          reloadErrorTimer = null;
          if (!destroyed) triggerReloadRecovery(reason);
        }, 250);
      }
    } else if (code === 4) {
      video.dispatchEvent(new CustomEvent('animer-hls-error', { detail: '当前浏览器不支持该视频格式或流地址失效' }));
    }
  };

  const intervalId = setInterval(() => {
    if (destroyed || reloading || video.paused || video.ended) {
      stallStartedAt = 0;
      return;
    }
    const cur = Number(video.currentTime || 0);
    if (Math.abs(cur - lastObservedTime) > 0.05) {
      lastObservedTime = cur;
      stallStartedAt = 0;
      return;
    }
    if (video.readyState >= 3) {
      stallStartedAt = 0;
      return;
    }
    if (!stallStartedAt) {
      stallStartedAt = Date.now();
      return;
    }
    const stalledMs = Date.now() - stallStartedAt;

    // At 4s stalled, check for small PTS discontinuity hole right ahead in buffered ranges
    if (stalledMs >= 4000 && nudgeCount < 3 && video.buffered.length > 0) {
      for (let i = 0; i < video.buffered.length; i++) {
        const rangeStart = video.buffered.start(i);
        if (rangeStart > cur + 0.04 && rangeStart <= cur + 2.5) {
          nudgeCount += 1;
          stallStartedAt = Date.now();
          try {
            video.currentTime = rangeStart + 0.05;
          } catch {
            // ignore
          }
          return;
        }
      }
    }

    // At 9s stalled, perform clean stream reload preserving current timestamp
    if (stalledMs >= 9000) {
      triggerReloadRecovery('缓冲超时');
    }
  }, 1000);

  video.addEventListener('waiting', onWaitingOrStalled);
  video.addEventListener('stalled', onWaitingOrStalled);
  video.addEventListener('playing', onPlaying);
  video.addEventListener('canplay', onPlaying);
  video.addEventListener('timeupdate', onTimeUpdate);
  video.addEventListener('error', onError);

  return () => {
    destroyed = true;
    clearInterval(intervalId);
    clearPendingReloadListeners();
    video.removeEventListener('waiting', onWaitingOrStalled);
    video.removeEventListener('stalled', onWaitingOrStalled);
    video.removeEventListener('playing', onPlaying);
    video.removeEventListener('canplay', onPlaying);
    video.removeEventListener('timeupdate', onTimeUpdate);
    video.removeEventListener('error', onError);
  };
}

/**
 * Attaches either a direct MP4/WebM stream or an HLS (.m3u8) stream to the <video> element.
 * Returns a clean teardown controller `{ engine, handledStartPosition, destroy() }`.
 */
export async function attachMediaStream(
  video,
  { url, type = 'auto', useCdnHlsFallback = true, startPosition = 0, preferMseForAudio = false, onStatusChange = null }
) {
  const isHls = type === 'hls' || /\.m3u8(?:$|\?)/i.test(url);
  const abortController = new AbortController();
  let extraCleanup = null;
  let hlsInstance = null;
  let retryTimer = null;
  let engine = 'native-mp4';

  video.preload = 'auto';

  const cleanup = () => {
    abortController.abort();
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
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
    extraCleanup = createNativeWatchdog(video, { url, onStatusChange });
    return { engine: 'direct', handledStartPosition: false, destroy: cleanup };
  }

  const canPlayNativeHls = Boolean(video.canPlayType('application/vnd.apple.mpegurl'));

  // Tier 1: Native Apple HLS (macOS Safari / Animer WKWebView) when Web Audio DSP doesn't need MSE
  if (!preferMseForAudio && canPlayNativeHls) {
    engine = 'native-hls';
    video.src = url;
    video.load();
    extraCleanup = createNativeWatchdog(video, { url, onStatusChange });
    return { engine, handledStartPosition: false, destroy: cleanup };
  }

  // Tier 2: hls.js for universal MPEG-TS + fMP4 with tuned VOD buffer & fast stall recovery
  // Also used on macOS WebKit when preferMseForAudio=true so Web Audio DSP receives PCM samples.
  const HlsCtor = await tryLoadHlsJs(useCdnHlsFallback);
  if (HlsCtor && !abortController.signal.aborted) {
    engine = 'hls.js';
    const hasStartPos = Number(startPosition) > 0.5;
    let hasBufferedFrag = false;
    let fellBackToNative = false;

    hlsInstance = new HlsCtor({
      enableWorker: true,
      lowLatencyMode: false,
      startPosition: hasStartPos ? Number(startPosition) : -1,
      startFragPrefetch: true,
      maxBufferLength: 45,
      maxMaxBufferLength: 120,
      maxBufferSize: 90 * 1000 * 1000,
      backBufferLength: 45,
      maxBufferHole: 0.8,
      nudgeOffset: 0.2,
      nudgeMaxRetry: 8,
      fragLoadingTimeOut: 20000,
      fragLoadingMaxRetry: 4,
      fragLoadingRetryDelay: 500,
      fragLoadingMaxRetryTimeout: 8000,
      manifestLoadingTimeOut: 15000,
      manifestLoadingMaxRetry: 3,
      levelLoadingTimeOut: 15000,
      levelLoadingMaxRetry: 3,
      abrEwmaDefaultEstimate: 2500000,
    });
    hlsInstance.loadSource(url);
    hlsInstance.attachMedia(video);

    let netRetries = 0;
    let mediaRetries = 0;
    hlsInstance.on(HlsCtor.Events.FRAG_LOADED, () => {
      netRetries = 0;
    });
    hlsInstance.on(HlsCtor.Events.FRAG_BUFFERED, () => {
      hasBufferedFrag = true;
    });
    hlsInstance.on(HlsCtor.Events.ERROR, (_, data) => {
      if (!data.fatal || abortController.signal.aborted || !hlsInstance) return;
      if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR && netRetries < 3) {
        netRetries += 1;
        onStatusChange?.('recovering', { attempt: netRetries, max: 3, reason: '网络重连' });
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          if (!abortController.signal.aborted && hlsInstance) {
            hlsInstance.startLoad();
          }
        }, 450 * netRetries);
        return;
      }
      if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR && mediaRetries < 2) {
        mediaRetries += 1;
        onStatusChange?.('recovering', { attempt: mediaRetries, max: 2, reason: '解码恢复' });
        if (mediaRetries === 2 && typeof hlsInstance.swapAudioCodec === 'function') {
          hlsInstance.swapAudioCodec();
        }
        hlsInstance.recoverMediaError();
        return;
      }

      // If hls.js was only chosen for WebKit Audio DSP and failed before starting playback,
      // fall back cleanly to native Apple HLS instead of breaking playback.
      if (preferMseForAudio && canPlayNativeHls && !hasBufferedFrag && !fellBackToNative) {
        fellBackToNative = true;
        try {
          hlsInstance.destroy();
        } catch {
          // ignore
        }
        hlsInstance = null;
        engine = 'native-hls';
        onStatusChange?.('engine-fallback', { engine: 'native-hls', reason: data.details || 'MSE 回退原生 HLS' });
        video.src = url;
        video.load();
        extraCleanup = createNativeWatchdog(video, { url, onStatusChange });
        return;
      }

      video.dispatchEvent(new CustomEvent('animer-hls-error', { detail: data.details || 'HLS 致命错误' }));
    });
    return { engine, handledStartPosition: hasStartPos, destroy: cleanup };
  }

  // If hls.js couldn't be loaded (e.g. offline without local vendor) on Safari/WKWebView, fall back to native HLS
  if (canPlayNativeHls) {
    engine = 'native-hls';
    video.src = url;
    video.load();
    extraCleanup = createNativeWatchdog(video, { url, onStatusChange });
    return { engine, handledStartPosition: false, destroy: cleanup };
  }

  // Tier 3: Zero-dependency built-in fMP4 HLS MSE engine
  engine = 'builtin-mse-hls';
  extraCleanup = await attachBuiltinFmp4Hls(video, url, abortController.signal);
  return { engine, handledStartPosition: false, destroy: cleanup };
}
