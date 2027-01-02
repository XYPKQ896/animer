import { api } from './api.js';
import { hydrateIcons } from './components/icons.js';
import { closeModal, openQuickSearchModal, openShortcutsModal } from './components/modals.js';
import { initSlidingIndicator, replayAnimation } from './components/motion.js';
import { showToast } from './components/toast.js';
import { renderDetailView } from './views/detailView.js';
import { renderLibraryView } from './views/libraryView.js';
import { renderPlayerView } from './views/playerView.js';
import { renderScheduleView } from './views/scheduleView.js';
import { renderSearchView } from './views/searchView.js';
import { renderSettingsView } from './views/settingsView.js';
import { renderSourcesView } from './views/sourcesView.js';
import { renderStatsView } from './views/statsView.js';

const ROUTE_TITLES = {
  schedule: '今日放送',
  search: '搜索发现',
  library: '我的追番',
  stats: '观影报告',
  sources: '动漫源管理',
  settings: '设置',
  detail: '番剧详情',
  player: '播放器',
};

const app = {
  state: {
    route: 'schedule',
    params: {},
    historyStack: [],
    forwardStack: [],
    selectedWeekday: null,
    lastSearchQuery: '',
    activePlaySession: null,
  },
  currentTeardown: null,
  sidebarIndicator: null,
  _hasNavigatedOnce: false,
  navSeq: 0,

  isNavCurrent(token) {
    return this.navSeq === token;
  },

  setTopbarTitle(title) {
    const el = document.getElementById('topbar-title');
    if (el && el.textContent !== title) {
      el.textContent = title;
      replayAnimation(el, 'title-swap');
    }
  },

  updateSourcesCountBadge(count) {
    const badge = document.getElementById('nav-sources-count');
    if (badge) badge.textContent = String(count);
  },

  updateLibraryUpdatesBadge(count) {
    const badge = document.getElementById('nav-library-updates');
    if (!badge) return;
    const n = Math.max(0, Number(count || 0));
    if (n > 0) {
      badge.textContent = n > 99 ? '99+' : `+${n}`;
      badge.classList.remove('hidden');
      badge.title = `${n} 部在看番剧有新集更新`;
    } else {
      badge.textContent = '';
      badge.classList.add('hidden');
    }
  },

  async dispatchEpisodeNotification(notif) {
    if (!notif) return { delivered: false, channel: 'none' };
    const openTarget = () => {
      closeModal();
      if (notif.animeId) {
        api.markEpisodeUpdateSeen(notif.animeId, notif.episode || null);
        this.navigate('player', {
          id: notif.animeId,
          ep: Number(notif.episode || 1),
          sourceId: notif.sourceId || '',
          routeName: notif.routeName || '',
        });
      }
    };

    if (typeof window.__ANIMER_NOTIFY__ === 'function') {
      try {
        const res = await window.__ANIMER_NOTIFY__({
          id: notif.id || `animer-ep-${Date.now()}`,
          title: notif.title || 'Animer 追番更新',
          subtitle: notif.subtitle || '',
          body: notif.body || '点击直达播放页',
          animeId: String(notif.animeId || ''),
          episode: Number(notif.episode || 1),
          sourceId: String(notif.sourceId || ''),
          routeName: String(notif.routeName || ''),
        });
        if (res?.ok) return { delivered: true, channel: 'macos-native', status: res.status };
      } catch {
        // fall through to Web Notification / Toast
      }
    }

    if (typeof window !== 'undefined' && 'Notification' in window) {
      try {
        let perm = window.Notification.permission;
        if (perm === 'default' && notif.isTest) {
          perm = await window.Notification.requestPermission();
        }
        if (perm === 'granted') {
          const n = new window.Notification(notif.title || 'Animer 追番更新', {
            body: [notif.subtitle, notif.body].filter(Boolean).join(' · '),
            icon: '/img/app-icon.png',
          });
          n.onclick = () => {
            window.focus();
            openTarget();
          };
          return { delivered: true, channel: 'web-notification', status: 'granted' };
        }
      } catch {
        // fall through to Toast
      }
    }

    showToast(`${notif.title}${notif.subtitle ? ` · ${notif.subtitle}` : ''}`, {
      duration: 6500,
      actionLabel: '立即观看',
      onAction: openTarget,
    });
    return { delivered: true, channel: 'toast', status: 'fallback' };
  },

  async navigate(route, params = {}, { pushHistory = true } = {}) {
    const navToken = ++this.navSeq;
    if (typeof this.currentTeardown === 'function') {
      try {
        this.currentTeardown();
      } catch {
        // ignore teardown errors
      }
      this.currentTeardown = null;
    }

    if (pushHistory && this.state.route && (this.state.route !== route || JSON.stringify(this.state.params) !== JSON.stringify(params))) {
      this.state.historyStack.push({ route: this.state.route, params: this.state.params });
      if (this.state.historyStack.length > 30) this.state.historyStack.shift();
      this.state.forwardStack = [];
    }

    this.state.route = route;
    this.state.params = params;

    // Update URL hash for reloadability
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const nextHash = `#/${route}${qs.toString() ? `?${qs.toString()}` : ''}`;
    if (window.location.hash !== nextHash) {
      window.history.replaceState(null, '', nextHash);
    }

    // Highlight sidebar item
    const activeNavRoute = route === 'detail' || route === 'player' ? '' : route;
    document.querySelectorAll('.sidebar-nav .nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-route') === activeNavRoute);
    });
    this.sidebarIndicator?.sync(Boolean(this._hasNavigatedOnce));
    this._hasNavigatedOnce = true;

    // Show back button on sub-views
    const backBtn = document.getElementById('topbar-back-btn');
    if (backBtn) {
      const showBack = route === 'detail' || route === 'player' || this.state.historyStack.length > 0;
      backBtn.classList.toggle('hidden', !showBack);
    }

    this.setTopbarTitle(ROUTE_TITLES[route] || 'Animer');

    const viewport = document.getElementById('viewport');
    viewport.scrollTop = 0;

    let teardown = null;
    if (route === 'schedule') {
      await renderScheduleView(viewport, this, params);
    } else if (route === 'search') {
      await renderSearchView(viewport, this, params);
    } else if (route === 'library') {
      await renderLibraryView(viewport, this, params);
    } else if (route === 'stats') {
      await renderStatsView(viewport, this, params);
    } else if (route === 'sources') {
      await renderSourcesView(viewport, this, params);
    } else if (route === 'settings') {
      teardown = await renderSettingsView(viewport, this, params);
    } else if (route === 'detail') {
      await renderDetailView(viewport, this, params);
    } else if (route === 'player') {
      teardown = await renderPlayerView(viewport, this, params);
    } else {
      await renderScheduleView(viewport, this, params);
    }

    if (this.navSeq === navToken) {
      this.currentTeardown = typeof teardown === 'function' ? teardown : null;
    } else if (typeof teardown === 'function') {
      try {
        teardown();
      } catch {
        // ignore stale teardown
      }
    }
  },

  goBack() {
    if (this.state.historyStack.length > 0) {
      const prev = this.state.historyStack.pop();
      if (this.state.route) {
        this.state.forwardStack.push({ route: this.state.route, params: this.state.params });
        if (this.state.forwardStack.length > 30) this.state.forwardStack.shift();
      }
      this.navigate(prev.route, prev.params, { pushHistory: false });
      return;
    }
    if (this.state.route === 'player' && this.state.params?.id) {
      this.state.forwardStack.push({ route: this.state.route, params: this.state.params });
      this.navigate('detail', { id: this.state.params.id }, { pushHistory: false });
      return;
    }
    if (this.state.route !== 'schedule') {
      this.state.forwardStack.push({ route: this.state.route, params: this.state.params });
      this.navigate('schedule', {}, { pushHistory: false });
    }
  },

  goForward() {
    if (this.state.forwardStack.length === 0) return;
    const next = this.state.forwardStack.pop();
    if (this.state.route) {
      this.state.historyStack.push({ route: this.state.route, params: this.state.params });
      if (this.state.historyStack.length > 30) this.state.historyStack.shift();
    }
    this.navigate(next.route, next.params, { pushHistory: false });
  },
};

