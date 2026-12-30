import { prefersReducedMotion } from './motion.js';

/**
 * Lightweight macOS-style toast notifications with optional action button.
 */
export function showToast(message, options = {}) {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const { duration = 3200, actionLabel = '', onAction = null } = options;
  const el = document.createElement('div');
  el.className = 'toast';

  const textSpan = document.createElement('span');
  textSpan.textContent = message;
  el.appendChild(textSpan);

  let dismissed = false;
  let timer = null;

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    clearTimeout(timer);
    if (prefersReducedMotion()) {
      el.remove();
      return;
    }
    el.classList.add('toast-leaving');
    setTimeout(() => el.remove(), 190);
  };

  if (actionLabel && typeof onAction === 'function') {
    const btn = document.createElement('button');
    btn.className = 'toast-action';
    btn.textContent = actionLabel;
    btn.addEventListener('click', () => {
      onAction();
      dismiss();
    });
    el.appendChild(btn);
  }

  container.appendChild(el);
  timer = setTimeout(dismiss, duration);

  return dismiss;
}
