import {
  argbIntToHex,
  buildDemoDanmaku,
  detectOriginPlatform,
  filterDanmakuComments,
  isSafeShieldRegex,
  mergeDuplicateDanmaku,
  pickEpisodeByNumber,
  toTraditionalAnimeText,
} from './danmaku/common.js';
import { createDirectLinkLoader } from './danmaku/directLink.js';
import { createAnimekoProvider, parseAnimekoComments } from './danmaku/providers/animeko.js';
import { createBahamutProvider, parseBahamutComments } from './danmaku/providers/bahamut.js';
import {
  createBilibiliProvider,
  decodeBilibiliXmlBuffer,
  getBilibiliMixinKey,
  MIXIN_KEY_ENC_TAB,
  parseBilibiliProtobufSeg,
  parseBilibiliXml,
  signBilibiliWbiParams,
} from './danmaku/providers/bilibili.js';
import {
  createDandanplayProvider,
  generateDandanSignature,
  parseDandanComments,
} from './danmaku/providers/dandanplay.js';
import {
  computeIqiyiEntityId,
  computeIqiyiSegmentUrl,
  createIqiyiProvider,
  decodeIqiyiSegmentBuffer,
  parseIqiyiProto,
  parseIqiyiXml,
  signIqiyiParams,
} from './danmaku/providers/iqiyi.js';
import { createTencentProvider, parseTencentComments } from './danmaku/providers/tencent.js';

export {
  argbIntToHex,
  buildDemoDanmaku,
  computeIqiyiEntityId,
  computeIqiyiSegmentUrl,
  decodeBilibiliXmlBuffer,
  decodeIqiyiSegmentBuffer,
  detectOriginPlatform,
  filterDanmakuComments,
  generateDandanSignature,
  getBilibiliMixinKey,
  isSafeShieldRegex,
  mergeDuplicateDanmaku,
  MIXIN_KEY_ENC_TAB,
  parseAnimekoComments,
  parseBahamutComments,
  parseBilibiliProtobufSeg,
  parseBilibiliXml,
  parseDandanComments,
  parseIqiyiProto,
  parseIqiyiXml,
  parseTencentComments,
  signBilibiliWbiParams,
  signIqiyiParams,
  toTraditionalAnimeText,
};

