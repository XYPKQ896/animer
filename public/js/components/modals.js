import { api, escapeHtml } from '../api.js';
import { icon } from './icons.js';
import { showToast } from './toast.js';

const modalRoot = () => document.getElementById('modal-root');

export function closeModal() {
  const root = modalRoot();
  if (!root) return;
  root.classList.add('hidden');
  root.innerHTML = '';
}

export function openModal(html, { wide = false, spotlight = false, onMount = null } = {}) {
  const root = modalRoot();
  if (!root) return;
  const cls = ['modal-card', wide ? 'wide' : '', spotlight ? 'spotlight-card' : ''].filter(Boolean).join(' ');
  root.innerHTML = `<div class="${cls}">${html}</div>`;
  root.classList.remove('hidden');

  const onBackdrop = (e) => {
    if (e.target === root) closeModal();
  };
  root.onclick = onBackdrop;
  root.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', closeModal);
  });

  if (typeof onMount === 'function') {
    onMount(root);
  }
}

/**
 * macOS Spotlight-style Quick Search (Cmd+K).
 */
export function openQuickSearchModal(navigate) {
  openModal(
    `
    <div class="spotlight-input-wrap">
      <span style="color:var(--text-tertiary);display:inline-flex">${icon('search')}</span>
      <input type="text" id="spotlight-input" class="spotlight-input" placeholder="输入番剧中文名、原名或关键词，回车查看全部结果…" autocomplete="off" />
      <kbd>Esc</kbd>
    </div>
    <div class="spotlight-results" id="spotlight-results">
      <div style="padding:18px 12px;color:var(--text-tertiary);font-size:13px;text-align:center">
        直接输入关键词从 Bangumi 公开番剧库检索
      </div>
    </div>
    `,
    {
      spotlight: true,
      onMount(root) {
        const input = root.querySelector('#spotlight-input');
        const resultsEl = root.querySelector('#spotlight-results');
        input.focus();

        let timer = null;
        let lastReq = 0;

        const runSearch = async (q) => {
          const trimmed = q.trim();
          if (!trimmed) {
            resultsEl.innerHTML = `<div style="padding:18px 12px;color:var(--text-tertiary);font-size:13px;text-align:center">直接输入关键词从 Bangumi 公开番剧库检索</div>`;
            return;
          }
          const reqId = ++lastReq;
          resultsEl.innerHTML = `<div style="padding:18px;text-align:center;color:var(--text-secondary);font-size:13px">正在检索 Bangumi…</div>`;
          try {
            const res = await api.searchBangumi(trimmed, 'match', 10);
            if (reqId !== lastReq) return;
            if (!res.items || res.items.length === 0) {
              resultsEl.innerHTML = `<div style="padding:20px;text-align:center;color:var(--text-tertiary);font-size:13px">未找到与「${escapeHtml(trimmed)}」匹配的番剧</div>`;
              return;
            }
            resultsEl.innerHTML = res.items
              .map(
                (item) => `
                <div class="spotlight-item" data-anime-id="${escapeHtml(item.id)}">
                  <img class="spotlight-poster" src="${escapeHtml(item.cover || '/demo-upstream/posters/frieren.svg')}" alt="" />
                  <div style="min-width:0;flex:1">
                    <div style="font-size:13.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(item.titleCn || item.title)}</div>
                    <div style="font-size:12px;color:var(--text-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(item.title)} ${item.airDate ? '· ' + escapeHtml(item.airDate) : ''}</div>
                  </div>
                  ${item.score ? `<span class="tag tag-gold tabular">★ ${item.score.toFixed(1)}</span>` : ''}
                </div>`
              )
              .join('');

            resultsEl.querySelectorAll('.spotlight-item').forEach((row) => {
              row.addEventListener('click', () => {
                const id = row.getAttribute('data-anime-id');
                closeModal();
                navigate('detail', { id });
              });
            });
          } catch (err) {
            resultsEl.innerHTML = `<div style="padding:18px;text-align:center;color:#ff6961;font-size:13px">搜索失败：${escapeHtml(err.message)}</div>`;
          }
        };

        input.addEventListener('input', () => {
          clearTimeout(timer);
          timer = setTimeout(() => runSearch(input.value), 260);
        });

        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && input.value.trim()) {
            const q = input.value.trim();
            closeModal();
            navigate('search', { q });
          }
        });
      },
    }
  );
}

