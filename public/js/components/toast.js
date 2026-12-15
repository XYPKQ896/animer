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

  if (actionLabel && typeof onAction === 'function') {
    const btn = document.createElement('button');
    btn.className = 'toast-action';
    btn.textContent = actionLabel;
    btn.addEventListener('click', () => {
      onAction();
      el.remove();
    });
    el.appendChild(btn);
  }

  container.appendChild(el);
  const timer = setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 180ms ease';
    setTimeout(() => el.remove(), 200);
  }, duration);

  return () => {
    clearTimeout(timer);
    el.remove();
  };
}