export function createDanmakuService(config, store) {
  function getCredentials() {
    const settings = store.getSettings();
    let baseUrl = (settings.dandanplayBaseUrl || config.dandanplayBaseUrl || 'https://api.dandanplay.net').trim();
    baseUrl = baseUrl.replace(/\/api\/v2\/?$/i, '').replace(/\/$/, '');
    const appId = (settings.dandanplayAppId || config.envDandanplayAppId || '').trim();
    const appSecret = (settings.dandanplayAppSecret || config.envDandanplayAppSecret || '').trim();
    const isOfficialHost = /api\.dandanplay\.net/i.test(baseUrl);
    const provider = settings.danmakuProvider || 'auto'; // 'auto' | 'mainland' | 'bilibili' | 'animeko' | 'tencent' | 'iqiyi' | 'gamer' | 'dandanplay'
    const dandanConfigured = !isOfficialHost || Boolean(appId && appSecret);
    return { baseUrl, appId, appSecret, isOfficialHost, provider, dandanConfigured };
  }

  const dandanplay = createDandanplayProvider({ store, getCredentials });
  const bilibili = createBilibiliProvider({ config, store });
  const bahamut = createBahamutProvider({ config, store });
  const animeko = createAnimekoProvider({ config, store });
  const tencent = createTencentProvider({ config, store });
  const iqiyi = createIqiyiProvider({ config, store });

  const loadFromBilibiliLink = createDirectLinkLoader({
    animeko,
    tencent,
    iqiyi,
    bahamut,
    bilibili,
  });

  // ---- Unified Search & Auto-Match Orchestrator ----

  async function loadCommentsByProvider(providerName, targetId) {
    if (providerName === 'bilibili') return bilibili.getCommentsByCid(targetId);
    if (providerName === 'animeko') return animeko.getCommentsByEpId(targetId);
    if (providerName === 'tencent') return tencent.getCommentsByVid(targetId);
    if (providerName === 'iqiyi') return iqiyi.getCommentsByVid(targetId);
    if (providerName === 'gamer') return bahamut.getCommentsBySn(targetId);
    return dandanplay.getComments(targetId);
  }

  async function searchAllProviders(keyword, episodeNumber = '') {
    const q = String(keyword || '').trim();
    if (!q) return { animes: [], errors: [] };

    const { provider, dandanConfigured } = getCredentials();
    const includeAll = provider === 'auto';
    const includeMainland = provider === 'auto' || provider === 'mainland';
    const tasks = [];

    if ((includeMainland || provider === 'dandanplay') && dandanConfigured) {
      tasks.push(
        dandanplay
          .searchEpisodes(q, episodeNumber)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `弹弹play: ${e.message}`, animes: [] }))
      );
    }

    if (includeMainland || provider === 'bilibili') {
      tasks.push(
        bilibili
          .search(q)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `B站(WBI): ${e.message}`, animes: [] }))
      );
    }

    if (includeMainland || provider === 'animeko') {
      tasks.push(
        animeko
          .search(q)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `Animeko 公益库: ${e.message}`, animes: [] }))
      );
    }

    if (includeMainland || provider === 'tencent') {
      tasks.push(
        tencent
          .search(q)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `腾讯视频: ${e.message}`, animes: [] }))
      );
    }

    if (includeMainland || provider === 'iqiyi') {
      tasks.push(
        iqiyi
          .search(q)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `爱奇艺: ${e.message}`, animes: [] }))
      );
    }

    if (includeAll || provider === 'gamer') {
      tasks.push(
        bahamut
          .search(q)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `巴哈姆特动画疯: ${e.message}`, animes: [] }))
      );
    }

    if (tasks.length === 0) {
      return {
        animes: [],
        errors: ['未配置弹弹play AppId / AppSecret，请在设置中填写凭证或将弹幕模式设为「智能自动 / 仅大陆弹幕」'],
      };
    }

    const settled = await Promise.all(tasks);
    const animes = [];
    const errors = [];
    for (const s of settled) {
      if (s.animes?.length) animes.push(...s.animes);
      if ('error' in s && s.error) errors.push(s.error);
    }
    return { animes, errors };
  }

  async function getAnimeEpisodes(remoteAnimeId, provider = 'dandanplay') {
    if (provider === 'bilibili') {
      const season = await bilibili.getAnimeEpisodes(remoteAnimeId);
      if (!season) throw new Error('未能获取该 B站季度剧集列表');
      return season;
    }
    if (provider === 'animeko') {
      const season = await animeko.getAnimeEpisodes(remoteAnimeId);
      if (!season) throw new Error('未能获取该 Animeko / Bangumi 剧集列表');
      return season;
    }
    if (provider === 'tencent') {
      const season = await tencent.getAnimeEpisodes(remoteAnimeId);
      if (!season) throw new Error('未能获取该腾讯视频剧集列表');
      return season;
    }
    if (provider === 'iqiyi') {
      const season = await iqiyi.getAnimeEpisodes(remoteAnimeId);
      if (!season) throw new Error('未能获取该爱奇艺剧集列表');
      return season;
    }
    if (provider === 'gamer') {
      const season = await bahamut.getAnimeEpisodes(remoteAnimeId, { isRef: false });
      if (!season) throw new Error('未能获取该巴哈姆特动画剧集列表');
      return season;
    }
    const bangumi = await dandanplay.getAnimeEpisodes(remoteAnimeId);
    if (!bangumi) throw new Error('未能获取该弹弹play 番剧剧集列表');
    return bangumi;
  }

  async function matchAndLoad({ animeId, title, titleCn, episodeNumber = 1, includeDemoFallback = false }) {
    const epNum = Number(episodeNumber) || 1;
    const displayTitle = titleCn || title || '演示番剧';
    const { provider, dandanConfigured } = getCredentials();
    const seriesBinding = animeId ? store.getDanmakuSeriesBinding(animeId) : null;
    const diagnostics = [];

    // 1. Check persisted per-episode manual binding first (supports numeric AND alphanumeric IDs)
    if (animeId) {
      const binding = store.getDanmakuBinding(animeId, epNum);
      const hasBoundKey = Boolean(binding && (binding.episode_key || binding.dandan_episode_id));
      if (hasBoundKey) {
        try {
          const rawNum = Number(binding.dandan_episode_id || 0);
          const boundProvider = binding.provider || (rawNum < 0 ? 'bilibili' : 'dandanplay');
          const targetId =
            binding.episode_key && String(binding.episode_key).trim()
              ? String(binding.episode_key).trim()
              : String(Math.abs(rawNum));
          const loaded = await loadCommentsByProvider(boundProvider, targetId);
          const resolvedId = /^\d+$/.test(targetId) && ['bilibili', 'animeko', 'gamer', 'dandanplay'].includes(boundProvider)
            ? Number(targetId)
            : targetId;
          diagnostics.push({ provider: boundProvider, label: '单集绑定', ok: true, count: loaded.count, detail: '命中已保存单集绑定' });
          return {
            matched: true,
            mode: 'bound',
            episodeId: resolvedId,
            animeTitle: binding.anime_title || displayTitle,
            episodeTitle: binding.episode_title || `第 ${epNum} 话`,
            offsetSec: binding.offset_sec || 0,
            count: loaded.count,
            comments: loaded.comments,
            source: boundProvider,
            seriesBinding,
            diagnostics,
          };
        } catch (err) {
          diagnostics.push({ provider: binding.provider || 'bound', label: '单集绑定', ok: false, count: 0, detail: err.message });
        }
      }
    }

    // 2. Kazumi cross-episode sticky series binding: keep using the user's manually chosen season across episodes!
    if (seriesBinding && seriesBinding.remote_anime_id) {
      try {
        const targetEpNum = Math.max(1, epNum + Number(seriesBinding.episode_offset || 0));
        const season = await getAnimeEpisodes(String(seriesBinding.remote_anime_id), seriesBinding.provider);
        if (season && Array.isArray(season.episodes) && season.episodes.length > 0) {
          const picked = pickEpisodeByNumber(
            season.episodes,
            targetEpNum,
            (e) => e.title || e.episodeTitle || ''
          );
          if (picked) {
            const p = seriesBinding.provider;
            const targetId =
              p === 'bilibili'
                ? picked.cid || picked.episodeId
                : p === 'gamer'
                  ? picked.sn || picked.episodeId
                  : p === 'tencent'
                    ? picked.vid || picked.episodeId
                    : p === 'iqiyi'
                      ? picked.tvid || picked.episodeId
                      : picked.episodeId;
            const loaded = await loadCommentsByProvider(p, targetId);
            diagnostics.push({ provider: p, label: '跨集固定', ok: true, count: loaded.count, detail: `已沿用「${season.animeTitle}」` });
            return {
              matched: true,
              mode: 'series-bound',
              episodeId: targetId,
              cid: p === 'bilibili' ? targetId : undefined,
              sn: p === 'gamer' ? targetId : undefined,
              vid: p === 'tencent' ? targetId : undefined,
              tvid: p === 'iqiyi' ? loaded.tvid || targetId : undefined,
              animeTitle: season.animeTitle || seriesBinding.anime_title || displayTitle,
              episodeTitle: picked.episodeTitle || `第 ${epNum} 话`,
              offsetSec: 0,
              count: loaded.count,
              comments: loaded.comments,
              source: p,
              seriesBinding,
              diagnostics,
            };
          }
        }
      } catch (err) {
        diagnostics.push({ provider: seriesBinding.provider, label: '跨集固定', ok: false, count: 0, detail: err.message });
      }
    }

    const errors = [];
    let needsCredentials = false;

    // 3. Mainland-first provider order (all mainland sources run BEFORE Taiwan Bahamut; 'mainland' excludes Bahamut completely)
    const singleProviders = new Set(['bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer', 'dandanplay']);
    const order = singleProviders.has(provider)
      ? [provider]
      : provider === 'mainland'
        ? dandanConfigured
          ? ['dandanplay', 'bilibili', 'animeko', 'tencent', 'iqiyi']
          : ['bilibili', 'animeko', 'tencent', 'iqiyi']
        : dandanConfigured
          ? ['dandanplay', 'bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer']
          : ['bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer', 'dandanplay'];

    for (const p of order) {
      if (p === 'dandanplay') {
        if (!dandanConfigured) {
          needsCredentials = true;
          diagnostics.push({ provider: 'dandanplay', label: '弹弹play', ok: false, count: 0, detail: '未配置 AppId/AppSecret（可选）' });
          continue;
        }
        try {
          const hit = await dandanplay.tryAutoMatch({ animeId, title, titleCn, epNum, displayTitle });
          if (hit) {
            if (provider === 'mainland') {
              const mainlandOnly = (hit.comments || []).filter((c) => c.originPlatform !== 'gamer');
              if (mainlandOnly.length > 0) {
                hit.comments = mainlandOnly;
                hit.count = mainlandOnly.length;
              }
            }
            diagnostics.push({ provider: 'dandanplay', label: '弹弹play', ok: true, count: hit.count, detail: `命中《${hit.animeTitle}》` });
            return { ...hit, seriesBinding, diagnostics };
          }
          diagnostics.push({ provider: 'dandanplay', label: '弹弹play', ok: false, count: 0, detail: '未找到同名番剧' });
        } catch (err) {
          errors.push(`弹弹play: ${err.message}`);
          diagnostics.push({ provider: 'dandanplay', label: '弹弹play', ok: false, count: 0, detail: err.message });
          if (err.code === 'MISSING_CREDENTIALS') needsCredentials = true;
        }
      } else if (p === 'bilibili') {
        try {
          const hit = await bilibili.tryAutoMatch({ title, titleCn, epNum, displayTitle });
          if (hit) {
            diagnostics.push({ provider: 'bilibili', label: 'B站(WBI)', ok: true, count: hit.count, detail: `命中《${hit.animeTitle}》` });
            return { ...hit, seriesBinding, diagnostics };
          }
          diagnostics.push({ provider: 'bilibili', label: 'B站(WBI)', ok: false, count: 0, detail: '未检索到对应正版番剧或本集弹幕为空' });
        } catch (err) {
          errors.push(`B站(WBI): ${err.message}`);
          diagnostics.push({ provider: 'bilibili', label: 'B站(WBI)', ok: false, count: 0, detail: err.message });
        }
      } else if (p === 'animeko') {
        try {
          const hit = await animeko.tryAutoMatch({ animeId, title, titleCn, epNum, displayTitle });
          if (hit) {
            diagnostics.push({ provider: 'animeko', label: 'Animeko 大陆公益库', ok: true, count: hit.count, detail: `命中《${hit.animeTitle}》` });
            return { ...hit, seriesBinding, diagnostics };
          }
          diagnostics.push({ provider: 'animeko', label: 'Animeko 大陆公益库', ok: false, count: 0, detail: '该集在 Animeko 公益库暂无弹幕' });
        } catch (err) {
          errors.push(`Animeko: ${err.message}`);
          diagnostics.push({ provider: 'animeko', label: 'Animeko 大陆公益库', ok: false, count: 0, detail: err.message });
        }
      } else if (p === 'tencent') {
        try {
          const hit = await tencent.tryAutoMatch({ title, titleCn, epNum, displayTitle });
          if (hit) {
            diagnostics.push({ provider: 'tencent', label: '腾讯视频', ok: true, count: hit.count, detail: `命中《${hit.animeTitle}》` });
            return { ...hit, seriesBinding, diagnostics };
          }
          diagnostics.push({ provider: 'tencent', label: '腾讯视频', ok: false, count: 0, detail: '未检索到对应作品或本集弹幕为空' });
        } catch (err) {
          errors.push(`腾讯视频: ${err.message}`);
          diagnostics.push({ provider: 'tencent', label: '腾讯视频', ok: false, count: 0, detail: err.message });
        }
      } else if (p === 'iqiyi') {
        try {
          const hit = await iqiyi.tryAutoMatch({ title, titleCn, epNum, displayTitle });
          if (hit) {
            diagnostics.push({ provider: 'iqiyi', label: '爱奇艺', ok: true, count: hit.count, detail: `命中《${hit.animeTitle}》` });
            return { ...hit, seriesBinding, diagnostics };
          }
          diagnostics.push({ provider: 'iqiyi', label: '爱奇艺', ok: false, count: 0, detail: '未检索到对应作品或本集弹幕为空' });
        } catch (err) {
          errors.push(`爱奇艺: ${err.message}`);
          diagnostics.push({ provider: 'iqiyi', label: '爱奇艺', ok: false, count: 0, detail: err.message });
        }
      } else if (p === 'gamer') {
        try {
          const hit = await bahamut.tryAutoMatch({ title, titleCn, epNum, displayTitle });
          if (hit) {
            diagnostics.push({ provider: 'gamer', label: '巴哈姆特动画疯', ok: true, count: hit.count, detail: `命中《${hit.animeTitle}》` });
            return { ...hit, seriesBinding, diagnostics };
          }
          diagnostics.push({ provider: 'gamer', label: '巴哈姆特动画疯', ok: false, count: 0, detail: '未检索到对应作品或本集弹幕为空' });
        } catch (err) {
          errors.push(`巴哈姆特动画疯: ${err.message}`);
          diagnostics.push({ provider: 'gamer', label: '巴哈姆特动画疯', ok: false, count: 0, detail: err.message });
        }
      }
    }

    // 4. Demo fallback ONLY when explicitly requested (e.g., playing built-in test source)
    if (includeDemoFallback) {
      const demoComments = buildDemoDanmaku(displayTitle, epNum);
      return {
        matched: false,
        mode: 'demo',
        needsCredentials,
        error: errors.join('；') || null,
        episodeId: null,
        animeTitle: displayTitle,
        episodeTitle: `第 ${epNum} 话`,
        offsetSec: 0,
        count: demoComments.length,
        comments: demoComments,
        source: 'demo',
        seriesBinding,
        diagnostics,
      };
    }

    return {
      matched: false,
      mode: 'empty',
      needsCredentials,
      error: errors.join('；') || '未自动匹配到对应弹幕库，请在右侧「弹幕」面板手动搜索或粘贴 B站/bgm.tv/腾讯/爱奇艺链接',
      episodeId: null,
      animeTitle: displayTitle,
      episodeTitle: `第 ${epNum} 话`,
      offsetSec: 0,
      count: 0,
      comments: [],
      source: 'none',
      seriesBinding,
      diagnostics,
    };
  }

  async function testConnection() {
    const start = Date.now();
    const { provider, dandanConfigured } = getCredentials();
    const includeAll = provider === 'auto';
    const includeMainland = provider === 'auto' || provider === 'mainland';
    const tasks = [];

    if (includeMainland || provider === 'bilibili') {
      tasks.push(
        bilibili
          .search('葬送的芙莉莲')
          .then((res) => {
            const n = (res.animes || []).length;
            return {
              provider: 'bilibili',
              ok: n > 0,
              message: n > 0 ? `B站(WBI) 可用（匹配 ${n} 部）` : 'B站(WBI) 无结果',
            };
          })
          .catch((err) => ({ provider: 'bilibili', ok: false, message: `B站(WBI) 失败：${err.message}` }))
      );
    }

    if (includeMainland || provider === 'animeko') {
      tasks.push(
        (async () => {
          const res = await animeko.search('葬送的芙莉莲');
          const firstEp = res.animes?.[0]?.episodes?.[0];
          if (!firstEp) {
            return { provider: 'animeko', ok: false, message: 'Animeko 公益库无 Bangumi 搜索结果' };
          }
          const loaded = await animeko.getCommentsByEpId(firstEp.episodeId);
          return {
            provider: 'animeko',
            ok: true,
            message: `Animeko 公益库可用（测试拉取 ${loaded.count} 条）`,
          };
        })().catch((err) => ({ provider: 'animeko', ok: false, message: `Animeko 公益库失败：${err.message}` }))
      );
    }

    if (includeMainland || provider === 'tencent') {
      tasks.push(
        tencent
          .search('斗罗大陆')
          .then((res) => {
            const n = (res.animes || []).length;
            return {
              provider: 'tencent',
              ok: n > 0,
              message: n > 0 ? `腾讯视频可用（匹配 ${n} 部）` : '腾讯视频无结果',
            };
          })
          .catch((err) => ({ provider: 'tencent', ok: false, message: `腾讯视频失败：${err.message}` }))
      );
    }

    if (includeMainland || provider === 'iqiyi') {
      tasks.push(
        iqiyi
          .search('名侦探柯南')
          .then((res) => {
            const n = (res.animes || []).length;
            return {
              provider: 'iqiyi',
              ok: n > 0,
              message: n > 0 ? `爱奇艺可用（匹配 ${n} 部）` : '爱奇艺无结果',
            };
          })
          .catch((err) => ({ provider: 'iqiyi', ok: false, message: `爱奇艺失败：${err.message}` }))
      );
    }

    if (includeAll || provider === 'gamer') {
      tasks.push(
        bahamut
          .search('葬送的芙莉莲')
          .then((res) => {
            const n = (res.animes || []).length;
            return {
              provider: 'gamer',
              ok: n > 0,
              message: n > 0 ? `巴哈姆特动画疯可用（匹配 ${n} 部）` : '巴哈姆特动画疯无结果',
            };
          })
          .catch((err) => ({ provider: 'gamer', ok: false, message: `巴哈姆特动画疯失败：${err.message}` }))
      );
    }

    if (provider === 'dandanplay' || (includeMainland && dandanConfigured)) {
      tasks.push(
        dandanplay
          .searchEpisodes('葬送的芙莉莲', '1')
          .then((res) => {
            const n = (res.animes || []).length;
            return {
              provider: 'dandanplay',
              ok: true,
              message: `弹弹play 可用（匹配 ${n} 部）`,
            };
          })
          .catch((err) => ({
            provider: 'dandanplay',
            ok: false,
            needsCredentials: err.code === 'MISSING_CREDENTIALS',
            message: `弹弹play 失败：${err.message}`,
          }))
      );
    }

    const checks = /** @type {Array<{ provider: string, ok: boolean, message: string, needsCredentials?: boolean }>} */ (
      await Promise.all(tasks)
    );
    const anyOk = checks.some((c) => c.ok);
    const needsCredentials = checks.some((c) => c.needsCredentials);
    return {
      ok: anyOk,
      latencyMs: Date.now() - start,
      provider,
      needsCredentials,
      checks,
      message: checks.map((c) => c.message).join(' ｜ ') || '未启用可用弹幕源',
    };
  }

  return {
    generateSignature: generateDandanSignature,
    searchEpisodes: searchAllProviders,
    getAnimeEpisodes,
    getComments: dandanplay.getComments,
    getBilibiliCommentsByCid: bilibili.getCommentsByCid,
    getAnimekoCommentsByEpId: animeko.getCommentsByEpId,
    getTencentCommentsByVid: tencent.getCommentsByVid,
    getIqiyiCommentsByVid: iqiyi.getCommentsByVid,
    getBahamutCommentsBySn: bahamut.getCommentsBySn,
    loadFromBilibiliLink,
    loadFromDirectLink: loadFromBilibiliLink,
    matchAndLoad,
    parseBilibiliXml,
    parseBilibiliProtobufSeg,
    parseBahamutComments,
    parseAnimekoComments,
    parseTencentComments,
    parseIqiyiXml,
    parseIqiyiProto,
    decodeBilibiliXmlBuffer,
    decodeIqiyiSegmentBuffer,
    mergeDuplicateDanmaku,
    filterDanmakuComments,
    detectOriginPlatform,
    testConnection,
  };
}
