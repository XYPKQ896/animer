import { api, formatTime } from '../../api.js';
import { showToast } from '../../components/toast.js';

/**
 * Pure OP/ED skip evaluator — used both by the player runtime and unit tests.
 */
export function evaluateSkipMarkers({
  currentTime = 0,
  duration = 0,
  markers = null,
  defaultSkipOpSeconds = 85,
  defaultAutoSkipEdSeconds = 0,
  showSkipOpPill = true,
  opSkipped = false,
  edSkipped = false,
} = {}) {
  const cur = Number(currentTime || 0);
  const dur = Number(duration || 0);
  const m = markers && typeof markers === 'object' ? markers : null;

  let showOpPill = false;
  let opTargetSec = 0;
  let opLabel = `+${defaultSkipOpSeconds}s`;
  let shouldAutoSkipOp = false;
  let shouldAutoSkipEd = false;

  const hasCustomOp = Boolean(m && Number(m.op_end || 0) - Number(m.op_start || 0) >= 5);
  if (hasCustomOp) {
    const opStart = Math.max(0, Number(m.op_start || 0));
    const opEnd = Number(m.op_end || 0);
    if (!opSkipped && cur >= Math.max(0, opStart - 0.8) && cur < opEnd - 0.8 && (dur <= 0 || opEnd < dur - 1)) {
      opTargetSec = opEnd;
      opLabel = `跳至 ${formatTime(opEnd)}`;
      if (m.auto_skip_op) {
        shouldAutoSkipOp = true;
      } else if (showSkipOpPill) {
        showOpPill = true;
      }
    }
  } else if (
    showSkipOpPill &&
    !opSkipped &&
    dur > defaultSkipOpSeconds + 20 &&
    cur >= 1 &&
    cur <= defaultSkipOpSeconds + 45
  ) {
    showOpPill = true;
    opTargetSec = Math.min(dur - 1, cur + defaultSkipOpSeconds);
    opLabel = `+${defaultSkipOpSeconds}s`;
  }

  const hasCustomEdStart = Boolean(m && Number(m.ed_start || 0) >= 60);
  const hasCustomEdDur = Boolean(m && Number(m.ed_duration || 0) >= 10);

  if (!edSkipped) {
    if (hasCustomEdStart) {
      if (m.auto_skip_ed && cur >= Number(m.ed_start) && (dur <= 0 || cur < dur - 2)) {
        shouldAutoSkipEd = true;
      }
    } else if (hasCustomEdDur) {
      const edDur = Number(m.ed_duration);
      if (m.auto_skip_ed && dur > edDur + 90 && dur - cur <= edDur && dur - cur > 2) {
        shouldAutoSkipEd = true;
      }
    } else if (
      defaultAutoSkipEdSeconds > 0 &&
      dur > defaultAutoSkipEdSeconds + 120 &&
      dur - cur <= defaultAutoSkipEdSeconds &&
      dur - cur > 3
    ) {
      shouldAutoSkipEd = true;
    }
  }

  return {
    showOpPill,
    opTargetSec,
    opLabel,
    shouldAutoSkipOp,
    shouldAutoSkipEd,
    hasCustomOp,
    hasCustomEd: hasCustomEdStart || hasCustomEdDur,
  };
}