/**
 * Keyboard Shortcuts Cheat Sheet Modal (?).
 */
export function openShortcutsModal() {
  const rows = [
    ['播放 / 暂停', 'Space / K'],
    ['快退 / 快进 5 秒', '← / →'],
    ['快退 / 快进 30 秒', 'Shift + ← / →'],
    ['快退 / 快进 10 秒', 'J / L'],
    ['跳过片头 (OP)', 'S'],
    ['音量增减', '↑ / ↓'],
    ['静音切换', 'M'],
    ['倍速减慢 / 加快', '[ / ]'],
    ['重置 1.0× 速度', '\\'],
    ['全屏切换', 'F'],
    ['宽屏影院模式', 'W / T'],
    ['弹幕开关', 'D'],
    ['上一集 / 下一集', 'P / N'],
    ['快速搜索番剧', '⌘K / Ctrl+K'],
  ];

  openModal(
    `
    <div class="modal-header">
      <h3 class="modal-title">键盘快捷键</h3>
      <button class="icon-btn" data-close-modal aria-label="关闭">${icon('close')}</button>
    </div>
    <div class="modal-body">
      <div class="shortcuts-grid">
        ${rows
          .map(
            ([label, keys]) => `
            <div class="shortcut-row">
              <span style="color:var(--text-secondary)">${escapeHtml(label)}</span>
              <kbd>${escapeHtml(keys)}</kbd>
            </div>`
          )
          .join('')}
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-primary" data-close-modal>知道了</button>
    </div>
    `
  );
}

const SOURCE_TEMPLATES = {
  maccms: {
    fileName: 'custom-maccms.source.json',
    content: JSON.stringify(
      {
        id: 'custom-maccms',
        name: '自定义 MacCMS 源',
        version: '1.0.0',
        type: 'maccms',
        priority: 20,
        enabled: true,
        baseUrl: 'https://example-vod.com',
        apiUrl: 'https://example-vod.com/api.php/provide/vod/',
        preferM3u8: true,
        description: '填入兼容苹果 CMS JSON API 的站点即可直接使用',
        headers: {
          Referer: 'https://example-vod.com/',
        },
      },
      null,
      2
    ),
  },
  html: {
    fileName: 'custom-html.source.json',
    content: JSON.stringify(
      {
        id: 'custom-html',
        name: '自定义 HTML 规则源',
        version: '1.0.0',
        type: 'html-rule',
        priority: 30,
        enabled: true,
        baseUrl: 'https://example-anime.com',
        description: '声明式正则解析规则，支持自动嗅探 .m3u8 与 Referer 代理',
        headers: {
          Referer: 'https://example-anime.com/',
        },
        search: {
          url: 'https://example-anime.com/search?wd={{keyword}}',
          itemRegex: '<a[^>]+href="(/anime/\\d+)"[^>]*title="([^"]+)"',
          idGroup: 1,
          titleGroup: 2,
        },
        detail: {
          url: '{{baseUrl}}{{id}}',
          episodeRegex: '<a[^>]+href="(/play/[^"]+)"[^>]*>([^<]+)</a>',
          episodeUrlGroup: 1,
          episodeTitleGroup: 2,
        },
        stream: {
          mode: 'm3u8-sniff',
        },
      },
      null,
      2
    ),
  },
  script: {
    fileName: 'custom-plugin.source.mjs',
    content: `export const manifest = {
  id: 'custom-js-source',
  name: '自定义 JS 插件源',
  version: '1.0.0',
  type: 'script',
  baseUrl: 'https://example-anime.com',
  priority: 15,
  enabled: true,
  description: '原生 ESM 插件，支持完全自定义的搜索与视频流解析逻辑',
  headers: { Referer: 'https://example-anime.com/' },
};

export async function search(keyword, ctx) {
  const resp = await ctx.fetch(\`\${manifest.baseUrl}/api/search?q=\${encodeURIComponent(keyword)}\`);
  const data = await resp.json();
  return (data.list || []).map((it) => ({
    id: String(it.id),
    title: it.title,
    cover: it.cover || '',
    remarks: it.remarks || '',
  }));
}

export async function getDetail(sourceAnimeId, ctx) {
  return {
    id: sourceAnimeId,
    title: sourceAnimeId,
    routes: [{ name: '默认线路', episodes: [] }],
  };
}

export async function resolveStream(episodeUrl) {
  return {
    url: episodeUrl,
    type: episodeUrl.includes('.m3u8') ? 'hls' : 'mp4',
    headers: manifest.headers,
  };
}
`,
  },
};

