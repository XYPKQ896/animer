import { api } from '../../api.js';
import { showToast } from '../../components/toast.js';
import {
  blobToBase64,
  buildScreenshotFilename,
  canvasToPngBlob,
  renderScreenshotCanvas,
} from '../../player/screenshotEngine.js';

export function createScreenshotController(ctx) {
  const { container, animeTitle, dmkConfig, playbackPrefs, dom, state } = ctx;
  const {
    stage,
    video,
    canvas: danmakuCanvas,
    screenshotFlash,
    ctrlScreenshotBtn,
    ctrlScreenshotMenuBtn,
    screenshotPopover,
  } = dom;

  let mode = playbackPrefs.screenshotMode === 'clean' ? 'clean' : 'composite';
  let saveToDisk = Boolean(playbackPrefs.screenshotSaveToDisk);
  let isCapturing = false;
  let flashTimer = null;

  ctx.popovers?.register('screenshot', {
    popoverEl: screenshotPopover,
    anchorEl: ctrlScreenshotMenuBtn || ctrlScreenshotBtn,
    cap: 280,
    onOpen: () => syncUI(),
  });

  function syncUI() {
    const modeLabel = mode === 'clean' ? '纯净画面' : '含弹幕/字幕';
    if (ctrlScreenshotBtn) {
      ctrlScreenshotBtn.title = `一键截图 · ${modeLabel} (G)，Shift+G 切换模式`;
    }
    const badge = container.querySelector('#screenshot-mode-badge');
    if (badge) {
      badge.textContent = modeLabel;
      badge.classList.toggle('active', mode === 'composite');
    }
    screenshotPopover?.querySelectorAll('[data-shot-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-shot-mode') === mode);
    });
    const saveChk = container.querySelector('#screenshot-save-disk');
    if (saveChk) saveChk.checked = saveToDisk;
  }

  function triggerFlash() {
    if (!screenshotFlash) return;
    screenshotFlash.classList.remove('active');
    void screenshotFlash.offsetWidth;
    screenshotFlash.classList.add('active');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => screenshotFlash.classList.remove('active'), 220);
  }

  function setMode(nextMode, { persist = true, showFeedback = true } = {}) {
    mode = nextMode === 'clean' ? 'clean' : 'composite';
    playbackPrefs.screenshotMode = mode;
    syncUI();
    if (persist) {
      api.updateSettings({ screenshotMode: mode }).catch(() => {});
    }
    if (showFeedback) {
      ctx.controls?.showOsd(`截图模式：${mode === 'clean' ? '纯净画面' : '合成画面（含弹幕/字幕）'}`);
    }
  }

  function toggleMode() {
    setMode(mode === 'clean' ? 'composite' : 'clean');
  }

  function triggerBrowserDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function copyBlobToClipboard(blob) {
    // 1. Native macOS Animer.app NSPasteboard bridge (most reliable, works in WKWebView without gesture expiry)
    if (typeof window.__ANIMER_COPY_PNG_BASE64__ === 'function') {
      try {
        const b64 = await blobToBase64(blob);
        const res = await window.__ANIMER_COPY_PNG_BASE64__(b64);
        if (res?.ok) return { copied: true, channel: 'macos-pasteboard' };
      } catch {
        // fall through to Web Clipboard API
      }
    }

    // 2. Standard browser Async Clipboard API
    if (typeof navigator !== 'undefined' && navigator.clipboard?.write && typeof window.ClipboardItem === 'function') {
      try {
        await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })]);
        return { copied: true, channel: 'web-clipboard' };
      } catch {
        // fall through to download
      }
    }

    return { copied: false, channel: 'none' };
  }

  async function captureScreenshot({ modeOverride = null } = {}) {
    if (isCapturing || state.isDestroyed) return null;
    const useMode = modeOverride === 'clean' || modeOverride === 'composite' ? modeOverride : mode;
    isCapturing = true;
    try {
      const rendered = renderScreenshotCanvas({
        video,
        superResEngine: ctx.mediaEffects?.superResEngine || null,
        danmakuCanvas,
        danmakuEnabled: Boolean(dmkConfig.enabled),
        subtitleEngine: ctx.subtitles?.subtitleEngine || null,
        stageEl: stage,
        mode: useMode,
      });

      triggerFlash();
      const blob = await canvasToPngBlob(rendered.canvas);
      const epNum = state.currentEpisode?.number || 1;
      const fileName = buildScreenshotFilename(animeTitle, epNum, video.currentTime || 0, useMode);

      const [clipRes, diskRes] = await Promise.all([
        copyBlobToClipboard(blob),
        saveToDisk
          ? api.saveScreenshotPng(blob, fileName).catch((err) => ({ ok: false, error: err.message }))
          : Promise.resolve(null),
      ]);

      let downloaded = false;
      if (!clipRes.copied && !diskRes?.ok) {
        triggerBrowserDownload(blob, fileName);
        downloaded = true;
      }

      const modeTag = useMode === 'clean' ? '纯净截图' : '合成截图';
      const detailParts = [`${rendered.width}×${rendered.height}`];
      if (rendered.usedSuperRes) detailParts.push('含超分');
      if (useMode === 'composite' && rendered.includedDanmaku) detailParts.push('含弹幕');
      if (useMode === 'composite' && rendered.includedSubtitles) detailParts.push('含字幕');

      let summary = '';
      if (clipRes.copied && diskRes?.ok) {
        summary = `${modeTag}已复制剪贴板并保存本地（${detailParts.join(' · ')}）`;
      } else if (clipRes.copied) {
        summary = `${modeTag}已复制至剪贴板（${detailParts.join(' · ')}）`;
      } else if (diskRes?.ok) {
        summary = `${modeTag}已保存至 ${diskRes.fileName}（${detailParts.join(' · ')}）`;
      } else if (downloaded) {
        summary = `${modeTag}已下载 ${fileName}（${detailParts.join(' · ')}）`;
      }

      ctx.controls?.showOsd(clipRes.copied ? `${modeTag}已复制` : `${modeTag}已保存`);
      showToast(summary, {
        duration: 4000,
        ...(diskRes?.ok
          ? {
              actionLabel: '打开目录',
              onAction: () => api.openScreenshotsDir().catch(() => {}),
            }
          : {
              actionLabel: useMode === 'clean' ? '改用合成截图' : '改用纯净截图',
              onAction: () => setMode(useMode === 'clean' ? 'composite' : 'clean'),
            }),
      });

      return { ...rendered, fileName, clipRes, diskRes, downloaded };
    } catch (err) {
      showToast(`截图失败：${err.message || '未知错误'}`);
      return null;
    } finally {
      isCapturing = false;
    }
  }

  ctrlScreenshotBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    captureScreenshot();
  });

  ctrlScreenshotMenuBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    ctx.popovers?.toggle('screenshot');
  });

  screenshotPopover?.querySelectorAll('[data-shot-mode]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetMode = btn.getAttribute('data-shot-mode');
      setMode(targetMode);
      ctx.popovers?.close('screenshot');
    });
  });

  container.querySelector('#screenshot-capture-now')?.addEventListener('click', (e) => {
    e.stopPropagation();
    ctx.popovers?.close('screenshot');
    captureScreenshot();
  });

  container.querySelector('#screenshot-save-disk')?.addEventListener('change', (e) => {
    saveToDisk = Boolean(e.target.checked);
    playbackPrefs.screenshotSaveToDisk = saveToDisk;
    api.updateSettings({ screenshotSaveToDisk: saveToDisk }).catch(() => {});
  });

  container.querySelector('#screenshot-open-dir-btn')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      const res = await api.openScreenshotsDir();
      if (res?.ok) showToast(`已打开截图目录：${res.path}`);
      else showToast(res?.path ? `截图目录：${res.path}` : '未能打开截图目录');
    } catch (err) {
      showToast(`打开目录失败：${err.message}`);
    }
  });

  syncUI();

  return {
    captureScreenshot,
    setMode,
    toggleMode,
    getMode: () => mode,
    syncUI,
    destroy() {
      clearTimeout(flashTimer);
    },
  };
}
