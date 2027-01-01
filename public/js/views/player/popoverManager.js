/**
 * Unified Player Popover Manager.
 * Enforces mutual exclusion across all player control popovers (Speed, Danmaku,
 * Super-Resolution, Audio DSP, External Subtitles) and dynamically fits each
 * popover's maxHeight & maxWidth inside #video-stage via one shared ResizeObserver.
 */

export function computePopoverMaxHeight({
  stageTop = 0,
  stageHeight = 0,
  anchorBottom = 0,
  bottomOffset = 44,
  topMargin = 8,
  cap = 420,
  minHeight = 140,
} = {}) {
  const fromAnchor = Math.floor(anchorBottom - bottomOffset - stageTop - topMargin);
  const fromStage =
    stageHeight > 0 ? Math.floor(stageHeight - bottomOffset - topMargin - 8) : fromAnchor;
  const available = stageHeight > 0 && fromAnchor > 0 ? Math.min(fromAnchor, fromStage) : fromAnchor > 0 ? fromAnchor : fromStage;
  if (!Number.isFinite(available) || available <= 0) return cap;
  return Math.max(minHeight, Math.min(cap, available));
}

export function createPopoverManager(stage) {
  const registry = new Map(); // id -> { popoverEl, anchorEl, cap, bottomOffset, onOpen, onClose }
  let isDestroyed = false;

  function fit(id) {
    const entry = registry.get(id);
    if (!entry?.popoverEl || !stage) return;
    const stageRect = stage.getBoundingClientRect();
    if (!stageRect.height || !stageRect.width) return;
    const anchorRect = entry.anchorEl ? entry.anchorEl.getBoundingClientRect() : null;
    const maxH = computePopoverMaxHeight({
      stageTop: stageRect.top,
      stageHeight: stageRect.height,
      anchorBottom: anchorRect?.height ? anchorRect.bottom : stageRect.bottom - 10,
      bottomOffset: entry.bottomOffset ?? 44,
      topMargin: 8,
      cap: entry.cap ?? 400,
      minHeight: 140,
    });
    entry.popoverEl.style.maxHeight = `${maxH}px`;
    entry.popoverEl.style.maxWidth = `${Math.max(220, Math.floor(stageRect.width - 16))}px`;
  }

  function fitOpen() {
    if (isDestroyed) return;
    for (const [id, entry] of registry.entries()) {
      if (entry.popoverEl && !entry.popoverEl.classList.contains('hidden')) {
        fit(id);
      }
    }
  }

  function close(id) {
    const entry = registry.get(id);
    if (!entry?.popoverEl) return;
    const wasOpen = !entry.popoverEl.classList.contains('hidden');
    entry.popoverEl.classList.add('hidden');
    if (wasOpen && typeof entry.onClose === 'function') {
      entry.onClose();
    }
  }

  function closeAll(exceptId = null) {
    for (const id of registry.keys()) {
      if (id !== exceptId) close(id);
    }
  }

  function open(id) {
    const entry = registry.get(id);
    if (!entry?.popoverEl) return;
    closeAll(id);
    stage?.classList.remove('controls-hidden');
    fit(id);
    entry.popoverEl.classList.remove('hidden');
    if (typeof entry.onOpen === 'function') {
      entry.onOpen();
    }
  }

  function toggle(id) {
    const entry = registry.get(id);
    if (!entry?.popoverEl) return false;
    if (entry.popoverEl.classList.contains('hidden')) {
      open(id);
      return true;
    }
    close(id);
    return false;
  }

  function isAnyOpen() {
    for (const entry of registry.values()) {
      if (entry.popoverEl && !entry.popoverEl.classList.contains('hidden')) {
        return true;
      }
    }
    return false;
  }

  function register(id, opts) {
    if (!id || !opts?.popoverEl) return;
    registry.set(id, {
      popoverEl: opts.popoverEl,
      anchorEl: opts.anchorEl || null,
      cap: Number(opts.cap || 400),
      bottomOffset: Number(opts.bottomOffset ?? 44),
      onOpen: typeof opts.onOpen === 'function' ? opts.onOpen : null,
      onClose: typeof opts.onClose === 'function' ? opts.onClose : null,
    });
  }

  const onDocClick = (e) => {
    if (isDestroyed) return;
    if (!e.target?.closest?.('.popover-anchor')) {
      closeAll();
    }
  };
  document.addEventListener('click', onDocClick);

  const onWindowResize = () => fitOpen();
  window.addEventListener('resize', onWindowResize);

  const resizeObserver =
    typeof ResizeObserver === 'function' && stage
      ? new ResizeObserver(() => fitOpen())
      : null;
  if (resizeObserver && stage) {
    resizeObserver.observe(stage);
  }

  function destroy() {
    isDestroyed = true;
    document.removeEventListener('click', onDocClick);
    window.removeEventListener('resize', onWindowResize);
    resizeObserver?.disconnect();
    registry.clear();
  }

  return {
    register,
    fit,
    fitOpen,
    open,
    toggle,
    close,
    closeAll,
    isAnyOpen,
    destroy,
  };
}
