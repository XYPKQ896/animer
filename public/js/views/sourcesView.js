import { api, escapeHtml, formatRelativeTime } from '../api.js';
import { icon } from '../components/icons.js';
import { openCommunityImportModal, openSourceEditorModal } from '../components/modals.js';
import { applyStagger } from '../components/motion.js';
import { showToast } from '../components/toast.js';

const TYPE_LABELS = {
  script: 'JS 脚本插件',
  kazumi: 'Kazumi 规则',
  maccms: 'MacCMS 规则',
  'html-rule': 'HTML 正则规则',
  static: '静态片单',
};

export async function renderSourcesView(container, app) {
  container.innerHTML = `
    <div class="page-container">
      <div class="page-header">
        <div>
          <h1 class="page-title">动漫源管理</h1>
          <p class="page-subtitle">兼容 Kazumi 规则、TVBox / ZyPlayer 订阅及自定义 JS 插件，支持拖拽/上下调整优先级与自动容灾兜底</p>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <button class="btn btn-sm" id="btn-check-all-sources">${icon('refresh')} 全部测速</button>
          <button class="btn btn-sm" id="btn-reload-sources">重新加载</button>
          <button class="btn btn-sm" id="btn-open-sources-dir">${icon('folder')} 打开插件目录</button>
          <button class="btn btn-primary btn-sm" id="btn-import-community">${icon('download')} 导入社区规则</button>
          <button class="btn btn-sm" id="btn-new-source">${icon('plus')} 新建规则 / 插件</button>
        </div>
      </div>

      <div id="sources-dir-info" style="margin-bottom:16px"></div>
      <div id="sources-patrol-slot" style="margin-bottom:16px"></div>
      <div id="sources-list-slot"></div>

      <!-- Inline Source Search Debugger -->
      <section class="panel-card" style="margin-top:24px">
        <div class="panel-header">
          <h2 class="panel-title">源搜索调试器</h2>
          <span style="font-size:12px;color:var(--text-tertiary)">快速验证新接入规则的搜索匹配与响应耗时</span>
        </div>
        <form id="source-debug-form" style="display:flex;gap:8px;flex-wrap:wrap">
          <select id="debug-source-select" class="select" style="min-width:200px"></select>
          <input type="text" id="debug-keyword-input" class="input" style="flex:1;min-width:200px" value="葬送的芙莉莲" placeholder="输入测试番名…" />
          <button type="submit" class="btn btn-primary btn-sm">${icon('search')} 测试搜索</button>
        </form>
        <div id="source-debug-output" style="margin-top:14px"></div>
      </section>
    </div>
  `;

  let sourcesData = [];
  let patrolStatus = null;

  function renderPatrolBar() {
    const patrolSlot = container.querySelector('#sources-patrol-slot');
    if (!patrolSlot || !patrolStatus) return;
    const failingCount = Number(patrolStatus.failingEnabledCount || 0);
    const lastRunText = patrolStatus.lastRunAt ? formatRelativeTime(patrolStatus.lastRunAt) : '尚未巡检';

    patrolSlot.innerHTML = `
      <div class="panel-card patrol-panel">
        <div class="patrol-header-row">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <span style="font-size:13.5px;font-weight:600;color:var(--text-primary)">${icon('shield')} 源健康巡检与坏源治理</span>
              <span class="tag ${failingCount > 0 ? 'tag-err' : 'tag-ok'} tabular">${failingCount > 0 ? `${failingCount} 个启用源异常` : '启用源正常'}</span>
              <span style="font-size:12px;color:var(--text-tertiary)">上次巡检：${escapeHtml(lastRunText)}</span>
            </div>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:4px">
              连续失败达到阈值时自动停用坏源，防止无效源拖慢智能选源与自动容灾
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <button class="btn btn-sm" id="btn-run-patrol" ${patrolStatus.running ? 'disabled' : ''}>${icon('refresh')} ${patrolStatus.running ? '巡检中…' : '立即巡检'}</button>
            <button class="btn btn-danger btn-sm" id="btn-disable-failing" ${failingCount === 0 ? 'disabled' : ''}>一键停用异常源${failingCount > 0 ? ` (${failingCount})` : ''}</button>
          </div>
        </div>
        <div class="patrol-controls-row">
          <label class="dmk-check-item" style="font-size:12.5px">
            <input type="checkbox" id="patrol-enabled-toggle" ${patrolStatus.enabled ? 'checked' : ''} />
            <span>后台定时自动巡检</span>
          </label>
          <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--text-secondary)">
            <span>巡检间隔</span>
            <select id="patrol-interval-select" class="select" style="height:28px;font-size:12px">
              ${[
                [60, '每 1 小时'],
                [180, '每 3 小时'],
                [360, '每 6 小时'],
                [720, '每 12 小时'],
                [1440, '每 24 小时'],
              ]
                .map(([val, lbl]) => `<option value="${val}" ${Number(patrolStatus.intervalMinutes) === val ? 'selected' : ''}>${lbl}</option>`)
                .join('')}
            </select>
          </label>
          <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--text-secondary)">
            <span>自动停用阈值</span>
            <select id="patrol-threshold-select" class="select" style="height:28px;font-size:12px">
              ${[
                [0, '不自动停用'],
                [2, '连续失败 2 次'],
                [3, '连续失败 3 次（推荐）'],
                [5, '连续失败 5 次'],
              ]
                .map(([val, lbl]) => `<option value="${val}" ${Number(patrolStatus.autoDisableThreshold) === val ? 'selected' : ''}>${lbl}</option>`)
                .join('')}
            </select>
          </label>
        </div>
      </div>
    `;

    patrolSlot.querySelector('#btn-run-patrol')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '巡检中…';
      try {
        const res = await api.runSourcePatrol();
        sourcesData = res.sources || sourcesData;
        patrolStatus = await api.getSourcePatrolStatus();
        renderPatrolBar();
        renderSourceList();
        const autoCount = (res.autoDisabled || []).length;
        showToast(
          `巡检完成：${res.okCount}/${res.checkedCount} 可用${autoCount > 0 ? `，已自动停用 ${autoCount} 个坏源` : ''}`,
          { duration: 4200 }
        );
      } catch (err) {
        showToast(`巡检失败：${err.message}`);
        await loadSources();
      }
    });

    patrolSlot.querySelector('#btn-disable-failing')?.addEventListener('click', async () => {
      try {
        const res = await api.disableFailingSources(1);
        sourcesData = res.sources || sourcesData;
        patrolStatus = await api.getSourcePatrolStatus();
        renderPatrolBar();
        renderSourceList();
        showToast(res.disabledCount > 0 ? `已一键停用 ${res.disabledCount} 个异常源` : '当前没有需要停用的异常源');
      } catch (err) {
        showToast(`操作失败：${err.message}`);
      }
    });

    patrolSlot.querySelector('#patrol-enabled-toggle')?.addEventListener('change', async (e) => {
      try {
        await api.updateSettings({ sourcePatrolEnabled: e.target.checked });
        patrolStatus = await api.getSourcePatrolStatus();
        showToast(e.target.checked ? '已开启后台定时巡检' : '已关闭后台定时巡检');
      } catch (err) {
        showToast(`保存失败：${err.message}`);
      }
    });

    patrolSlot.querySelector('#patrol-interval-select')?.addEventListener('change', async (e) => {
      try {
        await api.updateSettings({ sourcePatrolIntervalMinutes: Number(e.target.value) });
        patrolStatus = await api.getSourcePatrolStatus();
        showToast('已更新源巡检间隔');
      } catch (err) {
        showToast(`保存失败：${err.message}`);
      }
    });

    patrolSlot.querySelector('#patrol-threshold-select')?.addEventListener('change', async (e) => {
      try {
        await api.updateSettings({ sourceAutoDisableThreshold: Number(e.target.value) });
        patrolStatus = await api.getSourcePatrolStatus();
        showToast('已更新坏源自动停用阈值');
      } catch (err) {
        showToast(`保存失败：${err.message}`);
      }
    });
  }

  function renderSourceList() {
    app.updateSourcesCountBadge(sourcesData.length);
    const listSlot = container.querySelector('#sources-list-slot');
    const debugSelect = container.querySelector('#debug-source-select');

    debugSelect.innerHTML = sourcesData
      .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)} (${s.type})</option>`)
      .join('');

    if (sourcesData.length === 0) {
      listSlot.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-title">尚未加载任何动漫源</div>
          <div>点击右上角「新建规则 / 插件」创建你的第一个源</div>
        </div>
      `;
      return;
    }

    listSlot.innerHTML = `
      <div class="source-list">
        ${sourcesData
          .map((src, idx) => {
            const statusTag =
              src.healthStatus === 'ok'
                ? `<span class="tag tag-ok tabular"><span class="status-dot ok"></span>可用${src.latencyMs !== null ? ` · ${src.latencyMs}ms` : ''}</span>`
                : src.healthStatus === 'error'
                  ? `<span class="tag tag-err"><span class="status-dot error"></span>异常${src.lastError ? ` · ${escapeHtml(src.lastError)}` : ''}</span>`
                  : `<span class="tag"><span class="status-dot"></span>未检测</span>`;

            return `
              <div class="source-row" data-source-id="${escapeHtml(src.id)}" draggable="${sourcesData.length > 1 ? 'true' : 'false'}">
                <div>
                  <div class="source-row-head">
                    <span class="source-rank-badge tabular" title="智能选源与自动容灾优先级（靠前优先）">#${idx + 1}</span>
                    <span class="source-name">${escapeHtml(src.name)}</span>
                    <span class="tag tag-blue">${TYPE_LABELS[src.type] || src.type}</span>
                    ${src.builtinDemo ? `<span class="tag tag-gold">开箱测试源</span>` : ''}
                    ${statusTag}
                    ${Number(src.consecutiveFailures || 0) > 0 ? `<span class="tag tag-err tabular">连续失败 ${src.consecutiveFailures} 次</span>` : ''}
                  </div>
                  ${src.description ? `<div class="source-desc">${escapeHtml(src.description)}</div>` : ''}
                  <div class="source-meta-line">
                    <span>ID: ${escapeHtml(src.id)}</span>
                    <span>文件: ${escapeHtml(src.fileName)}</span>
                    ${src.lastCheckedAt ? `<span>检测: ${formatRelativeTime(src.lastCheckedAt)}</span>` : ''}
                  </div>
                </div>

                <div class="source-actions">
                  <div class="source-order-btns" title="调整源优先级顺序">
                    <button class="icon-btn source-order-btn" data-act="move-up" data-idx="${idx}" title="提高优先级" aria-label="上移" ${idx === 0 ? 'disabled' : ''}>${icon('arrow-up')}</button>
                    <button class="icon-btn source-order-btn" data-act="move-down" data-idx="${idx}" title="降低优先级" aria-label="下移" ${idx === sourcesData.length - 1 ? 'disabled' : ''}>${icon('arrow-down')}</button>
                  </div>
                  <button class="btn btn-sm" data-act="health" data-id="${escapeHtml(src.id)}">测速</button>
                  <button class="btn btn-sm" data-act="edit" data-id="${escapeHtml(src.id)}">${src.scope === 'builtin' ? '查看源码' : '编辑'}</button>
                  ${
                    src.scope !== 'builtin'
                      ? `<button class="btn btn-danger btn-sm" data-act="delete" data-id="${escapeHtml(src.id)}">${icon('trash')}</button>`
                      : ''
                  }
                  <label class="switch" title="${src.enabled ? '已启用' : '已禁用'}">
                    <input type="checkbox" data-act="toggle" data-id="${escapeHtml(src.id)}" ${src.enabled ? 'checked' : ''} />
                    <span class="switch-slider"></span>
                  </label>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;

    async function applyReorder(nextOrderedIds) {
      try {
        const res = await api.reorderSources(nextOrderedIds);
        sourcesData = res.sources || sourcesData;
        renderSourceList();
        showToast('已调整动漫源优先级顺序');
      } catch (err) {
        showToast(`优先级保存失败：${err.message}`);
      }
    }

    listSlot.querySelectorAll('[data-act="move-up"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-idx'));
        if (idx <= 0 || idx >= sourcesData.length) return;
        const ids = sourcesData.map((s) => s.id);
        [ids[idx - 1], ids[idx]] = [ids[idx], ids[idx - 1]];
        applyReorder(ids);
      });
    });

    listSlot.querySelectorAll('[data-act="move-down"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-idx'));
        if (idx < 0 || idx >= sourcesData.length - 1) return;
        const ids = sourcesData.map((s) => s.id);
        [ids[idx], ids[idx + 1]] = [ids[idx + 1], ids[idx]];
        applyReorder(ids);
      });
    });

    let draggedSourceId = null;
    listSlot.querySelectorAll('.source-row').forEach((row) => {
      row.addEventListener('dragstart', (e) => {
        draggedSourceId = row.getAttribute('data-source-id');
        row.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', draggedSourceId || '');
        }
      });
      row.addEventListener('dragend', () => {
        draggedSourceId = null;
        row.classList.remove('is-dragging');
        listSlot.querySelectorAll('.source-row.drag-over').forEach((el) => el.classList.remove('drag-over'));
      });
      row.addEventListener('dragover', (e) => {
        if (!draggedSourceId || row.getAttribute('data-source-id') === draggedSourceId) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        row.classList.add('drag-over');
      });
      row.addEventListener('dragleave', () => {
        row.classList.remove('drag-over');
      });
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        row.classList.remove('drag-over');
        const targetId = row.getAttribute('data-source-id');
        if (!draggedSourceId || !targetId || draggedSourceId === targetId) return;
        const ids = sourcesData.map((s) => s.id);
        const fromIdx = ids.indexOf(draggedSourceId);
        const toIdx = ids.indexOf(targetId);
        if (fromIdx < 0 || toIdx < 0) return;
        ids.splice(fromIdx, 1);
        ids.splice(toIdx, 0, draggedSourceId);
        applyReorder(ids);
      });
    });

    listSlot.querySelectorAll('[data-act="toggle"]').forEach((chk) => {
      chk.addEventListener('change', async () => {
        const id = chk.getAttribute('data-id');
        try {
          const res = await api.updateSource(id, { enabled: chk.checked });
          sourcesData = res.sources;
          showToast(chk.checked ? '已启用该动漫源' : '已禁用该动漫源');
        } catch (err) {
          showToast(`状态更新失败：${err.message}`);
          chk.checked = !chk.checked;
        }
      });
    });

    listSlot.querySelectorAll('[data-act="health"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-id');
        btn.disabled = true;
        btn.textContent = '检测中…';
        try {
          const res = await api.checkSourceHealth(id);
          showToast(`${res.ok ? '可用' : '异常'}：${res.message} (${res.latencyMs}ms)`);
          await loadSources();
        } catch (err) {
          showToast(`检测失败：${err.message}`);
          btn.disabled = false;
          btn.textContent = '测速';
        }
      });
    });

    listSlot.querySelectorAll('[data-act="edit"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-id');
        try {
          const codeRes = await api.getSourceCode(id);
          openSourceEditorModal({
            fileName: codeRes.fileName,
            content: codeRes.content,
            readOnly: codeRes.scope === 'builtin',
            onSaved: () => loadSources(),
          });
        } catch (err) {
          showToast(`读取源码失败：${err.message}`);
        }
      });
    });

    listSlot.querySelectorAll('[data-act="delete"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-id');
        try {
          const res = await api.deleteSource(id);
          sourcesData = res.sources;
          showToast(`已删除动漫源 ${id}`);
          renderSourceList();
        } catch (err) {
          showToast(`删除失败：${err.message}`);
        }
      });
    });
    applyStagger(listSlot, '.source-row', { stepMs: 28, maxItems: 10, className: 'stagger-row' });
  }

  async function loadSources() {
    const [res, patrolRes] = await Promise.all([
      api.listSources(),
      api.getSourcePatrolStatus().catch(() => null),
    ]);
    sourcesData = res.sources || [];
    patrolStatus = patrolRes;
    const blocked = Array.isArray(res.blockedScripts) ? res.blockedScripts : [];
    const blockedHtml =
      blocked.length > 0
        ? `<div class="banner" style="margin:10px 0 0;font-size:12.5px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
             <span>安全策略已拦截 ${blocked.length} 个未授权的自定义 JS 脚本源（<code>${escapeHtml(blocked.map((b) => b.fileName).join('、'))}</code>）。如需加载，请在设置中确认并开启脚本源权限。</span>
             <button class="btn btn-sm" id="btn-open-script-policy">前往安全设置</button>
           </div>`
        : '';
    const infoSlot = container.querySelector('#sources-dir-info');
    infoSlot.innerHTML = `
      <div class="banner banner-info" style="margin:0;font-size:12.5px">
        <span>自定义插件目录：<code class="selectable">${escapeHtml(res.userDir)}</code>（也自动扫描内置模板目录 <code class="selectable">${escapeHtml(res.builtinDir)}</code>）</span>
      </div>
      ${blockedHtml}
    `;
    infoSlot.querySelector('#btn-open-script-policy')?.addEventListener('click', () => {
      app.navigate('settings', { section: 'sync' });
    });
    renderPatrolBar();
    renderSourceList();
  }

  container.querySelector('#btn-check-all-sources').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.classList.add('is-spinning');
    btn.disabled = true;
    try {
      const res = await api.checkAllSourcesHealth();
      sourcesData = res.sources;
      renderSourceList();
      const okCount = (res.results || []).filter((r) => r.ok).length;
      showToast(`测速完成：${okCount} / ${(res.results || []).length} 个源可用`);
    } catch (err) {
      showToast(`测速失败：${err.message}`);
    } finally {
      btn.classList.remove('is-spinning');
      btn.disabled = false;
    }
  });

  container.querySelector('#btn-reload-sources').addEventListener('click', async () => {
    const res = await api.reloadSources();
    sourcesData = res.sources || [];
    renderSourceList();
    if (res.errors?.length) {
      showToast(`已加载 ${res.count} 个源，${res.errors.length} 个文件存在语法错误`, { duration: 4500 });
    } else {
      showToast(`热加载成功，共 ${res.count} 个动漫源`);
    }
  });

  container.querySelector('#btn-open-sources-dir').addEventListener('click', async () => {
    const res = await api.openSourcesDir('user');
    if (res.ok) showToast(`已在系统文件管理器中打开：${res.path}`);
    else showToast(res.path ? `插件目录：${res.path}` : res.message || '无法打开目录');
  });

  container.querySelector('#btn-import-community').addEventListener('click', () => {
    openCommunityImportModal({ onImported: () => loadSources() });
  });

  container.querySelector('#btn-new-source').addEventListener('click', () => {
    openSourceEditorModal({ onSaved: () => loadSources() });
  });

  container.querySelector('#source-debug-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const sourceId = container.querySelector('#debug-source-select').value;
    const kw = container.querySelector('#debug-keyword-input').value.trim();
    const out = container.querySelector('#source-debug-output');
    if (!sourceId || !kw) return;
    out.innerHTML = `<div style="font-size:12.5px;color:var(--text-secondary)">正在调用源「${escapeHtml(sourceId)}」搜索「${escapeHtml(kw)}」…</div>`;
    try {
      const res = await api.searchSingleSource(sourceId, kw);
      out.innerHTML = `
        <div style="font-size:12.5px;color:var(--green);margin-bottom:8px" class="tabular">
          返回 ${res.items.length} 条结果 · 耗时 ${res.latencyMs}ms
        </div>
        <pre class="selectable" style="margin:0;padding:12px;border-radius:8px;background:#101216;border:1px solid var(--border-hairline);font-family:var(--font-mono);font-size:12px;max-height:240px;overflow:auto">${escapeHtml(JSON.stringify(res.items.slice(0, 5), null, 2))}</pre>
      `;
    } catch (err) {
      out.innerHTML = `<div class="banner" style="margin:0">搜索失败：${escapeHtml(err.message)}</div>`;
    }
  });

  await loadSources();
}
