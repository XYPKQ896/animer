/**
 * Lightweight macOS-grade motion helpers:
 * - Hardware-accelerated sliding indicators (offset-based, immune to ancestor transforms)
 * - Capped stagger choreography for grids & lists
 * - Flicker-free lazy image fade-in
 * - Respects macOS "Reduce Motion" (prefers-reduced-motion)
 */

export function prefersReducedMotion() {
  return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

/**
 * Attach a smoothly gliding indicator pill behind the active button of a
 * segmented control, tab bar, or vertical sidebar nav.
 */
export function initSlidingIndicator(
  container,
  {
    itemSelector = '.segmented-btn',
    activeSelector = '.active',
    indicatorClass = 'segmented-thumb',
    axis = 'x',
  } = {}
) {
  if (!container) {
    return { sync() {}, destroy() {} };
  }

  let thumb = container.querySelector(`:scope > .${indicatorClass}`);
  if (!thumb) {
    thumb = document.createElement('span');
    thumb.className = indicatorClass;
    thumb.setAttribute('aria-hidden', 'true');
    // Append (never prepend) so :first-child rules on child elements stay intact
    container.appendChild(thumb);
  }

  container.classList.add('has-sliding-thumb');
  let rafId = 0;

  function sync(animate = true) {
    if (!container.isConnected) return;
    const activeEl = container.querySelector(`${itemSelector}${activeSelector}`);
    if (!activeEl || activeEl.offsetWidth === 0 || activeEl.offsetHeight === 0) {
      thumb.style.opacity = '0';
      return;
    }

    const x = activeEl.offsetLeft;
    const y = activeEl.offsetTop;
    const w = activeEl.offsetWidth;
    const h = activeEl.offsetHeight;
    const skipTransition = !animate || prefersReducedMotion();

    if (skipTransition) {
      thumb.classList.add('no-transition');
      thumb.style.width = `${w}px`;
      thumb.style.height = `${h}px`;
      thumb.style.transform = axis === 'y'
        ? `translate3d(${x}px, ${y}px, 0)`
        : `translate3d(${x}px, ${y}px, 0)`;
      thumb.style.opacity = '1';
      void thumb.offsetWidth;
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        if (thumb.isConnected) thumb.classList.remove('no-transition');
      });
    } else {
      thumb.classList.remove('no-transition');
      thumb.style.width = `${w}px`;
      thumb.style.height = `${h}px`;
      thumb.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      thumb.style.opacity = '1';
    }
  }

  let observer = null;
  if (typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(() => {
      if (!container.isConnected) {
        observer.disconnect();
        return;
      }
      sync(false);
    });
    observer.observe(container);
  }

  // Initial snap without animation, plus post-layout safety pass
  sync(false);
  requestAnimationFrame(() => {
    if (container.isConnected) sync(false);
  });

  return {
    sync,
    destroy() {
      cancelAnimationFrame(rafId);
      observer?.disconnect();
    },
  };
}

/**
 * Apply subtle capped stagger delays to newly mounted grid cards or list rows.
 */
export function applyStagger(
  parent,
  selector,
  { stepMs = 26, maxItems = 12, baseDelayMs = 0, className = 'stagger-enter' } = {}
) {
  if (!parent || prefersReducedMotion()) return;
  const nodes = parent.querySelectorAll(selector);
  nodes.forEach((el, idx) => {
    const delay = baseDelayMs + Math.min(idx, maxItems) * stepMs;
    el.style.setProperty('--stagger-delay', `${delay}ms`);
    el.classList.add(className);
  });
}

/**
 * Smoothly fade in uncached images on load without flashing cached images.
 */
export function enhanceImageFade(parent, selector = 'img') {
  if (!parent || prefersReducedMotion()) return;
  parent.querySelectorAll(selector).forEach((img) => {
    if (img.complete && img.naturalWidth > 0) {
      img.classList.add('img-loaded');
      return;
    }
    img.classList.add('img-fade-target');
    const done = () => img.classList.add('img-loaded');
    img.addEventListener('load', done, { once: true });
    img.addEventListener('error', done, { once: true });
  });
}

/**
 * Replay a short CSS keyframe animation class cleanly on dynamic text/panel updates.
 */
export function replayAnimation(el, className) {
  if (!el || prefersReducedMotion()) return;
  el.classList.remove(className);
  void el.offsetWidth;
  el.classList.add(className);
}
