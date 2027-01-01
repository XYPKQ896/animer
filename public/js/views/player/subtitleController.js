import { api, escapeHtml } from '../../api.js';
import { showToast } from '../../components/toast.js';
import {
  decodeSubtitleBuffer,
  parseSubtitleText,
  SubtitleEngine,
} from '../../player/subtitleEngine.js';

const SUB_EXT_RE = /\.(ass|ssa|srt|vtt)$/i;

export function createSubtitleController(ctx) {
  const { container, subConfig, dom, state } = ctx;
  const {
    stage,
    video,
    subtitleOverlay,
    subtitleDropOverlay,
    ctrlSubBtn,
    subPopover,
    subTrackList,
    subStatusBadge,
    speedPopover,
    dmkPopover,
  } = dom;

  const subtitleEngine = new SubtitleEngine(subtitleOverlay, video, subConfig, {
    onChange: () => {
      if (!state.isDestroyed) updateSubtitleUI();
    },
  });
  window.__ANIMER_SUBTITLE_ENGINE__ = subtitleEngine;

  function fitSubtitlePopoverHeight() {
    if (!subPopover || !stage || !ctrlSubBtn) return;
    const stageRect = stage.getBoundingClientRect();
    const anchorRect = ctrlSubBtn.getBoundingClientRect();
    if (!stageRect.height || !anchorRect.height) return;
    const popoverBottomY = anchorRect.bottom - 44;
    const available = Math.max(160, Math.floor(popoverBottomY - stageRect.top - 8));
    subPopover.style.maxHeight = `${Math.min(390, available)}px`;
  }

  function updateSubtitleUI() {
    const dbg = subtitleEngine.getDebugState();
    const tracks = subtitleEngine.getTracks();
    const hasActive = Boolean(dbg.activeTrackId && dbg.enabled && dbg.activeCueCount > 0);

    ctrlSubBtn?.classList.toggle('active', hasActive);

    const toggleBtn = container.querySelector('#sub-toggle-btn');
    if (toggleBtn) {
      toggleBtn.textContent = dbg.enabled ? '隐藏' : '显示';
      toggleBtn.disabled = tracks.length === 0;
    }

    if (subStatusBadge) {
      subStatusBadge.classList.toggle('active', hasActive);
      if (tracks.length === 0) {
        subStatusBadge.textContent = '未加载';
      } else if (!dbg.enabled || !dbg.activeTrackId) {
        subStatusBadge.textContent = '已隐藏';
      } else {
        subStatusBadge.textContent = `${dbg.format.toUpperCase()} · ${dbg.activeCueCount} 条`;
      }
    }

    const offsetLabel = container.querySelector('#sub-val-offset');
    if (offsetLabel) {
      const off = Number(dbg.offsetSec || 0);
      offsetLabel.textContent = `${off > 0 ? '+' : ''}${off.toFixed(1)}s`;
    }

    if (subTrackList) {
      if (tracks.length === 0) {
        subTrackList.innerHTML = `<div style="font-size:11.5px;color:var(--text-tertiary);padding:4px 2px">支持直接拖放 .ass / .srt / .vtt 字幕文件到视频画面上</div>`;
      } else {
        subTrackList.innerHTML = `
          <button type="button" class="sub-track-item ${!dbg.activeTrackId || !dbg.enabled ? 'active' : ''}" data-sub-select="">
            <span>关闭字幕</span>
          </button>
          ${tracks
            .map(
              (t) => `
            <div class="sub-track-item ${dbg.enabled && dbg.activeTrackId === t.id ? 'active' : ''}" data-sub-select="${escapeHtml(t.id)}">
              <span class="sub-track-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>
              <span class="sub-track-meta tabular">${escapeHtml(t.format.toUpperCase())} · ${t.cues.length}</span>
              <button type="button" class="sub-track-del" data-sub-remove="${escapeHtml(t.id)}" title="移除字幕">×</button>
            </div>`
            )
            .join('')}
        `;

        subTrackList.querySelectorAll('[data-sub-select]').forEach((el) => {
          el.addEventListener('click', (e) => {
            e.stopPropagation();
            if (e.target.closest('[data-sub-remove]')) return;
            const id = el.getAttribute('data-sub-select') || '';
            if (!id) {
              subConfig.enabled = false;
              subtitleEngine.updateConfig({ enabled: false });
            } else {
              subConfig.enabled = true;
              subtitleEngine.selectTrack(id);
            }
          });
        });

        subTrackList.querySelectorAll('[data-sub-remove]').forEach((btn) => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            subtitleEngine.removeTrack(btn.getAttribute('data-sub-remove'));
          });
        });
      }
    }

    const subPill = container.querySelector('#player-subtitle-pill');
    if (subPill) {
      if (tracks.length > 0) {
        subPill.classList.remove('hidden');
        subPill.textContent = hasActive
          ? `字幕 · ${dbg.activeTrackName.slice(0, 16)}`
          : '字幕 · 已隐藏';
      } else {
        subPill.classList.add('hidden');
      }
    }
  }

  async function loadSubtitleFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (files.length === 0) return;

    let loadedCount = 0;
    let lastTrack = null;
    for (const file of files) {
      if (file.size > 6 * 1024 * 1024) {
        showToast(`字幕文件过大（超过 6MB）：${file.name}`);
        continue;
      }
      try {
        const buf = await file.arrayBuffer();
        const text = decodeSubtitleBuffer(buf);
        const parsed = parseSubtitleText(text, file.name);
        if (!parsed.cues || parsed.cues.length === 0) {
          showToast(`未能从「${file.name}」解析出有效字幕条目`);
          continue;
        }
        lastTrack = subtitleEngine.addTrack({
          name: file.name,
          format: parsed.format,
          cues: parsed.cues,
          rawText: text,
        });
        loadedCount++;
      } catch (err) {
        showToast(`加载字幕「${file.name}」失败：${err.message}`);
      }
    }

    if (loadedCount > 0 && lastTrack) {
      subConfig.enabled = true;
      showToast(`已加载外挂字幕「${lastTrack.name}」（${lastTrack.format.toUpperCase()} · ${lastTrack.cues.length} 条）`);
    }
  }

  function toggleSubtitle() {
    const tracks = subtitleEngine.getTracks();
    if (tracks.length === 0) {
      openSubtitlePopover();
      showToast('尚未加载外挂字幕，可点击加载或直接拖入 .ass / .srt / .vtt 文件');
      return;
    }
    subConfig.enabled = !subtitleEngine.config.enabled;
    if (subConfig.enabled && !subtitleEngine.getActiveTrack() && tracks[0]) {
      subtitleEngine.selectTrack(tracks[0].id);
    } else {
      subtitleEngine.updateConfig({ enabled: subConfig.enabled });
    }
    api.updateSettings({ subtitleEnabled: subConfig.enabled }).catch(() => {});
    ctx.controls?.showOsd(subConfig.enabled ? '外挂字幕：已开启' : '外挂字幕：已隐藏');
  }

  function openSubtitlePopover() {
    speedPopover.classList.add('hidden');
    dmkPopover.classList.add('hidden');
    ctx.mediaEffects?.closePopovers();
    stage.classList.remove('controls-hidden');
    fitSubtitlePopoverHeight();
    subPopover.classList.remove('hidden');
    updateSubtitleUI();
  }

  function closePopover() {
    subPopover?.classList.add('hidden');
  }

  function getExternalSubtitlePayload() {
    const active = subtitleEngine.getActiveTrack();
    if (!active || !subtitleEngine.config.enabled || !active.rawText) return null;
    return {
      name: active.name,
      format: active.format,
      content: active.rawText,
      offsetSec: subtitleEngine.config.offsetSec || 0,
    };
  }

  // ---- Wire Popover & Drag-and-Drop Events ----
  ctrlSubBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    speedPopover.classList.add('hidden');
    dmkPopover.classList.add('hidden');
    ctx.mediaEffects?.closePopovers();
    const willOpen = subPopover.classList.contains('hidden');
    if (willOpen) fitSubtitlePopoverHeight();
    subPopover.classList.toggle('hidden', !willOpen);
    if (willOpen) updateSubtitleUI();
  });

  container.querySelector('#sub-file-input')?.addEventListener('change', async (e) => {
    await loadSubtitleFiles(e.target.files);
    e.target.value = '';
  });

  container.querySelector('#sub-toggle-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleSubtitle();
  });

  subPopover?.querySelectorAll('[data-sub-shift]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const delta = Number(btn.getAttribute('data-sub-shift'));
      const next = delta === 0 ? 0 : Number(((subtitleEngine.config.offsetSec || 0) + delta).toFixed(1));
      subConfig.offsetSec = next;
      subtitleEngine.setOffset(next);
      ctx.controls?.showOsd(`字幕偏移 ${next > 0 ? '+' : ''}${next.toFixed(1)}s`);
    });
  });

  const bindSubRange = (id, key, labelId, fmt, settingName) => {
    const input = container.querySelector(`#${id}`);
    const label = container.querySelector(`#${labelId}`);
    if (!input || !label) return;
    input.addEventListener('input', () => {
      const val = Number(input.value);
      subConfig[key] = val;
      label.textContent = fmt(val);
      subtitleEngine.updateConfig({ [key]: val });
    });
    input.addEventListener('change', () => {
      api.updateSettings({ [settingName]: subConfig[key] }).catch(() => {});
    });
  };
  bindSubRange('sub-font-size', 'fontSize', 'sub-val-size', (v) => `${v}px`, 'subtitleFontSize');
  bindSubRange('sub-bottom-offset', 'bottomOffset', 'sub-val-bottom', (v) => `${v}%`, 'subtitleBottomOffset');
  bindSubRange('sub-bg-opacity', 'bgOpacity', 'sub-val-bg', (v) => `${Math.round(v * 100)}%`, 'subtitleBgOpacity');

  subPopover?.querySelectorAll('[data-sub-color]').forEach((swatch) => {
    swatch.addEventListener('click', (e) => {
      e.stopPropagation();
      const color = swatch.getAttribute('data-sub-color');
      subConfig.color = color;
      subPopover.querySelectorAll('[data-sub-color]').forEach((s) => s.classList.toggle('active', s === swatch));
      subtitleEngine.updateConfig({ color });
      api.updateSettings({ subtitleColor: color }).catch(() => {});
    });
  });

  container.querySelector('#sub-respect-ass')?.addEventListener('change', (e) => {
    subConfig.respectAssStyle = e.target.checked;
    subtitleEngine.updateConfig({ respectAssStyle: subConfig.respectAssStyle });
    api.updateSettings({ subtitleRespectAssStyle: subConfig.respectAssStyle }).catch(() => {});
  });

  // Drag & drop subtitle files directly onto #video-stage
  let dragCounter = 0;
  const isFileDrag = (e) => Boolean(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));

  const onDragEnter = (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragCounter++;
    subtitleDropOverlay?.classList.remove('hidden');
  };
  const onDragOver = (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (e) => {
    if (!isFileDrag(e)) return;
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) subtitleDropOverlay?.classList.add('hidden');
  };
  const onDrop = async (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragCounter = 0;
    subtitleDropOverlay?.classList.add('hidden');
    const files = Array.from(e.dataTransfer.files || []).filter((f) => SUB_EXT_RE.test(f.name));
    if (files.length === 0) {
      showToast('仅支持拖入 .ass / .ssa / .srt / .vtt 格式的外挂字幕文件');
      return;
    }
    await loadSubtitleFiles(files);
  };

  stage.addEventListener('dragenter', onDragEnter);
  stage.addEventListener('dragover', onDragOver);
  stage.addEventListener('dragleave', onDragLeave);
  stage.addEventListener('drop', onDrop);

  const stageResizeObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          if (!state.isDestroyed && subPopover && !subPopover.classList.contains('hidden')) {
            fitSubtitlePopoverHeight();
          }
        })
      : null;
  stageResizeObserver?.observe(stage);

  updateSubtitleUI();

  function destroy() {
    stage.removeEventListener('dragenter', onDragEnter);
    stage.removeEventListener('dragover', onDragOver);
    stage.removeEventListener('dragleave', onDragLeave);
    stage.removeEventListener('drop', onDrop);
    stageResizeObserver?.disconnect();
    subtitleEngine.destroy();
    if (window.__ANIMER_SUBTITLE_ENGINE__ === subtitleEngine) {
      delete window.__ANIMER_SUBTITLE_ENGINE__;
    }
  }

  return {
    subtitleEngine,
    updateSubtitleUI,
    toggleSubtitle,
    openSubtitlePopover,
    closePopover,
    loadSubtitleFiles,
    getExternalSubtitlePayload,
    destroy,
  };
}