function parseInitialHash() {
  const hash = window.location.hash || '#/schedule';
  const clean = hash.replace(/^#\/?/, '');
  const [routePart, queryPart] = clean.split('?');
  const route = routePart || 'schedule';
  const params = {};
  if (queryPart) {
    const sp = new URLSearchParams(queryPart);
    for (const [k, v] of sp.entries()) params[k] = v;
  }
  return { route, params };
}

async function bootstrap() {
  hydrateIcons(document);

  // Detect native macOS WKWebView shell for seamless traffic light inset spacing
  if (window.__ANIMER_NATIVE_MACOS__ || navigator.userAgent.includes('AnimerMacApp')) {
    document.documentElement.classList.add('macos-native-window');
  }

  // Fluid macOS sidebar active pill indicator
  app.sidebarIndicator = initSlidingIndicator(document.querySelector('.sidebar-nav'), {
    itemSelector: '.nav-item',
    activeSelector: '.active',
    indicatorClass: 'nav-active-indicator',
    axis: 'y',
  });

  // Sidebar navigation (top-level sections reset sub-page back stack)
  document.querySelectorAll('.sidebar-nav .nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      app.state.historyStack = [];
      app.navigate(btn.getAttribute('data-route'), {}, { pushHistory: false });
    });
  });

  document.getElementById('brand-home-btn')?.addEventListener('click', () => {
    app.state.historyStack = [];
    app.navigate('schedule', {}, { pushHistory: false });
  });
  document.getElementById('topbar-back-btn')?.addEventListener('click', () => app.goBack());
  document.getElementById('quick-search-trigger')?.addEventListener('click', () =>
    openQuickSearchModal((r, p) => app.navigate(r, p))
  );
  document.getElementById('shortcuts-help-btn')?.addEventListener('click', () => openShortcutsModal());

  // Native macOS Always-on-Top window pin button
  const pinBtn = document.getElementById('topbar-pin-btn');
  if (pinBtn && typeof window.__ANIMER_SET_ALWAYS_ON_TOP__ === 'function') {
    pinBtn.classList.remove('hidden');
    window.__ANIMER_ON_PIN_CHANGE__ = (pinned) => {
      const active = Boolean(pinned);
      pinBtn.classList.toggle('is-pinned', active);
      pinBtn.title = active ? '取消窗口置顶 (⌘⌥T)' : '窗口置顶 (⌘⌥T)';
      showToast(active ? '窗口已置顶（悬浮于其他应用上方）' : '已取消窗口置顶');
    };
    pinBtn.addEventListener('click', () => {
      window.__ANIMER_SET_ALWAYS_ON_TOP__(!window.__ANIMER_ALWAYS_ON_TOP__);
    });
  }

  // Native macOS backend crash auto-recovery & system wake hooks
  window.__ANIMER_ON_BACKEND_RECOVERY__ = (phase, attempt = 1) => {
    if (phase === 'restarting') {
      showToast(`本地服务意外中断，正在自动恢复（第 ${attempt} 次尝试）…`, { duration: 4000 });
    }
  };
  window.__ANIMER_OPEN_SETTINGS__ = () => {
    closeModal();
    app.navigate('settings', {}, { pushHistory: true });
  };
  window.__ANIMER_NAV_BACK__ = () => app.goBack();
  window.__ANIMER_NAV_FORWARD__ = () => app.goForward();
  window.__ANIMER_ON_NOTIFICATION_CLICK__ = (payload) => {
    if (!payload || !payload.animeId) return;
    closeModal();
    api.markEpisodeUpdateSeen(payload.animeId, payload.episode || null).then((r) => {
      if (r && typeof r.unseenTotal === 'number') app.updateLibraryUpdatesBadge(r.unseenTotal);
    });
    app.navigate('player', {
      id: String(payload.animeId),
      ep: Number(payload.episode || 1),
      sourceId: String(payload.sourceId || ''),
      routeName: String(payload.routeName || ''),
    });
  };
  const pollEpisodeUpdates = async () => {
    try {
      const res = await api.getEpisodeUpdates(true);
      app.updateLibraryUpdatesBadge(res?.unseenTotal || 0);
      if (res?.enabled && Array.isArray(res.pendingNotifications)) {
        for (const notif of res.pendingNotifications) {
          await app.dispatchEpisodeNotification(notif);
        }
      }
    } catch {
      // ignore offline or transient poll error
    }
  };
  window.__ANIMER_POLL_EPISODE_UPDATES__ = pollEpisodeUpdates;
  window.__ANIMER_ON_SYSTEM_WAKE__ = (phase) => {
    if (phase !== 'healthy') return;
    api
      .health()
      .then((health) => {
        app.updateSourcesCountBadge(health.sourcesCount || 0);
        const dot = document.getElementById('server-status-dot');
        const txt = document.getElementById('server-status-text');
        if (dot) dot.className = 'status-dot ok';
        if (txt) txt.textContent = `代理就绪 · ${health.storageEngine === 'sqlite' ? 'SQLite' : 'JSON'}`;
      })
      .catch(() => {});
    pollEpisodeUpdates();
  };

  // Global macOS & Web shortcuts: Cmd+K search, Cmd+, settings, Cmd+[/] back/forward, Esc close modal
  document.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openQuickSearchModal((r, p) => app.navigate(r, p));
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === ',') {
      e.preventDefault();
      window.__ANIMER_OPEN_SETTINGS__();
      return;
    }
    if (!isTyping && ((e.metaKey && e.key === '[') || (e.altKey && e.key === 'ArrowLeft'))) {
      e.preventDefault();
      app.goBack();
      return;
    }
    if (!isTyping && ((e.metaKey && e.key === ']') || (e.altKey && e.key === 'ArrowRight'))) {
      e.preventDefault();
      app.goForward();
      return;
    }
    if (e.key === 'Escape') {
      const modalRoot = document.getElementById('modal-root');
      if (modalRoot && !modalRoot.classList.contains('hidden')) {
        closeModal();
      }
    }
  });

  // Mouse side buttons (Back / Forward)
  document.addEventListener('mouseup', (e) => {
    if (e.button === 3) {
      e.preventDefault();
      app.goBack();
    } else if (e.button === 4) {
      e.preventDefault();
      app.goForward();
    }
  });

  // Live hashchange support for direct URL / deep-link navigation
  window.addEventListener('hashchange', () => {
    const parsed = parseInitialHash();
    if (parsed.route === app.state.route && JSON.stringify(parsed.params) === JSON.stringify(app.state.params)) {
      return;
    }
    app.navigate(parsed.route, parsed.params, { pushHistory: true });
  });

  // Run backend health check and initial route render in parallel for faster startup
  const healthPromise = api
    .health()
    .then((health) => {
      app.updateSourcesCountBadge(health.sourcesCount || 0);
      const pillText = document.getElementById('server-status-text');
      if (pillText) {
        pillText.textContent = `代理就绪 · ${health.storageEngine === 'sqlite' ? 'SQLite' : 'JSON'}`;
      }
    })
    .catch(() => {
      const dot = document.getElementById('server-status-dot');
      const txt = document.getElementById('server-status-text');
      if (dot) dot.className = 'status-dot error';
      if (txt) txt.textContent = '本地服务未连接';
    });

  // Navigate to initial route immediately without waiting on /api/health
  const { route, params } = parseInitialHash();
  await Promise.all([app.navigate(route, params, { pushHistory: false }), healthPromise]);

  // Idle background warmup so switching to Library / Sources / Settings is instant (0ms)
  setTimeout(() => {
    Promise.allSettled([
      api.listSources(),
      api.getSettings(),
      api.getExternalPlayers(),
      api.listFavorites('all'),
    ]).catch(() => {});
  }, 700);

  // Silent background update check (never blocks startup or pops errors when offline)
  setTimeout(async () => {
    pollEpisodeUpdates();
    setInterval(pollEpisodeUpdates, 3 * 60 * 1000);
    try {
      const { settings } = await api.getSettings();
      if (settings.autoCheckUpdates === false) return;
      const upd = await api.checkUpdate();
      const badge = document.getElementById('nav-update-badge');
      if (upd.status === 'available' && upd.latest?.version) {
        if (badge) badge.classList.remove('hidden');
        showToast(`发现新版本 v${upd.latest.version}，支持应用内一键更新`, {
          duration: 6000,
          actionLabel: '前往更新',
          onAction: () => {
            app.state.historyStack = [];
            app.navigate('settings', { section: 'update' }, { pushHistory: false });
          },
        });
      } else if (badge) {
        badge.classList.add('hidden');
      }
    } catch {
      // ignore offline or unconfigured repo silently
    }
  }, 1800);
}

bootstrap();
