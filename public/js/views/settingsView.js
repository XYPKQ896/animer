import { api, escapeHtml } from '../api.js';
import { icon } from '../components/icons.js';
import { applyStagger, initSlidingIndicator, replayAnimation } from '../components/motion.js';
import { showToast } from '../components/toast.js';
import { AUDIO_PRESET_MAP } from '../player/audioEngine.js';
import { bindDataDiagnosticsController } from './settings/dataDiagnosticsController.js';
import {
  SETTINGS_CATEGORIES,
  buildDanmakuSectionHtml,
  buildDataSectionHtml,
  buildExternalSectionHtml,
  buildMediaSectionHtml,
  buildPlaybackSectionHtml,
  buildSyncSecuritySectionHtml,
  buildUpdateSectionHtml,
  matchesSettingsQuery,
  normalizeSettingsSection,
} from './settings/settingsSections.js';
import { bindSyncSecurityController } from './settings/syncSecurityController.js';
import { bindUpdateController } from './settings/updateController.js';

export const FALLBACK_APP_VERSION = '1.10.0';

export async function renderSettingsView(container, app = null, params = {}) {
  const navToken = app?.navSeq ?? 0;
  const isCurrent = () => (typeof app?.isNavCurrent === 'function' ? app.isNavCurrent(navToken) : true);

  const [
    { settings, dbPath, storageEngine },
    extInfo,
    initialUpdateStatus,
    initialDiag,
    initialBgmMe,
    initialKeychain,
    initialICloud,
  ] = await Promise.all([
    api.getSettings(),
    api.getExternalPlayers(),
    api.getUpdateStatus().catch(() => ({
      status: 'idle',
      currentVersion: FALLBACK_APP_VERSION,
      installMode: 'portable-dir',
      stagedReady: false,
    })),
    api.getDiagnostics(160).catch(() => null),
    api.getBangumiMe(false).catch(() => ({ configured: false, connected: false, user: null })),
    api.getKeychainStatus().catch(() => ({
      supported: false,
      enabled: false,
      service: 'com.xypkq.animer',
      storedKeys: [],
      sqlitePlaintextKeys: [],
    })),
    api.getICloudStatus().catch(() => ({
      available: false,
      syncDir: '',
      isCustomDir: false,
      reason: '无法读取同步状态',
      autoBackup: false,
      includeCustomSources: true,
      latestBackup: null,
      snapshots: [],
    })),
  ]);

  if (!isCurrent()) return null;

  let activeSection = normalizeSettingsSection(params?.section || app?.state?.settingsSection || 'playback');
  if (app?.state) app.state.settingsSection = activeSection;

  let lastSavedAudioMode = settings.audioMode || 'anime';
  let shieldRules = Array.isArray(settings.danmakuShieldRules) ? [...settings.danmakuShieldRules] : [];

  const sectionHtmlMap = {
    playback: buildPlaybackSectionHtml({ settings }),
    media: buildMediaSectionHtml({ settings }),
    danmaku: buildDanmakuSectionHtml({ settings }),
    external: buildExternalSectionHtml({ settings, extInfo }),
    sync: buildSyncSecuritySectionHtml({
      settings,
      bgmMeState: initialBgmMe,
      keychainState: initialKeychain,
      icloudState: initialICloud,
    }),
    data: buildDataSectionHtml({ storageEngine, dbPath, diagState: initialDiag }),
    update: buildUpdateSectionHtml({
      settings,
      updateState: initialUpdateStatus,
      fallbackVersion: FALLBACK_APP_VERSION,
    }),
  };

  container.innerHTML = `
    <div class="page-container settings-page-shell">
      <div class="page-header settings-page-header">
        <div>
          <h1 class="page-title">设置</h1>
          <p class="page-subtitle">macOS 分类导航 · 开关与选项改动即时自动保存，支持跨分类快速检索</p>
        </div>
        <div class="settings-header-actions">
          <span class="settings-save-pill is-idle tabular" id="settings-save-status" role="status" aria-live="polite">
            <span class="settings-save-dot"></span>
            <span id="settings-save-status-text">自动保存已就绪</span>
          </span>
          <button class="btn btn-primary btn-sm" id="save-settings-btn">立即保存</button>
        </div>
      </div>

      <div class="settings-layout">
        <aside class="settings-nav-pane" aria-label="设置分类">
          <div class="settings-search-wrap">
            <span class="settings-search-icon" aria-hidden="true">${icon('search')}</span>
            <input type="text" id="settings-search-input" data-no-autosave="1" class="settings-search-input" placeholder="筛选设置项…" autocomplete="off" />
            <button type="button" id="settings-search-clear" class="settings-search-clear hidden" aria-label="清除筛选">×</button>
          </div>

          <nav class="settings-nav-list" id="settings-nav-list">
            ${SETTINGS_CATEGORIES.map((cat) => {
              const badgeHtml =
                cat.id === 'update'
                  ? `<span class="settings-nav-dot is-accent hidden" id="settings-nav-update-dot" title="有可用更新"></span>`
                  : cat.id === 'sync'
                    ? `<span class="settings-nav-dot is-green hidden" id="settings-nav-sync-dot" title="账号或云同步已就绪"></span>`
                    : '';
              return `
                <button type="button" class="settings-nav-item ${activeSection === cat.id ? 'active' : ''}" data-settings-tab="${cat.id}">
                  <span class="settings-nav-icon">${icon(cat.icon)}</span>
                  <span class="settings-nav-label">${escapeHtml(cat.label)}</span>
                  ${badgeHtml}
                </button>
              `;
            }).join('')}
          </nav>

          <div class="settings-nav-foot">
            <div class="settings-nav-foot-ver tabular">Animer v${escapeHtml(initialUpdateStatus?.currentVersion || FALLBACK_APP_VERSION)}</div>
            <div class="settings-nav-foot-sub">${escapeHtml(storageEngine === 'sqlite' ? 'SQLite WAL 本地存储' : 'JSON 本地存储')}</div>
          </div>
        </aside>

        <div class="settings-content-pane" id="settings-content-pane">
          <div class="settings-search-banner hidden" id="settings-search-banner">
            <span id="settings-search-count"></span>
            <button type="button" class="btn btn-sm" id="settings-search-reset-btn">清除筛选</button>
          </div>

          <div class="empty-state hidden" id="settings-search-empty">
            <div class="empty-state-title">未找到匹配的设置项</div>
            <div>尝试搜索「超分」「弹幕」「IINA」「Bangumi」「iCloud」或「钥匙串」</div>
          </div>

          ${SETTINGS_CATEGORIES.map(
            (cat) => `
              <div class="settings-section-pane ${activeSection === cat.id ? '' : 'hidden'}" data-settings-pane="${cat.id}">
                ${sectionHtmlMap[cat.id] || ''}
              </div>
            `
          ).join('')}
        </div>
      </div>
    </div>
  `;

  // ---- Bind Feature Sub-Controllers ----
  const updateCtrl = bindUpdateController({ container, initialUpdateStatus });
  const syncSecurityCtrl = bindSyncSecurityController({
    container,
    initialBgmMe,
    initialKeychain,
    initialICloud,
  });
  bindDataDiagnosticsController({
    container,
    initialDiag,
    fallbackVersion: FALLBACK_APP_VERSION,
    onReloadView: () => renderSettingsView(container, app, { section: activeSection }),
  });

  // ---- Category Navigation & Cross-Category Search ----
  const navListEl = container.querySelector('#settings-nav-list');
  const searchInputEl = container.querySelector('#settings-search-input');
  const searchClearEl = container.querySelector('#settings-search-clear');
  const searchBannerEl = container.querySelector('#settings-search-banner');
  const searchCountEl = container.querySelector('#settings-search-count');
  const searchEmptyEl = container.querySelector('#settings-search-empty');
  const allPanes = [...container.querySelectorAll('.settings-section-pane')];
  const navButtons = [...container.querySelectorAll('[data-settings-tab]')];
  const navIndicator = initSlidingIndicator(navListEl, {
    itemSelector: '.settings-nav-item',
    activeSelector: '.active',
    indicatorClass: 'settings-nav-indicator',
    axis: 'y',
  });

  function applySectionVisibility({ animate = false } = {}) {
    searchBannerEl?.classList.add('hidden');
    searchEmptyEl?.classList.add('hidden');
    container.querySelectorAll('.settings-row.search-hidden').forEach((r) => r.classList.remove('search-hidden'));
    container.querySelectorAll('.settings-group.hidden').forEach((g) => g.classList.remove('hidden'));

    navButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-settings-tab') === activeSection);
    });
    navIndicator.sync(animate);

    allPanes.forEach((pane) => {
      const isMatch = pane.getAttribute('data-settings-pane') === activeSection;
      pane.classList.toggle('hidden', !isMatch);
      if (isMatch && animate) {
        replayAnimation(pane, 'settings-pane-enter');
      }
    });
  }

  function applySearchFilter(rawQuery) {
    const q = String(rawQuery || '').trim();
    searchClearEl?.classList.toggle('hidden', !q);
    if (!q) {
      applySectionVisibility({ animate: false });
      return;
    }

    let matchRows = 0;
    allPanes.forEach((pane) => {
      let paneHasMatch = false;
      pane.querySelectorAll('.settings-group').forEach((group) => {
        const groupTitle = group.querySelector('.settings-group-title')?.textContent || '';
        let groupHasMatch = false;
        group.querySelectorAll('.settings-row').forEach((row) => {
          const hay = `${groupTitle} ${row.getAttribute('data-keywords') || ''} ${row.textContent || ''}`;
          const hit = matchesSettingsQuery(hay, q);
          row.classList.toggle('search-hidden', !hit);
          if (hit) {
            groupHasMatch = true;
            paneHasMatch = true;
            matchRows += 1;
          }
        });
        group.classList.toggle('hidden', !groupHasMatch);
      });
      pane.classList.toggle('hidden', !paneHasMatch);
    });

    if (searchBannerEl && searchCountEl) {
      searchBannerEl.classList.remove('hidden');
      searchCountEl.textContent = `筛选「${q}」：共找到 ${matchRows} 项匹配设置`;
    }
    searchEmptyEl?.classList.toggle('hidden', matchRows > 0);
  }

  navButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = normalizeSettingsSection(btn.getAttribute('data-settings-tab'));
      activeSection = next;
      if (app?.state) app.state.settingsSection = next;
      if (searchInputEl && searchInputEl.value) {
        searchInputEl.value = '';
        searchClearEl?.classList.add('hidden');
      }
      applySectionVisibility({ animate: true });
      const viewport = document.getElementById('viewport');
      if (viewport) viewport.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  const clearSearch = () => {
    if (searchInputEl) searchInputEl.value = '';
    applySearchFilter('');
    searchInputEl?.focus();
  };
  searchInputEl?.addEventListener('input', (e) => applySearchFilter(e.target.value));
  searchClearEl?.addEventListener('click', clearSearch);
  container.querySelector('#settings-search-reset-btn')?.addEventListener('click', clearSearch);

  // ---- Global Danmaku Shield Rules Editor ----
  const shieldListEl = container.querySelector('#set-shield-list');
  const shieldInputEl = container.querySelector('#set-shield-input');

  function renderShieldList() {
    if (!shieldListEl) return;
    if (shieldRules.length === 0) {
      shieldListEl.innerHTML = `<span style="font-size:12px;color:var(--text-tertiary)">暂无屏蔽规则（示例：输入「剧透」或 <code>/^第一$/</code>）</span>`;
      return;
    }
    shieldListEl.innerHTML = shieldRules
      .map(
        (rule) => `
        <span class="dmk-chip">
          <span>${escapeHtml(rule)}</span>
          <span class="dmk-chip-x" data-set-shield-del="${escapeHtml(rule)}" title="移除">×</span>
        </span>`
      )
      .join('');
    shieldListEl.querySelectorAll('[data-set-shield-del]').forEach((x) => {
      x.addEventListener('click', async () => {
        const target = x.getAttribute('data-set-shield-del');
        shieldRules = shieldRules.filter((r) => r !== target);
        renderShieldList();
        setSavePill('saving', '正在保存…');
        await api
          .updateSettings({ danmakuShieldRules: shieldRules })
          .then(() => setSavePill('saved', '已自动保存'))
          .catch(() => setSavePill('error', '保存失败'));
      });
    });
  }
  renderShieldList();

  const handleAddShield = async () => {
    const val = (shieldInputEl?.value || '').trim();
    if (!val) return;
    if (shieldRules.includes(val)) {
      showToast('该屏蔽规则已存在');
      return;
    }
    shieldRules = [val, ...shieldRules];
    shieldInputEl.value = '';
    renderShieldList();
    setSavePill('saving', '正在保存…');
    await api
      .updateSettings({ danmakuShieldRules: shieldRules })
      .then(() => setSavePill('saved', '已自动保存'))
      .catch(() => setSavePill('error', '保存失败'));
    showToast(`已添加屏蔽规则：${val}`);
  };
  container.querySelector('#set-shield-add-btn')?.addEventListener('click', handleAddShield);
  shieldInputEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleAddShield();
    }
  });

  // ---- Live Range Value Labels ----
  const bindRangeLabel = (inputSel, labelSel, fmt) => {
    container.querySelector(inputSel)?.addEventListener('input', (e) => {
      const lbl = container.querySelector(labelSel);
      if (lbl) lbl.textContent = fmt(Number(e.target.value));
    });
  };
  bindRangeLabel('#set-sr-strength', '#set-sr-strength-val', (v) => `${Math.round(v * 100)}%`);
  bindRangeLabel('#set-sr-denoise', '#set-sr-denoise-val', (v) => `${Math.round(v * 100)}%`);
  bindRangeLabel('#set-audio-boost', '#set-audio-boost-val', (v) => `${Math.round(v * 100)}%`);
  bindRangeLabel('#set-audio-clarity', '#set-audio-clarity-val', (v) => `${Math.round(v * 100)}%`);
  bindRangeLabel('#set-audio-spatial', '#set-audio-spatial-val', (v) => `${Math.round(v * 100)}%`);
  bindRangeLabel('#set-sub-font-size', '#set-sub-font-val', (v) => `${v}px`);
  bindRangeLabel('#set-sub-bg-opacity', '#set-sub-bg-val', (v) => `${Math.round(v * 100)}%`);

  // ---- Instant Auto-Save Engine & Manual Save Flush ----
  const savePillEl = container.querySelector('#settings-save-status');
  const savePillTextEl = container.querySelector('#settings-save-status-text');
  let autoSaveTimer = null;
  let savePillIdleTimer = null;
  let pendingRefreshNative = false;
  let isDirty = false;

  function setSavePill(state, text) {
    if (!savePillEl || !savePillTextEl) return;
    clearTimeout(savePillIdleTimer);
    savePillEl.className = `settings-save-pill tabular is-${state}`;
    savePillTextEl.textContent = text;
    if (state === 'saved') {
      savePillIdleTimer = setTimeout(() => {
        if (savePillEl) savePillEl.className = 'settings-save-pill tabular is-idle';
      }, 2600);
    }
  }

  function collectSettingsPayload() {
    const nextAudioMode = container.querySelector('#set-audio-mode')?.value || 'anime';
    const audioModeChanged = nextAudioMode !== lastSavedAudioMode;
    const presetForMode = AUDIO_PRESET_MAP[nextAudioMode];
    const audioPatch = {
      audioMode: nextAudioMode,
      audioLoudnessNorm: Boolean(container.querySelector('#set-audio-norm')?.checked),
      audioBoost: Number(container.querySelector('#set-audio-boost')?.value ?? 1.0),
      audioClarity: Number(container.querySelector('#set-audio-clarity')?.value ?? 0.3),
      audioSpatial: Number(container.querySelector('#set-audio-spatial')?.value ?? 0.25),
      audioExternalSync: container.querySelector('#set-audio-ext-sync')?.checked !== false,
    };
    if (audioModeChanged && presetForMode) {
      audioPatch.audioEqGains = [...presetForMode.eq];
      audioPatch.audioEqCustomized = false;
    }

    return {
      autoCheckUpdates: container.querySelector('#set-auto-update')?.checked !== false,
      updateRepo: container.querySelector('#set-update-repo')?.value.trim() || 'XYPKQ896/animer',
      updateMirrorPrefix: container.querySelector('#set-update-mirror')?.value.trim() || '',
      updateManifestUrl: container.querySelector('#set-update-manifest')?.value.trim() || '',
      danmakuProvider: container.querySelector('#set-danmaku-provider')?.value || 'auto',
      danmakuSourceBilibili: container.querySelector('#set-dmk-src-bili')?.checked !== false,
      danmakuSourceAnimeko: container.querySelector('#set-dmk-src-animeko')?.checked !== false,
      danmakuSourceTencent: container.querySelector('#set-dmk-src-tencent')?.checked !== false,
      danmakuSourceIqiyi: container.querySelector('#set-dmk-src-iqiyi')?.checked !== false,
      danmakuSourceGamer: container.querySelector('#set-dmk-src-gamer')?.checked !== false,
      danmakuSourceDandan: container.querySelector('#set-dmk-src-dandan')?.checked !== false,
      danmakuChConvert: Number(container.querySelector('#set-dmk-chconvert')?.value ?? 1),
      danmakuMerge: container.querySelector('#set-dmk-merge')?.checked !== false,
      danmakuHeatmapEnabled: container.querySelector('#set-dmk-heatmap')?.checked !== false,
      danmakuShieldRules: shieldRules,
      dandanplayBaseUrl: container.querySelector('#set-dandan-url')?.value.trim() || 'https://api.dandanplay.net',
      dandanplayAppId: container.querySelector('#set-dandan-appid')?.value.trim() || '',
      dandanplayAppSecret: container.querySelector('#set-dandan-secret')?.value.trim() || '',
      iinaPath: container.querySelector('#set-iina-path')?.value.trim() || '',
      mpvPath: container.querySelector('#set-mpv-path')?.value.trim() || '',
      externalPlayerMode: container.querySelector('#set-ext-mode')?.value || 'proxy',
      superResMode: container.querySelector('#set-sr-mode')?.value || 'off',
      superResStrength: Number(container.querySelector('#set-sr-strength')?.value ?? 0.65),
      superResDenoise: Number(container.querySelector('#set-sr-denoise')?.value ?? 0.35),
      superResExternalSync: container.querySelector('#set-sr-ext-sync')?.checked !== false,
      ...audioPatch,
      autoSourceFailover: container.querySelector('#set-auto-failover')?.checked !== false,
      autoTrackFavorites: container.querySelector('#set-auto-track-fav')?.checked !== false,
      playerPlaybackRate: Number(container.querySelector('#set-default-speed')?.value || 1.0),
      skipOpSeconds: Math.max(10, Math.min(300, Number(container.querySelector('#set-skip-op')?.value || 85))),
      showSkipOpPill: container.querySelector('#set-show-skip-op-pill')?.checked !== false,
      autoSkipEdSeconds: Math.max(0, Math.min(240, Number(container.querySelector('#set-auto-skip-ed')?.value || 0))),
      useCdnHlsFallback: container.querySelector('#set-cdn-hls')?.checked !== false,
      subtitleFontSize: Number(container.querySelector('#set-sub-font-size')?.value ?? 24),
      subtitleBgOpacity: Number(container.querySelector('#set-sub-bg-opacity')?.value ?? 0.45),
      subtitleExternalSync: container.querySelector('#set-sub-ext-sync')?.checked !== false,
      episodeWatchEnabled: container.querySelector('#set-ep-watch-enabled')?.checked !== false,
      episodeWatchIntervalMinutes: Math.max(30, Math.min(1440, Number(container.querySelector('#set-ep-watch-interval')?.value || 120))),
      screenshotMode: container.querySelector('#set-screenshot-mode')?.value === 'clean' ? 'clean' : 'composite',
      screenshotSaveToDisk: Boolean(container.querySelector('#set-screenshot-save-disk')?.checked),
      screenshotDir: container.querySelector('#set-screenshot-dir')?.value.trim() || '',
      bangumiToken: container.querySelector('#set-bgm-token')?.value.trim() || '',
      bangumiAutoSync: Boolean(container.querySelector('#set-bgm-auto-sync')?.checked),
      bangumiSyncEpisodes: container.querySelector('#set-bgm-sync-eps')?.checked !== false,
      allowScriptPlugins: Boolean(container.querySelector('#set-allow-script-plugins')?.checked),
      icloudAutoBackup: Boolean(container.querySelector('#set-icloud-auto')?.checked),
      icloudSyncCustomSources: container.querySelector('#set-icloud-sources')?.checked !== false,
      icloudBackupDir: container.querySelector('#set-icloud-dir')?.value.trim() || '',
    };
  }

  async function flushSave({ showManualToast = false, refreshNative = false } = {}) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
    const needNativeRefresh = refreshNative || pendingRefreshNative;
    pendingRefreshNative = false;
    isDirty = false;
    setSavePill('saving', '正在保存…');

    try {
      const payload = collectSettingsPayload();
      await api.updateSettings(payload);
      lastSavedAudioMode = payload.audioMode || lastSavedAudioMode;
      if (needNativeRefresh) {
        await syncSecurityCtrl.refreshNativeStatuses();
      }
      setSavePill('saved', '已自动保存');
      if (showManualToast) {
        showToast('所有设置已保存至本地数据库');
      }
    } catch (err) {
      setSavePill('error', '保存失败');
      showToast(`保存失败：${err.message}`);
    }
  }

  function scheduleAutoSave({ delayMs = 140, refreshNative = false } = {}) {
    isDirty = true;
    if (refreshNative) pendingRefreshNative = true;
    setSavePill('saving', '等待保存…');
    clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      flushSave({ showManualToast: false, refreshNative: pendingRefreshNative });
    }, delayMs);
  }

  const NATIVE_REFRESH_IDS = new Set(['set-bgm-token', 'set-dandan-secret', 'set-icloud-dir']);
  const contentPaneEl = container.querySelector('#settings-content-pane');

  contentPaneEl?.addEventListener('change', (e) => {
    const el = e.target;
    if (!(el instanceof HTMLElement)) return;
    if (el.getAttribute('data-no-autosave') === '1') return;
    if (!el.matches('input, select, textarea')) return;
    const refreshNative = NATIVE_REFRESH_IDS.has(el.id);
    scheduleAutoSave({ delayMs: 120, refreshNative });
  });

  container.querySelector('#save-settings-btn')?.addEventListener('click', () => {
    flushSave({ showManualToast: true, refreshNative: true });
  });

  container.querySelector('#test-dandan-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await flushSave({ showManualToast: false, refreshNative: true });
      const res = await api.testDanmaku();
      showToast(`${res.ok ? '成功' : '失败'}：${res.message}`, { duration: 4200 });
    } catch (err) {
      showToast(`测试出错：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  // ---- Episode Watch Notification Controls & Screenshot Dir ----
  const syncNotifPermHint = async () => {
    const hintEl = container.querySelector('#set-ep-watch-perm-hint');
    if (!hintEl) return;
    if (typeof window.__ANIMER_NOTIFY_STATUS__ === 'function') {
      try {
        const st = await window.__ANIMER_NOTIFY_STATUS__();
        if (st?.status === 'authorized') {
          hintEl.textContent = 'macOS 系统通知权限已授予 · 点击通知可自动聚焦窗口并直达新集播放页';
        } else if (st?.status === 'denied') {
          hintEl.textContent = 'macOS 系统通知权限已关闭 · 请在「系统设置 → 通知 → Animer」重新开启';
        } else if (st?.status === 'notDetermined') {
          hintEl.textContent = '尚未申请 macOS 系统通知权限 · 点击右侧「请求通知权限」或「发送测试通知」授权';
        }
      } catch {
        // ignore status check error
      }
    } else if (typeof window !== 'undefined' && 'Notification' in window) {
      const p = window.Notification.permission;
      hintEl.textContent =
        p === 'granted'
          ? '浏览器桌面通知已授权（在 Animer.app 客户端内将自动升级为 macOS 原生系统通知）'
          : '当前为浏览器预览模式（点击「请求通知权限」或「发送测试通知」体验提醒；打包版客户端支持原生 macOS 通知）';
    }
  };
  syncNotifPermHint();

  container.querySelector('#btn-ep-watch-perm')?.addEventListener('click', async () => {
    if (typeof window.__ANIMER_NOTIFY_REQUEST__ === 'function') {
      const res = await window.__ANIMER_NOTIFY_REQUEST__();
      await syncNotifPermHint();
      showToast(
        res?.granted
          ? 'macOS 系统通知权限已开启'
          : res?.error || '未获得系统通知权限，请在系统设置 → 通知 → Animer 中允许'
      );
      return;
    }
    if (typeof window !== 'undefined' && 'Notification' in window) {
      const perm = await window.Notification.requestPermission();
      await syncNotifPermHint();
      showToast(perm === 'granted' ? '浏览器桌面通知权限已开启' : `通知权限状态：${perm}`);
      return;
    }
    showToast('当前环境不支持系统通知，将自动降级为应用内提示');
  });

  container.querySelector('#btn-ep-watch-check')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '检测中…';
    try {
      await flushSave({ showManualToast: false, refreshNative: false });
      const res = await api.checkEpisodeUpdates({ force: true });
      const lastEl = container.querySelector('#set-ep-watch-last');
      if (lastEl) lastEl.textContent = '刚刚';
      if (typeof app?.updateLibraryUpdatesBadge === 'function') {
        app.updateLibraryUpdatesBadge(res.unseenTotal || 0);
      }
      const n = (res.newUpdates || []).length;
      if (n > 0 && typeof app?.dispatchEpisodeNotification === 'function') {
        for (const item of res.newUpdates) {
          await app.dispatchEpisodeNotification(item);
        }
      }
      showToast(
        n > 0
          ? `检测完成：发现 ${n} 部在看番剧有新集更新`
          : `检测完成：已核查 ${res.checkedCount || 0} 部在看番剧，暂无新集上架`
      );
    } catch (err) {
      showToast(`检测失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '立即检测更新';
    }
  });

  container.querySelector('#btn-ep-watch-test')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api.getTestEpisodeNotification();
      if (res?.notification && typeof app?.dispatchEpisodeNotification === 'function') {
        const delivery = await app.dispatchEpisodeNotification(res.notification);
        await syncNotifPermHint();
        if (delivery.channel === 'macos-native') {
          showToast('已发送 macOS 原生系统测试通知（点击横幅可直达播放页）');
        } else if (delivery.channel === 'web-notification') {
          showToast('已发送桌面测试通知（点击通知可直达播放页）');
        }
      }
    } catch (err) {
      showToast(`发送测试通知失败：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  container.querySelector('#btn-open-screenshots-dir')?.addEventListener('click', async () => {
    try {
      await flushSave({ showManualToast: false, refreshNative: false });
      const res = await api.openScreenshotsDir();
      if (res?.ok) showToast(`已在 Finder 中打开截图目录：${res.path}`);
      else showToast(res?.path ? `截图目录：${res.path}` : '未能打开截图目录');
    } catch (err) {
      showToast(`打开失败：${err.message}`);
    }
  });

  applyStagger(container, '.settings-section-pane:not(.hidden) .settings-group', {
    stepMs: 36,
    maxItems: 4,
    className: 'stagger-row',
  });

  return () => {
    clearTimeout(savePillIdleTimer);
    updateCtrl.destroy();
    if (isDirty || autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
      flushSave({ showManualToast: false, refreshNative: false });
    }
  };
}