/**
 * Source Rule / JS Plugin Editor Modal.
 */
export function openSourceEditorModal({ fileName = '', content = '', readOnly = false, onSaved = null } = {}) {
  const isNew = !fileName;
  const initialFile = fileName || SOURCE_TEMPLATES.maccms.fileName;
  const initialContent = content || SOURCE_TEMPLATES.maccms.content;

  openModal(
    `
    <div class="modal-header">
      <h3 class="modal-title">${isNew ? '新建动漫源规则 / 插件' : `编辑源：${escapeHtml(fileName)}`}</h3>
      <button class="icon-btn" data-close-modal aria-label="关闭">${icon('close')}</button>
    </div>
    <div class="modal-body" style="display:flex;flex-direction:column;gap:12px">
      ${
        isNew
          ? `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
               <span style="font-size:12.5px;color:var(--text-secondary)">选择模板：</span>
               <button class="btn btn-sm" data-tpl="maccms">MacCMS JSON 规则</button>
               <button class="btn btn-sm" data-tpl="html">HTML 正则规则</button>
               <button class="btn btn-sm" data-tpl="script">JS 脚本插件 (.mjs)</button>
             </div>`
          : ''
      }
      <div style="display:flex;flex-direction:column;gap:5px">
        <label style="font-size:12.5px;color:var(--text-secondary)">文件名（须以 <code>.source.json</code> 或 <code>.source.mjs</code> 结尾）</label>
        <input type="text" id="src-editor-filename" class="input" value="${escapeHtml(initialFile)}" ${readOnly ? 'readonly' : ''} />
      </div>
      <div style="display:flex;flex-direction:column;gap:5px">
        <label style="font-size:12.5px;color:var(--text-secondary)">规则 / 插件源码</label>
        <textarea id="src-editor-content" class="textarea" rows="18" spellcheck="false" ${readOnly ? 'readonly' : ''}>${escapeHtml(initialContent)}</textarea>
      </div>
      ${readOnly ? `<div class="banner banner-info" style="margin:0">内置演示源为只读参考，可复制代码并另存为自定义插件文件。</div>` : ''}
    </div>
    <div class="modal-footer">
      <button class="btn" data-close-modal>取消</button>
      ${readOnly ? '' : `<button class="btn btn-primary" id="src-editor-save">保存并热加载</button>`}
    </div>
    `,
    {
      wide: true,
      onMount(root) {
        const nameInput = root.querySelector('#src-editor-filename');
        const codeInput = root.querySelector('#src-editor-content');

        root.querySelectorAll('[data-tpl]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const tpl = SOURCE_TEMPLATES[btn.getAttribute('data-tpl')];
            if (!tpl) return;
            nameInput.value = tpl.fileName;
            codeInput.value = tpl.content;
          });
        });

        const saveBtn = root.querySelector('#src-editor-save');
        if (saveBtn) {
          saveBtn.addEventListener('click', async () => {
            saveBtn.disabled = true;
            try {
              const res = await api.saveCustomSource(nameInput.value.trim(), codeInput.value);
              const errs = res.reloadResult?.errors || [];
              if (errs.length > 0) {
                showToast(`已保存，但加载时有警告：${errs[0].error}`, { duration: 4500 });
              } else {
                showToast(`已保存并热加载 ${res.fileName}`);
              }
              closeModal();
              if (typeof onSaved === 'function') onSaved(res.sources);
            } catch (err) {
              showToast(`保存失败：${err.message}`, { duration: 4200 });
            } finally {
              saveBtn.disabled = false;
            }
          });
        }
      },
    }
  );
}