function parseSecondsInput(raw) {
  const txt = String(raw ?? '').trim();
  if (!txt) return 0;
  if (txt.includes(':')) {
    const parts = txt.split(':').map((p) => Number(p));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  const n = Number(txt);
  return Number.isFinite(n) && n >= 0 ? Math.min(7200, Math.round(n)) : 0;
}

export function createSkipMarkersController(ctx) {
  const { container, animeId, playbackPrefs, dom, state } = ctx;
  const { video, ctrlSkipConfigBtn, skipPopover, skipOpFloatingBtn } = dom;

  let markers = state.skipMarkers || null;

  ctx.popovers?.register('skip', {
    popoverEl: skipPopover,
    anchorEl: ctrlSkipConfigBtn,
    cap: 360,
    onOpen: () => syncUI(),
  });

  function hasConfiguredMarkers(m = markers) {
    if (!m) return false;
    return Number(m.op_end || 0) > Number(m.op_start || 0) || Number(m.ed_start || 0) >= 60 || Number(m.ed_duration || 0) >= 10;
  }

  function syncUI() {
    const configured = hasConfiguredMarkers();
    ctrlSkipConfigBtn?.classList.toggle('active', configured);
    const badge = container.querySelector('#skip-markers-status');
    if (badge) {
      badge.classList.toggle('active', configured);
      badge.textContent = configured ? '已按番记忆' : '全局默认';
    }

    const opStartEl = container.querySelector('#skip-op-start');
    const opEndEl = container.querySelector('#skip-op-end');
    const edStartEl = container.querySelector('#skip-ed-start');
    const autoOpEl = container.querySelector('#skip-auto-op');
    const autoEdEl = container.querySelector('#skip-auto-ed');
    if (opStartEl) opStartEl.value = markers?.op_start ? String(Math.round(markers.op_start)) : '';
    if (opEndEl) opEndEl.value = markers?.op_end ? String(Math.round(markers.op_end)) : '';
    if (edStartEl) edStartEl.value = markers?.ed_start ? String(Math.round(markers.ed_start)) : '';
    if (autoOpEl) autoOpEl.checked = Boolean(markers?.auto_skip_op);
    if (autoEdEl) autoEdEl.checked = Boolean(markers?.auto_skip_ed);

    const hintEl = container.querySelector('#skip-markers-preview');
    if (hintEl) {
      const opText =
        markers && Number(markers.op_end || 0) > Number(markers.op_start || 0)
          ? `OP ${formatTime(markers.op_start)} → ${formatTime(markers.op_end)}`
          : `OP 默认 +${playbackPrefs.skipOpSeconds}s`;
      const edText =
        markers && Number(markers.ed_start || 0) >= 60
          ? `ED ${formatTime(markers.ed_start)} 起`
          : playbackPrefs.autoSkipEdSeconds > 0
            ? `ED 末尾 ${playbackPrefs.autoSkipEdSeconds}s`
            : 'ED 未设置';
      hintEl.textContent = `${opText} · ${edText}`;
    }
  }

  function readDraftFromInputs() {
    const opStart = parseSecondsInput(container.querySelector('#skip-op-start')?.value);
    const opEnd = parseSecondsInput(container.querySelector('#skip-op-end')?.value);
    const edStart = parseSecondsInput(container.querySelector('#skip-ed-start')?.value);
    const autoSkipOp = Boolean(container.querySelector('#skip-auto-op')?.checked);
    const autoSkipEd = Boolean(container.querySelector('#skip-auto-ed')?.checked);
    return {
      op_start: opStart,
      op_end: opEnd,
      ed_start: edStart,
      ed_duration: 0,
      auto_skip_op: autoSkipOp,
      auto_skip_ed: autoSkipEd,
    };
  }

  async function saveDraft() {
    if (state.isLocalMode) {
      markers = readDraftFromInputs();
      state.skipMarkers = markers;
      syncUI();
      showToast('已应用本片临时片头片尾时间点');
      return;
    }
    const draft = readDraftFromInputs();
    if (draft.op_end > 0 && draft.op_end <= draft.op_start) {
      showToast('片头结束时间必须大于片头开始时间');
      return;
    }
    try {
      const res = await api.saveAnimeSkipMarkers(animeId, draft);
      markers = res.markers || draft;
      state.skipMarkers = markers;
      state.opSkippedThisEp = false;
      state.edAutoSkippedThisEp = false;
      syncUI();
      showToast('已保存本番专属片头/片尾跳过时间点（将随 iCloud 同步）');
      ctx.popovers?.close('skip');
    } catch (err) {
      showToast(`保存失败：${err.message}`);
    }
  }

  async function resetMarkers() {
    if (state.isLocalMode) {
      markers = null;
      state.skipMarkers = null;
      syncUI();
      showToast('已恢复默认跳过设置');
      return;
    }
    try {
      await api.deleteAnimeSkipMarkers(animeId);
      markers = null;
      state.skipMarkers = null;
      syncUI();
      showToast('已清除本番专属片头/片尾标记，恢复全局默认');
    } catch (err) {
      showToast(`清除失败：${err.message}`);
    }
  }

  function performManualSkipOp() {
    state.opSkippedThisEp = true;
    skipOpFloatingBtn?.classList.add('hidden');
    const cur = Number(video.currentTime || 0);
    const dur = Number(video.duration || 0);
    const hasCustomOp = Boolean(markers && Number(markers.op_end || 0) - Number(markers.op_start || 0) >= 5);
    if (hasCustomOp && cur < Number(markers.op_end) - 1 && (dur <= 0 || Number(markers.op_end) < dur - 1)) {
      video.currentTime = Number(markers.op_end);
      ctx.controls?.showOsd(`已跳过片头 → ${formatTime(markers.op_end)}`);
      ctx.controls?.updateTimeUI({ force: true });
      ctx.progressFav?.scheduleDebouncedProgressPersist();
      return;
    }
    ctx.controls?.seekBy(playbackPrefs.skipOpSeconds);
  }

  ctrlSkipConfigBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    ctx.popovers?.toggle('skip');
  });

  container.querySelector('#skip-set-op-start')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const sec = Math.max(0, Math.floor(Number(video.currentTime || 0)));
    const el = container.querySelector('#skip-op-start');
    if (el) el.value = String(sec);
    showToast(`已记录当前时间 ${formatTime(sec)} 为片头起点`);
  });

  container.querySelector('#skip-set-op-end')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const sec = Math.max(0, Math.floor(Number(video.currentTime || 0)));
    const el = container.querySelector('#skip-op-end');
    if (el) el.value = String(sec);
    showToast(`已记录当前时间 ${formatTime(sec)} 为片头终点`);
  });

  container.querySelector('#skip-set-ed-start')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const sec = Math.max(0, Math.floor(Number(video.currentTime || 0)));
    const el = container.querySelector('#skip-ed-start');
    if (el) el.value = String(sec);
    showToast(`已记录当前时间 ${formatTime(sec)} 为片尾起点`);
  });

  container.querySelector('#skip-save-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    saveDraft();
  });

  container.querySelector('#skip-reset-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    resetMarkers();
  });

  syncUI();

  return {
    getMarkers: () => markers,
    setMarkers(next) {
      markers = next || null;
      state.skipMarkers = markers;
      syncUI();
    },
    syncUI,
    performManualSkipOp,
    destroy() {},
  };
}
