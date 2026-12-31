/**
 * Shared test helper: automatically attaches X-Animer-Token to fetch() calls
 * targeting a registered local test server origin, exercising the real authenticated
 * API path without weakening production server auth.
 */
const activeTokensByOrigin = new Map();
let originalFetch = null;

function ensureWrappedFetch() {
  if (originalFetch) return;
  originalFetch = globalThis.fetch;
  globalThis.fetch = function authedTestFetch(input, init = {}) {
    const urlStr = typeof input === 'string' ? input : input?.url || '';
    for (const [origin, token] of activeTokensByOrigin.entries()) {
      if (urlStr.startsWith(`${origin}/api/`)) {
        const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
        if (headers.has('x-test-no-auth')) {
          headers.delete('x-test-no-auth');
        } else if (!headers.has('x-animer-token')) {
          headers.set('X-Animer-Token', token);
        }
        return originalFetch.call(this, input, { ...init, headers });
      }
    }
    return originalFetch.call(this, input, init);
  };
}

export function attachTestAuth(t, app, origin) {
  ensureWrappedFetch();
  activeTokensByOrigin.set(origin, app.apiToken);
  t.after(() => {
    activeTokensByOrigin.delete(origin);
    if (activeTokensByOrigin.size === 0 && originalFetch) {
      globalThis.fetch = originalFetch;
      originalFetch = null;
    }
  });
}
